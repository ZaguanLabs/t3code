import type { ApplicationProjectEvent } from "@t3tools/contracts/applicationEvent";
import { IsoDateTime, NonNegativeInt, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ThreadEnvMode } from "@t3tools/contracts/environment";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import {
  StoredProjectIcon,
  ProjectScript,
  ProjectTrackedFolders,
} from "@t3tools/contracts/project";
import * as Context from "effect/Context";
import * as NodeHpqlClient from "@t3tools/shared/nodeHpqlClient";
import { isWindowsAbsolutePath, normalizeProjectPathForComparison } from "@t3tools/shared/path";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";

export class ProjectStoreV2Error extends Schema.TaggedError<ProjectStoreV2Error>()(
  "ProjectStoreV2Error",
  {
    operation: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Project store operation '${this.operation}' failed.`;
  }
}

export const ProjectRow = Schema.Struct({
  projectId: ProjectId,
  title: Schema.String,
  hasCustomTitle: Schema.Boolean,
  workspaceRoot: Schema.String,
  defaultModelSelection: Schema.NullOr(ModelSelection),
  defaultThreadEnvMode: Schema.NullOr(ThreadEnvMode),
  autoPull: Schema.Boolean,
  faviconPath: Schema.NullOr(Schema.String),
  projectIcon: Schema.NullOr(StoredProjectIcon),
  scripts: Schema.Array(ProjectScript),
  trackedFolders: ProjectTrackedFolders,
  pinnedAt: Schema.NullOr(IsoDateTime),
  archivedAt: Schema.NullOr(IsoDateTime),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  deletedAt: Schema.NullOr(IsoDateTime),
});
export type ProjectRow = typeof ProjectRow.Type;

const ProjectPage = Schema.Struct({ cursor: NonNegativeInt, limit: NonNegativeInt });

const ProjectDbRow = Schema.Struct({
  ...ProjectRow.fields,
  defaultModelSelection: Schema.NullOr(Schema.fromJsonString(ModelSelection)),
  hasCustomTitle: Schema.BooleanFromBit,
  autoPull: Schema.BooleanFromBit,
  projectIcon: Schema.NullOr(Schema.fromJsonString(StoredProjectIcon)),
  scripts: Schema.fromJsonString(Schema.Array(ProjectScript)),
  trackedFolders: Schema.fromJsonString(ProjectTrackedFolders),
});

function toShell(row: ProjectRow): OrchestrationProjectShell {
  return {
    id: row.projectId,
    title: row.title,
    hasCustomTitle: row.hasCustomTitle,
    workspaceRoot: row.workspaceRoot,
    repositoryIdentity: null,
    defaultModelSelection: row.defaultModelSelection,
    defaultThreadEnvMode: row.defaultThreadEnvMode,
    autoPull: row.autoPull,
    faviconPath: row.faviconPath,
    projectIcon: row.projectIcon,
    scripts: row.scripts,
    trackedFolders: row.trackedFolders,
    pinnedAt: row.pinnedAt,
    archivedAt: row.archivedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export class ProjectStoreV2 extends Context.Service<
  ProjectStoreV2,
  {
    /** Call inside the commit transaction. */
    readonly apply: (event: ApplicationProjectEvent) => Effect.Effect<void, ProjectStoreV2Error>;
    readonly get: (
      projectId: ProjectId,
      options?: { readonly includeDeleted?: boolean },
    ) => Effect.Effect<Option.Option<ProjectRow>, ProjectStoreV2Error>;
    readonly list: (options?: {
      readonly projectIds?: ReadonlyArray<ProjectId>;
      readonly workspaceRoots?: ReadonlyArray<string>;
      readonly includeDeleted?: boolean;
      readonly page?: typeof ProjectPage.Type;
    }) => Effect.Effect<ReadonlyArray<ProjectRow>, ProjectStoreV2Error>;
    /** Workspace roots match by exact string; callers normalize before asking. */
    readonly findActiveByWorkspaceRoot: (
      workspaceRoot: string,
    ) => Effect.Effect<Option.Option<ProjectRow>, ProjectStoreV2Error>;
    readonly getShell: (
      projectId: ProjectId,
    ) => Effect.Effect<Option.Option<OrchestrationProjectShell>, ProjectStoreV2Error>;
    readonly listShells: (options?: {
      readonly projectIds?: ReadonlyArray<ProjectId>;
      readonly workspaceRoots?: ReadonlyArray<string>;
    }) => Effect.Effect<ReadonlyArray<OrchestrationProjectShell>, ProjectStoreV2Error>;
  }
>()("t3/orchestration-v2/ProjectStore/ProjectStoreV2") {}

/** @public */
export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const encodeRow = Schema.encodeEffect(ProjectDbRow);

  const selectRows = SqlSchema.findAll({
    Request: Schema.Struct({
      projectId: Schema.optional(ProjectId),
      projectIds: Schema.optional(Schema.Array(ProjectId)),
      workspaceRoot: Schema.optional(Schema.String),
      workspaceRoots: Schema.optional(Schema.Array(Schema.String)),
      includeDeleted: Schema.Boolean,
      page: Schema.optional(ProjectPage),
    }),
    Result: ProjectDbRow,
    execute: (request) => {
      const hasLeadingIndex =
        request.projectId !== undefined ||
        (request.projectIds !== undefined && request.projectIds.length > 0) ||
        request.workspaceRoot !== undefined ||
        (request.workspaceRoots !== undefined && request.workspaceRoots.length > 0);
      return sql`
        GET projection_projects ${hasLeadingIndex ? sql`` : sql`SCAN`}
        WHERE ${sql.and([
          ...(request.includeDeleted ? [] : [sql`deleted_at IS NULL`]),
          ...(request.projectId === undefined ? [] : [sql`project_id = ${request.projectId}`]),
          ...(request.projectIds === undefined ? [] : [sql.in("project_id", request.projectIds)]),
          ...(request.workspaceRoot === undefined
            ? []
            : [sql`workspace_root = ${request.workspaceRoot}`]),
          ...(request.workspaceRoots === undefined
            ? []
            : [sql.in("workspace_root", request.workspaceRoots)]),
        ])}
        ORDER BY created_at ASC, project_id ASC
        ${request.page === undefined ? sql`` : sql`LIMIT ${request.page.limit} OFFSET ${request.page.cursor}`}
        SELECT
          project_id AS projectId,
          title,
          has_custom_title AS hasCustomTitle,
          workspace_root AS workspaceRoot,
          default_model_selection_json AS defaultModelSelection,
          default_thread_env_mode AS defaultThreadEnvMode,
          auto_pull AS autoPull,
          favicon_path AS faviconPath,
          project_icon_json AS projectIcon,
          scripts_json AS scripts,
          tracked_folders_json AS trackedFolders,
          pinned_at AS pinnedAt,
          archived_at AS archivedAt,
          created_at AS createdAt,
          updated_at AS updatedAt,
          deleted_at AS deletedAt
      `;
    },
  });

  const upsertRow = (row: ProjectRow) =>
    encodeRow(row).pipe(
      Effect.flatMap(
        (encoded) => sql`
          PUT projection_projects {
            project_id: ${encoded.projectId},
            title: ${encoded.title},
            has_custom_title: ${encoded.hasCustomTitle},
            workspace_root: ${encoded.workspaceRoot},
            default_model_selection_json: ${encoded.defaultModelSelection},
            default_thread_env_mode: ${encoded.defaultThreadEnvMode},
            auto_pull: ${encoded.autoPull},
            favicon_path: ${encoded.faviconPath},
            project_icon_json: ${encoded.projectIcon},
            scripts_json: ${encoded.scripts},
            tracked_folders_json: ${encoded.trackedFolders},
            pinned_at: ${encoded.pinnedAt},
            archived_at: ${encoded.archivedAt},
            created_at: ${encoded.createdAt},
            updated_at: ${encoded.updatedAt},
            deleted_at: ${encoded.deletedAt}
          }
          ON CONFLICT (project_id) UPDATE {
            title: CASE
              WHEN projection_projects.has_custom_title = 1 AND VALUES(has_custom_title) = 0
                THEN projection_projects.title
              ELSE VALUES(title)
            END,
            has_custom_title: MAX(projection_projects.has_custom_title, VALUES(has_custom_title)),
            workspace_root: VALUES(workspace_root),
            default_model_selection_json: VALUES(default_model_selection_json),
            default_thread_env_mode: VALUES(default_thread_env_mode),
            auto_pull: VALUES(auto_pull),
            favicon_path: VALUES(favicon_path),
            project_icon_json: VALUES(project_icon_json),
            scripts_json: VALUES(scripts_json),
            tracked_folders_json: VALUES(tracked_folders_json),
            pinned_at: VALUES(pinned_at),
            archived_at: VALUES(archived_at),
            created_at: VALUES(created_at),
            updated_at: VALUES(updated_at),
            deleted_at: VALUES(deleted_at)
          }
        `,
      ),
    );

  const mapError =
    (operation: string) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(Effect.mapError((cause) => new ProjectStoreV2Error({ operation, cause })));

  const get: ProjectStoreV2["Service"]["get"] = (projectId, options) =>
    selectRows({ projectId, includeDeleted: options?.includeDeleted === true }).pipe(
      NodeHpqlClient.readOnly,
      Effect.map((rows) => Option.fromUndefinedOr(rows[0])),
      mapError("get"),
    );

  const list: ProjectStoreV2["Service"]["list"] = (options) =>
    selectRows({
      ...(options?.projectIds === undefined ? {} : { projectIds: options.projectIds }),
      ...(options?.workspaceRoots === undefined ? {} : { workspaceRoots: options.workspaceRoots }),
      includeDeleted: options?.includeDeleted === true,
      page: options?.page,
    }).pipe(NodeHpqlClient.readOnly, mapError("list"));

  const findActiveByWorkspaceRoot: ProjectStoreV2["Service"]["findActiveByWorkspaceRoot"] = (
    workspaceRoot,
  ) =>
    selectRows({ workspaceRoot, includeDeleted: false }).pipe(
      Effect.flatMap(([exact]) =>
        exact !== undefined || !isWindowsAbsolutePath(workspaceRoot)
          ? Effect.succeed(exact)
          : // Windows paths are case-insensitive: another spelling of the folder is the same project.
            selectRows({ includeDeleted: false }).pipe(
              Effect.map((rows) =>
                rows.find(
                  (row) =>
                    normalizeProjectPathForComparison(row.workspaceRoot) ===
                    normalizeProjectPathForComparison(workspaceRoot),
                ),
              ),
            ),
      ),
      NodeHpqlClient.readOnly,
      Effect.map(Option.fromUndefinedOr),
      mapError("findActiveByWorkspaceRoot"),
    );

  const apply: ProjectStoreV2["Service"]["apply"] = Effect.fn("ProjectStoreV2.apply")(
    function* (event) {
      if (event.type === "project.created") {
        const payload = event.payload;
        return yield* upsertRow({
          projectId: payload.projectId,
          title: payload.title,
          hasCustomTitle: false,
          workspaceRoot: payload.workspaceRoot,
          defaultModelSelection: payload.defaultModelSelection,
          defaultThreadEnvMode: payload.defaultThreadEnvMode ?? null,
          autoPull: false,
          faviconPath: payload.faviconPath ?? null,
          projectIcon: payload.projectIcon ?? null,
          scripts: payload.scripts,
          trackedFolders: payload.trackedFolders ?? [],
          pinnedAt: null,
          archivedAt: null,
          createdAt: payload.createdAt,
          updatedAt: payload.updatedAt,
          deletedAt: null,
        }).pipe(mapError("apply"));
      }
      const existing = yield* get(event.payload.projectId, { includeDeleted: true });
      if (Option.isNone(existing)) return;
      const row = existing.value;
      if (event.type === "project.deleted") {
        return yield* upsertRow({
          ...row,
          deletedAt: event.payload.deletedAt,
          updatedAt: event.payload.deletedAt,
        }).pipe(mapError("apply"));
      }
      const payload = event.payload;
      yield* upsertRow({
        ...row,
        ...(payload.title === undefined ? {} : { title: payload.title, hasCustomTitle: true }),
        ...(payload.workspaceRoot === undefined ? {} : { workspaceRoot: payload.workspaceRoot }),
        ...(payload.defaultModelSelection === undefined
          ? {}
          : { defaultModelSelection: payload.defaultModelSelection }),
        ...(payload.defaultThreadEnvMode === undefined
          ? {}
          : { defaultThreadEnvMode: payload.defaultThreadEnvMode }),
        ...(payload.autoPull === undefined ? {} : { autoPull: payload.autoPull }),
        ...(payload.faviconPath === undefined ? {} : { faviconPath: payload.faviconPath }),
        ...(payload.projectIcon === undefined ? {} : { projectIcon: payload.projectIcon }),
        ...(payload.scripts === undefined ? {} : { scripts: payload.scripts }),
        ...(payload.trackedFolders === undefined ? {} : { trackedFolders: payload.trackedFolders }),
        ...(payload.pinnedAt === undefined ? {} : { pinnedAt: payload.pinnedAt }),
        ...(payload.archivedAt === undefined ? {} : { archivedAt: payload.archivedAt }),
        updatedAt: payload.updatedAt,
      }).pipe(mapError("apply"));
    },
  );

  return ProjectStoreV2.of({
    apply,
    get,
    list,
    findActiveByWorkspaceRoot,
    getShell: Effect.fn("ProjectStoreV2.getShell")(function (projectId) {
      return get(projectId).pipe(Effect.map(Option.map(toShell)));
    }),
    listShells: Effect.fn("ProjectStoreV2.listShells")(function (options) {
      return list({
        ...(options?.projectIds === undefined ? {} : { projectIds: options.projectIds }),
        ...(options?.workspaceRoots === undefined
          ? {}
          : { workspaceRoots: options.workspaceRoots }),
      }).pipe(Effect.map((rows) => rows.map(toShell)));
    }),
  });
});

export const layer = Layer.effect(ProjectStoreV2, make);
