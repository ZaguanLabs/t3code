import { assert, describe, it } from "@effect/vitest";
import * as NodeHpqlClient from "@t3tools/shared/nodeHpqlClient";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as CliError from "effect/cli/CliError";
import * as SqlClient from "effect/sql/SqlClient";
import * as Ref from "effect/Ref";
import type { DatabaseMigrationProgress as Progress } from "@t3tools/contracts/server";
import * as DatabaseMigrationProgress from "./DatabaseMigrationProgress.ts";
import { PURE_HPQL_SCHEMA_NAME, PURE_HPQL_SCHEMA_VERSION } from "./HpqlSchema.ts";
import {
  BUILD_MIGRATION_HEAD,
  checkDatabaseFile,
  migrationManifest,
  runMigrations,
} from "./Migrations.ts";

const newerMigrationId = BUILD_MIGRATION_HEAD + 1;
const memoryLayer = NodeHpqlClient.layer({
  filename: ":memory:",
  dialect: "native",
  strictIndexes: true,
});

const history = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
    GET t3_schema_migrations SCAN ORDER BY migration_id SELECT migration_id, name
  `;
  return rows.map((row) => [row.migration_id, row.name] as const);
});

const v2TableCount = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly table_name: string }>`
    GET _hpql_tables SCAN WHERE table_name LIKE 'orchestration_v2_%' SELECT table_name
  `;
  return rows.length;
});

describe("runMigrations", () => {
  it.effect("refuses to start when another migration took the pure HPQL schema id", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        TABLE t3_schema_migrations {
          migration_id i64 PRIMARY KEY,
          created_at str DEFAULT CURRENT_TIMESTAMP,
          name str
        }
      `;
      yield* sql`
        PUT t3_schema_migrations { migration_id: ${PURE_HPQL_SCHEMA_VERSION}, name: 'FutureMainMigration' }
      `;
      const before = yield* history;

      assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 0 }), []);
      const exit = yield* Effect.exit(runMigrations());

      assert.isTrue(Exit.isFailure(exit));
      assert.include(
        String(exit),
        `${PURE_HPQL_SCHEMA_VERSION}_${PURE_HPQL_SCHEMA_NAME} (recorded: FutureMainMigration)`,
      );
      assert.deepStrictEqual(yield* history, before);
      assert.strictEqual(yield* v2TableCount, 0);
    }).pipe(Effect.provide(memoryLayer)),
  );

  it.effect("applies pure HPQL schema v1 cleanly and rechecks a file read-only", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hpql-migrations-" });
      const dbPath = path.join(dir, "statev2.hpqldb");

      yield* Effect.gen(function* () {
        const current = yield* Ref.make<Progress | null>(null);
        assert.deepStrictEqual(
          yield* runMigrations().pipe(
            Effect.provideService(DatabaseMigrationProgress.DatabaseMigrationProgress, { current }),
          ),
          migrationManifest,
        );
        assert.isNull(yield* Ref.get(current));
        assert.deepStrictEqual(
          yield* runMigrations().pipe(
            Effect.provideService(DatabaseMigrationProgress.DatabaseMigrationProgress, { current }),
          ),
          [],
        );
        assert.isNull(yield* Ref.get(current));
        assert.deepStrictEqual(yield* history, migrationManifest);
        assert.isAbove(yield* v2TableCount, 15);
      }).pipe(
        Effect.provide(
          NodeHpqlClient.layer({ filename: dbPath, dialect: "native", strictIndexes: true }),
        ),
      );

      yield* checkDatabaseFile(dbPath);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("rejects unknown migrations but permits a lower partial target", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      assert.deepStrictEqual(
        yield* runMigrations({ toMigrationInclusive: BUILD_MIGRATION_HEAD }),
        [],
      );
      yield* sql`
        PUT t3_schema_migrations { migration_id: ${newerMigrationId}, name: 'NewerV2Migration' }
      `;

      const failure = yield* Effect.flip(runMigrations());
      assert.equal(failure._tag, "MigrationError");
      assert.include(failure.message, `${newerMigrationId}_NewerV2Migration`);
      assert.equal(CliError.getUserMessage(failure), failure.message);
    }).pipe(Effect.provide(memoryLayer)),
  );

  it.effect("seeks one webhook task's claimed deliveries in delivery order", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      const rows = yield* sql<{ readonly plan: string }>`
        EXPLAIN GET scheduled_task_webhook_pending
        WHERE task_id = 'task' AND state IN ('dispatching', 'running', 'completed', 'failed')
        ORDER BY due_at, delivery_id LIMIT 1
        SELECT delivery_id, task_json, request_json, state
      `;
      const plan = rows.map((row) => row.plan).join("\n");
      assert.include(plan, "idx_webhook_pending_task_due");
      assert.notInclude(plan, "SORT");
    }).pipe(Effect.provide(memoryLayer)),
  );

  it.effect("seeks the provider thread that owns a native id, past malformed payloads", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      yield* sql`
        PUT orchestration_v2_projection_provider_threads
          {
            provider_thread_id: 'owned',
            thread_id: 'thread-a',
            provider: 'codex',
            status: 'idle',
            updated_at: '2026-01-01',
            payload_json: '{"nativeThreadRef":{"nativeId":"n1"}}',
            driver: 'codex',
            provider_instance_id: 'codex'
          },
          {
            provider_thread_id: 'broken',
            thread_id: 'thread-b',
            provider: 'codex',
            status: 'idle',
            updated_at: '2026-01-01',
            payload_json: 'not json',
            driver: 'codex',
            provider_instance_id: 'codex'
          }
      `;
      const explainRows = yield* sql<{ readonly plan: string }>`
        EXPLAIN GET orchestration_v2_projection_provider_threads
        WHERE driver = 'codex'
          AND provider_instance_id = 'codex'
          AND thread_id IS NOT 'thread-c'
          AND (
            CASE
              WHEN json_valid(payload_json) = 1 THEN json_extract(payload_json, '$.nativeThreadRef.nativeId')
            END
          ) = 'n1'
        LIMIT 1
        SELECT provider_thread_id
      `;
      const plan = explainRows.map((row) => row.plan).join("\n");
      assert.include(plan, "orchestration_v2_projection_provider_threads_native_id_idx");

      const hits = yield* sql<{ readonly provider_thread_id: string }>`
        GET orchestration_v2_projection_provider_threads
        WHERE driver = 'codex'
          AND provider_instance_id = 'codex'
          AND thread_id IS NOT 'thread-c'
          AND (
            CASE
              WHEN json_valid(payload_json) = 1 THEN json_extract(payload_json, '$.nativeThreadRef.nativeId')
            END
          ) = 'n1'
        LIMIT 1
        SELECT provider_thread_id
      `;
      assert.deepStrictEqual(hits, [{ provider_thread_id: "owned" }]);
    }).pipe(Effect.provide(memoryLayer)),
  );

  it.effect(
    "maintains authored, resuming, and native FULLTEXT indexes past a malformed user message",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations();
        yield* sql`
          PUT orchestration_v2_projection_messages
            {
              message_id: 'broken',
              thread_id: 'thread-a',
              role: 'user',
              streaming: 0,
              created_at: '2026-01-01',
              updated_at: '2026-01-01',
              payload_json: 'not json'
            },
            {
              message_id: 'valid',
              thread_id: 'thread-a',
              role: 'user',
              streaming: 0,
              created_at: '2026-01-02',
              updated_at: '2026-01-02',
              payload_json: '{"text":"searchable 東京 phrase"}'
            }
        `;

        const indexes = yield* sql<{ readonly index_name: string }>`
          GET _hpql_indexes SCAN
          WHERE table_name = 'orchestration_v2_projection_messages'
          SELECT index_name
        `;
        assert.includeMembers(
          indexes.map((index) => index.index_name),
          [
            "orchestration_v2_projection_messages_latest_authored_idx",
            "orchestration_v2_projection_messages_resuming_idx",
            "ft_message_trigram",
            "ft_message_cjk",
          ],
        );

        const rows = yield* sql<{
          readonly message_id: string;
          readonly search_body: string | null;
        }>`
          GET orchestration_v2_projection_messages SCAN
          ORDER BY message_id
          SELECT message_id, search_body
        `;
        assert.deepStrictEqual(rows, [
          { message_id: "broken", search_body: null },
          { message_id: "valid", search_body: "searchable 東京 phrase" },
        ]);

        const hpqlDb = NodeHpqlClient.getHpqlDatabase(sql);
        assert.isDefined(hpqlDb);
        const trigramHits = hpqlDb!.ftsSearch(
          "orchestration_v2_projection_messages",
          "ft_message_trigram",
          "searchable",
          10,
        );
        assert.deepStrictEqual(
          trigramHits.map((hit) => hit.pk),
          ["valid"],
        );
        const cjkHits = hpqlDb!.ftsSearch(
          "orchestration_v2_projection_messages",
          "ft_message_cjk",
          "東京",
          10,
        );
        assert.deepStrictEqual(
          cjkHits.map((hit) => hit.pk),
          ["valid"],
        );
      }).pipe(Effect.provide(memoryLayer)),
  );
});

it.effect("registers pure HPQL schema migrations in migrationManifest", () =>
  Effect.sync(() => {
    assert.deepStrictEqual(migrationManifest, [
      [PURE_HPQL_SCHEMA_VERSION, PURE_HPQL_SCHEMA_NAME],
      [2, "ProgressWrites"],
    ]);
    assert.strictEqual(BUILD_MIGRATION_HEAD, 2);
  }),
);
