// oxlint-disable effecttsgo/node-builtin-import effecttsgo/global-console -- Standalone CLI 3-way benchmark spawning isolated Node child processes and emitting JSON.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodePerfHooks from "node:perf_hooks";
import * as NodeSqlite from "node:sqlite";

const { performance } = NodePerfHooks;

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeHpqlClient from "@t3tools/shared/nodeHpqlClient";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { HPQL_SCHEMA_BATCH } from "../src/persistence/HpqlSchema.ts";
import { migrateSqliteToHpql } from "../src/persistence/migrateSqliteToHpql.ts";

const THREADS = 400;
const RUNS_PER_THREAD = 5;
const ITEMS_PER_THREAD = 30;
const MESSAGES_PER_THREAD = 20;
const EVENTS_COUNT = 15_000;
const MIXED_WRITE_BATCHES = 120;
const CONCURRENT_READERS = 4;
const POINT_READS = 2_000;
const COVERING_READS = 1_000;
const WINDOW_SCANS = 800;
const FTS_RUNS = 200;

const CODE_SNIPPETS = [
  "parseSyntaxTree authentication_token_refresh WebSocketReconnectHandler",
  "compressBlockLz4 checkpoint_rollback_safety ProviderCommitBatch",
  "scheduleWorkerPool orchestration_v2_projection_turn_items",
  "renderMarkdownChunk incremental_vacuum ThreadHistoryMerge",
  "executeGraphTraverse delegated_task_completion_delivery",
  "indexUnicodeTrigram データベース検索ベンチマーク 高速化テスト",
  "verifyAuthToken café naïve résumé 日本語メッセージ検索",
  "compactSegmentFooter effect_outbox_lane_ordering",
];

const FTS_QUERIES = [
  "authentication_token",
  "checkpoint_rollback",
  "ProviderCommitBatch",
  "incremental_vacuum",
  "データベース",
  "日本語メッセージ",
  "WebSocketReconnect",
  "effect_outbox",
];

const DEFERRED_WS =
  " \t\n\v\f\r\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";

// Exact apples-to-apples SQLite schema for the 5 benchmarked T3 Code tables:
// all 68 production SQLite indexes + FTS5 trigram & CJK tables + insert/update FTS5 triggers.
const SQLITE_BENCH_SCHEMA_SQL = `
CREATE TABLE orchestration_v2_projection_threads (
  thread_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  title TEXT NOT NULL,
  default_provider TEXT NOT NULL,
  runtime_mode TEXT NOT NULL,
  interaction_mode TEXT NOT NULL,
  active_provider_thread_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  archived_at TEXT,
  deleted_at TEXT,
  payload_json TEXT NOT NULL,
  provider_instance_id TEXT,
  fork_run_ids_json TEXT
);

CREATE TABLE orchestration_v2_projection_runs (
  run_id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  provider TEXT NOT NULL,
  provider_thread_id TEXT,
  status TEXT NOT NULL,
  requested_at TEXT NOT NULL,
  completed_at TEXT,
  payload_json TEXT NOT NULL,
  provider_instance_id TEXT,
  model_anchor INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE orchestration_v2_projection_turn_items (
  turn_item_id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  run_id TEXT,
  node_id TEXT,
  provider_thread_id TEXT,
  provider_turn_id TEXT,
  parent_item_id TEXT,
  ordinal INTEGER NOT NULL,
  type TEXT NOT NULL,
  status TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  inline_work_output INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE orchestration_v2_projection_messages (
  message_id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  run_id TEXT,
  node_id TEXT,
  role TEXT NOT NULL,
  streaming INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  search_text TEXT,
  cjk_bigrams TEXT
);

CREATE TABLE orchestration_v2_events (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL UNIQUE,
  command_id TEXT,
  thread_id TEXT NOT NULL,
  run_id TEXT,
  node_id TEXT,
  provider TEXT,
  raw_event_id TEXT,
  event_type TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  driver TEXT,
  provider_instance_id TEXT
);

CREATE INDEX orchestration_v2_events_command_idx ON orchestration_v2_events(command_id, sequence);
CREATE INDEX orchestration_v2_events_instance_sequence_idx ON orchestration_v2_events(provider_instance_id, sequence);
CREATE INDEX orchestration_v2_events_node_sequence_idx ON orchestration_v2_events(node_id, sequence);
CREATE INDEX orchestration_v2_events_raw_event_idx ON orchestration_v2_events(raw_event_id);
CREATE INDEX orchestration_v2_events_run_sequence_idx ON orchestration_v2_events(run_id, sequence);
CREATE INDEX orchestration_v2_events_thread_sequence_idx ON orchestration_v2_events(thread_id, sequence);
CREATE INDEX orchestration_v2_events_thread_type_sequence_idx ON orchestration_v2_events(thread_id, event_type, sequence);

CREATE INDEX orchestration_v2_projection_messages_deferred_command_idx
  ON orchestration_v2_projection_messages(thread_id, created_at, message_id)
  WHERE role = 'user' AND json_valid(payload_json) AND trim(json_extract(payload_json, '$.text'), '${DEFERRED_WS}') GLOB '/*';
CREATE INDEX orchestration_v2_projection_messages_delegated_task_idx
  ON orchestration_v2_projection_messages(thread_id, created_at, message_id)
  WHERE role = 'user' AND json_valid(payload_json) AND (
    json_extract(payload_json, '$.notification.source.kind') = 'monitor'
    OR json_extract(payload_json, '$.delegatedCompletion') IS NOT NULL
  );
CREATE INDEX orchestration_v2_projection_messages_latest_authored_idx
  ON orchestration_v2_projection_messages(thread_id, updated_at DESC, message_id DESC)
  WHERE role = 'user' AND json_valid(payload_json)
    AND json_extract(payload_json, '$.createdBy') = 'user'
    AND json_extract(payload_json, '$.scheduledTaskId') IS NULL;
CREATE INDEX orchestration_v2_projection_messages_latest_user_idx
  ON orchestration_v2_projection_messages(thread_id, updated_at DESC, message_id DESC)
  WHERE role = 'user';
CREATE INDEX orchestration_v2_projection_messages_node_idx ON orchestration_v2_projection_messages(node_id);
CREATE INDEX orchestration_v2_projection_messages_resuming_idx
  ON orchestration_v2_projection_messages(thread_id, updated_at DESC, message_id DESC)
  WHERE role = 'user' AND CASE WHEN json_valid(payload_json) THEN
    json_extract(payload_json, '$.createdBy') = 'user'
    OR (json_extract(payload_json, '$.createdBy') = 'agent'
      AND json_extract(payload_json, '$.creationSource') = 'mcp')
  END;
CREATE INDEX orchestration_v2_projection_messages_run_idx ON orchestration_v2_projection_messages(run_id);
CREATE INDEX orchestration_v2_projection_messages_thread_created_idx ON orchestration_v2_projection_messages(thread_id, created_at, message_id);

CREATE INDEX orchestration_v2_projection_runs_delegated_delivery_idx
  ON orchestration_v2_projection_runs(thread_id)
  WHERE CASE WHEN json_valid(payload_json) THEN json_type(payload_json, '$.delegatedCompletion.delivery') = 'object' ELSE 0 END;
CREATE INDEX orchestration_v2_projection_runs_delegated_task_idx
  ON orchestration_v2_projection_runs(thread_id, json_extract(payload_json, '$.delegatedTaskId'))
  WHERE json_valid(payload_json) AND json_extract(payload_json, '$.delegatedTaskId') IS NOT NULL;
CREATE INDEX orchestration_v2_projection_runs_fresh_context_idx
  ON orchestration_v2_projection_runs(thread_id, ordinal)
  WHERE json_valid(payload_json) AND json_extract(payload_json, '$.freshContext') = 1;
CREATE INDEX orchestration_v2_projection_runs_hidden_items_idx
  ON orchestration_v2_projection_runs(thread_id, status, run_id)
  WHERE status IN ('rolled_back', 'queued', 'cancelled');
CREATE INDEX orchestration_v2_projection_runs_last_executed_idx
  ON orchestration_v2_projection_runs(thread_id, (completed_at IS NULL) DESC, completed_at DESC, ordinal DESC, run_id DESC)
  WHERE status <> 'queued' AND NOT (status = 'cancelled' AND json_extract(payload_json, '$.startedAt') IS NULL);
CREATE INDEX orchestration_v2_projection_runs_model_anchor_idx
  ON orchestration_v2_projection_runs(thread_id, (completed_at IS NULL), completed_at, ordinal)
  WHERE status = 'completed' AND model_anchor = 1;
CREATE INDEX orchestration_v2_projection_runs_provider_thread_idx ON orchestration_v2_projection_runs(provider_thread_id);
CREATE INDEX orchestration_v2_projection_runs_recovery_idx
  ON orchestration_v2_projection_runs(status, thread_id)
  WHERE status IN ('queued', 'preparing', 'starting', 'running', 'waiting');
CREATE INDEX orchestration_v2_projection_runs_restart_continuation_idx
  ON orchestration_v2_projection_runs(thread_id, json_extract(payload_json, '$.restartContinuationOfRunId'), ordinal)
  WHERE json_valid(payload_json) AND json_extract(payload_json, '$.restartContinuationOfRunId') IS NOT NULL;
CREATE INDEX orchestration_v2_projection_runs_run_status_idx ON orchestration_v2_projection_runs(run_id, status);
CREATE INDEX orchestration_v2_projection_runs_scheduled_prompt_idx
  ON orchestration_v2_projection_runs(thread_id, json_extract(payload_json, '$.userMessageId'), ordinal)
  WHERE json_valid(payload_json) AND json_extract(payload_json, '$.userMessageId') GLOB 'scheduled-task-message:*';
CREATE INDEX orchestration_v2_projection_runs_started_idx
  ON orchestration_v2_projection_runs(thread_id, json_extract(payload_json, '$.startedAt'), ordinal)
  WHERE status = 'completed' AND json_valid(payload_json);
CREATE INDEX orchestration_v2_projection_runs_thread_instance_idx
  ON orchestration_v2_projection_runs(thread_id, provider_instance_id, (completed_at IS NULL) DESC, completed_at DESC, ordinal DESC, run_id DESC);
CREATE UNIQUE INDEX orchestration_v2_projection_runs_thread_ordinal_idx ON orchestration_v2_projection_runs(thread_id, ordinal);
CREATE INDEX orchestration_v2_projection_runs_thread_status_idx ON orchestration_v2_projection_runs(thread_id, status);
CREATE INDEX orchestration_v2_projection_runs_turn_start_idx
  ON orchestration_v2_projection_runs(thread_id, ordinal)
  WHERE status <> 'completed' OR (json_valid(payload_json) AND (
    json_extract(payload_json, '$.freshContext') = 1
    OR json_extract(payload_json, '$.restartCancelledBackgroundWork') IS NOT NULL
    OR json_extract(payload_json, '$.delegatedCompletion.disposition') = 'stopped'
    OR json_extract(payload_json, '$.delegatedCompletion.reopenedAfterStop') = 1
  ));

CREATE INDEX orchestration_v2_projection_threads_active_group_idx
  ON orchestration_v2_projection_threads(
    CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.group.id') END,
    updated_at, thread_id
  )
  WHERE deleted_at IS NULL AND archived_at IS NULL
    AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.group.id') END IS NOT NULL;
CREATE INDEX orchestration_v2_projection_threads_active_shell_idx
  ON orchestration_v2_projection_threads(
    updated_at, thread_id, project_id,
    CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.relationshipToParent') END,
    CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.parentThreadId') END,
    CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.rootThreadId') END,
    CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.sideChat') END,
    CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.workflowStep') END,
    CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.delegatedFrom.environmentId') END,
    CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.delegatedFrom.threadId') END,
    CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.delegatedFrom.title') END,
    CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.settledOverride') END,
    CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.settledAt') END,
    CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.pinnedAt') END,
    CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.pinOrderKey') END,
    CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.snoozedUntil') END,
    CASE WHEN json_valid(payload_json) THEN json_type(payload_json, '$.pullRequests[0]') END
  )
  WHERE deleted_at IS NULL AND archived_at IS NULL;
CREATE INDEX orchestration_v2_projection_threads_deleted_idx
  ON orchestration_v2_projection_threads(thread_id) WHERE deleted_at IS NOT NULL;
CREATE INDEX orchestration_v2_projection_threads_deleted_worktree_idx
  ON orchestration_v2_projection_threads(project_id)
  WHERE deleted_at IS NOT NULL AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.worktreePath') END IS NOT NULL;
CREATE INDEX orchestration_v2_projection_threads_guest_share_idx
  ON orchestration_v2_projection_threads(CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.guestShare.id') END)
  WHERE CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.guestShare.id') END IS NOT NULL;
CREATE INDEX orchestration_v2_projection_threads_issues_idx
  ON orchestration_v2_projection_threads(updated_at DESC, thread_id ASC)
  WHERE deleted_at IS NULL AND (CASE WHEN json_valid(payload_json) THEN json_type(payload_json, '$.issues[0]') END) IS NOT NULL;
CREATE INDEX orchestration_v2_projection_threads_limit_recovery_wake_idx
  ON orchestration_v2_projection_threads(
    CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.limitRecovery.resetAt') END,
    CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.snoozedUntil') END
  )
  WHERE deleted_at IS NULL AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.limitRecovery.autoResume') END = 1;
CREATE INDEX orchestration_v2_projection_threads_live_run_fork_idx
  ON orchestration_v2_projection_threads(CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.forkedFrom.threadId') END)
  WHERE deleted_at IS NULL AND (CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.forkedFrom.type') END) = 'run';
CREATE INDEX orchestration_v2_projection_threads_pending_handoff_idx
  ON orchestration_v2_projection_threads(updated_at, thread_id)
  WHERE deleted_at IS NULL AND archived_at IS NULL
    AND (CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.handoff.state') END) IN ('pending', 'departing');
CREATE INDEX orchestration_v2_projection_threads_project_settled_idx
  ON orchestration_v2_projection_threads(
    project_id, deleted_at, archived_at, thread_id,
    CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.relationshipToParent') END,
    CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.rootThreadId') END,
    CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.sideChat') END,
    CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.workflowStep') END,
    CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.delegatedFrom.environmentId') END,
    CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.delegatedFrom.threadId') END,
    CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.settledOverride') END,
    CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.settledAt') END
  );
CREATE INDEX orchestration_v2_projection_threads_project_updated_idx ON orchestration_v2_projection_threads(project_id, updated_at);
CREATE INDEX orchestration_v2_projection_threads_pull_request_watch_idx
  ON orchestration_v2_projection_threads(thread_id)
  WHERE deleted_at IS NULL AND archived_at IS NULL
    AND (instr(payload_json, '"watch"') > 0 OR instr(payload_json, char(92) || 'u00') > 0);
CREATE INDEX orchestration_v2_projection_threads_pull_requests_idx
  ON orchestration_v2_projection_threads(updated_at, thread_id, archived_at)
  WHERE deleted_at IS NULL AND (CASE WHEN json_valid(payload_json) THEN json_type(payload_json, '$.pullRequests[0]') END) IS NOT NULL;
CREATE INDEX orchestration_v2_projection_threads_root_thread_idx
  ON orchestration_v2_projection_threads(CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.rootThreadId') END);
CREATE INDEX orchestration_v2_projection_threads_subagent_result_idx
  ON orchestration_v2_projection_threads(thread_id, json_extract(payload_json, '$.lineage.parentThreadId'))
  WHERE CASE WHEN json_valid(payload_json) THEN
    json_extract(payload_json, '$.lineage.relationshipToParent') = 'subagent'
    AND json_extract(payload_json, '$.lineage.parentThreadId') IS NOT NULL
    AND json_extract(payload_json, '$.forkedFrom.type') = 'node'
    ELSE 0 END;
CREATE INDEX orchestration_v2_projection_threads_worktree_lookup_idx
  ON orchestration_v2_projection_threads(
    CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.worktreePath') END,
    project_id, thread_id, archived_at
  )
  WHERE deleted_at IS NULL AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.worktreePath') END IS NOT NULL;
CREATE INDEX orchestration_v2_projection_threads_worktree_path_idx
  ON orchestration_v2_projection_threads(CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.worktreePath') END);
CREATE INDEX orchestration_v2_projection_threads_worktree_path_key_idx
  ON orchestration_v2_projection_threads(
    CASE WHEN json_valid(payload_json)
      THEN lower(rtrim(replace(trim(json_extract(payload_json, '$.worktreePath')), char(92), '/'), '/'))
    END
  );

CREATE INDEX orchestration_v2_projection_turn_items_active_ordinal_idx
  ON orchestration_v2_projection_turn_items(thread_id, ordinal, turn_item_id)
  WHERE status IN ('pending', 'running', 'waiting');
CREATE INDEX orchestration_v2_projection_turn_items_active_run_idx
  ON orchestration_v2_projection_turn_items(thread_id, run_id)
  WHERE status IN ('pending', 'running', 'waiting');
CREATE INDEX orchestration_v2_projection_turn_items_conversation_idx
  ON orchestration_v2_projection_turn_items(thread_id, ordinal, type, run_id)
  WHERE type NOT IN ('command_execution', 'reasoning', 'file_change', 'file_search', 'web_search', 'dynamic_tool');
CREATE INDEX orchestration_v2_projection_turn_items_failed_error_idx
  ON orchestration_v2_projection_turn_items(thread_id, run_id, node_id, updated_at DESC, ordinal DESC, turn_item_id DESC)
  WHERE type = 'error' AND status = 'failed';
CREATE INDEX orchestration_v2_projection_turn_items_fold_run_idx
  ON orchestration_v2_projection_turn_items(run_id, ordinal, turn_item_id, thread_id, type, status, node_id, parent_item_id, inline_work_output)
  WHERE inline_work_output >= 0;
CREATE INDEX orchestration_v2_projection_turn_items_message_ordinal_idx
  ON orchestration_v2_projection_turn_items(thread_id, json_extract(payload_json, '$.messageId'), ordinal)
  WHERE type IN ('user_message', 'assistant_message') AND json_valid(payload_json);
CREATE INDEX orchestration_v2_projection_turn_items_node_ordinal_idx ON orchestration_v2_projection_turn_items(node_id, ordinal);
CREATE INDEX orchestration_v2_projection_turn_items_queued_input_idx
  ON orchestration_v2_projection_turn_items(run_id)
  WHERE type = 'user_message' AND json_valid(payload_json) AND json_extract(payload_json, '$.inputIntent') = 'queued_turn';
CREATE INDEX orchestration_v2_projection_turn_items_recovery_idx
  ON orchestration_v2_projection_turn_items(thread_id)
  WHERE type IN ('command_execution', 'dynamic_tool', 'subagent') AND status IN ('pending', 'running', 'waiting');
CREATE INDEX orchestration_v2_projection_turn_items_run_ordinal_idx ON orchestration_v2_projection_turn_items(run_id, ordinal);
CREATE INDEX orchestration_v2_projection_turn_items_shell_pending_idx
  ON orchestration_v2_projection_turn_items(thread_id, run_id)
  WHERE type IN ('command_execution', 'dynamic_tool', 'subagent') AND status NOT IN ('completed', 'interrupted', 'failed', 'cancelled');
CREATE INDEX orchestration_v2_projection_turn_items_stop_request_idx
  ON orchestration_v2_projection_turn_items(thread_id, run_id) WHERE type = 'run_interrupt_request';
CREATE INDEX orchestration_v2_projection_turn_items_thread_ordinal_idx ON orchestration_v2_projection_turn_items(thread_id, ordinal, turn_item_id);
CREATE INDEX orchestration_v2_projection_turn_items_thread_run_idx ON orchestration_v2_projection_turn_items(thread_id, run_id);
CREATE INDEX orchestration_v2_projection_turn_items_thread_type_idx ON orchestration_v2_projection_turn_items(thread_id, type, status);
CREATE INDEX orchestration_v2_projection_turn_items_usage_limit_idx
  ON orchestration_v2_projection_turn_items(thread_id)
  WHERE type = 'error' AND status = 'failed'
    AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.failure.class') = 'usage_limit' ELSE 0 END;
CREATE INDEX orchestration_v2_projection_turn_items_user_message_idx
  ON orchestration_v2_projection_turn_items(thread_id, ordinal, turn_item_id) WHERE type = 'user_message';
CREATE INDEX orchestration_v2_projection_turn_items_waiting_link_idx
  ON orchestration_v2_projection_turn_items(thread_id, updated_at DESC, turn_item_id DESC)
  WHERE type = 'link_request' AND status = 'waiting';
CREATE INDEX orchestration_v2_projection_turn_items_window_ordinal_idx
  ON orchestration_v2_projection_turn_items(thread_id, ordinal, turn_item_id, run_id, type, status, node_id, inline_work_output)
  WHERE inline_work_output >= 0;

CREATE VIRTUAL TABLE orchestration_v2_message_search USING fts5(
  text,
  tokenize = 'trigram remove_diacritics 1'
);

CREATE VIRTUAL TABLE orchestration_v2_message_cjk_search USING fts5(
  text,
  tokenize = 'unicode61'
);

CREATE TRIGGER orchestration_v2_message_search_insert
AFTER INSERT ON orchestration_v2_projection_messages
WHEN new.streaming = 0
BEGIN
  INSERT INTO orchestration_v2_message_search(rowid, text)
  VALUES (new.rowid, COALESCE(new.search_text, json_extract(new.payload_json, '$.text')));
  INSERT INTO orchestration_v2_message_cjk_search(rowid, text)
  VALUES (new.rowid, COALESCE(new.cjk_bigrams, ''));
END;

CREATE TRIGGER orchestration_v2_message_search_update
AFTER UPDATE ON orchestration_v2_projection_messages
WHEN old.streaming = 0 OR new.streaming = 0
BEGIN
  DELETE FROM orchestration_v2_message_search WHERE rowid = old.rowid;
  INSERT INTO orchestration_v2_message_search(rowid, text)
  VALUES (new.rowid, COALESCE(new.search_text, json_extract(new.payload_json, '$.text')));
  DELETE FROM orchestration_v2_message_cjk_search WHERE rowid = old.rowid;
  INSERT INTO orchestration_v2_message_cjk_search(rowid, text)
  VALUES (new.rowid, COALESCE(new.cjk_bigrams, ''));
END;
`;

const CJK_RUN_RE = /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff]+/gu;

function extractCjkBigrams(text: string): string | null {
  const tokens: Array<string> = [];
  for (const match of text.matchAll(CJK_RUN_RE)) {
    const chars = Array.from(match[0]);
    if (chars.length === 1) {
      tokens.push(chars[0]!);
    } else {
      for (let i = 0; i < chars.length - 1; i++) {
        tokens.push(`${chars[i]}${chars[i + 1]}`);
      }
    }
  }
  return tokens.length === 0 ? null : tokens.join(" ");
}

function makePayload(
  kind: string,
  id: string,
  idx: number,
  targetBytes: number,
): {
  readonly json: string;
  readonly text: string;
  readonly cjkBigrams: string | null;
} {
  const snippet = CODE_SNIPPETS[idx % CODE_SNIPPETS.length]!;
  const repeat = Math.max(1, Math.floor((targetBytes - 200) / (snippet.length + 24)));
  const body = Array.from({ length: repeat }, (_, j) => `[${j}] ${snippet} #${idx}`).join("\n");
  const text = `${snippet} id=${id} seq=${idx}\n${body}`;
  return {
    text,
    cjkBigrams: extractCjkBigrams(text),
    json: JSON.stringify({
      id,
      kind,
      text,
      createdBy: idx % 2 === 0 ? "user" : "assistant",
      model: "claude-sonnet-4",
      metadata: { idx, branch: `feat/bench-${idx % 40}`, status: "completed" },
    }),
  };
}

function percentile(sorted: ReadonlyArray<number>, p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx]!;
}

function stats(samples: ReadonlyArray<number>) {
  const sorted = [...samples].toSorted((a, b) => a - b);
  return {
    count: sorted.length,
    p50Ms: Number(percentile(sorted, 50).toFixed(3)),
    p95Ms: Number(percentile(sorted, 95).toFixed(3)),
    p99Ms: Number(percentile(sorted, 99).toFixed(3)),
    maxMs: Number((sorted.at(-1) ?? 0).toFixed(3)),
  };
}

function readProcRssMiB() {
  const status = NodeFS.readFileSync("/proc/self/status", "utf8");
  const rss = /^VmRSS:\s+(\d+)\s+kB/m.exec(status);
  const hwm = /^VmHWM:\s+(\d+)\s+kB/m.exec(status);
  return {
    rssMiB: rss ? Number((Number(rss[1]) / 1024).toFixed(1)) : 0,
    peakRssMiB: hwm ? Number((Number(hwm[1]) / 1024).toFixed(1)) : 0,
  };
}

function sqliteBytes(basePath: string): number {
  let total = 0;
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      total += NodeFS.statSync(`${basePath}${suffix}`).size;
    } catch {
      // Sidecar may not exist after TRUNCATE checkpoint.
    }
  }
  return total;
}

async function seedAll(dir: string) {
  const sqlitePath = NodePath.join(dir, "statev2.sqlite");
  const hpqlSqlPath = NodePath.join(dir, "statev2-sqlmode.hpqldb");
  const hpqlPurePath = NodePath.join(dir, "statev2-native.hpqldb");

  // 1. Seed SQLite (full 68-index production schema + FTS5 + triggers)
  const tSqlSchema0 = performance.now();
  const sdb = new NodeSqlite.DatabaseSync(sqlitePath);
  sdb.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
  sdb.exec(SQLITE_BENCH_SCHEMA_SQL);
  const sqliteSchemaInitMs = performance.now() - tSqlSchema0;

  const tSqlSeed0 = performance.now();
  sdb.exec("BEGIN");
  const insThread = sdb.prepare(
    `INSERT INTO orchestration_v2_projection_threads (
      thread_id, project_id, title, default_provider, runtime_mode,
      interaction_mode, created_at, updated_at, payload_json
    ) VALUES (?, ?, ?, 'codex', 'full-access', 'default', ?, ?, ?)`,
  );
  const insRun = sdb.prepare(
    `INSERT INTO orchestration_v2_projection_runs (
      run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json
    ) VALUES (?, ?, ?, 'codex', 'completed', ?, ?, ?)`,
  );
  const insItem = sdb.prepare(
    `INSERT INTO orchestration_v2_projection_turn_items (
      turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json
    ) VALUES (?, ?, ?, ?, 'tool_call', 'completed', ?, ?)`,
  );
  const insMsg = sdb.prepare(
    `INSERT INTO orchestration_v2_projection_messages (
      message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json, cjk_bigrams
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insEvt = sdb.prepare(
    `INSERT INTO orchestration_v2_events (
      event_id, thread_id, event_type, occurred_at, payload_json
    ) VALUES (?, ?, 'turn_item.updated', '2026-12-28T12:00:00.000Z', ?)`,
  );

  for (let t = 0; t < THREADS; t++) {
    const threadId = `thread-${String(t).padStart(4, "0")}`;
    const projId = `proj-${t % 12}`;
    const ts = `2026-12-${String(1 + (t % 28)).padStart(2, "0")}T${String(t % 24).padStart(2, "0")}:00:00.000Z`;
    insThread.run(
      threadId,
      projId,
      `Thread ${t}: ${CODE_SNIPPETS[t % CODE_SNIPPETS.length]}`,
      ts,
      ts,
      makePayload("thread", threadId, t, 1500).json,
    );
    for (let r = 0; r < RUNS_PER_THREAD; r++) {
      const runId = `${threadId}-run-${r}`;
      insRun.run(runId, threadId, r, ts, ts, makePayload("run", runId, t * 10 + r, 1000).json);
    }
    for (let i = 0; i < ITEMS_PER_THREAD; i++) {
      const itemId = `${threadId}-item-${i}`;
      const runId = `${threadId}-run-${i % RUNS_PER_THREAD}`;
      insItem.run(
        itemId,
        threadId,
        runId,
        i,
        ts,
        makePayload("turn_item", itemId, t * 50 + i, 3000).json,
      );
    }
    for (let m = 0; m < MESSAGES_PER_THREAD; m++) {
      const msgId = `${threadId}-msg-${m}`;
      const runId = `${threadId}-run-${m % RUNS_PER_THREAD}`;
      const role = m % 2 === 0 ? "user" : "assistant";
      const payload = makePayload("message", msgId, t * 30 + m, 2000);
      insMsg.run(msgId, threadId, runId, role, 0, ts, ts, payload.json, payload.cjkBigrams);
    }
    // One active streaming message per thread for the LLM streaming hot-path benchmark.
    const streamMsgId = `${threadId}-stream`;
    const streamPayload = makePayload("message", streamMsgId, t, 2000);
    insMsg.run(
      streamMsgId,
      threadId,
      `${threadId}-run-0`,
      "assistant",
      1,
      ts,
      ts,
      streamPayload.json,
      streamPayload.cjkBigrams,
    );
  }
  for (let e = 0; e < EVENTS_COUNT; e++) {
    const threadId = `thread-${String(e % THREADS).padStart(4, "0")}`;
    const eventId = `evt-${String(e).padStart(6, "0")}`;
    insEvt.run(eventId, threadId, makePayload("event", eventId, e, 1800).json);
  }
  sdb.exec("COMMIT; PRAGMA wal_checkpoint(TRUNCATE);");
  sdb.close();
  const sqliteSeedMs = performance.now() - tSqlSeed0;

  // 2. Build Arm 2 (HPQL SQLite-SQL compat mode) via direct importSqliteNativeAsync
  const hpqlMod = await NodeHpqlClient.loadHpqlEmbeddedModule();
  const tSqlModeSchema0 = performance.now();
  const schemaProbeSql = hpqlMod.Database.inMemory({ strictIndexes: false });
  schemaProbeSql.executeSqlBatch!(SQLITE_BENCH_SCHEMA_SQL);
  schemaProbeSql.close();
  const hpqlSqliteSchemaInitMs = performance.now() - tSqlModeSchema0;

  const tImportSql0 = performance.now();
  const hpqlSqlDb = hpqlMod.Database.open(hpqlSqlPath, {
    encryption: { mode: "none" },
    durability: "none",
    strictIndexes: false,
  });
  try {
    await hpqlSqlDb.importSqliteNativeAsync!(sqlitePath, { compact: true });
    await hpqlSqlDb.checkpointAsync();
  } finally {
    hpqlSqlDb.close();
  }
  const hpqlSqlSeedMs = performance.now() - tImportSql0;

  // 3. Build Arm 3 (Pure Exclusive Native HPQL: production 71-table HPQL_SCHEMA_BATCH)
  const tNativeSchema0 = performance.now();
  const schemaProbeNative = hpqlMod.Database.inMemory({ strictIndexes: true });
  schemaProbeNative.executeBatch(HPQL_SCHEMA_BATCH);
  schemaProbeNative.close();
  const hpqlNativeSchemaInitMs = performance.now() - tNativeSchema0;

  const migration = await Effect.runPromise(
    migrateSqliteToHpql(sqlitePath, hpqlPurePath).pipe(Effect.provide(NodeServices.layer)),
  );

  const sqliteSizeBytes = sqliteBytes(sqlitePath);
  const hpqlSqlBytes = NodeFS.statSync(hpqlSqlPath).size;
  const hpqlPureBytes = NodeFS.statSync(hpqlPurePath).size;

  console.log(
    JSON.stringify({
      phase: "seed",
      dataset: {
        threads: THREADS,
        runs: THREADS * RUNS_PER_THREAD,
        turnItems: THREADS * ITEMS_PER_THREAD,
        messages: THREADS * (MESSAGES_PER_THREAD + 1),
        events: EVENTS_COUNT,
        totalRows: migration.totalRows,
      },
      schemaInitMs: {
        sqlite5Tables68Indexes: Number(sqliteSchemaInitMs.toFixed(2)),
        hpqlSqliteCompat5Tables68Indexes: Number(hpqlSqliteSchemaInitMs.toFixed(2)),
        hpqlPure71TablesFullSchema: Number(hpqlNativeSchemaInitMs.toFixed(2)),
      },
      seedOrImportMs: {
        sqliteSeed: Number(sqliteSeedMs.toFixed(1)),
        hpqlSqliteImport: Number(hpqlSqlSeedMs.toFixed(1)),
        hpqlPureMigrate: Number(migration.durationMs.toFixed(1)),
      },
      initialDiskMiB: {
        sqlite: Number((sqliteSizeBytes / (1024 * 1024)).toFixed(2)),
        hpqlSqliteCompat: Number((hpqlSqlBytes / (1024 * 1024)).toFixed(2)),
        hpqlPure: Number((hpqlPureBytes / (1024 * 1024)).toFixed(2)),
        pureCompressionVsSqlite: Number((sqliteSizeBytes / hpqlPureBytes).toFixed(2)),
      },
    }),
  );
}

async function runSqliteArm(sqlitePath: string) {
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA busy_timeout = 5000`;
      yield* sql`PRAGMA synchronous = NORMAL`;
      yield* sql`PRAGMA temp_store = MEMORY`;

      yield* sql`SELECT thread_id FROM orchestration_v2_projection_threads LIMIT 1`.pipe(
        NodeSqliteClient.readOnly,
      );

      // 1. Point reads
      const ptSamples: Array<number> = [];
      const tPt0 = performance.now();
      for (let i = 0; i < POINT_READS; i++) {
        const tid = `thread-${String((i * 131) % THREADS).padStart(4, "0")}`;
        const t0 = performance.now();
        yield* sql`SELECT thread_id, title, updated_at, payload_json FROM orchestration_v2_projection_threads WHERE thread_id = ${tid}`.pipe(
          NodeSqliteClient.readOnly,
        );
        ptSamples.push(performance.now() - t0);
      }
      const ptTotalMs = performance.now() - tPt0;

      // 2. Sidebar project thread listing
      const covSamples: Array<number> = [];
      const tCov0 = performance.now();
      for (let i = 0; i < COVERING_READS; i++) {
        const projId = `proj-${i % 12}`;
        const t0 = performance.now();
        yield* sql`
          SELECT thread_id, title, updated_at, archived_at
          FROM orchestration_v2_projection_threads
          WHERE project_id = ${projId}
          ORDER BY updated_at DESC
          LIMIT 25
        `.pipe(NodeSqliteClient.readOnly);
        covSamples.push(performance.now() - t0);
      }
      const covTotalMs = performance.now() - tCov0;

      // 3a. Timeline window scans (metadata / covering index)
      const winCovSamples: Array<number> = [];
      const tWinCov0 = performance.now();
      for (let i = 0; i < WINDOW_SCANS; i++) {
        const tid = `thread-${String(i % THREADS).padStart(4, "0")}`;
        const t0 = performance.now();
        yield* sql`
          SELECT turn_item_id, ordinal, type, status, run_id, node_id
          FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${tid}
          ORDER BY ordinal DESC, turn_item_id DESC
          LIMIT 25
        `.pipe(NodeSqliteClient.readOnly);
        winCovSamples.push(performance.now() - t0);
      }
      const winCovTotalMs = performance.now() - tWinCov0;

      // 3b. Timeline window scans with full payload_json
      const winPaySamples: Array<number> = [];
      const tWinPay0 = performance.now();
      for (let i = 0; i < WINDOW_SCANS; i++) {
        const tid = `thread-${String(i % THREADS).padStart(4, "0")}`;
        const t0 = performance.now();
        yield* sql`
          SELECT turn_item_id, ordinal, type, status, payload_json
          FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${tid}
          ORDER BY ordinal DESC, turn_item_id DESC
          LIMIT 25
        `.pipe(NodeSqliteClient.readOnly);
        winPaySamples.push(performance.now() - t0);
      }
      const winPayTotalMs = performance.now() - tWinPay0;

      // 4a. FTS5 index-only search (candidate IDs)
      const ftsIdSamples: Array<number> = [];
      let ftsIdHits = 0;
      const tFtsId0 = performance.now();
      for (let i = 0; i < FTS_RUNS; i++) {
        const q = FTS_QUERIES[i % FTS_QUERIES.length]!;
        const isCjk = /[\u3040-\u9fff]/.test(q);
        const t0 = performance.now();
        const rows = isCjk
          ? yield* sql`
              SELECT rowid FROM orchestration_v2_message_cjk_search
              WHERE orchestration_v2_message_cjk_search MATCH ${`"${extractCjkBigrams(q) ?? q}"`}
              LIMIT 25
            `.pipe(NodeSqliteClient.readOnly)
          : yield* sql`
              SELECT rowid FROM orchestration_v2_message_search
              WHERE orchestration_v2_message_search MATCH ${`"${q}"`}
              LIMIT 25
            `.pipe(NodeSqliteClient.readOnly);
        ftsIdHits += rows.length;
        ftsIdSamples.push(performance.now() - t0);
      }
      const ftsIdTotalMs = performance.now() - tFtsId0;

      // 4b. FTS5 search + fetch (message_id, thread_id)
      const ftsRowSamples: Array<number> = [];
      let ftsRowHits = 0;
      const tFtsRow0 = performance.now();
      for (let i = 0; i < FTS_RUNS; i++) {
        const q = FTS_QUERIES[i % FTS_QUERIES.length]!;
        const isCjk = /[\u3040-\u9fff]/.test(q);
        const t0 = performance.now();
        const rows = isCjk
          ? yield* sql`
              SELECT m.message_id, m.thread_id
              FROM orchestration_v2_message_cjk_search s
              JOIN orchestration_v2_projection_messages m ON m.rowid = s.rowid
              WHERE orchestration_v2_message_cjk_search MATCH ${`"${extractCjkBigrams(q) ?? q}"`}
              LIMIT 25
            `.pipe(NodeSqliteClient.readOnly)
          : yield* sql`
              SELECT m.message_id, m.thread_id
              FROM orchestration_v2_message_search s
              JOIN orchestration_v2_projection_messages m ON m.rowid = s.rowid
              WHERE orchestration_v2_message_search MATCH ${`"${q}"`}
              LIMIT 25
            `.pipe(NodeSqliteClient.readOnly);
        ftsRowHits += rows.length;
        ftsRowSamples.push(performance.now() - t0);
      }
      const ftsRowTotalMs = performance.now() - tFtsRow0;

      const runMixed = Effect.fn("bench.sqliteRunMixed")(function* (
        prefix: string,
        streaming: boolean,
      ) {
        const writeSamples: Array<number> = [];
        const concReadSamples: Array<number> = [];
        let doneWriting = false;

        const tMixed0 = performance.now();
        const writer = Effect.gen(function* () {
          for (let b = 0; b < MIXED_WRITE_BATCHES; b++) {
            const tid = `thread-${String(b % THREADS).padStart(4, "0")}`;
            const payload = makePayload("turn_item_stream", `${tid}-s-${b}`, b, 8192);
            const msgId = streaming ? `${tid}-stream` : `${tid}-msg-${b % MESSAGES_PER_THREAD}`;
            const t0 = performance.now();
            yield* NodeSqliteClient.withAtomicBatches(sql, (batch) =>
              batch([
                sql`INSERT INTO orchestration_v2_events (event_id, thread_id, event_type, occurred_at, payload_json)
                      VALUES (${`${prefix}-evt-${b}-0`}, ${tid}, 'turn_item.updated', '2026-12-28T15:00:00.000Z', ${payload.json})`,
                sql`INSERT INTO orchestration_v2_events (event_id, thread_id, event_type, occurred_at, payload_json)
                      VALUES (${`${prefix}-evt-${b}-1`}, ${tid}, 'turn_item.updated', '2026-12-28T15:00:00.000Z', ${payload.json})`,
                sql`UPDATE orchestration_v2_projection_threads SET updated_at = '2026-12-28T15:00:00.000Z' WHERE thread_id = ${tid}`,
                sql`UPDATE orchestration_v2_projection_turn_items SET payload_json = ${payload.json}, updated_at = '2026-12-28T15:00:00.000Z'
                      WHERE turn_item_id = ${`${tid}-item-${b % ITEMS_PER_THREAD}`}`,
                sql`UPDATE orchestration_v2_projection_messages SET payload_json = ${payload.json}, cjk_bigrams = ${payload.cjkBigrams}, updated_at = '2026-12-28T15:00:00.000Z'
                      WHERE message_id = ${msgId}`,
              ]),
            );
            writeSamples.push(performance.now() - t0);
          }
          doneWriting = true;
        });

        const makeReader = Effect.fn("bench.sqliteReader")(function* (id: number) {
          let i = 0;
          while (!doneWriting) {
            const tid = `thread-${String((id * 37 + i) % THREADS).padStart(4, "0")}`;
            const t0 = performance.now();
            yield* sql`
                SELECT turn_item_id, ordinal, status
                FROM orchestration_v2_projection_turn_items
                WHERE thread_id = ${tid}
                ORDER BY ordinal DESC
                LIMIT 20
              `.pipe(NodeSqliteClient.readOnly);
            concReadSamples.push(performance.now() - t0);
            i += 1;
          }
        });

        yield* Effect.all(
          [writer, ...Array.from({ length: CONCURRENT_READERS }, (_, idx) => makeReader(idx))],
          { concurrency: "unbounded" },
        );
        return {
          totalMs: Number((performance.now() - tMixed0).toFixed(1)),
          writes: stats(writeSamples),
          concurrentReads: stats(concReadSamples),
        };
      });

      const streamingMixedWorkload = yield* runMixed("stream", true);
      const settledMixedWorkload = yield* runMixed("settled", false);

      const [eventCountRow] = yield* sql<{ readonly c: number }>`
        SELECT COUNT(*) AS c FROM orchestration_v2_events
      `;
      const mem = readProcRssMiB();
      const diskMiB = Number((sqliteBytes(sqlitePath) / (1024 * 1024)).toFixed(2));
      return {
        engine: "SQLite (node:sqlite, 6 workers, 68 prod indexes)",
        eventsAfter: Number(eventCountRow?.c ?? 0),
        ftsIdHits,
        ftsRowHits,
        pointReads: { totalMs: Number(ptTotalMs.toFixed(1)), ...stats(ptSamples) },
        coveringReads: { totalMs: Number(covTotalMs.toFixed(1)), ...stats(covSamples) },
        windowScansCovering: { totalMs: Number(winCovTotalMs.toFixed(1)), ...stats(winCovSamples) },
        windowScansPayload: { totalMs: Number(winPayTotalMs.toFixed(1)), ...stats(winPaySamples) },
        ftsSearchIds: { totalMs: Number(ftsIdTotalMs.toFixed(1)), ...stats(ftsIdSamples) },
        ftsSearchRows: { totalMs: Number(ftsRowTotalMs.toFixed(1)), ...stats(ftsRowSamples) },
        streamingMixedWorkload,
        settledMixedWorkload,
        diskMiB,
        ...mem,
      };
    }).pipe(
      Effect.provide(
        NodeSqliteClient.layer({ filename: sqlitePath, readerWorker: true, writerWorker: true }),
      ),
      Effect.scoped,
    ),
  );
  console.log(JSON.stringify(result));
}

async function runHpqlSqliteModeArm(hpqlPath: string) {
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const db = NodeHpqlClient.getHpqlDatabase(sql)!;

      yield* sql`SELECT thread_id FROM orchestration_v2_projection_threads LIMIT 1`.pipe(
        NodeHpqlClient.readOnly,
      );

      // 1. Point reads
      const ptSamples: Array<number> = [];
      const tPt0 = performance.now();
      for (let i = 0; i < POINT_READS; i++) {
        const tid = `thread-${String((i * 131) % THREADS).padStart(4, "0")}`;
        const t0 = performance.now();
        yield* sql`SELECT thread_id, title, updated_at, payload_json FROM orchestration_v2_projection_threads WHERE thread_id = ${tid}`.pipe(
          NodeHpqlClient.readOnly,
        );
        ptSamples.push(performance.now() - t0);
      }
      const ptTotalMs = performance.now() - tPt0;

      // 2. Sidebar project thread listing
      const covSamples: Array<number> = [];
      const tCov0 = performance.now();
      for (let i = 0; i < COVERING_READS; i++) {
        const projId = `proj-${i % 12}`;
        const t0 = performance.now();
        yield* sql`
          SELECT thread_id, title, updated_at, archived_at
          FROM orchestration_v2_projection_threads
          WHERE project_id = ${projId}
          ORDER BY updated_at DESC
          LIMIT 25
        `.pipe(NodeHpqlClient.readOnly);
        covSamples.push(performance.now() - t0);
      }
      const covTotalMs = performance.now() - tCov0;

      // 3a. Timeline window scans (metadata)
      const winCovSamples: Array<number> = [];
      const tWinCov0 = performance.now();
      for (let i = 0; i < WINDOW_SCANS; i++) {
        const tid = `thread-${String(i % THREADS).padStart(4, "0")}`;
        const t0 = performance.now();
        yield* sql`
          SELECT turn_item_id, ordinal, type, status, run_id, node_id
          FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${tid}
          ORDER BY ordinal DESC, turn_item_id DESC
          LIMIT 25
        `.pipe(NodeHpqlClient.readOnly);
        winCovSamples.push(performance.now() - t0);
      }
      const winCovTotalMs = performance.now() - tWinCov0;

      // 3b. Timeline window scans with full payload_json
      const winPaySamples: Array<number> = [];
      const tWinPay0 = performance.now();
      for (let i = 0; i < WINDOW_SCANS; i++) {
        const tid = `thread-${String(i % THREADS).padStart(4, "0")}`;
        const t0 = performance.now();
        yield* sql`
          SELECT turn_item_id, ordinal, type, status, payload_json
          FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${tid}
          ORDER BY ordinal DESC, turn_item_id DESC
          LIMIT 25
        `.pipe(NodeHpqlClient.readOnly);
        winPaySamples.push(performance.now() - t0);
      }
      const winPayTotalMs = performance.now() - tWinPay0;

      // 4a. SQLite-compat FTS5 index-only search
      const ftsIdSamples: Array<number> = [];
      let ftsIdHits = 0;
      const tFtsId0 = performance.now();
      for (let i = 0; i < FTS_RUNS; i++) {
        const q = FTS_QUERIES[i % FTS_QUERIES.length]!;
        const isCjk = /[\u3040-\u9fff]/.test(q);
        const t0 = performance.now();
        const rows = isCjk
          ? yield* sql`
              SELECT rowid FROM orchestration_v2_message_cjk_search
              WHERE orchestration_v2_message_cjk_search MATCH ${`"${extractCjkBigrams(q) ?? q}"`}
              LIMIT 25
            `.pipe(NodeHpqlClient.readOnly)
          : yield* sql`
              SELECT rowid FROM orchestration_v2_message_search
              WHERE orchestration_v2_message_search MATCH ${`"${q}"`}
              LIMIT 25
            `.pipe(NodeHpqlClient.readOnly);
        ftsIdHits += rows.length;
        ftsIdSamples.push(performance.now() - t0);
      }
      const ftsIdTotalMs = performance.now() - tFtsId0;

      // 4b. SQLite-compat FTS5 search + join (message_id, thread_id)
      const ftsRowSamples: Array<number> = [];
      let ftsRowHits = 0;
      const tFtsRow0 = performance.now();
      for (let i = 0; i < FTS_RUNS; i++) {
        const q = FTS_QUERIES[i % FTS_QUERIES.length]!;
        const isCjk = /[\u3040-\u9fff]/.test(q);
        const t0 = performance.now();
        const rows = isCjk
          ? yield* sql`
              SELECT m.message_id, m.thread_id
              FROM orchestration_v2_message_cjk_search s
              JOIN orchestration_v2_projection_messages m ON m.rowid = s.rowid
              WHERE orchestration_v2_message_cjk_search MATCH ${`"${extractCjkBigrams(q) ?? q}"`}
              LIMIT 25
            `.pipe(NodeHpqlClient.readOnly)
          : yield* sql`
              SELECT m.message_id, m.thread_id
              FROM orchestration_v2_message_search s
              JOIN orchestration_v2_projection_messages m ON m.rowid = s.rowid
              WHERE orchestration_v2_message_search MATCH ${`"${q}"`}
              LIMIT 25
            `.pipe(NodeHpqlClient.readOnly);
        ftsRowHits += rows.length;
        ftsRowSamples.push(performance.now() - t0);
      }
      const ftsRowTotalMs = performance.now() - tFtsRow0;

      const runMixed = Effect.fn("bench.hpqlSqlRunMixed")(function* (
        prefix: string,
        streaming: boolean,
      ) {
        const writeSamples: Array<number> = [];
        const concReadSamples: Array<number> = [];
        let doneWriting = false;

        const tMixed0 = performance.now();
        const writer = Effect.gen(function* () {
          for (let b = 0; b < MIXED_WRITE_BATCHES; b++) {
            const tid = `thread-${String(b % THREADS).padStart(4, "0")}`;
            const payload = makePayload("turn_item_stream", `${tid}-s-${b}`, b, 8192);
            const msgId = streaming ? `${tid}-stream` : `${tid}-msg-${b % MESSAGES_PER_THREAD}`;
            const t0 = performance.now();
            yield* NodeHpqlClient.withAtomicBatches(sql, (batch) =>
              batch([
                sql`INSERT INTO orchestration_v2_events (event_id, thread_id, event_type, occurred_at, payload_json)
                      VALUES (${`${prefix}-sql-evt-${b}-0`}, ${tid}, 'turn_item.updated', '2026-12-28T15:00:00.000Z', ${payload.json})`,
                sql`INSERT INTO orchestration_v2_events (event_id, thread_id, event_type, occurred_at, payload_json)
                      VALUES (${`${prefix}-sql-evt-${b}-1`}, ${tid}, 'turn_item.updated', '2026-12-28T15:00:00.000Z', ${payload.json})`,
                sql`UPDATE orchestration_v2_projection_threads SET updated_at = '2026-12-28T15:00:00.000Z' WHERE thread_id = ${tid}`,
                sql`UPDATE orchestration_v2_projection_turn_items SET payload_json = ${payload.json}, updated_at = '2026-12-28T15:00:00.000Z'
                      WHERE turn_item_id = ${`${tid}-item-${b % ITEMS_PER_THREAD}`}`,
                sql`UPDATE orchestration_v2_projection_messages SET payload_json = ${payload.json}, cjk_bigrams = ${payload.cjkBigrams}, updated_at = '2026-12-28T15:00:00.000Z'
                      WHERE message_id = ${msgId}`,
              ]),
            );
            writeSamples.push(performance.now() - t0);
          }
          doneWriting = true;
        });

        const makeReader = Effect.fn("bench.hpqlSqlReader")(function* (id: number) {
          let i = 0;
          while (!doneWriting) {
            const tid = `thread-${String((id * 37 + i) % THREADS).padStart(4, "0")}`;
            const t0 = performance.now();
            yield* sql`
                SELECT turn_item_id, ordinal, status
                FROM orchestration_v2_projection_turn_items
                WHERE thread_id = ${tid}
                ORDER BY ordinal DESC
                LIMIT 20
              `.pipe(NodeHpqlClient.readOnly);
            concReadSamples.push(performance.now() - t0);
            i += 1;
          }
        });

        yield* Effect.all(
          [writer, ...Array.from({ length: CONCURRENT_READERS }, (_, idx) => makeReader(idx))],
          { concurrency: "unbounded" },
        );
        return {
          totalMs: Number((performance.now() - tMixed0).toFixed(1)),
          writes: stats(writeSamples),
          concurrentReads: stats(concReadSamples),
        };
      });

      const streamingMixedWorkload = yield* runMixed("stream", true);
      const settledMixedWorkload = yield* runMixed("settled", false);

      const [eventCountRow] = yield* sql<{ readonly c: number }>`
        SELECT COUNT(*) AS c FROM orchestration_v2_events
      `;
      yield* Effect.promise(() => db.checkpointAsync());
      const mem = readProcRssMiB();
      const diskMiB = Number((NodeFS.statSync(hpqlPath).size / (1024 * 1024)).toFixed(2));
      return {
        engine: "HPQL SQLite-dialect (@hpql/embedded, PreparedSql, 68 prod indexes)",
        eventsAfter: Number(eventCountRow?.c ?? 0),
        ftsIdHits,
        ftsRowHits,
        pointReads: { totalMs: Number(ptTotalMs.toFixed(1)), ...stats(ptSamples) },
        coveringReads: { totalMs: Number(covTotalMs.toFixed(1)), ...stats(covSamples) },
        windowScansCovering: { totalMs: Number(winCovTotalMs.toFixed(1)), ...stats(winCovSamples) },
        windowScansPayload: { totalMs: Number(winPayTotalMs.toFixed(1)), ...stats(winPaySamples) },
        ftsSearchIds: { totalMs: Number(ftsIdTotalMs.toFixed(1)), ...stats(ftsIdSamples) },
        ftsSearchRows: { totalMs: Number(ftsRowTotalMs.toFixed(1)), ...stats(ftsRowSamples) },
        streamingMixedWorkload,
        settledMixedWorkload,
        diskMiB,
        ...mem,
      };
    }).pipe(
      Effect.provide(
        NodeHpqlClient.layer({
          filename: hpqlPath,
          dialect: "sqlite",
          cacheBytes: 16 * 1024 * 1024,
          readerWorker: true,
          writerWorker: true,
        }),
      ),
      Effect.scoped,
    ),
  );
  console.log(JSON.stringify(result));
}

async function runHpqlPureArm(hpqlPath: string) {
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const db = NodeHpqlClient.getHpqlDatabase(sql)!;

      yield* sql`GET orchestration_v2_projection_threads SCAN LIMIT 1 SELECT thread_id`.pipe(
        NodeHpqlClient.readOnly,
      );

      // 1. Point reads (native $1 PreparedStatement, PK_LOOKUP)
      const ptSamples: Array<number> = [];
      const tPt0 = performance.now();
      for (let i = 0; i < POINT_READS; i++) {
        const tid = `thread-${String((i * 131) % THREADS).padStart(4, "0")}`;
        const t0 = performance.now();
        yield* sql`
          GET orchestration_v2_projection_threads
          WHERE thread_id = ${tid}
          SELECT thread_id, title, updated_at, payload_json
        `.pipe(NodeHpqlClient.readOnly);
        ptSamples.push(performance.now() - t0);
      }
      const ptTotalMs = performance.now() - tPt0;

      // 2. Sidebar project thread listing (covering INCLUDE index — zero heap fetches)
      const covSamples: Array<number> = [];
      const tCov0 = performance.now();
      for (let i = 0; i < COVERING_READS; i++) {
        const projId = `proj-${i % 12}`;
        const t0 = performance.now();
        yield* sql`
          GET orchestration_v2_projection_threads
          WHERE project_id = ${projId}
          ORDER BY updated_at DESC
          LIMIT 25
          SELECT thread_id, title, updated_at, archived_at
        `.pipe(NodeHpqlClient.readOnly);
        covSamples.push(performance.now() - t0);
      }
      const covTotalMs = performance.now() - tCov0;

      // 3a. Timeline window scans (covering INCLUDE index + STREAM PAGE Desc — zero heap fetches)
      const winCovSamples: Array<number> = [];
      const tWinCov0 = performance.now();
      for (let i = 0; i < WINDOW_SCANS; i++) {
        const tid = `thread-${String(i % THREADS).padStart(4, "0")}`;
        const t0 = performance.now();
        yield* sql`
          GET orchestration_v2_projection_turn_items
          WHERE thread_id = ${tid}
          ORDER BY ordinal DESC, turn_item_id DESC
          LIMIT 25
          SELECT turn_item_id, ordinal, type, status, run_id, node_id
        `.pipe(NodeHpqlClient.readOnly);
        winCovSamples.push(performance.now() - t0);
      }
      const winCovTotalMs = performance.now() - tWinCov0;

      // 3b. Timeline window scans with full payload_json (STREAM PAGE Desc)
      const winPaySamples: Array<number> = [];
      const tWinPay0 = performance.now();
      for (let i = 0; i < WINDOW_SCANS; i++) {
        const tid = `thread-${String(i % THREADS).padStart(4, "0")}`;
        const t0 = performance.now();
        yield* sql`
          GET orchestration_v2_projection_turn_items
          WHERE thread_id = ${tid}
          ORDER BY ordinal DESC, turn_item_id DESC
          LIMIT 25
          SELECT turn_item_id, ordinal, type, status, payload_json
        `.pipe(NodeHpqlClient.readOnly);
        winPaySamples.push(performance.now() - t0);
      }
      const winPayTotalMs = performance.now() - tWinPay0;

      // 4a. Native FULLTEXT INDEX search (ranked PKs via ftsSearchAsync — zero shadow tables)
      const ftsIdSamples: Array<number> = [];
      let ftsIdHits = 0;
      const tFtsId0 = performance.now();
      for (let i = 0; i < FTS_RUNS; i++) {
        const q = FTS_QUERIES[i % FTS_QUERIES.length]!;
        const isCjk = /[\u3040-\u9fff]/.test(q);
        const t0 = performance.now();
        const hits = yield* Effect.promise(() =>
          db.ftsSearchAsync(
            "orchestration_v2_projection_messages",
            isCjk ? "ft_message_cjk" : "ft_message_trigram",
            q,
            { limit: 25, earlyStop: true },
          ),
        );
        ftsIdHits += hits.length;
        ftsIdSamples.push(performance.now() - t0);
      }
      const ftsIdTotalMs = performance.now() - tFtsId0;

      // 4b. Native FULLTEXT INDEX search + fetch (message_id, thread_id) via ftsSearchRowsAsync
      const ftsRowSamples: Array<number> = [];
      let ftsRowHits = 0;
      const tFtsRow0 = performance.now();
      for (let i = 0; i < FTS_RUNS; i++) {
        const q = FTS_QUERIES[i % FTS_QUERIES.length]!;
        const isCjk = /[\u3040-\u9fff]/.test(q);
        const t0 = performance.now();
        const res = yield* Effect.promise(() =>
          db.ftsSearchRowsAsync!(
            "orchestration_v2_projection_messages",
            isCjk ? "ft_message_cjk" : "ft_message_trigram",
            q,
            {
              limit: 25,
              earlyStop: true,
              selectCols: ["message_id", "thread_id"],
            },
          ),
        );
        ftsRowHits += res.rows.length;
        ftsRowSamples.push(performance.now() - t0);
      }
      const ftsRowTotalMs = performance.now() - tFtsRow0;

      const runMixed = Effect.fn("bench.hpqlPureRunMixed")(function* (
        prefix: string,
        streaming: boolean,
      ) {
        const writeSamples: Array<number> = [];
        const concReadSamples: Array<number> = [];
        let doneWriting = false;

        const tMixed0 = performance.now();
        const writer = Effect.gen(function* () {
          for (let b = 0; b < MIXED_WRITE_BATCHES; b++) {
            const tid = `thread-${String(b % THREADS).padStart(4, "0")}`;
            const payload = makePayload("turn_item_stream", `${tid}-s-${b}`, b, 8192);
            const msgId = streaming ? `${tid}-stream` : `${tid}-msg-${b % MESSAGES_PER_THREAD}`;
            const t0 = performance.now();
            yield* NodeHpqlClient.withAtomicBatches(sql, (batch) =>
              batch([
                sql`PUT orchestration_v2_events { event_id: ${`${prefix}-evt-${b}-0`}, thread_id: ${tid}, event_type: ${"turn_item.updated"}, occurred_at: ${"2026-12-28T15:00:00.000Z"}, payload_json: ${payload.json} }`,
                sql`PUT orchestration_v2_events { event_id: ${`${prefix}-evt-${b}-1`}, thread_id: ${tid}, event_type: ${"turn_item.updated"}, occurred_at: ${"2026-12-28T15:00:00.000Z"}, payload_json: ${payload.json} }`,
                sql`UPDATE orchestration_v2_projection_threads WHERE thread_id = ${tid} SET updated_at = ${"2026-12-28T15:00:00.000Z"}`,
                sql`UPDATE orchestration_v2_projection_turn_items WHERE turn_item_id = ${`${tid}-item-${b % ITEMS_PER_THREAD}`} SET payload_json = ${payload.json}, updated_at = ${"2026-12-28T15:00:00.000Z"}`,
                sql`UPDATE orchestration_v2_projection_messages WHERE message_id = ${msgId} SET payload_json = ${payload.json}, updated_at = ${"2026-12-28T15:00:00.000Z"}`,
              ]),
            );
            writeSamples.push(performance.now() - t0);
          }
          doneWriting = true;
        });

        const makeReader = Effect.fn("bench.hpqlPureReader")(function* (id: number) {
          let i = 0;
          while (!doneWriting) {
            const tid = `thread-${String((id * 37 + i) % THREADS).padStart(4, "0")}`;
            const t0 = performance.now();
            yield* sql`
                GET orchestration_v2_projection_turn_items
                WHERE thread_id = ${tid}
                ORDER BY ordinal DESC
                LIMIT 20
                SELECT turn_item_id, ordinal, status
              `.pipe(NodeHpqlClient.readOnly);
            concReadSamples.push(performance.now() - t0);
            i += 1;
          }
        });

        yield* Effect.all(
          [writer, ...Array.from({ length: CONCURRENT_READERS }, (_, idx) => makeReader(idx))],
          { concurrency: "unbounded" },
        );
        return {
          totalMs: Number((performance.now() - tMixed0).toFixed(1)),
          writes: stats(writeSamples),
          concurrentReads: stats(concReadSamples),
        };
      });

      const streamingMixedWorkload = yield* runMixed("stream", true);
      const settledMixedWorkload = yield* runMixed("settled", false);

      const [eventCountRow] = yield* sql<{ readonly c: number }>`
        GET orchestration_v2_events SCAN SELECT COUNT(*) AS c
      `;
      yield* Effect.promise(() => db.checkpointAsync());
      const mem = readProcRssMiB();
      const diskMiB = Number((NodeFS.statSync(hpqlPath).size / (1024 * 1024)).toFixed(2));
      return {
        engine: "Pure HPQL (@hpql/embedded, native $1 + covering INCLUDE + native FTS)",
        eventsAfter: Number(eventCountRow?.c ?? 0),
        ftsIdHits,
        ftsRowHits,
        pointReads: { totalMs: Number(ptTotalMs.toFixed(1)), ...stats(ptSamples) },
        coveringReads: { totalMs: Number(covTotalMs.toFixed(1)), ...stats(covSamples) },
        windowScansCovering: { totalMs: Number(winCovTotalMs.toFixed(1)), ...stats(winCovSamples) },
        windowScansPayload: { totalMs: Number(winPayTotalMs.toFixed(1)), ...stats(winPaySamples) },
        ftsSearchIds: { totalMs: Number(ftsIdTotalMs.toFixed(1)), ...stats(ftsIdSamples) },
        ftsSearchRows: { totalMs: Number(ftsRowTotalMs.toFixed(1)), ...stats(ftsRowSamples) },
        streamingMixedWorkload,
        settledMixedWorkload,
        diskMiB,
        ...mem,
      };
    }).pipe(
      Effect.provide(
        NodeHpqlClient.layer({
          filename: hpqlPath,
          dialect: "native",
          strictIndexes: true,
          cacheBytes: 16 * 1024 * 1024,
          readerWorker: true,
          writerWorker: true,
        }),
      ),
      Effect.scoped,
    ),
  );
  console.log(JSON.stringify(result));
}

const mode = process.argv[2] ?? "all";
const dir =
  process.argv[3] ?? NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-bench-pure-hpql-"));

if (mode === "seed") {
  await seedAll(dir);
} else if (mode === "sqlite") {
  await runSqliteArm(NodePath.join(dir, "statev2.sqlite"));
} else if (mode === "hpql-sql") {
  await runHpqlSqliteModeArm(NodePath.join(dir, "statev2-sqlmode.hpqldb"));
} else if (mode === "hpql-pure") {
  await runHpqlPureArm(NodePath.join(dir, "statev2-native.hpqldb"));
} else {
  const script = process.argv[1]!;
  const runChild = (childMode: string) => {
    const out = NodeChildProcess.execFileSync(process.execPath, [script, childMode, dir], {
      cwd: process.cwd(),
      env: process.env,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    });
    return JSON.parse(out.trim().split("\n").at(-1)!);
  };
  try {
    const seeded = runChild("seed");
    const sqlite = runChild("sqlite");
    const hpqlSqliteDialect = runChild("hpql-sql");
    const hpqlPure = runChild("hpql-pure");
    console.log(JSON.stringify({ seeded, sqlite, hpqlSqliteDialect, hpqlPure }, null, 2));
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
}
