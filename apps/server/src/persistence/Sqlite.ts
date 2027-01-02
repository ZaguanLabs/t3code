import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as CliError from "effect/cli/CliError";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as NodeHpqlClient from "@t3tools/shared/nodeHpqlClient";

import { BUILD_MIGRATION_HEAD, checkMigrations, runMigrations } from "./Migrations.ts";
import { missingDatabaseError } from "./databaseMigrationHead.ts";
import {
  isLegacyHpqlDatabase,
  migrateSqliteToHpql,
  upgradeLegacyHpqlToPureHpql,
} from "./migrateSqliteToHpql.ts";
import * as ServerConfig from "../config.ts";
import * as ServerOwnership from "../serverOwnership.ts";

export const WAL_SIZE_LIMIT_BYTES = 128 * 1024 * 1024;

export const SqliteClientLayer = Context.Reference<typeof NodeHpqlClient.layer>(
  "t3/persistence/Sqlite/SqliteClientLayer",
  { defaultValue: () => NodeHpqlClient.layer },
);

export class ServerOwnsDatabaseError extends Schema.TaggedError<ServerOwnsDatabaseError>()(
  "ServerOwnsDatabaseError",
  { stateDir: Schema.String },
) {
  override get message(): string {
    return `Another T3 Code process, usually a running server, owns ${this.stateDir}, and this CLI would change its database schema. Use the \`t3\` that matches the running server, or stop that server, then retry. The database was not changed.`;
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

const isDamagedDatabase = (error: SqlError.SqlError): boolean =>
  NodeHpqlClient.isHpqlCorruptError(error);

// Native HPQL uses immutable checksummed segments rather than SQLite B-tree indexes.
export const isMissingIndexEntry = (_error: unknown): boolean => false;

// Keeps the SqlError type so callers' error channels do not change; the original stays as the cause.
const damagedDatabaseError = (dbPath: string, cause: SqlError.SqlError) =>
  new SqlError.SqlError({
    reason: new SqlError.UnknownError({
      cause,
      operation: "open",
      message: `The T3 Code HPQL database at ${dbPath} is damaged or unreadable, so T3 Code cannot start. To recover, quit T3 Code, then move that file out of the folder or replace it with a backup. T3 Code creates a new database on the next start.`,
    }),
  });

const runMigrationsAsOwner = Effect.fn("HpqlPersistence.runMigrationsAsOwner")(function* () {
  const { serverRuntimeStatePath } = yield* ServerConfig.ServerConfig;
  yield* ServerOwnership.holdServerOwnershipLock(serverRuntimeStatePath).pipe(
    Effect.catchTags({
      ServerAlreadyRunningError: ({ stateDir }) =>
        Effect.fail(new ServerOwnsDatabaseError({ stateDir })),
    }),
  );
  yield* runMigrations();
}, Effect.scoped);

export const lastSetup: { durationMs?: number; migrated?: boolean } = {};
let openStartedAtMs: number | undefined;

const makeLayerSetup = <E, R>(migrate: Effect.Effect<unknown, E, R>) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const hpqlDb = NodeHpqlClient.getHpqlDatabase(sql);
      const startedAtMs = openStartedAtMs ?? (yield* Clock.currentTimeMillis);
      openStartedAtMs = undefined;
      if (hpqlDb !== undefined && !hpqlDb.isReadOnly) {
        hpqlDb.setDurability("normal");
      }
      const { latest } = yield* checkMigrations();
      if (latest < BUILD_MIGRATION_HEAD) {
        yield* migrate;
      }
      lastSetup.durationMs = Math.max(0, (yield* Clock.currentTimeMillis) - startedAtMs);
      lastSetup.migrated = latest < BUILD_MIGRATION_HEAD;
    }).pipe(Effect.withSpan("Hpql.setup")),
  );

const layerSetup = makeLayerSetup(runMigrations());

const makeLayerFromPath = <E, R>(makeSetup: (dbPath: string) => Layer.Layer<never, E, R>) =>
  Effect.fn("makeHpqlPersistenceLive")(function* (dbPath: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const clientLayer = yield* SqliteClientLayer;
    openStartedAtMs = yield* Clock.currentTimeMillis;
    yield* fs.makeDirectory(path.dirname(dbPath), { recursive: true });

    const openError = <A>(error: A) =>
      SqlError.isSqlError(error) && isDamagedDatabase(error)
        ? damagedDatabaseError(dbPath, error)
        : error;
    const resolved = yield* fs.realPath(dbPath).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.undefined,
      ),
    );
    if (resolved === undefined) {
      const error = missingDatabaseError(dbPath);
      if (error) return yield* error;
    }
    return Layer.provideMerge(
      makeSetup(dbPath),
      clientLayer({
        filename: resolved ?? dbPath,
        dialect: "native",
        strictIndexes: true,
        readerWorker: true,
        writerWorker: true,
        spanAttributes: {
          "db.name": path.basename(dbPath),
          "service.name": "t3code-server",
        },
      }),
    ).pipe(
      Layer.catchTag("SqlError", (error) =>
        Layer.effect(SqlClient.SqlClient, Effect.fail(openError(error))),
      ),
    );
  }, Layer.unwrap);

export const layerFromPath = makeLayerFromPath(() => layerSetup);

export const layerHpqlFromPath = layerFromPath;

export const layerHpqlMemory = Layer.provideMerge(
  layerSetup,
  NodeHpqlClient.layer({ filename: ":memory:", dialect: "native", strictIndexes: true }),
);

export const layerMemory = layerHpqlMemory;

const makeLayerConfig = <E, R>(
  fromPath: (dbPath: string) => Layer.Layer<SqlClient.SqlClient, E, R>,
  options?: { readonly requireOwnershipForUpgrade?: boolean },
) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const { dbPath, serverRuntimeStatePath } = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      if (!(yield* fs.exists(dbPath))) {
        const dir = path.dirname(dbPath);
        const v2Sqlite = path.join(dir, "statev2.sqlite");
        const v1Sqlite = path.join(dir, "state.sqlite");
        const sourceSqlite = (yield* fs.exists(v2Sqlite))
          ? v2Sqlite
          : (yield* fs.exists(v1Sqlite))
            ? v1Sqlite
            : undefined;
        if (sourceSqlite !== undefined) {
          const migrated = yield* migrateSqliteToHpql(sourceSqlite, dbPath);
          if (migrated.migrated) {
            yield* Effect.logInfo("Migrated legacy SQLite database to pure HPQL.", {
              sourcePath: sourceSqlite,
              destinationPath: dbPath,
              tableCount: migrated.tableCount,
              indexCount: migrated.indexCount,
              triggerCount: migrated.triggerCount,
              totalRows: migrated.totalRows,
              sqliteBytes: migrated.sqliteBytes,
              hpqlBytes: migrated.hpqlBytes,
              durationMs: migrated.durationMs,
            });
          }
        }
      } else if (yield* isLegacyHpqlDatabase(dbPath).pipe(Effect.orElseSucceed(() => false))) {
        const upgrade = Effect.gen(function* () {
          if (options?.requireOwnershipForUpgrade === true) {
            yield* ServerOwnership.holdServerOwnershipLock(serverRuntimeStatePath).pipe(
              Effect.catchTags({
                ServerAlreadyRunningError: ({ stateDir }) =>
                  Effect.fail(new ServerOwnsDatabaseError({ stateDir })),
              }),
            );
          }
          const upgraded = yield* upgradeLegacyHpqlToPureHpql(dbPath);
          if (upgraded.migrated) {
            yield* Effect.logInfo("Upgraded legacy SQLite-compat HPQL database to pure HPQL.", {
              databasePath: dbPath,
              tableCount: upgraded.tableCount,
              indexCount: upgraded.indexCount,
              triggerCount: upgraded.triggerCount,
              totalRows: upgraded.totalRows,
              legacyBytes: upgraded.sqliteBytes,
              hpqlBytes: upgraded.hpqlBytes,
              durationMs: upgraded.durationMs,
            });
          }
        }).pipe(Effect.scoped);
        yield* upgrade;
      }
      return fromPath(dbPath);
    }),
  );

export const layerConfig = makeLayerConfig(layerFromPath);

/** For CLI commands: pending migrations run only while no server owns the T3 home. */
export const layerCliConfig = makeLayerConfig(
  makeLayerFromPath(() => makeLayerSetup(runMigrationsAsOwner())),
  { requireOwnershipForUpgrade: true },
);
