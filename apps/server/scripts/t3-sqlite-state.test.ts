import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeHpqlClient from "@t3tools/shared/nodeHpqlClient";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import { runSqliteState } from "./t3-sqlite-state.ts";

const createFixtureDatabase = Effect.fn("createSqliteStateFixtureDatabase")(function* (
  baseDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const stateDir = path.join(baseDir, "userdata");
  const databasePath = path.join(stateDir, "statev2.hpqldb");
  yield* fs.makeDirectory(stateDir, { recursive: true });
  yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`TABLE fixtures { id i64 PRIMARY KEY, label str }`;
    yield* sql`PUT fixtures { id: 1, label: 'existing' }`;
  }).pipe(
    Effect.provide(
      NodeHpqlClient.layer({ filename: databasePath, dialect: "native", strictIndexes: true }),
    ),
  );
});

it.layer(NodeServices.layer)("t3-sqlite-state", (it) => {
  it.effect.skipIf(!symlinksSupported)(
    "backs up isolated HPQL state before writes, queries read-only, and refuses the shared home",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hpql-state-exec-" });
        yield* createFixtureDatabase(baseDir);

        const mutation = yield* runSqliteState({
          operation: "exec",
          baseDir,
          sql: "PUT fixtures { id: 2, label: 'seeded' }",
        });
        assert.equal(mutation.operation, "exec");
        if (mutation.operation === "exec" && (yield* HostProcess.Platform) !== "win32") {
          assert.equal((yield* fs.stat(mutation.backup)).mode & 0o777, 0o600);
        }

        const queried = yield* runSqliteState({
          operation: "query",
          baseDir,
          sql: "GET fixtures SCAN ORDER BY id SELECT id, label",
        });
        assert.equal(queried.operation, "query");
        if (queried.operation === "query") {
          assert.deepEqual(queried.rows, [
            { id: 1, label: "existing" },
            { id: 2, label: "seeded" },
          ]);
        }

        const error = yield* runSqliteState(
          {
            operation: "exec",
            baseDir,
            sql: "DELETE fixtures SCAN WHERE true",
          },
          { sharedHome: baseDir },
        ).pipe(Effect.flip);
        assert.equal(error._tag, "SqliteStateSharedHomeMutationError");

        const aliasParent = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-hpql-state-alias-",
        });
        const aliasBaseDir = path.join(aliasParent, "shared-home-alias");
        yield* fs.symlink(baseDir, aliasBaseDir);
        const aliasError = yield* runSqliteState(
          {
            operation: "exec",
            baseDir: aliasBaseDir,
            sql: "DELETE fixtures SCAN WHERE true",
          },
          { sharedHome: baseDir },
        ).pipe(Effect.flip);
        assert.equal(aliasError._tag, "SqliteStateSharedHomeMutationError");
      }),
  );
});
