import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as NodeHpqlClient from "@t3tools/shared/nodeHpqlClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import { PURE_HPQL_SCHEMA_NAME, PURE_HPQL_SCHEMA_VERSION } from "./HpqlSchema.ts";
import { runMigrations } from "./Migrations.ts";
import {
  isLegacyHpqlDatabase,
  migrateSqliteToHpql,
  upgradeLegacyHpqlToPureHpql,
} from "./migrateSqliteToHpql.ts";

const hasHpqlModule = await NodeHpqlClient.loadHpqlEmbeddedModule()
  .then(() => true)
  .catch(() => false);

const seedLegacySqliteDatabase = (sqlitePath: string) => {
  const sqlite = new NodeSqlite.DatabaseSync(sqlitePath);
  try {
    sqlite.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE orchestration_v2_projection_threads (
        thread_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        title TEXT NOT NULL,
        default_provider TEXT NOT NULL,
        runtime_mode TEXT NOT NULL,
        interaction_mode TEXT NOT NULL,
        active_provider_thread_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        archived_at TEXT,
        deleted_at TEXT,
        payload_json TEXT NOT NULL,
        provider_instance_id TEXT,
        fork_run_ids_json TEXT
      );
      CREATE TABLE orchestration_v2_projection_messages (
        message_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        run_id TEXT,
        node_id TEXT,
        role TEXT NOT NULL,
        streaming INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        search_text TEXT,
        cjk_bigrams TEXT
      );
      CREATE TABLE projection_projects (
        project_id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        workspace_root TEXT NOT NULL,
        scripts_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        deleted_at TEXT,
        tracked_folders_json TEXT NOT NULL DEFAULT '[]'
      );
    `);

    sqlite
      .prepare(
        `INSERT INTO projection_projects (
          project_id, title, workspace_root, scripts_json, created_at, updated_at
        ) VALUES ('proj-1', 'Migration Project', '/tmp/proj', '[]', '2026-12-28T00:00:00.000Z', '2026-12-28T00:00:00.000Z')`,
      )
      .run();

    sqlite
      .prepare(
        `INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, runtime_mode,
          interaction_mode, created_at, updated_at, archived_at, deleted_at, payload_json
        ) VALUES (?, 'proj-1', ?, 'codex', 'full-access', 'default', '2026-12-28T00:00:00.000Z', '2026-12-28T00:00:00.000Z', ?, NULL, ?)`,
      )
      .run(
        "thread-1",
        "HPQL Migration Test",
        null,
        JSON.stringify({ id: "thread-1", title: "HPQL Migration Test", notes: "x".repeat(4096) }),
      );

    sqlite
      .prepare(
        `INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, runtime_mode,
          interaction_mode, created_at, updated_at, archived_at, deleted_at, payload_json
        ) VALUES (?, 'proj-1', ?, 'codex', 'full-access', 'default', '2026-12-28T00:00:00.000Z', '2026-12-28T00:00:00.000Z', ?, NULL, ?)`,
      )
      .run(
        "thread-archived",
        "Archived Thread",
        "2026-12-28T00:05:00.000Z",
        JSON.stringify({ id: "thread-archived", title: "Archived Thread" }),
      );

    const insertMessage = sqlite.prepare(
      `INSERT INTO orchestration_v2_projection_messages (
        message_id, thread_id, role, streaming, created_at, updated_at, payload_json
      ) VALUES (?, ?, 'assistant', 0, ?, ?, ?)`,
    );
    insertMessage.run(
      "msg-deleted",
      "thread-1",
      "2026-12-28T00:00:00.000Z",
      "2026-12-28T00:00:00.000Z",
      JSON.stringify({ id: "msg-deleted", text: "removed before migration" }),
    );
    sqlite
      .prepare("DELETE FROM orchestration_v2_projection_messages WHERE message_id = 'msg-deleted'")
      .run();
    insertMessage.run(
      "msg-1",
      "thread-1",
      "2026-12-28T00:00:01.000Z",
      "2026-12-28T00:00:01.000Z",
      JSON.stringify({ id: "msg-1", text: "Migrated cleanly into HPQL with LZ4 compression!" }),
    );
    insertMessage.run(
      "msg-archived",
      "thread-archived",
      "2026-12-28T00:00:02.000Z",
      "2026-12-28T00:00:02.000Z",
      JSON.stringify({ id: "msg-archived", text: "Hidden archived LZ4 compression message" }),
    );
  } finally {
    sqlite.close();
  }
};

if (hasHpqlModule) {
  it.effect(
    "migrates a legacy T3 Code SQLite database into pure native HPQL with row and FTS parity",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-sqlite-to-hpql-" });
        const sqlitePath = path.join(dir, "statev2.sqlite");
        const hpqlPath = path.join(dir, "statev2.hpqldb");

        seedLegacySqliteDatabase(sqlitePath);

        const migrated = yield* migrateSqliteToHpql(sqlitePath, hpqlPath);
        assert.isTrue(migrated.migrated);
        assert.equal(migrated.tableCount, 3);
        assert.isAbove(migrated.indexCount, 100);
        assert.isAbove(migrated.triggerCount, 10);
        assert.deepEqual(migrated.skippedExpressionIndexes, []);
        assert.equal(migrated.totalRows, 5);
        assert.isTrue(yield* fs.exists(hpqlPath));
        // Source SQLite file remains untouched as backup.
        assert.isTrue(yield* fs.exists(sqlitePath));

        // Verify migrated rows, schema version, native FULLTEXT, and triggers in pure native HPQL.
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const hpqlDb = NodeHpqlClient.getHpqlDatabase(sql);
          assert.isDefined(hpqlDb);

          const threads = yield* sql<{ readonly thread_id: string; readonly title: string }>`
            GET orchestration_v2_projection_threads
            WHERE thread_id = ${"thread-1"}
            SELECT thread_id, title
          `;
          assert.deepEqual(threads, [{ thread_id: "thread-1", title: "HPQL Migration Test" }]);

          const msgs = yield* sql<{
            readonly message_id: string;
            readonly role: string;
            readonly thread_excluded: boolean;
            readonly search_body: string | null;
          }>`
            GET orchestration_v2_projection_messages SCAN
            ORDER BY message_id
            SELECT message_id, role, thread_excluded, search_body
          `;
          assert.deepEqual(msgs, [
            {
              message_id: "msg-1",
              role: "assistant",
              thread_excluded: false,
              search_body: "Migrated cleanly into HPQL with LZ4 compression!",
            },
            {
              message_id: "msg-archived",
              role: "assistant",
              thread_excluded: true,
              search_body: null,
            },
          ]);

          const migrations = yield* sql<{
            readonly migration_id: number;
            readonly name: string;
          }>`
            GET t3_schema_migrations SCAN ORDER BY migration_id SELECT migration_id, name
          `;
          assert.deepEqual(migrations, [
            { migration_id: PURE_HPQL_SCHEMA_VERSION, name: PURE_HPQL_SCHEMA_NAME },
            { migration_id: 2, name: "ProgressWrites" },
          ]);

          // Native FULLTEXT index is populated during BulkLoader migration — searchable immediately!
          const initialHits = hpqlDb!.ftsSearch(
            "orchestration_v2_projection_messages",
            "ft_message_trigram",
            "LZ4 compression",
            10,
          );
          assert.deepEqual(
            initialHits.map((hit) => hit.pk),
            ["msg-1"],
          );

          // Pending migrations check is an idempotent no-op.
          assert.deepEqual(yield* runMigrations(), []);

          // Verify generated search_body and native FULLTEXT update on new native PUT inserts.
          yield* sql`
            PUT orchestration_v2_projection_messages {
              message_id: 'msg-2',
              thread_id: 'thread-1',
              role: 'assistant',
              streaming: 0,
              created_at: '2026-12-29T00:00:02.000Z',
              updated_at: '2026-12-29T00:00:02.000Z',
              payload_json: ${JSON.stringify({ id: "msg-2", text: "Post-migration trigger indexing works!" })}
            }
          `;
          const triggerHits = hpqlDb!.ftsSearch(
            "orchestration_v2_projection_messages",
            "ft_message_trigram",
            "trigger indexing",
            10,
          );
          assert.deepEqual(
            triggerHits.map((hit) => hit.pk),
            ["msg-2"],
          );

          // Archiving the thread fires the native exclusion trigger and hides its messages from FTS.
          yield* sql`
            UPDATE orchestration_v2_projection_threads
            WHERE thread_id = 'thread-1'
            SET archived_at = '2026-12-30T00:00:00.000Z'
          `;
          const afterArchiveHits = hpqlDb!.ftsSearch(
            "orchestration_v2_projection_messages",
            "ft_message_trigram",
            "trigger indexing",
            10,
          );
          assert.deepEqual(afterArchiveHits, []);
        }).pipe(
          Effect.provide(
            NodeHpqlClient.layer({ filename: hpqlPath, dialect: "native", strictIndexes: true }),
          ),
        );

        // Second call is an idempotent no-op when destination already exists.
        const second = yield* migrateSqliteToHpql(sqlitePath, hpqlPath);
        assert.isFalse(second.migrated);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "upgrades a legacy SQLite-compat HPQL database in place to pure native HPQL with backup",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-legacy-hpql-upgrade-" });
        const sqlitePath = path.join(dir, "legacy.sqlite");
        const hpqlPath = path.join(dir, "statev2.hpqldb");

        seedLegacySqliteDatabase(sqlitePath);
        const hpqlMod = yield* Effect.promise(() => NodeHpqlClient.loadHpqlEmbeddedModule());
        yield* Effect.promise(async () => {
          const legacyDb = hpqlMod.Database.open(hpqlPath, {
            encryption: { mode: "none" },
            durability: "none",
            strictIndexes: false,
          });
          try {
            await legacyDb.importSqliteNativeAsync!(sqlitePath, { compact: true });
            // Simulate a partially-created empty t3_schema_migrations from a failed pre-upgrade boot.
            legacyDb.execute(
              "TABLE IF NOT EXISTS t3_schema_migrations { migration_id i64 PRIMARY KEY, created_at str DEFAULT CURRENT_TIMESTAMP, name str };",
            );
            await legacyDb.checkpointAsync();
          } finally {
            legacyDb.close();
          }
        });

        assert.isTrue(yield* isLegacyHpqlDatabase(hpqlPath));

        const upgraded = yield* upgradeLegacyHpqlToPureHpql(hpqlPath);
        assert.isTrue(upgraded.migrated);
        assert.equal(upgraded.tableCount, 3);
        assert.equal(upgraded.totalRows, 5);
        assert.isTrue(yield* fs.exists(`${hpqlPath}.pre-native-hpql.bak`));
        assert.isFalse(yield* isLegacyHpqlDatabase(hpqlPath));

        // Second call is an idempotent no-op.
        const second = yield* upgradeLegacyHpqlToPureHpql(hpqlPath);
        assert.isFalse(second.migrated);

        // Verify upgraded DB runs pure native migrations and FTS cleanly.
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const hpqlDb = NodeHpqlClient.getHpqlDatabase(sql)!;
          assert.deepEqual(yield* runMigrations(), []);
          const hits = hpqlDb.ftsSearch(
            "orchestration_v2_projection_messages",
            "ft_message_trigram",
            "LZ4 compression",
            10,
          );
          assert.deepEqual(
            hits.map((hit) => hit.pk),
            ["msg-1"],
          );
        }).pipe(
          Effect.provide(
            NodeHpqlClient.layer({ filename: hpqlPath, dialect: "native", strictIndexes: true }),
          ),
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
}
