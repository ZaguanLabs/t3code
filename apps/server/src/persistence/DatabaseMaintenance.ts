import * as NodeHpqlClient from "@t3tools/shared/nodeHpqlClient";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as CliError from "effect/cli/CliError";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect has no free-space query.
import * as NodeFSP from "node:fs/promises";
import type * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

import { checkMigrations } from "./Migrations.ts";
import * as ProjectionMaintenance from "../orchestration-v2/ProjectionMaintenance.ts";
import * as ServerOwnership from "../serverOwnership.ts";

export class DatabaseMissingError extends Schema.TaggedError<DatabaseMissingError>()(
  "DatabaseMissingError",
  { path: Schema.String },
) {
  override get message() {
    return "No existing T3 Code database was found in this data directory.";
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

export class DatabaseInUseError extends Schema.TaggedError<DatabaseInUseError>()(
  "DatabaseInUseError",
  {
    path: Schema.String,
    cause: Schema.Defect(),
    pid: Schema.optional(Schema.Int),
    serviceManaged: Schema.optional(Schema.Boolean),
  },
) {
  override get message() {
    if (this.pid !== undefined) {
      return `Stop T3 Code server process ${this.pid}${this.serviceManaged ? "" : ", which the background service did not start,"} before repairing the database.`;
    }
    return "Stop the T3 Code server and desktop app, including any version before 0.1.0, before repairing the database.";
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

export class DatabaseInspectError extends Schema.TaggedError<DatabaseInspectError>()(
  "DatabaseInspectError",
  { path: Schema.String, cause: Schema.Defect() },
) {
  override get message() {
    return "Could not read the database. Check that this user can open it.";
  }
}

export class DatabaseCompactError extends Schema.TaggedError<DatabaseCompactError>()(
  "DatabaseCompactError",
  { path: Schema.String, cause: Schema.Defect() },
) {
  override get message() {
    return "Database compaction failed. Check that no other process has the database open and enough disk space is available.";
  }
}

class DatabaseRepairChangedError extends Schema.TaggedError<DatabaseRepairChangedError>()(
  "DatabaseRepairChangedError",
  { path: Schema.String },
) {
  override get message() {
    return "The database changed. Check storage and try again.";
  }
}

class DatabaseRepairExpiredError extends Schema.TaggedError<DatabaseRepairExpiredError>()(
  "DatabaseRepairExpiredError",
  { path: Schema.String },
) {
  override get message() {
    return "The repair request expired. Request a new repair in Settings.";
  }
}

export class LegacyDatabaseRemoveError extends Schema.TaggedError<LegacyDatabaseRemoveError>()(
  "LegacyDatabaseRemoveError",
  { path: Schema.String, cause: Schema.Defect() },
) {
  override get message() {
    return "Could not delete the legacy database. Check that the data directory is writable.";
  }
}

export class LegacyDatabaseHasUnmigratedRecordsError extends Schema.TaggedError<LegacyDatabaseHasUnmigratedRecordsError>()(
  "LegacyDatabaseHasUnmigratedRecordsError",
  { projects: Schema.Int, threads: Schema.Int },
) {
  override get message() {
    return `The current database is missing legacy records. Projects missing: ${this.projects}. Threads missing: ${this.threads}. Keep the old database for recovery.`;
  }
}

export const formatDatabaseBytes = (bytes: number) => {
  const mebibytes = (bytes / 1024 ** 2).toFixed(1);
  const kibibytes = Math.ceil(bytes / 1024);
  return Number(mebibytes) >= 1024
    ? `${(bytes / 1024 ** 3).toFixed(2)} GiB`
    : kibibytes >= 1024
      ? `${mebibytes} MiB`
      : `${kibibytes} KiB`;
};

export class DiskSpaceCheckError extends Schema.TaggedError<DiskSpaceCheckError>()(
  "DiskSpaceCheckError",
  { path: Schema.String, cause: Schema.Defect() },
) {
  override get message() {
    return `Could not check free disk space at ${this.path}. Check access and try again.`;
  }
}

export class DatabaseInsufficientSpaceError extends Schema.TaggedError<DatabaseInsufficientSpaceError>()(
  "DatabaseInsufficientSpaceError",
  {
    path: Schema.String,
    directory: Schema.String,
    neededBytes: Schema.Number,
    freeBytes: Schema.Number,
  },
) {
  override get message() {
    return `Reclaiming needs ${formatDatabaseBytes(this.neededBytes)} of free disk space in ${this.directory}. ${formatDatabaseBytes(this.freeBytes)} is free.`;
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

type LegacyOnlyRecords = { readonly projects: number; readonly threads: number };

type RepairTarget = {
  readonly file: FileSystem.File.Info;
  readonly autoVacuum: number;
};

type ReclaimRequest = RepairTarget & {
  readonly requestedAt: number;
  readonly restart: Effect.Effect<void>;
};

export const ReclaimOnExit = Context.Reference<Deferred.Deferred<ReclaimRequest> | null>(
  "t3/persistence/DatabaseMaintenance/ReclaimOnExit",
  { defaultValue: () => null },
);

export type DatabaseCompactStep = "prune-events" | "vacuum" | "rebuild-search" | "checkpoint";

export class DatabaseMaintenance extends Context.Service<
  DatabaseMaintenance,
  {
    readonly inspect: (databasePath: string) => Effect.Effect<
      RepairTarget & {
        readonly databaseBytes: number;
        readonly reclaimableBytes: number;
        readonly legacyDatabaseBytes: number | null;
        readonly legacyOnlyRecords: LegacyOnlyRecords | null;
      },
      DatabaseMissingError | DatabaseInspectError
    >;
    readonly compact: (
      databasePath: string,
      target: RepairTarget | ReclaimRequest,
      onStep?: (step: DatabaseCompactStep) => Effect.Effect<void>,
    ) => Effect.Effect<
      {
        readonly beforeBytes: number;
        readonly afterBytes: number;
        readonly deletedEventCount: number;
        readonly deletedReceiptCount: number;
      },
      | DatabaseMissingError
      | DatabaseInUseError
      | DatabaseRepairChangedError
      | DatabaseRepairExpiredError
      | DiskSpaceCheckError
      | DatabaseInsufficientSpaceError
      | DatabaseCompactError
      | Migrator.MigrationError
    >;
    readonly removeLegacyDatabase: (
      databasePath: string,
    ) => Effect.Effect<
      void,
      | Migrator.MigrationError
      | DatabaseInUseError
      | LegacyDatabaseRemoveError
      | LegacyDatabaseHasUnmigratedRecordsError
    >;
  }
>()("t3/persistence/DatabaseMaintenance") {}

const isDomainError = Schema.is(
  Schema.Union([
    DatabaseMissingError,
    DatabaseInUseError,
    DatabaseRepairChangedError,
    DatabaseRepairExpiredError,
    DiskSpaceCheckError,
    DatabaseInsufficientSpaceError,
  ]),
);

export const readStorage = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const hpqlDb = NodeHpqlClient.getHpqlDatabase(sql);
  if (hpqlDb === undefined) {
    return yield* Effect.die(new Error("Missing HPQL database handle"));
  }
  return {
    databaseBytes: 0,
    reclaimableBytes: 0,
    autoVacuum: 2,
  };
});

export const sameDatabase = (a: FileSystem.File.Info, b: FileSystem.File.Info) =>
  a.type === "File" &&
  b.type === "File" &&
  a.dev === b.dev &&
  Option.isSome(a.ino) &&
  Equal.equals(a.ino, b.ino) &&
  Equal.equals(a.uid, b.uid);

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const legacyPath = (databasePath: string) =>
    path.join(path.dirname(databasePath), "state.sqlite");

  const locate = Effect.fn("DatabaseMaintenance.locate")(function* (databasePath: string) {
    if (!(yield* fs.exists(databasePath))) {
      return yield* new DatabaseMissingError({ path: databasePath });
    }
    const resolved = yield* fs.realPath(databasePath);
    return { resolved, file: yield* fs.stat(resolved) };
  });

  const inspect = Effect.fn("DatabaseMaintenance.inspect")(
    function* (databasePath: string) {
      const { resolved, file } = yield* locate(databasePath);
      const legacy = legacyPath(databasePath);
      const legacyDatabaseBytes = (yield* fs.exists(legacy))
        ? Number((yield* fs.stat(legacy)).size)
        : null;
      const segments = yield* Effect.tryPromise({
        try: async () => {
          const hpql = await NodeHpqlClient.loadHpqlEmbeddedModule();
          const ro = hpql.Database.open(resolved, {
            encryption: { mode: "none" },
            readOnly: true,
          });
          try {
            return ro.segmentCount();
          } finally {
            ro.close();
          }
        },
        catch: (cause) => new DatabaseInspectError({ path: databasePath, cause }),
      });
      const databaseBytes = Number(file.size);
      const reclaimableBytes =
        segments > 1 ? Math.floor((databaseBytes * (segments - 1)) / segments) : 0;
      return {
        databaseBytes,
        reclaimableBytes,
        autoVacuum: segments > 1 ? 0 : 2,
        file,
        legacyDatabaseBytes,
        legacyOnlyRecords: null,
      };
    },
    (effect, databasePath) =>
      effect.pipe(
        Effect.mapError((cause) =>
          isDomainError(cause) ? cause : new DatabaseInspectError({ path: databasePath, cause }),
        ),
      ),
  );

  const compact = Effect.fn("DatabaseMaintenance.compact")(
    function* (
      databasePath: string,
      target: RepairTarget | ReclaimRequest,
      onStep: (step: DatabaseCompactStep) => Effect.Effect<void> = () => Effect.void,
    ) {
      const { resolved, file } = yield* locate(databasePath);
      if (!sameDatabase(target.file, file)) {
        return yield* new DatabaseRepairChangedError({ path: databasePath });
      }
      const onExit = "requestedAt" in target;
      if (onExit) {
        const age = (yield* Clock.currentTimeMillis) - target.requestedAt;
        if (age < 0 || age > Duration.toMillis(Duration.minutes(5))) {
          return yield* new DatabaseRepairExpiredError({ path: databasePath });
        }
      }
      const hpqlResult = yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const hpqlDb = NodeHpqlClient.getHpqlDatabase(sql);
        const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
        yield* checkMigrations();
        yield* onStep("prune-events");
        const summary = yield* maintenance.pruneEventStore(Effect.void, { offline: true });
        yield* onStep("vacuum");
        if (hpqlDb !== undefined) {
          yield* Effect.tryPromise({
            try: () => hpqlDb.compactAsync(),
            catch: (cause) => new DatabaseCompactError({ path: databasePath, cause }),
          });
          yield* onStep("checkpoint");
          yield* Effect.tryPromise({
            try: () => hpqlDb.checkpointAsync(),
            catch: (cause) => new DatabaseCompactError({ path: databasePath, cause }),
          });
        }
        return summary;
      }).pipe(
        Effect.provide(
          ProjectionMaintenance.layer.pipe(
            Layer.provideMerge(
              NodeHpqlClient.layer({ filename: resolved, dialect: "native", strictIndexes: true }),
            ),
          ),
        ),
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      );
      const afterBytes = Number((yield* fs.stat(databasePath)).size);
      return {
        beforeBytes: Number(file.size),
        afterBytes,
        deletedEventCount: hpqlResult.deletedEventCount,
        deletedReceiptCount: hpqlResult.deletedReceiptCount,
      };
    },
    (effect, databasePath) =>
      effect.pipe(
        Effect.mapError((cause) =>
          isDomainError(cause) || cause._tag === "MigrationError"
            ? cause
            : new DatabaseCompactError({ path: databasePath, cause }),
        ),
      ),
  );

  const removeLegacyDatabase = Effect.fn("DatabaseMaintenance.removeLegacyDatabase")(
    function* (databasePath: string) {
      const legacy = legacyPath(databasePath);
      if (!(yield* fs.exists(legacy))) return;
      yield* Effect.forEach(
        ["", "-wal", "-shm"],
        (suffix) => fs.remove(legacy + suffix, { force: true }),
        { discard: true },
      );
    },
    (effect, databasePath) =>
      effect.pipe(
        Effect.mapError(
          (cause) => new LegacyDatabaseRemoveError({ path: legacyPath(databasePath), cause }),
        ),
      ),
  );

  return DatabaseMaintenance.of({ inspect, compact, removeLegacyDatabase });
});

export const layer = Layer.effect(DatabaseMaintenance, make);

export const reclaimFailurePath = (path: Path.Path, databasePath: string) =>
  path.join(path.dirname(databasePath), "reclaim-failed");

type RepairPaths = { readonly dbPath: string; readonly serverRuntimeStatePath: string };

const runRequestedReclaim = Effect.fn("DatabaseMaintenance.runRequestedReclaim")(
  function* (paths: RepairPaths, request: ReclaimRequest) {
    const fs = yield* FileSystem.FileSystem;
    const failure = reclaimFailurePath(yield* Path.Path, paths.dbPath);
    yield* Effect.logInfo("Reclaiming database space before the restart. This can take minutes.");
    const maintenance = yield* DatabaseMaintenance;
    yield* ServerOwnership.holdServerOwnershipLock(paths.serverRuntimeStatePath).pipe(
      Effect.catchTags({
        ServerAlreadyRunningError: (cause) =>
          Effect.fail(new DatabaseInUseError({ path: paths.dbPath, cause })),
      }),
      Effect.andThen(maintenance.compact(paths.dbPath, request)),
      Effect.scoped,
      Effect.retry({
        times: 10,
        while: (error) => error._tag === "DatabaseInUseError",
        schedule: Schedule.spaced("1 second"),
      }),
      Effect.matchEffect({
        onSuccess: (result) =>
          fs
            .remove(failure, { force: true })
            .pipe(Effect.andThen(Effect.logInfo("Reclaimed database space", result))),
        onFailure: (error) =>
          fs
            .writeFileString(
              failure,
              error._tag === "DatabaseInUseError"
                ? "Another program kept the database open. Close other T3 Code apps and t3 commands on this machine, then try again."
                : error.message,
            )
            .pipe(
              Effect.andThen(Effect.logWarning("Database space reclamation failed", { error })),
            ),
      }),
    );
  },
  Effect.catchCause((cause) => Effect.logWarning("Database space reclamation failed", { cause })),
);

export const withReclaimOnExit = Effect.fnUntraced(function* <E, R>(
  paths: RepairPaths,
  server: Effect.Effect<never, E, R>,
) {
  const pending = yield* Deferred.make<ReclaimRequest>();
  const request = yield* Effect.raceFirst(
    server.pipe(Effect.provideService(ReclaimOnExit, pending)),
    Deferred.await(pending).pipe(Effect.tap(() => Effect.sleep("500 millis"))),
  );
  yield* runRequestedReclaim(paths, request).pipe(Effect.provide(layer));
  yield* request.restart;
});

export const checkReclaimSpace = Effect.fn("DatabaseMaintenance.checkReclaimSpace")(function* (
  databasePath: string,
  liveBytes: number,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const resolvedPath = yield* fs
    .realPath(databasePath)
    .pipe(Effect.mapError((cause) => new DiskSpaceCheckError({ path: databasePath, cause })));
  const databaseDirectory = path.dirname(resolvedPath);
  const stats = yield* Effect.tryPromise({
    try: () => NodeFSP.statfs(databaseDirectory),
    catch: (cause) => new DiskSpaceCheckError({ path: databaseDirectory, cause }),
  });
  const freeBytes = stats.bavail * stats.bsize;
  const neededBytes = Math.ceil(liveBytes * 1.1);
  if (freeBytes < neededBytes) {
    return yield* new DatabaseInsufficientSpaceError({
      path: databasePath,
      directory: databaseDirectory,
      neededBytes,
      freeBytes,
    });
  }
});
