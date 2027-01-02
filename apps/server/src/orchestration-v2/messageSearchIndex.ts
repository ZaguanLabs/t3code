import { collectAssistantCitations } from "@t3tools/shared/assistantCitations";
import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerContextReferences";
import {
  inlineCodeRanges,
  markdownLinkDestinationScanner,
  visitMarkdownLines,
} from "@t3tools/shared/markdownLinks";
import { INDEX_DROPPED_ACCENTS } from "@t3tools/shared/paletteSearch";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import { EXCLUDED_THREAD_PREDICATE } from "../persistence/HpqlSchema.ts";

// ltrim needs the characters matched by isAttachmentOnlyBootstrapPrompt's \s explicitly.
const BOOTSTRAP_PREFIX_WHITESPACE =
  "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";

const nonPlaceholderMessageConditionSql = (row = "messages") => `
  CASE
    WHEN json_valid(${row}.payload_json) <> 1 THEN NULL
    WHEN substr(json_extract(${row}.payload_json, '$.text'), 1, 11) = 'Ultrathink:' COLLATE NOCASE
      THEN ltrim(substr(json_extract(${row}.payload_json, '$.text'), 12), '${BOOTSTRAP_PREFIX_WHITESPACE}')
    ELSE json_extract(${row}.payload_json, '$.text')
  END COLLATE BINARY <> '${ATTACHMENT_ONLY_BOOTSTRAP_PROMPT.replaceAll("'", "''")}'
`;

export const nonPlaceholderMessageCondition = (sql: SqlClient.SqlClient, row = "messages") =>
  sql.literal(nonPlaceholderMessageConditionSql(row));

/** Threads eligible for thread search (not archived, deleted, delegated, subagent, side chat, workflow step, or departed). */
export const searchableThreadCondition = (sql: SqlClient.SqlClient, alias = "threads") =>
  sql.literal(`(
    ${alias}.deleted_at IS NULL
    AND ${alias}.archived_at IS NULL
    AND NOT (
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
  )`);

export const indexedMessageConditionSql = (row = "messages") => `
  ${row}.streaming = 0
  AND json_valid(${row}.payload_json) = 1
  AND (
    ${row}.role = 'assistant'
    OR (
      ${row}.role = 'user'
      AND COALESCE(json_extract(${row}.payload_json, '$.createdBy'), 'user') = 'user'
    )
  )
  AND NOT EXISTS (
    GET orchestration_v2_projection_threads AS excluded_threads
    WHERE excluded_threads.thread_id = ${row}.thread_id
      AND ${EXCLUDED_THREAD_PREDICATE("excluded_threads")}
    SELECT 1
  )
  AND ${nonPlaceholderMessageConditionSql(row)}
`;

/**
 * Exclude attachment placeholders, generated notices, and non-searchable threads
 * (subagents, remote delegates, side chats, workflow steps, departed moves, archived, deleted).
 */
export const indexedMessageCondition = (sql: SqlClient.SqlClient, row = "messages") =>
  sql.literal(indexedMessageConditionSql(row));

// Curly apostrophes straight, as search folds a query, since iOS keyboards
// type "’" and others type "'".
const foldApostrophes = (text: string) => `replace(replace(${text}, '’', ''''), '‘', '''')`;

const readableText = (row: string) =>
  `COALESCE(${row}.search_text, json_extract(${row}.payload_json, '$.text'))`;

export const foldedMessageSearchTextSql = (row: string, hasSearchText: boolean) =>
  foldApostrophes(
    hasSearchText ? readableText(row) : `json_extract(${row}.payload_json, '$.text')`,
  );

// A file mention stores `__init__.py` as `[\_\_init\_\_.py](...)`; the index
// holds the label as it reads, so search can find the name as typed.
const ESCAPE = /\\([!-/:-@[-`{-~])|&#9([13]);/y;
const DRIVE_PATH = /(?<!\w)[A-Za-z]:[\\/]\S*/y;

const indexLineBackticks = (text: string, start: number, limit: number) => {
  const runs = new Map<number, number[]>();
  let j = start;
  while (j < limit) {
    j = text.indexOf("`", j);
    if (j === -1 || j >= limit) break;
    let end = j + 1;
    while (end < limit && text[end] === "`") end += 1;
    const len = end - j;
    const list = runs.get(len);
    if (list) list.push(j);
    else runs.set(len, [j]);
    j = end;
  }
  return runs;
};

const decodeSearchText = (base: string) => {
  if (
    !base.includes("\\") &&
    !base.includes("&#9") &&
    (!base.includes("[") || !base.includes("]("))
  ) {
    return { plain: base, stored: null };
  }

  const literals = new Map<number, { end: number; replacement?: string }>();
  for (const { start, end, citation } of collectAssistantCitations(base)) {
    const comment = citation.comment === undefined ? "" : `\nComment: ${citation.comment}`;
    literals.set(start, { end, replacement: citation.text + comment });
  }
  if (/ {4}|\t|```|~~~/.test(base)) {
    visitMarkdownLines(base.replace(/\r(?!\n)/g, "\n"), (line, start, code) => {
      if (code) literals.set(start, { end: start + line.length });
    });
  }

  const tokens: string[] = [];
  const stack: Array<{ open: "[" | "!["; tokenIndex: number; active: boolean }> = [];
  const activeLinks: Array<{ active: boolean }> = [];
  const backtickCursors = new Map<number, number>();
  let lineBackticks: Map<number, number[]> | null = null;
  let codeRanges: ReadonlyMap<number, number> | undefined;
  let codeEnd = 0;
  let scanDestination: ReturnType<typeof markdownLinkDestinationScanner> | undefined;
  let nextLf = -2;
  let nextCr = -2;
  let changed = false;
  let driveEnd = 0;
  let sliceStart = 0;

  const flushRaw = (end: number) => {
    if (end > sliceStart) tokens.push(base.slice(sliceStart, end));
  };

  const currentLineEnd = (from: number) => {
    if (nextLf === -2 || (nextLf !== -1 && nextLf < from)) {
      nextLf = base.indexOf("\n", from);
    }
    if (nextCr === -2 || (nextCr !== -1 && nextCr < from)) {
      nextCr = base.indexOf("\r", from);
    }
    if (nextLf === -1) return nextCr === -1 ? base.length : nextCr;
    return nextCr === -1 || nextLf < nextCr ? nextLf : nextCr;
  };

  for (let i = 0; i < base.length;) {
    const ch = base[i]!;
    const literal = literals.get(i);
    if (literal) {
      if (literal.replacement !== undefined) {
        flushRaw(i);
        tokens.push(literal.replacement);
        changed = true;
        sliceStart = literal.end;
      }
      i = literal.end;
      continue;
    }
    if (i < codeEnd && ch !== "\n" && ch !== "\r") {
      i += 1;
      continue;
    }
    if (ch === ":" && i > 0 && i >= driveEnd) {
      DRIVE_PATH.lastIndex = i - 1;
      if (DRIVE_PATH.test(base)) driveEnd = DRIVE_PATH.lastIndex;
    }
    if ((ch === "\\" && i >= driveEnd) || ch === "&") {
      ESCAPE.lastIndex = i;
      const escape = ESCAPE.exec(base);
      if (escape) {
        flushRaw(i);
        tokens.push(escape[1] ?? (escape[2] === "1" ? "[" : "]"));
        changed = true;
        i = ESCAPE.lastIndex;
        sliceStart = i;
        continue;
      }
    }
    if (ch === "\n" || ch === "\r") {
      stack.length = 0;
      activeLinks.length = 0;
      lineBackticks = null;
      backtickCursors.clear();
      i += 1;
      continue;
    }
    if (ch === "`") {
      let openEnd = i + 1;
      while (openEnd < base.length && base[openEnd] === "`") openEnd += 1;
      const ticks = openEnd - i;
      if (lineBackticks === null) {
        lineBackticks = indexLineBackticks(base, openEnd, currentLineEnd(openEnd));
      }
      const positions = lineBackticks.get(ticks);
      let end: number | undefined;
      if (positions !== undefined) {
        let cursor = backtickCursors.get(ticks) ?? 0;
        while (cursor < positions.length && positions[cursor]! < openEnd) cursor += 1;
        if (cursor < positions.length) {
          end = positions[cursor]! + ticks;
          cursor += 1;
        }
        backtickCursors.set(ticks, cursor);
      }
      codeEnd = end ?? (codeRanges ??= inlineCodeRanges(base)).get(i) ?? 0;
      i = openEnd;
      continue;
    }
    if (ch === "[" || (ch === "!" && base[i + 1] === "[")) {
      const open = ch === "[" ? "[" : "![";
      flushRaw(i);
      const frame: { open: "[" | "!["; tokenIndex: number; active: boolean } = {
        open,
        tokenIndex: tokens.length,
        active: true,
      };
      stack.push(frame);
      if (open === "[") activeLinks.push(frame);
      tokens.push(open);
      i += open.length;
      sliceStart = i;
      continue;
    }
    if (ch === "]" && stack.length > 0) {
      flushRaw(i);
      const frame = stack.pop()!;
      if (frame.open === "[" && frame.active) activeLinks.pop();
      const destination =
        frame.active && base[i + 1] === "("
          ? (scanDestination ??= markdownLinkDestinationScanner(base))(i + 1)
          : null;
      if (
        destination !== null &&
        destination.end <= currentLineEnd(i + 1) &&
        (base[destination.hrefStart] !== "<" ||
          base.slice(destination.hrefStart, destination.hrefEnd) === "<>")
      ) {
        tokens[frame.tokenIndex] = "";
        if (frame.open === "[") {
          for (const ancestor of activeLinks) ancestor.active = false;
          activeLinks.length = 0;
        }
        i = destination.end;
        sliceStart = i;
        continue;
      }
      tokens.push("]");
      i += 1;
      sliceStart = i;
      continue;
    }
    i += 1;
  }

  flushRaw(base.length);
  const plain = tokens.join("");
  return { plain, stored: changed ? plain : null };
};

export const readableSearchText = (text: string) => decodeSearchText(text).stored;

export const plainSearchText = (text: string) => decodeSearchText(text).plain;

/**
 * The folded text without the separate accents the index drops, so a scan's substring
 * filters read "resume" in "re\u0301sume\u0301" as the index does.
 */
export const unaccentedMessageSearchText = (sql: SqlClient.SqlClient) => {
  const text = foldApostrophes(readableText("messages"));
  const stripped = Array.from(INDEX_DROPPED_ACCENTS).reduce(
    (inner, accent) => `replace(${inner}, '${accent}', '')`,
    text,
  );
  return sql.literal(
    `CASE WHEN instr(CAST(${text} AS BLOB), UNHEX('cc')) > 0 AND ${text} GLOB '*[${INDEX_DROPPED_ACCENTS}]*' THEN ${stripped} ELSE ${text} END`,
  );
};

export const indexedMessageText = (sql: SqlClient.SqlClient, payload: string) =>
  sql.literal(foldApostrophes(`json_extract(${payload}, '$.text')`));

const CJK_LETTER =
  "\\u3041-\\u3096\\u309d-\\u309f\\u30a1-\\u30fa\\u30fc-\\u30ff\\u3400-\\u4dbf\\u4e00-\\u9fff\\uac00-\\ud7af\\uf900-\\ufaff";
const CJK_WORD = new RegExp(`^[${CJK_LETTER}]{2,}$`);
const CJK_RUNS = new RegExp(`[${CJK_LETTER}]{2,}`, "g");
const MAY_HOLD_CJK = /[\u1100-\uffff]/;

export const isCjkWord = (token: string) => CJK_WORD.test(token);

export const cjkSearchPairs = (text: string): string | null => {
  if (!MAY_HOLD_CJK.test(text)) return null;
  const seen = new Set<number>();
  const pairs: string[] = [];
  for (const [run] of text.normalize("NFC").matchAll(CJK_RUNS)) {
    for (let i = 1; i < run.length; i += 1) {
      const key = (run.charCodeAt(i - 1) << 16) | run.charCodeAt(i);
      if (!seen.has(key)) {
        seen.add(key);
        pairs.push(run.slice(i - 1, i + 1));
      }
    }
  }
  return pairs.length === 0 ? null : pairs.join(" ");
};

/**
 * Pure HPQL maintains `ft_message_trigram` and `ft_message_cjk` declaratively via
 * `search_body` (`GENERATED ALWAYS AS (...) STORED`) and the thread-exclusion triggers in
 * `HpqlSchema.ts`. Calling this reconciles `thread_excluded` across all messages if needed.
 */
export const rebuildMessageSearch = Effect.fn("MessageSearchIndex.rebuild")(function* (
  sql: SqlClient.SqlClient,
) {
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`
        UPDATE orchestration_v2_projection_messages AS messages SCAN
        WHERE EXISTS (
          GET orchestration_v2_projection_threads AS threads
          WHERE threads.thread_id = messages.thread_id
            AND ${sql.literal(EXCLUDED_THREAD_PREDICATE("threads"))}
          SELECT 1
        )
        AND NOT messages.thread_excluded
        SET thread_excluded = true
      `;
      yield* sql`
        UPDATE orchestration_v2_projection_messages AS messages SCAN
        WHERE NOT EXISTS (
          GET orchestration_v2_projection_threads AS threads
          WHERE threads.thread_id = messages.thread_id
            AND ${sql.literal(EXCLUDED_THREAD_PREDICATE("threads"))}
          SELECT 1
        )
        AND messages.thread_excluded
        SET thread_excluded = false
      `;
    }),
  );
});
