import { assert, describe, it } from "@effect/vitest";
import * as NodeHpqlClient from "@t3tools/shared/nodeHpqlClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { migrationManifest, runMigrations } from "./Migrations.ts";
import {
  reconciledV2PreviewHistory,
  reconcileV2PreviewMigration,
} from "./reconcileV2PreviewMigration.ts";

const memoryLayer = NodeHpqlClient.layer({
  filename: ":memory:",
  dialect: "native",
  strictIndexes: true,
});

describe("V2 preview compatibility on pure HPQL", () => {
  it.effect("returns history unchanged and runs pure HPQL migrations cleanly", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sample = [{ id: 1, name: "PureHpqlSchemaV1" }];
      assert.deepStrictEqual(reconciledV2PreviewHistory(sample), sample);
      assert.deepStrictEqual(yield* reconcileV2PreviewMigration(), []);

      assert.deepStrictEqual(yield* runMigrations(), migrationManifest);
      assert.deepStrictEqual(yield* runMigrations(), []);

      const history = yield* sql<{ readonly migration_id: number; readonly name: string }>`
        GET t3_schema_migrations SCAN ORDER BY migration_id SELECT migration_id, name
      `;
      assert.deepStrictEqual(
        history.map((row) => [row.migration_id, row.name] as const),
        migrationManifest,
      );

      yield* sql`
        PUT pull_request_files_viewed {
          provider: 'github',
          host: 'github.com',
          repository: 'owner/repo',
          number: 1,
          viewer: 'viewer',
          path: 'file.ts',
          revision: 'revision',
          viewed_at: '2026-09-17'
        }
      `;
      assert.strictEqual((yield* sql`GET pull_request_files_viewed SCAN SELECT path`).length, 1);

      const columns = yield* sql<{ readonly column_name: string }>`
        GET _hpql_columns SCAN
        WHERE table_name = 'projection_threads'
        SELECT column_name
      `;
      assert.ok(columns.some((column) => column.column_name === "auto_settle_disabled_at"));
    }).pipe(Effect.provide(memoryLayer)),
  );
});
