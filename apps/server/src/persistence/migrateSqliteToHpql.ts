import * as NodeSqlite from "node:sqlite";

import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as NodeHpqlClient from "@t3tools/shared/nodeHpqlClient";
import type { HpqlValue } from "@t3tools/shared/nodeHpqlClient";

import { HPQL_SCHEMA_BATCH, PURE_HPQL_SCHEMA_VERSION } from "./HpqlSchema.ts";
import { migrationManifest } from "./Migrations.ts";

export class SqliteToHpqlMigrationError extends Schema.TaggedError<SqliteToHpqlMigrationError>()(
  "SqliteToHpqlMigrationError",
  {
    sourcePath: Schema.String,
    destinationPath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    if (this.sourcePath === this.destinationPath) {
      return `Could not upgrade legacy HPQL database at ${this.sourcePath} to pure HPQL. The original database was not modified.`;
    }
    return `Could not migrate SQLite database at ${this.sourcePath} to HPQL at ${this.destinationPath}. The source SQLite database was not modified.`;
  }
}

const isSqliteToHpqlMigrationError = Schema.is(SqliteToHpqlMigrationError);

export interface SqliteToHpqlMigrationResult {
  readonly migrated: boolean;
  readonly tableCount: number;
  readonly indexCount: number;
  readonly triggerCount: number;
  readonly totalRows: number;
  readonly sqliteBytes: number;
  readonly hpqlBytes: number;
  readonly durationMs: number;
  readonly skippedExpressionIndexes: ReadonlyArray<string>;
}

export interface MigrateSqliteToHpqlOptions {
  readonly modulePath?: string | undefined;
  readonly encryption?: NodeHpqlClient.HpqlEncryptionOption | undefined;
  readonly chunkBytes?: number | undefined;
  readonly compact?: boolean | undefined;
}

const DEFAULT_BULK_CHUNK_BYTES = 128 * 1024 * 1024;
const BULK_EXTEND_BATCH_ROWS = 16_384;

const isProcessAlive = (pid: number): boolean => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
};

const removeAbandonedImports = Effect.fn("removeAbandonedHpqlImports")(function* (
  directory: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const entries = yield* fs.readDirectory(directory).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed([]),
    ),
  );
  for (const entry of entries) {
    const match = /^\.hpql-import-(\d+)-/.exec(entry);
    if (match === null || isProcessAlive(Number(match[1]))) continue;
    yield* fs.remove(path.join(directory, entry), { recursive: true });
  }
});

const quoteSqliteIdent = (name: string): string => `"${name.replaceAll('"', '""')}"`;

type HpqlColumnKind = "i64" | "f64" | "bytes" | "bool" | "str";

export const mapSqliteTypeToHpql = (rawType: string): HpqlColumnKind => {
  const upper = rawType.trim().toUpperCase();
  if (upper === "ENUM" || upper.startsWith("ENUM(")) return "str";
  if (upper === "BOOL" || upper === "BOOLEAN") return "bool";
  if (upper.includes("INT") || upper === "I64" || upper === "I32" || upper === "I16") return "i64";
  if (upper.includes("REAL") || upper.includes("FLOA") || upper.includes("DOUB") || upper === "F64")
    return "f64";
  if (upper.includes("BLOB") || upper.includes("BYTE")) return "bytes";
  return "str";
};

const coerceValue = (raw: unknown, kind: HpqlColumnKind, nullable: boolean): HpqlValue => {
  if (raw === null || raw === undefined) {
    if (nullable) return null;
    if (kind === "bool") return false;
    if (kind === "i64") return 0;
    if (kind === "f64") return 0;
    if (kind === "bytes") return new Uint8Array(0);
    return "";
  }
  if (kind === "bool") {
    return typeof raw === "boolean" ? raw : Number(raw) !== 0;
  }
  if (kind === "i64") {
    if (typeof raw === "bigint") return raw;
    if (typeof raw === "number") return Number.isFinite(raw) ? Math.trunc(raw) : 0;
    if (typeof raw === "string") {
      const trimmed = raw.trim();
      if (/^-?\d+$/.test(trimmed)) {
        const asNumber = Number(trimmed);
        if (Number.isSafeInteger(asNumber)) return asNumber;
        try {
          return BigInt(trimmed);
        } catch {
          return 0;
        }
      }
    }
    const n = Number(raw);
    return Number.isFinite(n) ? Math.trunc(n) : 0;
  }
  if (kind === "f64") {
    const n = Number(raw);
    return Number.isFinite(n) ? n : 0;
  }
  if (kind === "bytes") {
    if (raw instanceof Uint8Array) return raw;
    if (ArrayBuffer.isView(raw)) {
      return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
    }
    return new TextEncoder().encode(String(raw));
  }
  if (typeof raw === "string") return raw;
  if (raw instanceof Uint8Array) return new TextDecoder().decode(raw);
  return String(raw);
};

const isExcludedThreadPayload = (
  deletedAt: unknown,
  archivedAt: unknown,
  payloadJson: unknown,
): boolean => {
  if (deletedAt !== null && deletedAt !== undefined) return true;
  if (archivedAt !== null && archivedAt !== undefined) return true;
  if (typeof payloadJson !== "string") return false;
  try {
    const parsed = JSON.parse(payloadJson) as Record<string, unknown>;
    const lineage = parsed.lineage as Record<string, unknown> | undefined;
    if (lineage) {
      if (lineage.relationshipToParent === "subagent") return true;
      if (lineage.sideChat === true || lineage.sideChat === 1) return true;
      if (lineage.workflowStep === true || lineage.workflowStep === 1) return true;
    }
    if (
      parsed.delegatedFrom &&
      typeof parsed.delegatedFrom === "object" &&
      !Array.isArray(parsed.delegatedFrom)
    ) {
      return true;
    }
    const handoff = parsed.handoff as Record<string, unknown> | undefined;
    if (handoff?.state === "departed") return true;
  } catch {
    // Malformed JSON stays searchable unless archived/deleted.
  }
  return false;
};

const sqliteTotalFileBytes = Effect.fn("sqliteTotalFileBytes")(function* (sourcePath: string) {
  const fs = yield* FileSystem.FileSystem;
  let total = 0;
  for (const suffix of ["", "-wal", "-shm"]) {
    const stat = yield* fs.stat(`${sourcePath}${suffix}`).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.undefined,
      ),
    );
    if (stat !== undefined) total += Number(stat.size);
  }
  return total;
});

/**
 * Imports a legacy SQLite T3 Code database into a clean pure-HPQL database file using
 * HPQL's native schema, covering indexes, and built-in FULLTEXT indexes.
 */
export const migrateSqliteToHpql = Effect.fn("migrateSqliteToHpql")(function* (
  sourcePath: string,
  destinationPath: string,
  options: MigrateSqliteToHpqlOptions = {},
): Effect.fn.Return<
  SqliteToHpqlMigrationResult,
  SqliteToHpqlMigrationError,
  FileSystem.FileSystem | Path.Path
> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const startedAtMs = yield* Clock.currentTimeMillis;
  const directory = path.dirname(destinationPath);
  const chunkBytes = Math.max(4 * 1024 * 1024, options.chunkBytes ?? DEFAULT_BULK_CHUNK_BYTES);

  const failMigration = (cause: unknown) =>
    new SqliteToHpqlMigrationError({ sourcePath, destinationPath, cause });

  yield* removeAbandonedImports(directory).pipe(Effect.ignore({ log: true }));

  if (yield* fs.exists(destinationPath).pipe(Effect.mapError(failMigration))) {
    const hpqlStat = yield* fs.stat(destinationPath).pipe(Effect.mapError(failMigration));
    const sqliteBytes = yield* sqliteTotalFileBytes(sourcePath).pipe(Effect.orElseSucceed(() => 0));
    return {
      migrated: false,
      tableCount: 0,
      indexCount: 0,
      triggerCount: 0,
      totalRows: 0,
      sqliteBytes,
      hpqlBytes: Number(hpqlStat.size),
      durationMs: 0,
      skippedExpressionIndexes: [],
    };
  }

  if (!(yield* fs.exists(sourcePath).pipe(Effect.mapError(failMigration)))) {
    return {
      migrated: false,
      tableCount: 0,
      indexCount: 0,
      triggerCount: 0,
      totalRows: 0,
      sqliteBytes: 0,
      hpqlBytes: 0,
      durationMs: 0,
      skippedExpressionIndexes: [],
    };
  }

  const sqliteBytes = yield* sqliteTotalFileBytes(sourcePath).pipe(Effect.mapError(failMigration));

  return yield* Effect.gen(function* () {
    const tempDir = yield* fs.makeTempDirectoryScoped({
      directory,
      prefix: `.hpql-import-${process.pid}-`,
    });
    const stagedPath = path.join(tempDir, path.basename(destinationPath));

    const hpqlModule = yield* Effect.tryPromise({
      try: () => NodeHpqlClient.loadHpqlEmbeddedModule(options.modulePath),
      catch: failMigration,
    });

    const stats = yield* Effect.tryPromise({
      try: async () => {
        const sqlite = new NodeSqlite.DatabaseSync(sourcePath, { readOnly: true });
        let hpql: NodeHpqlClient.HpqlDatabase | undefined;
        try {
          hpql = hpqlModule.Database.open(stagedPath, {
            encryption: options.encryption ?? { mode: "none" },
            cacheBytes: 0,
            searchCacheBytes: 0,
            durability: "none",
            strictIndexes: true,
          });
          hpql.executeBatch(HPQL_SCHEMA_BATCH);
          for (const [migrationId, migrationName] of migrationManifest) {
            hpql.execute(
              "PUT t3_schema_migrations { migration_id: $1, name: $2 } ON CONFLICT (migration_id) NOTHING;",
              [migrationId, migrationName],
            );
          }

          const hpqlTables = hpql
            .query<{ readonly table_name: string }>("GET _hpql_tables SCAN SELECT table_name;")
            .map((r) => String(r.table_name))
            .filter((name) => name !== "t3_schema_migrations");

          const sqliteTableRows = sqlite
            .prepare(
              "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
            )
            .all() as Array<{ readonly name: string }>;
          const sqliteTableSet = new Set(sqliteTableRows.map((r) => r.name));

          // Pre-compute excluded thread IDs for message search_body computation.
          const excludedThreads = new Set<string>();
          if (sqliteTableSet.has("orchestration_v2_projection_threads")) {
            const threadRows = sqlite
              .prepare(
                "SELECT thread_id, deleted_at, archived_at, payload_json FROM orchestration_v2_projection_threads",
              )
              .all() as Array<{
              readonly thread_id: string;
              readonly deleted_at: unknown;
              readonly archived_at: unknown;
              readonly payload_json: unknown;
            }>;
            for (const row of threadRows) {
              if (isExcludedThreadPayload(row.deleted_at, row.archived_at, row.payload_json)) {
                excludedThreads.add(row.thread_id);
              }
            }
          }

          const loader = hpql.bulkLoader();
          const expectedCounts = new Map<string, number>();
          let totalRows = 0;
          let migratedTables = 0;

          for (const tableName of hpqlTables) {
            if (!sqliteTableSet.has(tableName)) continue;

            const hpqlCols = hpql.query<{
              readonly column?: string;
              readonly name?: string;
              readonly column_name?: string;
              readonly type?: string;
              readonly data_type?: string;
              readonly nullable?: boolean | number;
            }>(`SHOW COLUMNS FROM \`${tableName}\`;`);

            const sqliteCols = new Set(
              (
                sqlite.prepare(`PRAGMA table_info(${quoteSqliteIdent(tableName)})`).all() as Array<{
                  readonly name: string;
                }>
              ).map((c) => c.name),
            );

            const colDefs = hpqlCols.map((c) => {
              const name = String(c.column ?? c.name ?? c.column_name ?? "");
              const kind = mapSqliteTypeToHpql(String(c.type ?? c.data_type ?? "str"));
              const nullable = Boolean(c.nullable);
              return { name, kind, nullable, inSource: sqliteCols.has(name) };
            });

            const selectCols = colDefs.filter((c) => c.inSource).map((c) => c.name);
            if (selectCols.length === 0) continue;

            const sourceIndex = new Map<string, number>();
            selectCols.forEach((col, i) => sourceIndex.set(col, i));

            const stmt = sqlite.prepare(
              `SELECT ${selectCols.map(quoteSqliteIdent).join(", ")} FROM ${quoteSqliteIdent(tableName)}`,
            );
            stmt.setReturnArrays(true);

            const isMessages = tableName === "orchestration_v2_projection_messages";
            const isOutbox = tableName === "orchestration_v2_effect_outbox";
            const batch: Array<Array<HpqlValue>> = [];
            let batchBytes = 0;
            let tableRows = 0;

            for (const rawRow of stmt.iterate()) {
              const arr = rawRow as unknown as ReadonlyArray<unknown>;
              const threadId = isMessages ? String(arr[sourceIndex.get("thread_id")!] ?? "") : "";
              const threadExcluded = isMessages && excludedThreads.has(threadId);
              const converted = colDefs.map((col) => {
                if (isMessages && col.name === "thread_excluded") {
                  return threadExcluded;
                }
                if (isMessages && col.name === "search_body") {
                  // HPQL v0.9.2+ BulkLoader evaluates GENERATED ALWAYS AS STORED columns natively.
                  return null;
                }
                if (isOutbox && col.name === "insert_seq" && !col.inSource) {
                  // HPQL v0.9.3+ BulkLoader allocates non-PK AUTO_INCREMENT natively.
                  return null;
                }
                if ((col.name === "insert_seq" || col.name === "seq") && !col.inSource) {
                  return tableRows + 1;
                }
                const idx = sourceIndex.get(col.name);
                return coerceValue(idx === undefined ? null : arr[idx], col.kind, col.nullable);
              });
              batch.push(converted);
              tableRows += 1;
              for (const val of converted) {
                batchBytes +=
                  typeof val === "string"
                    ? val.length
                    : val instanceof Uint8Array
                      ? val.byteLength
                      : 8;
              }
              if (batch.length >= BULK_EXTEND_BATCH_ROWS || batchBytes >= chunkBytes) {
                if (loader.extendAsync !== undefined) {
                  await loader.extendAsync(tableName, batch);
                } else {
                  loader.extend(tableName, batch);
                }
                batch.length = 0;
                batchBytes = 0;
                if (loader.bufferedBytes >= chunkBytes) {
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
            if (loader.bufferedBytes >= chunkBytes) {
              await loader.flushChunkAsync();
            }
            migratedTables += 1;
            expectedCounts.set(tableName, tableRows);
            totalRows += tableRows;
          }

          await loader.finishAsync();
          if (
            expectedCounts.has("orchestration_v2_projection_threads") &&
            expectedCounts.has("orchestration_events")
          ) {
            hpql.execute(`
              UPDATE orchestration_v2_projection_threads SCAN
              WHERE last_sequence = 0
              SET last_sequence = COALESCE((
                GET orchestration_events
                WHERE application_event_version = 2 AND aggregate_kind = 'thread'
                  AND stream_id = orchestration_v2_projection_threads.thread_id
                SELECT MAX(sequence)
              ), 0);
            `);
          }
          await hpql.checkpointAsync();
          if (options.compact !== false && hpql.segmentCount() > 1) {
            await hpql.compactAsync();
          }

          for (const [tableName, expected] of expectedCounts) {
            const rows = await hpql.queryAsync<{ readonly cnt: number | bigint }>(
              `GET \`${tableName}\` SCAN SELECT COUNT(*) AS cnt;`,
            );
            const actual = Number(rows[0]?.cnt ?? -1);
            if (actual !== expected) {
              throw new Error(
                `Row count mismatch after migrating table ${tableName}: expected ${expected}, got ${actual}`,
              );
            }
          }

          const metaTables = hpql.query<{
            readonly index_count?: number;
            readonly trigger_count?: number;
          }>("GET _hpql_tables SCAN SELECT index_count, trigger_count;");
          let indexCount = 0;
          let triggerCount = 0;
          for (const t of metaTables) {
            indexCount += Number(t.index_count ?? 0);
            triggerCount += Number(t.trigger_count ?? 0);
          }

          hpql.close();
          hpql = undefined;

          return {
            tableCount: migratedTables,
            indexCount,
            triggerCount,
            totalRows,
            skippedExpressionIndexes: [] as ReadonlyArray<string>,
          };
        } finally {
          try {
            if (hpql !== undefined && !hpql.isClosed) hpql.close();
          } catch {
            // Ignore close error on cleanup path.
          }
          try {
            sqlite.close();
          } catch {
            // Ignore close error on cleanup path.
          }
        }
      },
      catch: failMigration,
    });

    yield* fs.link(stagedPath, destinationPath).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "AlreadyExists",
        () => Effect.void,
      ),
    );

    const hpqlStat = yield* fs.stat(destinationPath);
    return {
      migrated: true,
      tableCount: stats.tableCount,
      indexCount: stats.indexCount,
      triggerCount: stats.triggerCount,
      totalRows: stats.totalRows,
      sqliteBytes,
      hpqlBytes: Number(hpqlStat.size),
      durationMs: Math.max(0, (yield* Clock.currentTimeMillis) - startedAtMs),
      skippedExpressionIndexes: stats.skippedExpressionIndexes,
    };
  }).pipe(
    Effect.scoped,
    Effect.mapError((cause) =>
      isSqliteToHpqlMigrationError(cause) ? cause : failMigration(cause),
    ),
  );
});

const LEGACY_UPGRADE_PAGE_ROWS = 4_096;

const isLegacyHpqlHandle = (db: NodeHpqlClient.HpqlDatabase): boolean => {
  const tables = db
    .query<{ readonly table_name: string }>("GET _hpql_tables SCAN SELECT table_name;")
    .map((r) => String(r.table_name));
  if (tables.length === 0) return false;
  if (tables.includes("t3_schema_migrations")) {
    const applied = db.query<{ readonly migration_id: number | bigint }>(
      `GET t3_schema_migrations SCAN WHERE migration_id = ${PURE_HPQL_SCHEMA_VERSION} SELECT migration_id;`,
    );
    if (applied.length > 0) return false;
  }
  return tables.some((name) => name !== "t3_schema_migrations");
};

/**
 * Checks whether an existing `.hpqldb` file uses a legacy SQLite-compat schema rather than the
 * pure native HPQL schema (`t3_schema_migrations` v1). Opens read-only with zero cache (~0.2ms).
 */
export const isLegacyHpqlDatabase = Effect.fn("isLegacyHpqlDatabase")(function* (
  databasePath: string,
  options: MigrateSqliteToHpqlOptions = {},
): Effect.fn.Return<boolean, SqliteToHpqlMigrationError, FileSystem.FileSystem> {
  const fs = yield* FileSystem.FileSystem;
  const fail = (cause: unknown) =>
    new SqliteToHpqlMigrationError({
      sourcePath: databasePath,
      destinationPath: databasePath,
      cause,
    });
  const resolvedPath = yield* fs.realPath(databasePath).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.undefined,
    ),
    Effect.mapError(fail),
  );
  if (resolvedPath === undefined) return false;
  const hpqlModule = yield* Effect.tryPromise({
    try: () => NodeHpqlClient.loadHpqlEmbeddedModule(options.modulePath),
    catch: fail,
  });
  return yield* Effect.try({
    try: () => {
      const ro = hpqlModule.Database.open(resolvedPath, {
        readOnly: true,
        encryption: options.encryption ?? { mode: "none" },
        cacheBytes: 0,
        searchCacheBytes: 0,
        strictIndexes: false,
      });
      try {
        return isLegacyHpqlHandle(ro);
      } finally {
        ro.close();
      }
    },
    catch: fail,
  });
});

/**
 * Atomically upgrades a legacy SQLite-compat `.hpqldb` file (e.g. from `feat/hpql-storage`) in
 * place to a clean pure native HPQL `.hpqldb` file while keeping a pre-upgrade safety backup.
 */
export const upgradeLegacyHpqlToPureHpql = Effect.fn("upgradeLegacyHpqlToPureHpql")(function* (
  databasePath: string,
  options: MigrateSqliteToHpqlOptions = {},
): Effect.fn.Return<
  SqliteToHpqlMigrationResult,
  SqliteToHpqlMigrationError,
  FileSystem.FileSystem | Path.Path
> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const startedAtMs = yield* Clock.currentTimeMillis;
  const chunkBytes = Math.max(4 * 1024 * 1024, options.chunkBytes ?? DEFAULT_BULK_CHUNK_BYTES);

  const failMigration = (cause: unknown) =>
    new SqliteToHpqlMigrationError({
      sourcePath: databasePath,
      destinationPath: databasePath,
      cause,
    });

  const resolvedPath = yield* fs.realPath(databasePath).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.undefined,
    ),
    Effect.mapError(failMigration),
  );
  if (resolvedPath === undefined) {
    return {
      migrated: false,
      tableCount: 0,
      indexCount: 0,
      triggerCount: 0,
      totalRows: 0,
      sqliteBytes: 0,
      hpqlBytes: 0,
      durationMs: 0,
      skippedExpressionIndexes: [],
    };
  }

  const directory = path.dirname(resolvedPath);
  yield* removeAbandonedImports(directory).pipe(Effect.ignore({ log: true }));

  const legacyStat = yield* fs.stat(resolvedPath).pipe(Effect.mapError(failMigration));
  const legacyBytes = Number(legacyStat.size);

  if (!(yield* isLegacyHpqlDatabase(resolvedPath, options))) {
    return {
      migrated: false,
      tableCount: 0,
      indexCount: 0,
      triggerCount: 0,
      totalRows: 0,
      sqliteBytes: legacyBytes,
      hpqlBytes: legacyBytes,
      durationMs: 0,
      skippedExpressionIndexes: [],
    };
  }

  return yield* Effect.gen(function* () {
    const tempDir = yield* fs.makeTempDirectoryScoped({
      directory,
      prefix: `.hpql-import-${process.pid}-`,
    });
    const stagedPath = path.join(tempDir, path.basename(resolvedPath));

    const hpqlModule = yield* Effect.tryPromise({
      try: () => NodeHpqlClient.loadHpqlEmbeddedModule(options.modulePath),
      catch: failMigration,
    });

    const stats = yield* Effect.tryPromise({
      try: async () => {
        const legacy = hpqlModule.Database.open(resolvedPath, {
          readOnly: true,
          encryption: options.encryption ?? { mode: "none" },
          cacheBytes: 16 * 1024 * 1024,
          searchCacheBytes: 0,
          strictIndexes: false,
        });
        let target: NodeHpqlClient.HpqlDatabase | undefined;
        try {
          target = hpqlModule.Database.open(stagedPath, {
            encryption: options.encryption ?? { mode: "none" },
            cacheBytes: 0,
            searchCacheBytes: 0,
            durability: "none",
            strictIndexes: true,
          });
          target.executeBatch(HPQL_SCHEMA_BATCH);

          const targetTables = target
            .query<{ readonly table_name: string }>("GET _hpql_tables SCAN SELECT table_name;")
            .map((r) => String(r.table_name))
            .filter((name) => name !== "t3_schema_migrations");

          const legacyTableSet = new Set(
            legacy
              .query<{ readonly table_name: string }>("GET _hpql_tables SCAN SELECT table_name;")
              .map((r) => String(r.table_name)),
          );

          const excludedThreads = new Set<string>();
          if (legacyTableSet.has("orchestration_v2_projection_threads")) {
            let lastThreadId: string | null = null;
            while (true) {
              const rows: ReadonlyArray<Record<string, unknown>> =
                lastThreadId === null
                  ? legacy.query<Record<string, unknown>>(
                      `GET \`orchestration_v2_projection_threads\` ORDER BY thread_id ASC LIMIT ${LEGACY_UPGRADE_PAGE_ROWS} SELECT thread_id, deleted_at, archived_at, payload_json;`,
                    )
                  : legacy.query<Record<string, unknown>>(
                      `GET \`orchestration_v2_projection_threads\` WHERE thread_id > $1 ORDER BY thread_id ASC LIMIT ${LEGACY_UPGRADE_PAGE_ROWS} SELECT thread_id, deleted_at, archived_at, payload_json;`,
                      [lastThreadId],
                    );
              if (rows.length === 0) break;
              for (const row of rows) {
                if (isExcludedThreadPayload(row.deleted_at, row.archived_at, row.payload_json)) {
                  excludedThreads.add(String(row.thread_id ?? ""));
                }
              }
              if (rows.length < LEGACY_UPGRADE_PAGE_ROWS) break;
              lastThreadId = String(rows[rows.length - 1]?.thread_id ?? "");
            }
          }

          const loader = target.bulkLoader();
          const expectedCounts = new Map<string, number>();
          let totalRows = 0;
          let migratedTables = 0;

          for (const tableName of targetTables) {
            if (!legacyTableSet.has(tableName)) continue;

            const targetCols = target.query<{
              readonly column?: string;
              readonly name?: string;
              readonly column_name?: string;
              readonly type?: string;
              readonly data_type?: string;
              readonly nullable?: boolean | number;
            }>(`SHOW COLUMNS FROM \`${tableName}\`;`);

            const legacyColRows = legacy.query<{
              readonly column?: string;
              readonly name?: string;
              readonly column_name?: string;
              readonly primary_key?: boolean | number;
            }>(`SHOW COLUMNS FROM \`${tableName}\`;`);

            const legacyCols = new Set(
              legacyColRows.map((c) => String(c.column ?? c.name ?? c.column_name ?? "")),
            );
            const legacyPkCols = legacyColRows
              .filter((c) => Boolean(c.primary_key))
              .map((c) => String(c.column ?? c.name ?? c.column_name ?? ""))
              .filter((name) => name.length > 0);

            const colDefs = targetCols.map((c) => {
              const name = String(c.column ?? c.name ?? c.column_name ?? "");
              const kind = mapSqliteTypeToHpql(String(c.type ?? c.data_type ?? "str"));
              const nullable = Boolean(c.nullable);
              return { name, kind, nullable, inSource: legacyCols.has(name) };
            });

            const selectCols = colDefs.filter((c) => c.inSource).map((c) => c.name);
            if (selectCols.length === 0) continue;

            const querySelectCols = [...new Set([...selectCols, ...legacyPkCols])];
            const isMessages = tableName === "orchestration_v2_projection_messages";
            const isOutbox = tableName === "orchestration_v2_effect_outbox";
            const selectSqlList = querySelectCols.map((c) => `\`${c}\``).join(", ");
            const orderBySql =
              legacyPkCols.length > 0
                ? `ORDER BY ${legacyPkCols.map((c) => `\`${c}\` ASC`).join(", ")}`
                : "";
            const keysetWhereSql =
              legacyPkCols.length === 1
                ? `WHERE \`${legacyPkCols[0]}\` > $1`
                : legacyPkCols.length > 1
                  ? `WHERE (${legacyPkCols.map((c) => `\`${c}\``).join(", ")}) > (${legacyPkCols.map((_, idx) => `$${idx + 1}`).join(", ")})`
                  : "";

            const batch: Array<Array<HpqlValue>> = [];
            let batchBytes = 0;
            let tableRows = 0;
            let lastPkValues: Array<HpqlValue> | null = null;
            let useOffset = legacyPkCols.length === 0;
            let offset = 0;

            while (true) {
              const pageRows: ReadonlyArray<Record<string, unknown>> = !useOffset
                ? lastPkValues === null
                  ? legacy.query<Record<string, unknown>>(
                      `GET \`${tableName}\` ${orderBySql} LIMIT ${LEGACY_UPGRADE_PAGE_ROWS} SELECT ${selectSqlList};`,
                      [],
                      { safeIntegers: true },
                    )
                  : legacy.query<Record<string, unknown>>(
                      `GET \`${tableName}\` ${keysetWhereSql} ${orderBySql} LIMIT ${LEGACY_UPGRADE_PAGE_ROWS} SELECT ${selectSqlList};`,
                      lastPkValues,
                      { safeIntegers: true },
                    )
                : legacy.query<Record<string, unknown>>(
                    `GET \`${tableName}\` SCAN LIMIT ${LEGACY_UPGRADE_PAGE_ROWS} OFFSET ${offset} SELECT ${selectSqlList};`,
                    [],
                    { safeIntegers: true },
                  );
              if (pageRows.length === 0) break;

              for (const row of pageRows) {
                const threadId = isMessages ? String(row.thread_id ?? "") : "";
                const threadExcluded = isMessages && excludedThreads.has(threadId);
                const converted = colDefs.map((col) => {
                  if (isMessages && col.name === "thread_excluded") {
                    return threadExcluded;
                  }
                  if (isMessages && col.name === "search_body") {
                    return null;
                  }
                  if (isOutbox && col.name === "insert_seq" && !col.inSource) {
                    return null;
                  }
                  if ((col.name === "insert_seq" || col.name === "seq") && !col.inSource) {
                    return tableRows + 1;
                  }
                  return coerceValue(
                    col.inSource ? row[col.name] : undefined,
                    col.kind,
                    col.nullable,
                  );
                });
                batch.push(converted);
                tableRows += 1;
                for (const val of converted) {
                  batchBytes +=
                    typeof val === "string"
                      ? val.length
                      : val instanceof Uint8Array
                        ? val.byteLength
                        : 8;
                }
                if (batch.length >= BULK_EXTEND_BATCH_ROWS || batchBytes >= chunkBytes) {
                  if (loader.extendAsync !== undefined) {
                    await loader.extendAsync(tableName, batch);
                  } else {
                    loader.extend(tableName, batch);
                  }
                  batch.length = 0;
                  batchBytes = 0;
                  if (loader.bufferedBytes >= chunkBytes) {
                    await loader.flushChunkAsync();
                  }
                }
              }

              if (pageRows.length < LEGACY_UPGRADE_PAGE_ROWS) break;
              if (!useOffset) {
                const tail = pageRows[pageRows.length - 1]!;
                const nextPk = legacyPkCols.map((c) => tail[c] as HpqlValue);
                if (nextPk.some((v) => v === null || v === undefined)) {
                  offset = tableRows;
                  useOffset = true;
                  lastPkValues = null;
                } else {
                  lastPkValues = nextPk;
                }
              } else {
                offset += pageRows.length;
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
            if (loader.bufferedBytes >= chunkBytes) {
              await loader.flushChunkAsync();
            }
            migratedTables += 1;
            expectedCounts.set(tableName, tableRows);
            totalRows += tableRows;
          }

          await loader.finishAsync();
          if (
            expectedCounts.has("orchestration_v2_projection_threads") &&
            expectedCounts.has("orchestration_events")
          ) {
            target.execute(`
              UPDATE orchestration_v2_projection_threads SCAN
              WHERE last_sequence = 0
              SET last_sequence = COALESCE((
                GET orchestration_events
                WHERE application_event_version = 2 AND aggregate_kind = 'thread'
                  AND stream_id = orchestration_v2_projection_threads.thread_id
                SELECT MAX(sequence)
              ), 0);
            `);
          }
          for (const [migrationId, migrationName] of migrationManifest) {
            target.execute(
              "PUT t3_schema_migrations { migration_id: $1, name: $2 } ON CONFLICT (migration_id) NOTHING;",
              [migrationId, migrationName],
            );
          }
          await target.checkpointAsync();
          if (options.compact !== false && target.segmentCount() > 1) {
            await target.compactAsync();
          }

          for (const [tableName, expected] of expectedCounts) {
            const rows = await target.queryAsync<{ readonly cnt: number | bigint }>(
              `GET \`${tableName}\` SCAN SELECT COUNT(*) AS cnt;`,
            );
            const actual = Number(rows[0]?.cnt ?? -1);
            if (actual !== expected) {
              throw new Error(
                `Row count mismatch after upgrading table ${tableName}: expected ${expected}, got ${actual}`,
              );
            }
          }

          const metaTables = target.query<{
            readonly index_count?: number;
            readonly trigger_count?: number;
          }>("GET _hpql_tables SCAN SELECT index_count, trigger_count;");
          let indexCount = 0;
          let triggerCount = 0;
          for (const t of metaTables) {
            indexCount += Number(t.index_count ?? 0);
            triggerCount += Number(t.trigger_count ?? 0);
          }

          return {
            tableCount: migratedTables,
            indexCount,
            triggerCount,
            totalRows,
            skippedExpressionIndexes: [] as ReadonlyArray<string>,
          };
        } finally {
          try {
            target?.close();
          } finally {
            legacy.close();
          }
        }
      },
      catch: failMigration,
    });

    const baseBackupPath = `${resolvedPath}.pre-native-hpql.bak`;
    const backupPath = (yield* fs.exists(baseBackupPath))
      ? `${resolvedPath}.pre-native-hpql-${startedAtMs}.bak`
      : baseBackupPath;
    yield* fs.rename(resolvedPath, backupPath);
    yield* fs
      .rename(stagedPath, resolvedPath)
      .pipe(
        Effect.tapError(() =>
          fs.rename(backupPath, resolvedPath).pipe(Effect.ignore({ log: true })),
        ),
      );

    const hpqlStat = yield* fs.stat(resolvedPath);
    return {
      migrated: true,
      tableCount: stats.tableCount,
      indexCount: stats.indexCount,
      triggerCount: stats.triggerCount,
      totalRows: stats.totalRows,
      sqliteBytes: legacyBytes,
      hpqlBytes: Number(hpqlStat.size),
      durationMs: Math.max(0, (yield* Clock.currentTimeMillis) - startedAtMs),
      skippedExpressionIndexes: stats.skippedExpressionIndexes,
    };
  }).pipe(
    Effect.scoped,
    Effect.mapError((cause) =>
      isSqliteToHpqlMigrationError(cause) ? cause : failMigration(cause),
    ),
  );
});
