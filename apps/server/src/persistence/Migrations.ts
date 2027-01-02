import * as NodeHpqlClient from "@t3tools/shared/nodeHpqlClient";
import * as Migrator from "effect/sql/Migrator";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as CliError from "effect/cli/CliError";
import * as DatabaseMigrationProgress from "./DatabaseMigrationProgress.ts";
import {
  DATABASE_MIGRATIONS_FINISHED_MESSAGE,
  DATABASE_MIGRATIONS_STARTED_MESSAGE,
  formatDatabaseMigrationProgress,
} from "@t3tools/shared/databaseMigrationLog";
import {
  HPQL_SCHEMA_BATCH,
  HPQL_SCHEMA_STATEMENTS,
  PURE_HPQL_SCHEMA_NAME,
  PURE_HPQL_SCHEMA_VERSION,
} from "./HpqlSchema.ts";

export interface HpqlMigrationEntry {
  readonly id: number;
  readonly name: string;
  readonly apply: Effect.Effect<void, SqlError.SqlError, SqlClient.SqlClient>;
}

const applyPureHpqlSchema: Effect.Effect<void, SqlError.SqlError, SqlClient.SqlClient> = Effect.gen(
  function* () {
    const sql = yield* SqlClient.SqlClient;
    const hpqlDb = NodeHpqlClient.getHpqlDatabase(sql);
    if (hpqlDb !== undefined) {
      yield* Effect.try({
        try: () => hpqlDb.executeBatch(HPQL_SCHEMA_BATCH),
        catch: (cause) =>
          new SqlError.SqlError({
            reason: new SqlError.UnknownError({
              cause,
              operation: "execute",
              message: cause instanceof Error ? cause.message : String(cause),
            }),
          }),
      });
      return;
    }
    for (const statement of HPQL_SCHEMA_STATEMENTS) {
      yield* sql.unsafe(statement);
    }
  },
);

const applyProgressWrites: Effect.Effect<void, SqlError.SqlError, SqlClient.SqlClient> = Effect.gen(
  function* () {
    const sql = yield* SqlClient.SqlClient;
    const cols = yield* sql<{
      readonly column?: string;
      readonly name?: string;
      readonly column_name?: string;
    }>`SHOW COLUMNS FROM orchestration_v2_projection_threads`;
    const hasLastSequence = cols.some(
      (c) => String(c.column ?? c.name ?? c.column_name ?? "") === "last_sequence",
    );
    if (!hasLastSequence) {
      yield* sql`
        ALTER TABLE orchestration_v2_projection_threads
          ADD last_sequence i64 DEFAULT 0,
          ADD INDEX orchestration_v2_projection_threads_last_sequence_idx (last_sequence)
      `;
      yield* sql`
        UPDATE orchestration_v2_projection_threads SCAN
        WHERE true
        SET last_sequence = COALESCE((
          GET orchestration_events
          WHERE application_event_version = 2 AND aggregate_kind = 'thread'
            AND stream_id = orchestration_v2_projection_threads.thread_id
          SELECT MAX(sequence)
        ), 0)
      `;
    }
    yield* sql`DROP TABLE IF EXISTS orchestration_v2_turn_item_positions`;
  },
);

const migrationEntries: ReadonlyArray<HpqlMigrationEntry> = [
  {
    id: PURE_HPQL_SCHEMA_VERSION,
    name: PURE_HPQL_SCHEMA_NAME,
    apply: applyPureHpqlSchema,
  },
  {
    id: 2,
    name: "ProgressWrites",
    apply: applyProgressWrites,
  },
];

export const migrationManifest: ReadonlyArray<readonly [id: number, name: string]> =
  migrationEntries.map((entry) => [entry.id, entry.name] as const);

export const LATEST_DEADLINE_BREAKING_MIGRATION_ID = 0;

const manifestNames = new Map<number, string>(migrationManifest);
export const BUILD_MIGRATION_HEAD = Math.max(...migrationManifest.map(([id]) => id));

type MigrationRow = { readonly id: number; readonly name: string };

export const migrationPrefetchBytes = (availableBytes: number): number =>
  Math.max(0, Math.min(2 * 1024 * 1024 * 1024, Math.floor(availableBytes / 4)));

export function checkMigrationHistory(
  recorded: ReadonlyArray<MigrationRow>,
  throughId = BUILD_MIGRATION_HEAD,
) {
  const unknown = recorded.findLast(({ id }) => !manifestNames.has(id));
  if (unknown) {
    return {
      reason: `This T3 Code build does not support database migration ${unknown.id}_${unknown.name}. Its latest migration is ${BUILD_MIGRATION_HEAD}. Start the build that wrote the database or update to a release that includes this migration.`,
    };
  }
  const latest = recorded.at(-1)?.id ?? 0;
  const names = new Map(recorded.map(({ id, name }) => [id, name]));
  for (const [id, name] of migrationManifest) {
    if (id > latest || id > throughId) continue;
    const actual = names.get(id);
    if (actual !== name) {
      return {
        reason: `This database's migration history would skip ${id}_${name} (recorded: ${actual ?? "nothing"}). Start the build that wrote it, or report this migration history so an upgrade path can be added.`,
      };
    }
  }
  return { history: recorded, latest, preview: false };
}

class UnsupportedMigrationHistoryError extends Migrator.MigrationError {
  override get [CliError.userMessage]() {
    return this.message;
  }
}

export const checkMigrations = Effect.fn("checkMigrations")(function* (throughId?: number) {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql<{ readonly table_name: string }>`
    GET _hpql_tables SCAN WHERE table_name = 't3_schema_migrations' SELECT table_name
  `;
  if (tables.length === 0) return { latest: 0, preview: false };
  const recorded = yield* sql<MigrationRow>`
    GET t3_schema_migrations SCAN ORDER BY migration_id SELECT migration_id AS id, name
  `;
  const result = checkMigrationHistory(recorded, throughId);
  if (result.reason !== undefined) {
    return yield* new UnsupportedMigrationHistoryError({
      kind: "BadState",
      message: result.reason,
    });
  }
  return { latest: result.latest, preview: result.preview };
});

export const isDatabaseBusy = (cause: unknown) =>
  SqlError.isSqlError(cause) && cause.reason._tag === "LockTimeoutError";

export const checkDatabaseFile = Effect.fn("checkDatabaseFile")(function* (
  filename: string,
  options?: {
    readonly writerWorker?: boolean;
    readonly sqliteClientLayer?: typeof NodeHpqlClient.layer;
  },
) {
  const clientLayer = options?.sqliteClientLayer ?? NodeHpqlClient.layer;
  yield* checkMigrations().pipe(
    Effect.provide(
      clientLayer({
        filename,
        readonly: true,
      }),
    ),
  );
});

export interface RunMigrationsOptions {
  readonly toMigrationInclusive?: number | undefined;
}

export const runMigrations = Effect.fn("runMigrations")(function* ({
  toMigrationInclusive,
}: RunMigrationsOptions = {}) {
  const sql = yield* SqlClient.SqlClient;
  const progress = yield* Effect.serviceOption(DatabaseMigrationProgress.DatabaseMigrationProgress);
  const { latest: latestRecordedId } = yield* checkMigrations(toMigrationInclusive);
  const targetHead = toMigrationInclusive ?? BUILD_MIGRATION_HEAD;
  if (latestRecordedId < targetHead) {
    yield* Effect.log(DATABASE_MIGRATIONS_STARTED_MESSAGE);
  }
  const pending = migrationEntries.filter(
    (entry) =>
      entry.id > latestRecordedId &&
      (toMigrationInclusive === undefined || entry.id <= toMigrationInclusive),
  );
  const executedMigrations: Array<readonly [id: number, name: string]> = [];
  yield* Effect.gen(function* () {
    for (const [index, entry] of pending.entries()) {
      const step = {
        current: index + 1,
        total: pending.length,
      };
      if (Option.isSome(progress)) {
        yield* Ref.set(progress.value.current, step);
      }
      if (latestRecordedId > 0) {
        yield* Effect.log(formatDatabaseMigrationProgress(step)).pipe(
          Effect.annotateLogs({
            migration: `${entry.id}_${entry.name}`,
            progress: `${index + 1} of ${pending.length}`,
          }),
        );
      }
      yield* entry.apply;
      yield* sql`
        PUT t3_schema_migrations { migration_id: ${entry.id}, name: ${entry.name} }
        ON CONFLICT (migration_id) NOTHING
      `;
      executedMigrations.push([entry.id, entry.name]);
    }
  }).pipe(
    Effect.ensuring(Option.isSome(progress) ? Ref.set(progress.value.current, null) : Effect.void),
  );
  const migrations = executedMigrations.map(([id, name]) => `${id}_${name}`);
  yield* migrations.length === 0
    ? Effect.logDebug("Database schema is current")
    : Effect.log(DATABASE_MIGRATIONS_FINISHED_MESSAGE).pipe(Effect.annotateLogs({ migrations }));

  return executedMigrations;
});
