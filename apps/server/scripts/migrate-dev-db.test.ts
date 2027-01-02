import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as NodeHpqlClient from "@t3tools/shared/nodeHpqlClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../src/persistence/Migrations.ts";
import { dropResumableFamilies, runMigrateDevDb } from "./migrate-dev-db.ts";

const withDatabase = <A, E, R>(
  databasePath: string,
  effect: Effect.Effect<A, E, R | SqlClient.SqlClient>,
) =>
  effect.pipe(
    Effect.provide(
      NodeHpqlClient.layer({ filename: databasePath, dialect: "native", strictIndexes: true }),
    ),
  );

const insertPeerLink = (sql: SqlClient.SqlClient) => sql`
  PUT peer_environment_links {
    environment_id: 'environment-box',
    secret_name: 'peer-link-box',
    label: 'Box',
    urls_json: '["https://box.example"]',
    access: 'auto',
    linked_at: '2026-08-01',
    expires_at: '2027-08-01'
  }
`;

const createFixtureSource = Effect.fn("createMigrateDevDbFixtureSource")(function* (
  baseDir: string,
  toMigrationInclusive?: number,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const stateDir = path.join(baseDir, "userdata");
  const databasePath = path.join(stateDir, "statev2.hpqldb");
  yield* fs.makeDirectory(stateDir, { recursive: true });
  yield* withDatabase(
    databasePath,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive });

      const scripts = JSON.stringify([
        { id: "lint", name: "Lint", command: "vp lint", icon: "lint", runOnWorktreeCreate: false },
        {
          id: "teardown",
          name: "Teardown",
          command: "./teardown",
          icon: "configure",
          runOnWorktreeCreate: false,
          runOnSettle: true,
        },
      ]);
      yield* sql`
        PUT projection_projects
          {
            project_id: 'project-kept',
            title: 'Kept',
            workspace_root: '/tmp/kept',
            scripts_json: ${scripts},
            created_at: '2026-08-01',
            updated_at: '2026-08-01',
            deleted_at: NULL
          },
          {
            project_id: 'project-deleted',
            title: 'Deleted',
            workspace_root: '/tmp/deleted',
            scripts_json: '[]',
            created_at: '2026-08-01',
            updated_at: '2026-08-02',
            deleted_at: '2026-08-02'
          },
          {
            project_id: 'project-forks',
            title: 'Forks',
            workspace_root: '/tmp/forks',
            scripts_json: '[]',
            created_at: '2026-08-01',
            updated_at: '2026-08-01',
            deleted_at: NULL
          }
      `;

      const forkPayload =
        '{"lineage":{"parentThreadId":"stopped-thread","relationshipToParent":"fork","rootThreadId":"stopped-thread"}}';
      const subagentPayload =
        '{"lineage":{"parentThreadId":"subagent-parent","relationshipToParent":"subagent","rootThreadId":"subagent-parent"},"forkedFrom":{"type":"node","nodeId":"node-1"}}';
      const watchedPayload = JSON.stringify({
        pullRequests: [
          {
            host: "github.com",
            repository: "owner/repo",
            number: 7,
            url: "https://github.com/owner/repo/pull/7",
            source: "agent",
            linkedAt: "2026-08-01T00:00:00.000Z",
            snapshot: null,
            stack: null,
            watch: {
              startedAt: "2026-08-01T00:00:00.000Z",
              headSha: null,
              failedChecks: [],
              passed: false,
              passedChecks: [],
              remarksThrough: "2026-08-01T00:00:00.000Z",
              remarkIds: [],
              conflicting: false,
              wakes: 0,
            },
          },
        ],
      });
      const threads = [
        ["stopped-thread", "project-kept", "completed", watchedPayload, "2026-08-01"],
        ["fork-thread", "project-kept", "completed", forkPayload, "2026-08-02"],
        ["running-thread", "project-kept", "running", "{}", "2026-08-05"],
        ["settled-thread", "project-kept", "completed", '{"settledAt":"2026-08-01"}', "2026-08-05"],
        [
          "archived-thread",
          "project-kept",
          "completed",
          '{"archivedAt":"2026-08-01"}',
          "2026-08-05",
        ],
        [
          "limit-thread",
          "project-kept",
          "completed",
          '{"limitRecovery":{"autoResume":true}}',
          "2026-08-05",
        ],
        ["subagent-parent", "project-kept", "completed", "{}", "2026-08-05"],
        ["subagent-child", "project-kept", "completed", subagentPayload, "2026-08-05"],
        ["deleted-project-thread", "project-deleted", "completed", "{}", "2026-08-05"],
        // A fork stays listed after its source is archived; a side chat never is.
        [
          "archived-root",
          "project-forks",
          "completed",
          '{"archivedAt":"2026-08-01"}',
          "2026-08-01",
        ],
        [
          "listed-fork",
          "project-forks",
          "completed",
          '{"lineage":{"parentThreadId":"archived-root","relationshipToParent":"fork","rootThreadId":"archived-root"}}',
          "2026-08-02",
        ],
        [
          "archived-chat-root",
          "project-forks",
          "completed",
          '{"archivedAt":"2026-08-01"}',
          "2026-08-01",
        ],
        [
          "side-chat",
          "project-forks",
          "completed",
          '{"lineage":{"parentThreadId":"archived-chat-root","relationshipToParent":"fork","rootThreadId":"archived-chat-root","sideChat":true}}',
          "2026-08-02",
        ],
        // Finished, but startup recovery would deliver its unread steer and start a turn.
        ["steer-thread", "project-kept", "completed", "{}", "2026-08-09"],
      ] as const;
      for (const [threadId, projectId, runStatus, payload, updatedAt] of threads) {
        yield* sql`
          PUT orchestration_v2_projection_threads {
            thread_id: ${threadId},
            project_id: ${projectId},
            title: ${threadId},
            default_provider: 'codex',
            runtime_mode: 'full-access',
            interaction_mode: 'default',
            created_at: '2026-08-01',
            updated_at: ${updatedAt},
            payload_json: ${payload}
          }
        `;
        yield* sql`
          PUT orchestration_v2_projection_runs {
            run_id: ${`run-${threadId}`},
            thread_id: ${threadId},
            ordinal: 1,
            provider: 'codex',
            status: ${runStatus},
            requested_at: '2026-08-01',
            payload_json: '{}'
          }
        `;
        yield* sql`
          PUT orchestration_events {
            event_id: ${`event-${threadId}`},
            aggregate_kind: 'thread',
            stream_id: ${threadId},
            stream_version: 0,
            event_type: 'thread.created',
            occurred_at: '2026-08-01',
            actor_kind: 'user',
            payload_json: '{}',
            metadata_json: '{}',
            application_event_version: 2
          }
        `;
      }
      yield* sql`
        PUT orchestration_v2_projection_turn_items {
          turn_item_id: 'steer-item',
          thread_id: 'steer-thread',
          run_id: 'run-steer-thread',
          ordinal: 2,
          type: 'user_message',
          status: 'pending',
          updated_at: '2026-08-09',
          payload_json: '{"inputIntent":"steer"}'
        }
      `;
      // A V1 thread the server already imported must not trip the legacy guard.
      yield* sql`
        PUT projection_threads {
          thread_id: 'stopped-thread',
          project_id: 'project-kept',
          title: 'stopped-thread',
          model_selection_json: '{"instanceId":"codex","model":"gpt-5.4"}',
          runtime_mode: 'full-access',
          created_at: '2026-08-01',
          updated_at: '2026-08-01'
        }
      `;
      yield* sql`
        PUT orchestration_v2_projection_provider_sessions {
          provider_session_id: 'session-shared',
          thread_id: 'running-thread',
          provider: 'codex',
          status: 'stopped',
          updated_at: '2026-08-01',
          payload_json: '{}'
        }
      `;
      yield* sql`
        PUT orchestration_v2_projection_provider_session_bindings
          { provider_session_id: 'session-shared', thread_id: 'running-thread' },
          { provider_session_id: 'session-shared', thread_id: 'stopped-thread' }
      `;
      yield* sql`
        PUT orchestration_v2_projection_context_transfers {
          context_transfer_id: 'transfer-1',
          source_thread_id: 'archived-thread',
          target_thread_id: 'stopped-thread',
          type: 'provider_handoff',
          status: 'completed',
          updated_at: '2026-08-01',
          payload_json: '{}'
        }
      `;
      yield* sql`
        PUT scheduled_tasks {
          task_id: 'task-1',
          title: 'Nightly',
          prompt: 'Run it',
          enabled: 1,
          schedule_json: '{}',
          project_id: 'project-kept',
          workspace_strategy_json: '{}',
          model_selection_json: '{}',
          runtime_mode: 'full-access',
          interaction_mode: 'default',
          created_by: 'user',
          creation_source: 'user',
          created_at: '2026-08-01',
          updated_at: '2026-08-01',
          last_run_status: 'never',
          run_count: 0
        }
      `;
      yield* sql`
        PUT scheduled_task_webhook_replay_keys {
          task_id: 'task-1',
          replay_key: 'replay-1',
          delivery_id: 'delivery-1',
          expires_at: 1900000000000
        }
      `;
      yield* sql`
        PUT scheduled_task_webhook_pending {
          delivery_id: 'delivery-1',
          task_id: 'task-1',
          coalesce_key: 'key-1',
          due_at: 1900000000000,
          task_json: '{}',
          request_json: '{}',
          delivery_ids_json: '[]'
        }
      `;
      yield* sql`
        PUT auth_sessions {
          session_id: 'session-1',
          subject: 'user',
          scopes: '[]',
          method: 'pairing',
          issued_at: '2026-08-01',
          expires_at: '2027-08-01'
        }
      `;
      if (toMigrationInclusive === undefined) yield* insertPeerLink(sql);
    }),
  );
  return databasePath;
});

it.layer(Layer.merge(NodeServices.layer, NodeCrypto.layerDigest))("migrate-dev-db", (it) => {
  it.effect("keeps stopped and settled thread families and clears pending work", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sourceDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-src-" });
      const destDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-dest-" });
      const source = yield* createFixtureSource(sourceDir);

      const result = yield* runMigrateDevDb(
        { baseDir: destDir, source, projects: 5, threadsPerProject: 2 },
        { sharedHome: sourceDir },
      );

      assert.equal(result.databasePath, path.join(destDir, "userdata", "statev2.hpqldb"));
      const kept = yield* withDatabase(
        result.databasePath,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const threads = yield* sql<{ readonly thread_id: string }>`
            GET orchestration_v2_projection_threads SCAN ORDER BY thread_id SELECT thread_id
          `;
          const events = yield* sql<{ readonly stream_id: string }>`
            GET orchestration_events SCAN ORDER BY stream_id SELECT stream_id
          `;
          const sessions = yield* sql<{ readonly provider_session_id: string }>`
            GET orchestration_v2_projection_provider_sessions SCAN SELECT provider_session_id
          `;
          const [pullRequest] = yield* sql<{
            readonly url: string | null;
            readonly watch: string | null;
          }>`
            GET orchestration_v2_projection_threads
            WHERE thread_id = 'stopped-thread'
            SELECT
              json_extract(payload_json, '$.pullRequests[0].url') AS url,
              json_extract(payload_json, '$.pullRequests[0].watch') AS watch
          `;
          const [project] = yield* sql<{ readonly scripts_json: string }>`
            GET projection_projects WHERE project_id = 'project-kept' SELECT scripts_json
          `;
          const [auth] = yield* sql<{ readonly n: number }>`
            GET auth_sessions SCAN SELECT COUNT(*) AS n
          `;
          const [tasks] = yield* sql<{ readonly n: number }>`
            GET scheduled_tasks SCAN SELECT COUNT(*) AS n
          `;
          const [replayKeys] = yield* sql<{ readonly n: number }>`
            GET scheduled_task_webhook_replay_keys SCAN SELECT COUNT(*) AS n
          `;
          const [webhookPending] = yield* sql<{ readonly n: number }>`
            GET scheduled_task_webhook_pending SCAN SELECT COUNT(*) AS n
          `;
          const [transfers] = yield* sql<{ readonly n: number }>`
            GET orchestration_v2_projection_context_transfers SCAN SELECT COUNT(*) AS n
          `;
          const [links] = yield* sql<{ readonly n: number }>`
            GET peer_environment_links SCAN SELECT COUNT(*) AS n
          `;
          return {
            threads,
            events,
            sessions,
            pullRequest,
            project,
            leftovers: {
              auth: Number(auth?.n ?? 0),
              tasks: Number(tasks?.n ?? 0),
              webhooks: Number(replayKeys?.n ?? 0) + Number(webhookPending?.n ?? 0),
              transfers: Number(transfers?.n ?? 0),
              links: Number(links?.n ?? 0),
            },
          };
        }),
      );
      assert.deepStrictEqual(
        kept.threads.map((row) => row.thread_id),
        ["archived-root", "fork-thread", "listed-fork", "settled-thread", "stopped-thread"],
      );
      assert.deepStrictEqual(
        kept.events.map((row) => row.stream_id),
        ["archived-root", "fork-thread", "listed-fork", "settled-thread", "stopped-thread"],
      );
      assert.deepStrictEqual(
        kept.sessions.map((row) => row.provider_session_id),
        ["session-shared"],
      );
      assert.deepStrictEqual(
        kept.pullRequest,
        { url: "https://github.com/owner/repo/pull/7", watch: null },
        "copied pull request links keep their history but stop being watched",
      );
      assert.deepStrictEqual(
        JSON.parse(kept.project?.scripts_json ?? "[]"),
        [
          {
            id: "lint",
            name: "Lint",
            command: "vp lint",
            icon: "lint",
            runOnWorktreeCreate: false,
          },
          {
            id: "teardown",
            name: "Teardown",
            command: "./teardown",
            icon: "configure",
            runOnWorktreeCreate: false,
          },
        ],
        "copied project scripts stay listed but never run on settle in the original checkout",
      );
      assert.deepStrictEqual(kept.leftovers, {
        auth: 0,
        tasks: 0,
        webhooks: 0,
        transfers: 0,
        links: 0,
      });
    }),
  );

  it.effect("refuses to drop from the shared database through a symlink or a hard link", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sharedHome = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-shared-" });
      const elsewhere = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-link-" });
      const fixture = yield* createFixtureSource(sharedHome);
      const live = path.join(sharedHome, "userdata", "statev2.hpqldb");
      yield* fs.makeDirectory(path.dirname(live), { recursive: true });
      if (fixture !== live) yield* fs.rename(fixture, live);
      const symlink = path.join(elsewhere, "statev2.hpqldb");
      yield* fs.symlink(live, symlink);
      // A hard link has its own path; only the file's identity gives it away.
      const hardLink = path.join(elsewhere, "copy.hpqldb");
      yield* fs.link(live, hardLink);

      for (const link of [symlink, hardLink]) {
        const refused = yield* Effect.flip(dropResumableFamilies(link, { sharedHome }));
        assert.equal(refused._tag, "MigrateDevDbSharedHomeError", link);
      }
      const threads = yield* withDatabase(
        live,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const [row] = yield* sql<{ readonly n: number }>`
            GET orchestration_v2_projection_threads SCAN SELECT COUNT(*) AS n
          `;
          return Number(row?.n ?? 0);
        }),
      );
      assert.equal(threads, 14, "the shared database is untouched");
    }),
  );

  it.effect("drops resumable families in place on an isolated HPQL database", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const sharedHome = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-home-" });
      const copyDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-drop-" });
      const copyDb = yield* createFixtureSource(copyDir);

      const dropped = yield* dropResumableFamilies(copyDb, { sharedHome });
      assert.isAbove(dropped, 0);

      const remaining = yield* withDatabase(
        copyDb,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          return yield* sql<{ readonly thread_id: string }>`
            GET orchestration_v2_projection_threads SCAN ORDER BY thread_id SELECT thread_id
          `;
        }),
      );
      const ids = remaining.map((row) => row.thread_id);
      assert.notInclude(ids, "running-thread");
      assert.notInclude(ids, "limit-thread");
      assert.notInclude(ids, "steer-thread");
      assert.include(ids, "stopped-thread");
    }),
  );

  it.effect("refuses to rebuild the shared home", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const sourceDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-shared-" });
      const source = yield* createFixtureSource(sourceDir);

      const error = yield* runMigrateDevDb(
        { baseDir: sourceDir, source, projects: 5, threadsPerProject: 10 },
        { sharedHome: sourceDir },
      ).pipe(Effect.flip);
      assert.equal(error._tag, "MigrateDevDbSharedHomeError");
    }),
  );

  it.effect("imports a legacy SQLite source database into a pruned pure HPQL dev database", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sourceDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-sqlite-src-" });
      const destDir = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-dev-db-sqlite-dest-" });
      const legacySource = path.join(sourceDir, "userdata", "statev2.sqlite");
      yield* fs.makeDirectory(path.dirname(legacySource), { recursive: true });
      const { DatabaseSync } = yield* Effect.promise(() => import("node:sqlite"));
      const sqlite = new DatabaseSync(legacySource);
      try {
        sqlite.exec(`
          CREATE TABLE projection_projects (
            project_id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            workspace_root TEXT NOT NULL,
            scripts_json TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            deleted_at TEXT,
            tracked_folders_json TEXT NOT NULL DEFAULT '[]'
          );
          CREATE TABLE orchestration_v2_projection_threads (
            thread_id TEXT PRIMARY KEY,
            project_id TEXT NOT NULL,
            title TEXT NOT NULL,
            default_provider TEXT NOT NULL,
            runtime_mode TEXT NOT NULL,
            interaction_mode TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            archived_at TEXT,
            deleted_at TEXT,
            payload_json TEXT NOT NULL
          );
          INSERT INTO projection_projects (
            project_id, title, workspace_root, scripts_json, created_at, updated_at
          ) VALUES ('proj-1', 'Legacy Project', '/tmp/legacy', '[]', '2026-08-01', '2026-08-01');
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode,
            interaction_mode, created_at, updated_at, payload_json
          ) VALUES ('thread-legacy', 'proj-1', 'From SQLite', 'codex', 'full-access', 'default', '2026-08-01', '2026-08-01', '{}');
        `);
      } finally {
        sqlite.close();
      }

      const result = yield* runMigrateDevDb(
        { baseDir: destDir, source: legacySource, projects: 5, threadsPerProject: 5 },
        { sharedHome: sourceDir },
      );
      assert.equal(result.databasePath, path.join(destDir, "userdata", "statev2.hpqldb"));
      const threads = yield* withDatabase(
        result.databasePath,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          return yield* sql<{ readonly thread_id: string; readonly title: string }>`
            GET orchestration_v2_projection_threads SCAN SELECT thread_id, title
          `;
        }),
      );
      assert.deepStrictEqual(threads, [{ thread_id: "thread-legacy", title: "From SQLite" }]);
    }),
  );
});
