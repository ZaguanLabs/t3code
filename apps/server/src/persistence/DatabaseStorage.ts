import { DatabaseReclaimError, type DatabaseStorageStatus } from "@t3tools/contracts/settings";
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
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeHpqlClient from "@t3tools/shared/nodeHpqlClient";

import { resolveHostCliCommand } from "../cli/invocation.ts";
import * as ServerConfig from "../config.ts";
import * as ProjectionMaintenance from "../orchestration-v2/ProjectionMaintenance.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as DatabaseMaintenance from "./DatabaseMaintenance.ts";
import { forkParked } from "../serverActivation.ts";

const COMPACTION_INTERVAL = Duration.hours(6);
const MIN_BYTES_TO_PRUNE_STEPS = 1024 ** 3;
const NO_STEPS_PRUNED = { deletedStepCount: 0, expiredOutputCount: 0, deletedNodeCount: 0 };

export class DatabaseStorage extends Context.Service<
  DatabaseStorage,
  {
    /** Compact HPQL storage segments online. */
    readonly reclaim: Effect.Effect<void>;
    /** Current file accounting, re-published after each maintenance pass. Null until first read. */
    readonly status: Stream.Stream<DatabaseStorageStatus | null>;
    /** Checks free space, then stops the server; its shutdown runs offline compaction. */
    readonly requestReclaim: Effect.Effect<void, DatabaseReclaimError>;
  }
>()("t3/persistence/DatabaseStorage") {}

export const ServerRestart = Context.Reference<Effect.Effect<void> | null>(
  "t3/persistence/DatabaseStorage/ServerRestart",
  { defaultValue: () => null },
);

const formatGiB = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GiB`;

class HpqlCompactError extends Schema.TaggedError<HpqlCompactError>()("HpqlCompactError", {
  cause: Schema.Defect(),
}) {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const hpqlDb = NodeHpqlClient.getHpqlDatabase(sql);
  const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const statusRef = yield* SubscriptionRef.make<DatabaseStorageStatus | null>(null);
  const restart = yield* ServerRestart;
  const pending = yield* DatabaseMaintenance.ReclaimOnExit;
  const failure = DatabaseMaintenance.reclaimFailurePath(path, config.dbPath);
  let reclaimFailure = Option.getOrUndefined(yield* fs.readFileString(failure).pipe(Effect.option));

  const { command: compactCommand } = yield* resolveHostCliCommand("doctor", [
    "--base-dir",
    config.baseDir,
  ]);
  const doctorTargetsThisDatabase =
    path.resolve(config.dbPath) ===
    path.resolve(config.baseDir, "userdata", path.basename(config.dbPath));
  const openedFile =
    restart && pending && doctorTargetsThisDatabase
      ? yield* fs.stat(config.dbPath).pipe(Effect.orElseSucceed(() => null))
      : null;

  const readPages = Effect.gen(function* () {
    const stat = yield* fs.stat(config.dbPath).pipe(Effect.orElseSucceed(() => undefined));
    return {
      databaseBytes: stat === undefined ? 0 : Number(stat.size),
      reclaimableBytes: 0,
      incrementalVacuum: true,
    };
  });

  const publishStatus = Effect.gen(function* () {
    if (!doctorTargetsThisDatabase) return;
    const { databaseBytes, reclaimableBytes, incrementalVacuum } = yield* readPages;
    const next: DatabaseStorageStatus = {
      databaseBytes,
      reclaimableBytes,
      incrementalVacuumEnabled: incrementalVacuum,
      compactCommand,
      canReclaim: openedFile !== null,
      canReclaimIncremental: openedFile !== null,
      ...(reclaimFailure === undefined ? {} : { reclaimFailure }),
    };
    if (!Equal.equals(yield* SubscriptionRef.get(statusRef), next)) {
      yield* SubscriptionRef.set(statusRef, next);
    }
  });

  const reclaimPass = Effect.suspend(() => {
    if (hpqlDb === undefined) return Effect.succeed(false);
    return Effect.tryPromise({
      try: () => hpqlDb.compactMinorAsync(),
      catch: (cause) => new HpqlCompactError({ cause }),
    }).pipe(
      Effect.as(false),
      Effect.catch((cause) =>
        Effect.logWarning("HPQL space compaction failed", { cause }).pipe(Effect.as(false)),
      ),
      Effect.withTracerEnabled(false),
      Effect.withSpan("DatabaseStorage.reclaim"),
    );
  });

  const compactedAtPath = path.join(path.dirname(config.dbPath), "compacted-at-v2");
  const compact = Effect.gen(function* () {
    let sliceStarted = yield* Clock.monotonicTimeNanos;
    const betweenPages = Effect.gen(function* () {
      const elapsed = (yield* Clock.monotonicTimeNanos) - sliceStarted;
      if (elapsed < 25_000_000n) return;
      yield* Effect.sleep((Number(elapsed) / 1_000_000) * 9);
      sliceStarted = yield* Clock.monotonicTimeNanos;
    });
    const events = yield* maintenance.pruneEventStore(betweenPages);
    const { databaseBytes, reclaimableBytes } = yield* readPages;
    const steps = yield* Effect.scoped(
      Effect.gen(function* () {
        const changes = yield* settings.subscribeChanges;
        const { deleteOldToolCalls } = yield* settings.getSettings;
        if (!deleteOldToolCalls || databaseBytes - reclaimableBytes < MIN_BYTES_TO_PRUNE_STEPS)
          return NO_STEPS_PRUNED;
        return yield* maintenance.pruneSteps({ betweenPages }).pipe(
          Effect.raceFirst(
            changes.pipe(
              Stream.filter((next) => !next.deleteOldToolCalls),
              Stream.concat(Stream.never),
              Stream.runHead,
              Effect.as(NO_STEPS_PRUNED),
            ),
          ),
        );
      }),
    );
    const result = { ...events, ...steps };
    const completedAt = yield* Clock.currentTimeMillis;
    yield* fs.writeFileString(compactedAtPath, String(completedAt)).pipe(Effect.ignore);
    if (
      result.deletedEventCount > 0 ||
      result.deletedReceiptCount > 0 ||
      result.purgedRowCount > 0 ||
      result.deletedStepCount > 0 ||
      result.expiredOutputCount > 0 ||
      result.deletedNodeCount > 0
    ) {
      yield* Effect.logInfo("Compacted orchestration history", result);
    }
  }).pipe(
    Effect.catch((cause) =>
      Effect.logWarning("Orchestration history compaction failed", { cause }),
    ),
  );

  const lastCompactedAt = yield* fs.readFileString(compactedAtPath).pipe(
    Effect.map(Number),
    Effect.orElseSucceed(() => Number.NaN),
  );
  const intervalMs = Duration.toMillis(COMPACTION_INTERVAL);
  const untilDueMs = Number.isFinite(lastCompactedAt)
    ? lastCompactedAt + intervalMs - (yield* Clock.currentTimeMillis)
    : 0;
  const firstCompactionDelay = Duration.millis(
    Math.min(intervalMs, Math.max(Duration.toMillis(Duration.minutes(1)), untilDueMs)),
  );

  yield* forkParked(
    Effect.sleep(firstCompactionDelay).pipe(
      Effect.andThen(
        compact.pipe(
          Effect.andThen(publishStatus),
          Effect.repeat(Schedule.spaced(COMPACTION_INTERVAL)),
        ),
      ),
    ),
  );
  yield* forkParked(
    publishStatus.pipe(
      Effect.andThen(Effect.sleep("1 minute")),
      Effect.andThen(
        reclaimPass.pipe(Effect.andThen(publishStatus), Effect.repeat(Schedule.spaced("1 minute"))),
      ),
    ),
  );

  const requestReclaim = Effect.gen(function* () {
    if (restart === null || pending === null || openedFile === null) {
      return yield* new DatabaseReclaimError({
        reason: `Stop T3 Code on this machine, then run: ${compactCommand}`,
      });
    }
    const { databaseBytes } = yield* readPages;
    yield* DatabaseMaintenance.checkReclaimSpace(config.dbPath, databaseBytes).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );
    if (!DatabaseMaintenance.sameDatabase(openedFile, yield* fs.stat(config.dbPath))) {
      return yield* new DatabaseReclaimError({
        reason: "The database changed. Restart T3 Code and try again.",
      });
    }
    yield* fs.remove(failure, { force: true });
    reclaimFailure = undefined;
    yield* publishStatus;
    const requestedAt = yield* Clock.currentTimeMillis;
    yield* Deferred.succeed(pending, { file: openedFile, autoVacuum: 2, requestedAt, restart });
    yield* Effect.logInfo("Restarting to compact HPQL database");
  }).pipe(
    Effect.mapError((cause) => {
      if (cause._tag === "DatabaseReclaimError") return cause;
      if (cause._tag === "DiskSpaceCheckError") {
        return new DatabaseReclaimError({ reason: cause.message });
      }
      if (cause._tag === "DatabaseInsufficientSpaceError") {
        return new DatabaseReclaimError({
          reason: `Reclaiming needs ${formatGiB(cause.neededBytes)} of free disk space on this machine. ${formatGiB(cause.freeBytes)} is free.`,
        });
      }
      return new DatabaseReclaimError({ reason: "Could not prepare the repair. Try again." });
    }),
    Effect.withSpan("DatabaseStorage.requestReclaim"),
  );

  return DatabaseStorage.of({
    reclaim: Effect.asVoid(reclaimPass),
    status: SubscriptionRef.changes(statusRef),
    requestReclaim,
  });
});

export const layer = Layer.effect(DatabaseStorage, make);
