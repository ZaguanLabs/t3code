/**
 * Pure native HPQL implementation of Effect Cluster's `MessageStorage` and single-runner layer.
 *
 * Replaces Effect's SQLite `SqlMessageStorage` (`CREATE TABLE`, `SELECT ... FROM`, `INSERT OR
 * IGNORE`, `rowid`, `DATETIME('now', '-10 minute')`) so durable workflow journals execute
 * exclusively in native HPQL under `strictIndexes: true`.
 */
import * as Arr from "effect/Array";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as ClusterError from "effect/cluster/ClusterError";
import type * as EntityAddress from "effect/cluster/EntityAddress";
import type * as Envelope from "effect/cluster/Envelope";
import * as MachineId from "effect/cluster/MachineId";
import * as MessageStorage from "effect/cluster/MessageStorage";
import type * as Reply from "effect/cluster/Reply";
import * as RunnerHealth from "effect/cluster/RunnerHealth";
import * as Runners from "effect/cluster/Runners";
import * as RunnerStorage from "effect/cluster/RunnerStorage";
import * as ShardId from "effect/cluster/ShardId";
import * as Sharding from "effect/cluster/Sharding";
import * as ShardingConfig from "effect/cluster/ShardingConfig";
import * as Snowflake from "effect/cluster/Snowflake";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";

const withTracerDisabled = Effect.withTracerEnabled(false);

const messageKind = {
  Request: 0,
  AckChunk: 1,
  Interrupt: 2,
} as const;

const replyKind = {
  WithExit: 0,
  Chunk: null,
} as const;

interface MessageJoinRow {
  readonly id: bigint | number | string;
  readonly message_id: string | null;
  readonly shard_id: string;
  readonly entity_type: string;
  readonly entity_id: string;
  readonly kind: bigint | number;
  readonly tag: string | null;
  readonly payload: string | null;
  readonly headers: string | null;
  readonly trace_id: string | null;
  readonly span_id: string | null;
  readonly sampled: bigint | number | boolean | null;
  readonly processed: bigint | number | boolean;
  readonly request_id: bigint | number | string;
  readonly reply_id: bigint | number | string | null;
  readonly last_reply_id: bigint | number | string | null;
  readonly last_read: string | null;
  readonly deliver_at: bigint | number | null;
  readonly reply_reply_id?: bigint | number | string | null;
  readonly reply_kind?: bigint | number | null;
  readonly reply_payload?: string | null;
  readonly reply_sequence?: bigint | number | null;
}

interface DuplicateRow {
  readonly id: bigint | number | string;
  readonly reply_id: bigint | number | string | null;
  readonly reply_kind: bigint | number | null;
  readonly reply_payload: string | null;
  readonly reply_sequence: bigint | number | null;
}

interface ReplyRow {
  readonly id: bigint | number | string;
  readonly kind: bigint | number | null;
  readonly request_id: bigint | number | string;
  readonly payload: string;
  readonly sequence: bigint | number | null;
}

const toBigInt = (value: string | number | bigint): bigint =>
  typeof value === "bigint" ? value : BigInt(value);

const encodeJson = (value: unknown): string => JSON.stringify(value);

// Match SqlMessageStorage's CURRENT_TIMESTAMP for claim lease expiry so virtual TestClock jumps
// do not prematurely re-claim in-flight messages.
const wallClockLeaseWindow = (): { readonly nowIso: string; readonly tenMinutesAgoIso: string } => {
  // oxlint-disable-next-line effecttsgo/global-date -- wall-clock lease matches SqlMessageStorage CURRENT_TIMESTAMP under TestClock.
  const wallNow = Date.now();
  return {
    // oxlint-disable-next-line effecttsgo/global-date -- wall-clock lease ISO formatting.
    nowIso: new Date(wallNow).toISOString(),
    // oxlint-disable-next-line effecttsgo/global-date -- wall-clock lease ISO formatting.
    tenMinutesAgoIso: new Date(wallNow - 10 * 60 * 1000).toISOString(),
  };
};

const replyFromRow = (row: ReplyRow): Reply.Encoded =>
  row.kind !== null && Number(row.kind) === replyKind.WithExit
    ? {
        _tag: "WithExit",
        id: String(row.id),
        requestId: String(row.request_id),
        exit: JSON.parse(row.payload),
      }
    : {
        _tag: "Chunk",
        id: String(row.id),
        requestId: String(row.request_id),
        values: JSON.parse(row.payload),
        sequence: Number(row.sequence),
      };

const messageFromRow = (
  row: MessageJoinRow,
): {
  readonly envelope: Envelope.Encoded;
  readonly lastSentReply: Option.Option<Reply.Encoded>;
} => {
  switch (Number(row.kind)) {
    case 0:
      return {
        envelope: {
          _tag: "Request",
          requestId: String(row.id),
          address: {
            shardId: ShardId.fromStringEncoded(row.shard_id),
            entityType: row.entity_type,
            entityId: row.entity_id,
          },
          tag: row.tag!,
          payload: JSON.parse(row.payload!),
          headers: JSON.parse(row.headers!),
          ...(row.trace_id
            ? {
                traceId: row.trace_id,
                spanId: row.span_id!,
                sampled: Boolean(row.sampled),
              }
            : undefined),
        },
        lastSentReply:
          row.reply_reply_id !== null && row.reply_reply_id !== undefined
            ? Option.some({
                _tag: "Chunk",
                id: String(row.reply_reply_id),
                requestId: String(row.request_id),
                sequence: Number(row.reply_sequence),
                values: JSON.parse(row.reply_payload!),
              })
            : Option.none(),
      };
    case 1:
      return {
        envelope: {
          _tag: "AckChunk",
          id: String(row.id),
          requestId: String(row.request_id),
          replyId: String(row.reply_id),
          address: {
            shardId: ShardId.fromStringEncoded(row.shard_id),
            entityType: row.entity_type,
            entityId: row.entity_id,
          },
        },
        lastSentReply: Option.none(),
      };
    default:
      return {
        envelope: {
          _tag: "Interrupt",
          id: String(row.id),
          requestId: String(row.request_id),
          address: {
            shardId: ShardId.fromStringEncoded(row.shard_id),
            entityType: row.entity_type,
            entityId: row.entity_id,
          },
        },
        lastSentReply: Option.none(),
      };
  }
};

const groupAddresses = (addresses: ReadonlyArray<EntityAddress.EntityAddress>) => {
  const byShard = new Map<string, Map<string, Array<EntityAddress.EntityAddress>>>();
  for (const address of addresses) {
    const shardId = address.shardId.toString();
    let byEntityType = byShard.get(shardId);
    if (byEntityType === undefined) {
      byEntityType = new Map();
      byShard.set(shardId, byEntityType);
    }
    const group = byEntityType.get(address.entityType);
    if (group === undefined) {
      byEntityType.set(address.entityType, [address]);
    } else {
      group.push(address);
    }
  }
  return Array.from(byShard, ([shardId, byEntityType]) =>
    Array.from(byEntityType, ([entityType, groupAddresses]) => ({
      shardId,
      entityType,
      addresses: groupAddresses,
    })),
  ).flat();
};

export const makeEncodedStorage = Effect.fnUntraced(function* () {
  const sql = (yield* SqlClient.SqlClient).withoutTransforms();
  const digest = yield* Digest.Digest;
  const encoder = new TextEncoder();

  const [seqRow] = yield* sql<{
    readonly msg_seq: bigint | number;
    readonly reply_seq: bigint | number;
  }>`
    GET json_each('[null]')
    SELECT
      COALESCE((GET cluster_messages SCAN SELECT MAX(seq)), 0) AS msg_seq,
      COALESCE((GET cluster_replies SCAN SELECT MAX(seq)), 0) AS reply_seq
  `.pipe(Effect.orDie);
  let nextMsgSeq = Number(seqRow?.msg_seq ?? 0);
  let nextReplySeq = Number(seqRow?.reply_seq ?? 0);

  const messageIdForPrimaryKey = (primaryKey: string) =>
    primaryKey.length <= 255
      ? Effect.succeed(primaryKey)
      : digest.digestHex(Digest.sha256, encoder.encode(primaryKey));

  const messageColumns = sql`
    m.id, m.message_id, m.shard_id, m.entity_type, m.entity_id, m.kind, m.tag, m.payload,
    m.headers, m.trace_id, m.span_id, m.sampled, m.processed, m.request_id,
    m.reply_id, m.last_reply_id, m.last_read, m.deliver_at
  `;

  const messageJoinColumns = sql`
    ${messageColumns}, r.id AS reply_reply_id, r.kind AS reply_kind,
    r.payload AS reply_payload, r.sequence AS reply_sequence
  `;

  const selectByMessageId = (messageId: string) => sql<DuplicateRow>`
    GET cluster_messages AS m
    LEFT JOIN cluster_replies AS r ON r.id = m.last_reply_id
    WHERE m.message_id = ${messageId}
    SELECT m.id, r.id AS reply_id, r.kind AS reply_kind,
      r.payload AS reply_payload, r.sequence AS reply_sequence
  `;

  const putEnvelope = (
    envelope: Envelope.Encoded,
    messageId: string | null,
    deliverAt: number | null,
    ignoreConflict: boolean,
  ) => {
    const seq = ++nextMsgSeq;
    const conflict = ignoreConflict ? sql`ON CONFLICT (message_id) NOTHING` : sql``;
    switch (envelope._tag) {
      case "Request":
        return sql`
          PUT cluster_messages {
            id: ${toBigInt(envelope.requestId)},
            seq: ${seq},
            message_id: ${messageId},
            shard_id: ${ShardId.toString(envelope.address.shardId)},
            entity_type: ${envelope.address.entityType},
            entity_id: ${envelope.address.entityId},
            kind: ${messageKind.Request},
            tag: ${envelope.tag},
            payload: ${JSON.stringify(envelope.payload)},
            headers: ${JSON.stringify(envelope.headers)},
            trace_id: ${envelope.traceId ?? null},
            span_id: ${envelope.spanId ?? null},
            sampled: ${envelope.sampled === undefined ? null : envelope.sampled ? 1 : 0},
            processed: 0,
            request_id: ${toBigInt(envelope.requestId)},
            reply_id: NULL,
            deliver_at: ${deliverAt}
          }
          ${conflict}
        `;
      case "AckChunk":
        return sql`
          PUT cluster_messages {
            id: ${toBigInt(envelope.id)},
            seq: ${seq},
            message_id: ${messageId},
            shard_id: ${ShardId.toString(envelope.address.shardId)},
            entity_type: ${envelope.address.entityType},
            entity_id: ${envelope.address.entityId},
            kind: ${messageKind.AckChunk},
            tag: NULL,
            payload: NULL,
            headers: NULL,
            trace_id: NULL,
            span_id: NULL,
            sampled: NULL,
            processed: 0,
            request_id: ${toBigInt(envelope.requestId)},
            reply_id: ${toBigInt(envelope.replyId)},
            deliver_at: ${deliverAt}
          }
          ${conflict}
        `;
      case "Interrupt":
        return sql`
          PUT cluster_messages {
            id: ${toBigInt(envelope.id)},
            seq: ${seq},
            message_id: ${messageId},
            shard_id: ${ShardId.toString(envelope.address.shardId)},
            entity_type: ${envelope.address.entityType},
            entity_id: ${envelope.address.entityId},
            kind: ${messageKind.Interrupt},
            tag: NULL,
            payload: NULL,
            headers: NULL,
            trace_id: NULL,
            span_id: NULL,
            sampled: NULL,
            processed: 0,
            request_id: ${toBigInt(envelope.requestId)},
            reply_id: NULL,
            deliver_at: ${deliverAt}
          }
          ${conflict}
        `;
    }
  };

  const lockRequest = (requestId: bigint, extra = sql``) => sql`
    GET cluster_messages WHERE id = ${requestId} ${extra} SELECT 1
  `;

  const encoded: MessageStorage.Encoded = {
    saveEnvelope: ({ deliverAt, envelope, primaryKey }) =>
      Effect.suspend(() => {
        const run =
          primaryKey !== null
            ? Effect.flatMap(messageIdForPrimaryKey(primaryKey), (messageId) =>
                sql.withTransaction(
                  Effect.gen(function* () {
                    const existing = yield* selectByMessageId(messageId);
                    if (existing.length > 0) return existing;
                    yield* putEnvelope(envelope, messageId, deliverAt, true);
                    return [] as ReadonlyArray<DuplicateRow>;
                  }),
                ),
              )
            : envelope._tag === "Request"
              ? putEnvelope(envelope, null, deliverAt, false).pipe(
                  Effect.as([] as ReadonlyArray<DuplicateRow>),
                )
              : sql.withTransaction(
                  Effect.gen(function* () {
                    const reqId = toBigInt(envelope.requestId);
                    const request = yield* lockRequest(reqId);
                    if (request.length === 0) return [] as ReadonlyArray<DuplicateRow>;
                    if (envelope._tag === "AckChunk") {
                      yield* sql`
                        UPDATE cluster_replies
                        WHERE id = ${toBigInt(envelope.replyId)}
                        SET acked = 1
                      `;
                      yield* sql`
                        UPDATE cluster_messages
                        WHERE request_id = ${reqId} AND processed = 0 AND kind = ${messageKind.AckChunk}
                        SET processed = 1
                      `;
                    }
                    yield* putEnvelope(envelope, null, deliverAt, false);
                    return [] as ReadonlyArray<DuplicateRow>;
                  }),
                );

        return run.pipe(
          Effect.map((rows) => {
            if (rows.length === 0) return MessageStorage.SaveResultEncoded.Success();
            const row = rows[0]!;
            const replyKindNum =
              typeof row.reply_kind === "bigint" ? Number(row.reply_kind) : row.reply_kind;
            const lastReceivedReply: Option.Option<Reply.Encoded> =
              row.reply_id !== null && row.reply_id !== undefined
                ? Option.some(
                    replyKindNum === replyKind.WithExit
                      ? {
                          id: String(row.reply_id),
                          requestId: String(row.id),
                          _tag: "WithExit" as const,
                          exit: JSON.parse(row.reply_payload!),
                        }
                      : {
                          id: String(row.reply_id),
                          requestId: String(row.id),
                          _tag: "Chunk" as const,
                          sequence: Number(row.reply_sequence),
                          values: JSON.parse(row.reply_payload!),
                        },
                  )
                : Option.none();
            return MessageStorage.SaveResultEncoded.Duplicate({
              originalId: Snowflake.Snowflake(String(row.id)),
              lastReceivedReply,
            });
          }),
        );
      }).pipe(
        Effect.provideService(SqlClient.SafeIntegers, true),
        ClusterError.PersistenceError.refail,
        withTracerDisabled,
      ),

    saveReply: (reply) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const reqId = toBigInt(reply.requestId);
            const request = yield* lockRequest(reqId);
            if (request.length === 0) return;
            const replyId = toBigInt(reply.id);
            if (reply._tag === "Chunk") {
              yield* sql`
                UPDATE cluster_messages WHERE id = ${reqId} SET last_reply_id = ${replyId}
              `;
            } else {
              yield* sql`
                UPDATE cluster_messages WHERE request_id = ${reqId} SET processed = 1, last_reply_id = ${replyId}
              `;
            }
            yield* sql`
              PUT cluster_replies {
                id: ${replyId},
                seq: ${++nextReplySeq},
                kind: ${replyKind[reply._tag]},
                request_id: ${reqId},
                payload: ${reply._tag === "WithExit" ? encodeJson(reply.exit) : encodeJson(reply.values)},
                sequence: ${reply._tag === "Chunk" ? reply.sequence : null},
                acked: 0
              }
            `;
          }),
        )
        .pipe(Effect.asVoid, ClusterError.PersistenceError.refail, withTracerDisabled),

    clearReplies: Effect.fnUntraced(
      function* (requestId, options) {
        const reqId = toBigInt(requestId);
        const expectedReplyId = options?.expectedReplyId;
        const stamped =
          expectedReplyId === undefined
            ? sql``
            : sql`AND last_reply_id = ${toBigInt(expectedReplyId)}`;
        const current = yield* lockRequest(reqId, stamped);
        if (expectedReplyId !== undefined && current.length === 0) return;
        yield* sql`DELETE cluster_replies WHERE request_id = ${reqId} AND kind = 0`;
        yield* sql`
          DELETE cluster_messages
          WHERE request_id = ${reqId} AND kind = ${messageKind.Interrupt} ${stamped}
        `;
        yield* sql`
          UPDATE cluster_messages
          WHERE request_id = ${reqId} ${stamped}
          SET processed = 0, last_reply_id = NULL, last_read = NULL
        `;
      },
      sql.withTransaction,
      ClusterError.PersistenceError.refail,
      withTracerDisabled,
    ),

    requestIdForPrimaryKey: (primaryKey) =>
      messageIdForPrimaryKey(primaryKey).pipe(
        Effect.flatMap(
          (messageId) =>
            sql<{ readonly id: bigint | number | string }>`
              GET cluster_messages WHERE message_id = ${messageId} SELECT id
            `,
        ),
        Effect.map((rows) =>
          Option.map(Option.fromNullishOr(rows[0]?.id), (id) => Snowflake.Snowflake(String(id))),
        ),
        Effect.provideService(SqlClient.SafeIntegers, true),
        ClusterError.PersistenceError.refail,
        withTracerDisabled,
      ),

    repliesFor: (requestIds) => {
      const ids = requestIds.map(toBigInt);
      return sql<ReplyRow>`
        GET cluster_replies
        WHERE ${sql.in("request_id", ids)}
          AND (kind = ${replyKind.WithExit} OR (kind IS NULL AND acked = 0))
        ORDER BY seq ASC
        SELECT id, kind, request_id, payload, sequence
      `.pipe(
        Effect.provideService(SqlClient.SafeIntegers, true),
        Effect.map(Arr.map(replyFromRow)),
        ClusterError.PersistenceError.refail,
        withTracerDisabled,
      );
    },

    requestsForAddress: ({ address, tag }) =>
      sql<MessageJoinRow>`
        GET cluster_messages AS m
        WHERE m.entity_type = ${address.entityType}
          AND m.entity_id = ${address.entityId}
          AND m.tag = ${tag}
          AND m.kind = ${messageKind.Request}
        SELECT ${messageColumns}
      `.pipe(
        Effect.map((rows) =>
          rows
            .filter(
              (row) =>
                row.entity_type === address.entityType &&
                row.entity_id === address.entityId &&
                row.tag === tag,
            )
            .map((row) => messageFromRow(row).envelope as Envelope.PartialRequestEncoded),
        ),
        Effect.provideService(SqlClient.SafeIntegers, true),
        ClusterError.PersistenceError.refail,
        withTracerDisabled,
      ),

    repliesForUnfiltered: (requestIds) => {
      const ids = requestIds.map(toBigInt);
      return sql<ReplyRow>`
        GET cluster_replies
        WHERE ${sql.in("request_id", ids)}
        ORDER BY seq ASC
        SELECT id, kind, request_id, payload, sequence
      `.pipe(
        Effect.provideService(SqlClient.SafeIntegers, true),
        Effect.map(Arr.map(replyFromRow)),
        ClusterError.PersistenceError.refail,
        withTracerDisabled,
      );
    },

    unprocessedMessages: Effect.fnUntraced(
      function* (shardIds, now, options) {
        if (options?.addresses?.length === 0) return [];
        const { nowIso, tenMinutesAgoIso } = wallClockLeaseWindow();
        const addressFilter =
          options?.addresses !== undefined
            ? sql`AND (${sql.or(
                groupAddresses(options.addresses).map((group) =>
                  sql.and([
                    sql`m.shard_id = ${group.shardId}`,
                    sql`m.entity_type = ${group.entityType}`,
                    sql.in(
                      "m.entity_id",
                      group.addresses.map((address) => address.entityId),
                    ),
                  ]),
                ),
              )})`
            : sql``;
        const limitClause =
          options?.limit !== undefined
            ? sql`LIMIT ${sql.literal(String(Math.max(0, Math.floor(options.limit))))}`
            : sql``;

        const rows = yield* sql.withTransaction(
          Effect.gen(function* () {
            const claimed = yield* sql<MessageJoinRow>`
              GET cluster_messages AS m
              LEFT JOIN cluster_replies AS r ON r.id = m.last_reply_id
              WHERE ${sql.in("m.shard_id", shardIds)}
                ${addressFilter}
                AND NOT EXISTS (
                  GET cluster_replies AS reply
                  WHERE reply.request_id = m.request_id
                    AND (reply.kind = ${replyKind.WithExit} OR reply.acked = 0)
                  SELECT 1
                )
                AND m.processed = 0
                AND (m.last_read IS NULL OR m.last_read < ${tenMinutesAgoIso})
                AND (m.deliver_at IS NULL OR m.deliver_at <= ${now})
              ORDER BY m.seq ASC
              ${limitClause}
              SELECT ${messageJoinColumns}
            `;
            if (claimed.length > 0) {
              yield* sql`
                UPDATE cluster_messages
                WHERE ${sql.in(
                  "id",
                  claimed.map((row) => toBigInt(row.id)),
                )}
                SET last_read = ${nowIso}
              `;
            }
            return claimed;
          }),
        );
        return rows.map(messageFromRow);
      },
      Effect.provideService(SqlClient.SafeIntegers, true),
      ClusterError.PersistenceError.refail,
      withTracerDisabled,
    ),

    unprocessedMessagesById: (ids, now) => {
      const idArr = Array.from(ids, (id) => toBigInt(id));
      return sql<MessageJoinRow>`
        GET cluster_messages AS m
        LEFT JOIN cluster_replies AS r ON r.id = m.last_reply_id
        WHERE ${sql.in("m.id", idArr)}
          AND NOT EXISTS (
            GET cluster_replies AS reply
            WHERE reply.request_id = m.request_id
              AND (reply.kind = ${replyKind.WithExit} OR reply.acked = 0)
            SELECT 1
          )
          AND m.processed = 0
          AND (m.deliver_at IS NULL OR m.deliver_at <= ${now})
        ORDER BY m.seq ASC
        SELECT ${messageJoinColumns}
      `.pipe(
        Effect.map(Arr.map(messageFromRow)),
        Effect.provideService(SqlClient.SafeIntegers, true),
        ClusterError.PersistenceError.refail,
        withTracerDisabled,
      );
    },

    resetRequests: (requestIds) =>
      requestIds.length === 0
        ? Effect.void
        : sql`
            UPDATE cluster_messages
            WHERE ${sql.in("id", requestIds.map(toBigInt))} AND processed = 0
            SET last_read = NULL
          `.pipe(Effect.asVoid, ClusterError.PersistenceError.refail, withTracerDisabled),

    resetAddresses: (addresses) =>
      addresses.length === 0
        ? Effect.void
        : sql`
            UPDATE cluster_messages
            WHERE processed = 0 AND (${sql.or(
              groupAddresses(addresses).map((group) =>
                sql.and([
                  sql`shard_id = ${group.shardId}`,
                  sql`entity_type = ${group.entityType}`,
                  sql.in(
                    "entity_id",
                    group.addresses.map((address) => address.entityId),
                  ),
                ]),
              ),
            )})
            SET last_read = NULL
          `.pipe(Effect.asVoid, ClusterError.PersistenceError.refail, withTracerDisabled),

    clearAddress: (address) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const reqRows = yield* sql<{ readonly id: bigint | number | string }>`
              GET cluster_messages
              WHERE entity_type = ${address.entityType} AND entity_id = ${address.entityId}
              SELECT id
            `;
            if (reqRows.length > 0) {
              yield* sql`
                DELETE cluster_replies
                WHERE ${sql.in(
                  "request_id",
                  reqRows.map((row) => toBigInt(row.id)),
                )}
              `;
            }
            yield* sql`
              DELETE cluster_messages
              WHERE entity_type = ${address.entityType} AND entity_id = ${address.entityId}
            `;
          }),
        )
        .pipe(Effect.asVoid, ClusterError.PersistenceError.refail, withTracerDisabled),

    deleteProcessed: Effect.fnUntraced(
      function* ({ completedBefore, entityType, limit }) {
        if (!(completedBefore > Snowflake.constEpochMillis - 2 ** 41)) return 0;
        const cutoff = Snowflake.make({
          timestamp: Math.min(Math.ceil(completedBefore), Snowflake.constEpochMillis + 2 ** 41),
          machineId: MachineId.make(0),
          sequence: 0,
        });
        const safeLimit = Math.max(0, Math.floor(limit));
        const rows = yield* sql<{ readonly id: bigint | number | string }>`
          GET cluster_messages
          WHERE entity_type = ${entityType}
            AND kind = ${messageKind.Request}
            AND processed = 1
            AND last_reply_id < ${toBigInt(cutoff)}
          ORDER BY last_reply_id ASC
          LIMIT ${sql.literal(String(safeLimit))}
          SELECT id
        `;
        if (rows.length === 0) return 0;
        const ids = rows.map((row) => toBigInt(row.id));
        yield* sql`DELETE cluster_replies WHERE ${sql.in("request_id", ids)}`;
        yield* sql`DELETE cluster_messages WHERE ${sql.in("request_id", ids)}`;
        return rows.length;
      },
      sql.withTransaction,
      Effect.provideService(SqlClient.SafeIntegers, true),
      ClusterError.PersistenceError.refail,
      withTracerDisabled,
    ),

    resetShards: (shardIds) =>
      sql`
        UPDATE cluster_messages
        WHERE ${sql.in("shard_id", shardIds)} AND processed = 0
        SET last_read = NULL
      `.pipe(Effect.asVoid, ClusterError.PersistenceError.refail, withTracerDisabled),

    withTransaction: (effect) =>
      sql.withTransaction(effect).pipe(Effect.catchIf(SqlError.isSqlError, Effect.die)),
  };

  return encoded;
}, withTracerDisabled);

export const layer = Layer.effect(
  MessageStorage.MessageStorage,
  Effect.flatMap(makeEncodedStorage(), MessageStorage.makeEncoded),
).pipe(Layer.provide(Snowflake.layerGenerator));

export const layerSingleRunner = Sharding.layer.pipe(
  Layer.provideMerge(Runners.layerNoop),
  Layer.provideMerge(layer),
  Layer.provide([RunnerStorage.layerMemory, RunnerHealth.layerNoop]),
  Layer.provide(ShardingConfig.layerFromEnv()),
);
