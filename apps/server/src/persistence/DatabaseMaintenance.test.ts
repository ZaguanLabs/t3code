import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeHpqlClient from "@t3tools/shared/nodeHpqlClient";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import * as DatabaseMaintenance from "./DatabaseMaintenance.ts";
import { BUILD_MIGRATION_HEAD } from "./Migrations.ts";
import * as Sqlite from "./Sqlite.ts";

it.layer(DatabaseMaintenance.layer.pipe(Layer.provideMerge(NodeServices.layer)))(
  "DatabaseMaintenance",
  (it) => {
    it.effect("reports and deletes the legacy state.sqlite without touching statev2.hpqldb", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const maintenance = yield* DatabaseMaintenance.DatabaseMaintenance;
        const userdata = yield* fs.makeTempDirectoryScoped({ prefix: "t3-legacy-" });
        const dbPath = path.join(userdata, "statev2.hpqldb");
        const legacy = path.join(userdata, "state.sqlite");

        yield* Effect.void.pipe(Effect.provide(Sqlite.layerFromPath(dbPath)));
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`TABLE retained_data { value str PRIMARY KEY }`;
          yield* sql`PUT retained_data { value: 'keep' }`;
        }).pipe(
          Effect.provide(
            NodeHpqlClient.layer({ filename: dbPath, dialect: "native", strictIndexes: true }),
          ),
        );
        assert.isNull((yield* maintenance.inspect(dbPath)).legacyDatabaseBytes);

        yield* fs.writeFileString(legacy, "legacy sqlite payload");
        yield* fs.writeFileString(`${legacy}-wal`, "leftover WAL");
        yield* fs.writeFileString(`${legacy}-shm`, "leftover SHM");
        assert.isAbove((yield* maintenance.inspect(dbPath)).legacyDatabaseBytes ?? 0, 0);

        yield* maintenance.removeLegacyDatabase(dbPath);
        assert.isFalse(yield* fs.exists(legacy));
        assert.isFalse(yield* fs.exists(`${legacy}-wal`));
        assert.isFalse(yield* fs.exists(`${legacy}-shm`));
        assert.isTrue(yield* fs.exists(dbPath));
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          assert.deepEqual(yield* sql`GET retained_data SCAN SELECT value`, [{ value: "keep" }]);
        }).pipe(
          Effect.provide(
            NodeHpqlClient.layer({
              filename: dbPath,
              dialect: "native",
              strictIndexes: true,
              readonly: true,
            }),
          ),
        );
        assert.isNull((yield* maintenance.inspect(dbPath)).legacyDatabaseBytes);
      }),
    );

    it.effect("refuses startup and offline repair for an incompatible future migration", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const maintenance = yield* DatabaseMaintenance.DatabaseMaintenance;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-incompatible-" });
        const dbPath = path.join(directory, "statev2.hpqldb");
        const paths = {
          dbPath,
          serverRuntimeStatePath: path.join(directory, "server-runtime.json"),
        };
        yield* Effect.void.pipe(Effect.provide(Sqlite.layerFromPath(dbPath)));
        const target = yield* maintenance.inspect(dbPath);

        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`
            PUT t3_schema_migrations { migration_id: ${BUILD_MIGRATION_HEAD + 1}, name: 'FutureLayout' }
          `;
        }).pipe(
          Effect.provide(
            NodeHpqlClient.layer({ filename: dbPath, dialect: "native", strictIndexes: true }),
          ),
        );
        const beforeBytes = yield* fs.readFile(dbPath);

        const startup = yield* DatabaseMaintenance.withReclaimOnExit(
          paths,
          Layer.launch(Sqlite.layerFromPath(dbPath)),
        ).pipe(Effect.flip);
        assert.equal(startup._tag, "MigrationError");
        assert.isFalse(yield* fs.exists(DatabaseMaintenance.reclaimFailurePath(path, dbPath)));

        const refused = yield* maintenance.compact(dbPath, target).pipe(Effect.flip);
        assert.equal(refused._tag, "MigrationError");
        assert.include(refused.message, "FutureLayout");
        assert.deepEqual(yield* fs.readFile(dbPath), beforeBytes);
      }),
    );

    it.effect("runs a repair requested from Settings and keeps its failure for Settings", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-requested-reclaim-" });
        const dbPath = path.join(baseDir, "userdata", "statev2.hpqldb");
        const failure = DatabaseMaintenance.reclaimFailurePath(path, dbPath);
        const paths = {
          dbPath,
          serverRuntimeStatePath: path.join(path.dirname(dbPath), "server-runtime.json"),
        };
        const clock = yield* Clock.Clock;
        const restarted = yield* Deferred.make<void>();
        const restart = Deferred.succeed(restarted, undefined).pipe(Effect.asVoid);
        const shutdown = (file: FileSystem.File.Info, requestedAt: number) =>
          DatabaseMaintenance.withReclaimOnExit(
            paths,
            Effect.gen(function* () {
              const pending = yield* DatabaseMaintenance.ReclaimOnExit;
              if (!pending) return yield* Effect.die("Missing restart handler");
              yield* Deferred.succeed(pending, {
                file,
                autoVacuum: 2,
                requestedAt,
                restart,
              });
              return yield* Effect.never;
            }),
          ).pipe(Effect.provideService(Clock.Clock, { ...clock, sleep: () => Effect.void }));

        yield* Effect.void.pipe(Effect.provide(Sqlite.layerFromPath(dbPath)));
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`TABLE retained_data { value str PRIMARY KEY }`;
          yield* sql`PUT retained_data { value: 'keep' }`;
        }).pipe(
          Effect.provide(
            NodeHpqlClient.layer({ filename: dbPath, dialect: "native", strictIndexes: true }),
          ),
        );

        const requestedAt = yield* Clock.currentTimeMillis;
        const weekAgo = requestedAt - Duration.toMillis(Duration.days(7));
        const original = yield* fs.stat(dbPath);

        yield* shutdown(original, weekAgo);
        assert.equal(
          yield* fs.readFileString(failure),
          "The repair request expired. Request a new repair in Settings.",
        );

        const changed = "The database changed. Check storage and try again.";
        yield* fs.rename(dbPath, `${dbPath}.old`);
        yield* fs.copyFile(`${dbPath}.old`, dbPath);
        yield* shutdown(original, requestedAt);
        assert.equal(yield* fs.readFileString(failure), changed);

        const file = yield* fs.stat(dbPath);
        yield* shutdown(file, requestedAt);
        assert.isFalse(yield* fs.exists(failure));
        assert.isTrue(yield* Deferred.isDone(restarted));
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          assert.deepEqual(yield* sql`GET retained_data SCAN SELECT value`, [{ value: "keep" }]);
        }).pipe(
          Effect.provide(
            NodeHpqlClient.layer({
              filename: dbPath,
              dialect: "native",
              strictIndexes: true,
              readonly: true,
            }),
          ),
        );
      }),
    );

    it.effect("compacts an existing HPQL database offline without throttling", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const maintenance = yield* DatabaseMaintenance.DatabaseMaintenance;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-compact-" });
        const dbPath = path.join(baseDir, "userdata", "statev2.hpqldb");

        yield* Effect.void.pipe(Effect.provide(Sqlite.layerFromPath(dbPath)));
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`TABLE retained_data { value str PRIMARY KEY }`;
          yield* sql`PUT retained_data { value: 'keep' }`;
          yield* sql`
            PUT orchestration_v2_projection_messages {
              message_id: 'message-1',
              thread_id: 'thread-1',
              run_id: NULL,
              node_id: NULL,
              role: 'user',
              streaming: 0,
              created_at: '2026-09-01T00:00:00.000Z',
              updated_at: '2026-09-01T00:00:00.000Z',
              payload_json: '{"text":"needle"}'
            }
          `;
          yield* sql`
            PUT orchestration_v2_legacy_imports {
              thread_id: 'imported',
              source_updated_at: '2026-10-17',
              shell_imported_at: '2026-10-17',
              transcript_imported_at: '2026-10-17',
              imported_message_count: 0
            }
          `;
          for (let n = 1; n <= 51; n += 1) {
            yield* sql`
              PUT orchestration_command_receipts {
                command_id: ${`legacy-${n}`},
                aggregate_kind: 'thread',
                aggregate_id: 'imported',
                accepted_at: '2026-10-17',
                result_sequence: 0,
                status: 'accepted',
                command_type: 'legacy'
              }
            `;
          }
        }).pipe(
          Effect.provide(
            NodeHpqlClient.layer({ filename: dbPath, dialect: "native", strictIndexes: true }),
          ),
        );

        const target = yield* maintenance.inspect(dbPath);
        const clock = yield* Clock.Clock;
        const pauses: number[] = [];
        let activeNanos = 0n;
        const steps: string[] = [];
        const result = yield* maintenance
          .compact(dbPath, target, (step) => Effect.sync(() => steps.push(step)))
          .pipe(
            Effect.provideService(Clock.Clock, {
              ...clock,
              // Exceed the background budget whenever the compactor checks elapsed time.
              monotonicTimeNanos: Effect.sync(() => (activeNanos += 30_000_000n)),
              sleep: (duration) =>
                Effect.sync(() => {
                  pauses.push(Duration.toMillis(duration));
                }),
            }),
          );
        assert.deepEqual(pauses, [], "offline doctor must not throttle compaction");
        assert.deepEqual(steps, ["prune-events", "vacuum", "checkpoint"]);
        assert.equal(result.deletedReceiptCount, 51);
        assert.isAbove(result.afterBytes, 0);

        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          assert.deepEqual(yield* sql`GET retained_data SCAN SELECT value`, [{ value: "keep" }]);
          const hpqlDb = NodeHpqlClient.getHpqlDatabase(sql);
          assert.isDefined(hpqlDb);
          const hits = hpqlDb!.ftsSearch(
            "orchestration_v2_projection_messages",
            "ft_message_trigram",
            "needle",
            10,
          );
          assert.deepEqual(
            hits.map((hit) => hit.pk),
            ["message-1"],
          );
        }).pipe(
          Effect.provide(
            NodeHpqlClient.layer({
              filename: dbPath,
              dialect: "native",
              strictIndexes: true,
              readonly: true,
            }),
          ),
        );
      }),
    );

    it.effect("checks free space where a symlinked database really lives", () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-space-home-" });
        const data = yield* fs.makeTempDirectoryScoped({ prefix: "t3-space-data-" });
        yield* fs.writeFileString(path.join(data, "statev2.hpqldb"), "");
        const linked = path.join(home, "statev2.hpqldb");
        yield* fs.symlink(path.join(data, "statev2.hpqldb"), linked);

        const shortfall = yield* DatabaseMaintenance.checkReclaimSpace(linked, 2 ** 52).pipe(
          Effect.flip,
        );
        assert.strictEqual(shortfall._tag, "DatabaseInsufficientSpaceError");
        assert.include(shortfall.message, yield* fs.realPath(data));
      }),
    );
  },
);
