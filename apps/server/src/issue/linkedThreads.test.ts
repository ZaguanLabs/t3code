import { IssueTrackerKind } from "@t3tools/contracts/issue";
import * as NodeHpqlClient from "@t3tools/shared/nodeHpqlClient";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { listLinkedIssueThreads } from "./linkedThreads.ts";

const encodePayload = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

it.effect("finds every thread linked to exactly one issue, newest activity first", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const at = (day: number) => `2026-11-0${day}T00:00:00.000Z`;
    const issue = { tracker: "linear", host: "linear.app", scope: "eng", key: "ENG-7" };
    const fixtures = [
      { id: "older", day: 1, issues: [issue] },
      { id: "newer", day: 2, issues: [{ ...issue, key: "ENG-8" }, issue] },
      { id: "settled", day: 3, issues: [issue], payload: { settledOverride: "settled" } },
      { id: "archived", day: 4, issues: [issue], archived: true },
      { id: "deleted", day: 5, issues: [issue], deleted: true },
      { id: "side-chat", day: 5, issues: [issue], payload: { lineage: { sideChat: true } } },
      { id: "other-key", day: 5, issues: [{ ...issue, key: "ENG-70" }] },
      { id: "other-scope", day: 5, issues: [{ ...issue, scope: "design" }] },
      { id: "other-tracker", day: 5, issues: [{ ...issue, tracker: "github" }] },
      { id: "unlinked", day: 5, issues: [] },
    ];
    for (const fixture of fixtures) {
      const payload = yield* encodePayload({ ...fixture.payload, issues: fixture.issues });
      yield* sql`
        PUT orchestration_v2_projection_threads {
          thread_id: ${fixture.id},
          project_id: 'project-1',
          title: ${fixture.id},
          default_provider: 'codex',
          runtime_mode: 'full-access',
          interaction_mode: 'default',
          created_at: ${at(1)},
          updated_at: ${at(fixture.day)},
          archived_at: ${fixture.archived ? at(fixture.day) : null},
          deleted_at: ${fixture.deleted ? at(fixture.day) : null},
          payload_json: ${payload}
        }
      `;
    }

    const statements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
    const result = yield* listLinkedIssueThreads({
      tracker: IssueTrackerKind.make("linear"),
      host: "Linear.app",
      scope: "ENG",
      key: "ENG-7",
    }).pipe(
      Effect.provideService(Statement.CurrentTransformer, (statement) => {
        statements.push(statement.compile());
        return Effect.succeed(statement);
      }),
    );
    expect(result.threads.map((thread) => [thread.id, thread.settled, thread.archivedAt])).toEqual([
      ["archived", false, at(4)],
      ["settled", true, null],
      ["newer", false, null],
      ["older", false, null],
    ]);
    expect(statements).toHaveLength(1);
    const [query, params] = statements[0]!;
    const plan = NodeHpqlClient.getHpqlDatabase(sql)!.explain!(
      query,
      params as ReadonlyArray<NodeHpqlClient.HpqlValue>,
    );
    expect(plan).toContain("orchestration_v2_projection_threads_issues_idx");
    expect(plan).not.toContain("FULL_SCAN");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("finds threads by a non-ASCII key in any letter case", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const issue = { tracker: "linear", host: "linear.app", scope: "eng", key: "ÄB-1" };
    const fixtures = [
      { id: "lowercase", day: 1, key: "äb-1" },
      { id: "mixed", day: 2, key: "Äb-1" },
      { id: "umlaut", day: 3, key: "ÄB-1" },
    ];
    for (const fixture of fixtures) {
      const payload = yield* encodePayload({ issues: [{ ...issue, key: fixture.key }] });
      yield* sql`
        PUT orchestration_v2_projection_threads {
          thread_id: ${fixture.id},
          project_id: 'project-1',
          title: ${fixture.id},
          default_provider: 'codex',
          runtime_mode: 'full-access',
          interaction_mode: 'default',
          created_at: '2026-11-01T00:00:00.000Z',
          updated_at: ${`2026-11-0${fixture.day}T00:00:00.000Z`},
          archived_at: null,
          deleted_at: null,
          payload_json: ${payload}
        }
      `;
    }

    for (const key of ["ÄB-1", "äb-1", "äB-1"]) {
      const result = yield* listLinkedIssueThreads({
        ...issue,
        key,
        tracker: IssueTrackerKind.make("linear"),
      });
      expect(result.threads.map((thread) => thread.id)).toEqual(["umlaut", "mixed", "lowercase"]);
    }
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
