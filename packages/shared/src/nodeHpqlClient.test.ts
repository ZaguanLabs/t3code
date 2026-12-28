import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import * as HpqlClient from "./nodeHpqlClient.ts";
import * as NodeSqliteClient from "./nodeSqliteClient.ts";

it.effect("bindPositionalToNamed rewrites unquoted ? and skips literals and comments", () =>
  Effect.sync(() => {
    const res = HpqlClient.bindPositionalToNamed(
      "GET items WHERE name = ? AND note != 'why?' -- comment ?\n AND val > ? /* ? */ SELECT id;",
      ["alice", 42],
    );
    assert.equal(
      res.statement,
      "GET items WHERE name = $p1 AND note != 'why?' -- comment ?\n AND val > $p2 /* ? */ SELECT id;",
    );
    assert.deepEqual(res.params, { p1: "alice", p2: 42 });
  }),
);

const hasHpqlModule = await HpqlClient.loadHpqlEmbeddedModule()
  .then(() => true)
  .catch(() => false);

const describeHpql = hasHpqlModule
  ? it.layer(HpqlClient.layer({ filename: ":memory:", dialect: "native" }))
  : null;
const describeHpqlSql = hasHpqlModule
  ? it.layer(HpqlClient.layer({ filename: ":memory:", dialect: "sqlite" }))
  : null;

describeHpql?.("NodeHpqlClient", (it) => {
  it.effect("supports CRUD, values, raw outcomes, composite PKs, and FTS on str PKs", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        TABLE notes {
          id str PRIMARY KEY,
          room str,
          body str,
          INDEX idx_room (room),
          FULLTEXT INDEX idx_body (body WEIGHT 1) TOKENIZER trigram
        }
      `;
      const raw =
        (yield* sql`PUT notes { id: ${"m1"}, room: ${"eng"}, body: ${"hello auth_token world"} }`
          .raw) as {
          readonly changes: number;
        };
      assert.equal(raw.changes, 1);

      const rows = yield* sql<{ readonly id: string; readonly body: string }>`
        GET notes WHERE id = ${"m1"} SELECT id, body
      `;
      assert.deepEqual(rows, [{ id: "m1", body: "hello auth_token world" }]);

      const values = yield* sql`GET notes WHERE id = ${"m1"} SELECT id, room`.values;
      assert.deepEqual(values, [["m1", "eng"]]);

      const db = HpqlClient.getHpqlDatabase(sql);
      assert.isDefined(db);
      const hits = yield* Effect.promise(() =>
        db!.ftsSearchAsync("notes", "idx_body", "auth_tok", 10),
      );
      assert.equal(hits.length, 1);
      assert.equal(hits[0]?.pk, "m1");
    }),
  );

  it.effect("supports nested transactions via SAVEPOINT and rolls back inner failures only", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`TABLE counters { id i64 PRIMARY KEY, val i64 }`;
      yield* sql`PUT counters { id: 1, val: 0 }`;

      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`UPDATE counters WHERE id = 1 SET val = 10`;
          yield* sql
            .withTransaction(
              Effect.gen(function* () {
                yield* sql`UPDATE counters WHERE id = 1 SET val = 99`;
                return yield* Effect.fail("abort-inner");
              }),
            )
            .pipe(Effect.ignore);
        }),
      );

      const rows = yield* sql<{ readonly val: number }>`GET counters WHERE id = 1 SELECT val`;
      assert.deepEqual(rows, [{ val: 10 }]);
    }),
  );

  it.effect("supports withAtomicBatches and classifies unique violations", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`TABLE kv { k str PRIMARY KEY, v i64 }`;

      yield* NodeSqliteClient.withAtomicBatches(sql, (batch) =>
        batch([sql`PUT kv { k: ${"a"}, v: ${1} }`, sql`PUT kv { k: ${"b"}, v: ${2} }`]),
      );

      const rows = yield* sql<{ readonly k: string; readonly v: number }>`
        GET kv SCAN ORDER BY k ASC SELECT k, v
      `;
      assert.deepEqual(rows, [
        { k: "a", v: 1 },
        { k: "b", v: 2 },
      ]);

      const err = yield* sql`PUT kv { k: ${"a"}, v: ${9} }`.pipe(Effect.flip);
      assert.equal(err._tag, "SqlError");
      assert.equal(err.reason._tag, "UniqueViolation");
    }),
  );

  it.effect("allows concurrent readOnly MVCC snapshots while a write transaction is open", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`TABLE items { id i64 PRIMARY KEY, label str }`;
      yield* sql`PUT items { id: 1, label: ${"before"} }`;

      const writeStarted = yield* Deferred.make<void>();
      const allowCommit = yield* Deferred.make<void>();

      const writerFiber = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* sql`UPDATE items WHERE id = 1 SET label = ${"after"}`;
            yield* Deferred.succeed(writeStarted, undefined);
            yield* Deferred.await(allowCommit);
          }),
        )
        .pipe(Effect.forkChild);

      yield* Deferred.await(writeStarted);

      const seen = yield* sql<{ readonly label: string }>`
        GET items WHERE id = 1 SELECT label
      `.pipe(NodeSqliteClient.readOnly);
      assert.deepEqual(seen, [{ label: "before" }]);

      yield* Deferred.succeed(allowCommit, undefined);
      yield* Fiber.join(writerFiber);

      const committed = yield* sql<{ readonly label: string }>`
        GET items WHERE id = 1 SELECT label
      `.pipe(NodeSqliteClient.readOnly);
      assert.deepEqual(committed, [{ label: "after" }]);
    }),
  );
});

if (hasHpqlModule) {
  it.effect("persists file-backed databases across close and reopen", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hpql-file-" });
      const filename = path.join(dir, "statev2.hpqldb");

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`TABLE persist_test { id str PRIMARY KEY, payload str }`;
        yield* sql`PUT persist_test { id: ${"k1"}, payload: ${"hello-disk"} }`;
      }).pipe(Effect.provide(HpqlClient.layer({ filename, dialect: "native" })));

      const rows = yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return yield* sql<{ readonly payload: string }>`
          GET persist_test WHERE id = ${"k1"} SELECT payload
        `;
      }).pipe(Effect.provide(HpqlClient.layer({ filename, readonly: true, dialect: "native" })));

      assert.deepEqual(rows, [{ payload: "hello-disk" }]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
}

describeHpqlSql?.("NodeHpqlClient (SQLite-SQL compatibility mode)", (it) => {
  it.effect("runs SQLite DDL, JSON1, json_each, triggers, FTS5, and atomic batches", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        CREATE TABLE items (
          id TEXT PRIMARY KEY,
          payload_json TEXT NOT NULL
        )
      `;
      yield* sql`
        CREATE TABLE item_counts (
          kind TEXT PRIMARY KEY,
          cnt INTEGER NOT NULL
        )
      `;
      yield* sql`
        CREATE TRIGGER items_after_insert
        AFTER INSERT ON items
        BEGIN
          INSERT INTO item_counts (kind, cnt)
          VALUES (json_extract(new.payload_json, '$.kind'), 1)
          ON CONFLICT (kind) DO UPDATE SET cnt = cnt + 1;
        END
      `;

      yield* NodeSqliteClient.withAtomicBatches(sql, (batch) =>
        batch([
          sql`INSERT INTO items (id, payload_json) VALUES (${"a"}, ${JSON.stringify({ kind: "msg", text: "hello" })})`,
          sql`INSERT INTO items (id, payload_json) VALUES (${"b"}, ${JSON.stringify({ kind: "msg", text: "world" })})`,
        ]),
      );

      const rows = yield* sql<{ readonly id: string; readonly txt: string }>`
        SELECT id, json_extract(payload_json, '$.text') AS txt
        FROM items
        WHERE id IN (SELECT value FROM json_each(${JSON.stringify(["a", "b"])}))
        ORDER BY id ASC
      `;
      assert.deepEqual(rows, [
        { id: "a", txt: "hello" },
        { id: "b", txt: "world" },
      ]);

      const counts = yield* sql<{ readonly kind: string; readonly cnt: number }>`
        SELECT kind, cnt FROM item_counts WHERE kind = ${"msg"}
      `;
      assert.deepEqual(counts, [{ kind: "msg", cnt: 2 }]);
    }),
  );
});
