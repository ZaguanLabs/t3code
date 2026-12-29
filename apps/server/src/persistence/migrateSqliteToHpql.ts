import * as NodeSqlite from "node:sqlite";

import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as NodeHpqlClient from "@t3tools/shared/nodeHpqlClient";
import type { HpqlValue } from "@t3tools/shared/nodeHpqlClient";

export class SqliteToHpqlMigrationError extends Schema.TaggedError<SqliteToHpqlMigrationError>()(
  "SqliteToHpqlMigrationError",
  {
    sourcePath: Schema.String,
    destinationPath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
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

interface SqliteTableInfoRow {
  readonly cid: number;
  readonly name: string;
  readonly type: string;
  readonly notnull: number;
  readonly dflt_value: string | null;
  readonly pk: number;
}

interface SqliteSchemaRow {
  readonly type: string;
  readonly name: string;
  readonly tbl_name: string;
  readonly sql: string | null;
}

type HpqlColumnKind = "i64" | "f64" | "bytes" | "str";

const DEFAULT_BULK_CHUNK_BYTES = 1_200_000;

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

export const mapSqliteTypeToHpql = (rawType: string): HpqlColumnKind => {
  const upper = rawType.trim().toUpperCase();
  if (upper.includes("INT")) return "i64";
  if (upper.includes("REAL") || upper.includes("FLOA") || upper.includes("DOUB")) return "f64";
  if (upper.includes("BLOB")) return "bytes";
  return "str";
};

const coerceValueForHpql = (value: unknown, kind: HpqlColumnKind, nullable: boolean): HpqlValue => {
  if (value === null || value === undefined) {
    if (nullable) return null;
    switch (kind) {
      case "i64":
        return 0;
      case "f64":
        return 0.0;
      case "bytes":
        return new Uint8Array(0);
      case "str":
        return "";
    }
  }
  switch (kind) {
    case "i64": {
      if (typeof value === "bigint") return value;
      if (typeof value === "number") return Math.trunc(value);
      if (typeof value === "boolean") return value ? 1 : 0;
      if (typeof value === "string") {
        const parsed = Number.parseInt(value, 10);
        return Number.isNaN(parsed) ? 0 : parsed;
      }
      return 0;
    }
    case "f64": {
      if (typeof value === "number") return value;
      if (typeof value === "bigint") return Number(value);
      if (typeof value === "string") {
        const parsed = Number.parseFloat(value);
        return Number.isNaN(parsed) ? 0.0 : parsed;
      }
      return 0.0;
    }
    case "bytes": {
      if (value instanceof Uint8Array) return value;
      if (ArrayBuffer.isView(value)) {
        return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      }
      if (value instanceof ArrayBuffer) return new Uint8Array(value);
      return new TextEncoder().encode(String(value));
    }
    case "str": {
      if (typeof value === "string") return value;
      if (typeof value === "number" || typeof value === "bigint" || typeof value === "boolean") {
        return String(value);
      }
      if (value instanceof Uint8Array) {
        return new TextDecoder().decode(value);
      }
      return String(value);
    }
  }
};

const isFtsShadowTable = (tableName: string, virtualTables: ReadonlySet<string>): boolean => {
  for (const vtab of virtualTables) {
    if (
      tableName === `${vtab}_data` ||
      tableName === `${vtab}_idx` ||
      tableName === `${vtab}_docsize` ||
      tableName === `${vtab}_config` ||
      tableName === `${vtab}_content`
    ) {
      return true;
    }
  }
  return false;
};

interface TableCopyPlan {
  readonly name: string;
  readonly isWithoutRowid: boolean;
  readonly columns: ReadonlyArray<{
    readonly name: string;
    readonly kind: HpqlColumnKind;
    readonly nullable: boolean;
    readonly syntheticRowid: boolean;
  }>;
}

const buildTableCopyPlan = (
  sqlite: NodeSqlite.DatabaseSync,
  queryHpqlSql: <T = NodeHpqlClient.HpqlRow>(sql: string) => Array<T>,
  table: SqliteSchemaRow,
): TableCopyPlan => {
  const srcCols = sqlite
    .prepare(`PRAGMA table_info(${quoteSqliteIdent(table.name)})`)
    .all() as unknown as ReadonlyArray<SqliteTableInfoRow>;
  const dstCols = queryHpqlSql<SqliteTableInfoRow>(
    `PRAGMA table_info(${quoteSqliteIdent(table.name)})`,
  );

  const srcColNames = new Set(srcCols.map((c) => c.name));
  const hasSyntheticRowid =
    dstCols.length === srcCols.length + 1 &&
    dstCols[0]?.name === "rowid" &&
    !srcColNames.has("rowid");

  const columns = dstCols.map((col, index) => {
    if (hasSyntheticRowid && index === 0) {
      return {
        name: "rowid",
        kind: "i64" as const,
        nullable: false,
        syntheticRowid: true,
      };
    }
    return {
      name: col.name,
      kind: mapSqliteTypeToHpql(String(col.type ?? "")),
      nullable: Number(col.pk) === 0 && Number(col.notnull) === 0,
      syntheticRowid: false,
    };
  });

  return {
    name: table.name,
    isWithoutRowid: /\bWITHOUT\s+ROWID\b/i.test(table.sql ?? ""),
    columns,
  };
};

const sqliteTotalFileBytes = Effect.fn("sqliteTotalFileBytes")(function* (sqlitePath: string) {
  const fs = yield* FileSystem.FileSystem;
  let total = 0;
  for (const suffix of ["", "-wal", "-shm"]) {
    const stat = yield* fs
      .stat(`${sqlitePath}${suffix}`)
      .pipe(Effect.orElseSucceed(() => undefined));
    if (stat !== undefined) {
      total += Number(stat.size);
    }
  }
  return total;
});

/**
 * Crash-safely migrates a SQLite database into a single-file HPQL database without modifying the
 * source file; the destination is atomically linked only after row counts and compaction succeed.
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
  const chunkBytes = options.chunkBytes ?? DEFAULT_BULK_CHUNK_BYTES;

  const failMigration = (cause: unknown) =>
    new SqliteToHpqlMigrationError({ sourcePath, destinationPath, cause });

  yield* removeAbandonedImports(directory).pipe(Effect.ignore({ log: true }));

  if (yield* fs.exists(destinationPath).pipe(Effect.mapError(failMigration))) {
    const hpqlStat = yield* fs.stat(destinationPath).pipe(Effect.orElseSucceed(() => undefined));
    return {
      migrated: false,
      tableCount: 0,
      indexCount: 0,
      triggerCount: 0,
      totalRows: 0,
      sqliteBytes: yield* sqliteTotalFileBytes(sourcePath),
      hpqlBytes: hpqlStat === undefined ? 0 : Number(hpqlStat.size),
      durationMs: Math.max(0, (yield* Clock.currentTimeMillis) - startedAtMs),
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
      durationMs: Math.max(0, (yield* Clock.currentTimeMillis) - startedAtMs),
      skippedExpressionIndexes: [],
    };
  }

  const sqliteBytes = yield* sqliteTotalFileBytes(sourcePath);

  const result = yield* Effect.gen(function* () {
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
          const schemaRows = sqlite
            .prepare(
              "SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY rowid",
            )
            .all() as unknown as ReadonlyArray<SqliteSchemaRow>;

          const virtualTableRows = schemaRows.filter(
            (r) => r.type === "table" && /^\s*CREATE\s+VIRTUAL\s+TABLE\b/i.test(r.sql ?? ""),
          );
          const virtualTableNames = new Set(virtualTableRows.map((r) => r.name));

          const physicalTables = schemaRows.filter(
            (r) =>
              r.type === "table" &&
              !virtualTableNames.has(r.name) &&
              !isFtsShadowTable(r.name, virtualTableNames),
          );
          const indexRows = schemaRows.filter(
            (r) =>
              r.type === "index" &&
              !virtualTableNames.has(r.tbl_name) &&
              !isFtsShadowTable(r.tbl_name, virtualTableNames),
          );
          const triggerRows = schemaRows.filter(
            (r) => r.type === "trigger" && !isFtsShadowTable(r.tbl_name, virtualTableNames),
          );

          hpql = hpqlModule.Database.open(stagedPath, {
            encryption: options.encryption ?? { mode: "none" },
            cacheBytes: 0,
            searchCacheBytes: 0,
            durability: "normal",
            strictIndexes: false,
          });
          if (
            hpql.executeSql === undefined ||
            hpql.querySql === undefined ||
            hpql.querySqlAsync === undefined
          ) {
            throw new Error(
              "@hpql/embedded with SQLite SQL compatibility (executeSql/querySql) is required for migration.",
            );
          }
          const executeHpqlSql = hpql.executeSql.bind(hpql);
          const queryHpqlSql = hpql.querySql.bind(hpql);
          const queryHpqlSqlAsync = hpql.querySqlAsync.bind(hpql);

          for (const table of physicalTables) {
            if (table.sql !== null) {
              executeHpqlSql(table.sql);
            }
          }

          const plans = physicalTables.map((table) =>
            buildTableCopyPlan(sqlite, queryHpqlSql, table),
          );

          const loader = hpql.bulkLoader();
          const expectedCounts = new Map<string, number>();
          let totalRows = 0;

          for (const plan of plans) {
            const selectExprs = plan.columns.map((col) =>
              col.syntheticRowid ? "rowid" : quoteSqliteIdent(col.name),
            );
            const orderClause = plan.isWithoutRowid ? "" : " ORDER BY rowid ASC";
            const stmt = sqlite.prepare(
              `SELECT ${selectExprs.join(", ")} FROM ${quoteSqliteIdent(plan.name)}${orderClause}`,
            );
            stmt.setReturnArrays(true);
            let tableRows = 0;
            const batch: Array<Array<HpqlValue>> = [];
            let batchApproxBytes = 0;

            for (const rawRow of stmt.iterate()) {
              const arr = rawRow as unknown as ReadonlyArray<unknown>;
              const converted = plan.columns.map((col, idx) =>
                coerceValueForHpql(arr[idx], col.kind, col.nullable),
              );
              batch.push(converted);
              tableRows += 1;
              for (const val of converted) {
                batchApproxBytes +=
                  typeof val === "string"
                    ? val.length
                    : val instanceof Uint8Array
                      ? val.byteLength
                      : 8;
              }
              if (batch.length >= 2000 || batchApproxBytes >= chunkBytes) {
                loader.extend(plan.name, batch);
                batch.length = 0;
                batchApproxBytes = 0;
                if (loader.bufferedBytes >= chunkBytes) {
                  await loader.flushChunkAsync();
                }
              }
            }
            if (batch.length > 0) {
              loader.extend(plan.name, batch);
              batch.length = 0;
            }
            if (loader.bufferedBytes >= chunkBytes) {
              await loader.flushChunkAsync();
            }
            expectedCounts.set(plan.name, tableRows);
            totalRows += tableRows;
          }

          await loader.finishAsync();

          for (const index of indexRows) {
            if (index.sql !== null) {
              executeHpqlSql(index.sql);
            }
          }
          for (const vtab of virtualTableRows) {
            if (vtab.sql !== null) {
              executeHpqlSql(vtab.sql);
            }
          }
          for (const trigger of triggerRows) {
            if (trigger.sql !== null) {
              executeHpqlSql(trigger.sql);
            }
          }

          await hpql.checkpointAsync();
          if (options.compact !== false && hpql.segmentCount() > 1) {
            await hpql.compactAsync();
          }

          for (const [tableName, expected] of expectedCounts) {
            const rows = await queryHpqlSqlAsync<{ readonly cnt: number | bigint }>(
              `SELECT COUNT(*) AS cnt FROM ${quoteSqliteIdent(tableName)}`,
            );
            const actual = Number(rows[0]?.cnt ?? -1);
            if (actual !== expected) {
              throw new Error(
                `Row count mismatch after migrating table ${tableName}: expected ${expected}, got ${actual}`,
              );
            }
          }

          hpql.close();
          hpql = undefined;

          return {
            tableCount: plans.length,
            indexCount: indexRows.length,
            triggerCount: triggerRows.length,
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

  return result;
});
