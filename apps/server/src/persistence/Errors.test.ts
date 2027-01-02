import { assert, it } from "@effect/vitest";
import * as NodeHpqlClient from "@t3tools/shared/nodeHpqlClient";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";

import { PersistenceDecodeError, toPersistenceSqlError } from "./Errors.ts";

const decodeRuntimePayload = Schema.decodeUnknownEffect(
  Schema.Struct({
    runtimePayload: Schema.Struct({
      attempt: Schema.Number,
    }),
  }),
);

it.effect("maps a real HPQL constraint failure without copying query data", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const payload = "sql-private-sentinel";
    yield* sql`TABLE error_test { private_column str PRIMARY KEY }`;
    yield* sql`PUT error_test { private_column: ${payload} }`;
    const cause = yield* Effect.flip(sql`PUT error_test { private_column: ${payload} }`);
    assert.isTrue(SqlError.isSqlError(cause));
    assert.equal(cause.reason._tag, "UniqueViolation");
    const error = toPersistenceSqlError("OrchestrationCommandReceiptRepository.upsert:query")(
      cause,
    );

    assert.equal(error.detail, "HPQL(CONSTRAINT)");
    assert.equal(error.cause, cause);
    assert.notInclude(error.message, payload);
    assert.notInclude(error.message, "private_column");
  }).pipe(
    Effect.provide(
      NodeHpqlClient.layer({ filename: ":memory:", dialect: "native", strictIndexes: true }),
    ),
  ),
);

it.effect("maps schema errors without copying rejected payloads into diagnostics", () =>
  Effect.gen(function* () {
    const rejectedPayload = "runtime-payload-secret-sentinel";
    const cause = yield* Effect.flip(
      decodeRuntimePayload({
        runtimePayload: {
          attempt: rejectedPayload,
        },
      }),
    );
    const error = PersistenceDecodeError.fromSchemaError(
      "ProviderSessionRuntimeRepository.list:decodeRows",
      cause,
    );

    assert.equal(error.operation, "ProviderSessionRuntimeRepository.list:decodeRows");
    assert.equal(error.cause, cause);
    assert.notInclude(error.issue, rejectedPayload);
    assert.notInclude(error.message, rejectedPayload);
    assert.include(error.issue, "InvalidType");
  }),
);
