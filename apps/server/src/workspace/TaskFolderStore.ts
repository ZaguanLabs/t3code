import { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  TaskFolder,
  TaskFolderError,
  TaskFolderRepository,
} from "@t3tools/contracts/workspaceFolders";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";
import * as NodeHpqlClient from "@t3tools/shared/nodeHpqlClient";

/**
 * The record of each task folder. Reads live here so the services that only need to know where a
 * thread works do not depend on Git; `TaskFolders` owns every change.
 */
export class TaskFolderStore extends Context.Service<
  TaskFolderStore,
  {
    /** The task folder that is, or contains, `target`. */
    readonly findContaining: (target: string) => Effect.Effect<TaskFolder | null, TaskFolderError>;
    readonly list: Effect.Effect<ReadonlyArray<TaskFolder>, TaskFolderError>;
    readonly put: (taskFolder: TaskFolder) => Effect.Effect<void, TaskFolderError>;
    readonly remove: (root: string) => Effect.Effect<void, TaskFolderError>;
  }
>()("t3/workspace/TaskFolderStore") {}

const TaskFolderRow = Schema.Struct({
  root: Schema.String,
  projectId: ProjectId,
  projectRoot: Schema.String,
  anchor: Schema.String,
  projectPath: Schema.String,
  projectIsWorktree: Schema.BooleanFromBit,
  repositories: Schema.fromJsonString(Schema.Array(TaskFolderRepository)),
  baseBranch: Schema.NullOr(Schema.String),
});

const toTaskFolder = (row: typeof TaskFolderRow.Type): TaskFolder => ({
  root: row.root,
  projectId: row.projectId,
  projectRoot: row.projectRoot,
  anchor: row.anchor,
  projectPath: row.projectPath,
  projectIsWorktree: row.projectIsWorktree,
  repositories: row.repositories,
  ...(row.baseBranch ? { baseBranch: row.baseBranch } : {}),
});

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const failed = (cause: unknown) =>
    new TaskFolderError({ operation: "read", detail: "Could not read task folders.", cause });

  // What Git and sandboxes resolve a path to: the nearest real ancestor plus what is missing.
  const realLocation = (target: string): Effect.Effect<string> =>
    fileSystem.realPath(target).pipe(
      Effect.catch(() => {
        const parent = path.dirname(target);
        return parent === target
          ? Effect.succeed(target)
          : Effect.map(realLocation(parent), (real) => path.join(real, path.basename(target)));
      }),
    );

  const ancestors = (target: string) => {
    const result = [target];
    for (let parent = path.dirname(target); parent !== result.at(-1); parent = path.dirname(parent))
      result.push(parent);
    return result;
  };

  const selectColumns = sql`
    root,
    project_id AS projectId,
    project_root AS projectRoot,
    anchor,
    project_path AS projectPath,
    project_is_worktree AS projectIsWorktree,
    repositories_json AS repositories,
    base_branch AS baseBranch
  `;

  // Both spellings on both sides: a worktrees directory reached through a symlink is stored as
  // named and as resolved, and a caller may hold either.
  const findRows = SqlSchema.findAll({
    Request: Schema.Array(Schema.String),
    Result: TaskFolderRow,
    execute: (candidates) => sql`
      GET task_folders
      WHERE ${sql.in("root", candidates)} OR ${sql.in("real_root", candidates)}
      ORDER BY length(root) DESC
      LIMIT 1
      SELECT ${selectColumns}
    `,
  });

  const listRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: TaskFolderRow,
    execute: () => sql`GET task_folders SCAN ORDER BY root SELECT ${selectColumns}`,
  });

  // Every send looks a folder up, so lookups use a reader (or, usually, a cached empty table) instead
  // of queuing behind event commits. A lookup that finds one of our writes queued keeps the writer,
  // and a probe overlapping a write never caches. Relies on this store being the only writer of
  // task_folders, outside transactions.
  const hasAny = sql`GET task_folders SCAN LIMIT 1 SELECT 1`;
  let pendingWrites = 0;
  let epoch = 0;
  let empty: boolean | undefined;
  const writing = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        empty = undefined;
        epoch++;
        pendingWrites++;
      }),
      () => effect,
      () => Effect.sync(() => pendingWrites--),
    );

  const encodeRepositories = Schema.encodeEffect(
    Schema.fromJsonString(Schema.Array(TaskFolderRepository)),
  );

  const findContaining: TaskFolderStore["Service"]["findContaining"] = Effect.fn(
    "TaskFolderStore.findContaining",
  )(function* (target) {
    if (!path.isAbsolute(target)) return null;
    if (pendingWrites === 0) {
      if (empty === undefined) {
        const at = epoch;
        const rows = yield* NodeHpqlClient.readOnly(hasAny).pipe(Effect.mapError(failed));
        if (at === epoch && pendingWrites === 0) empty = rows.length === 0;
      }
      if (empty) return null;
    }
    const named = path.resolve(target);
    const candidates = [
      ...new Set([...ancestors(named), ...ancestors(yield* realLocation(named))]),
    ];
    const query = findRows(candidates);
    const rows = yield* (pendingWrites === 0 ? NodeHpqlClient.readOnly(query) : query).pipe(
      Effect.mapError(failed),
    );
    const row = rows[0];
    return row === undefined ? null : toTaskFolder(row);
  });

  const put: TaskFolderStore["Service"]["put"] = Effect.fn("TaskFolderStore.put")(
    function* (taskFolder) {
      const repositories = yield* encodeRepositories(taskFolder.repositories);
      const realRoot = yield* realLocation(taskFolder.root);
      const baseBranch = taskFolder.baseBranch || null;
      const createdAt = DateTime.formatIso(yield* DateTime.now);
      yield* sql`
        PUT task_folders {
          root: ${taskFolder.root},
          real_root: ${realRoot},
          project_id: ${taskFolder.projectId},
          project_root: ${taskFolder.projectRoot},
          anchor: ${taskFolder.anchor},
          project_path: ${taskFolder.projectPath},
          project_is_worktree: ${taskFolder.projectIsWorktree ? 1 : 0},
          repositories_json: ${repositories},
          base_branch: ${baseBranch},
          created_at: ${createdAt}
        }
        ON CONFLICT (root) UPDATE {
          real_root: VALUES(real_root),
          project_path: VALUES(project_path),
          project_is_worktree: VALUES(project_is_worktree),
          repositories_json: VALUES(repositories_json),
          base_branch: VALUES(base_branch)
        }
      `;
    },
    Effect.mapError(failed),
    writing,
  );

  return TaskFolderStore.of({
    findContaining,
    list: listRows(undefined).pipe(
      Effect.map((rows) => rows.map(toTaskFolder)),
      Effect.mapError(failed),
    ),
    put,
    remove: Effect.fn("TaskFolderStore.remove")(function* (root) {
      yield* sql`DELETE task_folders WHERE root = ${root}`.pipe(Effect.mapError(failed));
    }, writing),
  });
});

export const layer = Layer.effect(TaskFolderStore, make);
