import { assert, it } from "@effect/vitest";
import { EventId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ComposerContextId,
  type OrchestrationMessageContext,
} from "@t3tools/contracts/composerContext";
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as TestClock from "effect/testing/TestClock";

import { listLinkedPullRequestThreads } from "../../pullRequest/linkedThreads.ts";
import * as EventSink from "../EventSink.ts";
import * as EventStore from "../EventStore.ts";
import * as LegacyV1ThreadImporter from "./LegacyV1ThreadImporter.ts";
import * as ProjectionMaintenance from "../ProjectionMaintenance.ts";
import * as ProjectionReplay from "../../../testkit/ProjectionReplay.ts";
import * as ProjectionStore from "../ProjectionStore.ts";

import { layerReaderDatabase } from "../../persistence/testkit/SqliteRouting.ts";

const layerDatabase = layerReaderDatabase;
const layerEventStoreProvided = EventStore.layer.pipe(Layer.provideMerge(layerDatabase));
const layerProjectionStoreProvided = ProjectionStore.layer.pipe(
  Layer.provide(NodeCrypto.layerDigest),
  Layer.provideMerge(layerDatabase),
);
const layerStoresProvided = Layer.mergeAll(
  layerDatabase,
  layerEventStoreProvided,
  layerProjectionStoreProvided,
);
const layerEventSinkProvided = EventSink.layer.pipe(Layer.provide(layerStoresProvided));
const layerImporterProvided = LegacyV1ThreadImporter.layer.pipe(
  Layer.provide(Layer.mergeAll(layerStoresProvided, layerEventSinkProvided)),
);
const layerProjectionReplayProvided = ProjectionReplay.layer.pipe(
  Layer.provide(layerStoresProvided),
);
const layerTest = Layer.mergeAll(
  layerStoresProvided,
  layerEventSinkProvided,
  layerImporterProvided,
  layerProjectionReplayProvided,
  ProjectionMaintenance.layer.pipe(Layer.provide(layerDatabase)),
);

const seedLegacyThreads = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const threadIds = [ThreadId.make("thread:first"), ThreadId.make("thread:later")];
  yield* sql`
    PUT projection_projects {
      project_id: 'project:background',
      title: 'Legacy project',
      workspace_root: '/tmp/legacy-background',
      scripts_json: '[]',
      created_at: '2026-01-01T00:00:00.000Z',
      updated_at: '2026-01-01T00:00:00.000Z'
    }
  `;
  for (const threadId of threadIds) {
    yield* sql`
      PUT projection_threads {
        thread_id: ${threadId},
        project_id: 'project:background',
        title: 'Legacy thread',
        model_selection_json: '{"instanceId":"codex","model":"gpt-5.4"}',
        runtime_mode: 'full-access',
        interaction_mode: 'default',
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z'
      }
    `;
    yield* sql`
      PUT projection_thread_messages
        {
          message_id: ${`${threadId}:old`},
          thread_id: ${threadId},
          role: 'user',
          text: 'Old question',
          is_streaming: 0,
          created_at: '2026-01-01T01:00:00.000Z',
          updated_at: '2026-01-01T01:00:00.000Z'
        },
        {
          message_id: ${`${threadId}:latest`},
          thread_id: ${threadId},
          role: 'user',
          text: 'Latest question',
          is_streaming: 0,
          created_at: '2026-01-02T01:00:00.000Z',
          updated_at: '2026-01-02T01:00:00.000Z'
        }
    `;
  }
});

it.effect("resumes interrupted transcript batches after pruning removes their message events", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const importer = yield* LegacyV1ThreadImporter.LegacyV1ThreadImporter;
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:first");
    yield* seedLegacyThreads;
    const replies = Arr.makeBy(51, (index) => ({
      message_id: `reply:${String(index).padStart(2, "0")}`,
      thread_id: threadId,
      role: "assistant",
      text: `Reply ${index}`,
      is_streaming: 0,
      created_at: "2026-01-01T12:00:00.000Z",
      updated_at: "2026-01-01T12:00:00.000Z",
    }));
    yield* sql`PUT projection_thread_messages ${sql.insert(replies)}`;
    yield* importer.reconcileShells;

    yield* sql`
      CREATE TEMP TRIGGER interrupt_batch
      BEFORE INSERT ON orchestration_v2_projection_turn_items WHEN NEW.ordinal = 52
      BEGIN
        GET json_each('[null]') SELECT RAISE(ABORT, 'interrupted during the second batch');
      END
    `;
    yield* importer.ensureTranscript(threadId).pipe(Effect.flip);
    yield* sql`DROP TRIGGER interrupt_batch`;
    // Only the first batch and the shell preview committed. The second batch reserved positions.
    const partial = yield* projections.getThreadProjection(threadId);
    assert.equal(partial.messages.length, 51);
    assert.equal(partial.turnItems.length, 51);

    yield* sql`
      CREATE TEMP TRIGGER interrupt_import
      BEFORE UPDATE OF transcript_imported_at ON orchestration_v2_legacy_imports
      BEGIN
        GET json_each('[null]') SELECT RAISE(ABORT, 'interrupted before marking the transcript complete');
      END
    `;
    yield* importer.ensureTranscript(threadId).pipe(Effect.flip);
    yield* sql`DROP TRIGGER interrupt_import`;

    yield* maintenance.pruneEventStore();
    yield* TestClock.adjust("1 day");
    yield* maintenance.pruneEventStore();
    assert.deepStrictEqual(
      yield* sql`
        GET orchestration_events
        WHERE event_id IN ('migration:v1:message:reply:50', 'migration:v1:turn-item:reply:50')
        SELECT event_type
      `,
      [{ event_type: "turn-item.updated" }],
    );

    assert.deepStrictEqual(yield* importer.ensureTranscript(threadId), {
      importedThreadCount: 1,
      importedMessageCount: 0,
    });
    const projection = yield* projections.getThreadProjection(threadId);
    const expected = ["Old question", ...replies.map((reply) => reply.text), "Latest question"];
    assert.deepStrictEqual(
      projection.messages.map((message) => message.text),
      expected,
    );
    assert.deepStrictEqual(
      projection.turnItems.map((item) => item.ordinal),
      expected.map((_, index) => index + 1),
    );
    assert.deepStrictEqual(
      yield* sql`
        GET orchestration_v2_legacy_imports
        WHERE thread_id = ${threadId} AND transcript_imported_at IS NOT NULL
        SELECT imported_message_count
      `,
      [{ imported_message_count: expected.length }],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "keeps hydrating later transcripts after a defect and leaves the failed thread pending",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const importer = yield* LegacyV1ThreadImporter.LegacyV1ThreadImporter;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      yield* seedLegacyThreads;
      yield* importer.reconcileShells;

      yield* importer.importPendingTranscripts.pipe(
        Effect.provideService(Statement.CurrentTransformer, (statement) => {
          const [query, params] = statement.compile();
          return query.includes("projection_thread_messages") && params.includes("thread:first")
            ? Effect.die("transcript read failed")
            : Effect.succeed(statement);
        }),
      );

      const later = yield* projections.getThreadProjection(ThreadId.make("thread:later"));
      assert.deepStrictEqual(
        later.messages.map((message) => message.text),
        ["Old question", "Latest question"],
      );
      assert.deepStrictEqual(
        yield* sql`
          GET orchestration_v2_legacy_imports SCAN
          WHERE transcript_imported_at IS NULL OR last_error IS NOT NULL
          SELECT thread_id, transcript_imported_at, last_error
        `,
        [
          {
            thread_id: "thread:first",
            transcript_imported_at: null,
            last_error: "Transcript hydration failed; retry on next open.",
          },
        ],
      );
    }).pipe(Effect.provide(layerTest)),
);

// regression: #30813 a malformed V1 timestamp stopped the server from starting
it.effect("imports legacy rows with malformed timestamps and keeps the archive marker", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const importer = yield* LegacyV1ThreadImporter.LegacyV1ThreadImporter;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const malformed = "2026-07-13T14:13:00.3NZ";
    yield* sql`
      PUT projection_projects {
        project_id: 'project:malformed',
        title: 'Legacy project',
        workspace_root: '/tmp/legacy-malformed',
        scripts_json: '[]',
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z'
      }
    `;
    yield* sql`
      PUT projection_threads {
        thread_id: 'thread:malformed',
        project_id: 'project:malformed',
        title: 'Legacy thread',
        model_selection_json: '{"instanceId":"codex","model":"gpt-5.4"}',
        runtime_mode: 'full-access',
        interaction_mode: 'default',
        created_at: '2026-07-13T14:00:00.000Z',
        updated_at: ${malformed},
        archived_at: ${malformed}
      }
    `;
    yield* sql`
      PUT projection_thread_messages {
        message_id: 'message:malformed',
        thread_id: 'thread:malformed',
        role: 'user',
        text: 'Question',
        is_streaming: 0,
        created_at: ${malformed},
        updated_at: '2026-07-13T14:13:00.000Z'
      }
    `;

    assert.deepStrictEqual(yield* importer.reconcileShells, {
      importedThreadCount: 1,
      importedMessageCount: 1,
    });
    const projection = yield* projections.getThreadProjection(ThreadId.make("thread:malformed"));
    assert.isNotNull(projection.thread.archivedAt);
    assert.deepStrictEqual(
      projection.messages.map((message) => message.text),
      ["Question"],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.layer(layerTest)("LegacyV1ThreadImporter", (it) => {
  it.effect("imports lightweight shells, hydrates transcripts, and remains idempotent", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const importer = yield* LegacyV1ThreadImporter.LegacyV1ThreadImporter;
      const maintenance = yield* ProjectionReplay.ProjectionReplay;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const threadId = ThreadId.make("thread:legacy-import");

      yield* sql`
        PUT projection_projects {
          project_id: 'project:legacy-import',
          title: 'Legacy project',
          workspace_root: '/tmp/legacy-project',
          default_model_selection_json: '{"instanceId":"codex","model":"gpt-5.4"}',
          scripts_json: '[]',
          created_at: '2026-01-01T00:00:00.000Z',
          updated_at: '2026-01-04T00:00:00.000Z',
          deleted_at: NULL
        }
      `;
      yield* sql`
        PUT projection_threads {
          thread_id: ${threadId},
          project_id: 'project:legacy-import',
          title: 'Migrated conversation',
          model_selection_json: '{"instanceId":"codex","model":"gpt-5.4"}',
          runtime_mode: 'full-access',
          interaction_mode: 'default',
          branch: ' main ',
          worktree_path: ' /tmp/legacy-project ',
          latest_turn_id: NULL,
          created_at: '2026-01-01T00:00:00.000Z',
          updated_at: '2026-01-04T00:00:00.000Z',
          archived_at: NULL,
          settled_override: NULL,
          settled_at: NULL,
          unsettled_at: '2026-01-03T12:00:00.000Z',
          snoozed_until: '2026-02-01T00:00:00.000Z',
          snoozed_at: '2026-01-04T00:00:00.000Z',
          pinned_at: '2026-01-02T00:00:00.000Z',
          pin_order_key: 'm',
          linked_pull_request_json: '{"projectId":"project:legacy-import","repository":"pingdotgg/t3code","number":9000,"url":"https://github.com/pingdotgg/t3code/pull/9000"}',
          deleted_at: NULL
        }
      `;
      yield* sql`
        PUT projection_thread_messages
          {
            message_id: 'message:legacy:1',
            thread_id: ${threadId},
            turn_id: NULL,
            role: 'user',
            text: 'First question',
            attachments_json: '[]',
            is_streaming: 0,
            created_at: '2026-01-01T01:00:00.000Z',
            updated_at: '2026-01-01T01:00:00.000Z'
          },
          {
            message_id: 'message:legacy:2',
            thread_id: ${threadId},
            turn_id: NULL,
            role: 'assistant',
            text: 'First answer',
            attachments_json: '[]',
            is_streaming: 0,
            created_at: '2026-01-02T01:00:00.000Z',
            updated_at: '2026-01-02T01:00:00.000Z'
          },
          {
            message_id: 'message:legacy:3',
            thread_id: ${threadId},
            turn_id: NULL,
            role: 'user',
            text: 'Follow-up question',
            attachments_json: '[]',
            is_streaming: 0,
            created_at: '2026-01-03T01:00:00.000Z',
            updated_at: '2026-01-03T01:00:00.000Z'
          },
          {
            message_id: 'message:legacy:4',
            thread_id: ${threadId},
            turn_id: NULL,
            role: 'assistant',
            text: 'Partial answer',
            attachments_json: '[]',
            is_streaming: 1,
            created_at: '2026-01-04T01:00:00.000Z',
            updated_at: '2026-01-04T01:00:00.000Z'
          }
      `;

      const validContext = {
        version: 1,
        records: [
          {
            version: 1,
            contextId: ComposerContextId.make("ctx_1"),
            kind: "skill",
            label: "$test",
            name: "test",
          },
        ],
      } satisfies OrchestrationMessageContext;
      yield* sql`
        UPDATE projection_thread_messages
        WHERE thread_id = ${threadId}
        SET context_json = CASE message_id
          WHEN 'message:legacy:2' THEN '{broken-json'
          WHEN 'message:legacy:3' THEN '{"version":2,"records":[]}'
          ELSE ${JSON.stringify(validContext)}
        END
      `;
      const sourceMessages = yield* sql`
        GET projection_thread_messages
        WHERE thread_id = ${threadId}
        ORDER BY message_id
        SELECT *
      `;

      yield* sql`
        PUT projection_thread_pull_requests
          {
            thread_id: ${threadId},
            host: 'github.com',
            repository: 'pingdotgg/t3code',
            number: 9002,
            url: 'https://github.com/pingdotgg/t3code/pull/9002',
            source: 'created',
            linked_at: '2026-01-03T00:00:00.000Z',
            snapshot_json: '{"state":"open","title":"Second PR","headBranch":"feature-two","baseBranch":"main","isDraft":false,"updatedAt":"2026-01-03T00:00:00.000Z","syncedAt":"2026-01-03T00:00:00.000Z"}'
          },
          {
            thread_id: ${threadId},
            host: 'github.com',
            repository: 'pingdotgg/t3code',
            number: 9003,
            url: 'https://github.com/pingdotgg/t3code/pull/9003',
            source: 'manual',
            linked_at: '2026-01-04T00:00:00.000Z',
            snapshot_json: NULL
          }
      `;

      assert.equal(yield* importer.pendingThreadCount, 1);
      const shellImport = yield* importer.reconcileShells;
      assert.equal(yield* importer.pendingThreadCount, 1);
      assert.deepStrictEqual(shellImport, {
        importedThreadCount: 1,
        importedMessageCount: 2,
      });
      const shellEventCount = yield* sql<{ readonly count: number }>`
        GET orchestration_events
        WHERE application_event_version = 2
          AND aggregate_kind = 'thread'
          AND stream_id = ${threadId}
        SELECT COUNT(*) AS count
      `;
      assert.equal(shellEventCount[0]?.count, 6);

      assert.isTrue((yield* maintenance.verify).valid);
      const shellProjection = yield* projections.getThreadProjection(threadId);
      assert.equal(shellProjection.thread.historyOrigin, "v1_import");
      assert.equal(shellProjection.thread.branch, "main");
      assert.equal(shellProjection.thread.worktreePath, "/tmp/legacy-project");
      assert.deepEqual(
        shellProjection.thread.pinnedAt,
        DateTime.makeUnsafe("2026-01-02T00:00:00.000Z"),
      );
      assert.equal(shellProjection.thread.pinOrderKey, "m");
      assert.deepEqual(
        shellProjection.thread.snoozedUntil,
        DateTime.makeUnsafe("2026-02-01T00:00:00.000Z"),
      );
      assert.deepEqual(
        shellProjection.thread.unsettledAt,
        DateTime.makeUnsafe("2026-01-03T12:00:00.000Z"),
      );
      assert.equal(shellProjection.thread.linkedPullRequest?.number, 9000);
      assert.deepStrictEqual(
        (shellProjection.thread.pullRequests ?? []).map((link) => link.number),
        [9002, 9003, 9000],
      );
      assert.equal(shellProjection.thread.pullRequests?.[0]?.snapshot?.title, "Second PR");
      assert.deepStrictEqual(
        (yield* listLinkedPullRequestThreads({
          host: "github.com",
          repository: "pingdotgg/t3code",
          number: 9002,
        })).threads.map((thread) => thread.id),
        [threadId],
      );
      const shellSnapshot = yield* projections.getShellSnapshot();
      assert.equal(
        shellSnapshot.threads.find((thread) => thread.id === threadId)?.historyOrigin,
        "v1_import",
      );
      assert.deepStrictEqual(
        shellProjection.messages.map((message) => message.id),
        ["message:legacy:3", "message:legacy:4"],
      );
      assert.deepStrictEqual(
        shellProjection.messages.map((message) => [message.text, message.context]),
        [
          ["Follow-up question", undefined],
          ["Partial answer", validContext],
        ],
      );

      const renamedAt = DateTime.makeUnsafe("2026-01-05T00:00:00.000Z");
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("event:legacy-import:metadata-after-shell"),
            type: "thread.metadata-updated",
            threadId,
            providerInstanceId: shellProjection.thread.providerInstanceId,
            occurredAt: renamedAt,
            payload: {
              ...shellProjection.thread,
              title: "Renamed after shell import",
              runtimeMode: "approval-required",
              interactionMode: "plan",
              archivedAt: renamedAt,
              settledOverride: "settled",
              settledAt: renamedAt,
              updatedAt: renamedAt,
            },
          },
        ],
      });

      const transcriptImport = yield* importer.importPendingTranscripts;
      assert.equal(yield* importer.pendingThreadCount, 0);
      assert.deepStrictEqual(transcriptImport, {
        importedThreadCount: 1,
        importedMessageCount: 2,
      });
      const projection = yield* projections.getThreadProjection(threadId);
      assert.equal(projection.thread.title, "Renamed after shell import");
      assert.isNull(projection.thread.lastVisitedAt);
      assert.equal(projection.thread.runtimeMode, "approval-required");
      assert.equal(projection.thread.interactionMode, "plan");
      assert.deepEqual(projection.thread.archivedAt, renamedAt);
      assert.equal(projection.thread.settledOverride, "settled");
      assert.deepEqual(projection.thread.settledAt, renamedAt);
      assert.deepStrictEqual(
        projection.messages.map((message) => message.id),
        ["message:legacy:1", "message:legacy:2", "message:legacy:3", "message:legacy:4"],
      );
      const expectedMessages = [
        ["First question", validContext],
        ["First answer", undefined],
        ["Follow-up question", undefined],
        ["Partial answer", validContext],
      ];
      assert.deepStrictEqual(
        projection.messages.map((message) => [message.text, message.context]),
        expectedMessages,
      );
      assert.deepStrictEqual(
        yield* sql`
          GET projection_thread_messages
          WHERE thread_id = ${threadId}
          ORDER BY message_id
          SELECT *
        `,
        sourceMessages,
      );
      assert.deepStrictEqual(
        projection.turnItems
          .filter(
            (
              item,
            ): item is Extract<
              (typeof projection.turnItems)[number],
              { readonly type: "user_message" | "assistant_message" }
            > => item.type === "user_message" || item.type === "assistant_message",
          )
          .map((item) => [item.messageId, item.ordinal, item.status]),
        [
          ["message:legacy:1", 1, "completed"],
          ["message:legacy:2", 2, "completed"],
          ["message:legacy:3", 3, "completed"],
          ["message:legacy:4", 4, "interrupted"],
        ],
      );

      yield* eventSink.write({
        events: [
          {
            id: EventId.make("event:legacy-import:explicit-unpin"),
            type: "thread.unpinned",
            threadId,
            providerInstanceId: projection.thread.providerInstanceId,
            occurredAt: renamedAt,
            payload: { ...projection.thread, pinnedAt: null, pinOrderKey: null },
          },
        ],
      });
      yield* sql`
        UPDATE orchestration_v2_projection_threads
        WHERE thread_id = ${threadId}
        SET payload_json = CAST(
          json_remove(
            payload_json,
            '$.snoozedUntil',
            '$.snoozedAt',
            '$.unsettledAt',
            '$.linkedPullRequest',
            '$.pullRequests'
          ) AS TEXT
        )
      `;
      assert.deepStrictEqual(yield* importer.reconcileShells, {
        importedThreadCount: 1,
        importedMessageCount: 0,
      });
      const repaired = yield* projections.getThreadProjection(threadId);
      assert.isNull(repaired.thread.pinnedAt);
      assert.isNull(repaired.thread.pinOrderKey);
      assert.deepEqual(
        repaired.thread.snoozedUntil,
        DateTime.makeUnsafe("2026-02-01T00:00:00.000Z"),
      );
      assert.deepEqual(
        repaired.thread.unsettledAt,
        DateTime.makeUnsafe("2026-01-03T12:00:00.000Z"),
      );
      assert.equal(repaired.thread.linkedPullRequest?.number, 9000);
      assert.deepStrictEqual(
        (repaired.thread.pullRequests ?? []).map((link) => link.number),
        [9002, 9003, 9000],
      );
      assert.equal(repaired.thread.pullRequests?.[0]?.snapshot?.title, "Second PR");
      const eventCountBeforeRetry = yield* sql<{ readonly count: number }>`
        GET orchestration_events
        WHERE application_event_version = 2
          AND aggregate_kind = 'thread'
          AND stream_id = ${threadId}
        SELECT COUNT(*) AS count
      `;
      assert.deepStrictEqual(yield* importer.reconcileShells, {
        importedThreadCount: 0,
        importedMessageCount: 0,
      });
      assert.deepStrictEqual(yield* importer.ensureTranscript(threadId), {
        importedThreadCount: 0,
        importedMessageCount: 0,
      });
      const eventCountAfterRetry = yield* sql<{ readonly count: number }>`
        GET orchestration_events
        WHERE application_event_version = 2
          AND aggregate_kind = 'thread'
          AND stream_id = ${threadId}
        SELECT COUNT(*) AS count
      `;
      assert.equal(eventCountAfterRetry[0]?.count, eventCountBeforeRetry[0]?.count);
    }),
  );

  it.effect("repairs newly added metadata after an earlier metadata repair", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const importer = yield* LegacyV1ThreadImporter.LegacyV1ThreadImporter;
      const maintenance = yield* ProjectionReplay.ProjectionReplay;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const threadId = ThreadId.make("thread:legacy-metadata-upgrade");
      const previousRepairId = EventId.make(`migration:v1:thread:${threadId}:metadata-repair`);

      yield* sql`
        PUT projection_projects {
          project_id: 'project:legacy-metadata-upgrade',
          title: 'Legacy project',
          workspace_root: '/tmp/legacy-metadata-upgrade',
          scripts_json: '[]',
          created_at: '2026-01-01T00:00:00.000Z',
          updated_at: '2026-01-01T00:00:00.000Z'
        }
      `;
      yield* sql`
        PUT projection_threads {
          thread_id: ${threadId},
          project_id: 'project:legacy-metadata-upgrade',
          title: 'Original v1 title',
          model_selection_json: '{"instanceId":"codex","model":"gpt-5.4"}',
          runtime_mode: 'full-access',
          interaction_mode: 'default',
          created_at: '2026-01-01T00:00:00.000Z',
          updated_at: '2026-01-01T00:00:00.000Z',
          pinned_at: '2026-01-02T00:00:00.000Z',
          pin_order_key: 'm',
          linked_pull_request_json: '{"projectId":"project:legacy-metadata-upgrade","repository":"pingdotgg/t3code","number":9000,"url":"https://github.com/pingdotgg/t3code/pull/9000"}',
          branch_pull_request_json: '{"projectId":"project:legacy-metadata-upgrade","repository":"pingdotgg/t3code","number":9001,"url":"https://github.com/pingdotgg/t3code/pull/9001"}',
          active_order_key: 'az'
        }
      `;
      yield* importer.reconcileShells;
      yield* maintenance.rebuild;
      const shellProjection = yield* projections.getThreadProjection(threadId);
      assert.deepStrictEqual(
        (shellProjection.thread.pullRequests ?? []).map((link) => link.number),
        [9000],
      );
      const previousRepairThread = {
        ...shellProjection.thread,
        title: "Renamed in v2",
        pinnedAt: null,
        pinOrderKey: null,
        linkedPullRequest: null,
        pullRequests: [],
      };
      delete previousRepairThread.branchPullRequest;
      delete previousRepairThread.activeOrderKey;
      yield* eventSink.write({
        events: [
          {
            id: previousRepairId,
            type: "thread.metadata-updated",
            threadId,
            providerInstanceId: previousRepairThread.providerInstanceId,
            occurredAt: DateTime.makeUnsafe("2026-01-03T00:00:00.000Z"),
            payload: previousRepairThread,
          },
        ],
      });

      assert.deepStrictEqual(yield* importer.reconcileShells, {
        importedThreadCount: 1,
        importedMessageCount: 0,
      });
      const repaired = yield* projections.getThreadProjection(threadId);
      assert.equal(repaired.thread.title, "Renamed in v2");
      assert.isNull(repaired.thread.pinnedAt);
      assert.isNull(repaired.thread.pinOrderKey);
      assert.isNull(repaired.thread.linkedPullRequest);
      assert.deepStrictEqual(repaired.thread.pullRequests, []);
      assert.equal(repaired.thread.branchPullRequest?.number, 9001);
      assert.equal(repaired.thread.activeOrderKey, "az");

      const eventsBeforeRetry = yield* sql<{ readonly event_id: string }>`
        GET orchestration_events
        WHERE application_event_version = 2 AND aggregate_kind = 'thread' AND stream_id = ${threadId}
        ORDER BY sequence
        SELECT event_id
      `;
      assert.equal(eventsBeforeRetry.length, 4);
      assert.isTrue(eventsBeforeRetry.some((event) => event.event_id === previousRepairId));
      assert.deepStrictEqual(yield* importer.reconcileShells, {
        importedThreadCount: 0,
        importedMessageCount: 0,
      });

      assert.isTrue((yield* maintenance.rebuild).valid);
      const replayed = yield* projections.getThreadProjection(threadId);
      assert.deepStrictEqual(replayed.thread, repaired.thread);
      assert.deepStrictEqual(
        yield* Effect.gen(function* () {
          const restartedImporter = yield* LegacyV1ThreadImporter.LegacyV1ThreadImporter;
          return yield* restartedImporter.reconcileShells;
        }).pipe(Effect.provide(LegacyV1ThreadImporter.layer)),
        { importedThreadCount: 0, importedMessageCount: 0 },
      );
      const eventsAfterRestart = yield* sql<{ readonly event_id: string }>`
        GET orchestration_events
        WHERE application_event_version = 2 AND aggregate_kind = 'thread' AND stream_id = ${threadId}
        ORDER BY sequence
        SELECT event_id
      `;
      assert.deepStrictEqual(eventsAfterRestart, eventsBeforeRetry);
    }),
  );
});
