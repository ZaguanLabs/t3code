import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as NodeHpqlClient from "@t3tools/shared/nodeHpqlClient";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "./Migrations.ts";
import { migrateSqliteToHpql } from "./migrateSqliteToHpql.ts";

const hasHpqlModule = await NodeHpqlClient.loadHpqlEmbeddedModule()
  .then(() => true)
  .catch(() => false);

if (hasHpqlModule) {
  it.effect("migrates a full T3 Code SQLite schema and seeded rows into HPQL with row parity", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-sqlite-to-hpql-" });
      const sqlitePath = path.join(dir, "statev2.sqlite");
      const hpqlPath = path.join(dir, "statev2.hpqldb");

      // Create a full production-schema T3 Code SQLite DB (all 190 migrations!) and seed data.
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`PRAGMA journal_mode = WAL`;
        yield* runMigrations();
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode,
            interaction_mode, created_at, updated_at, payload_json
          ) VALUES (
            'thread-1', 'proj-1', 'HPQL Migration Test', 'codex', 'full-access',
            'default', '2026-12-28T00:00:00.000Z', '2026-12-28T00:00:00.000Z',
            ${JSON.stringify({ id: "thread-1", title: "HPQL Migration Test", notes: "x".repeat(4096) })}
          )
        `;
        // Insert and delete a leading row to create a rowid gap (msg-1 gets rowid = 2) and
        // confirm native import preserves exact rowids for FTS5 joins.
        yield* sql`
          INSERT INTO orchestration_v2_projection_messages (
            message_id, thread_id, role, streaming, created_at, updated_at, payload_json
          ) VALUES (
            'msg-deleted', 'thread-1', 'assistant', 0,
            '2026-12-28T00:00:00.000Z', '2026-12-28T00:00:00.000Z',
            ${JSON.stringify({ id: "msg-deleted", text: "removed before migration" })}
          )
        `;
        yield* sql`DELETE FROM orchestration_v2_projection_messages WHERE message_id = 'msg-deleted'`;
        yield* sql`
          INSERT INTO orchestration_v2_projection_messages (
            message_id, thread_id, role, streaming, created_at, updated_at, payload_json
          ) VALUES (
            'msg-1', 'thread-1', 'assistant', 0,
            '2026-12-28T00:00:01.000Z', '2026-12-28T00:00:01.000Z',
            ${JSON.stringify({ id: "msg-1", text: "Migrated cleanly into HPQL with LZ4 compression!" })}
          )
        `;
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: sqlitePath })));

      const migrated = yield* migrateSqliteToHpql(sqlitePath, hpqlPath);
      assert.isTrue(migrated.migrated);
      assert.isAbove(migrated.tableCount, 30);
      assert.isAbove(migrated.indexCount, 150);
      assert.isAbove(migrated.triggerCount, 20);
      assert.deepEqual(migrated.skippedExpressionIndexes, []);
      assert.isAbove(migrated.totalRows, 190);
      assert.isTrue(yield* fs.exists(hpqlPath));
      // Source SQLite file remains untouched as backup.
      assert.isTrue(yield* fs.exists(sqlitePath));

      // Verify migrated rows, defaults, pending migrations, and FTS5 rebuild directly in HPQL.
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const threads = yield* sql<{ readonly thread_id: string; readonly title: string }>`
          SELECT thread_id, title FROM orchestration_v2_projection_threads WHERE thread_id = ${"thread-1"}
        `;
        assert.deepEqual(threads, [{ thread_id: "thread-1", title: "HPQL Migration Test" }]);

        const msgs = yield* sql<{ readonly message_id: string; readonly role: string }>`
          SELECT message_id, role FROM orchestration_v2_projection_messages WHERE message_id = ${"msg-1"}
        `;
        assert.deepEqual(msgs, [{ message_id: "msg-1", role: "assistant" }]);

        const migrations = yield* sql<{ readonly cnt: number }>`
          SELECT COUNT(*) AS cnt FROM effect_sql_migrations
        `;
        assert.isAbove(Number(migrations[0]?.cnt ?? 0), 180);

        // FTS5 is populated directly during BulkLoader migration — searchable immediately!
        const initialHits = yield* sql<{ readonly message_id: string }>`
          SELECT m.message_id
          FROM orchestration_v2_message_search AS s
          INNER JOIN orchestration_v2_projection_messages AS m ON m.rowid = s.rowid
          WHERE orchestration_v2_message_search MATCH ${'"LZ4 compression"'}
        `;
        assert.deepEqual(initialHits, [{ message_id: "msg-1" }]);

        // Simulate a database migrated from an earlier schema (e.g. 185 -> 190) and verify
        // DEFAULT CURRENT_TIMESTAMP on effect_sql_migrations + pending migrations succeed.
        yield* sql`DROP TABLE IF EXISTS launch_notices`;
        yield* sql`DROP INDEX IF EXISTS orchestration_v2_projection_messages_resuming_idx`;
        yield* sql`DROP INDEX IF EXISTS orchestration_v2_projection_subagents_running_native_idx`;
        yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id > 185`;
        yield* runMigrations();

        const upgradedMigrations = yield* sql<{
          readonly migration_id: number;
          readonly created_at: string;
        }>`
          SELECT migration_id, created_at FROM effect_sql_migrations WHERE migration_id >= 186 ORDER BY migration_id
        `;
        assert.isAbove(upgradedMigrations.length, 0);
        for (const row of upgradedMigrations) {
          assert.isString(row.created_at);
          assert.isNotEmpty(row.created_at);
        }

        // Verify triggers installed before BulkLoader fire properly on new inserts after migration.
        yield* sql`
          INSERT INTO orchestration_v2_projection_messages (
            message_id, thread_id, role, streaming, created_at, updated_at, payload_json
          ) VALUES (
            'msg-2', 'thread-1', 'assistant', 0,
            '2026-12-29T00:00:02.000Z', '2026-12-29T00:00:02.000Z',
            ${JSON.stringify({ id: "msg-2", text: "Post-migration trigger indexing works!" })}
          )
        `;
        const triggerHits = yield* sql<{ readonly message_id: string }>`
          SELECT m.message_id
          FROM orchestration_v2_message_search AS s
          INNER JOIN orchestration_v2_projection_messages AS m ON m.rowid = s.rowid
          WHERE orchestration_v2_message_search MATCH ${'"trigger indexing"'}
        `;
        assert.deepEqual(triggerHits, [{ message_id: "msg-2" }]);
      }).pipe(Effect.provide(NodeHpqlClient.layer({ filename: hpqlPath, dialect: "sqlite" })));

      // Second call is an idempotent no-op when destination already exists.
      const second = yield* migrateSqliteToHpql(sqlitePath, hpqlPath);
      assert.isFalse(second.migrated);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
}
