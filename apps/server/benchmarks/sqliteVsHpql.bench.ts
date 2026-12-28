// oxlint-disable effecttsgo/node-builtin-import effecttsgo/global-console -- Standalone CLI benchmark script spawning isolated Node processes and emitting JSON.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodePerfHooks from "node:perf_hooks";

const { performance } = NodePerfHooks;

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeHpqlClient from "@t3tools/shared/nodeHpqlClient";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../src/persistence/Migrations.ts";
import { migrateSqliteToHpql } from "../src/persistence/migrateSqliteToHpql.ts";

const THREADS = 400;
const RUNS_PER_THREAD = 5;
const ITEMS_PER_THREAD = 30;
const MESSAGES_PER_THREAD = 20;
const EVENTS_COUNT = 15_000;
const MIXED_WRITE_BATCHES = 120;
const CONCURRENT_READERS = 4;
const POINT_READS = 2_000;
const WINDOW_SCANS = 800;
const FTS_RUNS = 200;

const CODE_SNIPPETS = [
  "parseSyntaxTree authentication_token_refresh WebSocketReconnectHandler",
  "compressBlockLz4 checkpoint_rollback_safety ProviderCommitBatch",
  "scheduleWorkerPool orchestration_v2_projection_turn_items",
  "renderMarkdownChunk incremental_vacuum ThreadHistoryMerge",
  "executeGraphTraverse delegated_task_completion_delivery",
  "indexUnicodeTrigram データベース検索ベンチマーク 高速化テスト",
  "verifyAuthToken café naïve résumé 日本語メッセージ検索",
  "compactSegmentFooter effect_outbox_lane_ordering",
];

function makePayload(kind: string, id: string, idx: number, targetBytes: number): string {
  const snippet = CODE_SNIPPETS[idx % CODE_SNIPPETS.length]!;
  const repeat = Math.max(1, Math.floor((targetBytes - 200) / (snippet.length + 24)));
  const body = Array.from({ length: repeat }, (_, j) => `[${j}] ${snippet} #${idx}`).join("\n");
  return JSON.stringify({
    id,
    kind,
    text: `${snippet} id=${id} seq=${idx}\n${body}`,
    createdBy: idx % 2 === 0 ? "user" : "assistant",
    model: "claude-sonnet-4",
    metadata: { idx, branch: `feat/bench-${idx % 40}`, status: "completed" },
  });
}

function percentile(sorted: ReadonlyArray<number>, p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx]!;
}

function stats(samples: ReadonlyArray<number>) {
  const sorted = [...samples].toSorted((a, b) => a - b);
  return {
    count: sorted.length,
    p50Ms: Number(percentile(sorted, 50).toFixed(3)),
    p95Ms: Number(percentile(sorted, 95).toFixed(3)),
    p99Ms: Number(percentile(sorted, 99).toFixed(3)),
    maxMs: Number((sorted.at(-1) ?? 0).toFixed(3)),
  };
}

function readProcRssMiB() {
  const status = NodeFS.readFileSync("/proc/self/status", "utf8");
  const rss = /^VmRSS:\s+(\d+)\s+kB/m.exec(status);
  const hwm = /^VmHWM:\s+(\d+)\s+kB/m.exec(status);
  return {
    rssMiB: rss ? Number((Number(rss[1]) / 1024).toFixed(1)) : 0,
    peakRssMiB: hwm ? Number((Number(hwm[1]) / 1024).toFixed(1)) : 0,
  };
}

function sqliteBytes(basePath: string): number {
  let total = 0;
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      total += NodeFS.statSync(`${basePath}${suffix}`).size;
    } catch {}
  }
  return total;
}

const FTS_QUERIES = [
  "authentication_token",
  "checkpoint_rollback",
  "ProviderCommitBatch",
  "incremental_vacuum",
  "データベース",
  "日本語メッセージ",
  "WebSocketReconnect",
  "effect_outbox",
];

async function seedAndMigrate(dir: string) {
  const sqlitePath = NodePath.join(dir, "statev2.sqlite");
  const hpqlPath = NodePath.join(dir, "statev2.hpqldb");

  const tSeed0 = performance.now();
  await Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA journal_mode = WAL`;
      yield* sql`PRAGMA synchronous = NORMAL`;
      yield* runMigrations();

      yield* sql.withTransaction(
        Effect.gen(function* () {
          for (let t = 0; t < THREADS; t++) {
            const threadId = `thread-${String(t).padStart(4, "0")}`;
            const projId = `proj-${t % 12}`;
            const ts = `2026-12-${String(1 + (t % 28)).padStart(2, "0")}T12:00:00.000Z`;
            yield* sql`
              INSERT INTO orchestration_v2_projection_threads (
                thread_id, project_id, title, default_provider, runtime_mode,
                interaction_mode, created_at, updated_at, payload_json
              ) VALUES (
                ${threadId}, ${projId}, ${`Thread ${t}: ${CODE_SNIPPETS[t % CODE_SNIPPETS.length]}`},
                'codex', 'full-access', 'default', ${ts}, ${ts},
                ${makePayload("thread", threadId, t, 1500)}
              )
            `;
            for (let r = 0; r < RUNS_PER_THREAD; r++) {
              const runId = `${threadId}-run-${r}`;
              yield* sql`
                INSERT INTO orchestration_v2_projection_runs (
                  run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json
                ) VALUES (
                  ${runId}, ${threadId}, ${r}, 'codex', 'completed', ${ts}, ${ts},
                  ${makePayload("run", runId, t * 10 + r, 1000)}
                )
              `;
            }
            for (let i = 0; i < ITEMS_PER_THREAD; i++) {
              const itemId = `${threadId}-item-${i}`;
              const runId = `${threadId}-run-${i % RUNS_PER_THREAD}`;
              yield* sql`
                INSERT INTO orchestration_v2_projection_turn_items (
                  turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json
                ) VALUES (
                  ${itemId}, ${threadId}, ${runId}, ${i}, 'tool_call', 'completed', ${ts},
                  ${makePayload("turn_item", itemId, t * 50 + i, 3000)}
                )
              `;
            }
            for (let m = 0; m < MESSAGES_PER_THREAD; m++) {
              const msgId = `${threadId}-msg-${m}`;
              const runId = `${threadId}-run-${m % RUNS_PER_THREAD}`;
              const role = m % 2 === 0 ? "user" : "assistant";
              yield* sql`
                INSERT INTO orchestration_v2_projection_messages (
                  message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json
                ) VALUES (
                  ${msgId}, ${threadId}, ${runId}, ${role}, 0, ${ts}, ${ts},
                  ${makePayload("message", msgId, t * 30 + m, 2000)}
                )
              `;
            }
          }
          for (let e = 0; e < EVENTS_COUNT; e++) {
            const threadId = `thread-${String(e % THREADS).padStart(4, "0")}`;
            const eventId = `evt-${String(e).padStart(6, "0")}`;
            yield* sql`
              INSERT INTO orchestration_v2_events (
                event_id, thread_id, event_type, occurred_at, payload_json
              ) VALUES (
                ${eventId}, ${threadId}, 'turn_item.updated', '2026-12-28T12:00:00.000Z',
                ${makePayload("event", eventId, e, 1800)}
              )
            `;
          }
        }),
      );
      yield* sql`PRAGMA wal_checkpoint(TRUNCATE)`;
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: sqlitePath })), Effect.scoped),
  );
  const seedMs = performance.now() - tSeed0;

  const migration = await Effect.runPromise(
    migrateSqliteToHpql(sqlitePath, hpqlPath).pipe(Effect.provide(NodeServices.layer)),
  );

  // Add native HPQL trigram + unicode_cjk FULLTEXT INDEX on messages for apples-to-apples FTS parity
  const hpqlMod = await NodeHpqlClient.loadHpqlEmbeddedModule();
  const ftsDb = hpqlMod.Database.open(hpqlPath, {
    encryption: { mode: "none" },
    durability: "normal",
    cacheBytes: 16 * 1024 * 1024,
    strictIndexes: false,
  });
  const tFtsBuild0 = performance.now();
  ftsDb.executeBatch(`
    TABLE msg_search_hpql {
      message_id str PRIMARY KEY,
      thread_id str,
      body str,
      INDEX idx_thread (thread_id),
      FULLTEXT INDEX idx_trigram (body WEIGHT 1) TOKENIZER trigram,
      FULLTEXT INDEX idx_cjk (body WEIGHT 1) TOKENIZER unicode_cjk
    };
  `);
  const loader = ftsDb.bulkLoader();
  const rows = ftsDb.query(
    "GET orchestration_v2_projection_messages SCAN SELECT message_id, thread_id, payload_json;",
  );
  const chunk: Array<Array<NodeHpqlClient.HpqlValue>> = [];
  for (const r of rows) {
    const parsed = JSON.parse(String(r.payload_json)) as { text?: string };
    chunk.push([String(r.message_id), String(r.thread_id), parsed.text ?? ""]);
    if (chunk.length >= 2000) {
      loader.extend("msg_search_hpql", chunk);
      chunk.length = 0;
      if (loader.bufferedBytes >= 1_200_000) loader.flushChunk();
    }
  }
  if (chunk.length > 0) loader.extend("msg_search_hpql", chunk);
  loader.finish();
  ftsDb.checkpoint();
  ftsDb.compact();
  const hpqlWithFtsBytes = NodeFS.statSync(hpqlPath).size;
  const ftsBuildMs = performance.now() - tFtsBuild0;
  ftsDb.close();

  console.log(
    JSON.stringify({
      phase: "seed+migrate",
      seedMs: Number(seedMs.toFixed(1)),
      migration: {
        tableCount: migration.tableCount,
        totalRows: migration.totalRows,
        durationMs: migration.durationMs,
        rowsPerSec: Math.round((migration.totalRows / Math.max(1, migration.durationMs)) * 1000),
        sqliteMiB: Number((migration.sqliteBytes / (1024 * 1024)).toFixed(2)),
        hpqlMiB: Number((migration.hpqlBytes / (1024 * 1024)).toFixed(2)),
        hpqlWithFtsMiB: Number((hpqlWithFtsBytes / (1024 * 1024)).toFixed(2)),
        compressionRatio: Number((migration.sqliteBytes / migration.hpqlBytes).toFixed(2)),
        compressionRatioWithFts: Number((migration.sqliteBytes / hpqlWithFtsBytes).toFixed(2)),
        ftsIndexBuildMs: Number(ftsBuildMs.toFixed(1)),
      },
    }),
  );
}

async function runSqliteWorkerBench(sqlitePath: string) {
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA busy_timeout = 5000`;
      yield* sql`PRAGMA synchronous = NORMAL`;
      yield* sql`PRAGMA temp_store = MEMORY`;

      // Warm up reader workers
      yield* sql`SELECT thread_id FROM orchestration_v2_projection_threads LIMIT 1`.pipe(
        NodeSqliteClient.readOnly,
      );

      // 1. Point reads (readOnly worker pool)
      const ptSamples: Array<number> = [];
      const tPt0 = performance.now();
      for (let i = 0; i < POINT_READS; i++) {
        const tid = `thread-${String((i * 131) % THREADS).padStart(4, "0")}`;
        const t0 = performance.now();
        yield* sql`SELECT thread_id, title, updated_at, payload_json FROM orchestration_v2_projection_threads WHERE thread_id = ${tid}`.pipe(
          NodeSqliteClient.readOnly,
        );
        ptSamples.push(performance.now() - t0);
      }
      const ptTotalMs = performance.now() - tPt0;

      // 2. Timeline window scans
      const winSamples: Array<number> = [];
      const tWin0 = performance.now();
      for (let i = 0; i < WINDOW_SCANS; i++) {
        const tid = `thread-${String(i % THREADS).padStart(4, "0")}`;
        const t0 = performance.now();
        yield* sql`
          SELECT turn_item_id, ordinal, type, status, payload_json
          FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${tid}
          ORDER BY ordinal DESC, turn_item_id DESC
          LIMIT 25
        `.pipe(NodeSqliteClient.readOnly);
        winSamples.push(performance.now() - t0);
      }
      const winTotalMs = performance.now() - tWin0;

      // 3. FTS5 trigram + CJK search
      const ftsSamples: Array<number> = [];
      const tFts0 = performance.now();
      for (let i = 0; i < FTS_RUNS; i++) {
        const q = FTS_QUERIES[i % FTS_QUERIES.length]!;
        const isCjk = /[\u3040-\u9fff]/.test(q);
        const t0 = performance.now();
        if (isCjk) {
          yield* sql`
            SELECT m.message_id, m.thread_id
            FROM orchestration_v2_message_cjk_search s
            JOIN orchestration_v2_projection_messages m ON m.rowid = s.rowid
            WHERE orchestration_v2_message_cjk_search MATCH ${`"${q}"`}
            LIMIT 25
          `.pipe(NodeSqliteClient.readOnly);
        } else {
          yield* sql`
            SELECT m.message_id, m.thread_id
            FROM orchestration_v2_message_search s
            JOIN orchestration_v2_projection_messages m ON m.rowid = s.rowid
            WHERE orchestration_v2_message_search MATCH ${`"${q}"`}
            LIMIT 25
          `.pipe(NodeSqliteClient.readOnly);
        }
        ftsSamples.push(performance.now() - t0);
      }
      const ftsTotalMs = performance.now() - tFts0;

      // 4. Concurrent mixed workload: EventSink 5-stmt atomic batches + 4 reader fibers
      const writeSamples: Array<number> = [];
      const concReadSamples: Array<number> = [];
      let doneWriting = false;

      const tMixed0 = performance.now();
      const writer = Effect.gen(function* () {
        for (let b = 0; b < MIXED_WRITE_BATCHES; b++) {
          const tid = `thread-${String(b % THREADS).padStart(4, "0")}`;
          const payload = makePayload("turn_item_stream", `${tid}-s-${b}`, b, 8192);
          const t0 = performance.now();
          yield* NodeSqliteClient.withAtomicBatches(sql, (batch) =>
            batch([
              sql`INSERT INTO orchestration_v2_events (event_id, thread_id, event_type, occurred_at, payload_json)
                  VALUES (${`bench-evt-${b}-0`}, ${tid}, 'turn_item.updated', '2026-12-28T15:00:00.000Z', ${payload})`,
              sql`INSERT INTO orchestration_v2_events (event_id, thread_id, event_type, occurred_at, payload_json)
                  VALUES (${`bench-evt-${b}-1`}, ${tid}, 'turn_item.updated', '2026-12-28T15:00:00.000Z', ${payload})`,
              sql`UPDATE orchestration_v2_projection_threads SET updated_at = '2026-12-28T15:00:00.000Z' WHERE thread_id = ${tid}`,
              sql`UPDATE orchestration_v2_projection_turn_items SET payload_json = ${payload}, updated_at = '2026-12-28T15:00:00.000Z'
                  WHERE turn_item_id = ${`${tid}-item-${b % ITEMS_PER_THREAD}`}`,
              sql`UPDATE orchestration_v2_projection_messages SET payload_json = ${payload}, updated_at = '2026-12-28T15:00:00.000Z'
                  WHERE message_id = ${`${tid}-msg-${b % MESSAGES_PER_THREAD}`}`,
            ]),
          );
          writeSamples.push(performance.now() - t0);
        }
        doneWriting = true;
      });

      const makeReader = Effect.fn("bench.sqliteReader")(function* (id: number) {
        let i = 0;
        while (!doneWriting) {
          const tid = `thread-${String((id * 37 + i) % THREADS).padStart(4, "0")}`;
          const t0 = performance.now();
          yield* sql`
            SELECT turn_item_id, ordinal, status
            FROM orchestration_v2_projection_turn_items
            WHERE thread_id = ${tid}
            ORDER BY ordinal DESC
            LIMIT 20
          `.pipe(NodeSqliteClient.readOnly);
          concReadSamples.push(performance.now() - t0);
          i += 1;
        }
      });

      yield* Effect.all(
        [writer, ...Array.from({ length: CONCURRENT_READERS }, (_, idx) => makeReader(idx))],
        { concurrency: "unbounded" },
      );
      const mixedTotalMs = performance.now() - tMixed0;

      const [eventCountRow] = yield* sql<{ readonly c: number }>`
        SELECT COUNT(*) AS c FROM orchestration_v2_events
      `;
      const mem = readProcRssMiB();
      const diskMiB = Number((sqliteBytes(sqlitePath) / (1024 * 1024)).toFixed(2));
      return {
        engine: "node:sqlite (6 workers, T3 Code production config)",
        eventsAfter: Number(eventCountRow?.c ?? 0),
        pointReads: { totalMs: Number(ptTotalMs.toFixed(1)), ...stats(ptSamples) },
        windowScans: { totalMs: Number(winTotalMs.toFixed(1)), ...stats(winSamples) },
        ftsSearch: { totalMs: Number(ftsTotalMs.toFixed(1)), ...stats(ftsSamples) },
        mixedWorkload: {
          totalMs: Number(mixedTotalMs.toFixed(1)),
          writes: stats(writeSamples),
          concurrentReads: stats(concReadSamples),
        },
        diskMiB,
        ...mem,
      };
    }).pipe(
      Effect.provide(
        NodeSqliteClient.layer({ filename: sqlitePath, readerWorker: true, writerWorker: true }),
      ),
      Effect.scoped,
    ),
  );
  console.log(JSON.stringify(result));
}

async function runHpqlBench(hpqlPath: string) {
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const db = NodeHpqlClient.getHpqlDatabase(sql)!;

      // Warm up
      yield* sql`GET orchestration_v2_projection_threads SCAN LIMIT 1 SELECT thread_id`.pipe(
        NodeSqliteClient.readOnly,
      );

      // 1. Point reads (via Effect SqlClient + NodeHpqlClient async)
      const ptSamples: Array<number> = [];
      const tPt0 = performance.now();
      for (let i = 0; i < POINT_READS; i++) {
        const tid = `thread-${String((i * 131) % THREADS).padStart(4, "0")}`;
        const t0 = performance.now();
        yield* sql`GET orchestration_v2_projection_threads WHERE thread_id = ${tid} SELECT thread_id, title, updated_at, payload_json`.pipe(
          NodeSqliteClient.readOnly,
        );
        ptSamples.push(performance.now() - t0);
      }
      const ptTotalMs = performance.now() - tPt0;

      // 2. Timeline window scans
      const winSamples: Array<number> = [];
      const tWin0 = performance.now();
      for (let i = 0; i < WINDOW_SCANS; i++) {
        const tid = `thread-${String(i % THREADS).padStart(4, "0")}`;
        const t0 = performance.now();
        yield* sql`
          GET orchestration_v2_projection_turn_items
          WHERE thread_id = ${tid}
          ORDER BY ordinal DESC, turn_item_id DESC
          LIMIT 25
          SELECT turn_item_id, ordinal, type, status, payload_json
        `.pipe(NodeSqliteClient.readOnly);
        winSamples.push(performance.now() - t0);
      }
      const winTotalMs = performance.now() - tWin0;

      // 3. FTS trigram + unicode_cjk search (BM25F ranked AND earlyStop: true matching LIMIT 25)
      const ftsSamples: Array<number> = [];
      const tFts0 = performance.now();
      for (let i = 0; i < FTS_RUNS; i++) {
        const q = FTS_QUERIES[i % FTS_QUERIES.length]!;
        const isCjk = /[\u3040-\u9fff]/.test(q);
        const t0 = performance.now();
        yield* Effect.promise(() =>
          db.ftsSearchAsync("msg_search_hpql", isCjk ? "idx_cjk" : "idx_trigram", q, {
            limit: 25,
            earlyStop: true,
          }),
        );
        ftsSamples.push(performance.now() - t0);
      }
      const ftsTotalMs = performance.now() - tFts0;

      // 4. Concurrent mixed workload: EventSink 5-stmt atomic batches + 4 concurrent reader fibers
      const writeSamples: Array<number> = [];
      const concReadSamples: Array<number> = [];
      let doneWriting = false;

      const tMixed0 = performance.now();
      const writer = Effect.gen(function* () {
        for (let b = 0; b < MIXED_WRITE_BATCHES; b++) {
          const tid = `thread-${String(b % THREADS).padStart(4, "0")}`;
          const payload = makePayload("turn_item_stream", `${tid}-s-${b}`, b, 8192);
          const t0 = performance.now();
          yield* NodeSqliteClient.withAtomicBatches(sql, (batch) =>
            batch([
              sql`PUT orchestration_v2_events { event_id: ${`bench-evt-${b}-0`}, thread_id: ${tid}, event_type: ${"turn_item.updated"}, occurred_at: ${"2026-12-28T15:00:00.000Z"}, payload_json: ${payload} }`,
              sql`PUT orchestration_v2_events { event_id: ${`bench-evt-${b}-1`}, thread_id: ${tid}, event_type: ${"turn_item.updated"}, occurred_at: ${"2026-12-28T15:00:00.000Z"}, payload_json: ${payload} }`,
              sql`UPDATE orchestration_v2_projection_threads WHERE thread_id = ${tid} SET updated_at = ${"2026-12-28T15:00:00.000Z"}`,
              sql`UPDATE orchestration_v2_projection_turn_items WHERE turn_item_id = ${`${tid}-item-${b % ITEMS_PER_THREAD}`} SET payload_json = ${payload}, updated_at = ${"2026-12-28T15:00:00.000Z"}`,
              sql`UPDATE orchestration_v2_projection_messages WHERE message_id = ${`${tid}-msg-${b % MESSAGES_PER_THREAD}`} SET payload_json = ${payload}, updated_at = ${"2026-12-28T15:00:00.000Z"}`,
            ]),
          );
          writeSamples.push(performance.now() - t0);
        }
        doneWriting = true;
      });

      const makeReader = Effect.fn("bench.hpqlReader")(function* (id: number) {
        let i = 0;
        while (!doneWriting) {
          const tid = `thread-${String((id * 37 + i) % THREADS).padStart(4, "0")}`;
          const t0 = performance.now();
          yield* sql`
            GET orchestration_v2_projection_turn_items
            WHERE thread_id = ${tid}
            ORDER BY ordinal DESC
            LIMIT 20
            SELECT turn_item_id, ordinal, status
          `.pipe(NodeSqliteClient.readOnly);
          concReadSamples.push(performance.now() - t0);
          i += 1;
        }
      });

      yield* Effect.all(
        [writer, ...Array.from({ length: CONCURRENT_READERS }, (_, idx) => makeReader(idx))],
        { concurrency: "unbounded" },
      );
      const mixedTotalMs = performance.now() - tMixed0;

      const [eventCountRow] = yield* sql<{ readonly c: number }>`
        GET orchestration_v2_events SCAN SELECT COUNT(*) AS c
      `;
      yield* Effect.promise(() => db.checkpointAsync());
      const mem = readProcRssMiB();
      const diskMiB = Number((NodeFS.statSync(hpqlPath).size / (1024 * 1024)).toFixed(2));
      return {
        engine: "@hpql/embedded (native HPQL, 1 shared Arc<Database>, 0 workers)",
        eventsAfter: Number(eventCountRow?.c ?? 0),
        pointReads: { totalMs: Number(ptTotalMs.toFixed(1)), ...stats(ptSamples) },
        windowScans: { totalMs: Number(winTotalMs.toFixed(1)), ...stats(winSamples) },
        ftsSearch: { totalMs: Number(ftsTotalMs.toFixed(1)), ...stats(ftsSamples) },
        mixedWorkload: {
          totalMs: Number(mixedTotalMs.toFixed(1)),
          writes: stats(writeSamples),
          concurrentReads: stats(concReadSamples),
        },
        diskMiB,
        ...mem,
      };
    }).pipe(
      Effect.provide(
        NodeHpqlClient.layer({
          filename: hpqlPath,
          dialect: "native",
          cacheBytes: 16 * 1024 * 1024,
        }),
      ),
      Effect.scoped,
    ),
  );
  console.log(JSON.stringify(result));
}

async function runHpqlSqliteModeBench(hpqlPath: string) {
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const db = NodeHpqlClient.getHpqlDatabase(sql)!;

      yield* sql`SELECT thread_id FROM orchestration_v2_projection_threads LIMIT 1`.pipe(
        NodeSqliteClient.readOnly,
      );

      // 1. Point reads (exact unmodified SQLite SQL via PreparedSql)
      const ptSamples: Array<number> = [];
      const tPt0 = performance.now();
      for (let i = 0; i < POINT_READS; i++) {
        const tid = `thread-${String((i * 131) % THREADS).padStart(4, "0")}`;
        const t0 = performance.now();
        yield* sql`SELECT thread_id, title, updated_at, payload_json FROM orchestration_v2_projection_threads WHERE thread_id = ${tid}`.pipe(
          NodeSqliteClient.readOnly,
        );
        ptSamples.push(performance.now() - t0);
      }
      const ptTotalMs = performance.now() - tPt0;

      // 2. Timeline window scans (exact unmodified SQLite SQL via PreparedSql)
      const winSamples: Array<number> = [];
      const tWin0 = performance.now();
      for (let i = 0; i < WINDOW_SCANS; i++) {
        const tid = `thread-${String(i % THREADS).padStart(4, "0")}`;
        const t0 = performance.now();
        yield* sql`
          SELECT turn_item_id, ordinal, type, status, payload_json
          FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${tid}
          ORDER BY ordinal DESC, turn_item_id DESC
          LIMIT 25
        `.pipe(NodeSqliteClient.readOnly);
        winSamples.push(performance.now() - t0);
      }
      const winTotalMs = performance.now() - tWin0;

      // 3. FTS trigram + unicode_cjk search
      const ftsSamples: Array<number> = [];
      const tFts0 = performance.now();
      for (let i = 0; i < FTS_RUNS; i++) {
        const q = FTS_QUERIES[i % FTS_QUERIES.length]!;
        const isCjk = /[\u3040-\u9fff]/.test(q);
        const t0 = performance.now();
        yield* Effect.promise(() =>
          db.ftsSearchAsync("msg_search_hpql", isCjk ? "idx_cjk" : "idx_trigram", q, {
            limit: 25,
            earlyStop: true,
          }),
        );
        ftsSamples.push(performance.now() - t0);
      }
      const ftsTotalMs = performance.now() - tFts0;

      // 4. Concurrent mixed workload (exact unmodified SQLite SQL + executeManyAsync)
      const writeSamples: Array<number> = [];
      const concReadSamples: Array<number> = [];
      let doneWriting = false;

      const tMixed0 = performance.now();
      const writer = Effect.gen(function* () {
        for (let b = 0; b < MIXED_WRITE_BATCHES; b++) {
          const tid = `thread-${String(b % THREADS).padStart(4, "0")}`;
          const payload = makePayload("turn_item_stream", `${tid}-s-${b}`, b, 8192);
          const t0 = performance.now();
          yield* NodeSqliteClient.withAtomicBatches(sql, (batch) =>
            batch([
              sql`INSERT INTO orchestration_v2_events (event_id, thread_id, event_type, occurred_at, payload_json)
                  VALUES (${`bench-sql-evt-${b}-0`}, ${tid}, 'turn_item.updated', '2026-12-28T15:00:00.000Z', ${payload})`,
              sql`INSERT INTO orchestration_v2_events (event_id, thread_id, event_type, occurred_at, payload_json)
                  VALUES (${`bench-sql-evt-${b}-1`}, ${tid}, 'turn_item.updated', '2026-12-28T15:00:00.000Z', ${payload})`,
              sql`UPDATE orchestration_v2_projection_threads SET updated_at = '2026-12-28T15:00:00.000Z' WHERE thread_id = ${tid}`,
              sql`UPDATE orchestration_v2_projection_turn_items SET payload_json = ${payload}, updated_at = '2026-12-28T15:00:00.000Z'
                  WHERE turn_item_id = ${`${tid}-item-${b % ITEMS_PER_THREAD}`}`,
              sql`UPDATE orchestration_v2_projection_messages SET payload_json = ${payload}, updated_at = '2026-12-28T15:00:00.000Z'
                  WHERE message_id = ${`${tid}-msg-${b % MESSAGES_PER_THREAD}`}`,
            ]),
          );
          writeSamples.push(performance.now() - t0);
        }
        doneWriting = true;
      });

      const makeReader = Effect.fn("bench.hpqlSqlReader")(function* (id: number) {
        let i = 0;
        while (!doneWriting) {
          const tid = `thread-${String((id * 37 + i) % THREADS).padStart(4, "0")}`;
          const t0 = performance.now();
          yield* sql`
            SELECT turn_item_id, ordinal, status
            FROM orchestration_v2_projection_turn_items
            WHERE thread_id = ${tid}
            ORDER BY ordinal DESC
            LIMIT 20
          `.pipe(NodeSqliteClient.readOnly);
          concReadSamples.push(performance.now() - t0);
          i += 1;
        }
      });

      yield* Effect.all(
        [writer, ...Array.from({ length: CONCURRENT_READERS }, (_, idx) => makeReader(idx))],
        { concurrency: "unbounded" },
      );
      const mixedTotalMs = performance.now() - tMixed0;

      const [eventCountRow] = yield* sql<{ readonly c: number }>`
        SELECT COUNT(*) AS c FROM orchestration_v2_events
      `;
      yield* Effect.promise(() => db.checkpointAsync());
      const mem = readProcRssMiB();
      const diskMiB = Number((NodeFS.statSync(hpqlPath).size / (1024 * 1024)).toFixed(2));
      return {
        engine: "@hpql/embedded (SQLite-SQL compat, PreparedSql, 0 workers)",
        eventsAfter: Number(eventCountRow?.c ?? 0),
        pointReads: { totalMs: Number(ptTotalMs.toFixed(1)), ...stats(ptSamples) },
        windowScans: { totalMs: Number(winTotalMs.toFixed(1)), ...stats(winSamples) },
        ftsSearch: { totalMs: Number(ftsTotalMs.toFixed(1)), ...stats(ftsSamples) },
        mixedWorkload: {
          totalMs: Number(mixedTotalMs.toFixed(1)),
          writes: stats(writeSamples),
          concurrentReads: stats(concReadSamples),
        },
        diskMiB,
        ...mem,
      };
    }).pipe(
      Effect.provide(
        NodeHpqlClient.layer({
          filename: hpqlPath,
          dialect: "sqlite",
          cacheBytes: 16 * 1024 * 1024,
        }),
      ),
      Effect.scoped,
    ),
  );
  console.log(JSON.stringify(result));
}

const mode = process.argv[2] ?? "all";
const dir =
  process.argv[3] ?? NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-bench-sqlite-hpql-"));

if (mode === "seed") {
  await seedAndMigrate(dir);
} else if (mode === "sqlite") {
  await runSqliteWorkerBench(NodePath.join(dir, "statev2.sqlite"));
} else if (mode === "hpql") {
  const copy = NodePath.join(dir, "statev2-native.hpqldb");
  NodeFS.copyFileSync(NodePath.join(dir, "statev2.hpqldb"), copy);
  await runHpqlBench(copy);
} else if (mode === "hpql-sql") {
  const copy = NodePath.join(dir, "statev2-sqlmode.hpqldb");
  NodeFS.copyFileSync(NodePath.join(dir, "statev2.hpqldb"), copy);
  await runHpqlSqliteModeBench(copy);
} else {
  const script = process.argv[1]!;
  const runChild = (childMode: string) => {
    const out = NodeChildProcess.execFileSync(process.execPath, [script, childMode, dir], {
      cwd: process.cwd(),
      env: process.env,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    });
    return JSON.parse(out.trim().split("\n").at(-1)!);
  };
  try {
    const seeded = runChild("seed");
    const sqlite = runChild("sqlite");
    const hpqlNative = runChild("hpql");
    const hpqlSqliteMode = runChild("hpql-sql");
    console.log(JSON.stringify({ seeded, sqlite, hpqlNative, hpqlSqliteMode }, null, 2));
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
}
