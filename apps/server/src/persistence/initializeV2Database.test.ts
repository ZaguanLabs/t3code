// oxlint-disable effecttsgo/node-builtin-import -- seeds legacy V1 SQLite databases through node:sqlite DatabaseSync in temp directories
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as NodeHpqlClient from "@t3tools/shared/nodeHpqlClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as LegacyV1ThreadImporter from "../orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "./Sqlite.ts";
import { initializeV2Database } from "./initializeV2Database.ts";

const seedLegacyV1Sqlite = (sourcePath: string, threadId: string) => {
  const v1 = new NodeSqlite.DatabaseSync(sourcePath);
  try {
    v1.exec(`
      CREATE TABLE effect_sql_migrations (
        migration_id INTEGER PRIMARY KEY,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        name TEXT NOT NULL
      );
      INSERT INTO effect_sql_migrations (migration_id, name) VALUES (52, 'LegacyHead');
      CREATE TABLE projection_projects (
        project_id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        workspace_root TEXT NOT NULL,
        scripts_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        tracked_folders_json TEXT NOT NULL DEFAULT '[]'
      );
      CREATE TABLE projection_threads (
        thread_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        title TEXT NOT NULL,
        model_selection_json TEXT,
        runtime_mode TEXT NOT NULL,
        interaction_mode TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE projection_thread_messages (
        message_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        role TEXT NOT NULL,
        text TEXT NOT NULL,
        is_streaming INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
    v1.prepare(
      `INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
       VALUES ('project', 'Project', '/tmp/project', '[]', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
    ).run();
    v1.prepare(
      `INSERT INTO projection_threads (thread_id, project_id, title, model_selection_json, runtime_mode, interaction_mode, created_at, updated_at)
       VALUES (?, 'project', 'V1 thread', '{"instanceId":"codex","model":"gpt-5.4"}', 'full-access', 'default', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
    ).run(threadId);
    const insertMessage = v1.prepare(
      `INSERT INTO projection_thread_messages (message_id, thread_id, role, text, is_streaming, created_at, updated_at)
       VALUES (?, ?, ?, ?, 0, ?, ?)`,
    );
    for (let index = 0; index < 6; index++) {
      insertMessage.run(
        `message-${index}`,
        threadId,
        index % 2 ? "assistant" : "user",
        `Text ${index}`,
        `2026-01-0${index + 1}T00:00:00.000Z`,
        `2026-01-0${index + 1}T00:00:00.000Z`,
      );
    }
  } finally {
    v1.close();
  }
};

it.effect(
  "migrates legacy V1 SQLite to pure HPQL, imports transcripts lazily, and preserves both databases",
  () => {
    const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-v1-v2-"));
    const sourcePath = NodePath.join(directory, "state.sqlite");
    const destinationPath = NodePath.join(directory, "statev2.hpqldb");
    const threadId = ThreadId.make("legacy-thread");

    return Effect.gen(function* () {
      seedLegacyV1Sqlite(sourcePath, threadId);
      const original = NodeFS.readFileSync(sourcePath);
      const config = yield* ServerConfig.ServerConfig;
      const layerDatabase = SqlitePersistence.layerConfig.pipe(
        Layer.provide(ServerConfig.layer({ ...config, dbPath: destinationPath })),
      );
      const layerStores = Layer.mergeAll(
        EventStore.layer,
        ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
      ).pipe(Layer.provideMerge(layerDatabase));
      const layerSink = EventSink.layer.pipe(Layer.provide(layerStores));
      const layerImporter = LegacyV1ThreadImporter.layer.pipe(
        Layer.provideMerge(Layer.mergeAll(layerStores, layerSink)),
      );
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const legacy = yield* LegacyV1ThreadImporter.LegacyV1ThreadImporter;
        yield* legacy.reconcileShells;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const shell = yield* projections.getThreadProjection(threadId);
        assert.equal(shell.thread.id, threadId);
        assert.deepEqual(
          shell.messages.map((message) => message.text),
          ["Text 4", "Text 5"],
        );
        const pending = yield* sql`
          GET orchestration_v2_legacy_imports SCAN SELECT transcript_imported_at
        `;
        assert.equal(pending[0]?.transcript_imported_at, null);
        yield* legacy.ensureTranscript(threadId);
        const transcript = yield* projections.getThreadProjection(threadId);
        assert.deepEqual(
          transcript.messages.map((message) => message.text),
          ["Text 0", "Text 1", "Text 2", "Text 3", "Text 4", "Text 5"],
        );
        const imported = yield* sql`
          GET orchestration_v2_legacy_imports SCAN SELECT imported_message_count, transcript_imported_at
        `;
        assert.equal(imported[0]?.imported_message_count, 6);
        assert.isNotNull(imported[0]?.transcript_imported_at);
        yield* sql`TABLE v2_work { text str PRIMARY KEY }`;
        yield* sql`PUT v2_work { text: 'Keep V2 work' }`;
      }).pipe(Effect.provide(layerImporter));

      assert.deepEqual(NodeFS.readFileSync(sourcePath), original);
      const v1 = new NodeSqlite.DatabaseSync(sourcePath);
      try {
        assert.equal(
          v1.prepare("SELECT MAX(migration_id) AS id FROM effect_sql_migrations").get()?.id,
          52,
        );
        assert.equal(
          v1
            .prepare(
              "SELECT count(*) AS count FROM sqlite_master WHERE name = 'orchestration_v2_legacy_imports'",
            )
            .get()?.count,
          0,
        );
        v1.exec("UPDATE projection_threads SET title = 'Continued in V1'");
      } finally {
        v1.close();
      }
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        assert.equal((yield* sql`GET v2_work SCAN SELECT text`)[0]?.text, "Keep V2 work");
        assert.equal((yield* sql`GET projection_threads SCAN SELECT title`)[0]?.title, "V1 thread");
      }).pipe(Effect.provide(layerDatabase));
    }).pipe(
      Effect.provide(
        ServerConfig.layerTest(directory, directory).pipe(Layer.provideMerge(NodeServices.layer)),
      ),
      Effect.ensuring(
        Effect.sync(() => NodeFS.rmSync(directory, { recursive: true, force: true })),
      ),
    );
  },
);

it.effect("includes committed WAL data and does not publish a failed migration", () => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-v2-snapshot-"));
  const sourcePath = NodePath.join(directory, "state.sqlite");
  const destinationPath = NodePath.join(directory, "statev2.hpqldb");
  return Effect.gen(function* () {
    NodeFS.writeFileSync(sourcePath, "invalid SQLite");
    const failure = yield* Effect.flip(initializeV2Database(destinationPath));
    assert.equal(failure._tag, "V2DatabaseImportError");
    assert.isFalse(Predicate.isTagged(failure.cause, "V2DatabaseImportError"));
    assert.isFalse(NodeFS.existsSync(destinationPath));
    NodeFS.unlinkSync(sourcePath);

    const source = new NodeSqlite.DatabaseSync(sourcePath);
    try {
      source.exec(`
        PRAGMA journal_mode=WAL;
        CREATE TABLE projection_thread_messages (
          message_id TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL,
          role TEXT NOT NULL,
          text TEXT NOT NULL,
          is_streaming INTEGER NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        INSERT INTO projection_thread_messages VALUES
          ('m-1', 't-1', 'user', 'committed', 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
        BEGIN;
        INSERT INTO projection_thread_messages VALUES
          ('m-2', 't-1', 'user', 'uncommitted', 0, '2026-01-02T00:00:00.000Z', '2026-01-02T00:00:00.000Z');
      `);
      yield* initializeV2Database(destinationPath);
      const rows = yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return yield* sql<{ readonly text: string }>`
          GET projection_thread_messages SCAN SELECT text
        `;
      }).pipe(
        Effect.provide(
          NodeHpqlClient.layer({
            filename: destinationPath,
            dialect: "native",
            strictIndexes: true,
            readonly: true,
          }),
        ),
      );
      assert.deepEqual(
        rows.map((row) => row.text),
        ["committed"],
      );
      source.exec("ROLLBACK");
    } finally {
      source.close();
    }
  }).pipe(
    Effect.provide(NodeServices.layer),
    Effect.ensuring(Effect.sync(() => NodeFS.rmSync(directory, { recursive: true, force: true }))),
  );
});

it.effect("migrates a V1 database that already uses incremental auto_vacuum", () => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-v2-incremental-"));
  const sourcePath = NodePath.join(directory, "state.sqlite");
  const destinationPath = NodePath.join(directory, "statev2.hpqldb");
  const source = new NodeSqlite.DatabaseSync(sourcePath);
  source.exec(`
    PRAGMA auto_vacuum=INCREMENTAL;
    PRAGMA journal_mode=WAL;
    CREATE TABLE projection_thread_messages (
      message_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      role TEXT NOT NULL,
      text TEXT NOT NULL,
      is_streaming INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    INSERT INTO projection_thread_messages VALUES
      ('m-1', 't-1', 'user', 'kept', 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
  `);
  source.close();
  return Effect.gen(function* () {
    yield* initializeV2Database(destinationPath);
    const rows = yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return yield* sql<{ readonly text: string }>`
        GET projection_thread_messages SCAN SELECT text
      `;
    }).pipe(
      Effect.provide(
        NodeHpqlClient.layer({
          filename: destinationPath,
          dialect: "native",
          strictIndexes: true,
          readonly: true,
        }),
      ),
    );
    assert.deepEqual(rows, [{ text: "kept" }]);
  }).pipe(
    Effect.provide(NodeServices.layer),
    Effect.ensuring(Effect.sync(() => NodeFS.rmSync(directory, { recursive: true, force: true }))),
  );
});

it.effect("starts fresh without V1 and never imports over existing V2 HPQL state", () => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-v2-fresh-"));
  const destinationPath = NodePath.join(directory, "userdata", "statev2.hpqldb");
  return Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const layerDatabase = SqlitePersistence.layerConfig.pipe(
      Layer.provide(ServerConfig.layer({ ...config, dbPath: destinationPath })),
    );
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`TABLE v2_work { text str PRIMARY KEY }`;
      yield* sql`PUT v2_work { text: 'fresh V2 work' }`;
    }).pipe(Effect.provide(layerDatabase));
    const sourcePath = NodePath.join(NodePath.dirname(destinationPath), "state.sqlite");
    assert.isFalse(NodeFS.existsSync(sourcePath));
    NodeFS.writeFileSync(sourcePath, "This source must never be opened once V2 exists");
    yield* initializeV2Database(destinationPath);
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      assert.equal((yield* sql`GET v2_work SCAN SELECT text`)[0]?.text, "fresh V2 work");
    }).pipe(Effect.provide(layerDatabase));
  }).pipe(
    Effect.provide(
      ServerConfig.layerTest(directory, directory).pipe(Layer.provideMerge(NodeServices.layer)),
    ),
    Effect.ensuring(Effect.sync(() => NodeFS.rmSync(directory, { recursive: true, force: true }))),
  );
});
