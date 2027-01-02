// oxlint-disable-next-line effecttsgo/node-builtin-import -- resolve symlinks before HPQL Database.open (O_NOFOLLOW).
import * as NodeFS from "node:fs";
import * as NodeURL from "node:url";

import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Function from "effect/Function";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as Client from "effect/sql/SqlClient";
import type * as SqlConnection from "effect/sql/SqlConnection";
import * as SqlError from "effect/sql/SqlError";
import * as Statement from "effect/sql/Statement";

import {
  AtomicWrite,
  ReadOnly,
  readOnly,
  registerAtomicBatchClient,
  withAtomicBatches,
} from "./nodeSqliteClient.ts";

export { readOnly, withAtomicBatches };

const ATTR_DB_SYSTEM_NAME = "db.system.name";

export type HpqlDurability = "full" | "normal" | "none";

export type HpqlEncryptionOption =
  | { readonly mode: "none" }
  | { readonly mode: "key"; readonly key: Uint8Array }
  | { readonly mode: "keyFile"; readonly path: string }
  | { readonly mode: "passphrase"; readonly passphrase: string };

export interface HpqlOpenOptions {
  readonly encryption?: HpqlEncryptionOption | undefined;
  readonly cacheBytes?: number | undefined;
  readonly searchCacheBytes?: number | undefined;
  readonly durability?: HpqlDurability | undefined;
  readonly strictIndexes?: boolean | undefined;
  readonly database?: string | undefined;
  readonly createIfMissing?: boolean | undefined;
  readonly readOnly?: boolean | undefined;
  readonly autoCompactSegments?: number | null | undefined;
  readonly safeIntegers?: boolean | undefined;
}

export type HpqlValue =
  | null
  | boolean
  | number
  | bigint
  | string
  | Uint8Array
  | Float32Array
  | Record<string, unknown>
  | ReadonlyArray<unknown>;

export type HpqlParams = Readonly<Record<string, HpqlValue | undefined>> | ReadonlyArray<HpqlValue>;

export type HpqlRow = Record<string, HpqlValue>;

export interface HpqlQueryOptions {
  readonly returnArrays?: boolean | undefined;
  readonly safeIntegers?: boolean | undefined;
}

export interface HpqlExecuteManyOptions extends HpqlQueryOptions {
  readonly atomic?: boolean | undefined;
}

export interface HpqlBatchStatementItem {
  readonly stmt: HpqlPreparedStatement | HpqlPreparedSql | string;
  readonly params?: HpqlParams | undefined;
}

export type HpqlExecOutcome =
  | { readonly kind: "message"; readonly message: string }
  | { readonly kind: "explain"; readonly plan: string }
  | {
      readonly kind: "rows";
      readonly columns: ReadonlyArray<string>;
      readonly rows: ReadonlyArray<HpqlRow> | ReadonlyArray<ReadonlyArray<HpqlValue>>;
      readonly nextCursor: string | null;
      readonly affected: number;
      readonly lastInsertId: number | bigint | null;
    };

export interface HpqlPreparedStatement {
  readonly usesCoveringIndex: boolean;
  readonly usesIndexCount: boolean;
  execute(params?: HpqlParams, options?: HpqlQueryOptions): HpqlExecOutcome;
  executeAsync(params?: HpqlParams, options?: HpqlQueryOptions): Promise<HpqlExecOutcome>;
  query<T = HpqlRow>(params?: HpqlParams, options?: HpqlQueryOptions): Array<T>;
  queryAsync<T = HpqlRow>(params?: HpqlParams, options?: HpqlQueryOptions): Promise<Array<T>>;
  queryValues?(params?: HpqlParams, options?: HpqlQueryOptions): Array<Array<HpqlValue>>;
  queryValuesAsync?(
    params?: HpqlParams,
    options?: HpqlQueryOptions,
  ): Promise<Array<Array<HpqlValue>>>;
}

export interface HpqlPreparedSql {
  readonly usesCoveringIndex: boolean;
  readonly usesIndexCount: boolean;
  execute(params?: HpqlParams, options?: HpqlQueryOptions): HpqlExecOutcome;
  executeAsync(params?: HpqlParams, options?: HpqlQueryOptions): Promise<HpqlExecOutcome>;
  query<T = HpqlRow>(params?: HpqlParams, options?: HpqlQueryOptions): Array<T>;
  queryAsync<T = HpqlRow>(params?: HpqlParams, options?: HpqlQueryOptions): Promise<Array<T>>;
  queryValues(params?: HpqlParams, options?: HpqlQueryOptions): Array<Array<HpqlValue>>;
  queryValuesAsync(
    params?: HpqlParams,
    options?: HpqlQueryOptions,
  ): Promise<Array<Array<HpqlValue>>>;
}

export interface HpqlTransaction {
  execute(statement: string, params?: HpqlParams, options?: HpqlQueryOptions): HpqlExecOutcome;
  executeAsync(
    statement: string,
    params?: HpqlParams,
    options?: HpqlQueryOptions,
  ): Promise<HpqlExecOutcome>;
  executePrepared(
    stmt: HpqlPreparedStatement,
    params?: HpqlParams,
    options?: HpqlQueryOptions,
  ): HpqlExecOutcome;
  executePreparedAsync?(
    stmt: HpqlPreparedStatement,
    params?: HpqlParams,
    options?: HpqlQueryOptions,
  ): Promise<HpqlExecOutcome>;
  executeMany?(
    items: ReadonlyArray<HpqlBatchStatementItem>,
    options?: HpqlQueryOptions,
  ): Array<HpqlExecOutcome>;
  executeManyAsync?(
    items: ReadonlyArray<HpqlBatchStatementItem>,
    options?: HpqlQueryOptions,
  ): Promise<Array<HpqlExecOutcome>>;
  query<T = HpqlRow>(statement: string, params?: HpqlParams, options?: HpqlQueryOptions): Array<T>;
  queryAsync<T = HpqlRow>(
    statement: string,
    params?: HpqlParams,
    options?: HpqlQueryOptions,
  ): Promise<Array<T>>;
  queryValues?(
    statement: string,
    params?: HpqlParams,
    options?: HpqlQueryOptions,
  ): Array<Array<HpqlValue>>;
  queryValuesAsync?(
    statement: string,
    params?: HpqlParams,
    options?: HpqlQueryOptions,
  ): Promise<Array<Array<HpqlValue>>>;
  queryPrepared?<T = HpqlRow>(
    stmt: HpqlPreparedStatement,
    params?: HpqlParams,
    options?: HpqlQueryOptions,
  ): Array<T>;
  queryPreparedAsync?<T = HpqlRow>(
    stmt: HpqlPreparedStatement,
    params?: HpqlParams,
    options?: HpqlQueryOptions,
  ): Promise<Array<T>>;
  queryValuesPrepared?(
    stmt: HpqlPreparedStatement,
    params?: HpqlParams,
    options?: HpqlQueryOptions,
  ): Array<Array<HpqlValue>>;
  queryValuesPreparedAsync?(
    stmt: HpqlPreparedStatement,
    params?: HpqlParams,
    options?: HpqlQueryOptions,
  ): Promise<Array<Array<HpqlValue>>>;
  executeSql?(sql: string, params?: HpqlParams, options?: HpqlQueryOptions): HpqlExecOutcome;
  executeSqlAsync?(
    sql: string,
    params?: HpqlParams,
    options?: HpqlQueryOptions,
  ): Promise<HpqlExecOutcome>;
  querySql?<T = HpqlRow>(sql: string, params?: HpqlParams, options?: HpqlQueryOptions): Array<T>;
  querySqlAsync?<T = HpqlRow>(
    sql: string,
    params?: HpqlParams,
    options?: HpqlQueryOptions,
  ): Promise<Array<T>>;
  queryValuesSql?(
    sql: string,
    params?: HpqlParams,
    options?: HpqlQueryOptions,
  ): Array<Array<HpqlValue>>;
  queryValuesSqlAsync?(
    sql: string,
    params?: HpqlParams,
    options?: HpqlQueryOptions,
  ): Promise<Array<Array<HpqlValue>>>;
  executePreparedSql?(
    stmt: HpqlPreparedSql,
    params?: HpqlParams,
    options?: HpqlQueryOptions,
  ): HpqlExecOutcome;
  executePreparedSqlAsync?(
    stmt: HpqlPreparedSql,
    params?: HpqlParams,
    options?: HpqlQueryOptions,
  ): Promise<HpqlExecOutcome>;
  queryPreparedSql?<T = HpqlRow>(
    stmt: HpqlPreparedSql,
    params?: HpqlParams,
    options?: HpqlQueryOptions,
  ): Array<T>;
  queryPreparedSqlAsync?<T = HpqlRow>(
    stmt: HpqlPreparedSql,
    params?: HpqlParams,
    options?: HpqlQueryOptions,
  ): Promise<Array<T>>;
  queryValuesPreparedSql?(
    stmt: HpqlPreparedSql,
    params?: HpqlParams,
    options?: HpqlQueryOptions,
  ): Array<Array<HpqlValue>>;
  queryValuesPreparedSqlAsync?(
    stmt: HpqlPreparedSql,
    params?: HpqlParams,
    options?: HpqlQueryOptions,
  ): Promise<Array<Array<HpqlValue>>>;
  savepoint(name: string): void;
  releaseSavepoint(name: string): void;
  rollbackToSavepoint(name: string): void;
  commit(): void;
  commitAsync(): Promise<void>;
  rollback(): void;
  rollbackAsync(): Promise<void>;
}

export interface HpqlBulkLoader {
  push(table: string, values: ReadonlyArray<HpqlValue>): this;
  extend(table: string, rows: ReadonlyArray<ReadonlyArray<HpqlValue>>): this;
  extendAsync?(table: string, rows: ReadonlyArray<ReadonlyArray<HpqlValue>>): Promise<void>;
  readonly bufferedRows: number;
  readonly bufferedBytes: number;
  flushChunk(): number;
  flushChunkAsync(): Promise<number>;
  finish(): number;
  finishAsync(): Promise<number>;
}

export interface HpqlFtsHit {
  readonly rowid: number | bigint;
  readonly pk: HpqlValue;
  readonly score: number;
}

export interface HpqlFtsSearchOptions {
  readonly limit?: number | undefined;
  readonly mode?: "and" | "or" | undefined;
  readonly minShouldMatch?: number | undefined;
  readonly maxPostingsPerTerm?: number | null | undefined;
  readonly earlyStop?: boolean | undefined;
}

export interface HpqlFtsSearchRowsOptions extends HpqlFtsSearchOptions, HpqlQueryOptions {
  readonly filterSql?: string | undefined;
  readonly params?: HpqlParams | undefined;
  readonly selectCols?: ReadonlyArray<string> | undefined;
}

export interface HpqlFtsSearchRowsResult {
  readonly hits: Array<HpqlFtsHit>;
  readonly columns: Array<string>;
  readonly rows: Array<HpqlRow>;
}

export interface HpqlTraverseOptions {
  readonly allowedKind?: string | null | undefined;
  readonly maxHops?: number | undefined;
  readonly fanOut?: number | undefined;
  readonly maxVisited?: number | undefined;
}

export interface HpqlTraverseHit {
  readonly node: number | bigint;
  readonly hop: number;
}

export interface HpqlTraversePlan {
  execute(start: number | bigint, opts?: HpqlTraverseOptions): Array<HpqlTraverseHit>;
  executeAsync(start: number | bigint, opts?: HpqlTraverseOptions): Promise<Array<HpqlTraverseHit>>;
}

export interface HpqlImportSqliteNativeOptions {
  readonly flushBytes?: number | undefined;
  readonly batchRows?: number | undefined;
  readonly compact?: boolean | undefined;
}

export interface HpqlImportSqliteStats {
  readonly tables: number;
  readonly indexes: number;
  readonly triggers: number;
  readonly rows: number;
  readonly durationMs: number;
}

export interface HpqlDatabase {
  close(): void;
  readonly isClosed: boolean;
  readonly isReadOnly: boolean;
  readonly databaseName: string;
  readonly strictIndexes: boolean;
  readonly lastChanges?: number;
  readonly totalChanges?: number;
  readonly lastInsertRowid?: number | bigint;
  readonly durability: HpqlDurability;
  setDurability(durability: HpqlDurability): void;
  segmentCount(): number;
  readonly autoCompactSegments?: number | null;
  setAutoCompactSegments?(maxSegments: number | null): void;
  explain?(statement: string, params?: HpqlParams): string;
  execute(statement: string, params?: HpqlParams, options?: HpqlQueryOptions): HpqlExecOutcome;
  executeAsync(
    statement: string,
    params?: HpqlParams,
    options?: HpqlQueryOptions,
  ): Promise<HpqlExecOutcome>;
  executeMany?(
    items: ReadonlyArray<HpqlBatchStatementItem>,
    options?: HpqlExecuteManyOptions,
  ): Array<HpqlExecOutcome>;
  executeManyAsync?(
    items: ReadonlyArray<HpqlBatchStatementItem>,
    options?: HpqlExecuteManyOptions,
  ): Promise<Array<HpqlExecOutcome>>;
  executeBatch(script: string): number;
  executeBatchAsync(script: string): Promise<number>;
  executeSqlBatch?(script: string): number;
  executeSqlBatchAsync?(script: string): Promise<number>;
  query<T = HpqlRow>(statement: string, params?: HpqlParams, options?: HpqlQueryOptions): Array<T>;
  queryAsync<T = HpqlRow>(
    statement: string,
    params?: HpqlParams,
    options?: HpqlQueryOptions,
  ): Promise<Array<T>>;
  queryValues?(
    statement: string,
    params?: HpqlParams,
    options?: HpqlQueryOptions,
  ): Array<Array<HpqlValue>>;
  queryValuesAsync?(
    statement: string,
    params?: HpqlParams,
    options?: HpqlQueryOptions,
  ): Promise<Array<Array<HpqlValue>>>;
  prepare(statement: string): HpqlPreparedStatement;
  prepareSql?(sql: string): HpqlPreparedSql;
  executeSql?(sql: string, params?: HpqlParams, options?: HpqlQueryOptions): HpqlExecOutcome;
  executeSqlAsync?(
    sql: string,
    params?: HpqlParams,
    options?: HpqlQueryOptions,
  ): Promise<HpqlExecOutcome>;
  querySql?<T = HpqlRow>(sql: string, params?: HpqlParams, options?: HpqlQueryOptions): Array<T>;
  querySqlAsync?<T = HpqlRow>(
    sql: string,
    params?: HpqlParams,
    options?: HpqlQueryOptions,
  ): Promise<Array<T>>;
  queryValuesSql?(
    sql: string,
    params?: HpqlParams,
    options?: HpqlQueryOptions,
  ): Array<Array<HpqlValue>>;
  queryValuesSqlAsync?(
    sql: string,
    params?: HpqlParams,
    options?: HpqlQueryOptions,
  ): Promise<Array<Array<HpqlValue>>>;
  beginTransaction(options?: { readonly writeOnly?: boolean }): HpqlTransaction;
  transaction?<T>(fn: (tx: HpqlTransaction) => T): T;
  writeTransaction?<T>(fn: (tx: HpqlTransaction) => T): T;
  transactionAsync?<T>(fn: (tx: HpqlTransaction) => Promise<T> | T): Promise<T>;
  writeTransactionAsync?<T>(fn: (tx: HpqlTransaction) => Promise<T> | T): Promise<T>;
  bulkLoader(): HpqlBulkLoader;
  bulkInsertPositional?(table: string, rows: ReadonlyArray<ReadonlyArray<HpqlValue>>): number;
  ftsSearch(
    table: string,
    indexName: string,
    query: string,
    optionsOrLimit?: number | HpqlFtsSearchOptions,
  ): Array<HpqlFtsHit>;
  ftsSearchAsync(
    table: string,
    indexName: string,
    query: string,
    optionsOrLimit?: number | HpqlFtsSearchOptions,
  ): Promise<Array<HpqlFtsHit>>;
  ftsSearchRows?(
    table: string,
    indexName: string,
    query: string,
    options?: HpqlFtsSearchRowsOptions,
  ): HpqlFtsSearchRowsResult;
  ftsSearchRowsAsync?(
    table: string,
    indexName: string,
    query: string,
    options?: HpqlFtsSearchRowsOptions,
  ): Promise<HpqlFtsSearchRowsResult>;
  prepareTraverseI64?(
    table: string,
    sourceCol: string,
    targetCol: string,
    kindCol?: string | null,
  ): HpqlTraversePlan;
  search?(table: string, request: Record<string, unknown>): Record<string, unknown>;
  flush(): void;
  flushAsync(): Promise<void>;
  checkpoint(): void;
  checkpointAsync(): Promise<void>;
  compact(): boolean;
  compactAsync(): Promise<boolean>;
  compactMinor(): boolean;
  compactMinorAsync(): Promise<boolean>;
  refreshSnapshot(): boolean;
  refreshSnapshotAsync(): Promise<boolean>;
  importSqliteNative?(
    sqlitePath: string,
    options?: HpqlImportSqliteNativeOptions,
  ): HpqlImportSqliteStats;
  importSqliteNativeAsync?(
    sqlitePath: string,
    options?: HpqlImportSqliteNativeOptions,
  ): Promise<HpqlImportSqliteStats>;
}

export interface HpqlEmbeddedModule {
  readonly Database: {
    open(path: string, options?: HpqlOpenOptions): HpqlDatabase;
    inMemory(options?: HpqlOpenOptions): HpqlDatabase;
    generateEncryptionKey(): Uint8Array;
  };
  readonly importSqlite?: (
    sqlitePath: string,
    targetPathOrDb: string | HpqlDatabase,
    options?: {
      readonly chunkSize?: number | undefined;
      readonly compact?: boolean | undefined;
      readonly openOptions?: HpqlOpenOptions | undefined;
    },
  ) => HpqlImportSqliteStats;
}

export interface HpqlClientConfig {
  readonly filename: string;
  readonly readonly?: boolean | undefined;
  readonly spanAttributes?: Record<string, unknown> | undefined;
  /** Accepted for parity with SqliteClientConfig; HPQL shares one Database across async libuv tasks. */
  readonly readerWorker?: boolean | undefined;
  readonly writerWorker?: boolean | undefined;
  readonly cacheBytes?: number | undefined;
  readonly searchCacheBytes?: number | undefined;
  readonly durability?: HpqlDurability | undefined;
  readonly strictIndexes?: boolean | undefined;
  readonly encryption?: HpqlEncryptionOption | undefined;
  readonly autoCompactSegments?: number | null | undefined;
  readonly modulePath?: string | undefined;
  /** "native" (default) executes pure native HPQL; "sqlite" is retained only for compatibility benchmarks. */
  readonly dialect?: "native" | "sqlite" | undefined;
}

export class UnsupportedHpqlOperationError extends Schema.TaggedError<UnsupportedHpqlOperationError>()(
  "UnsupportedHpqlOperationError",
  {},
) {
  override get message(): string {
    return "Node HPQL client does not support executeStream.";
  }
}

let cachedModulePromise: Promise<HpqlEmbeddedModule> | undefined;
let cachedModuleKey: string | undefined;

export const loadHpqlEmbeddedModule = (modulePath?: string): Promise<HpqlEmbeddedModule> => {
  const configured = modulePath ?? process.env.HPQL_EMBEDDED_MODULE ?? "@hpql/embedded";
  if (cachedModulePromise !== undefined && cachedModuleKey === configured) {
    return cachedModulePromise;
  }
  const specifier =
    configured.startsWith("/") || configured.startsWith(".")
      ? NodeURL.pathToFileURL(configured).href
      : configured;
  cachedModuleKey = configured;
  cachedModulePromise = import(/* @vite-ignore */ specifier) as Promise<HpqlEmbeddedModule>;
  return cachedModulePromise;
};

export const isHpqlEmbeddedAvailable = async (modulePath?: string): Promise<boolean> => {
  try {
    const mod = await loadHpqlEmbeddedModule(modulePath);
    return typeof mod?.Database?.open === "function";
  } catch {
    return false;
  }
};

const hpqlDatabases = new WeakMap<Client.SqlClient, HpqlDatabase>();
const hpqlWriteEpochs = new WeakMap<Client.SqlClient, () => number>();

export const getHpqlDatabase = (client: Client.SqlClient): HpqlDatabase | undefined =>
  hpqlDatabases.get(client);

export const getHpqlWriteEpoch = (client: Client.SqlClient): number =>
  hpqlWriteEpochs.get(client)?.() ?? 0;

export const isHpqlCorruptError = (error: SqlError.SqlError): boolean => {
  const seen = new Set<unknown>();
  let cause: unknown = error.cause;
  while (Predicate.isObject(cause) && !seen.has(cause)) {
    seen.add(cause);
    if ("code" in cause && cause.code === "CORRUPT") return true;
    cause = "cause" in cause ? cause.cause : undefined;
  }
  return false;
};

const extractHpqlErrorCode = (cause: unknown): string | undefined => {
  if (Predicate.isObject(cause) && "code" in cause && typeof cause.code === "string") {
    return cause.code;
  }
  return undefined;
};

const extractErrorMessage = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);

const classifyHpqlError = (
  cause: unknown,
  message: string,
  operation: string,
): SqlError.SqlError => {
  const code = extractHpqlErrorCode(cause);
  const rawMessage = extractErrorMessage(cause);
  if (code === "SYNTAX" || code === "UNINDEXED" || code === "TYPE_MISMATCH") {
    return new SqlError.SqlError({
      reason: new SqlError.SqlSyntaxError({ cause, message: rawMessage || message, operation }),
    });
  }
  if (code === "CONSTRAINT") {
    if (/unique|primary key|duplicate/i.test(rawMessage)) {
      return new SqlError.SqlError({
        reason: new SqlError.UniqueViolation({
          cause,
          message: rawMessage || message,
          operation,
          constraint: rawMessage,
        }),
      });
    }
    return new SqlError.SqlError({
      reason: new SqlError.ConstraintError({ cause, message: rawMessage || message, operation }),
    });
  }
  if (code === "CONFLICT") {
    return new SqlError.SqlError({
      reason: new SqlError.SerializationError({ cause, message: rawMessage || message, operation }),
    });
  }
  if (code === "CRYPTO" || code === "AUTH") {
    return new SqlError.SqlError({
      reason: new SqlError.AuthenticationError({
        cause,
        message: rawMessage || message,
        operation,
      }),
    });
  }
  if (code === "STORAGE" && /lock|busy|already open/i.test(rawMessage)) {
    return new SqlError.SqlError({
      reason: new SqlError.LockTimeoutError({ cause, message: rawMessage || message, operation }),
    });
  }
  if (code === "RESOURCE_LIMIT") {
    return new SqlError.SqlError({
      reason: new SqlError.StatementTimeoutError({
        cause,
        message: rawMessage || message,
        operation,
      }),
    });
  }
  return new SqlError.SqlError({
    reason: new SqlError.UnknownError({ cause, message: rawMessage || message, operation }),
  });
};

const toHpqlValue = (value: unknown): HpqlValue => {
  if (value === undefined || value === null) return null;
  if (
    typeof value === "boolean" ||
    typeof value === "number" ||
    typeof value === "bigint" ||
    typeof value === "string" ||
    value instanceof Uint8Array ||
    value instanceof Float32Array
  ) {
    return value;
  }
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  if (value instanceof ArrayBuffer) {
    return new Uint8Array(value);
  }
  return String(value);
};

/**
 * Rewrites unquoted positional `?` placeholders (emitted by Effect's SQLite statement compiler)
 * into `$p1, $p2, ...` named parameters for native HPQL execution, skipping string literals,
 * backtick/double-quoted identifiers, and SQL comments.
 */
export function bindPositionalToNamed(
  statement: string,
  params: ReadonlyArray<unknown>,
): { readonly statement: string; readonly params: Record<string, HpqlValue> } {
  if (params.length === 0) {
    return { statement, params: {} };
  }
  const bound: Record<string, HpqlValue> = {};
  let out = "";
  let index = 0;
  let paramIdx = 0;
  while (index < statement.length) {
    const ch = statement[index]!;
    const next = statement[index + 1];
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      out += ch;
      index += 1;
      while (index < statement.length) {
        const c = statement[index]!;
        out += c;
        index += 1;
        if (c === "\\" && quote === "'" && index < statement.length) {
          out += statement[index]!;
          index += 1;
        } else if (c === quote) {
          if (statement[index] === quote) {
            out += quote;
            index += 1;
          } else {
            break;
          }
        }
      }
      continue;
    }
    if (ch === "-" && next === "-") {
      const end = statement.indexOf("\n", index + 2);
      if (end === -1) {
        out += statement.slice(index);
        break;
      }
      out += statement.slice(index, end + 1);
      index = end + 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      const end = statement.indexOf("*/", index + 2);
      if (end === -1) {
        out += statement.slice(index);
        break;
      }
      out += statement.slice(index, end + 2);
      index = end + 2;
      continue;
    }
    if (ch === "?" && paramIdx < params.length) {
      paramIdx += 1;
      const key = `p${paramIdx}`;
      bound[key] = toHpqlValue(params[paramIdx - 1]);
      out += `$${key}`;
      index += 1;
      continue;
    }
    out += ch;
    index += 1;
  }
  return { statement: out, params: bound };
}

const escapeHpqlIdentifier = Statement.defaultEscape("`");

/**
 * Native HPQL Statement.Compiler emitting positional `$1, $2, ...` placeholders and backtick-escaped
 * identifiers directly at compile time, avoiding runtime `?` scanning and named-parameter object
 * allocations on every query.
 */
export const makeCompilerHpql = (): Statement.Compiler => {
  const base = Statement.makeCompiler({
    dialect: "sqlite",
    placeholder: (index) => `$${index}`,
    onIdentifier: (value) => escapeHpqlIdentifier(value),
    onInsert: (columns, placeholders, values, returning) => {
      // `placeholders` has shape `($1,$2),($3,$4)` from Effect's RecordInsertHelper.
      const groups = placeholders.split("),(").map((g) => g.replace(/^\(/, "").replace(/\)$/, ""));
      const rowsSql = groups
        .map((group) => {
          const params = group.split(",");
          const fields = columns.map((col, idx) => `${col}: ${params[idx] ?? "NULL"}`).join(", ");
          return `{ ${fields} }`;
        })
        .join(", ");
      const flatBinds: Array<unknown> = [];
      for (const row of values) {
        for (const v of row) flatBinds.push(v);
      }
      if (returning !== undefined) {
        return [`${rowsSql} RETURN ${returning[0]}`, [...flatBinds, ...returning[1]]];
      }
      return [rowsSql, flatBinds];
    },
    onRecordUpdateSingle: (columns, values, returning) => {
      const binds: Array<unknown> = [];
      // Effect calls onRecordUpdateSingle without pre-assigned placeholder strings; fall back to
      // default rendering when called directly, or handle RETURN cleanly.
      const parts = columns.map((col, idx) => {
        binds.push(values[idx]);
        return `${col} = $${idx + 1}`;
      });
      if (returning !== undefined) {
        return [`${parts.join(", ")} RETURN ${returning[0]}`, [...binds, ...returning[1]]];
      }
      return [parts.join(", "), binds];
    },
    onRecordUpdate: () => ["", []],
    onCustom: () => ["", []],
  });

  const compile: Statement.Compiler["compile"] = (statement, withoutTransform) => {
    const [rawSql, binds] = base.compile(statement, withoutTransform);
    if (!rawSql.includes("(SELECT NULL WHERE 1=0)")) {
      return [rawSql, binds];
    }
    return [
      rawSql.replaceAll("(SELECT NULL WHERE 1=0)", "(GET json_each('[]') SELECT value)"),
      binds,
    ];
  };

  const compiler: Statement.Compiler = {
    dialect: base.dialect,
    compile,
    get withoutTransform() {
      return this;
    },
  };
  return compiler;
};

const isDdlOrControl = (statement: string): boolean =>
  /^\s*(?:CREATE|ALTER|DROP|TABLE|SHOW|EXPLAIN|TRACK|PRAGMA|VACUUM|ANALYZE|SET|USE|GRANT|REVOKE|BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE)\b/i.test(
    statement,
  );

const isReadOnlyStatement = (statement: string): boolean =>
  /^\s*(?:GET|SELECT|SHOW|EXPLAIN|PRAGMA)\b/i.test(statement);

const outcomeRows = (outcome: HpqlExecOutcome): ReadonlyArray<SqlConnection.Row> =>
  outcome.kind === "rows"
    ? (outcome.rows as ReadonlyArray<SqlConnection.Row>)
    : outcome.kind === "explain"
      ? [{ plan: outcome.plan }]
      : [];

const outcomeRaw = (outcome: HpqlExecOutcome) =>
  outcome.kind === "rows"
    ? { changes: outcome.affected, lastInsertRowid: outcome.lastInsertId ?? 0 }
    : { changes: 0, lastInsertRowid: 0 };

const outcomeValueArrays = (outcome: HpqlExecOutcome): ReadonlyArray<ReadonlyArray<unknown>> => {
  if (outcome.kind !== "rows" || outcome.rows.length === 0) return [];
  if (Array.isArray(outcome.rows[0])) {
    return outcome.rows as ReadonlyArray<ReadonlyArray<unknown>>;
  }
  const rows = outcome.rows as ReadonlyArray<HpqlRow>;
  const columns = outcome.columns.length > 0 ? outcome.columns : Object.keys(rows[0] ?? {});
  return rows.map((row) => columns.map((col) => row[col]));
};

const DEFAULT_CACHE_BYTES = 16 * 1024 * 1024;
const DEFAULT_SEARCH_CACHE_BYTES = 8 * 1024 * 1024;

const make = Effect.fn("makeHpqlClient")(function* (
  options: HpqlClientConfig,
): Effect.fn.Return<Client.SqlClient, SqlError.SqlError, Scope.Scope | Reactivity.Reactivity> {
  const isSqliteCompat = options.dialect === "sqlite";
  const compiler = isSqliteCompat ? Statement.makeCompilerSqlite() : makeCompilerHpql();
  const isMemory = options.filename === ":memory:" || options.filename === "";
  const hpqlModule = yield* Effect.tryPromise({
    try: () => loadHpqlEmbeddedModule(options.modulePath),
    catch: (cause) => classifyHpqlError(cause, "Failed to load @hpql/embedded", "open"),
  });

  const openOptions: HpqlOpenOptions = {
    encryption: options.encryption ?? { mode: "none" },
    cacheBytes: options.cacheBytes ?? DEFAULT_CACHE_BYTES,
    searchCacheBytes: options.searchCacheBytes ?? DEFAULT_SEARCH_CACHE_BYTES,
    durability: options.durability ?? "normal",
    strictIndexes: options.strictIndexes ?? !isSqliteCompat,
    ...(options.readonly === true ? { readOnly: true } : {}),
    ...(options.autoCompactSegments !== undefined
      ? { autoCompactSegments: options.autoCompactSegments }
      : {}),
  };

  const resolveOpenFilename = (filename: string): string => {
    try {
      return NodeFS.realpathSync(filename);
    } catch {
      return filename;
    }
  };

  const db = yield* Effect.try({
    try: () =>
      isMemory
        ? hpqlModule.Database.inMemory(openOptions)
        : hpqlModule.Database.open(resolveOpenFilename(options.filename), openOptions),
    catch: (cause) => classifyHpqlError(cause, "Failed to open HPQL database", "open"),
  });

  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      try {
        if (!db.isClosed) {
          if (!db.isReadOnly && !isMemory) {
            await db.checkpointAsync().catch(() => undefined);
          }
          db.close();
        }
      } catch {
        // Ignore close errors during shutdown finalization.
      }
    }),
  );

  const useSqliteCompat =
    isSqliteCompat &&
    typeof db.prepareSql === "function" &&
    typeof db.executeSqlAsync === "function";

  // Match NodeSqliteClient: execute synchronously by default (keeping TestClock fiber stepping
  // deterministic in tests) and offload to libuv async worker tasks when readerWorker/writerWorker
  // is enabled on file-backed databases.
  const useAsync = !isMemory && (options.writerWorker === true || options.readerWorker === true);

  const prepareNative = (statement: string) =>
    Effect.try({
      try: () => db.prepare(statement),
      catch: (cause) => classifyHpqlError(cause, "Failed to prepare statement", "prepare"),
    });

  const prepareSql = (statement: string) =>
    Effect.try({
      try: () => db.prepareSql!(statement),
      catch: (cause) => classifyHpqlError(cause, "Failed to prepare SQL statement", "prepare"),
    });

  const nativePrepareCache = yield* Cache.makeWith(prepareNative, {
    capacity: 512,
    timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.minutes(10) : Duration.zero),
  });

  const sqlPrepareCache = yield* Cache.makeWith(prepareSql, {
    capacity: 512,
    timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.minutes(10) : Duration.zero),
  });

  const invalidatePreparedCaches = Effect.all([
    Cache.invalidateAll(nativePrepareCache),
    Cache.invalidateAll(sqlPrepareCache),
  ]);

  const writerSemaphore = yield* Semaphore.make(1);
  let writeEpoch = 0;
  const noteWrite = (statement?: string) => {
    if (statement === undefined || !isReadOnlyStatement(statement)) {
      writeEpoch += 1;
    }
  };

  const bindInput = (
    sql: string,
    params: ReadonlyArray<unknown>,
  ): { readonly statement: string; readonly params: HpqlParams } => {
    if (params.length === 0) {
      return { statement: sql, params: [] };
    }
    // Native HPQL statements compiled by makeCompilerHpql() already use $1, $2, ... and accept
    // positional value arrays directly without scanning or allocating named parameter objects.
    // Only fall back to rewriting `?` if an explicit sql.unsafe() string used `?` placeholders.
    if (!useSqliteCompat && sql.includes("?") && !sql.includes("$1")) {
      return bindPositionalToNamed(sql, params);
    }
    const converted = new Array<HpqlValue>(params.length);
    for (let i = 0; i < params.length; i++) {
      converted[i] = toHpqlValue(params[i]);
    }
    return { statement: sql, params: converted };
  };

  const runStandalone = (
    sql: string,
    params: ReadonlyArray<unknown>,
    mode: "rows" | "raw" | "values",
    cached: boolean,
  ): Effect.Effect<ReadonlyArray<unknown>, SqlError.SqlError> =>
    Effect.withFiber<ReadonlyArray<unknown>, SqlError.SqlError>((fiber) => {
      const safeIntegers = Boolean(Context.get(fiber.context, Client.SafeIntegers));
      const queryOpts: HpqlQueryOptions | undefined = safeIntegers
        ? { safeIntegers: true }
        : undefined;
      const bound = bindInput(sql, params);
      const ddl = isDdlOrControl(bound.statement);

      const execUnprepared = (
        useAsync
          ? Effect.tryPromise({
              try: async () => {
                if (mode === "values") {
                  if (useSqliteCompat && db.queryValuesSqlAsync) {
                    return await db.queryValuesSqlAsync(bound.statement, bound.params, queryOpts);
                  }
                  if (!useSqliteCompat && db.queryValuesAsync) {
                    return await db.queryValuesAsync(bound.statement, bound.params, queryOpts);
                  }
                }
                const outcome =
                  useSqliteCompat && db.executeSqlAsync
                    ? await db.executeSqlAsync(bound.statement, bound.params, queryOpts)
                    : await db.executeAsync(bound.statement, bound.params, queryOpts);
                if (mode === "raw") {
                  return outcomeRaw(outcome) as unknown as ReadonlyArray<unknown>;
                }
                if (mode === "values") {
                  return outcomeValueArrays(outcome);
                }
                return outcomeRows(outcome);
              },
              catch: (cause) => classifyHpqlError(cause, "Failed to execute statement", "execute"),
            })
          : Effect.try({
              try: () => {
                if (mode === "values") {
                  if (useSqliteCompat && db.queryValuesSql) {
                    return db.queryValuesSql(bound.statement, bound.params, queryOpts);
                  }
                  if (!useSqliteCompat && db.queryValues) {
                    return db.queryValues(bound.statement, bound.params, queryOpts);
                  }
                }
                const outcome =
                  useSqliteCompat && db.executeSql
                    ? db.executeSql(bound.statement, bound.params, queryOpts)
                    : db.execute(bound.statement, bound.params, queryOpts);
                if (mode === "raw") {
                  return outcomeRaw(outcome) as unknown as ReadonlyArray<unknown>;
                }
                if (mode === "values") {
                  return outcomeValueArrays(outcome);
                }
                return outcomeRows(outcome);
              },
              catch: (cause) => classifyHpqlError(cause, "Failed to execute statement", "execute"),
            })
      ).pipe(Effect.tap(() => (ddl ? invalidatePreparedCaches : Effect.void)));

      if (!cached || ddl) {
        return execUnprepared.pipe(Effect.tap(() => Effect.sync(() => noteWrite(bound.statement))));
      }

      if (useSqliteCompat) {
        return Effect.flatMap(Cache.get(sqlPrepareCache, bound.statement), (stmt) =>
          (useAsync
            ? Effect.tryPromise({
                try: async () => {
                  if (mode === "raw") {
                    return outcomeRaw(
                      await stmt.executeAsync(bound.params, queryOpts),
                    ) as unknown as ReadonlyArray<unknown>;
                  }
                  if (mode === "values") {
                    return await stmt.queryValuesAsync(bound.params, queryOpts);
                  }
                  return await stmt.queryAsync(bound.params, queryOpts);
                },
                catch: (cause) =>
                  classifyHpqlError(cause, "Failed to execute SQL statement", "execute"),
              })
            : Effect.try({
                try: () => {
                  if (mode === "raw") {
                    return outcomeRaw(
                      stmt.execute(bound.params, queryOpts),
                    ) as unknown as ReadonlyArray<unknown>;
                  }
                  if (mode === "values") {
                    return stmt.queryValues(bound.params, queryOpts);
                  }
                  return stmt.query(bound.params, queryOpts);
                },
                catch: (cause) =>
                  classifyHpqlError(cause, "Failed to execute SQL statement", "execute"),
              })
          ).pipe(Effect.tap(() => Effect.sync(() => noteWrite(bound.statement)))),
        );
      }

      return Effect.flatMap(Cache.get(nativePrepareCache, bound.statement), (stmt) =>
        (useAsync
          ? Effect.tryPromise({
              try: async () => {
                if (mode === "raw") {
                  return outcomeRaw(
                    await stmt.executeAsync(bound.params, queryOpts),
                  ) as unknown as ReadonlyArray<unknown>;
                }
                if (mode === "values") {
                  if (stmt.queryValuesAsync) {
                    return await stmt.queryValuesAsync(bound.params, queryOpts);
                  }
                  return outcomeValueArrays(await stmt.executeAsync(bound.params, queryOpts));
                }
                return await stmt.queryAsync(bound.params, queryOpts);
              },
              catch: (cause) => classifyHpqlError(cause, "Failed to execute statement", "execute"),
            })
          : Effect.try({
              try: () => {
                if (mode === "raw") {
                  return outcomeRaw(
                    stmt.execute(bound.params, queryOpts),
                  ) as unknown as ReadonlyArray<unknown>;
                }
                if (mode === "values") {
                  if (stmt.queryValues) {
                    return stmt.queryValues(bound.params, queryOpts);
                  }
                  return outcomeValueArrays(stmt.execute(bound.params, queryOpts));
                }
                return stmt.query(bound.params, queryOpts);
              },
              catch: (cause) => classifyHpqlError(cause, "Failed to execute statement", "execute"),
            })
        ).pipe(Effect.tap(() => Effect.sync(() => noteWrite(bound.statement)))),
      );
    });

  const makeConnection = (role: "reader" | "writer"): SqlConnection.Connection => {
    let activeTx: HpqlTransaction | null = null;
    let activeTxDirty = false;

    const runOnTx = (
      tx: HpqlTransaction,
      sql: string,
      params: ReadonlyArray<unknown>,
      mode: "rows" | "raw" | "values",
      cached: boolean,
    ): Effect.Effect<ReadonlyArray<unknown>, SqlError.SqlError> =>
      Effect.withFiber<ReadonlyArray<unknown>, SqlError.SqlError>((fiber) => {
        const safeIntegers = Boolean(Context.get(fiber.context, Client.SafeIntegers));
        const queryOpts: HpqlQueryOptions | undefined = safeIntegers
          ? { safeIntegers: true }
          : undefined;
        const bound = bindInput(sql, params);
        const ddl = isDdlOrControl(bound.statement);
        if (!isReadOnlyStatement(bound.statement)) {
          activeTxDirty = true;
        }

        if (cached && !ddl) {
          if (useSqliteCompat && tx.executePreparedSqlAsync && tx.queryPreparedSqlAsync) {
            return Effect.flatMap(Cache.get(sqlPrepareCache, bound.statement), (stmt) =>
              useAsync
                ? Effect.tryPromise({
                    try: async () => {
                      if (mode === "raw") {
                        return outcomeRaw(
                          await tx.executePreparedSqlAsync!(stmt, bound.params, queryOpts),
                        ) as unknown as ReadonlyArray<unknown>;
                      }
                      if (mode === "values" && tx.queryValuesPreparedSqlAsync) {
                        return await tx.queryValuesPreparedSqlAsync(stmt, bound.params, queryOpts);
                      }
                      return await tx.queryPreparedSqlAsync!(stmt, bound.params, queryOpts);
                    },
                    catch: (cause) =>
                      classifyHpqlError(cause, "Failed to execute SQL statement", "execute"),
                  })
                : Effect.try({
                    try: () => {
                      if (mode === "raw") {
                        return outcomeRaw(
                          tx.executePreparedSql!(stmt, bound.params, queryOpts),
                        ) as unknown as ReadonlyArray<unknown>;
                      }
                      if (mode === "values" && tx.queryValuesPreparedSql) {
                        return tx.queryValuesPreparedSql(stmt, bound.params, queryOpts);
                      }
                      return tx.queryPreparedSql!(stmt, bound.params, queryOpts);
                    },
                    catch: (cause) =>
                      classifyHpqlError(cause, "Failed to execute SQL statement", "execute"),
                  }),
            );
          }

          if (!useSqliteCompat && tx.executePreparedAsync && tx.queryPreparedAsync) {
            return Effect.flatMap(Cache.get(nativePrepareCache, bound.statement), (stmt) =>
              useAsync
                ? Effect.tryPromise({
                    try: async () => {
                      if (mode === "raw") {
                        return outcomeRaw(
                          await tx.executePreparedAsync!(stmt, bound.params, queryOpts),
                        ) as unknown as ReadonlyArray<unknown>;
                      }
                      if (mode === "values" && tx.queryValuesPreparedAsync) {
                        return await tx.queryValuesPreparedAsync(stmt, bound.params, queryOpts);
                      }
                      return await tx.queryPreparedAsync!(stmt, bound.params, queryOpts);
                    },
                    catch: (cause) =>
                      classifyHpqlError(cause, "Failed to execute statement", "execute"),
                  })
                : Effect.try({
                    try: () => {
                      if (mode === "raw") {
                        return outcomeRaw(
                          tx.executePrepared(stmt, bound.params, queryOpts),
                        ) as unknown as ReadonlyArray<unknown>;
                      }
                      if (mode === "values" && tx.queryValuesPrepared) {
                        return tx.queryValuesPrepared(stmt, bound.params, queryOpts);
                      }
                      return tx.queryPrepared!(stmt, bound.params, queryOpts);
                    },
                    catch: (cause) =>
                      classifyHpqlError(cause, "Failed to execute statement", "execute"),
                  }),
            );
          }
        }

        return (
          useAsync
            ? Effect.tryPromise({
                try: async () => {
                  if (mode === "values") {
                    if (useSqliteCompat && tx.queryValuesSqlAsync) {
                      return await tx.queryValuesSqlAsync(bound.statement, bound.params, queryOpts);
                    }
                    if (!useSqliteCompat && tx.queryValuesAsync) {
                      return await tx.queryValuesAsync(bound.statement, bound.params, queryOpts);
                    }
                  }
                  const outcome =
                    useSqliteCompat && tx.executeSqlAsync
                      ? await tx.executeSqlAsync(bound.statement, bound.params, queryOpts)
                      : await tx.executeAsync(bound.statement, bound.params, queryOpts);
                  if (mode === "raw") {
                    return outcomeRaw(outcome) as unknown as ReadonlyArray<unknown>;
                  }
                  if (mode === "values") {
                    return outcomeValueArrays(outcome);
                  }
                  return outcomeRows(outcome);
                },
                catch: (cause) =>
                  classifyHpqlError(cause, "Failed to execute statement", "execute"),
              })
            : Effect.try({
                try: () => {
                  if (mode === "values") {
                    if (useSqliteCompat && tx.queryValuesSql) {
                      return tx.queryValuesSql(bound.statement, bound.params, queryOpts);
                    }
                    if (!useSqliteCompat && tx.queryValues) {
                      return tx.queryValues(bound.statement, bound.params, queryOpts);
                    }
                  }
                  const outcome =
                    useSqliteCompat && tx.executeSql
                      ? tx.executeSql(bound.statement, bound.params, queryOpts)
                      : tx.execute(bound.statement, bound.params, queryOpts);
                  if (mode === "raw") {
                    return outcomeRaw(outcome) as unknown as ReadonlyArray<unknown>;
                  }
                  if (mode === "values") {
                    return outcomeValueArrays(outcome);
                  }
                  return outcomeRows(outcome);
                },
                catch: (cause) =>
                  classifyHpqlError(cause, "Failed to execute statement", "execute"),
              })
        ).pipe(Effect.tap(() => (ddl ? invalidatePreparedCaches : Effect.void)));
      });

    const run = (
      sql: string,
      params: ReadonlyArray<unknown>,
      mode: "rows" | "raw" | "values",
      cached: boolean,
    ) =>
      Effect.suspend(() => {
        if (activeTx !== null) {
          return runOnTx(activeTx, sql, params, mode, cached);
        }
        return runStandalone(sql, params, mode, cached);
      });

    const handleControl = (
      sql: string,
    ): Effect.Effect<ReadonlyArray<unknown>, SqlError.SqlError> | undefined => {
      const trimmed = sql.trim();
      if (/^BEGIN\b/i.test(trimmed)) {
        return Effect.try({
          try: () => {
            // Avoid writeOnly: true because an AUTO_INCREMENT sequence lease commits the catalog
            // mid-transaction and trips PackedStorage's no-read-tracking conflict check on commit.
            activeTx = db.beginTransaction();
            activeTxDirty = false;
            return [];
          },
          catch: (cause) => classifyHpqlError(cause, "Failed to begin transaction", "begin"),
        });
      }
      if (/^COMMIT\b/i.test(trimmed)) {
        return useAsync
          ? Effect.tryPromise({
              try: async () => {
                const tx = activeTx;
                const dirty = activeTxDirty;
                activeTx = null;
                activeTxDirty = false;
                if (tx !== null) await tx.commitAsync();
                if (dirty) noteWrite();
                return [];
              },
              catch: (cause) => classifyHpqlError(cause, "Failed to commit transaction", "commit"),
            })
          : Effect.try({
              try: () => {
                const tx = activeTx;
                const dirty = activeTxDirty;
                activeTx = null;
                activeTxDirty = false;
                if (tx !== null) tx.commit();
                if (dirty) noteWrite();
                return [];
              },
              catch: (cause) => classifyHpqlError(cause, "Failed to commit transaction", "commit"),
            });
      }
      if (/^ROLLBACK\s+TO\s+(?:SAVEPOINT\s+)?([a-zA-Z_][a-zA-Z0-9_]*)\s*;?$/i.test(trimmed)) {
        const match = /^ROLLBACK\s+TO\s+(?:SAVEPOINT\s+)?([a-zA-Z_][a-zA-Z0-9_]*)\s*;?$/i.exec(
          trimmed,
        )!;
        return Effect.try({
          try: () => {
            activeTx?.rollbackToSavepoint(match[1]!);
            return [];
          },
          catch: (cause) =>
            classifyHpqlError(cause, "Failed to roll back savepoint", "rollbackToSavepoint"),
        });
      }
      if (/^ROLLBACK\b/i.test(trimmed)) {
        return useAsync
          ? Effect.tryPromise({
              try: async () => {
                const tx = activeTx;
                activeTx = null;
                activeTxDirty = false;
                if (tx !== null) await tx.rollbackAsync();
                return [];
              },
              catch: (cause) =>
                classifyHpqlError(cause, "Failed to roll back transaction", "rollback"),
            })
          : Effect.try({
              try: () => {
                const tx = activeTx;
                activeTx = null;
                activeTxDirty = false;
                if (tx !== null) tx.rollback();
                return [];
              },
              catch: (cause) =>
                classifyHpqlError(cause, "Failed to roll back transaction", "rollback"),
            });
      }
      if (/^SAVEPOINT\s+([a-zA-Z_][a-zA-Z0-9_]*)\s*;?$/i.test(trimmed)) {
        const match = /^SAVEPOINT\s+([a-zA-Z_][a-zA-Z0-9_]*)\s*;?$/i.exec(trimmed)!;
        return Effect.try({
          try: () => {
            activeTx?.savepoint(match[1]!);
            return [];
          },
          catch: (cause) => classifyHpqlError(cause, "Failed to create savepoint", "savepoint"),
        });
      }
      if (/^RELEASE\s+(?:SAVEPOINT\s+)?([a-zA-Z_][a-zA-Z0-9_]*)\s*;?$/i.test(trimmed)) {
        const match = /^RELEASE\s+(?:SAVEPOINT\s+)?([a-zA-Z_][a-zA-Z0-9_]*)\s*;?$/i.exec(trimmed)!;
        return Effect.try({
          try: () => {
            activeTx?.releaseSavepoint(match[1]!);
            return [];
          },
          catch: (cause) =>
            classifyHpqlError(cause, "Failed to release savepoint", "releaseSavepoint"),
        });
      }
      return undefined;
    };

    const prepareBatchItems = Effect.fnUntraced(function* (
      statements: ReadonlyArray<readonly [sql: string, params: ReadonlyArray<unknown>]>,
    ) {
      const items: Array<HpqlBatchStatementItem> = [];
      for (const [sql, params] of statements) {
        const bound = bindInput(sql, params);
        if (!isDdlOrControl(bound.statement)) {
          const stmt = useSqliteCompat
            ? yield* Cache.get(sqlPrepareCache, bound.statement)
            : yield* Cache.get(nativePrepareCache, bound.statement);
          items.push({ stmt, params: bound.params });
        } else {
          items.push({ stmt: bound.statement, params: bound.params });
        }
      }
      return items;
    });

    return Function.identity<SqlConnection.Connection>({
      execute(sql, params, rowTransform) {
        const effect = run(sql, params, "rows", true) as Effect.Effect<
          ReadonlyArray<SqlConnection.Row>,
          SqlError.SqlError
        >;
        return rowTransform ? Effect.map(effect, rowTransform) : effect;
      },
      ...(role === "writer" && {
        executeBatch: Effect.fnUntraced(function* (statements) {
          const atomic = yield* AtomicWrite;
          const safeIntegers = yield* Effect.withFiber((fiber) =>
            Effect.succeed(Boolean(Context.get(fiber.context, Client.SafeIntegers))),
          );
          const queryOpts: HpqlQueryOptions | undefined = safeIntegers
            ? { safeIntegers: true }
            : undefined;

          if (activeTx !== null && (useAsync ? activeTx.executeManyAsync : activeTx.executeMany)) {
            const items = yield* prepareBatchItems(statements);
            activeTxDirty = true;
            const outcomes = yield* useAsync
              ? Effect.tryPromise({
                  try: () => activeTx!.executeManyAsync!(items, queryOpts),
                  catch: (cause) => classifyHpqlError(cause, "Failed to execute batch", "execute"),
                })
              : Effect.try({
                  try: () => activeTx!.executeMany!(items, queryOpts),
                  catch: (cause) => classifyHpqlError(cause, "Failed to execute batch", "execute"),
                });
            return outcomes.map(outcomeRows);
          }

          if (activeTx === null && (useAsync ? db.executeManyAsync : db.executeMany)) {
            const items = yield* prepareBatchItems(statements);
            const outcomes = yield* useAsync
              ? Effect.tryPromise({
                  try: () => db.executeManyAsync!(items, { atomic, ...queryOpts }),
                  catch: (cause) => classifyHpqlError(cause, "Failed to execute batch", "execute"),
                })
              : Effect.try({
                  try: () => db.executeMany!(items, { atomic, ...queryOpts }),
                  catch: (cause) => classifyHpqlError(cause, "Failed to execute batch", "execute"),
                });
            noteWrite();
            return outcomes.map(outcomeRows);
          }

          const results: Array<ReadonlyArray<SqlConnection.Row>> = [];
          for (const [sql, params] of statements) {
            results.push(
              (yield* run(sql, params, "rows", true)) as ReadonlyArray<SqlConnection.Row>,
            );
          }
          return results;
        }),
      }),
      executeRaw(sql, params) {
        return run(sql, params, "raw", true);
      },
      executeValues(sql, params) {
        return run(sql, params, "values", true) as Effect.Effect<
          ReadonlyArray<ReadonlyArray<unknown>>,
          SqlError.SqlError
        >;
      },
      executeValuesUnprepared(sql, params) {
        return run(sql, params ?? [], "values", false) as Effect.Effect<
          ReadonlyArray<ReadonlyArray<unknown>>,
          SqlError.SqlError
        >;
      },
      executeUnprepared(sql, params, rowTransform) {
        const control = handleControl(sql);
        const effect = (control ?? run(sql, params ?? [], "rows", false)) as Effect.Effect<
          ReadonlyArray<SqlConnection.Row>,
          SqlError.SqlError
        >;
        return rowTransform ? Effect.map(effect, rowTransform) : effect;
      },
      executeStream(_sql, _params) {
        return Stream.die(new UnsupportedHpqlOperationError());
      },
    });
  };

  const writerConnection = makeConnection("writer");
  const idleReaders: Array<SqlConnection.Connection> = [];
  const acquireReader = () => idleReaders.pop() ?? makeConnection("reader");
  const releaseReader = (conn: SqlConnection.Connection) => {
    if (idleReaders.length < 16) {
      idleReaders.push(conn);
    }
  };

  const annotateConnection = (context: Context.Context<never>, connection: "reader" | "writer") => {
    const span = Context.getOrUndefined(context, Tracer.ParentSpan);
    if (span?._tag === "Span") {
      span.attribute("db.connection", connection);
    }
  };

  const borrower: SqlConnection.Borrower = (use) =>
    Effect.withFiber((fiber) => {
      if (Context.get(fiber.context, ReadOnly) || options.readonly === true) {
        annotateConnection(fiber.context, "reader");
        return Effect.acquireUseRelease(Effect.sync(acquireReader), use, (conn) =>
          Effect.sync(() => releaseReader(conn)),
        );
      }
      annotateConnection(fiber.context, "writer");
      return writerSemaphore.withPermits(1)(use(writerConnection));
    });

  const transactionAcquirer = Effect.uninterruptibleMask((maskRestore) =>
    Effect.withFiber((fiber) => {
      const scope = Context.getUnsafe(fiber.context, Scope.Scope);
      if (Context.get(fiber.context, ReadOnly) || options.readonly === true) {
        annotateConnection(fiber.context, "reader");
        const conn = acquireReader();
        return Scope.addFinalizer(
          scope,
          Effect.sync(() => releaseReader(conn)),
        ).pipe(Effect.as(conn));
      }
      annotateConnection(fiber.context, "writer");
      return Effect.tap(maskRestore(writerSemaphore.take(1)), () =>
        Scope.addFinalizer(scope, writerSemaphore.release(1)),
      ).pipe(Effect.as(writerConnection));
    }),
  );

  const client = yield* Client.make({
    driver: "hpql:embedded",
    acquirer: transactionAcquirer,
    borrower,
    compiler,
    transactionAcquirer,
    beginTransaction: options.readonly === true ? "BEGIN" : "BEGIN IMMEDIATE",
    onCommitFailure: (conn) => Effect.asVoid(conn.executeUnprepared("ROLLBACK", [], undefined)),
    spanAttributes: [
      ...(options.spanAttributes ? Object.entries(options.spanAttributes) : []),
      [ATTR_DB_SYSTEM_NAME, "hpql"],
    ],
  });

  hpqlDatabases.set(client, db);
  hpqlWriteEpochs.set(client, () => writeEpoch);
  if (!options.readonly) {
    registerAtomicBatchClient(client);
  }
  return client;
});

export const layer = (config: HpqlClientConfig): Layer.Layer<Client.SqlClient, SqlError.SqlError> =>
  Layer.effect(Client.SqlClient, make(config)).pipe(Layer.provide(Reactivity.layer));
