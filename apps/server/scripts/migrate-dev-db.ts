#!/usr/bin/env node

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeOS from "node:os";
import { resolveWorktreeT3Home } from "@t3tools/shared/devHome";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeHpqlClient from "@t3tools/shared/nodeHpqlClient";
import type { HpqlValue } from "@t3tools/shared/nodeHpqlClient";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import {
  HPQL_SCHEMA_BATCH,
  PURE_HPQL_SCHEMA_NAME,
  PURE_HPQL_SCHEMA_VERSION,
} from "../src/persistence/HpqlSchema.ts";
import { runMigrations } from "../src/persistence/Migrations.ts";
import { migrateSqliteToHpql } from "../src/persistence/migrateSqliteToHpql.ts";

export class MigrateDevDbNotInWorktreeError extends Schema.TaggedError<MigrateDevDbNotInWorktreeError>()(
  "MigrateDevDbNotInWorktreeError",
  {},
) {
  override get message(): string {
    return "Not inside a linked git worktree. Pass --base-dir to target an isolated .t3 directory.";
  }
}

export class MigrateDevDbSharedHomeError extends Schema.TaggedError<MigrateDevDbSharedHomeError>()(
  "MigrateDevDbSharedHomeError",
  {},
) {
  override get message(): string {
    return "Refusing to rebuild the shared ~/.t3 database. Use an isolated --base-dir.";
  }
}

export class MigrateDevDbSourceMissingError extends Schema.TaggedError<MigrateDevDbSourceMissingError>()(
  "MigrateDevDbSourceMissingError",
  {
    sourcePath: Schema.String,
  },
) {
  override get message(): string {
    return `Source database does not exist at '${this.sourcePath}'.`;
  }
}

export class MigrateDevDbSourceIsDestinationError extends Schema.TaggedError<MigrateDevDbSourceIsDestinationError>()(
  "MigrateDevDbSourceIsDestinationError",
  {
    sourcePath: Schema.String,
  },
) {
  override get message(): string {
    return `Source database '${this.sourcePath}' resolves to a path this command rewrites. Pick a different --source or --base-dir.`;
  }
}

export class MigrateDevDbLegacySourceError extends Schema.TaggedError<MigrateDevDbLegacySourceError>()(
  "MigrateDevDbLegacySourceError",
  {
    sourcePath: Schema.String,
    legacyThreads: Schema.Number,
  },
) {
  override get message(): string {
    return `Source database '${this.sourcePath}' holds ${this.legacyThreads} legacy threads the server has not imported into V2 yet, which this command cannot carry over. Start a server once on a T3 home holding a copy of it so it imports them, then pass the userdata/statev2.hpqldb that server leaves behind as --source.`;
  }
}

export class MigrateDevDbServerRunningError extends Schema.TaggedError<MigrateDevDbServerRunningError>()(
  "MigrateDevDbServerRunningError",
  {
    databasePath: Schema.String,
    pid: Schema.Number,
  },
) {
  override get message(): string {
    return `Dev database at '${this.databasePath}' is open by a running server (pid ${this.pid} per server-runtime.json). Stop that server first; if that pid is not actually a T3 server (stale descriptor, reused pid), delete the server-runtime.json next to the database and retry.`;
  }
}

export class MigrateDevDbDestinationBusyError extends Schema.TaggedError<MigrateDevDbDestinationBusyError>()(
  "MigrateDevDbDestinationBusyError",
  {
    databasePath: Schema.String,
    reason: Schema.Literals(["write-locked", "wal-held", "seed-running"]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    if (this.reason === "seed-running") {
      return `Dev database at '${this.databasePath}' is busy: another seed is running. Try again after it finishes.`;
    }
    const detail =
      this.reason === "write-locked"
        ? "the database is write-locked"
        : "another connection is holding its storage handle";
    return `Dev database at '${this.databasePath}' looks in use (${detail}). Stop the dev server first and retry.`;
  }
}

export class MigrateDevDbPhaseError extends Schema.TaggedError<MigrateDevDbPhaseError>()(
  "MigrateDevDbPhaseError",
  {
    phase: Schema.Literals(["lock", "snapshot", "prune", "compact", "migrate"]),
    databasePath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `migrate-dev-db failed during ${this.phase} on '${this.databasePath}'.`;
  }
}

export interface RunMigrateDevDbInput {
  readonly baseDir?: string | undefined;
  readonly source?: string | undefined;
  readonly projects: number;
  readonly threadsPerProject: number;
}

export interface RunMigrateDevDbOptions {
  /** Test override for the directory writes must never target. */
  readonly sharedHome?: string | undefined;
}

interface KeptProject {
  readonly title: string;
  readonly threads: number;
}

const HPQL_LOCK_CHUNK_BYTES = 64 * 1024 * 1024;
const BULK_COPY_BATCH_ROWS = 8_192;
const DELETE_IN_BATCH_SIZE = 500;
const SQLITE_MAGIC = "SQLite format 3\0";

const isHpqlAlreadyOpenError = (cause: unknown): boolean => {
  if (typeof cause !== "object" || cause === null) return false;
  const code = "code" in cause ? cause.code : undefined;
  const message = cause instanceof Error ? cause.message : String(cause);
  return code === "STORAGE" && /already open|lock|busy/i.test(message);
};

const removeDatabaseFiles = Effect.fn("removeDatabaseFiles")(function* (databasePath: string) {
  const fs = yield* FileSystem.FileSystem;
  for (const suffix of ["", "-wal", "-shm"]) {
    yield* fs.remove(`${databasePath}${suffix}`).pipe(Effect.orElseSucceed(() => undefined));
  }
});

const ServerRuntimeState = Schema.fromJsonString(Schema.Struct({ pid: Schema.Number }));
const decodeServerRuntimeState = Schema.decodeEffect(ServerRuntimeState);

const isProcessAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

const isSqliteFile = Effect.fn("isSqliteFile")(function* (filePath: string) {
  const fs = yield* FileSystem.FileSystem;
  const bytes = yield* fs.readFile(filePath).pipe(Effect.orElseSucceed(() => new Uint8Array(0)));
  if (bytes.byteLength < SQLITE_MAGIC.length) return false;
  return new TextDecoder().decode(bytes.subarray(0, SQLITE_MAGIC.length)) === SQLITE_MAGIC;
});

// The runtime PID catches idle servers; an exclusive HPQL open catches any remaining writer.
const ensureNotInUse = Effect.fn("ensureDevDbNotInUse")(function* (databasePath: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const runtimeStatePath = path.join(path.dirname(databasePath), "server-runtime.json");
  const runtimeState = yield* fs
    .readFileString(runtimeStatePath)
    .pipe(Effect.flatMap(decodeServerRuntimeState), Effect.option);
  if (Option.isSome(runtimeState) && isProcessAlive(runtimeState.value.pid)) {
    return yield* new MigrateDevDbServerRunningError({
      databasePath,
      pid: runtimeState.value.pid,
    });
  }

  if (!(yield* fs.exists(databasePath))) {
    return;
  }
  const hpqlModule = yield* Effect.tryPromise({
    try: () => NodeHpqlClient.loadHpqlEmbeddedModule(),
    catch: (cause) =>
      new MigrateDevDbDestinationBusyError({
        databasePath,
        reason: "write-locked",
        cause,
      }),
  });
  yield* Effect.try({
    try: () => {
      const db = hpqlModule.Database.open(databasePath, {
        encryption: { mode: "none" },
        strictIndexes: true,
      });
      db.close();
    },
    catch: (cause) =>
      new MigrateDevDbDestinationBusyError({
        databasePath,
        reason: "write-locked",
        cause,
      }),
  });
});

// Every kind startup recovery resumes, so a copied family never starts work by itself. The record
// fails typecheck when a kind is added and not listed here.
const RECOVERY_KIND_SET = {
  "queued-runs": true,
  runtime: true,
  "restart-continuations": true,
  "subagent-results": true,
  "delegated-completions": true,
  "unread-steers": true,
} satisfies Record<ProjectionStore.ProjectionRecoveryKind, true>;
const RECOVERY_KINDS = Object.keys(
  RECOVERY_KIND_SET,
) as ReadonlyArray<ProjectionStore.ProjectionRecoveryKind>;

const CLEARED_TABLES: ReadonlyArray<string> = [
  "scheduled_task_webhook_pending",
  "scheduled_task_webhook_replay_keys",
  "scheduled_task_webhook_deliveries",
  "scheduled_task_webhook_relay_deliveries",
  "scheduled_tasks",
  "orchestration_v2_effect_outbox",
  "orchestration_v2_thread_launch_workflows",
  "orchestration_command_receipts",
  "provider_session_runtime",
  "auth_sessions",
  "auth_pairing_links",
  "peer_environment_links",
];

const PROVIDER_SESSIONS_TABLE = "orchestration_v2_projection_provider_sessions";

const parseJsonObject = (raw: string | null | undefined): Record<string, unknown> | undefined => {
  if (typeof raw !== "string") return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
};

const rootThreadIdOf = (threadId: string, payload: Record<string, unknown> | undefined): string => {
  const lineage = payload?.lineage;
  if (typeof lineage === "object" && lineage !== null && !Array.isArray(lineage)) {
    const rootThreadId = (lineage as Record<string, unknown>).rootThreadId;
    if (typeof rootThreadId === "string" && rootThreadId.length > 0) return rootThreadId;
  }
  return threadId;
};

// Settled threads stay: they are most of real history, and the UI shows them. A fork stays listed
// when its source is archived, so a family is visible while any listed member is (matching
// isListedThreadLineage: subagents, side chats and workflow steps are never listed).
const isVisibleThreadMember = (
  deletedAt: string | null,
  payload: Record<string, unknown> | undefined,
): boolean => {
  if (deletedAt !== null) return false;
  if (payload === undefined) return true;
  if (payload.deletedAt !== null && payload.deletedAt !== undefined) return false;
  if (payload.archivedAt !== null && payload.archivedAt !== undefined) return false;
  const lineage = payload.lineage;
  if (typeof lineage === "object" && lineage !== null && !Array.isArray(lineage)) {
    const rec = lineage as Record<string, unknown>;
    if (rec.relationshipToParent === "subagent") return false;
    if (rec.sideChat === true || rec.sideChat === 1) return false;
    if (rec.workflowStep === true || rec.workflowStep === 1) return false;
  }
  return true;
};

const defaultValueForColType = (colType: string, nullable: boolean): HpqlValue => {
  if (nullable) return null;
  const lower = colType.toLowerCase();
  if (lower.startsWith("bool")) return false;
  if (lower.startsWith("i") || lower.startsWith("u")) return 0;
  if (lower.startsWith("f")) return 0;
  if (lower.startsWith("bytes") || lower.startsWith("blob") || lower.startsWith("varbinary")) {
    return new Uint8Array(0);
  }
  return "";
};

const checkLegacyThreadGuard = (
  db: NodeHpqlClient.HpqlDatabase,
  sourcePath: string,
  tableSet: ReadonlySet<string>,
  filtered: boolean,
): MigrateDevDbLegacySourceError | undefined => {
  if (!tableSet.has("projection_threads")) return undefined;
  const [pending] = filtered
    ? db.query<{ readonly count: number | bigint }>(`
        GET projection_threads AS thread SCAN
        WHERE NOT EXISTS (
          GET orchestration_events AS event
          WHERE event.application_event_version = 2
            AND event.aggregate_kind = 'thread'
            AND event.stream_id = thread.thread_id
            AND event.event_type = 'thread.created'
          SELECT 1
        )
        SELECT COUNT(*) AS count;
      `)
    : db.query<{ readonly count: number | bigint }>(
        "GET projection_threads SCAN SELECT COUNT(*) AS count;",
      );
  const legacyThreads = Number(pending?.count ?? 0);
  return legacyThreads > 0
    ? new MigrateDevDbLegacySourceError({ sourcePath, legacyThreads })
    : undefined;
};

const copySourceSlice = Effect.fn("copyDevDbSourceSlice")(function* (
  sourcePath: string,
  snapshotPath: string,
) {
  if (yield* isSqliteFile(sourcePath)) {
    yield* migrateSqliteToHpql(sourcePath, snapshotPath).pipe(
      Effect.mapError(
        (cause) =>
          new MigrateDevDbPhaseError({ phase: "snapshot", databasePath: sourcePath, cause }),
      ),
    );
    const hpqlModule = yield* Effect.tryPromise({
      try: () => NodeHpqlClient.loadHpqlEmbeddedModule(),
      catch: (cause) =>
        new MigrateDevDbPhaseError({ phase: "snapshot", databasePath: snapshotPath, cause }),
    });
    const guardError = yield* Effect.try({
      try: () => {
        const db = hpqlModule.Database.open(snapshotPath, {
          readOnly: true,
          encryption: { mode: "none" },
          strictIndexes: true,
        });
        try {
          const tableSet = new Set(
            db
              .query<{ readonly table_name: string }>("GET _hpql_tables SCAN SELECT table_name;")
              .map((row) => row.table_name),
          );
          return checkLegacyThreadGuard(
            db,
            sourcePath,
            tableSet,
            tableSet.has("orchestration_v2_projection_threads"),
          );
        } finally {
          db.close();
        }
      },
      catch: (cause) =>
        new MigrateDevDbPhaseError({ phase: "snapshot", databasePath: snapshotPath, cause }),
    });
    if (guardError !== undefined) return yield* guardError;
    return;
  }

  const hpqlModule = yield* Effect.tryPromise({
    try: () => NodeHpqlClient.loadHpqlEmbeddedModule(),
    catch: (cause) =>
      new MigrateDevDbPhaseError({ phase: "snapshot", databasePath: sourcePath, cause }),
  });

  const legacyError = yield* Effect.tryPromise({
    try: async (): Promise<MigrateDevDbLegacySourceError | undefined> => {
      const sourceDb = hpqlModule.Database.open(sourcePath, {
        readOnly: true,
        encryption: { mode: "none" },
        strictIndexes: true,
      });
      let snapshotDb: NodeHpqlClient.HpqlDatabase | undefined;
      try {
        const sourceTables = new Set(
          sourceDb
            .query<{ readonly table_name: string }>("GET _hpql_tables SCAN SELECT table_name;")
            .map((row) => row.table_name),
        );
        const filtered = sourceTables.has("orchestration_v2_projection_threads");
        const guardError = checkLegacyThreadGuard(sourceDb, sourcePath, sourceTables, filtered);
        if (guardError !== undefined) return guardError;

        const copiedThreads = new Set<string>();
        if (filtered) {
          const threadRows = sourceDb.query<{
            readonly thread_id: string;
            readonly deleted_at: string | null;
            readonly payload_json: string;
          }>(
            "GET orchestration_v2_projection_threads SCAN SELECT thread_id, deleted_at, payload_json;",
          );
          const rootByThread = new Map<string, string>();
          const visibleRoots = new Set<string>();
          for (const row of threadRows) {
            const payload = parseJsonObject(row.payload_json);
            const rootId = rootThreadIdOf(row.thread_id, payload);
            rootByThread.set(row.thread_id, rootId);
            if (isVisibleThreadMember(row.deleted_at, payload)) {
              visibleRoots.add(rootId);
            }
          }
          for (const [threadId, rootId] of rootByThread) {
            if (visibleRoots.has(rootId) && rootByThread.has(rootId)) {
              copiedThreads.add(threadId);
            }
          }
        }

        snapshotDb = hpqlModule.Database.open(snapshotPath, {
          encryption: { mode: "none" },
          cacheBytes: 0,
          searchCacheBytes: 0,
          durability: "none",
          strictIndexes: true,
        });
        snapshotDb.executeBatch(HPQL_SCHEMA_BATCH);
        snapshotDb.execute(
          "PUT t3_schema_migrations { migration_id: $1, name: $2 } ON CONFLICT (migration_id) NOTHING;",
          [PURE_HPQL_SCHEMA_VERSION, PURE_HPQL_SCHEMA_NAME],
        );

        const cleared = new Set(CLEARED_TABLES);
        const targetTables = snapshotDb
          .query<{ readonly table_name: string }>("GET _hpql_tables SCAN SELECT table_name;")
          .map((row) => row.table_name)
          .filter((name) => name !== "t3_schema_migrations" && !cleared.has(name));

        const loader = snapshotDb.bulkLoader();
        for (const tableName of targetTables) {
          if (!sourceTables.has(tableName)) continue;

          const targetCols = snapshotDb.query<{
            readonly column_name: string;
            readonly col_type: string;
            readonly nullable: boolean;
          }>(
            "GET _hpql_columns SCAN WHERE table_name = $1 ORDER BY ordinal SELECT column_name, col_type, nullable;",
            [tableName],
          );
          const sourceCols = sourceDb.query<{
            readonly column_name: string;
          }>("GET _hpql_columns SCAN WHERE table_name = $1 ORDER BY ordinal SELECT column_name;", [
            tableName,
          ]);
          const sourceColSet = new Set(sourceCols.map((c) => c.column_name));
          const selectedSourceCols = targetCols
            .filter((c) => sourceColSet.has(c.column_name))
            .map((c) => c.column_name);
          if (selectedSourceCols.length === 0) continue;

          const sourceIdx = new Map<string, number>();
          selectedSourceCols.forEach((col, i) => sourceIdx.set(col, i));
          const threadCol = targetCols.find((c) => c.column_name === "thread_id");
          const threadIdx = sourceIdx.get("thread_id");
          const aggKindIdx = sourceIdx.get("aggregate_kind");
          const streamIdIdx = sourceIdx.get("stream_id");

          const selectSql = `GET \`${tableName}\` SCAN SELECT ${selectedSourceCols.map((c) => `\`${c}\``).join(", ")};`;
          const rows =
            sourceDb.queryValues !== undefined
              ? sourceDb.queryValues(selectSql)
              : sourceDb
                  .query<Record<string, HpqlValue>>(selectSql)
                  .map((r) => selectedSourceCols.map((c) => r[c] ?? null));

          const batch: Array<Array<HpqlValue>> = [];
          for (const raw of rows) {
            if (filtered) {
              if (
                tableName === "orchestration_events" &&
                aggKindIdx !== undefined &&
                streamIdIdx !== undefined
              ) {
                const kind = raw[aggKindIdx];
                const streamId = raw[streamIdIdx];
                if (
                  kind === "thread" &&
                  (typeof streamId !== "string" || !copiedThreads.has(streamId))
                ) {
                  continue;
                }
              } else if (
                threadCol !== undefined &&
                threadIdx !== undefined &&
                tableName !== PROVIDER_SESSIONS_TABLE
              ) {
                const tid = raw[threadIdx];
                if (tid === null || tid === undefined) {
                  if (!threadCol.nullable) continue;
                } else if (typeof tid !== "string" || !copiedThreads.has(tid)) {
                  continue;
                }
              }
            }
            const outRow = targetCols.map((col) => {
              const idx = sourceIdx.get(col.column_name);
              if (idx === undefined) return defaultValueForColType(col.col_type, col.nullable);
              const val = raw[idx];
              if (val === null || val === undefined) {
                return defaultValueForColType(col.col_type, col.nullable);
              }
              return val;
            });
            batch.push(outRow);
            if (batch.length >= BULK_COPY_BATCH_ROWS) {
              if (loader.extendAsync !== undefined) {
                await loader.extendAsync(tableName, batch);
              } else {
                loader.extend(tableName, batch);
              }
              batch.length = 0;
              if (loader.bufferedBytes >= HPQL_LOCK_CHUNK_BYTES) {
                await loader.flushChunkAsync();
              }
            }
          }
          if (batch.length > 0) {
            if (loader.extendAsync !== undefined) {
              await loader.extendAsync(tableName, batch);
            } else {
              loader.extend(tableName, batch);
            }
            batch.length = 0;
          }
          if (loader.bufferedBytes >= HPQL_LOCK_CHUNK_BYTES) {
            await loader.flushChunkAsync();
          }
        }
        await loader.finishAsync();
        await snapshotDb.checkpointAsync();
        return undefined;
      } finally {
        try {
          if (snapshotDb !== undefined && !snapshotDb.isClosed) snapshotDb.close();
        } catch {
          // Ignore close error on cleanup path.
        }
        try {
          if (!sourceDb.isClosed) sourceDb.close();
        } catch {
          // Ignore close error on cleanup path.
        }
      }
    },
    catch: (cause) =>
      new MigrateDevDbPhaseError({ phase: "snapshot", databasePath: sourcePath, cause }),
  });

  if (legacyError !== undefined) return yield* legacyError;
});

/**
 * Threads a server started on this database would resume by itself: every startup recovery kind,
 * plus latest-run failures and recovery choices, which usage-limit recovery can resume.
 */
export const resumableThreadIds = Effect.fn("resumableDevDbThreadIds")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const recovery = yield* Effect.forEach(RECOVERY_KINDS, (kind) =>
    projections.getRecoveryThreadIds(kind),
  );
  const failedOrRecovering = yield* sql<{ readonly thread_id: string }>`
    GET orchestration_v2_projection_runs AS r SCAN
    WHERE r.status = 'failed'
      AND r.ordinal = (
        GET orchestration_v2_projection_runs AS latest
        WHERE latest.thread_id = r.thread_id
        SELECT MAX(latest.ordinal)
      )
    SELECT r.thread_id
    UNION
    GET orchestration_v2_projection_threads SCAN
    WHERE json_valid(payload_json) = 1
      AND json_extract(payload_json, '$.limitRecovery') IS NOT NULL
    SELECT thread_id
  `;
  return [
    ...new Set<string>([...recovery.flat(), ...failedOrRecovering.map((row) => row.thread_id)]),
  ];
});

export class MigrateDevDbResumableWorkError extends Schema.TaggedError<MigrateDevDbResumableWorkError>()(
  "MigrateDevDbResumableWorkError",
  { databasePath: Schema.String, threads: Schema.Number },
) {
  override get message() {
    return `${this.databasePath} still holds ${this.threads} threads a server would resume.`;
  }
}

const chunkArray = <T>(items: ReadonlyArray<T>, size: number): Array<ReadonlyArray<T>> => {
  const chunks: Array<ReadonlyArray<T>> = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
};

/**
 * Drops, in place, every thread family a server started on `databasePath` would resume, and fails
 * if any remain. A database seeded by an older checkout can miss a recovery kind added since.
 */
export const dropResumableFamilies = Effect.fn("dropResumableDevDbFamilies")(function* (
  databasePath: string,
  options: RunMigrateDevDbOptions = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  // A symlink, `..` or another letter case can name the live database; compare where they lead.
  const resolve = (file: string) =>
    fs.realPath(file).pipe(
      Effect.catch(() =>
        fs
          .realPath(path.dirname(file))
          .pipe(Effect.map((dir) => path.join(dir, path.basename(file)))),
      ),
      Effect.orElseSucceed(() => path.resolve(file)),
    );
  const comparable = (resolved: string) =>
    platform === "linux" ? resolved : resolved.toLowerCase();
  // A hard link has its own path, so the file itself is compared too.
  const identity = (file: string) =>
    fs.stat(file).pipe(
      Effect.map((info) => Option.map(info.ino, (ino) => `${info.dev}:${ino}`)),
      Effect.orElseSucceed(() => Option.none<string>()),
    );
  const sharedHome = path.resolve(options.sharedHome ?? path.join(NodeOS.homedir(), ".t3"));
  const liveCandidates = [
    path.join(sharedHome, "userdata", "statev2.hpqldb"),
    path.join(sharedHome, "userdata", "statev2.sqlite"),
  ];
  const target = yield* resolve(databasePath);
  const livePaths = yield* Effect.forEach(liveCandidates, resolve);
  const targetIdentity = yield* identity(target);
  const liveIdentities = yield* Effect.forEach(
    [...liveCandidates, `${liveCandidates[1]}-wal`, `${liveCandidates[1]}-shm`],
    identity,
  );
  if (
    livePaths.some((live) => comparable(target) === comparable(live)) ||
    (Option.isSome(targetIdentity) &&
      liveIdentities.some(
        (candidate) => Option.isSome(candidate) && candidate.value === targetIdentity.value,
      ))
  ) {
    return yield* new MigrateDevDbSharedHomeError();
  }
  // Beside the real file, where a running server keeps its runtime state.
  yield* ensureNotInUse(target);
  return yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const resumable = yield* resumableThreadIds();
    if (resumable.length > 0) {
      const resumableSet = new Set(resumable);
      const allThreads = yield* sql<{
        readonly thread_id: string;
        readonly payload_json: string;
      }>`GET orchestration_v2_projection_threads SCAN SELECT thread_id, payload_json`;
      const resumableRoots = new Set<string>();
      const rootByThread = new Map<string, string>();
      for (const row of allThreads) {
        const rootId = rootThreadIdOf(row.thread_id, parseJsonObject(row.payload_json));
        rootByThread.set(row.thread_id, rootId);
        if (resumableSet.has(row.thread_id)) resumableRoots.add(rootId);
      }
      const familySet = new Set<string>(resumable);
      for (const [threadId, rootId] of rootByThread) {
        if (resumableRoots.has(rootId)) familySet.add(threadId);
      }
      const familyIds = [...familySet];

      const threadTables = yield* sql<{ readonly table_name: string }>`
        GET _hpql_columns SCAN
        WHERE column_name = 'thread_id'
          AND table_name <> ${PROVIDER_SESSIONS_TABLE}
        SELECT table_name
      `;
      const bindings = yield* sql<{
        readonly provider_session_id: string;
        readonly thread_id: string;
      }>`
        GET orchestration_v2_projection_provider_session_bindings SCAN
        SELECT provider_session_id, thread_id
      `;
      const keptBoundSessions = new Set<string>();
      for (const row of bindings) {
        if (!familySet.has(row.thread_id)) {
          keptBoundSessions.add(row.provider_session_id);
        }
      }
      const sessions = yield* sql<{
        readonly provider_session_id: string;
        readonly thread_id: string | null;
      }>`
        GET orchestration_v2_projection_provider_sessions SCAN
        SELECT provider_session_id, thread_id
      `;
      const droppableSessionIds = sessions
        .filter(
          (row) =>
            row.thread_id !== null &&
            familySet.has(row.thread_id) &&
            !keptBoundSessions.has(row.provider_session_id),
        )
        .map((row) => row.provider_session_id);

      yield* sql.withTransaction(
        Effect.gen(function* () {
          for (const batch of chunkArray(familyIds, DELETE_IN_BATCH_SIZE)) {
            for (const { table_name: name } of threadTables) {
              yield* sql`DELETE ${sql(name)} SCAN WHERE thread_id IN ${sql.in(batch)}`;
            }
            yield* sql`
              DELETE orchestration_v2_projection_context_transfers SCAN
              WHERE source_thread_id IN ${sql.in(batch)}
                 OR target_thread_id IN ${sql.in(batch)}
            `;
            yield* sql`
              DELETE orchestration_events
              WHERE aggregate_kind = 'thread'
                AND stream_id IN ${sql.in(batch)}
            `;
          }
          for (const batch of chunkArray(droppableSessionIds, DELETE_IN_BATCH_SIZE)) {
            yield* sql`
              DELETE orchestration_v2_projection_provider_sessions
              WHERE provider_session_id IN ${sql.in(batch)}
            `;
          }
        }),
      );
    }
    const left = yield* resumableThreadIds();
    if (left.length > 0) {
      return yield* new MigrateDevDbResumableWorkError({ databasePath, threads: left.length });
    }
    return resumable.length;
  }).pipe(
    Effect.provide(
      ProjectionStore.layer.pipe(
        Layer.provideMerge(
          NodeHpqlClient.layer({ filename: target, dialect: "native", strictIndexes: true }),
        ),
      ),
    ),
  );
});

const stripPullRequestWatches = (payloadJson: string): string | undefined => {
  const parsed = parseJsonObject(payloadJson);
  if (parsed === undefined || !Array.isArray(parsed.pullRequests)) return undefined;
  let changed = false;
  const pullRequests = parsed.pullRequests.map((entry) => {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return entry;
    if (!("watch" in entry)) return entry;
    changed = true;
    const { watch: _watch, ...rest } = entry as Record<string, unknown>;
    return rest;
  });
  return changed ? JSON.stringify({ ...parsed, pullRequests }) : undefined;
};

const stripRunOnSettleScripts = (scriptsJson: string): string | undefined => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(scriptsJson);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed)) return undefined;
  let changed = false;
  const next = parsed.map((entry) => {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return entry;
    if (!("runOnSettle" in entry)) return entry;
    changed = true;
    const { runOnSettle: _runOnSettle, ...rest } = entry as Record<string, unknown>;
    return rest;
  });
  return changed ? JSON.stringify(next) : undefined;
};

const pruneSnapshot = Effect.fn("pruneDevDbSnapshot")(function* (input: RunMigrateDevDbInput) {
  const sql = yield* SqlClient.SqlClient;

  const liveThreads = new Set(yield* resumableThreadIds());
  const allThreads = yield* sql<{
    readonly thread_id: string;
    readonly project_id: string;
    readonly updated_at: string;
    readonly deleted_at: string | null;
    readonly payload_json: string;
  }>`
    GET orchestration_v2_projection_threads SCAN
    SELECT thread_id, project_id, updated_at, deleted_at, payload_json
  `;
  const allProjects = yield* sql<{
    readonly project_id: string;
    readonly title: string;
    readonly updated_at: string;
    readonly deleted_at: string | null;
    readonly scripts_json: string;
  }>`
    GET projection_projects SCAN
    SELECT project_id, title, updated_at, deleted_at, scripts_json
  `;

  // Group threads into whole families to preserve fork and subagent lineage reads.
  const threadById = new Map(allThreads.map((row) => [row.thread_id, row]));
  const familyMembers = new Map<string, Array<(typeof allThreads)[number]>>();
  for (const row of allThreads) {
    const rootId = rootThreadIdOf(row.thread_id, parseJsonObject(row.payload_json));
    const list = familyMembers.get(rootId) ?? [];
    list.push(row);
    familyMembers.set(rootId, list);
  }

  interface StoppedFamily {
    readonly rootId: string;
    readonly projectId: string;
    readonly updatedAt: string;
    readonly size: number;
    readonly memberIds: ReadonlyArray<string>;
  }
  const stoppedFamilies: Array<StoppedFamily> = [];
  for (const [rootId, members] of familyMembers) {
    const root = threadById.get(rootId);
    if (root === undefined) continue;
    const hasVisibleMember = members.some((member) =>
      isVisibleThreadMember(member.deleted_at, parseJsonObject(member.payload_json)),
    );
    if (!hasVisibleMember) continue;
    if (members.some((member) => liveThreads.has(member.thread_id))) continue;
    let maxUpdatedAt = members[0]!.updated_at;
    for (const member of members) {
      if (member.updated_at > maxUpdatedAt) maxUpdatedAt = member.updated_at;
    }
    stoppedFamilies.push({
      rootId,
      projectId: root.project_id,
      updatedAt: maxUpdatedAt,
      size: members.length,
      memberIds: members.map((member) => member.thread_id),
    });
  }

  const lastStoppedByProject = new Map<string, string>();
  for (const family of stoppedFamilies) {
    const prev = lastStoppedByProject.get(family.projectId);
    if (prev === undefined || family.updatedAt > prev) {
      lastStoppedByProject.set(family.projectId, family.updatedAt);
    }
  }

  const activeProjects = allProjects
    .filter((project) => project.deleted_at === null)
    .toSorted((a, b) => {
      const aLast = lastStoppedByProject.get(a.project_id);
      const bLast = lastStoppedByProject.get(b.project_id);
      const aNull = aLast === undefined ? 1 : 0;
      const bNull = bLast === undefined ? 1 : 0;
      if (aNull !== bNull) return aNull - bNull;
      const aKey = aLast ?? a.updated_at;
      const bKey = bLast ?? b.updated_at;
      return aKey < bKey ? 1 : aKey > bKey ? -1 : 0;
    });
  const keptProjectIds = new Set(
    activeProjects.slice(0, input.projects).map((project) => project.project_id),
  );

  const keptThreadIds = new Set<string>();
  const familiesByProject = new Map<string, Array<StoppedFamily>>();
  for (const family of stoppedFamilies) {
    if (!keptProjectIds.has(family.projectId)) continue;
    // One orchestrator family can hold hundreds of subagents and most of the database,
    // so a family larger than the limit is skipped.
    if (family.size > input.threadsPerProject) continue;
    const list = familiesByProject.get(family.projectId) ?? [];
    list.push(family);
    familiesByProject.set(family.projectId, list);
  }
  for (const families of familiesByProject.values()) {
    families.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
    for (const family of families.slice(0, input.threadsPerProject)) {
      for (const memberId of family.memberIds) {
        keptThreadIds.add(memberId);
      }
    }
  }

  const threadTables = yield* sql<{ readonly table_name: string }>`
    GET _hpql_columns SCAN
    WHERE column_name = 'thread_id'
      AND table_name <> ${PROVIDER_SESSIONS_TABLE}
    SELECT table_name
  `;
  const bindings = yield* sql<{
    readonly provider_session_id: string;
    readonly thread_id: string;
  }>`
    GET orchestration_v2_projection_provider_session_bindings SCAN
    SELECT provider_session_id, thread_id
  `;
  const keptBoundSessions = new Set<string>();
  for (const row of bindings) {
    if (keptThreadIds.has(row.thread_id)) {
      keptBoundSessions.add(row.provider_session_id);
    }
  }
  const allSessions = yield* sql<{
    readonly provider_session_id: string;
    readonly thread_id: string | null;
  }>`
    GET orchestration_v2_projection_provider_sessions SCAN
    SELECT provider_session_id, thread_id
  `;
  const dropSessionIds = allSessions
    .filter(
      (row) =>
        (row.thread_id === null || !keptThreadIds.has(row.thread_id)) &&
        !keptBoundSessions.has(row.provider_session_id),
    )
    .map((row) => row.provider_session_id);

  const dropProjectIds = allProjects
    .filter((project) => !keptProjectIds.has(project.project_id))
    .map((project) => project.project_id);

  const keptThreadList = [...keptThreadIds];
  const keptProjectList = [...keptProjectIds];

  yield* sql.withTransaction(
    Effect.gen(function* () {
      for (const batch of chunkArray(dropProjectIds, DELETE_IN_BATCH_SIZE)) {
        yield* sql`DELETE projection_projects WHERE project_id IN ${sql.in(batch)}`;
      }
      for (const batch of chunkArray(dropSessionIds, DELETE_IN_BATCH_SIZE)) {
        yield* sql`
          DELETE orchestration_v2_projection_provider_sessions
          WHERE provider_session_id IN ${sql.in(batch)}
        `;
      }
      for (const { table_name: name } of threadTables) {
        if (keptThreadList.length === 0) {
          yield* sql`DELETE ${sql(name)} SCAN WHERE true`;
        } else {
          yield* sql`DELETE ${sql(name)} SCAN WHERE thread_id NOT IN ${sql.in(keptThreadList)}`;
        }
      }
      if (keptThreadList.length === 0) {
        yield* sql`DELETE orchestration_v2_projection_context_transfers SCAN WHERE true`;
        yield* sql`DELETE orchestration_events SCAN WHERE aggregate_kind = 'thread'`;
      } else {
        yield* sql`
          DELETE orchestration_v2_projection_context_transfers SCAN
          WHERE source_thread_id NOT IN ${sql.in(keptThreadList)}
             OR target_thread_id NOT IN ${sql.in(keptThreadList)}
        `;
        yield* sql`
          DELETE orchestration_events SCAN
          WHERE aggregate_kind = 'thread'
            AND stream_id NOT IN ${sql.in(keptThreadList)}
        `;
      }
      if (keptProjectList.length === 0) {
        yield* sql`DELETE orchestration_events SCAN WHERE aggregate_kind = 'project'`;
      } else {
        yield* sql`
          DELETE orchestration_events SCAN
          WHERE aggregate_kind = 'project'
            AND stream_id NOT IN ${sql.in(keptProjectList)}
        `;
      }

      for (const thread of allThreads) {
        if (!keptThreadIds.has(thread.thread_id)) continue;
        const stripped = stripPullRequestWatches(thread.payload_json);
        if (stripped !== undefined) {
          yield* sql`
            UPDATE orchestration_v2_projection_threads
            WHERE thread_id = ${thread.thread_id}
            SET payload_json = ${stripped}
          `;
        }
      }
      // Copied threads keep their real worktree paths, where a settle script would run.
      for (const project of allProjects) {
        if (!keptProjectIds.has(project.project_id)) continue;
        const stripped = stripRunOnSettleScripts(project.scripts_json);
        if (stripped !== undefined) {
          yield* sql`
            UPDATE projection_projects
            WHERE project_id = ${project.project_id}
            SET scripts_json = ${stripped}
          `;
        }
      }
      for (const table of CLEARED_TABLES) {
        yield* sql`DELETE ${sql(table)} SCAN WHERE true`;
      }
    }),
  );

  const keptProjects = yield* sql<{ readonly title: string; readonly threads: number }>`
    GET projection_projects AS p SCAN
    ORDER BY p.updated_at DESC
    SELECT
      p.title,
      (
        GET orchestration_v2_projection_threads AS t
        WHERE t.project_id = p.project_id
        SELECT COUNT(*)
      ) AS threads
  `;
  const [events] = yield* sql<{ readonly count: number }>`
    GET orchestration_events SCAN SELECT COUNT(*) AS count
  `;

  return {
    projects: keptProjects.map((row) => ({
      title: row.title,
      threads: Number(row.threads),
    })) as ReadonlyArray<KeptProject>,
    eventCount: Number(events?.count ?? 0),
  };
});

export const runMigrateDevDb = Effect.fn("runMigrateDevDb")(function* (
  input: RunMigrateDevDbInput,
  options: RunMigrateDevDbOptions = {},
) {
  if (input.projects < 1 || input.threadsPerProject < 0) {
    return yield* Effect.die("projects must be >= 1 and threadsPerProject >= 0");
  }
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const sharedHome = path.resolve(options.sharedHome ?? path.join(NodeOS.homedir(), ".t3"));
  const defaultHpqlSource = path.join(sharedHome, "userdata", "statev2.hpqldb");
  const defaultSqliteSource = path.join(sharedHome, "userdata", "statev2.sqlite");
  const sourcePath =
    input.source !== undefined
      ? path.resolve(input.source)
      : (yield* fs.exists(defaultHpqlSource))
        ? defaultHpqlSource
        : (yield* fs.exists(defaultSqliteSource))
          ? defaultSqliteSource
          : defaultHpqlSource;

  const baseDir =
    input.baseDir !== undefined
      ? path.resolve(input.baseDir)
      : yield* resolveWorktreeT3Home(process.cwd());
  if (baseDir === undefined) {
    return yield* new MigrateDevDbNotInWorktreeError();
  }
  const stateDir = path.join(baseDir, "userdata");
  const databasePath = path.join(stateDir, "statev2.hpqldb");
  const snapshotPath = `${databasePath}.migrate-dev-db-tmp`;
  const lockPath = path.join(stateDir, "migrate-dev-db-lock.hpqldb");

  if (!(yield* fs.exists(sourcePath))) {
    return yield* new MigrateDevDbSourceMissingError({ sourcePath });
  }
  const [canonicalBaseDir, canonicalSharedHome] = yield* Effect.all([
    fs.realPath(baseDir).pipe(Effect.orElseSucceed(() => baseDir)),
    fs.realPath(sharedHome).pipe(Effect.orElseSucceed(() => sharedHome)),
  ]);
  if (canonicalBaseDir === canonicalSharedHome) {
    return yield* new MigrateDevDbSharedHomeError();
  }
  // The seed deletes or writes each of these paths; reject sources resolving to any of them.
  const canonicalSourcePath = yield* fs
    .realPath(sourcePath)
    .pipe(Effect.orElseSucceed(() => sourcePath));
  for (const destination of [databasePath, snapshotPath, lockPath]) {
    const canonicalDestination = yield* fs
      .realPath(destination)
      .pipe(Effect.orElseSucceed(() => destination));
    if (canonicalSourcePath === canonicalDestination) {
      return yield* new MigrateDevDbSourceIsDestinationError({ sourcePath });
    }
  }

  yield* fs.makeDirectory(stateDir, { recursive: true });
  const hpqlModule = yield* Effect.tryPromise({
    try: () => NodeHpqlClient.loadHpqlEmbeddedModule(),
    catch: (cause) => new MigrateDevDbPhaseError({ phase: "lock", databasePath, cause }),
  });
  // Held until the seed exits so a second seed cannot delete this one's snapshot or destination.
  yield* Effect.acquireRelease(
    Effect.try({
      try: () =>
        hpqlModule.Database.open(lockPath, {
          encryption: { mode: "none" },
          durability: "none",
          strictIndexes: true,
        }),
      catch: (cause) =>
        isHpqlAlreadyOpenError(cause)
          ? new MigrateDevDbDestinationBusyError({ databasePath, reason: "seed-running", cause })
          : new MigrateDevDbPhaseError({ phase: "lock", databasePath, cause }),
    }),
    (db) => Effect.sync(() => db.close()),
  );

  const wrapPhase =
    (phase: MigrateDevDbPhaseError["phase"], phaseDatabasePath: string) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.mapError(
          (cause) => new MigrateDevDbPhaseError({ phase, databasePath: phaseDatabasePath, cause }),
        ),
      );

  yield* removeDatabaseFiles(snapshotPath);
  const { executedMigrations, pruned } = yield* Effect.gen(function* () {
    yield* Console.log(`Copying visible threads from ${sourcePath} (read-only)...`);
    yield* copySourceSlice(canonicalSourcePath, snapshotPath);
    yield* ensureNotInUse(databasePath);

    yield* Console.log("Running migrations on the snapshot...");
    const executed = yield* runMigrations().pipe(
      Effect.provide(
        NodeHpqlClient.layer({ filename: snapshotPath, dialect: "native", strictIndexes: true }),
      ),
      wrapPhase("migrate", snapshotPath),
    );

    yield* Console.log(
      `Pruning to ${input.projects} projects, ${input.threadsPerProject} stopped threads each...`,
    );
    const result = yield* pruneSnapshot(input).pipe(
      Effect.provide(
        ProjectionStore.layer.pipe(
          Layer.provideMerge(
            NodeHpqlClient.layer({
              filename: snapshotPath,
              dialect: "native",
              strictIndexes: true,
            }),
          ),
        ),
      ),
      wrapPhase("prune", snapshotPath),
    );

    yield* Console.log(`Compacting into ${databasePath}...`);
    yield* Effect.tryPromise({
      try: async () => {
        const db = hpqlModule.Database.open(snapshotPath, {
          encryption: { mode: "none" },
          strictIndexes: true,
        });
        try {
          await db.compactAsync();
          await db.checkpointAsync();
        } finally {
          db.close();
        }
      },
      catch: (cause) => new MigrateDevDbPhaseError({ phase: "compact", databasePath, cause }),
    });
    // A server may have started during pruning; re-check before replacing its database.
    yield* ensureNotInUse(databasePath);
    yield* removeDatabaseFiles(databasePath);
    yield* fs.rename(snapshotPath, databasePath).pipe(wrapPhase("compact", databasePath));
    return { executedMigrations: executed, pruned: result };
  }).pipe(Effect.ensuring(removeDatabaseFiles(snapshotPath)));
  yield* fs.chmod(databasePath, 0o600);

  const size = (yield* fs.stat(databasePath)).size;
  return {
    databasePath,
    sizeBytes: Number(size),
    projects: pruned.projects,
    eventCount: pruned.eventCount,
    executedMigrations: executedMigrations.map(([id, name]) => `${id}_${name}`),
  };
}, Effect.scoped);

const formatSize = (bytes: number): string =>
  bytes >= 1024 * 1024
    ? `${(bytes / (1024 * 1024)).toFixed(1)} MB`
    : `${(bytes / 1024).toFixed(0)} KB`;

export const migrateDevDbCommand = Command.make(
  "migrate-dev-db",
  {
    projects: Flag.Int("projects").pipe(
      Flag.withDefault(5),
      Flag.withDescription("How many recently updated projects to keep."),
    ),
    threadsPerProject: Flag.Int("threads-per-project").pipe(
      Flag.withDefault(10),
      Flag.withDescription(
        "How many recent stopped threads, with their forks and subagents, to keep per project. A family with more threads than this is skipped.",
      ),
    ),
    baseDir: Flag.String("base-dir").pipe(
      Flag.optional,
      Flag.withDescription("Isolated .t3 directory. Defaults to the current worktree's .t3."),
    ),
    source: Flag.String("source").pipe(
      Flag.optional,
      Flag.withDescription("Source database. Defaults to ~/.t3/userdata/statev2.hpqldb."),
    ),
    dropResumable: Flag.String("drop-resumable").pipe(
      Flag.optional,
      Flag.withDescription(
        "Only drop, in place, the thread families a server started on this database would resume, and fail if any remain. Copies only; never the live database.",
      ),
    ),
  },
  ({ projects, threadsPerProject, baseDir, source, dropResumable }) =>
    Effect.gen(function* () {
      if (Option.isSome(dropResumable)) {
        const dropped = yield* dropResumableFamilies(dropResumable.value);
        yield* Console.log(`Dropped ${dropped} resumable threads.`);
        return;
      }
      const result = yield* runMigrateDevDb({
        projects,
        threadsPerProject,
        baseDir: Option.getOrUndefined(baseDir),
        source: Option.getOrUndefined(source),
      });
      yield* Console.log("");
      yield* Console.log(
        `Dev database ready: ${result.databasePath} (${formatSize(result.sizeBytes)})`,
      );
      for (const project of result.projects) {
        yield* Console.log(`  ${project.title}: ${project.threads} threads`);
      }
      yield* Console.log(`  ${result.eventCount} orchestration events kept`);
      yield* Console.log(
        result.executedMigrations.length === 0
          ? "  Migrations: already current (no new migrations in this checkout)"
          : `  Migrations applied: ${result.executedMigrations.join(", ")}`,
      );
    }),
).pipe(
  Command.withDescription(
    "Rebuild the worktree dev database from a pruned snapshot of the real ~/.t3 data, then run migrations.",
  ),
);

if (import.meta.main) {
  Command.run(migrateDevDbCommand, { version: "0.0.0" }).pipe(
    Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layerDigest)),
    NodeRuntime.runMain,
  );
}
