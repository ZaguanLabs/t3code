import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  IssueTrackerAccountId,
  IssueTrackerKind,
  IssueTrackerProjectBinding,
} from "@t3tools/contracts/issue";

import {
  PersistenceDecodeError,
  PersistenceSqlError,
  type IssueTrackerBindingsRepositoryError,
} from "./Errors.ts";

const BindingRow = Schema.Struct({
  projectId: ProjectId,
  tracker: IssueTrackerKind,
  accountId: Schema.NullOr(IssueTrackerAccountId),
  scope: Schema.String,
  additionalScopes: Schema.fromJsonString(Schema.Array(Schema.String)),
});

const AccountRow = Schema.Struct({
  tracker: IssueTrackerKind,
  accountId: IssueTrackerAccountId,
});

/**
 * Which standalone issue tracker scopes each project reads beside its git host's own issues. A
 * project is bound to one tracker at most, and only while it has a row.
 */
export class IssueTrackerBindingsRepository extends Context.Service<
  IssueTrackerBindingsRepository,
  {
    readonly list: (
      projectId?: ProjectId,
    ) => Effect.Effect<
      ReadonlyMap<ProjectId, IssueTrackerProjectBinding>,
      IssueTrackerBindingsRepositoryError
    >;
    /** Null unbinds. */
    readonly set: (input: {
      readonly projectId: ProjectId;
      readonly binding: IssueTrackerProjectBinding | null;
      /** When the binding was saved, as an ISO instant. */
      readonly updatedAt: string;
    }) => Effect.Effect<void, IssueTrackerBindingsRepositoryError>;
    /**
     * Unbinds every project that pointed at one account, when its credential is removed, and
     * forgets an added account unless `keepAccount` is set. A null account is the tracker's
     * first, which has no row.
     */
    readonly removeAccount: (input: {
      readonly tracker: IssueTrackerKind;
      readonly accountId: IssueTrackerAccountId | null;
      readonly keepAccount?: boolean;
    }) => Effect.Effect<void, IssueTrackerBindingsRepositoryError>;
    /** The accounts added beside each tracker's first, oldest first. */
    readonly listAccounts: Effect.Effect<
      ReadonlyArray<{
        readonly tracker: IssueTrackerKind;
        readonly accountId: IssueTrackerAccountId;
      }>,
      IssueTrackerBindingsRepositoryError
    >;
    readonly addAccount: (input: {
      readonly tracker: IssueTrackerKind;
      readonly accountId: IssueTrackerAccountId;
      /** When the account was added, as an ISO instant. */
      readonly createdAt: string;
    }) => Effect.Effect<void, IssueTrackerBindingsRepositoryError>;
  }
>()("t3/persistence/IssueTrackerBindings/IssueTrackerBindingsRepository") {}

const encodeAdditionalScopes = Schema.encodeEffect(BindingRow.fields.additionalScopes);

function toSqlOrDecodeError(sqlOperation: string, decodeOperation: string) {
  return (cause: unknown): IssueTrackerBindingsRepositoryError =>
    Schema.isSchemaError(cause)
      ? PersistenceDecodeError.fromSchemaError(decodeOperation, cause)
      : new PersistenceSqlError({ operation: sqlOperation, cause });
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const selectColumns = sql`
    SELECT
      project_id AS projectId,
      tracker AS tracker,
      account_id AS accountId,
      scope AS scope,
      additional_scopes AS additionalScopes
  `;
  const listRows = SqlSchema.findAll({
    Request: Schema.UndefinedOr(ProjectId),
    Result: BindingRow,
    execute: (projectId) =>
      projectId === undefined
        ? sql`GET issue_tracker_bindings SCAN ${selectColumns}`
        : sql`GET issue_tracker_bindings WHERE project_id = ${projectId} ${selectColumns}`,
  });

  const listAccountRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: AccountRow,
    execute: () =>
      sql`
        GET issue_tracker_accounts SCAN
        ORDER BY created_at, account_id
        SELECT tracker AS tracker, account_id AS accountId
      `,
  });

  return IssueTrackerBindingsRepository.of({
    list: Effect.fn("IssueTrackerBindingsRepository.list")((projectId?: ProjectId) =>
      listRows(projectId).pipe(
        Effect.map(
          (rows) =>
            new Map(
              rows.map(
                ({ projectId, accountId, additionalScopes, ...binding }) =>
                  [
                    projectId,
                    {
                      ...binding,
                      ...(accountId === null ? {} : { accountId }),
                      ...(additionalScopes.length === 0 ? {} : { additionalScopes }),
                    },
                  ] as const,
              ),
            ),
        ),
        Effect.mapError(toSqlOrDecodeError("listIssueTrackerBindings", "IssueTrackerBinding")),
      ),
    ),
    set: Effect.fn("IssueTrackerBindingsRepository.set")(
      function* (input) {
        if (input.binding === null) {
          yield* sql`DELETE issue_tracker_bindings WHERE project_id = ${input.projectId}`;
          return;
        }
        const additionalScopes = yield* encodeAdditionalScopes(
          input.binding.additionalScopes ?? [],
        );
        yield* sql`
          PUT issue_tracker_bindings {
            project_id: ${input.projectId},
            tracker: ${input.binding.tracker},
            account_id: ${input.binding.accountId ?? null},
            scope: ${input.binding.scope},
            additional_scopes: ${additionalScopes},
            updated_at: ${input.updatedAt}
          }
          ON CONFLICT (project_id) UPDATE {
            tracker: VALUES(tracker),
            account_id: VALUES(account_id),
            scope: VALUES(scope),
            additional_scopes: VALUES(additional_scopes),
            updated_at: VALUES(updated_at)
          }
        `;
      },
      Effect.mapError(toSqlOrDecodeError("setIssueTrackerBinding", "IssueTrackerBinding")),
    ),
    removeAccount: Effect.fn("IssueTrackerBindingsRepository.removeAccount")(
      function* ({ tracker, accountId, keepAccount }) {
        yield* sql.withTransaction(
          accountId === null
            ? sql`DELETE issue_tracker_bindings SCAN WHERE tracker = ${tracker} AND account_id IS NULL`
            : keepAccount === true
              ? sql`DELETE issue_tracker_bindings SCAN WHERE tracker = ${tracker} AND account_id = ${accountId}`
              : Effect.andThen(
                  sql`DELETE issue_tracker_bindings SCAN WHERE tracker = ${tracker} AND account_id = ${accountId}`,
                  sql`DELETE issue_tracker_accounts WHERE tracker = ${tracker} AND account_id = ${accountId}`,
                ),
        );
      },
      Effect.mapError(
        (cause) => new PersistenceSqlError({ operation: "removeIssueTrackerAccount", cause }),
      ),
    ),
    listAccounts: listAccountRows(undefined).pipe(
      Effect.mapError(toSqlOrDecodeError("listIssueTrackerAccounts", "IssueTrackerAccount")),
    ),
    addAccount: Effect.fn("IssueTrackerBindingsRepository.addAccount")(
      function* (input) {
        yield* sql`
          PUT issue_tracker_accounts {
            tracker: ${input.tracker},
            account_id: ${input.accountId},
            created_at: ${input.createdAt}
          }
        `;
      },
      Effect.mapError(
        (cause) => new PersistenceSqlError({ operation: "addIssueTrackerAccount", cause }),
      ),
    ),
  });
});

export const layer = Layer.effect(IssueTrackerBindingsRepository, make);
