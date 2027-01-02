// oxlint-disable effecttsgo/node-builtin-import -- read synchronously by the preflight subprocess and at startup.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";

import type { HpqlEmbeddedModule } from "@t3tools/shared/nodeHpqlClient";
import * as Migrator from "effect/sql/Migrator";

import { BUILD_MIGRATION_HEAD } from "./Migrations.ts";

const loadHpqlSync = (): HpqlEmbeddedModule | undefined => {
  try {
    const require = NodeModule.createRequire(import.meta.url);
    const configured = process.env.HPQL_EMBEDDED_MODULE ?? "@hpql/embedded";
    const cjsPath = configured.endsWith(".mjs") ? `${configured.slice(0, -4)}.cjs` : configured;
    return require(cjsPath) as HpqlEmbeddedModule;
  } catch {
    return undefined;
  }
};

export function missingDatabaseError(databasePath: string) {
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

/** Read the native HPQL migration history startup will see. An unreadable history is unknown. */
export function recordedMigrations(
  databasePath: string,
): ReadonlyArray<{ readonly id: number; readonly name: string }> | Migrator.MigrationError | null {
  if (!NodeFS.existsSync(databasePath)) {
    const error = missingDatabaseError(databasePath);
    if (error) return error;
    return [];
  }
  const hpql = loadHpqlSync();
  if (hpql === undefined) return null;
  let db: ReturnType<HpqlEmbeddedModule["Database"]["open"]> | undefined;
  try {
    const resolvedPath = NodeFS.realpathSync(databasePath);
    db = hpql.Database.open(resolvedPath, {
      readOnly: true,
      encryption: { mode: "none" },
      strictIndexes: true,
    });
    const hasTable = db.query<{ readonly table_name: string }>(
      "GET _hpql_tables SCAN WHERE table_name = 't3_schema_migrations' SELECT table_name;",
    );
    if (hasTable.length === 0) return [];
    return db
      .query<{ readonly migration_id: number | bigint; readonly name: string }>(
        "GET t3_schema_migrations SCAN ORDER BY migration_id SELECT migration_id, name;",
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

export function databaseMigrationHead(databasePath: string): number | undefined {
  const recorded = recordedMigrations(databasePath);
  return recorded === null || "message" in recorded
    ? undefined
    : Math.max(BUILD_MIGRATION_HEAD, ...recorded.map(({ id }) => id));
}

export function databaseLiveBytes(databasePath: string): number | undefined {
  try {
    return NodeFS.statSync(databasePath).size;
  } catch {
    return undefined;
  }
}
