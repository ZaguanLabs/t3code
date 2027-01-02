import * as ProgressBuffer from "./ProgressBuffer.ts";
import { graphemeBounds } from "@t3tools/shared/graphemes";

import { IsoDateTime, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ThreadIssueLink } from "@t3tools/contracts/issue";
import {
  OrchestrationV2AppThreadJson,
  OrchestrationV2ThreadOpens,
  type OrchestrationV2SearchThreadsInput,
  type OrchestrationV2SearchThreadsResult,
  type OrchestrationV2ThreadShellSnapshot,
} from "@t3tools/contracts/orchestrationV2";
import {
  ThreadLinkedPullRequest,
  ThreadPullRequestLink,
} from "@t3tools/contracts/threadPullRequest";
import {
  OrchestrationThreadSearchSource,
  type OrchestrationSearchThreadsInput,
  type OrchestrationSearchThreadsResult,
} from "@t3tools/contracts/threadSearch";
import * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as SqlSchema from "effect/sql/SqlSchema";
import { CHAT_MARKDOWN_SANITIZE_SCHEMA } from "@t3tools/shared/markdownHast";
import { visitMarkdownLines } from "@t3tools/shared/markdownLinks";
import * as NodeHpqlClient from "@t3tools/shared/nodeHpqlClient";
import {
  EXACT_PHRASE_GAP,
  PHRASE_WORD_ACCENTS,
  messageSearchTokens,
  foldSearchQuery,
  rankMessageMatches,
  rankSearchItems,
  messageMatcher,
  scoreThreadSearch,
  type ThreadSearchSubject,
} from "@t3tools/shared/paletteSearch";
import { scriptNumber } from "@t3tools/shared/scriptNumber";
import {
  MESSAGE_USER_TOOL_NAME,
  SEND_TO_USER_TOOL_NAME,
  sentMessageFromToolItem,
} from "@t3tools/shared/toolOutput";
import { threadSearchPullRequests } from "@t3tools/shared/threadPullRequests";
import {
  unaccentedMessageSearchText,
  indexedMessageCondition,
  isCjkWord,
  nonPlaceholderMessageCondition,
  plainSearchText,
  searchableThreadCondition,
} from "./messageSearchIndex.ts";
import { loadOlderSettledThreadsPage } from "./ShellStream.ts";
import { withoutWebhookUrlToken } from "../scheduledTasks/webhookUrlToken.ts";

// When the user last wrote in the thread aliased `threads`, as the clients
// rank recency; agent notices and scheduled task prompts in the user role do not count.
const latestUserMessageAt = (sql: SqlClient.SqlClient) => sql`(
  GET orchestration_v2_projection_messages AS messages
  WHERE messages.thread_id = threads.thread_id
    AND messages.role = 'user'
    AND COALESCE(json_extract(messages.payload_json, '$.createdBy'), 'user') = 'user'
    AND json_extract(messages.payload_json, '$.scheduledTaskId') IS NULL
  ORDER BY messages.updated_at DESC, messages.message_id DESC
  LIMIT 1
  SELECT messages.updated_at
)`;

const hasAnyUserRoleMessage = (sql: SqlClient.SqlClient) => sql`CASE WHEN EXISTS (
  GET orchestration_v2_projection_messages AS messages
  WHERE messages.thread_id = threads.thread_id
    AND messages.role = 'user'
  SELECT 1
) THEN 1 ELSE 0 END`;

export class ThreadSearchError extends Schema.TaggedError<ThreadSearchError>()(
  "ThreadSearchError",
  {
    operation: Schema.Literals(["query", "decode"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Thread search ${this.operation} failed.`;
  }
}

const TokenList = Schema.fromJsonString(Schema.Array(Schema.String));
const SearchRequest = Schema.Struct({
  /** Native HPQL trigram FULLTEXT query, or null when it cannot serve the query. */
  match: Schema.NullOr(Schema.String),
  /** Native HPQL unicode_cjk FULLTEXT query, or null. With both null, search scans recent messages. */
  cjkMatch: Schema.NullOr(Schema.String),
  /** Candidate message IDs produced by HPQL native `ftsSearchAsync`, or null for scan mode. */
  candidateMessageIds: Schema.optional(Schema.NullOr(TokenList)),
  /** Tokens every hit must contain, as typed or as their GLOB folding case and Latin accents. */
  substrings: Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        token: Schema.String,
        asciiToken: Schema.optional(Schema.String),
        accentInsensitive: Schema.String,
        needsGlob: Schema.Boolean,
      }),
    ),
  ),
  /** For each short word outside ASCII and folded Latin letters, the spellings a hit must contain one of. */
  shortSpellings: Schema.fromJsonString(Schema.Array(Schema.Array(Schema.String))),
  /** How many of the newest hits to read. */
  hitLimit: Schema.Number,
  projectIds: Schema.NullOr(TokenList),
  /** Threads the caller already lists, left out before the hit limit. */
  excludedThreadIds: TokenList,
});
const SearchRow = Schema.Struct({
  messageId: MessageId,
  threadId: ThreadId,
  projectId: ProjectId,
  source: OrchestrationThreadSearchSource,
  text: Schema.String,
  hasSearchText: Schema.Number,
  messageCreatedAt: Schema.NullOr(IsoDateTime),
});

const CaptainMessagesRequest = Schema.Struct({
  projectIds: Schema.NullOr(TokenList),
  excludedThreadIds: TokenList,
});
const CaptainMessageRow = Schema.Struct({
  itemId: Schema.String,
  threadId: ThreadId,
  projectId: ProjectId,
  call: Schema.fromJsonString(Schema.Tuple([Schema.NullOr(Schema.String), Schema.Unknown])),
  sentAt: IsoDateTime,
});

const ThreadOpensRow = Schema.Struct({
  threadId: ThreadId,
  opens: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
  latestUserMessageAt: Schema.NullOr(IsoDateTime),
  hasAnyUserRoleMessage: Schema.Number,
  createdBy: Schema.NullOr(Schema.String),
  settledOverride: Schema.NullOr(Schema.String),
  pinnedAt: Schema.NullOr(Schema.String),
});
const decodeThreadOpens = Schema.decodeUnknownOption(
  Schema.fromJsonString(OrchestrationV2ThreadOpens),
);

const SNIPPET_LENGTH = 240;
const MESSAGE_HIT_LIMIT = 2000;
const MESSAGE_CANDIDATE_LIMIT = 10_000;
const MESSAGE_SCAN_LIMIT = 20_000;
const NON_ASCII = /[\u0080-\uffff]/;

function shortTokenSpellings(token: string): ReadonlyArray<string> {
  const chars = Array.from(token);
  const forms = (char: string, index: number) => {
    if (char === "σ" || char === "ς") {
      return index > 0 && index === chars.length - 1 ? ["σ", "ς", "Σ"] : [char, "Σ"];
    }
    const plain = char.normalize("NFD").replace(/\p{M}/gu, "");
    const accented = /^[a-z]$/.test(char) ? (accentedForms.get(char) ?? []) : [];
    return [char, char.toUpperCase(), plain, plain.toUpperCase(), ...accented];
  };
  const spellings = chars.reduce<ReadonlyArray<string>>(
    (prefixes, char, index) =>
      prefixes.flatMap((prefix) => forms(char, index).map((form) => prefix + form)),
    [""],
  );
  return [...new Set(spellings.flatMap((spelling) => [spelling, spelling.normalize("NFC")]))];
}

const accentedForms = Map.groupBy(
  [
    ...Array.from({ length: 0x250 - 0xc0 }, (_, offset) => String.fromCharCode(0xc0 + offset)),
    ...Array.from({ length: 0x1f00 - 0x1e00 }, (_, offset) => String.fromCharCode(0x1e00 + offset)),
  ].filter((char) => /^[a-z]$/.test(foldSearchQuery(char))),
  (char) => foldSearchQuery(char),
);
const ACCENTED_LATIN = new Set([...accentedForms.values()].flat());
const isLatinSubstringToken = (token: string) =>
  Array.from(token).every((char) => !NON_ASCII.test(char) || ACCENTED_LATIN.has(char));

const MESSAGE_HOLDS_ACCENTED_LATIN = [
  ...new Set(Array.from(ACCENTED_LATIN, (char) => Buffer.from(char).toString("hex", 0, 1))),
]
  .map((lead) => `instr(CAST(message.text AS BLOB), UNHEX('${lead}')) > 0`)
  .join(" OR ");

function accentInsensitiveGlob(token: string): string {
  const pattern = Array.from(token, (char) => {
    const letter = foldSearchQuery(char);
    if (/^[a-z]$/.test(letter)) {
      return `[${letter}${letter.toUpperCase()}${accentedForms.get(letter)?.join("") ?? ""}]`;
    }
    if (char === "σ" || char === "ς") return "[σςΣ]";
    const upper = char.toUpperCase();
    if (upper !== char && upper.length === char.length) return `[${char}${upper}]`;
    return /[*?[]/.test(char) ? `[${char}]` : char;
  });
  return `*${pattern.join("")}*`;
}

function buildMessageSearch(
  query: string,
  hasIndex: boolean,
  hasCjkIndex: boolean,
): Omit<
  typeof SearchRequest.Type,
  "projectIds" | "excludedThreadIds" | "candidateMessageIds"
> | null {
  const { long, short, words, exact } = messageSearchTokens(query);
  if (long.length === 0) return null;
  const quoted = (tokens: ReadonlyArray<string>) =>
    tokens.map((token) => `"${token.replaceAll('"', '""').replaceAll("ς", "σ")}"`).join(" ");
  const indexed = hasIndex && long.every((token) => Array.from(token).length >= 3);
  const cjkWords = !indexed && hasCjkIndex ? long.filter(isCjkWord) : [];
  const trigramWords =
    !indexed && hasIndex
      ? long.filter((token) => !isCjkWord(token) && Array.from(token).length >= 3)
      : [];
  const narrowing = short.filter(isLatinSubstringToken);
  const phrases = quoted(long);
  const near =
    exact && long.length > 1
      ? words.join(" ").length + (words.length - 1) * (EXACT_PHRASE_GAP + PHRASE_WORD_ACCENTS)
      : null;
  const match = indexed
    ? near === null
      ? phrases
      : `NEAR(${phrases}, ${near})`
    : trigramWords.length > 0 && cjkWords.length > 0
      ? quoted(trigramWords)
      : null;
  return {
    match,
    cjkMatch: cjkWords.length === 0 ? null : cjkWords.join(" "),
    hitLimit: exact && words.length > 1 ? MESSAGE_CANDIDATE_LIMIT : MESSAGE_HIT_LIMIT,
    substrings: (indexed
      ? narrowing
      : [...long.filter((token) => token.length > 2 || !cjkWords.includes(token)), ...narrowing]
    ).map((token) => ({
      token,
      asciiToken:
        NON_ASCII.test(token) && !token.includes("\0") && isLatinSubstringToken(token)
          ? Array.from(token, (char) =>
              ACCENTED_LATIN.has(char) ? foldSearchQuery(char) : char,
            ).join("")
          : undefined,
      accentInsensitive: accentInsensitiveGlob(token),
      needsGlob: Array.from(token).some(
        (char) => ACCENTED_LATIN.has(char) || (NON_ASCII.test(char) && char.toUpperCase() !== char),
      ),
    })),
    shortSpellings: short.filter((token) => !isLatinSubstringToken(token)).map(shortTokenSpellings),
  };
}

const SNIPPET_LEAD = 24;
const SNIPPET_MARKS =
  /`+|\*\*|\n[^\S\n]*\n|(?<!\\)(?:<(su[bp])>([\d+− -]+)<\/\1>|<!--(?:(?!-->|<!--)[^`\n])*-->|<\/?([a-z][a-z0-9]*)(?:[^\S\n]+(?:autofocus|checked|compact|disabled|hidden|inert|ismap|itemscope|multiple|noshade|nowrap|open|readonly|required|reversed|[a-z][\w:-]*=(?:"[^"`\n]*"|'[^'`\n]*'|[^\s"'=<>`]+)))*[^\S\n]*\/?>)/g;
const SNIPPET_TAGS = new Set(CHAT_MARKDOWN_SANITIZE_SCHEMA.tagNames);
const SNIPPET_INLINE_TAG =
  /^(?:a|b|code|del|em|i|ins|kbd|q|s|samp|span|strike|strong|su[bp]|tt|var)$/;

const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;
const ATTACHED = /^[\p{Mark}\p{Emoji_Modifier}\u200d]/u;

const isSimpleGrapheme = (code: number) =>
  code < 0x80 || (code >= 0x30a0 && code <= 0x30ff) || (code >= 0x4e00 && code <= 0x9fff);

function hasSimpleGraphemesAround(text: string, index: number): boolean {
  return isSimpleGrapheme(text.charCodeAt(index - 1)) && isSimpleGrapheme(text.charCodeAt(index));
}

function sliceWithoutMarks(text: string, start: number, end: number): string {
  // Only delimiters overlapping this slice can remove characters from it.
  const excerpt = text.slice(start, end);
  if (!/[*`<>]/.test(excerpt)) return excerpt;
  // A missed blank line only widens the context; the scan below finds every paragraph break.
  const from = Math.max(0, text.lastIndexOf("\n\n", start), text.lastIndexOf("\n\r\n", start));
  const breaks = [text.indexOf("\n\n", end - 1), text.indexOf("\n\r\n", end - 1)];
  const to = Math.max(end, Math.min(text.length, ...breaks.filter((index) => index !== -1)));
  const context = text.slice(from, to);
  const marks = Array.from(context.matchAll(SNIPPET_MARKS), (found) => ({
    at: found.index,
    mark: found[0],
    script: found[1] && scriptNumber(found[1], found[2]!),
    tag: found[3],
  }));
  const codeLines: Array<{ start: number; end: number }> = [];
  if (/ {4}|\t|```|~~~/.test(text)) {
    visitMarkdownLines(text.slice(0, to), (line, lineStart, code) => {
      if (code && lineStart + line.length > from)
        codeLines.push({ start: lineStart - from, end: lineStart - from + line.length });
    });
  }
  const codeClosers = new Map<number, number>();
  const laterRuns = new Map<string, number>();
  for (let index = marks.length - 1; index >= 0; index--) {
    const mark = marks[index]!.mark;
    if (mark.startsWith("\n")) {
      laterRuns.clear();
    } else if (mark.startsWith("`")) {
      const closer = laterRuns.get(mark);
      if (closer !== undefined) codeClosers.set(index, closer);
      laterRuns.set(mark, index);
    }
  }
  const hidden = new Map<number, string>();
  const openTags = new Map<string, number[]>();
  let opener: number | undefined;
  let codeLine = 0;
  for (let index = 0; index < marks.length; index++) {
    const { at, mark, script, tag } = marks[index]!;
    while (codeLine < codeLines.length && codeLines[codeLine]!.end <= at) codeLine++;
    if (mark.startsWith("\n")) {
      opener = undefined;
    } else if (!mark.startsWith("```") && (codeLines[codeLine]?.start ?? Infinity) <= at) {
      continue;
    } else if (mark.startsWith("`")) {
      const closer = codeClosers.get(index);
      if (closer !== undefined) {
        hidden.set(index, "").set(closer, "");
        index = closer;
      } else if (
        mark.length >= 3 &&
        /(?:^|\n) {0,3}$/.test(context.slice(Math.max(0, at - 4), at))
      ) {
        // A fence may run to the end of a block; an unmatched inline mark is literal text.
        hidden.set(index, "");
      }
    } else if (tag !== undefined) {
      if (!SNIPPET_TAGS.has(tag)) continue;
      const space = SNIPPET_INLINE_TAG.test(tag) ? "" : " ";
      if (tag.length === 1) {
        // A lone <a> or Vec<b> is text, so a bare one-letter tag goes only with its closer.
        const open = openTags.get(tag) ?? [];
        openTags.set(tag, open);
        if (mark.startsWith("</")) {
          const paired = open.pop();
          if (paired !== undefined) hidden.set(paired, space);
        } else {
          open.push(index);
          if (mark.length === 3) continue;
        }
      }
      hidden.set(index, space);
    } else if (mark.startsWith("<")) {
      if (script !== null) hidden.set(index, script ?? "");
    } else if (context[at - 1] === "/" && context[at + 2] === "/") {
      // A globstar in a path like src/**/a.ts is literal.
      continue;
    } else if (opener !== undefined && /\S/.test(context[at - 1] ?? " ")) {
      hidden.set(opener, "").set(index, "");
      opener = undefined;
    } else if (/\S/.test(context[at + 2] ?? " ")) {
      opener = index;
    }
  }
  const last = end - from;
  let cursor = start - from;
  let shown = "";
  for (const [index, replacement] of Array.from(hidden).sort(([a], [b]) => a - b)) {
    const { at, mark } = marks[index]!;
    if (at >= last) break;
    if (at + mark.length <= cursor) continue;
    shown += context.slice(cursor, Math.max(cursor, at)) + replacement;
    cursor = at + mark.length;
  }
  return shown + context.slice(cursor, last);
}

/**
 * Up to 240 characters starting a few words before the match at `matchStart`,
 * whitespace collapsed, with ellipses where the text was cut. The client finds
 * the highlights again in the result.
 */
export function buildSearchSnippet(text: string, matchStart: number): string {
  let start = Math.max(0, matchStart - SNIPPET_LEAD);
  const wordStart = text.slice(start, matchStart).search(/\s/);
  if (start > 0 && wordStart !== -1) start += wordStart + 1;
  // Cut between characters, not inside an emoji's surrogate pair or before a detached mark.
  while (
    start < matchStart &&
    (isLowSurrogate(text.charCodeAt(start)) || ATTACHED.test(text.slice(start, start + 2)))
  )
    start++;
  if (start > 0 && start < text.length && !hasSimpleGraphemesAround(text, start)) {
    // Start at a pair that resets flag pairing. Starting at LF also resets it.
    let segmentStart = start;
    while (segmentStart > 0 && !hasSimpleGraphemesAround(text, segmentStart)) {
      segmentStart--;
    }
    const segmentEnd = Math.min(text.length, start + SNIPPET_LENGTH * 2);
    const grapheme = graphemeBounds(text.slice(segmentStart, segmentEnd), start - segmentStart);
    const beforeGrapheme = segmentStart + grapheme.start;
    if (beforeGrapheme < start) {
      const afterGrapheme = segmentStart + grapheme.end;
      if (afterGrapheme <= matchStart) {
        start = afterGrapheme;
      } else if (matchStart - beforeGrapheme <= SNIPPET_LEAD) {
        start = beforeGrapheme;
      }
    }
  }
  // Collapsing whitespace shortens the text, so read more of it.
  let rawEnd = Math.min(text.length, start + SNIPPET_LENGTH * 2);
  if (rawEnd < text.length) {
    if (text[rawEnd - 1] === "\r" && text[rawEnd] === "\n") {
      rawEnd++;
    } else if (!hasSimpleGraphemesAround(text, rawEnd)) {
      rawEnd =
        start + graphemeBounds(text.slice(start, rawEnd + SNIPPET_LENGTH), rawEnd - start - 1).end;
    }
  }
  const shown = sliceWithoutMarks(text, start, rawEnd).replace(/\s+/g, " ").trim();
  // Stop between grapheme clusters: half a flag or a joined emoji draws as another character.
  let end = Math.min(shown.length, SNIPPET_LENGTH - 2);
  if (end < shown.length && !hasSimpleGraphemesAround(shown, end)) {
    end = graphemeBounds(shown, end).start;
  }
  const cut = end < shown.length || rawEnd < text.length;
  return `${start > 0 ? "…" : ""}${shown.slice(0, end)}${cut ? "…" : ""}`;
}

export const olderSettledTitleCandidatesQuery = (
  sql: SqlClient.SqlClient,
  { before, projectIds }: { readonly before: string; readonly projectIds: string | null },
) => sql`
  GET orchestration_v2_projection_threads AS threads
  INNER JOIN projection_projects AS projects
    ON projects.project_id = threads.project_id
  WHERE (CASE WHEN json_valid(threads.payload_json) = 1 THEN json_extract(threads.payload_json, '$.settledOverride') END) = 'settled'
    AND (CASE WHEN json_valid(threads.payload_json) = 1 THEN json_extract(threads.payload_json, '$.settledAt') END) < ${before}
    AND ${searchableThreadCondition(sql, "threads")}
    AND projects.deleted_at IS NULL
    ${projectIds === null ? sql`` : sql`AND threads.project_id IN (GET json_each(${projectIds}) SELECT value)`}
  SELECT
    threads.thread_id AS id,
    CAST(json_extract(
      threads.payload_json,
      '$.title', '$.branch', '$.pullRequests', '$.linkedPullRequest', '$.branchPullRequest',
      '$.issues', '$.opens', '$.createdAt', '$.createdBy', '$.pinnedAt'
    ) AS TEXT) AS fields,
    projects.title AS projectTitle
`;

export const messageHitsQuery = (
  sql: SqlClient.SqlClient,
  {
    match,
    cjkMatch,
    candidateMessageIds,
    substrings,
    shortSpellings,
    hitLimit,
    projectIds,
    excludedThreadIds,
  }: typeof SearchRequest.Encoded,
) => {
  const hasCandidates = candidateMessageIds !== undefined && candidateMessageIds !== null;
  const indexMatch = cjkMatch ?? match;
  const substringMissWithGlob = sql`
    instr(lower(message.text), json_extract(substring.value, '$.token')) = 0
      AND NOT (
        (json_extract(substring.value, '$.needsGlob') OR ${sql.literal(MESSAGE_HOLDS_ACCENTED_LATIN)})
        AND message.text GLOB json_extract(substring.value, '$.accentInsensitive')
      )
  `;
  const substringMiss = substrings.includes('"asciiToken":')
    ? sql`CASE
        WHEN json_extract(substring.value, '$.asciiToken') IS NOT NULL
          AND char_length(message.text) = octet_length(message.text)
        THEN instr(lower(message.text), json_extract(substring.value, '$.asciiToken')) = 0
        ELSE ${substringMissWithGlob}
      END`
    : substringMissWithGlob;

  const visibleThreads = sql`
    GET orchestration_v2_projection_threads AS threads
    INNER JOIN projection_projects AS projects
      ON projects.project_id = threads.project_id
    WHERE ${searchableThreadCondition(sql, "threads")}
      AND projects.deleted_at IS NULL
      ${projectIds === null ? sql`` : sql`AND threads.project_id IN (GET json_each(${projectIds}) SELECT value)`}
      AND threads.thread_id NOT IN (GET json_each(${excludedThreadIds}) SELECT value)
    SELECT threads.thread_id, threads.project_id
  `;

  return sql`
    WITH eligible AS (${visibleThreads})
    ${
      hasCandidates
        ? sql`
          GET json_each(${candidateMessageIds}) AS hit
          INNER JOIN orchestration_v2_projection_messages AS messages
            ON messages.message_id = hit.value
          INNER JOIN eligible ON eligible.thread_id = messages.thread_id
          WHERE ${nonPlaceholderMessageCondition(sql)}
        `
        : sql`
          GET orchestration_v2_projection_messages AS messages SCAN
          INNER JOIN eligible ON eligible.thread_id = messages.thread_id
          WHERE ${indexedMessageCondition(sql)}
        `
    }
      AND messages.message_id NOT LIKE 'async-answer:%'
      -- What a captain writes is hidden from the user, so a hit there would show text they never
      -- saw. captainMessagesQuery reads what it sent them.
      AND NOT (
        messages.role = 'assistant'
        AND EXISTS (
          GET orchestration_v2_projection_threads AS captain
          WHERE captain.thread_id = messages.thread_id
            AND messages.created_at >= json_extract(captain.payload_json, '$.captain.promotedAt')
          SELECT 1
        )
      )
      -- Nor can they reach a rolled-back turn, or a message of a stopped turn
      -- that no shown item carries, such as a queued prompt that never ran.
      AND NOT EXISTS (
        GET orchestration_v2_projection_runs AS runs
        WHERE runs.run_id = messages.run_id
          AND (
            runs.status = 'rolled_back'
            OR (
              runs.status = 'cancelled'
              AND NOT EXISTS (
                GET orchestration_v2_projection_turn_items AS items
                WHERE items.thread_id = messages.thread_id
                  AND items.type IN ('user_message', 'assistant_message')
                  AND json_valid(items.payload_json) = 1
                  AND json_extract(items.payload_json, '$.messageId') = messages.message_id
                  AND items.run_id = runs.run_id
                  AND (
                    json_extract(items.payload_json, '$.inputIntent') IS NOT 'queued_turn'
                    OR json_extract(runs.payload_json, '$.startedAt') IS NOT NULL
                  )
                SELECT 1
              )
            )
          )
        SELECT 1
      )
      ${
        substrings === "[]"
          ? sql``
          : sql`
            AND NOT EXISTS (
              GET (GET json_each('[null]') SELECT ${unaccentedMessageSearchText(sql)} AS text) AS message
              CROSS JOIN json_each(${substrings}) AS substring
              WHERE ${substringMiss}
              SELECT 1
            )
          `
      }
      ${
        shortSpellings === "[]"
          ? sql``
          : sql`
            AND NOT EXISTS (
              GET (GET json_each('[null]') SELECT ${unaccentedMessageSearchText(sql)} AS text) AS message
              CROSS JOIN json_each(${shortSpellings}) AS token
              WHERE NOT EXISTS (
                GET json_each(token.value) AS spelling
                WHERE instr(message.text, spelling.value) > 0
                SELECT 1
              )
              SELECT 1
            )
          `
      }
    ORDER BY messages.created_at DESC, messages.message_id DESC
    LIMIT ${sql.literal(String(Math.max(0, Math.trunc(indexMatch === null ? Math.min(hitLimit, MESSAGE_SCAN_LIMIT) : hitLimit))))}
    SELECT
      messages.message_id AS messageId,
      messages.thread_id AS threadId,
      eligible.project_id AS projectId,
      messages.role AS source,
      COALESCE(messages.search_text, json_extract(messages.payload_json, '$.text')) AS text,
      CASE WHEN messages.search_text IS NOT NULL THEN 1 ELSE 0 END AS hasSearchText,
      messages.created_at AS messageCreatedAt
  `;
};

// How many of the newest messages captains sent a search reads. They sit in tool items, outside
// the message indexes, and only captains have them.
const CAPTAIN_MESSAGE_LIMIT = 1000;

/** What captains told the user. The item index passes over every other item without its payload. */
const captainMessagesQuery = (
  sql: SqlClient.SqlClient,
  { projectIds, excludedThreadIds }: typeof CaptainMessagesRequest.Encoded,
) => sql`
  GET orchestration_v2_projection_threads AS threads SCAN
  INNER JOIN projection_projects AS projects
    ON projects.project_id = threads.project_id
  INNER JOIN orchestration_v2_projection_turn_items AS item
    ON item.thread_id = threads.thread_id
  LEFT JOIN orchestration_v2_projection_runs AS runs
    ON runs.run_id = item.run_id
  WHERE ${searchableThreadCondition(sql, "threads")}
    AND (
      json_type(threads.payload_json, '$.captain') = 'object'
      OR json_type(threads.payload_json, '$.captainEndedAt') = 'text'
    )
    AND projects.deleted_at IS NULL
    ${projectIds === null ? sql`` : sql`AND threads.project_id IN (GET json_each(${projectIds}) SELECT value)`}
    AND threads.thread_id NOT IN (GET json_each(${excludedThreadIds}) SELECT value)
    -- Spelled as the partial index's predicate, so it serves this read.
    AND item.inline_work_output >= 0
    AND item.inline_work_output = 1
    AND item.type = 'dynamic_tool'
    AND item.status = 'completed'
    AND runs.status IS NOT 'rolled_back'
    -- Other tools' output must not use up the limit. OpenCode sends through "execute".
    AND (
      json_extract(item.payload_json, '$.toolName') LIKE ${`%${MESSAGE_USER_TOOL_NAME}%`}
      OR json_extract(item.payload_json, '$.toolName') LIKE ${`%${SEND_TO_USER_TOOL_NAME}%`}
      OR json_extract(item.payload_json, '$.toolName') = 'execute'
    )
  ORDER BY item.updated_at DESC
  LIMIT ${CAPTAIN_MESSAGE_LIMIT}
  SELECT
    item.turn_item_id AS itemId,
    item.thread_id AS threadId,
    threads.project_id AS projectId,
    CAST(json_array(json_extract(item.payload_json, '$.toolName'), json_extract(item.payload_json, '$.output')) AS TEXT) AS call,
    item.updated_at AS sentAt
`;

const LatestUserMessageRow = Schema.Struct({
  threadId: ThreadId,
  latestUserMessageAt: Schema.NullOr(IsoDateTime),
  hasAnyUserRoleMessage: Schema.Number,
});

export interface ThreadSearchHit {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly source: "title" | OrchestrationThreadSearchSource;
  readonly snippet?: string;
  readonly messageCreatedAt?: string | null;
}

export class ThreadSearch extends Context.Service<
  ThreadSearch,
  {
    readonly search: (
      input: OrchestrationSearchThreadsInput &
        Pick<OrchestrationV2SearchThreadsInput, "projectIds">,
    ) => Effect.Effect<OrchestrationSearchThreadsResult, ThreadSearchError>;
    readonly searchThreads: (
      input: OrchestrationSearchThreadsInput & { readonly projectId?: ProjectId | undefined },
    ) => Effect.Effect<{ readonly matches: ReadonlyArray<ThreadSearchHit> }, ThreadSearchError>;
    readonly searchOlderSettled: (input: {
      readonly query: string;
      readonly before: string;
      readonly projectIds?: ReadonlyArray<ProjectId> | undefined;
      readonly environmentLabel?: string | undefined;
      readonly messageThreadIds: ReadonlyArray<ThreadId>;
    }) => Effect.Effect<ReadonlyArray<ThreadId>, ThreadSearchError>;
  }
>()("t3/orchestration-v2/ThreadSearch") {}

const OLDER_SETTLED_TITLE_ROWS = 15;

const OlderSettledTitleRow = Schema.Struct({
  id: ThreadId,
  fields: Schema.String,
  projectTitle: Schema.String,
});
const decodeOlderSettledFields = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Tuple([
      Schema.String,
      Schema.NullOr(Schema.String),
      Schema.NullOr(Schema.Array(ThreadPullRequestLink)),
      Schema.NullOr(ThreadLinkedPullRequest),
      Schema.NullOr(ThreadLinkedPullRequest),
      Schema.NullOr(Schema.Array(ThreadIssueLink)),
      Schema.Unknown,
      IsoDateTime,
      Schema.NullOr(Schema.String),
      Schema.NullOr(Schema.String),
    ]),
  ),
);
const decodeOpensValue = Schema.decodeUnknownOption(OrchestrationV2ThreadOpens);
const decodeOpens = (rawOpens: unknown) =>
  rawOpens === null ? null : Option.getOrNull(decodeOpensValue(rawOpens));

const TitleCandidateRow = Schema.Struct({
  id: ThreadId,
  fields: Schema.String,
  projectTitle: Schema.String,
});
const appThreadFields = OrchestrationV2AppThreadJson.fields;
const decodeTitleCandidateFields = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Tuple([
      appThreadFields.id,
      appThreadFields.projectId,
      appThreadFields.title,
      appThreadFields.branch,
      Schema.NullOr(Schema.Array(ThreadPullRequestLink)),
      Schema.NullOr(ThreadLinkedPullRequest),
      Schema.NullOr(ThreadLinkedPullRequest),
      Schema.NullOr(Schema.Array(ThreadIssueLink)),
      Schema.Unknown,
      appThreadFields.createdAt,
      appThreadFields.createdBy,
      Schema.NullOr(Schema.DateTimeUtcFromString),
      Schema.NullOr(Schema.Literals(["settled", "active"])),
    ]),
  ),
);

const SUBJECTS_KEPT = 20_000;
const SUBJECT_CHARS_KEPT = 8_000_000;

interface CachedSubject {
  readonly fields: string;
  readonly projectTitle: string;
  readonly createdAt: string;
  readonly createdBy: string | null;
  readonly base: ThreadSearchSubject & { readonly id: ThreadId };
}

interface OlderSettledSubject extends CachedSubject {
  readonly environmentLabel: string | null;
}

interface TitleCandidateSubject extends CachedSubject {
  readonly projectId: ProjectId;
  readonly title: string;
}

const subjectWithLatest = (
  subject: CachedSubject,
  latest: { readonly latestUserMessageAt: string | null; readonly hasAnyUserRoleMessage: number },
): ThreadSearchSubject =>
  latest.latestUserMessageAt === null && latest.hasAnyUserRoleMessage === 0
    ? subject.base
    : {
        ...subject.base,
        activityAt: Date.parse(latest.latestUserMessageAt ?? subject.createdAt),
        untouchedAutomated: isUntouchedAutomated(
          subject.createdBy,
          latest.latestUserMessageAt,
          latest.hasAnyUserRoleMessage,
          subject.base.opens ?? null,
        ),
      };

const reuseSubjects = Effect.fn("ThreadSearch.reuseSubjects")(function* <
  Row extends { readonly id: ThreadId; readonly fields: string; readonly projectTitle: string },
  S extends CachedSubject,
  E,
>(
  rows: ReadonlyArray<Row>,
  previous: ReadonlyMap<ThreadId, S>,
  isCurrent: (kept: S) => boolean,
  build: (row: Row) => Effect.Effect<S, E>,
) {
  const subjects: S[] = [];
  const next = new Map<ThreadId, S>();
  let chars = 0;
  for (const row of rows) {
    const kept = previous.get(row.id);
    const subject =
      kept !== undefined &&
      kept.fields === row.fields &&
      kept.projectTitle === row.projectTitle &&
      isCurrent(kept)
        ? kept
        : yield* build(row);
    subjects.push(subject);
    next.set(row.id, subject);
    chars += row.fields.length + row.projectTitle.length;
  }
  const kept =
    next.size <= SUBJECTS_KEPT && chars <= SUBJECT_CHARS_KEPT ? next : new Map<ThreadId, S>();
  return { subjects, kept };
});

const sameScope = (
  left: ReadonlyArray<ProjectId> | undefined,
  right: ReadonlyArray<ProjectId> | undefined,
) =>
  left === right ||
  (left !== undefined &&
    right !== undefined &&
    left.length === right.length &&
    left.every((projectId, index) => projectId === right[index]));

const isUntouchedAutomated = (
  createdBy: string | null | undefined,
  latestUserMessageAt: string | null,
  hasAnyUserRoleMessage: number,
  opens: ThreadSearchSubject["opens"],
): boolean =>
  latestUserMessageAt === null &&
  opens === null &&
  ((createdBy !== null && createdBy !== undefined && createdBy !== "user") ||
    hasAnyUserRoleMessage > 0);

/** @public */
export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const hpqlDb = NodeHpqlClient.getHpqlDatabase(sql);

  const searchRows = SqlSchema.findAll({
    Request: SearchRequest,
    Result: SearchRow,
    execute: (request) => messageHitsQuery(sql, request),
  });

  const captainMessages = SqlSchema.findAll({
    Request: CaptainMessagesRequest,
    Result: CaptainMessageRow,
    execute: (request) => captainMessagesQuery(sql, request),
  });

  const threadOpens = SqlSchema.findAll({
    Request: Schema.Struct({ threadIds: TokenList }),
    Result: ThreadOpensRow,
    execute: ({ threadIds }) => sql`
      GET orchestration_v2_projection_threads AS threads
      WHERE threads.thread_id IN (GET json_each(${threadIds}) SELECT value)
      SELECT
        threads.thread_id AS threadId,
        CAST(json_extract(threads.payload_json, '$.opens') AS TEXT) AS opens,
        json_extract(threads.payload_json, '$.createdAt') AS createdAt,
        ${latestUserMessageAt(sql)} AS latestUserMessageAt,
        ${hasAnyUserRoleMessage(sql)} AS hasAnyUserRoleMessage,
        json_extract(threads.payload_json, '$.createdBy') AS createdBy,
        json_extract(threads.payload_json, '$.settledOverride') AS settledOverride,
        json_extract(threads.payload_json, '$.pinnedAt') AS pinnedAt
    `,
  });

  const latestUserMessagesByThread = SqlSchema.findAll({
    Request: Schema.Struct({ threadIds: TokenList }),
    Result: LatestUserMessageRow,
    execute: ({ threadIds }) => sql`
      GET orchestration_v2_projection_threads AS threads
      WHERE threads.thread_id IN (GET json_each(${threadIds}) SELECT value)
      SELECT
        threads.thread_id AS threadId,
        ${latestUserMessageAt(sql)} AS latestUserMessageAt,
        ${hasAnyUserRoleMessage(sql)} AS hasAnyUserRoleMessage
    `,
  });

  const titleCandidates = SqlSchema.findAll({
    Request: Schema.Struct({ projectId: Schema.NullOr(ProjectId) }),
    Result: TitleCandidateRow,
    execute: ({ projectId }) => sql`
      GET orchestration_v2_projection_threads AS threads
      INNER JOIN projection_projects AS projects
        ON projects.project_id = threads.project_id
      WHERE ${projectId === null ? sql`` : sql`threads.project_id = ${projectId} AND`}
        ${searchableThreadCondition(sql, "threads")}
        AND projects.deleted_at IS NULL
      SELECT
        threads.thread_id AS id,
        CASE WHEN json_valid(threads.payload_json) = 1 THEN CAST(json_extract(
          threads.payload_json,
          '$.id', '$.projectId', '$.title', '$.branch', '$.pullRequests', '$.linkedPullRequest',
          '$.branchPullRequest', '$.issues', '$.opens', '$.createdAt', '$.createdBy', '$.pinnedAt',
          '$.settledOverride'
        ) AS TEXT) END AS fields,
        projects.title AS projectTitle
    `,
  });

  const olderSettledTitleCandidates = SqlSchema.findAll({
    Request: Schema.Struct({
      before: Schema.String,
      projectIds: Schema.NullOr(TokenList),
    }),
    Result: OlderSettledTitleRow,
    execute: (request) => olderSettledTitleCandidatesQuery(sql, request),
  });

  const olderSettledIds = SqlSchema.findAll({
    Request: Schema.Struct({
      before: Schema.String,
      threadIds: TokenList,
      projectIds: Schema.NullOr(TokenList),
    }),
    Result: Schema.Struct({ id: ThreadId }),
    execute: ({ before, threadIds, projectIds }) => sql`
      GET orchestration_v2_projection_threads AS threads
      WHERE threads.thread_id IN (GET json_each(${threadIds}) SELECT value)
        AND (CASE WHEN json_valid(threads.payload_json) = 1 THEN json_extract(threads.payload_json, '$.settledOverride') END) = 'settled'
        AND (CASE WHEN json_valid(threads.payload_json) = 1 THEN json_extract(threads.payload_json, '$.settledAt') END) < ${before}
        AND ${searchableThreadCondition(sql, "threads")}
        AND (${projectIds} IS NULL
          OR threads.project_id IN (GET json_each(${projectIds}) SELECT value))
      SELECT threads.thread_id AS id
    `,
  });

  const read = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    ProgressBuffer.flush(sql).pipe(
      Effect.andThen(sql.withTransaction(effect).pipe(NodeHpqlClient.readOnly)),
      Effect.mapError(
        (cause) =>
          new ThreadSearchError({
            operation: Schema.isSchemaError(cause) ? "decode" : "query",
            cause,
          }),
      ),
    );

  const searchMessages = Effect.fn("ThreadSearch.search")(function* (
    input: OrchestrationSearchThreadsInput & {
      readonly projectIds: ReadonlyArray<ProjectId> | null;
      readonly excludedThreadIds?: ReadonlySet<ThreadId>;
      readonly picks?: boolean;
    },
  ) {
    type Hit = {
      readonly row: typeof SearchRow.Type;
      readonly text: string;
      readonly quality: number;
      readonly offset: number;
    };
    const limit = input.limit ?? 50;
    const rows = yield* read(
      Effect.gen(function* () {
        const hasNativeFts = hpqlDb !== undefined;
        const messageSearch = buildMessageSearch(input.query, hasNativeFts, hasNativeFts);
        if (messageSearch === null) return [];
        let candidateMessageIds: ReadonlyArray<string> | null = null;
        if (
          hpqlDb !== undefined &&
          (messageSearch.cjkMatch !== null || messageSearch.match !== null)
        ) {
          // When a query combines >=3-char words with 2-char CJK words (e.g. "deploy 部署"),
          // query trigram first so selective non-CJK words narrow before a dense CJK bigram,
          // and intersect with unicode_cjk when both return hits.
          const runFts = (indexName: string, query: string) =>
            Effect.tryPromise({
              try: () =>
                hpqlDb.ftsSearchAsync("orchestration_v2_projection_messages", indexName, query, {
                  limit: MESSAGE_CANDIDATE_LIMIT,
                  mode: "and",
                  earlyStop: false,
                }),
              catch: (cause) =>
                new SqlError.SqlError({
                  reason: new SqlError.UnknownError({
                    cause,
                    message: `HPQL FTS search failed on ${indexName}`,
                    operation: "ftsSearch",
                  }),
                }),
            });
          if (messageSearch.cjkMatch !== null) {
            const cjkHits = yield* runFts("ft_message_cjk", messageSearch.cjkMatch);
            if (cjkHits.length === 0) {
              candidateMessageIds = [];
            } else if (cjkHits.length < MESSAGE_CANDIDATE_LIMIT || messageSearch.match === null) {
              // CJK postings fit within the candidate budget; SQL filters Latin/accented tokens cleanly.
              candidateMessageIds = cjkHits.map((h) => String(h.pk));
            } else {
              // Dense CJK bigram exceeded candidate budget; narrow with trigram for non-CJK >=3-char words.
              const triHits = yield* runFts("ft_message_trigram", messageSearch.match);
              candidateMessageIds = triHits.map((h) => String(h.pk));
            }
          } else {
            const hits = yield* runFts("ft_message_trigram", messageSearch.match!);
            candidateMessageIds = hits.map((h) => String(h.pk));
          }
        }

        const scope = {
          projectIds: input.projectIds,
          excludedThreadIds: [...(input.excludedThreadIds ?? [])],
        };
        const sent = yield* captainMessages(scope);
        const messageRows =
          candidateMessageIds !== null && candidateMessageIds.length === 0
            ? []
            : yield* searchRows({ ...messageSearch, candidateMessageIds, ...scope });
        return [
          ...messageRows,
          ...sent.flatMap((row): ReadonlyArray<typeof SearchRow.Type> => {
            const [toolName, output] = row.call;
            const text = sentMessageFromToolItem({ toolName, output });
            return text === undefined
              ? []
              : [
                  {
                    messageId: MessageId.make(row.itemId),
                    threadId: row.threadId,
                    projectId: row.projectId,
                    source: "assistant",
                    text,
                    hasSearchText: 0,
                    messageCreatedAt: row.sentAt,
                  },
                ];
          }),
        ];
      }),
    );
    const best = new Map<ThreadId, Hit>();
    const hitCounts = new Map<ThreadId, number>();
    const hitCount = (threadId: ThreadId) => hitCounts.get(threadId) ?? 1;
    const matchMessage = messageMatcher(input.query);
    for (const row of rows) {
      const readable = row.hasSearchText === 1 ? row.text : plainSearchText(row.text);
      const text = readable.includes("/hooks/") ? withoutWebhookUrlToken(readable) : readable;
      const match = matchMessage(text);
      if (match === null) continue;
      const current = best.get(row.threadId);
      if (current === undefined || match.quality > current.quality) {
        hitCounts.set(row.threadId, 1);
        best.set(row.threadId, { row, text, quality: match.quality, offset: match.offset });
      } else if (match.quality === current.quality) {
        hitCounts.set(row.threadId, hitCount(row.threadId) + 1);
        const hitIsUser = row.source === "user";
        const currentIsUser = current.row.source === "user";
        if (
          (hitIsUser && !currentIsUser) ||
          (hitIsUser === currentIsUser &&
            (current.row.messageCreatedAt ?? "").localeCompare(row.messageCreatedAt ?? "") < 0)
        ) {
          best.set(row.threadId, { row, text, quality: match.quality, offset: match.offset });
        }
      }
    }
    const opens = best.size === 0 ? [] : yield* read(threadOpens({ threadIds: [...best.keys()] }));
    const subjectById = new Map(
      opens.map((row): [ThreadId, ThreadSearchSubject] => {
        const decodedOpens = Option.getOrNull(decodeThreadOpens(row.opens));
        return [
          row.threadId,
          {
            title: "",
            activityAt: Date.parse(row.latestUserMessageAt ?? row.createdAt),
            opens: decodedOpens,
            untouchedAutomated: isUntouchedAutomated(
              row.createdBy,
              row.latestUserMessageAt,
              row.hasAnyUserRoleMessage,
              decodedOpens,
            ),
            settled: row.settledOverride === "settled",
            pinned: row.pinnedAt !== null,
          },
        ];
      }),
    );
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const ranked = rankMessageMatches(
      [...best.values()].map((hit) => ({
        ...hit,
        source: hit.row.source,
        hits: hitCount(hit.row.threadId),
        messageCreatedAt: hit.row.messageCreatedAt,
      })),
      (hit) => subjectById.get(hit.row.threadId),
      foldSearchQuery(input.query),
      now,
      { picks: input.picks ?? true },
    );
    return {
      matches: ranked.slice(0, limit).map(({ row, text, quality, offset }) => ({
        hits: hitCount(row.threadId),
        threadId: row.threadId,
        messageId: row.messageId,
        projectId: row.projectId,
        source: row.source,
        snippet: buildSearchSnippet(text, offset),
        messageCreatedAt: row.messageCreatedAt,
        quality,
      })),
    };
  });

  const search: ThreadSearch["Service"]["search"] = (input) =>
    searchMessages({ ...input, projectIds: input.projectIds ?? null });

  const rankTitles = Effect.fn("ThreadSearch.rankTitles")(function* <
    Row extends CachedSubject,
  >(input: {
    readonly candidates: ReadonlyArray<Row>;
    readonly normalizedQuery: string;
    readonly now: number;
    readonly picks: boolean;
  }) {
    const noTypoOptions = { typos: false, picks: input.picks } as const;
    const typoOptions = { typos: true, picks: input.picks } as const;
    const matched = rankSearchItems(input.candidates, (row, options) =>
      scoreThreadSearch(
        input.normalizedQuery,
        row.base,
        input.now,
        options.typos ? typoOptions : noTypoOptions,
      ),
    );
    if (matched.length <= 1) return matched;
    const latestRows = yield* read(
      latestUserMessagesByThread({ threadIds: matched.map(({ item }) => item.base.id) }),
    );
    if (
      latestRows.every((row) => row.latestUserMessageAt === null && row.hasAnyUserRoleMessage === 0)
    ) {
      return matched;
    }
    const latestById = new Map(latestRows.map((row) => [row.threadId, row] as const));
    return rankSearchItems(
      matched.map(({ item }) => item),
      (row, options) => {
        const latest = latestById.get(row.base.id);
        return scoreThreadSearch(
          input.normalizedQuery,
          latest === undefined ? row.base : subjectWithLatest(row, latest),
          input.now,
          options.typos ? typoOptions : noTypoOptions,
        );
      },
    );
  });

  let titleCandidateSubjects = new Map<ThreadId, TitleCandidateSubject>();
  const titleCandidateSubject = (row: typeof TitleCandidateRow.Type) =>
    decodeTitleCandidateFields(row.fields).pipe(
      Effect.map(
        ([
          id,
          projectId,
          title,
          branch,
          pullRequests,
          linkedPullRequest,
          branchPullRequest,
          issues,
          rawOpens,
          createdAt,
          createdBy,
          pinnedAt,
          settledOverride,
        ]): TitleCandidateSubject => {
          const opens = decodeOpens(rawOpens);
          const createdAtIso = DateTime.formatIso(createdAt);
          return {
            fields: row.fields,
            projectTitle: row.projectTitle,
            projectId,
            title,
            createdAt: createdAtIso,
            createdBy,
            base: {
              id,
              title,
              branch,
              projectTitle: row.projectTitle,
              pullRequests: threadSearchPullRequests({
                pullRequests: pullRequests ?? undefined,
                linkedPullRequest,
                branchPullRequest,
              }),
              ...(issues ? { issues } : {}),
              activityAt: Date.parse(createdAtIso),
              opens,
              untouchedAutomated: isUntouchedAutomated(createdBy, null, 0, opens),
              settled: settledOverride === "settled",
              pinned: pinnedAt !== null,
            },
          };
        },
      ),
      Effect.mapError((cause) => new ThreadSearchError({ operation: "decode", cause })),
    );

  const searchThreads: ThreadSearch["Service"]["searchThreads"] = Effect.fn(
    "ThreadSearch.searchThreads",
  )(function* (input) {
    const limit = input.limit ?? 50;
    const normalizedQuery = foldSearchQuery(input.query);
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const rows = yield* read(titleCandidates({ projectId: input.projectId ?? null }));
    const { subjects: candidates, kept } = yield* reuseSubjects(
      rows,
      titleCandidateSubjects,
      () => true,
      titleCandidateSubject,
    );
    titleCandidateSubjects = kept;
    const titleById = new Map(
      candidates.map((subject) => [subject.base.id, subject.title] as const),
    );
    const titleRanked = yield* rankTitles({
      candidates,
      normalizedQuery,
      now,
      picks: false,
    });
    const titleHits: ThreadSearchHit[] = titleRanked.slice(0, limit).map(({ item }) => ({
      threadId: item.base.id,
      projectId: item.projectId,
      title: item.title,
      source: "title",
    }));
    const shown = new Set(titleRanked.map(({ item }) => item.base.id));
    const { matches } = yield* searchMessages({
      query: input.query,
      limit: 50,
      projectIds: input.projectId === undefined ? null : [input.projectId],
      excludedThreadIds: shown,
      picks: false,
    });
    const messageHits = matches
      .filter((match) => titleById.has(match.threadId))
      .map(({ quality: _quality, hits: _hits, messageId: _messageId, ...match }) => ({
        ...match,
        title: titleById.get(match.threadId)!,
      }));
    const messageSlots = Math.min(messageHits.length, Math.floor(limit / 5));
    return {
      matches: [...titleHits.slice(0, limit - messageSlots), ...messageHits].slice(0, limit),
    };
  });

  let olderSettledSubjects = new Map<ThreadId, OlderSettledSubject>();
  let olderSettledCandidates: {
    readonly writes: number;
    readonly before: string;
    readonly projectIds: ReadonlyArray<ProjectId> | undefined;
    readonly environmentLabel: string | null;
    readonly subjects: ReadonlyArray<OlderSettledSubject>;
  } | null = null;
  const olderSettledSubject = (
    row: typeof OlderSettledTitleRow.Type,
    environmentLabel: string | null,
  ) =>
    decodeOlderSettledFields(row.fields).pipe(
      Effect.map(
        ([
          title,
          branch,
          pullRequests,
          linkedPullRequest,
          branchPullRequest,
          issues,
          rawOpens,
          createdAt,
          createdBy,
          pinnedAt,
        ]): OlderSettledSubject => {
          const opens = decodeOpens(rawOpens);
          return {
            fields: row.fields,
            projectTitle: row.projectTitle,
            environmentLabel,
            createdAt,
            createdBy,
            base: {
              id: row.id,
              title,
              branch,
              projectTitle: row.projectTitle,
              environmentLabel,
              pullRequests: threadSearchPullRequests({
                pullRequests: pullRequests ?? undefined,
                linkedPullRequest,
                branchPullRequest,
              }),
              ...(issues ? { issues } : {}),
              activityAt: Date.parse(createdAt),
              opens,
              untouchedAutomated: isUntouchedAutomated(createdBy, null, 0, opens),
              settled: true,
              pinned: pinnedAt !== null,
            },
          };
        },
      ),
      Effect.mapError((cause) => new ThreadSearchError({ operation: "decode", cause })),
    );

  const searchOlderSettled: ThreadSearch["Service"]["searchOlderSettled"] = Effect.fn(
    "ThreadSearch.searchOlderSettled",
  )(function* ({ query, before, projectIds, environmentLabel, messageThreadIds }) {
    const normalizedQuery = foldSearchQuery(query);
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const label = environmentLabel ?? null;
    const found = yield* read(
      Effect.gen(function* () {
        const readRows = olderSettledTitleCandidates({ before, projectIds: projectIds ?? null });
        const [, depth] = Option.getOrThrow(yield* Effect.serviceOption(sql.transactionService));
        if (depth > 0) return { rows: yield* readRows, writes: null };
        const writes = NodeHpqlClient.getHpqlWriteEpoch(sql);
        const cached = olderSettledCandidates;
        if (
          cached !== null &&
          cached.writes === writes &&
          cached.before === before &&
          sameScope(cached.projectIds, projectIds) &&
          cached.environmentLabel === label
        ) {
          return { subjects: cached.subjects };
        }
        return { rows: yield* readRows, writes };
      }),
    );
    let candidates: ReadonlyArray<OlderSettledSubject>;
    if ("subjects" in found) {
      candidates = found.subjects;
    } else {
      const reused = yield* reuseSubjects(
        found.rows,
        olderSettledSubjects,
        (subject) => subject.environmentLabel === label,
        (row) => olderSettledSubject(row, label),
      );
      candidates = reused.subjects;
      olderSettledSubjects = reused.kept;
      if (found.writes !== null) {
        olderSettledCandidates =
          reused.kept.size === candidates.length
            ? {
                writes: found.writes,
                before,
                projectIds: projectIds && [...projectIds],
                environmentLabel: label,
                subjects: candidates,
              }
            : null;
      }
    }
    const ranked = yield* rankTitles({
      candidates,
      normalizedQuery,
      now,
      picks: true,
    });
    const titleIds = ranked.slice(0, OLDER_SETTLED_TITLE_ROWS).map(({ item }) => item.base.id);
    const shown = new Set(titleIds);
    const messageCandidates = [...new Set(messageThreadIds)].filter((id) => !shown.has(id));
    const older =
      messageCandidates.length === 0
        ? new Set<ThreadId>()
        : new Set(
            (yield* read(
              olderSettledIds({
                before,
                threadIds: messageCandidates,
                projectIds: projectIds ?? null,
              }),
            )).map((row) => row.id),
          );
    return [...titleIds, ...messageCandidates.filter((id) => older.has(id))];
  });

  return ThreadSearch.of({ search, searchThreads, searchOlderSettled });
});

export const layer = Layer.effect(ThreadSearch, make);

export const searchThreadsWithOlderSettledRows = Effect.fn(
  "ThreadSearch.searchThreadsWithOlderSettledRows",
)(function* <E1, E2, E3, E4, E5>(input: {
  readonly request: OrchestrationV2SearchThreadsInput;
  readonly search: (
    input: Parameters<ThreadSearch["Service"]["search"]>[0],
  ) => Effect.Effect<OrchestrationSearchThreadsResult, E1>;
  readonly searchOlderSettled: (
    input: Parameters<ThreadSearch["Service"]["searchOlderSettled"]>[0],
  ) => Effect.Effect<ReadonlyArray<ThreadId>, E2>;
  readonly sql: SqlClient.SqlClient;
  readonly readThreads: (
    threadIds: ReadonlyArray<ThreadId>,
  ) => Effect.Effect<Effect.Effect<OrchestrationV2ThreadShellSnapshot, E4>, E3>;
  readonly latestSequence: Effect.Effect<number, E5>;
}) {
  const { olderSettledBefore, environmentLabel, titlesOnly, ...request } = input.request;
  const messages: OrchestrationV2SearchThreadsResult =
    titlesOnly === true ? { matches: [] } : yield* input.search(request);
  if (olderSettledBefore === undefined) return messages;
  const threadIds = yield* input.searchOlderSettled({
    query: request.query,
    before: olderSettledBefore,
    projectIds: request.projectIds,
    environmentLabel,
    messageThreadIds: messages.matches.map((match) => match.threadId),
  });
  const older = yield* loadOlderSettledThreadsPage({
    sql: input.sql,
    listThreads: Effect.succeed({ threadIds, counts: [] }),
    readThreads: input.readThreads,
    latestSequence: input.latestSequence,
  });
  return { ...messages, snapshotSequence: older.snapshotSequence, threads: older.threads };
});
