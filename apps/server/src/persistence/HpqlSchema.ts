/**
 * Exclusive native HPQL schema for T3 Code Server (covering INCLUDE indexes,
 * strict-indexed composite/partial/expression indexes, generated search_body, and native FTS).
 */
import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerContextReferences";

const BOOTSTRAP_PREFIX_WHITESPACE =
  "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";

const DEFERRED_COMMAND_WHITESPACE =
  " \t\n\r\v\f\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";

const ESCAPED_ATTACHMENT_PROMPT = ATTACHMENT_ONLY_BOOTSTRAP_PROMPT.replaceAll("'", "''");

export const EXCLUDED_THREAD_PREDICATE = (alias: string) => `(
  ${alias}.deleted_at IS NOT NULL
  OR ${alias}.archived_at IS NOT NULL
  OR (
    json_valid(${alias}.payload_json) = 1
    AND (
      json_extract(${alias}.payload_json, '$.lineage.relationshipToParent') IS 'subagent'
      OR json_extract(${alias}.payload_json, '$.lineage.sideChat') IS 1
      OR json_extract(${alias}.payload_json, '$.lineage.sideChat') IS true
      OR json_extract(${alias}.payload_json, '$.lineage.workflowStep') IS 1
      OR json_extract(${alias}.payload_json, '$.lineage.workflowStep') IS true
      OR json_type(${alias}.payload_json, '$.delegatedFrom') IS 'object'
      OR json_extract(${alias}.payload_json, '$.handoff.state') IS 'departed'
    )
  )
)`;

const MODEL_ANCHOR_EXPR = `CASE WHEN json_valid(payload_json) = 1 THEN
  CASE WHEN json_extract(payload_json, '$.contextHandoffId') IS NOT NULL OR EXISTS (
    GET orchestration_v2_projection_turn_items AS item
    WHERE item.thread_id = orchestration_v2_projection_runs.thread_id
      AND item.type IN ('user_message', 'assistant_message')
      AND json_valid(item.payload_json) = 1
      AND json_extract(item.payload_json, '$.messageId') = json_extract(orchestration_v2_projection_runs.payload_json, '$.userMessageId')
      AND item.type = 'user_message'
      AND NOT (json_extract(item.payload_json, '$.inputIntent') IS 'queued_turn' AND item.status = 'pending')
      AND json_extract(item.payload_json, '$.messageId') NOT GLOB 'async-answer:*'
      AND (
        lower(trim(json_extract(item.payload_json, '$.text'), '${DEFERRED_COMMAND_WHITESPACE}')) <> '/compact'
        OR json_array_length(item.payload_json, '$.attachments') > 0
      )
    SELECT 1
  ) THEN 1 ELSE 0 END
ELSE 0 END`;

export const PURE_HPQL_SCHEMA_VERSION = 1;
export const PURE_HPQL_SCHEMA_NAME = "PureHpqlSchemaV1";

export const HPQL_SCHEMA_STATEMENTS: ReadonlyArray<string> = [
  `TABLE IF NOT EXISTS t3_schema_migrations {
    migration_id i64 PRIMARY KEY,
    created_at str DEFAULT CURRENT_TIMESTAMP,
    name str
  }`,

  `TABLE IF NOT EXISTS agent_feedback {
    id str PRIMARY KEY,
    thread_id str?,
    run_id str?,
    created_at str,
    kind str,
    subject str,
    expected str,
    actual str,
    workaround str,
    user_requested i64 DEFAULT 0,
    trace str?,
    source str,
    sent i64 DEFAULT 0,
    error_code str?,
    INDEX agent_feedback_problem_idx (subject, created_at),
    INDEX agent_feedback_run_idx (run_id, user_requested),
    INDEX agent_feedback_created_idx (created_at, id)
  }`,

  `TABLE IF NOT EXISTS auth_connect_devices {
    proof_key_thumbprint str PRIMARY KEY,
    client_json str?,
    approved_at str
  }`,

  `TABLE IF NOT EXISTS auth_pairing_links {
    id str PRIMARY KEY,
    credential str UNIQUE,
    method str,
    scopes str,
    subject str,
    label str?,
    created_at str,
    expires_at str,
    consumed_at str?,
    revoked_at str?,
    proof_key_thumbprint str?,
    requires_connect_approval i64 DEFAULT 0,
    requested_client_json str?,
    connect_denied i64 DEFAULT 0,
    INDEX idx_auth_pairing_links_active (revoked_at, consumed_at, expires_at),
    INDEX idx_auth_pairing_links_proof_key (proof_key_thumbprint, created_at DESC, id DESC) WHERE requires_connect_approval = 1
  }`,

  `TABLE IF NOT EXISTS auth_sessions {
    session_id str PRIMARY KEY,
    subject str,
    scopes str,
    method str,
    client_label str?,
    client_ip_address str?,
    client_user_agent str?,
    client_device_type str DEFAULT 'unknown',
    client_os str?,
    client_browser str?,
    issued_at str,
    expires_at str,
    last_connected_at str?,
    revoked_at str?,
    client_surface str?,
    client_app_version str?,
    proof_key_thumbprint str?,
    INDEX idx_auth_sessions_active (revoked_at, expires_at, issued_at) INCLUDE (session_id, subject, scopes)
  }`,

  `TABLE IF NOT EXISTS home_widgets {
    widget_id str PRIMARY KEY,
    title str,
    elements_json str,
    thread_id str?,
    created_at str,
    updated_at str
  }`,

  `TABLE IF NOT EXISTS issue_tracker_accounts {
    tracker str,
    account_id str,
    created_at str,
    PRIMARY KEY (tracker, account_id)
  }`,

  `TABLE IF NOT EXISTS issue_tracker_bindings {
    project_id str PRIMARY KEY,
    tracker str,
    scope str,
    updated_at str,
    additional_scopes str DEFAULT '[]',
    account_id str?,
    INDEX idx_issue_tracker_bindings_tracker_account (tracker, account_id)
  }`,

  `TABLE IF NOT EXISTS launch_notices {
    notice_key str PRIMARY KEY,
    caller_thread_id str,
    environment_id str?,
    thread_id str,
    project_id str,
    run_id str,
    link str?,
    expires_at str,
    INDEX idx_launch_notices_caller (caller_thread_id, expires_at),
    INDEX idx_launch_notices_expires (expires_at)
  }`,

  `TABLE IF NOT EXISTS layout_command_approvals {
    project_id str,
    kind str,
    command_hash str,
    approved_at str,
    PRIMARY KEY (project_id, kind)
  }`,

  `TABLE IF NOT EXISTS mcp_app_model_context {
    thread_id str,
    item_id str,
    server str,
    tool str,
    text str,
    updated_at str,
    PRIMARY KEY (thread_id, item_id)
  }`,

  `TABLE IF NOT EXISTS peer_environment_links {
    environment_id str PRIMARY KEY,
    secret_name str,
    label str,
    urls_json str,
    access str,
    linked_at str,
    expires_at str,
    last_reached_at str?,
    last_error str?,
    fenced i64 DEFAULT 0
  }`,

  `TABLE IF NOT EXISTS pending_settle_scripts {
    thread_id str PRIMARY KEY,
    settled_at str
  }`,

  `TABLE IF NOT EXISTS provider_auto_update_releases {
    installation str PRIMARY KEY,
    version str,
    install_at i64,
    attempts i64
  }`,

  `TABLE IF NOT EXISTS provider_session_runtime {
    thread_id str PRIMARY KEY,
    provider_name str,
    adapter_key str,
    runtime_mode str DEFAULT 'full-access',
    status str,
    last_seen_at str,
    resume_cursor_json str?,
    runtime_payload_json str?,
    provider_instance_id str?,
    INDEX idx_provider_session_runtime_instance (provider_instance_id),
    INDEX idx_provider_session_runtime_provider (provider_name),
    INDEX idx_provider_session_runtime_status (status)
  }`,

  `TABLE IF NOT EXISTS pull_request_files_viewed {
    provider str,
    host str,
    repository str,
    number i64,
    viewer str,
    path str,
    revision str?,
    viewed_at str,
    PRIMARY KEY (provider, host, repository, number, viewer, path)
  }`,

  `TABLE IF NOT EXISTS pull_request_review_guides {
    host str,
    repository str,
    number i64,
    guide_json str,
    PRIMARY KEY (host, repository, number)
  }`,

  `TABLE IF NOT EXISTS task_folders {
    root str PRIMARY KEY,
    real_root str,
    project_id str,
    project_root str,
    anchor str,
    project_path str,
    project_is_worktree i64,
    repositories_json str DEFAULT '[]',
    created_at str,
    base_branch str?,
    INDEX idx_task_folders_real_root (real_root),
    INDEX idx_task_folders_project (project_id)
  }`,

  `TABLE IF NOT EXISTS projection_projects {
    project_id str PRIMARY KEY,
    title str,
    workspace_root str,
    scripts_json str,
    created_at str,
    updated_at str,
    deleted_at str?,
    default_model_selection_json str?,
    default_thread_env_mode str?,
    favicon_path str?,
    auto_pull i64 DEFAULT 0,
    project_icon_json str?,
    pinned_at str?,
    archived_at str?,
    has_custom_title i64 DEFAULT 0,
    tracked_folders_json str DEFAULT '[]',
    INDEX idx_projection_projects_updated_at (updated_at),
    INDEX idx_projection_projects_workspace_root_deleted_at (workspace_root, deleted_at)
  }`,

  `TABLE IF NOT EXISTS orchestration_command_receipts {
    command_id str PRIMARY KEY,
    aggregate_kind str,
    aggregate_id str,
    accepted_at str,
    result_sequence i64,
    status str,
    error str?,
    command_type str DEFAULT 'legacy',
    INDEX idx_orch_command_receipts_aggregate (aggregate_kind, aggregate_id),
    INDEX orchestration_command_receipts_legacy_thread_idx (command_type) WHERE command_type = 'legacy' AND aggregate_kind = 'thread'
  }`,

  `TABLE IF NOT EXISTS orchestration_events {
    sequence i64 PRIMARY KEY AUTO_INCREMENT,
    event_id str UNIQUE,
    aggregate_kind str,
    stream_id str,
    stream_version i64,
    event_type str,
    occurred_at str,
    command_id str?,
    causation_event_id str?,
    correlation_id str?,
    actor_kind str,
    payload_json str,
    metadata_json str,
    application_event_version i64 DEFAULT 1,
    UNIQUE idx_orch_events_stream_version (aggregate_kind, stream_id, stream_version),
    INDEX idx_orch_events_command_id (command_id) WHERE command_id IS NOT NULL,
    INDEX idx_orchestration_events_agent_stream_sequence (stream_id, sequence) WHERE application_event_version = 2 AND aggregate_kind = 'thread',
    INDEX idx_orchestration_events_application_high_water (sequence) WHERE aggregate_kind = 'project' OR (application_event_version = 2 AND aggregate_kind = 'thread'),
    INDEX idx_orchestration_events_application_sequence (application_event_version, sequence),
    INDEX orchestration_events_v2_created_threads_idx (stream_id) WHERE application_event_version = 2 AND aggregate_kind = 'thread' AND event_type = 'thread.created',
    INDEX orchestration_events_v2_run_updated_idx (stream_id, sequence) WHERE application_event_version = 2 AND aggregate_kind = 'thread' AND event_type = 'run.updated'
  }`,

  `TABLE IF NOT EXISTS projection_threads {
    thread_id str PRIMARY KEY,
    project_id str,
    title str,
    branch str?,
    worktree_path str?,
    latest_turn_id str?,
    created_at str,
    updated_at str,
    deleted_at str?,
    runtime_mode str DEFAULT 'full-access',
    interaction_mode str DEFAULT 'default',
    model_selection_json str?,
    archived_at str?,
    latest_user_message_at str?,
    pending_approval_count i64 DEFAULT 0,
    pending_user_input_count i64 DEFAULT 0,
    has_actionable_proposed_plan i64 DEFAULT 0,
    settled_override str?,
    settled_at str?,
    snoozed_until str?,
    snoozed_at str?,
    title_regeneration_request_id str?,
    title_regeneration_started_at str?,
    pinned_at str?,
    pin_order_key str?,
    linked_pull_request_json str?,
    unsettled_at str?,
    branch_pull_request_json str?,
    active_order_key str?,
    title_state_json str?,
    auto_settle_disabled_at str?,
    INDEX idx_projection_threads_project_archived_at (project_id, archived_at),
    INDEX idx_projection_threads_project_deleted_created (project_id, deleted_at, created_at),
    INDEX idx_projection_threads_shell_active (deleted_at, archived_at, project_id, created_at, thread_id),
    INDEX idx_projection_threads_shell_archived (deleted_at, archived_at, project_id, thread_id)
  }`,

  `TABLE IF NOT EXISTS projection_thread_messages {
    message_id str PRIMARY KEY,
    thread_id str,
    turn_id str?,
    role str,
    text str,
    is_streaming i64,
    created_at str,
    updated_at str,
    attachments_json str?,
    context_json str?,
    INDEX idx_projection_thread_messages_thread_created_id (thread_id, created_at, message_id)
  }`,

  `TABLE IF NOT EXISTS projection_thread_pull_requests {
    thread_id str,
    host str,
    repository str,
    number i64,
    url str,
    source str,
    linked_at str,
    snapshot_json str?,
    stack_json str?,
    PRIMARY KEY (thread_id, host, repository, number),
    INDEX idx_projection_thread_pull_requests_pr (host, repository, number)
  }`,

  `TABLE IF NOT EXISTS projection_thread_sessions {
    thread_id str PRIMARY KEY,
    status str,
    provider_name str?,
    provider_session_id str?,
    provider_thread_id str?,
    active_turn_id str?,
    last_error str?,
    updated_at str,
    runtime_mode str DEFAULT 'full-access',
    provider_instance_id str?,
    INDEX idx_projection_thread_sessions_instance (provider_instance_id),
    INDEX idx_projection_thread_sessions_provider_session (provider_session_id)
  }`,

  `TABLE IF NOT EXISTS orchestration_v2_command_receipts {
    command_id str PRIMARY KEY,
    thread_id str,
    command_type str,
    accepted_at str,
    result_sequence i64,
    status str,
    error str?,
    INDEX orchestration_v2_command_receipts_thread_sequence_idx (thread_id, result_sequence)
  }`,

  `TABLE IF NOT EXISTS orchestration_v2_effect_outbox {
    effect_id str PRIMARY KEY,
    insert_seq i64 AUTO_INCREMENT,
    command_id str,
    thread_id str,
    effect_type str,
    payload_json str,
    status enum('pending', 'running', 'succeeded', 'failed', 'cancelled'),
    attempt_count i64 DEFAULT 0,
    available_at str,
    lease_owner str?,
    lease_expires_at str?,
    created_at str,
    updated_at str,
    completed_at str?,
    last_error str?,
    deleted_thread_cleanup i64 DEFAULT 0,
    INDEX orchestration_v2_effect_outbox_claim_idx (status, available_at, created_at, insert_seq, effect_id),
    INDEX orchestration_v2_effect_outbox_claim_live_idx (status, available_at, created_at, insert_seq, effect_id) WHERE status = 'pending' AND deleted_thread_cleanup = 0,
    INDEX orchestration_v2_effect_outbox_command_idx (command_id, effect_id),
    INDEX orchestration_v2_effect_outbox_prune_settled_idx (status, completed_at) WHERE status IN ('succeeded', 'cancelled'),
    INDEX orchestration_v2_effect_outbox_thread_status_idx (thread_id, status, effect_type, insert_seq)
  }`,

  `TABLE IF NOT EXISTS orchestration_v2_events {
    sequence i64 PRIMARY KEY AUTO_INCREMENT,
    event_id str UNIQUE,
    command_id str?,
    thread_id str,
    run_id str?,
    node_id str?,
    provider str?,
    raw_event_id str?,
    event_type str,
    occurred_at str,
    payload_json str,
    driver str?,
    provider_instance_id str?,
    INDEX orchestration_v2_events_command_idx (command_id, sequence),
    INDEX orchestration_v2_events_instance_sequence_idx (provider_instance_id, sequence),
    INDEX orchestration_v2_events_node_sequence_idx (node_id, sequence),
    INDEX orchestration_v2_events_raw_event_idx (raw_event_id),
    INDEX orchestration_v2_events_run_sequence_idx (run_id, sequence),
    INDEX orchestration_v2_events_thread_sequence_idx (thread_id, sequence),
    INDEX orchestration_v2_events_thread_type_sequence_idx (thread_id, event_type, sequence)
  }`,

  `TABLE IF NOT EXISTS orchestration_v2_legacy_imports {
    thread_id str PRIMARY KEY,
    source_updated_at str,
    shell_imported_at str,
    transcript_imported_at str?,
    imported_message_count i64 DEFAULT 0,
    last_error str?,
    INDEX orchestration_v2_legacy_imports_pending_transcript_idx (transcript_imported_at, shell_imported_at, thread_id)
  }`,

  `TABLE IF NOT EXISTS orchestration_v2_thread_launch_workflows {
    command_id str PRIMARY KEY,
    thread_id str,
    project_id str,
    status str,
    title str,
    worktree_path str?,
    branch str?,
    setup_committed i64 DEFAULT 0,
    thread_committed i64 DEFAULT 0,
    message_committed i64 DEFAULT 0,
    last_error str?,
    created_at str,
    updated_at str,
    INDEX orchestration_v2_thread_launch_workflows_thread_idx (thread_id)
  }`,

  `TABLE IF NOT EXISTS orchestration_v2_projection_metadata {
    projection_name str PRIMARY KEY,
    schema_version i64,
    last_sequence i64,
    updated_at str
  }`,

  `TABLE IF NOT EXISTS orchestration_v2_projection_threads {
    thread_id str PRIMARY KEY,
    project_id str,
    title str,
    default_provider str,
    runtime_mode str,
    interaction_mode str,
    active_provider_thread_id str?,
    created_at str,
    updated_at str,
    archived_at str?,
    deleted_at str?,
    payload_json str,
    provider_instance_id str?,
    fork_run_ids_json str?,
    last_sequence i64 DEFAULT 0,
    INDEX orchestration_v2_projection_threads_last_sequence_idx (last_sequence),
    INDEX orchestration_v2_projection_threads_project_updated_idx (project_id, updated_at) INCLUDE (thread_id, title, archived_at, deleted_at),
    INDEX orchestration_v2_projection_threads_pull_request_watch_idx (thread_id) WHERE deleted_at IS NULL AND archived_at IS NULL AND (instr(payload_json, '"watch"') > 0 OR instr(payload_json, char(92) || 'u00') > 0),
    INDEX orchestration_v2_projection_threads_active_shell_idx (updated_at, thread_id) INCLUDE (project_id, title, default_provider, runtime_mode, interaction_mode, active_provider_thread_id, created_at, provider_instance_id) WHERE deleted_at IS NULL AND archived_at IS NULL,
    INDEX orchestration_v2_projection_threads_project_settled_idx (project_id, deleted_at, archived_at, thread_id),
    INDEX orchestration_v2_projection_threads_deleted_worktree_idx (project_id) WHERE deleted_at IS NOT NULL AND (CASE WHEN json_valid(payload_json) = 1 THEN json_extract(payload_json, '$.worktreePath') END) IS NOT NULL,
    INDEX orchestration_v2_projection_threads_deleted_idx (thread_id) WHERE deleted_at IS NOT NULL,
    INDEX orchestration_v2_projection_threads_active_group_idx ((CASE WHEN json_valid(payload_json) = 1 THEN json_extract(payload_json, '$.group.id') END), updated_at, thread_id) WHERE deleted_at IS NULL AND archived_at IS NULL AND (CASE WHEN json_valid(payload_json) = 1 THEN json_extract(payload_json, '$.group.id') END) IS NOT NULL,
    INDEX orchestration_v2_projection_threads_guest_share_idx ((CASE WHEN json_valid(payload_json) = 1 THEN json_extract(payload_json, '$.guestShare.id') END)) WHERE (CASE WHEN json_valid(payload_json) = 1 THEN json_extract(payload_json, '$.guestShare.id') END) IS NOT NULL,
    INDEX orchestration_v2_projection_threads_issues_idx (updated_at DESC, thread_id ASC) WHERE deleted_at IS NULL AND (CASE WHEN json_valid(payload_json) = 1 THEN json_type(payload_json, '$.issues[0]') END) IS NOT NULL,
    INDEX orchestration_v2_projection_threads_limit_recovery_wake_idx ((CASE WHEN json_valid(payload_json) = 1 THEN json_extract(payload_json, '$.limitRecovery.resetAt') END), (CASE WHEN json_valid(payload_json) = 1 THEN json_extract(payload_json, '$.snoozedUntil') END)) WHERE deleted_at IS NULL AND (CASE WHEN json_valid(payload_json) = 1 THEN json_extract(payload_json, '$.limitRecovery.autoResume') END) = 1,
    INDEX orchestration_v2_projection_threads_live_run_fork_idx ((CASE WHEN json_valid(payload_json) = 1 THEN json_extract(payload_json, '$.forkedFrom.threadId') END)) WHERE deleted_at IS NULL AND (CASE WHEN json_valid(payload_json) = 1 THEN json_extract(payload_json, '$.forkedFrom.type') END) = 'run',
    INDEX orchestration_v2_projection_threads_pending_handoff_idx (updated_at, thread_id) WHERE deleted_at IS NULL AND archived_at IS NULL AND (CASE WHEN json_valid(payload_json) = 1 THEN json_extract(payload_json, '$.handoff.state') END) IN ('pending', 'departing'),
    INDEX orchestration_v2_projection_threads_pull_requests_idx (updated_at, thread_id) INCLUDE (archived_at) WHERE deleted_at IS NULL AND (CASE WHEN json_valid(payload_json) = 1 THEN json_type(payload_json, '$.pullRequests[0]') END) IS NOT NULL,
    INDEX orchestration_v2_projection_threads_root_thread_idx ((CASE WHEN json_valid(payload_json) = 1 THEN json_extract(payload_json, '$.lineage.rootThreadId') END)),
    INDEX orchestration_v2_projection_threads_subagent_result_idx (thread_id, (json_extract(payload_json, '$.lineage.parentThreadId'))) WHERE json_valid(payload_json) = 1 AND json_extract(payload_json, '$.lineage.relationshipToParent') = 'subagent' AND json_extract(payload_json, '$.lineage.parentThreadId') IS NOT NULL AND json_extract(payload_json, '$.forkedFrom.type') = 'node',
    INDEX orchestration_v2_projection_threads_worktree_lookup_idx ((CASE WHEN json_valid(payload_json) = 1 THEN json_extract(payload_json, '$.worktreePath') END), project_id, thread_id) INCLUDE (archived_at) WHERE deleted_at IS NULL AND (CASE WHEN json_valid(payload_json) = 1 THEN json_extract(payload_json, '$.worktreePath') END) IS NOT NULL,
    INDEX orchestration_v2_projection_threads_worktree_path_idx ((CASE WHEN json_valid(payload_json) = 1 THEN json_extract(payload_json, '$.worktreePath') END)) WHERE (CASE WHEN json_valid(payload_json) = 1 THEN json_extract(payload_json, '$.worktreePath') END) IS NOT NULL,
    INDEX orchestration_v2_projection_threads_worktree_path_key_idx ((CASE WHEN json_valid(payload_json) = 1 THEN lower(rtrim(replace(trim(json_extract(payload_json, '$.worktreePath')), char(92), '/'), '/')) END))
  }`,

  `TABLE IF NOT EXISTS orchestration_v2_projection_messages {
    message_id str PRIMARY KEY,
    thread_id str,
    run_id str?,
    node_id str?,
    role str,
    streaming i64,
    created_at str,
    updated_at str,
    payload_json str,
    search_text str?,
    cjk_bigrams str?,
    thread_excluded bool DEFAULT false,
    search_body str? GENERATED ALWAYS AS (
      CASE
        WHEN streaming = 0
          AND NOT thread_excluded
          AND json_valid(payload_json) = 1
          AND (
            role = 'assistant'
            OR (
              role = 'user'
              AND COALESCE(json_extract(payload_json, '$.createdBy'), 'user') = 'user'
            )
          )
          AND json_extract(payload_json, '$.text') IS NOT NULL
          AND CASE
            WHEN substr(json_extract(payload_json, '$.text'), 1, 11) = 'Ultrathink:' COLLATE NOCASE
              THEN ltrim(substr(json_extract(payload_json, '$.text'), 12), '${BOOTSTRAP_PREFIX_WHITESPACE}')
            ELSE json_extract(payload_json, '$.text')
          END COLLATE BINARY <> '${ESCAPED_ATTACHMENT_PROMPT}'
        THEN replace(replace(COALESCE(search_text, json_extract(payload_json, '$.text')), '’', ''''), '‘', '''')
        ELSE NULL
      END
    ) STORED,
    INDEX orchestration_v2_projection_messages_pk_thread_idx (message_id) INCLUDE (thread_id),
    INDEX orchestration_v2_projection_messages_thread_created_idx (thread_id, created_at, message_id),
    INDEX orchestration_v2_projection_messages_created_idx (created_at, message_id) INCLUDE (thread_id, role, streaming),
    INDEX orchestration_v2_projection_messages_run_idx (run_id),
    INDEX orchestration_v2_projection_messages_node_idx (node_id),
    INDEX orchestration_v2_projection_messages_latest_user_idx (thread_id, updated_at DESC, message_id DESC) WHERE role = 'user',
    INDEX orchestration_v2_projection_messages_latest_authored_idx (thread_id, updated_at DESC, message_id DESC) WHERE role = 'user' AND json_valid(payload_json) = 1 AND json_extract(payload_json, '$.createdBy') = 'user' AND json_extract(payload_json, '$.scheduledTaskId') IS NULL,
    INDEX orchestration_v2_projection_messages_deferred_command_idx (thread_id, created_at, message_id) WHERE role = 'user' AND json_valid(payload_json) = 1 AND trim(json_extract(payload_json, '$.text'), '${DEFERRED_COMMAND_WHITESPACE}') GLOB '/*',
    INDEX orchestration_v2_projection_messages_delegated_task_idx (thread_id, created_at, message_id) WHERE role = 'user' AND json_valid(payload_json) = 1 AND (json_extract(payload_json, '$.notification.source.kind') = 'monitor' OR json_extract(payload_json, '$.delegatedCompletion') IS NOT NULL),
    INDEX orchestration_v2_projection_messages_resuming_idx (thread_id, updated_at DESC, message_id DESC) WHERE role = 'user' AND json_valid(payload_json) = 1 AND (json_extract(payload_json, '$.createdBy') = 'user' OR (json_extract(payload_json, '$.createdBy') = 'agent' AND json_extract(payload_json, '$.creationSource') = 'mcp')),
    FULLTEXT INDEX ft_message_trigram (search_body WEIGHT 1) TOKENIZER trigram,
    FULLTEXT INDEX ft_message_cjk (search_body WEIGHT 1) TOKENIZER unicode_cjk
  }`,

  `TABLE IF NOT EXISTS orchestration_v2_projection_checkpoint_scopes {
    scope_id str PRIMARY KEY,
    thread_id str,
    run_id str?,
    node_id str,
    parent_scope_id str?,
    provider_thread_id str?,
    kind str,
    ordinal_within_parent i64,
    advances_app_run_count i64,
    created_at str,
    payload_json str,
    INDEX orchestration_v2_projection_checkpoint_scopes_parent_idx (parent_scope_id),
    INDEX orchestration_v2_projection_checkpoint_scopes_thread_idx (thread_id)
  }`,

  `TABLE IF NOT EXISTS orchestration_v2_projection_checkpoints {
    checkpoint_id str PRIMARY KEY,
    thread_id str,
    scope_id str,
    run_id str?,
    node_id str,
    parent_checkpoint_id str?,
    ordinal_within_scope i64,
    app_run_ordinal i64?,
    status str,
    captured_at str,
    payload_json str,
    UNIQUE orchestration_v2_projection_checkpoints_scope_ordinal_idx (scope_id, ordinal_within_scope),
    INDEX orchestration_v2_projection_checkpoints_thread_idx (thread_id),
    INDEX orchestration_v2_projection_checkpoints_parent_idx (parent_checkpoint_id),
    INDEX orchestration_v2_projection_checkpoints_run_idx (run_id),
    INDEX orchestration_v2_projection_checkpoints_node_idx (node_id),
    INDEX orchestration_v2_projection_checkpoints_baseline_idx (thread_id) WHERE run_id IS NULL AND ordinal_within_scope = 0 AND status = 'ready',
    INDEX orchestration_v2_projection_checkpoints_latest_ready_idx (thread_id, app_run_ordinal) WHERE status = 'ready' AND app_run_ordinal IS NOT NULL,
    INDEX orchestration_v2_projection_checkpoints_live_idx (thread_id) WHERE status IN ('pending', 'capturing')
  }`,

  `TABLE IF NOT EXISTS orchestration_v2_projection_context_handoffs {
    context_handoff_id str PRIMARY KEY,
    thread_id str,
    target_run_id str,
    to_provider_thread_id str,
    strategy str,
    status str,
    updated_at str,
    payload_json str,
    INDEX orchestration_v2_projection_context_handoffs_target_run_idx (target_run_id),
    INDEX orchestration_v2_projection_context_handoffs_thread_idx (thread_id),
    INDEX orchestration_v2_projection_context_handoffs_window_idx (thread_id, status, context_handoff_id) INCLUDE (target_run_id, to_provider_thread_id, strategy, updated_at)
  }`,

  `TABLE IF NOT EXISTS orchestration_v2_projection_context_transfers {
    context_transfer_id str PRIMARY KEY,
    source_thread_id str,
    target_thread_id str,
    target_run_id str?,
    type str,
    status str,
    source_provider str?,
    target_provider str?,
    updated_at str,
    payload_json str,
    source_provider_instance_id str?,
    target_provider_instance_id str?,
    INDEX orchestration_v2_projection_context_transfers_fork_idx (target_thread_id) WHERE type = 'fork',
    INDEX orchestration_v2_projection_context_transfers_pending_merge_back_idx (source_thread_id, target_thread_id) WHERE type = 'merge_back' AND status = 'pending',
    INDEX orchestration_v2_projection_context_transfers_source_thread_status_idx (source_thread_id, status),
    INDEX orchestration_v2_projection_context_transfers_subagent_result_idx (source_thread_id, target_thread_id) WHERE type = 'subagent_result',
    INDEX orchestration_v2_projection_context_transfers_target_run_idx (target_run_id),
    INDEX orchestration_v2_projection_context_transfers_target_thread_idx (target_thread_id, status)
  }`,

  `TABLE IF NOT EXISTS orchestration_v2_projection_nodes {
    node_id str PRIMARY KEY,
    thread_id str,
    run_id str?,
    parent_node_id str?,
    root_node_id str,
    kind str,
    status str,
    provider_thread_id str?,
    provider_turn_id str?,
    runtime_request_id str?,
    checkpoint_scope_id str?,
    started_at str?,
    completed_at str?,
    payload_json str,
    INDEX orchestration_v2_projection_nodes_thread_run_idx (thread_id, run_id),
    INDEX orchestration_v2_projection_nodes_live_idx (thread_id) WHERE status IN ('pending', 'starting', 'running', 'waiting'),
    INDEX orchestration_v2_projection_nodes_root_idx (node_id, root_node_id) WHERE root_node_id IS NOT NULL,
    INDEX orchestration_v2_projection_nodes_settled_leaf_idx (thread_id) WHERE kind IN ('tool_call', 'assistant_message', 'reasoning') AND status IN ('completed', 'interrupted', 'failed', 'cancelled', 'rolled_back') AND run_id IS NOT NULL
  }`,

  `TABLE IF NOT EXISTS orchestration_v2_projection_plans {
    plan_id str PRIMARY KEY,
    thread_id str,
    run_id str?,
    node_id str,
    kind str,
    status str,
    payload_json str,
    INDEX orchestration_v2_projection_plans_run_idx (run_id),
    INDEX orchestration_v2_projection_plans_thread_idx (thread_id)
  }`,

  `TABLE IF NOT EXISTS orchestration_v2_projection_provider_session_bindings {
    provider_session_id str,
    thread_id str,
    PRIMARY KEY (provider_session_id, thread_id),
    INDEX orchestration_v2_projection_provider_session_bindings_thread_idx (thread_id)
  }`,

  `TABLE IF NOT EXISTS orchestration_v2_projection_provider_sessions {
    provider_session_id str PRIMARY KEY,
    thread_id str?,
    provider str,
    status str,
    model str?,
    updated_at str,
    payload_json str,
    driver str?,
    provider_instance_id str?,
    INDEX orchestration_v2_projection_provider_sessions_instance_status_idx (provider_instance_id, status),
    INDEX orchestration_v2_projection_provider_sessions_provider_status_idx (provider, status),
    INDEX orchestration_v2_projection_provider_sessions_thread_idx (thread_id),
    INDEX orchestration_v2_projection_provider_sessions_active_idx (provider_session_id) WHERE status <> 'stopped'
  }`,

  `TABLE IF NOT EXISTS orchestration_v2_projection_provider_threads {
    provider_thread_id str PRIMARY KEY,
    thread_id str?,
    owner_node_id str?,
    provider str,
    provider_session_id str?,
    status str,
    first_run_ordinal i64?,
    last_run_ordinal i64?,
    updated_at str,
    payload_json str,
    driver str?,
    provider_instance_id str?,
    INDEX orchestration_v2_projection_provider_threads_instance_status_idx (provider_instance_id, status),
    INDEX orchestration_v2_projection_provider_threads_owner_idx (owner_node_id),
    INDEX orchestration_v2_projection_provider_threads_session_idx (provider_session_id, provider_thread_id),
    INDEX orchestration_v2_projection_provider_threads_thread_idx (thread_id),
    INDEX orchestration_v2_projection_provider_threads_native_id_idx (driver, provider_instance_id, (CASE WHEN json_valid(payload_json) = 1 THEN json_extract(payload_json, '$.nativeThreadRef.nativeId') END), thread_id) WHERE (CASE WHEN json_valid(payload_json) = 1 THEN json_extract(payload_json, '$.nativeThreadRef.nativeId') END) IS NOT NULL,
    INDEX orchestration_v2_projection_provider_threads_active_idx (provider_thread_id) WHERE status = 'active',
    INDEX orchestration_v2_projection_provider_threads_pending_tasks_idx (thread_id) WHERE json_valid(payload_json) = 1 AND json_array_length(payload_json, '$.pendingBackgroundTasks') > 0
  }`,

  `TABLE IF NOT EXISTS orchestration_v2_projection_provider_turns {
    provider_turn_id str PRIMARY KEY,
    thread_id str,
    provider_thread_id str,
    node_id str,
    run_attempt_id str?,
    ordinal i64,
    status str,
    started_at str?,
    completed_at str?,
    payload_json str,
    UNIQUE orchestration_v2_projection_provider_turns_thread_ordinal_idx (provider_thread_id, ordinal),
    INDEX orchestration_v2_projection_provider_turns_attempt_idx (run_attempt_id),
    INDEX orchestration_v2_projection_provider_turns_live_idx (thread_id, node_id) WHERE status IN ('starting', 'running', 'waiting'),
    INDEX orchestration_v2_projection_provider_turns_node_idx (node_id),
    INDEX orchestration_v2_projection_provider_turns_thread_idx (thread_id),
    INDEX orchestration_v2_projection_provider_turns_usage_idx (provider_thread_id, (CASE WHEN lower(json_extract(payload_json, '$.tokenUsage.updatedAt')) = 'now' THEN NULL ELSE julianday(json_extract(payload_json, '$.tokenUsage.updatedAt')) END) DESC, ordinal) WHERE json_extract(payload_json, '$.tokenUsage') IS NOT NULL,
    INDEX orchestration_v2_provider_turns_codex_native_id_idx ((json_extract(payload_json, '$.nativeTurnRef.nativeId'))) WHERE json_extract(payload_json, '$.nativeTurnRef.driver') = 'codex'
  }`,

  `TABLE IF NOT EXISTS orchestration_v2_projection_run_attempts {
    attempt_id str PRIMARY KEY,
    thread_id str,
    run_id str,
    attempt_ordinal i64,
    root_node_id str,
    provider str,
    provider_thread_id str,
    provider_turn_id str?,
    status str,
    payload_json str,
    provider_instance_id str?,
    UNIQUE orchestration_v2_projection_run_attempts_run_ordinal_idx (run_id, attempt_ordinal),
    INDEX orchestration_v2_projection_run_attempts_thread_idx (thread_id, run_id),
    INDEX orchestration_v2_projection_run_attempts_live_idx (thread_id, root_node_id) WHERE status IN ('pending', 'starting', 'running', 'waiting'),
    INDEX orchestration_v2_projection_run_attempts_root_latest_idx (run_id, root_node_id, attempt_ordinal DESC) INCLUDE (attempt_id, status),
    INDEX orchestration_v2_projection_run_attempts_superseded_idx (thread_id, run_id, root_node_id) WHERE status = 'superseded'
  }`,

  `TABLE IF NOT EXISTS orchestration_v2_projection_runs {
    run_id str PRIMARY KEY,
    thread_id str,
    ordinal i64,
    provider str,
    provider_thread_id str?,
    status str,
    requested_at str,
    completed_at str?,
    payload_json str,
    provider_instance_id str?,
    model_anchor i64 DEFAULT 0,
    UNIQUE orchestration_v2_projection_runs_thread_ordinal_idx (thread_id, ordinal),
    INDEX orchestration_v2_projection_runs_thread_status_idx (thread_id, status) INCLUDE (ordinal, provider, completed_at),
    INDEX orchestration_v2_projection_runs_run_status_idx (run_id, status),
    INDEX orchestration_v2_projection_runs_provider_thread_idx (provider_thread_id),
    INDEX orchestration_v2_projection_runs_recovery_idx (status, thread_id) WHERE status IN ('queued', 'preparing', 'starting', 'running', 'waiting'),
    INDEX orchestration_v2_projection_runs_hidden_items_idx (thread_id, status, run_id) WHERE status IN ('rolled_back', 'queued', 'cancelled'),
    INDEX orchestration_v2_projection_runs_model_anchor_idx (thread_id, (completed_at IS NULL), completed_at, ordinal) WHERE status = 'completed' AND model_anchor = 1,
    INDEX orchestration_v2_projection_runs_last_executed_idx (thread_id, (completed_at IS NULL) DESC, completed_at DESC, ordinal DESC, run_id DESC) WHERE status <> 'queued' AND NOT (status = 'cancelled' AND json_extract(payload_json, '$.startedAt') IS NULL),
    INDEX orchestration_v2_projection_runs_thread_instance_idx (thread_id, provider_instance_id, (completed_at IS NULL) DESC, completed_at DESC, ordinal DESC, run_id DESC),
    INDEX orchestration_v2_projection_runs_delegated_delivery_idx (thread_id) WHERE json_valid(payload_json) = 1 AND json_type(payload_json, '$.delegatedCompletion.delivery') = 'object',
    INDEX orchestration_v2_projection_runs_delegated_task_idx (thread_id, (json_extract(payload_json, '$.delegatedTaskId'))) WHERE json_valid(payload_json) = 1 AND json_extract(payload_json, '$.delegatedTaskId') IS NOT NULL,
    INDEX orchestration_v2_projection_runs_fresh_context_idx (thread_id, ordinal) WHERE json_valid(payload_json) = 1 AND json_extract(payload_json, '$.freshContext') = 1,
    INDEX orchestration_v2_projection_runs_restart_continuation_idx (thread_id, (json_extract(payload_json, '$.restartContinuationOfRunId')), ordinal) WHERE json_valid(payload_json) = 1 AND json_extract(payload_json, '$.restartContinuationOfRunId') IS NOT NULL,
    INDEX orchestration_v2_projection_runs_scheduled_prompt_idx (thread_id, (json_extract(payload_json, '$.userMessageId')), ordinal) WHERE json_valid(payload_json) = 1 AND json_extract(payload_json, '$.userMessageId') GLOB 'scheduled-task-message:*',
    INDEX orchestration_v2_projection_runs_started_idx (thread_id, (json_extract(payload_json, '$.startedAt')), ordinal) WHERE status = 'completed' AND json_valid(payload_json) = 1,
    INDEX orchestration_v2_projection_runs_turn_start_idx (thread_id, ordinal) WHERE status <> 'completed' OR (json_valid(payload_json) = 1 AND (json_extract(payload_json, '$.freshContext') = 1 OR json_extract(payload_json, '$.restartCancelledBackgroundWork') IS NOT NULL OR json_extract(payload_json, '$.delegatedCompletion.disposition') = 'stopped' OR json_extract(payload_json, '$.delegatedCompletion.reopenedAfterStop') = 1))
  }`,

  `TABLE IF NOT EXISTS orchestration_v2_projection_runtime_requests {
    runtime_request_id str PRIMARY KEY,
    thread_id str,
    node_id str,
    provider_turn_id str?,
    kind str,
    status str,
    created_at str,
    resolved_at str?,
    payload_json str,
    INDEX orchestration_v2_projection_requests_recovery_idx (thread_id) WHERE status = 'pending',
    INDEX orchestration_v2_projection_runtime_requests_provider_turn_idx (provider_turn_id),
    INDEX orchestration_v2_projection_runtime_requests_thread_status_idx (thread_id, status)
  }`,

  `TABLE IF NOT EXISTS orchestration_v2_projection_subagents {
    subagent_id str PRIMARY KEY,
    thread_id str,
    run_id str?,
    parent_node_id str,
    provider str,
    provider_thread_id str?,
    child_thread_id str?,
    origin str,
    status str,
    started_at str?,
    completed_at str?,
    updated_at str,
    payload_json str,
    driver str?,
    provider_instance_id str?,
    completion_delivery_state str?,
    INDEX orchestration_v2_projection_subagents_child_thread_idx (child_thread_id),
    INDEX orchestration_v2_projection_subagents_id_thread_idx (subagent_id, thread_id),
    INDEX orchestration_v2_projection_subagents_parent_node_idx (parent_node_id),
    INDEX orchestration_v2_projection_subagents_provider_thread_idx (provider_thread_id, thread_id),
    INDEX orchestration_v2_projection_subagents_routable_idx (thread_id, subagent_id) WHERE origin = 'provider_native' AND status = 'completed',
    INDEX orchestration_v2_projection_subagents_running_native_idx (thread_id) WHERE origin = 'provider_native' AND status = 'running',
    INDEX orchestration_v2_projection_subagents_live_native_idx (thread_id) WHERE origin = 'provider_native' AND status IN ('pending', 'running', 'waiting'),
    INDEX orchestration_v2_projection_subagents_settled_idx (thread_id, status, completion_delivery_state, run_id),
    INDEX orchestration_v2_projection_subagents_thread_idx (thread_id, started_at, subagent_id),
    INDEX orchestration_v2_projection_subagents_remote_idx ((json_type(payload_json, '$.result') = 'null' OR (json_extract(payload_json, '$.status') IN ('cancelled', 'interrupted') AND json_type(payload_json, '$.remoteChild.stoppedThere') IS NOT 'true') OR json_type(payload_json, '$.remoteChild.stoppedThere') = 'false'), thread_id) WHERE origin = 'app_owned' AND child_thread_id IS NULL AND json_valid(payload_json) = 1 AND json_type(payload_json, '$.remoteChild') = 'object',
    INDEX orchestration_v2_projection_subagents_remote_result_idx (thread_id, (json_extract(payload_json, '$.remoteResultRunId')), (json_extract(payload_json, '$.completionDelivery.sharedRemoteResult'))) WHERE json_valid(payload_json) = 1 AND json_extract(payload_json, '$.remoteResultRunId') IS NOT NULL
  }`,

  `TABLE IF NOT EXISTS orchestration_v2_projection_thread_item_counts {
    thread_id str PRIMARY KEY,
    item_count i64
  }`,

  `TABLE IF NOT EXISTS orchestration_v2_projection_turn_item_counts {
    thread_id str,
    run_key str,
    item_count i64,
    PRIMARY KEY (thread_id, run_key),
    INDEX orchestration_v2_projection_turn_item_counts_thread_idx (thread_id, run_key) INCLUDE (item_count)
  }`,

  `TABLE IF NOT EXISTS orchestration_v2_projection_turn_item_ordinal_buckets {
    thread_id str,
    level i64,
    bucket i64,
    item_count i64,
    PRIMARY KEY (thread_id, level, bucket)
  }`,

  `TABLE IF NOT EXISTS orchestration_v2_projection_turn_items {
    turn_item_id str PRIMARY KEY,
    thread_id str,
    run_id str?,
    node_id str?,
    provider_thread_id str?,
    provider_turn_id str?,
    parent_item_id str?,
    ordinal i64,
    type str,
    status str,
    updated_at str,
    payload_json str,
    inline_work_output i64 DEFAULT 0,
    INDEX orchestration_v2_projection_turn_items_thread_ordinal_idx (thread_id, ordinal, turn_item_id) INCLUDE (run_id, type, status, node_id, inline_work_output),
    INDEX orchestration_v2_projection_turn_items_window_ordinal_idx (thread_id, ordinal, turn_item_id) INCLUDE (run_id, type, status, node_id, inline_work_output) WHERE inline_work_output >= 0,
    INDEX orchestration_v2_projection_turn_items_fold_run_idx (run_id, ordinal, turn_item_id) INCLUDE (thread_id, type, status, node_id, parent_item_id, inline_work_output) WHERE inline_work_output >= 0,
    INDEX orchestration_v2_projection_turn_items_run_ordinal_idx (run_id, ordinal),
    INDEX orchestration_v2_projection_turn_items_node_ordinal_idx (node_id, ordinal),
    INDEX orchestration_v2_projection_turn_items_thread_run_idx (thread_id, run_id),
    INDEX orchestration_v2_projection_turn_items_thread_type_idx (thread_id, type, status),
    INDEX orchestration_v2_projection_turn_items_active_ordinal_idx (thread_id, ordinal, turn_item_id) WHERE status IN ('pending', 'running', 'waiting'),
    INDEX orchestration_v2_projection_turn_items_active_run_idx (thread_id, run_id) WHERE status IN ('pending', 'running', 'waiting'),
    INDEX orchestration_v2_projection_turn_items_conversation_idx (thread_id, ordinal) INCLUDE (type, run_id) WHERE type NOT IN ('command_execution', 'reasoning', 'file_change', 'file_search', 'web_search', 'dynamic_tool'),
    INDEX orchestration_v2_projection_turn_items_failed_error_idx (thread_id, run_id, node_id, updated_at DESC, ordinal DESC, turn_item_id DESC) WHERE type = 'error' AND status = 'failed',
    INDEX orchestration_v2_projection_turn_items_message_ordinal_idx (thread_id, (json_extract(payload_json, '$.messageId')), ordinal) WHERE type IN ('user_message', 'assistant_message') AND json_valid(payload_json) = 1,
    INDEX orchestration_v2_projection_turn_items_queued_input_idx (run_id) WHERE type = 'user_message' AND json_valid(payload_json) = 1 AND json_extract(payload_json, '$.inputIntent') = 'queued_turn',
    INDEX orchestration_v2_projection_turn_items_recovery_idx (thread_id) WHERE type IN ('command_execution', 'dynamic_tool', 'subagent') AND status IN ('pending', 'running', 'waiting'),
    INDEX orchestration_v2_projection_turn_items_shell_pending_idx (thread_id, run_id) WHERE type IN ('command_execution', 'dynamic_tool', 'subagent') AND status NOT IN ('completed', 'interrupted', 'failed', 'cancelled'),
    INDEX orchestration_v2_projection_turn_items_stop_request_idx (thread_id, run_id) WHERE type = 'run_interrupt_request',
    INDEX orchestration_v2_projection_turn_items_usage_limit_idx (thread_id) WHERE type = 'error' AND status = 'failed' AND json_valid(payload_json) = 1 AND json_extract(payload_json, '$.failure.class') = 'usage_limit',
    INDEX orchestration_v2_projection_turn_items_user_message_idx (thread_id, ordinal, turn_item_id) WHERE type = 'user_message',
    INDEX orchestration_v2_projection_turn_items_waiting_link_idx (thread_id, updated_at DESC, turn_item_id DESC) WHERE type = 'link_request' AND status = 'waiting'
  }`,

  `TABLE IF NOT EXISTS scheduled_tasks {
    task_id str PRIMARY KEY,
    title str,
    prompt str,
    enabled i64,
    schedule_json str,
    project_id str,
    thread_id str?,
    workspace_strategy_json str,
    model_selection_json str,
    runtime_mode str,
    interaction_mode str,
    created_by str,
    creation_source str,
    created_at str,
    updated_at str,
    next_run_at str?,
    last_run_at str?,
    last_run_status str,
    last_run_error str?,
    run_count i64,
    webhook_token str?,
    webhook_secret str?,
    last_run_webhook_delivery_id str?,
    thread_mode str DEFAULT 'new_thread',
    pending_outcome_thread_id str?,
    pending_outcome_message_id str?,
    gate_script str?,
    send_mode str DEFAULT 'queue',
    last_run_queued i64 DEFAULT 0,
    created_from_json str?,
    INDEX idx_scheduled_tasks_due (enabled, next_run_at) WHERE enabled = 1 AND next_run_at IS NOT NULL,
    INDEX idx_scheduled_tasks_project (project_id, updated_at),
    INDEX idx_scheduled_tasks_webhook_token (webhook_token) WHERE webhook_token IS NOT NULL,
    INDEX idx_scheduled_tasks_thread (thread_id) WHERE thread_id IS NOT NULL,
    INDEX idx_scheduled_tasks_pending_outcome_thread (pending_outcome_thread_id) WHERE pending_outcome_thread_id IS NOT NULL,
    INDEX idx_scheduled_tasks_pending_outcome_msg (pending_outcome_message_id) WHERE pending_outcome_message_id IS NOT NULL,
    INDEX idx_scheduled_tasks_enabled_missing_next (enabled) WHERE enabled = 1 AND next_run_at IS NULL,
    INDEX idx_scheduled_tasks_enabled_thread (thread_id) WHERE enabled = 1 AND thread_id IS NOT NULL
  }`,

  `TABLE IF NOT EXISTS scheduled_task_webhook_deliveries {
    delivery_id str PRIMARY KEY,
    task_id str,
    received_at str,
    method str,
    query str,
    headers_json str,
    body str,
    body_bytes i64,
    body_truncated i64,
    outcome str,
    signature_verified i64,
    missing_fields_json str,
    rendered_prompt str?,
    error str?,
    INDEX idx_scheduled_task_webhook_deliveries_task (task_id, received_at, delivery_id)
  }`,

  `TABLE IF NOT EXISTS scheduled_task_webhook_pending {
    delivery_id str PRIMARY KEY,
    task_id str REFERENCES scheduled_tasks(task_id) ON DELETE CASCADE,
    coalesce_key str,
    due_at i64,
    state str DEFAULT 'pending',
    task_json str,
    request_json str,
    delivery_ids_json str,
    INDEX idx_webhook_pending_due (state, due_at),
    UNIQUE idx_webhook_pending_key (task_id, coalesce_key) WHERE state = 'pending',
    INDEX idx_webhook_pending_task_due (task_id, due_at, delivery_id)
  }`,

  `TABLE IF NOT EXISTS scheduled_task_webhook_relay_deliveries {
    relay_delivery_id str PRIMARY KEY,
    task_id str,
    seen_at str,
    INDEX idx_scheduled_task_webhook_relay_deliveries_seen (seen_at)
  }`,

  `TABLE IF NOT EXISTS scheduled_task_webhook_replay_keys {
    task_id str REFERENCES scheduled_tasks(task_id) ON DELETE CASCADE,
    replay_key str,
    delivery_id str,
    expires_at i64,
    PRIMARY KEY (task_id, replay_key),
    INDEX idx_webhook_replay_delivery (delivery_id),
    INDEX idx_webhook_replay_expiry (expires_at)
  }`,

  `TABLE IF NOT EXISTS workflow_hooks {
    hook_id str PRIMARY KEY,
    token str
  }`,

  `TABLE IF NOT EXISTS workflow_mail {
    signal_id str PRIMARY KEY,
    address str,
    value_json str,
    expires_at str,
    sender_json str?,
    insert_seq i64 DEFAULT 0,
    INDEX workflow_mail_address (address, insert_seq),
    INDEX workflow_mail_expires_at (expires_at)
  }`,

  `TABLE IF NOT EXISTS workflow_marks {
    run_id str,
    name str,
    count i64,
    PRIMARY KEY (run_id, name)
  }`,

  `TABLE IF NOT EXISTS workflow_opened_run_receipts {
    workflow str,
    idempotency_key str,
    PRIMARY KEY (workflow, idempotency_key)
  }`,

  `TABLE IF NOT EXISTS workflow_pool_places {
    seq i64 PRIMARY KEY AUTO_INCREMENT,
    pool str,
    size i64,
    run_id str,
    name str,
    state str,
    UNIQUE idx_workflow_pool_places_run_name (run_id, name),
    INDEX workflow_pool_places_pool (pool, state, seq),
    INDEX workflow_pool_places_state (state, seq)
  }`,

  `TABLE IF NOT EXISTS workflow_runs {
    run_id str PRIMARY KEY,
    workflow str,
    version i64,
    engine_tag str,
    idempotency_key str,
    title str,
    status str,
    detail str?,
    result_json str?,
    pauses i64 DEFAULT 0,
    started_at str,
    updated_at str,
    ended_at str?,
    input_json str?,
    parent_run_id str?,
    parent_wait str?,
    held i64 DEFAULT 0,
    engine_pruned_at str?,
    tags_json str DEFAULT '[]',
    subject_kind str?,
    subject_key str?,
    subject_url str?,
    subject_json str?,
    insert_seq i64 DEFAULT 0,
    UNIQUE workflow_runs_key (workflow, idempotency_key),
    INDEX workflow_runs_listed (started_at, insert_seq, run_id) WHERE NOT (status = 'skipped' AND parent_run_id IS NULL),
    INDEX workflow_runs_parent_wait (parent_run_id, parent_wait),
    INDEX workflow_runs_skipped (workflow, started_at, insert_seq, run_id) WHERE status = 'skipped' AND parent_run_id IS NULL,
    INDEX workflow_runs_status_started (status, started_at, insert_seq, run_id),
    INDEX workflow_runs_status_tags (status, started_at) INCLUDE (tags_json),
    INDEX workflow_runs_subject (subject_key) WHERE subject_key IS NOT NULL,
    INDEX workflow_runs_subject_url (subject_url) WHERE subject_url IS NOT NULL,
    INDEX workflow_runs_unfinished (workflow, version) WHERE ended_at IS NULL,
    INDEX workflow_runs_unpruned (ended_at) WHERE ended_at IS NOT NULL AND engine_pruned_at IS NULL,
    INDEX workflow_runs_workflow_started (workflow, started_at, insert_seq, run_id)
  }`,

  `TABLE IF NOT EXISTS workflow_run_references {
    run_id str,
    kind str,
    key str,
    address_json str,
    title str,
    url str?,
    state str?,
    steps_json str,
    origin str,
    noted_at str,
    insert_seq i64 DEFAULT 0,
    PRIMARY KEY (run_id, kind, key),
    INDEX workflow_run_references_key (key),
    INDEX workflow_run_references_url (url) WHERE url IS NOT NULL
  }`,

  `TABLE IF NOT EXISTS workflow_run_result_previews {
    run_id str PRIMARY KEY REFERENCES workflow_runs(run_id) ON DELETE CASCADE,
    preview_json str
  }`,

  `TABLE IF NOT EXISTS workflow_signals {
    signal_id str PRIMARY KEY,
    kept_until str,
    INDEX workflow_signals_kept_until (kept_until)
  }`,

  `TABLE IF NOT EXISTS workflow_steps {
    run_id str,
    name str,
    kind str,
    status str,
    attempts i64 DEFAULT 0,
    detail str?,
    thread_id str?,
    started_at str,
    ended_at str?,
    environment_id str?,
    result_json str?,
    said str?,
    turn_id str?,
    message_id str?,
    insert_seq i64 DEFAULT 0,
    PRIMARY KEY (run_id, name),
    INDEX workflow_steps_run_id (run_id),
    INDEX workflow_steps_running (run_id, started_at, insert_seq, name) WHERE status = 'running',
    INDEX workflow_steps_thread (run_id, started_at, insert_seq, name) WHERE thread_id IS NOT NULL,
    INDEX workflow_steps_by_thread_id (thread_id) WHERE thread_id IS NOT NULL,
    INDEX workflow_steps_message_running (message_id) WHERE status = 'running' AND message_id IS NOT NULL
  }`,

  `TABLE IF NOT EXISTS workflow_store {
    key str PRIMARY KEY,
    value_json str,
    updated_at str
  }`,

  `TABLE IF NOT EXISTS workflow_triggers {
    trigger_id str PRIMARY KEY,
    next_at str
  }`,

  `TABLE IF NOT EXISTS workflow_waits {
    run_id str,
    name str,
    workflow str,
    token str,
    key str?,
    schema_json str,
    request_json str?,
    deadline str?,
    opened_at str,
    signalled_at str?,
    watch_json str?,
    woke_json str?,
    PRIMARY KEY (run_id, name),
    INDEX workflow_waits_run_id (run_id),
    INDEX workflow_waits_key (workflow, key),
    INDEX workflow_waits_token (token),
    INDEX workflow_waits_deadline (deadline) WHERE signalled_at IS NULL AND deadline IS NOT NULL,
    INDEX workflow_waits_open_questions (opened_at, run_id, name) WHERE request_json IS NOT NULL AND signalled_at IS NULL,
    INDEX workflow_waits_open_watches (opened_at) WHERE watch_json IS NOT NULL AND signalled_at IS NULL,
    INDEX workflow_waits_open_key (key, opened_at) WHERE key IS NOT NULL AND signalled_at IS NULL,
    INDEX workflow_waits_open (run_id, name) WHERE signalled_at IS NULL
  }`,

  `TABLE IF NOT EXISTS cluster_messages {
    id i64 PRIMARY KEY,
    seq i64 DEFAULT 0,
    message_id str?,
    shard_id str,
    entity_type str,
    entity_id str,
    kind i64,
    tag str?,
    payload str?,
    headers str?,
    trace_id str?,
    span_id str?,
    sampled i64?,
    processed i64 DEFAULT 0,
    request_id i64,
    reply_id i64?,
    last_reply_id i64?,
    last_read str?,
    deliver_at i64?,
    UNIQUE cluster_messages_message_id_idx (message_id),
    INDEX cluster_messages_shard_idx (shard_id, processed, last_read, deliver_at),
    INDEX cluster_messages_request_id_idx (request_id),
    INDEX cluster_messages_retention_idx (entity_type, processed, last_reply_id),
    INDEX cluster_messages_address_idx (entity_type, entity_id, tag)
  }`,

  `TABLE IF NOT EXISTS cluster_replies {
    id i64 PRIMARY KEY,
    seq i64 DEFAULT 0,
    kind i64?,
    request_id i64,
    payload str,
    sequence i64?,
    acked i64 DEFAULT 0,
    UNIQUE cluster_replies_one_exit (request_id, kind),
    UNIQUE cluster_replies_sequence (request_id, sequence),
    INDEX cluster_replies_request_lookup_idx (request_id, kind, acked)
  }`,

  // Thread exclusion sync for native FULLTEXT INDEX on orchestration_v2_projection_messages.
  //    Zero triggers fire during message streaming; only thread exclude/include transitions run.
  `CREATE TRIGGER IF NOT EXISTS orchestration_v2_message_search_thread_exclude
  AFTER UPDATE OF deleted_at, archived_at, payload_json ON orchestration_v2_projection_threads
  WHEN NOT ${EXCLUDED_THREAD_PREDICATE("OLD")}
    AND ${EXCLUDED_THREAD_PREDICATE("NEW")}
  BEGIN
    UPDATE orchestration_v2_projection_messages
    WHERE thread_id = NEW.thread_id AND NOT thread_excluded
    SET thread_excluded = true;
  END`,

  `CREATE TRIGGER IF NOT EXISTS orchestration_v2_message_search_thread_include
  AFTER UPDATE OF deleted_at, archived_at, payload_json ON orchestration_v2_projection_threads
  WHEN ${EXCLUDED_THREAD_PREDICATE("OLD")}
    AND NOT ${EXCLUDED_THREAD_PREDICATE("NEW")}
  BEGIN
    UPDATE orchestration_v2_projection_messages
    WHERE thread_id = NEW.thread_id AND thread_excluded
    SET thread_excluded = false;
  END`,

  `CREATE TRIGGER IF NOT EXISTS orchestration_v2_message_search_insert_excluded
  AFTER INSERT ON orchestration_v2_projection_messages
  WHEN NEW.streaming = 0
    AND NOT NEW.thread_excluded
    AND EXISTS (
      GET orchestration_v2_projection_threads AS excluded_threads
      WHERE excluded_threads.thread_id = NEW.thread_id
        AND ${EXCLUDED_THREAD_PREDICATE("excluded_threads")}
      SELECT 1
    )
  BEGIN
    UPDATE orchestration_v2_projection_messages
    WHERE message_id = NEW.message_id
    SET thread_excluded = true;
  END`,

  `CREATE TRIGGER IF NOT EXISTS orchestration_v2_message_search_settle_excluded
  AFTER UPDATE OF streaming ON orchestration_v2_projection_messages
  WHEN OLD.streaming <> 0
    AND NEW.streaming = 0
    AND NOT NEW.thread_excluded
    AND EXISTS (
      GET orchestration_v2_projection_threads AS excluded_threads
      WHERE excluded_threads.thread_id = NEW.thread_id
        AND ${EXCLUDED_THREAD_PREDICATE("excluded_threads")}
      SELECT 1
    )
  BEGIN
    UPDATE orchestration_v2_projection_messages
    WHERE message_id = NEW.message_id
    SET thread_excluded = true;
  END`,

  // 2. Run model anchor maintenance
  `CREATE TRIGGER IF NOT EXISTS orchestration_v2_run_anchor_insert
  AFTER INSERT ON orchestration_v2_projection_runs
  WHEN NEW.status = 'completed'
  BEGIN
    UPDATE orchestration_v2_projection_runs
    WHERE run_id = NEW.run_id
    SET model_anchor = ${MODEL_ANCHOR_EXPR};
  END`,

  `CREATE TRIGGER IF NOT EXISTS orchestration_v2_run_anchor_update
  AFTER UPDATE OF status, payload_json ON orchestration_v2_projection_runs
  WHEN NEW.status = 'completed'
  BEGIN
    UPDATE orchestration_v2_projection_runs
    WHERE run_id = NEW.run_id
    SET model_anchor = ${MODEL_ANCHOR_EXPR};
  END`,

  `CREATE TRIGGER IF NOT EXISTS orchestration_v2_prompt_anchor_insert
  AFTER INSERT ON orchestration_v2_projection_turn_items
  WHEN NEW.type = 'user_message'
  BEGIN
    UPDATE orchestration_v2_projection_runs
    WHERE run_id = NEW.run_id AND status = 'completed'
    SET model_anchor = ${MODEL_ANCHOR_EXPR};
  END`,

  `CREATE TRIGGER IF NOT EXISTS orchestration_v2_prompt_anchor_update
  AFTER UPDATE ON orchestration_v2_projection_turn_items
  WHEN OLD.type = 'user_message' OR NEW.type = 'user_message'
  BEGIN
    UPDATE orchestration_v2_projection_runs
    WHERE run_id IN (OLD.run_id, NEW.run_id) AND status = 'completed'
    SET model_anchor = ${MODEL_ANCHOR_EXPR};
  END`,

  `CREATE TRIGGER IF NOT EXISTS orchestration_v2_prompt_anchor_delete
  AFTER DELETE ON orchestration_v2_projection_turn_items
  WHEN OLD.type = 'user_message'
  BEGIN
    UPDATE orchestration_v2_projection_runs
    WHERE run_id = OLD.run_id AND status = 'completed'
    SET model_anchor = ${MODEL_ANCHOR_EXPR};
  END`,

  // 3. Turn item counts maintenance
  `CREATE TRIGGER IF NOT EXISTS orchestration_v2_turn_item_counts_insert
  AFTER INSERT ON orchestration_v2_projection_turn_items
  BEGIN
    PUT orchestration_v2_projection_turn_item_counts {
      thread_id: NEW.thread_id,
      run_key: COALESCE(NEW.run_id, ''),
      item_count: 1
    } ON CONFLICT (thread_id, run_key) UPDATE {
      item_count: orchestration_v2_projection_turn_item_counts.item_count + 1
    };
  END`,

  `CREATE TRIGGER IF NOT EXISTS orchestration_v2_turn_item_counts_delete
  AFTER DELETE ON orchestration_v2_projection_turn_items
  BEGIN
    UPDATE orchestration_v2_projection_turn_item_counts
    WHERE thread_id = OLD.thread_id AND run_key = COALESCE(OLD.run_id, '')
    SET item_count = item_count - 1;
    DELETE orchestration_v2_projection_turn_item_counts
    WHERE thread_id = OLD.thread_id AND run_key = COALESCE(OLD.run_id, '') AND item_count <= 0;
  END`,

  `CREATE TRIGGER IF NOT EXISTS orchestration_v2_turn_item_counts_update
  AFTER UPDATE OF thread_id, run_id ON orchestration_v2_projection_turn_items
  WHEN OLD.thread_id IS NOT NEW.thread_id OR OLD.run_id IS NOT NEW.run_id
  BEGIN
    UPDATE orchestration_v2_projection_turn_item_counts
    WHERE thread_id = OLD.thread_id AND run_key = COALESCE(OLD.run_id, '')
    SET item_count = item_count - 1;
    DELETE orchestration_v2_projection_turn_item_counts
    WHERE thread_id = OLD.thread_id AND run_key = COALESCE(OLD.run_id, '') AND item_count <= 0;
    PUT orchestration_v2_projection_turn_item_counts {
      thread_id: NEW.thread_id,
      run_key: COALESCE(NEW.run_id, ''),
      item_count: 1
    } ON CONFLICT (thread_id, run_key) UPDATE {
      item_count: orchestration_v2_projection_turn_item_counts.item_count + 1
    };
  END`,

  // 4. Thread item counts maintenance (rolled up from runs + turn_item_counts)
  `CREATE TRIGGER IF NOT EXISTS orchestration_v2_thread_item_counts_run_insert
  AFTER INSERT ON orchestration_v2_projection_runs
  BEGIN
    PUT orchestration_v2_projection_thread_item_counts (thread_id, item_count)
    FROM GET orchestration_v2_projection_turn_items
      WHERE run_id = NEW.run_id
      GROUP BY thread_id
      SELECT thread_id, COUNT(*)
    ON CONFLICT (thread_id) UPDATE {
      item_count: orchestration_v2_projection_thread_item_counts.item_count + VALUES(item_count)
    };
  END`,

  `CREATE TRIGGER IF NOT EXISTS orchestration_v2_thread_item_counts_run_delete
  AFTER DELETE ON orchestration_v2_projection_runs
  BEGIN
    UPDATE orchestration_v2_projection_thread_item_counts
    WHERE thread_id IN (
      GET orchestration_v2_projection_turn_items WHERE run_id = OLD.run_id SELECT thread_id
    )
    SET item_count = item_count - (
      GET orchestration_v2_projection_turn_items AS item
      WHERE item.run_id = OLD.run_id
        AND item.thread_id = orchestration_v2_projection_thread_item_counts.thread_id
      SELECT COUNT(*)
    );
    DELETE orchestration_v2_projection_thread_item_counts
    WHERE item_count <= 0 AND thread_id IN (
      GET orchestration_v2_projection_turn_items WHERE run_id = OLD.run_id SELECT thread_id
    );
  END`,

  `CREATE TRIGGER IF NOT EXISTS orchestration_v2_thread_item_counts_count_insert
  AFTER INSERT ON orchestration_v2_projection_turn_item_counts
  WHEN NEW.run_key = ''
    OR EXISTS (GET orchestration_v2_projection_runs WHERE run_id = NEW.run_key SELECT 1)
  BEGIN
    PUT orchestration_v2_projection_thread_item_counts {
      thread_id: NEW.thread_id,
      item_count: NEW.item_count
    } ON CONFLICT (thread_id) UPDATE {
      item_count: orchestration_v2_projection_thread_item_counts.item_count + VALUES(item_count)
    };
  END`,

  `CREATE TRIGGER IF NOT EXISTS orchestration_v2_thread_item_counts_count_delete
  AFTER DELETE ON orchestration_v2_projection_turn_item_counts
  WHEN OLD.run_key = ''
    OR EXISTS (GET orchestration_v2_projection_runs WHERE run_id = OLD.run_key SELECT 1)
  BEGIN
    UPDATE orchestration_v2_projection_thread_item_counts
    WHERE thread_id = OLD.thread_id
    SET item_count = item_count - OLD.item_count;
    DELETE orchestration_v2_projection_thread_item_counts
    WHERE thread_id = OLD.thread_id AND item_count <= 0;
  END`,

  `CREATE TRIGGER IF NOT EXISTS orchestration_v2_thread_item_counts_count_update
  AFTER UPDATE ON orchestration_v2_projection_turn_item_counts
  BEGIN
    UPDATE orchestration_v2_projection_thread_item_counts
    WHERE thread_id = OLD.thread_id
      AND (
        OLD.run_key = ''
        OR EXISTS (GET orchestration_v2_projection_runs WHERE run_id = OLD.run_key SELECT 1)
      )
    SET item_count = item_count - OLD.item_count;
    PUT orchestration_v2_projection_thread_item_counts (thread_id, item_count)
    FROM GET json_each('[null]')
      WHERE NEW.run_key = ''
        OR EXISTS (GET orchestration_v2_projection_runs WHERE run_id = NEW.run_key SELECT 1)
      SELECT NEW.thread_id, NEW.item_count
    ON CONFLICT (thread_id) UPDATE {
      item_count: orchestration_v2_projection_thread_item_counts.item_count + VALUES(item_count)
    };
    DELETE orchestration_v2_projection_thread_item_counts
    WHERE thread_id = OLD.thread_id AND item_count <= 0;
  END`,

  // 5. Turn item ordinal buckets maintenance (2-level Fenwick/radix summary via native >> bitshift)
  `CREATE TRIGGER IF NOT EXISTS orchestration_v2_turn_item_ordinal_buckets_insert
  AFTER INSERT ON orchestration_v2_projection_turn_items
  BEGIN
    PUT orchestration_v2_projection_turn_item_ordinal_buckets
      { thread_id: NEW.thread_id, level: 1, bucket: NEW.ordinal >> 26, item_count: 1 },
      { thread_id: NEW.thread_id, level: 2, bucket: NEW.ordinal >> 10, item_count: 1 }
    ON CONFLICT (thread_id, level, bucket) UPDATE {
      item_count: orchestration_v2_projection_turn_item_ordinal_buckets.item_count + 1
    };
  END`,

  `CREATE TRIGGER IF NOT EXISTS orchestration_v2_turn_item_ordinal_buckets_delete
  AFTER DELETE ON orchestration_v2_projection_turn_items
  BEGIN
    UPDATE orchestration_v2_projection_turn_item_ordinal_buckets
    WHERE thread_id = OLD.thread_id AND level = 1 AND bucket = OLD.ordinal >> 26
    SET item_count = item_count - 1;
    DELETE orchestration_v2_projection_turn_item_ordinal_buckets
    WHERE thread_id = OLD.thread_id AND level = 1 AND bucket = OLD.ordinal >> 26 AND item_count <= 0;
    UPDATE orchestration_v2_projection_turn_item_ordinal_buckets
    WHERE thread_id = OLD.thread_id AND level = 2 AND bucket = OLD.ordinal >> 10
    SET item_count = item_count - 1;
    DELETE orchestration_v2_projection_turn_item_ordinal_buckets
    WHERE thread_id = OLD.thread_id AND level = 2 AND bucket = OLD.ordinal >> 10 AND item_count <= 0;
  END`,

  `CREATE TRIGGER IF NOT EXISTS orchestration_v2_turn_item_ordinal_buckets_update
  AFTER UPDATE OF thread_id, ordinal ON orchestration_v2_projection_turn_items
  WHEN OLD.thread_id IS NOT NEW.thread_id OR OLD.ordinal IS NOT NEW.ordinal
  BEGIN
    UPDATE orchestration_v2_projection_turn_item_ordinal_buckets
    WHERE thread_id = OLD.thread_id AND level = 1 AND bucket = OLD.ordinal >> 26
    SET item_count = item_count - 1;
    DELETE orchestration_v2_projection_turn_item_ordinal_buckets
    WHERE thread_id = OLD.thread_id AND level = 1 AND bucket = OLD.ordinal >> 26 AND item_count <= 0;
    UPDATE orchestration_v2_projection_turn_item_ordinal_buckets
    WHERE thread_id = OLD.thread_id AND level = 2 AND bucket = OLD.ordinal >> 10
    SET item_count = item_count - 1;
    DELETE orchestration_v2_projection_turn_item_ordinal_buckets
    WHERE thread_id = OLD.thread_id AND level = 2 AND bucket = OLD.ordinal >> 10 AND item_count <= 0;
    PUT orchestration_v2_projection_turn_item_ordinal_buckets
      { thread_id: NEW.thread_id, level: 1, bucket: NEW.ordinal >> 26, item_count: 1 },
      { thread_id: NEW.thread_id, level: 2, bucket: NEW.ordinal >> 10, item_count: 1 }
    ON CONFLICT (thread_id, level, bucket) UPDATE {
      item_count: orchestration_v2_projection_turn_item_ordinal_buckets.item_count + 1
    };
  END`,
];

export const HPQL_SCHEMA_BATCH = `${HPQL_SCHEMA_STATEMENTS.join(";\n")};`;
