// oxlint-disable effecttsgo/node-builtin-import -- read synchronously by the preflight subprocess and at startup.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import type { HpqlEmbeddedModule } from "@t3tools/shared/nodeHpqlClient";
import * as Migrator from "effect/sql/Migrator";

import { BUILD_MIGRATION_HEAD } from "./Migrations.ts";

const isHpqlDatabasePath = (databasePath: string): boolean => databasePath.endsWith(".hpqldb");

const loadHpqlSync = (): HpqlEmbeddedModule | undefined => {
  try {
    const require = NodeModule.createRequire(import.meta.url);
    const configured = process.env.HPQL_EMBEDDED_MODULE ?? "@hpql/embedded";
    // index.mjs is an ESM wrapper around index.cjs in local checkouts.
    const cjsPath = configured.endsWith(".mjs") ? `${configured.slice(0, -4)}.cjs` : configured;
    return require(cjsPath) as HpqlEmbeddedModule;
  } catch {
    return undefined;
  }
};

// Creating a new database can discard committed pages in a previous database's WAL.
export function missingDatabaseError(databasePath: string) {
  if (isHpqlDatabasePath(databasePath)) {
    try {
      if (NodeFS.lstatSync(databasePath, { throwIfNoEntry: false })?.isSymbolicLink()) {
        return new Migrator.MigrationError({
          kind: "Failed",
          message: `The database link at ${databasePath} points to a missing file. Restore the matching database or repair the link before restarting.`,
        });
      }
    } catch {
      // Ignore lstat failures when probing for a dangling symlink.
    }
    return undefined;
  }
  try {
    // SQLite keeps the WAL beside the link target, which realpath can no longer resolve.
    if (NodeFS.lstatSync(databasePath, { throwIfNoEntry: false })?.isSymbolicLink()) {
      return new Migrator.MigrationError({
        kind: "Failed",
        message: `The database link at ${databasePath} points to a missing file. Quit T3 Code and preserve the -wal and -shm files beside the target. Restore the matching database or repair the link before restarting.`,
      });
    }
    const wal = NodeFS.statSync(`${databasePath}-wal`, { throwIfNoEntry: false });
    if (!wal || wal.size === 0) return;
  } catch {
    // If the WAL cannot be inspected, do not assume it is empty.
  }
  return new Migrator.MigrationError({
    // Desktop treats BadState as a version mismatch. Only restoring the file can help here.
    kind: "Failed",
    message: `The database at ${databasePath} is missing. Its write-ahead log may contain committed changes. Quit T3 Code and preserve the -wal and -shm files. Restore the matching database file or a complete backup before restarting.`,
  });
}

/** Read the history startup will see. An unreadable history is unknown. */
export function recordedMigrations(
  databasePath: string,
): ReadonlyArray<{ readonly id: number; readonly name: string }> | Migrator.MigrationError | null {
  if (isHpqlDatabasePath(databasePath)) {
    if (!NodeFS.existsSync(databasePath)) {
      const error = missingDatabaseError(databasePath);
      if (error) return error;
      const dir = NodePath.dirname(databasePath);
      const v2Sqlite = NodePath.join(dir, "statev2.sqlite");
      if (NodeFS.existsSync(v2Sqlite)) return recordedMigrations(v2Sqlite);
      return recordedMigrations(NodePath.join(dir, "state.sqlite"));
    }
    const hpql = loadHpqlSync();
    if (hpql === undefined) return null;
    let db: ReturnType<HpqlEmbeddedModule["Database"]["open"]> | undefined;
    try {
      db = hpql.Database.open(databasePath, {
        readOnly: true,
        encryption: { mode: "none" },
        strictIndexes: false,
      });
      if (!db.querySql) return null;
      const hasTable = db.querySql<{ readonly name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'",
      );
      if (hasTable.length === 0) return [];
      return db
        .querySql<{ readonly migration_id: number | bigint; readonly name: string }>(
          "SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id",
        )
        .map((row) => ({ id: Number(row.migration_id), name: String(row.name) }));
    } catch {
      return null;
    } finally {
      try {
        db?.close();
      } catch {
        // Read-only handle close is best effort.
      }
    }
  }
  let db: NodeSqlite.DatabaseSync;
  try {
    db = new NodeSqlite.DatabaseSync(databasePath, { readOnly: true });
  } catch {
    if (NodeFS.existsSync(databasePath)) return null;
    const error = missingDatabaseError(databasePath);
    if (error) return error;
    // The first V2 start imports this file before running migrations.
    return NodePath.basename(databasePath) === "statev2.sqlite"
      ? recordedMigrations(NodePath.join(NodePath.dirname(databasePath), "state.sqlite"))
      : [];
  }
  try {
    const hasTable = db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'",
      )
      .get();
    if (hasTable === undefined) return [];
    return db
      .prepare("SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id")
      .all()
      .map((row) => ({ id: Number(row.migration_id), name: String(row.name) }));
  } catch {
    return null;
  } finally {
    try {
      db.close();
    } catch {
      // A read-only handle has nothing to flush; the result above already stands.
    }
  }
}

/** Highest migration the database holds once this build's startup migrations have run. A newer
 * build may have recorded more than this build knows. Undefined when the database is unreadable. */
export function databaseMigrationHead(databasePath: string): number | undefined {
  const recorded = recordedMigrations(databasePath);
  return recorded === null || "message" in recorded
    ? undefined
    : Math.max(BUILD_MIGRATION_HEAD, ...recorded.map(({ id }) => id));
}

/** Bytes in pages SQLite uses, without the freelist. Undefined when the database cannot be read. */
export function databaseLiveBytes(databasePath: string): number | undefined {
  if (isHpqlDatabasePath(databasePath)) {
    try {
      return NodeFS.statSync(databasePath).size;
    } catch {
      return undefined;
    }
  }
  try {
    const db = new NodeSqlite.DatabaseSync(databasePath, { readOnly: true });
    try {
      const row = db
        .prepare(
          "SELECT (page_count - freelist_count) * page_size AS bytes FROM pragma_page_count, pragma_freelist_count, pragma_page_size",
        )
        .get();
      return row === undefined ? undefined : Number(row.bytes);
    } finally {
      db.close();
    }
  } catch {
    return undefined;
  }
}
