// `t3 feedback list` reads the local table directly through a read-only connection, so the list
// needs no agent tool and never writes. SQLite allows this read beside a running server.
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as Settings from "../serverSettings.ts";
import {
  FeedbackOffError,
  type FeedbackReport,
  FeedbackStorageError,
  FeedbackTrace,
} from "./FeedbackReport.ts";

const LIST_LIMIT = 50;
const decodeTrace = Schema.decodeUnknownEffect(Schema.NullOr(Schema.fromJsonString(FeedbackTrace)));

/**
 * The most recent reports in this database, newest first, exactly as stored. A database from
 * before agent feedback has no table yet, and so no reports.
 */
export const readFeedbackReports = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql<{ readonly table_name: string }>`
    GET _hpql_tables SCAN WHERE table_name = 'agent_feedback' SELECT table_name`.pipe(
    Effect.mapError((cause) => new FeedbackStorageError({ cause })),
  );
  if (tables.length === 0) return [];
  const rows = yield* sql<
    Omit<FeedbackReport, "sent" | "userRequested" | "trace"> & {
      readonly sent: number;
      readonly userRequested: number;
      readonly trace: string | null;
    }
  >`
    GET agent_feedback SCAN
    ORDER BY created_at DESC, id DESC
    LIMIT ${LIST_LIMIT}
    SELECT id, thread_id AS threadId, created_at AS createdAt, kind, subject,
      expected, actual, workaround, user_requested AS userRequested, trace, source, sent`.pipe(
    Effect.mapError((cause) => new FeedbackStorageError({ cause })),
  );
  return yield* Effect.forEach(rows, (row) =>
    decodeTrace(row.trace).pipe(
      Effect.mapError((cause) => new FeedbackStorageError({ cause })),
      Effect.map((trace): FeedbackReport => ({
        ...row,
        trace,
        userRequested: row.userRequested === 1,
        sent: row.sent === 1,
      })),
    ),
  );
}).pipe(Effect.withSpan("FeedbackList.readFeedbackReports"));

/** List reports only while agent feedback is enabled. */
export const listFeedbackReports = Effect.gen(function* () {
  const settings = yield* Settings.ServerSettingsService;
  const { agentFeedback } = yield* settings.getSettings.pipe(
    Effect.mapError((cause) => new FeedbackStorageError({ cause })),
  );
  if (agentFeedback.mode === "off") return yield* new FeedbackOffError({});
  return yield* readFeedbackReports;
});
