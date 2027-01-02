import {
  CommandId,
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import * as NodeHpqlClient from "@t3tools/shared/nodeHpqlClient";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";
import * as SqlSchema from "effect/sql/SqlSchema";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  toPersistenceSqlError,
  type OrchestrationCommandReceiptRepositoryError,
} from "./Errors.ts";

export const OrchestrationCommandReceipt = Schema.Struct({
  commandId: CommandId,
  aggregateKind: Schema.Literals(["project", "thread"]),
  aggregateId: Schema.Union([ProjectId, ThreadId]),
  commandType: Schema.String,
  acceptedAt: IsoDateTime,
  resultSequence: NonNegativeInt,
  status: Schema.Literals(["accepted", "rejected"]),
  error: Schema.NullOr(Schema.String),
});
export type OrchestrationCommandReceipt = typeof OrchestrationCommandReceipt.Type;

export const GetByCommandIdInput = Schema.Struct({
  commandId: CommandId,
});
export type GetByCommandIdInput = typeof GetByCommandIdInput.Type;

export class OrchestrationCommandReceiptRepository extends Context.Service<
  OrchestrationCommandReceiptRepository,
  {
    readonly insertIfAbsent: (
      receipt: OrchestrationCommandReceipt,
    ) => Effect.Effect<boolean, OrchestrationCommandReceiptRepositoryError>;

    readonly upsert: (
      receipt: OrchestrationCommandReceipt,
    ) => Effect.Effect<void, OrchestrationCommandReceiptRepositoryError>;

    readonly prepareUpsert: (receipt: OrchestrationCommandReceipt) => Statement.Statement<unknown>;

    /**
     * Statements around a command's writes, sent as one transaction: `reserve` fails with a
     * constraint error when the id is taken, `settle` stores the newest event's sequence.
     */
    readonly prepareCommit: (receipt: OrchestrationCommandReceipt) => {
      readonly reserve: Statement.Statement<unknown>;
      readonly settle: Statement.Statement<unknown>;
    };

    readonly getByCommandId: (
      input: GetByCommandIdInput,
    ) => Effect.Effect<
      Option.Option<OrchestrationCommandReceipt>,
      OrchestrationCommandReceiptRepositoryError
    >;
  }
>()("t3/persistence/OrchestrationCommandReceipts/OrchestrationCommandReceiptRepository") {}

const makeOrchestrationCommandReceiptRepository = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const insertReceipt = (receipt: typeof OrchestrationCommandReceipt.Encoded) => sql`
    PUT orchestration_command_receipts {
      command_id: ${receipt.commandId},
      aggregate_kind: ${receipt.aggregateKind},
      aggregate_id: ${receipt.aggregateId},
      command_type: ${receipt.commandType},
      accepted_at: ${receipt.acceptedAt},
      result_sequence: ${receipt.resultSequence},
      status: ${receipt.status},
      error: ${receipt.error}
    }
  `;
  const prepareUpsert = (receipt: typeof OrchestrationCommandReceipt.Encoded) => sql`
    ${insertReceipt(receipt)}
    ON CONFLICT (command_id) UPDATE {
      aggregate_kind: VALUES(aggregate_kind),
      aggregate_id: VALUES(aggregate_id),
      command_type: VALUES(command_type),
      accepted_at: VALUES(accepted_at),
      result_sequence: VALUES(result_sequence),
      status: VALUES(status),
      error: VALUES(error)
    }
  `;
  const upsertReceiptRow = SqlSchema.void({
    Request: OrchestrationCommandReceipt,
    execute: prepareUpsert,
  });

  const findReceiptByCommandId = SqlSchema.findOneOption({
    Request: GetByCommandIdInput,
    Result: OrchestrationCommandReceipt,
    execute: ({ commandId }) =>
      sql`
        GET orchestration_command_receipts
        WHERE command_id = ${commandId}
        SELECT
          command_id AS commandId,
          aggregate_kind AS aggregateKind,
          aggregate_id AS aggregateId,
          command_type AS commandType,
          accepted_at AS acceptedAt,
          result_sequence AS resultSequence,
          status,
          error
      `,
  });

  const upsert: OrchestrationCommandReceiptRepository["Service"]["upsert"] = (receipt) =>
    upsertReceiptRow(receipt).pipe(
      Effect.mapError(toPersistenceSqlError("OrchestrationCommandReceiptRepository.upsert:query")),
    );

  const insertIfAbsent: OrchestrationCommandReceiptRepository["Service"]["insertIfAbsent"] = (
    receipt,
  ) =>
    sql<{ readonly command_id: string }>`
      ${insertReceipt(receipt)}
      ON CONFLICT (command_id) NOTHING
      RETURN command_id
    `.pipe(
      Effect.map((rows) => rows.length === 1),
      Effect.mapError(
        toPersistenceSqlError("OrchestrationCommandReceiptRepository.insertIfAbsent:query"),
      ),
    );

  const getByCommandId: OrchestrationCommandReceiptRepository["Service"]["getByCommandId"] = (
    input,
  ) =>
    findReceiptByCommandId(input).pipe(
      NodeHpqlClient.readOnly,
      Effect.mapError(
        toPersistenceSqlError("OrchestrationCommandReceiptRepository.getByCommandId:query"),
      ),
    );

  const prepareCommit: OrchestrationCommandReceiptRepository["Service"]["prepareCommit"] = (
    receipt,
  ) => ({
    reserve: insertReceipt(receipt),
    settle: sql`
      UPDATE orchestration_command_receipts
      WHERE command_id = ${receipt.commandId}
      SET result_sequence = (GET orchestration_events SCAN SELECT MAX(sequence))
    `,
  });

  return {
    insertIfAbsent,
    upsert,
    prepareUpsert,
    prepareCommit,
    getByCommandId,
  } satisfies OrchestrationCommandReceiptRepository["Service"];
});

export const layer = Layer.effect(
  OrchestrationCommandReceiptRepository,
  makeOrchestrationCommandReceiptRepository,
);
