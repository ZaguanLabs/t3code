import type { Element, ElementContent, Root, Text } from "hast";
import {
  BlockKind,
  createHtmlSession,
  OpKind,
  PatchSlot,
  Preset,
  renderToHtml as fastMdRenderToHtml,
  SecurityProfile,
  type FastMdHtmlSession,
  type FastMdRenderOptions,
} from "@t3tools/fastmd/core";
import { decodeHTML, decodeHTMLAttribute } from "entities";
import { find, html as htmlSchema, svg as svgSchema } from "property-information";
import { resolveCodexArtifactTemplate } from "@t3tools/shared/codexArtifactTemplates";
import { resolveCodexFileCitationLink } from "@t3tools/shared/codexFileCitations";
import { blankCodexQuestionFences } from "@t3tools/shared/codexQuestionBlocks";
import type { ReferenceAutolink } from "@t3tools/client-runtime/source-control-clients";
import { expandGithubEmojiAliases } from "@t3tools/client-runtime/pull-request-markdown";
import { resolveChangeRequestMediaUrl } from "@t3tools/client-runtime/pull-request-references";
import { markdownWithWholeDisplayMath, mayContainMath } from "@t3tools/shared/markdownDisplayMath";
import { expandIndentedCodeTabs } from "@t3tools/shared/markdownListIndentation";
import { ascendingRangeLookup, type MarkdownRange } from "@t3tools/shared/markdownRanges";
import { taskListMarkerOffset } from "@t3tools/shared/markdownTaskEdits";
import {
  GITHUB_ALERT_MARKER,
  GITHUB_ALERT_MARKER_PREFIX,
} from "@t3tools/shared/markdownGithubAlerts";
import { parseUrl } from "@t3tools/shared/url";
import { isWindowsDrivePath } from "@t3tools/shared/path";
import { absoluteFilePathMatches, literalFileLinkLabel } from "@t3tools/shared/markdownLinks";
import {
  rehypeNormalizeLocalFileLinks,
  rehypePreserveImageSourceMeta,
  sanitizeChatHast,
} from "@t3tools/shared/markdownHast";

import { rehypeChipPunctuation } from "../components/chat/markdownChipPunctuation";
import { createHeadingIds, rehypeHeadingIds } from "../components/chat/markdownFragments";
import { rehypeTextDirection } from "../components/chat/markdownTextDirection";
import { setBareLinkMeasure } from "@t3tools/shared/markdownClipboard";
import {
  bareThreadLinkMatches,
  bareThreadLinkUnderscores,
  THREAD_LINK_PROTOCOL,
} from "@t3tools/shared/threadLinks";
import { THREAD_FIND_BLOCK_TAGS } from "@t3tools/shared/threadFindBlockTags";
import { CLOSES_PARAGRAPH, hastSize, type HtmlBlock, htmlBlocks, TAG, VOID } from "./htmlBlocks";

/** What a kind of message adds to chat Markdown. Pass a stable object: renderers cache by it. */
export interface MarkdownExtensions {
  /**
   * A sent user message: a single `~` stays text, and a written list number that breaks the
   * sequence stays, so the bubble shows what the composer showed.
   */
  readonly userMessage?: boolean;
  /** Spaces typed at the start of a line show, as the composer showed them (keepLeadingWhitespace). */
  readonly leadingWhitespace?: boolean;
  /**
   * A saved file's Markdown, which must not load URLs or act: links, images and HTML are text.
   * Pictures saved in the file (`attachment:name`) load no URL and stay images.
   */
  readonly inert?: boolean;
  /**
   * The whole message flattened to one line of text and math, or `fallback` when empty.
   * `html: "text"` shows raw HTML as its source instead of dropping it.
   */
  readonly preview?: {
    readonly fallback: string;
    readonly maxLength: number;
    readonly html?: "text";
  };
  /** A change request's body: root-relative media resolve on its host, and references link. */
  readonly changeRequest?: {
    readonly provider: string;
    readonly url: string;
    readonly autolinks: ((text: string) => ReadonlyArray<ReferenceAutolink>) | null;
  };
  /** An issue's body: root-relative media resolve on its host, with no other forge formatting. */
  readonly mediaPage?: { readonly provider: string; readonly url: string };
  /** Expand GitHub `:alias:` emoji shortcodes in prose outside code. */
  readonly githubEmoji?: boolean;
  /**
   * Chunked Markdown footnote rendering mode:
   * - `"omit"` hides the per-chunk `<section data-footnotes>`.
   * - `"omit-seeded"` also strips the synthetic leading `<p>` used to seed prior footnote numbers.
   * - `"only"` keeps only the `<section data-footnotes>` element.
   */
  readonly footnotes?: "omit" | "omit-seeded" | "only";
}

export interface WordsHastOptions {
  /** `$…$`, `$$…$$` and `math` code blocks render as SVG. */
  readonly math: boolean;
  /** Soft line breaks render as `<br>`, as remark-breaks does. */
  readonly breaks: boolean;
  /** Raw HTML shows as the text it was written as. */
  readonly escapeHtml: boolean;
  /** `★ Insight ───` blocks render as insight callouts. */
  readonly insights: boolean;
  /** An agent's reply: a Codex question block that ends it renders without its `:::` lines. */
  readonly questions?: boolean;
  readonly localFileLinks?: boolean;
  /** Find is open: formulas carry the text the server searches, which costs a second parse. */
  readonly mathSearch?: boolean;
  readonly extensions: MarkdownExtensions;
}

const CODEX_DIRECTIVES = ["codex-file-citation", "codex-followup", "artifact-template"];

const RAW_HEADING = /<h[12][\s/>]/i;
const HEADING = /^h[1-6]$/;
const ATTRIBUTE =
  /([^\t\n\f\r "'>/=]+)(?:[\t\n\f\r ]*=[\t\n\f\r ]*(?:"([^"]*)"|'([^']*)'|([^\t\n\f\r "'<>`]+)))?/g;

// The elements that scope the search for an open `<p>`.
const PARAGRAPH_SCOPE = new Set([
  "applet",
  "caption",
  "table",
  "td",
  "th",
  "marquee",
  "object",
  "template",
  "button",
]);
// HTML special elements stop implicit list item closing, except address, div, and p.
const LIST_ITEM_SCOPE = new Set(
  "applet area article aside base basefont bgsound blockquote body br button caption center col colgroup dd details dir dl dt embed fieldset figcaption figure footer form frame frameset h1 h2 h3 h4 h5 h6 head header hgroup hr html iframe img input li link listing main marquee menu meta nav noembed noframes noscript object ol param plaintext pre script search section select source style summary table tbody td template textarea tfoot th thead title tr track ul wbr xmp".split(
    " ",
  ),
);

// What a new ruby base or annotation container, or else a new reading or bracket, closes.
const RUBY_PARTS = new Set(["rb", "rp", "rt", "rtc"]);
const RUBY_READINGS = new Set(["rb", "rp", "rt"]);
const isRuby = (node: Root | Element) => node.type === "element" && node.tagName === "ruby";

// Where implicit cell and row closing stops, so a table inside a cell keeps its own.
const TABLE_SCOPE = new Set(["table", "tbody", "thead", "tfoot", "tr"]);
const TABLE_SECTIONS = new Set(["thead", "tbody", "tfoot"]);
// A caption or column group left open closes at the next row, cell or table part, as in HTML.
const CAPTION_AND_COLGROUP = new Set(["caption", "colgroup"]);
const TABLE_PARTS = new Set("caption col colgroup tbody td tfoot th thead tr".split(" "));

interface RenderOptions {
  readonly math?: boolean;
  readonly texDelimiters?: boolean;
  readonly autolinkBoundaries?: boolean;
  readonly cjk?: boolean;
  readonly singleTilde?: boolean;
  readonly leadingWhitespace?: boolean | { readonly indent: number };
  readonly windowsPaths?: boolean;
  readonly codeMeta?: boolean;
  readonly sourcePositions?: boolean;
  readonly escapeHtml?: boolean;
  readonly skipHtml?: boolean;
  readonly directives?: readonly string[];
}

function toFastMdOptions(options: RenderOptions): FastMdRenderOptions {
  const math = Boolean(options.math);
  return {
    preset: Preset.Gfm,
    security: SecurityProfile.UnsafeRaw,
    gfmFootnotes: true,
    disableGfmTagfilter: true,
    disableAlerts: true,
    disableSemanticBlocks: true,
    disableDiagrams: true,
    disableCitations: true,
    requireClosedMath: true,
    mathFences: math,
    mathMlAriaLabel: math,
    math,
    texDelimiters: Boolean(options.texDelimiters),
    cjk: Boolean(options.cjk),
    singleTilde: options.singleTilde !== false,
    windowsPaths: Boolean(options.windowsPaths),
    autolinkBoundaries: Boolean(options.autolinkBoundaries),
    codeMeta: Boolean(options.codeMeta),
    sourcePositions: Boolean(options.sourcePositions),
    escapeHtml: Boolean(options.escapeHtml),
    skipHtml: Boolean(options.skipHtml),
    leadingWhitespace: options.leadingWhitespace ?? false,
    ...(options.directives ? { directives: options.directives } : {}),
  };
}

function renderToHtml(markdown: string, options: RenderOptions, fallback = markdown): string {
  // Compiled on the first render, not at startup. Browsers can disable WebAssembly (JIT off by
  // policy, CSP); the render below then throws and falls back.
  try {
    return fastMdRenderToHtml(markdown, toFastMdOptions(options));
  } catch {
    return `<p>${fallback.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll("\n", "<br>")}</p>`;
  }
}

const decode = (value: string) => (value.includes("&") ? decodeHTML(value) : value);

function properties(source: string | undefined, inSvg: boolean): Element["properties"] {
  const result: Element["properties"] = {};
  if (!source) return result;
  for (const match of source.matchAll(ATTRIBUTE)) {
    const name = match[1]!;
    const info = find(inSvg ? svgSchema : htmlSchema, inSvg ? name : name.toLowerCase());
    if (Object.hasOwn(result, info.property)) continue;
    const raw = match[2] ?? match[3] ?? match[4];
    if (raw === undefined) {
      result[info.property] = info.boolean || info.overloadedBoolean ? true : "";
      continue;
    }
    // Attribute values decode as attributes: `&copy=` in a query stays as written.
    const value = raw.includes("&") ? decodeHTMLAttribute(raw) : raw;
    result[info.property] =
      info.spaceSeparated || info.commaSeparated
        ? value.split(info.commaSeparated ? "," : /\s+/).filter(Boolean)
        : info.boolean
          ? true
          : value;
  }
  return result;
}

interface Tokenized {
  readonly root: Root;
  /** Elements with a `data-sourcepos`, which raw HTML can write too. */
  readonly positioned: Element[];
  /** `<br />` elements followed by `\n`; raw `<br />\n` can match this shape until filtered. */
  readonly hardBreaks: Array<{ readonly element: Element; readonly raw: boolean }>;
  /** How much of the HTML was read. */
  readonly end: number;
  /** True when no open tags, bare anchors, or unmatched closing tags cross this fragment's edges. */
  readonly balanced: boolean;
}

const markdownHardBreaks = new WeakSet<Element>();

/** Whether `node` is a Markdown hard line break from Words, not a raw HTML `<br>`. */
export function isMarkdownHardBreak(node: ElementContent | undefined): boolean {
  return node?.type === "element" && markdownHardBreaks.has(node);
}

const escapedAlertQuotes = new WeakSet<Element>();

/** Whether `quote` opens with an alert marker its source escaped or entity-encoded. */
export function isEscapedAlertQuote(quote: Element): boolean {
  return escapedAlertQuotes.has(quote);
}

const WRITTEN_ALERT_MARKER = /(?<!\\)\[!(?=(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\])/gi;

// A loop, not recursion: raw HTML can nest deeper than the call stack.
function blockquotes(root: Root): Element[] {
  const found: Element[] = [];
  const pending: Array<Root | Element> = [root];
  for (let node = pending.pop(); node; node = pending.pop()) {
    if (node.type === "element" && node.tagName === "blockquote") found.push(node);
    for (let index = node.children.length - 1; index >= 0; index--) {
      const child = node.children[index]!;
      if (child.type === "element") pending.push(child);
    }
  }
  return found;
}

function opensWithAlertMarker(quote: Element): boolean {
  const paragraph = quote.children.find((child) => child.type === "element");
  const first = paragraph?.tagName === "p" ? paragraph.children[0] : undefined;
  return first?.type === "text" && GITHUB_ALERT_MARKER_PREFIX.test(first.value);
}

/**
 * Hast for Words' HTML. Its own markup is well formed; raw HTML closes where its end tags say,
 * and is sanitized afterwards, so a misnested tag can only change structure, never safety.
 * With `blockAt`, it reads only the top-level block that starts there.
 */
// Components only read source positions on links, images, code blocks, list items, math, and directives.
const SOURCEPOS_TAGS = new Set(["a", "img", "pre", "li", "math"]);

function tokenize(
  html: string,
  offsetOf: (byte: number) => number,
  rawBreakTag?: string,
  blockAt?: number,
): Tokenized {
  const root: Root = { type: "root", children: [] };
  const positioned: Element[] = [];
  const hardBreaks: Array<{ readonly element: Element; readonly raw: boolean }> = [];
  const stack: Array<Root | Element> = [root];
  let svgDepth = 0;
  let mathDepth = 0;
  let unmatchedClose = false;
  let last = blockAt ?? 0;
  // rehypePreserveBareAnchorPlaceholders: an `<a>` with no attributes that never closes is text.
  // One that does close also closed the attributed anchor it opened in (`nested`), as `<a>` does.
  const anchors: Array<{
    element: Element;
    parent: Root | Element;
    tag: string;
    nested: boolean;
  } | null> = [];
  // Where `anchors` holds attributed ones (`null`), so finding the last is not a scan.
  const links: number[] = [];
  const popAnchor = () => {
    const anchor = anchors.pop();
    if (links.at(-1) === anchors.length) links.pop();
    return anchor;
  };
  // Bare anchors never closed, or closed by a later attributed one: each opening tag stays as text.
  const unclosed = new Map<Element, { tag: string; parent: Root | Element }>();
  // The attributed anchor opened last, which the next attributed `<a>` closes.
  let link: Element | undefined;
  const text = (end: number) => {
    if (end <= last) return;
    const parent = stack.at(-1)!;
    const value = decode(html.slice(last, end));
    const previous = parent.children.at(-1);
    if (previous?.type === "text") previous.value += value;
    else parent.children.push({ type: "text", value } as Text);
  };
  const tags = new RegExp(TAG);
  tags.lastIndex = last;
  let isWholeBlock = false;
  for (const match of html.matchAll(tags)) {
    if (blockAt !== undefined && stack.length === 1 && root.children.length > 0) {
      isWholeBlock = !anchors.some((anchor) => anchor !== null);
      if (isWholeBlock) break;
    }
    text(match.index);
    last = match.index + match[0].length;
    const tagName = match[2]?.toLowerCase();
    if (!tagName) continue;
    // An HTML parser reads `</br>` as `<br>`, without its attributes.
    const endBreak = Boolean(match[1]) && tagName === "br" && svgDepth === 0 && mathDepth === 0;
    if (match[1] && !endBreak) {
      const anchor = tagName === "a" ? popAnchor() : undefined;
      if (tagName === "p" && openParagraph(stack) < 0) {
        // A stray `</p>` is an empty paragraph to an HTML parser.
        (stack.at(-1)!.children as ElementContent[]).push({
          type: "element",
          tagName: "p",
          properties: {},
          children: [],
        });
        continue;
      }
      // Any heading end tag closes the open heading, as `<h2>Title</h3>` does in an HTML parser.
      const heading = HEADING.test(tagName);
      const at = stack.findLastIndex(
        (node) =>
          node.type === "element" &&
          (node.tagName === tagName || (heading && HEADING.test(node.tagName))),
      );
      if (at > 0) {
        for (let index = at; index < stack.length; index++) {
          const popped = (stack[index] as Element).tagName;
          if (popped === "svg") svgDepth--;
          if (popped === "math") mathDepth--;
        }
        stack.length = at;
      } else {
        unmatchedClose = true;
      }
      if (anchor?.nested) {
        popAnchor();
        const outer = stack.findLastIndex(
          (node) => node.type === "element" && node.tagName === "a",
        );
        if (outer > 0) {
          stack.length = outer;
          anchor.parent.children.splice(anchor.parent.children.indexOf(anchor.element), 1);
          (stack.at(-1)!.children as ElementContent[]).push(anchor.element);
        }
      }
      continue;
    }
    const inSvg = svgDepth > 0 || tagName === "svg";
    const inMath = mathDepth > 0 || tagName === "math";
    const inForeign = inSvg || inMath;
    // Table parts outside a table are ignored, as in an HTML parser; keeping them traps </p>.
    if (
      !inForeign &&
      TABLE_PARTS.has(tagName) &&
      !stack.some((node) => node.type === "element" && node.tagName === "table")
    ) {
      unmatchedClose = true;
      continue;
    }
    if (!inForeign && (tagName === "li" || tagName === "dd" || tagName === "dt")) {
      for (let index = stack.length - 1; index > 0; index--) {
        const openTag = (stack[index] as Element).tagName;
        if (tagName === "li" ? openTag === "li" : openTag === "dd" || openTag === "dt") {
          stack.length = index;
          break;
        }
        if (LIST_ITEM_SCOPE.has(openTag)) break;
      }
    }
    // A new cell closes the open cell and a new row the open row, as an HTML parser does.
    if (!inForeign && (tagName === "td" || tagName === "th" || tagName === "tr")) {
      for (let index = stack.length - 1; index > 0; index--) {
        const openTag = (stack[index] as Element).tagName;
        if (tagName === "tr" ? openTag === "tr" : openTag === "td" || openTag === "th") {
          stack.length = index;
          break;
        }
        if (CAPTION_AND_COLGROUP.has(openTag)) stack.length = index;
        if (TABLE_SCOPE.has(openTag) || CAPTION_AND_COLGROUP.has(openTag)) break;
      }
    }
    // A new section, caption or column group closes the open section, row and cell in its table.
    if (!inForeign && (TABLE_SECTIONS.has(tagName) || CAPTION_AND_COLGROUP.has(tagName))) {
      for (let index = stack.length - 1; index > 0; index--) {
        const openTag = (stack[index] as Element).tagName;
        if (TABLE_SECTIONS.has(openTag)) stack.length = index;
        // Rows written straight in the table sat in an implicit section, which this closes too.
        else if (openTag === "table") stack.length = index + 1;
        if (TABLE_SECTIONS.has(openTag) || openTag === "table") break;
      }
    }
    // A ruby base, reading or bracket ends the open one inside its ruby, as an HTML parser does.
    if (!inForeign && RUBY_PARTS.has(tagName) && stack.some(isRuby)) {
      const parts = tagName === "rb" || tagName === "rtc" ? RUBY_PARTS : RUBY_READINGS;
      while (parts.has((stack.at(-1) as Element).tagName)) stack.pop();
    }
    if (!inForeign && CLOSES_PARAGRAPH.has(tagName)) {
      const paragraph = openParagraph(stack);
      if (paragraph > 0) stack.length = paragraph;
    }
    // A heading start tag closes the heading it opens in, as `<h1>Title<h2>` does in an HTML parser.
    const current = stack.at(-1)!;
    if (!inForeign && HEADING.test(tagName) && current.type === "element") {
      if (HEADING.test(current.tagName)) stack.length--;
    }
    const attributed = !endBreak && Boolean(match[3]?.trim());
    const outer = !inForeign && attributed && tagName === "a" ? (links.pop() ?? -1) : -1;
    if (outer >= 0) {
      // Bare anchors opened inside the attributed one close with it and stay text.
      for (const anchor of anchors.splice(outer)) {
        if (anchor) unclosed.set(anchor.element, anchor);
      }
      const at = link ? stack.indexOf(link) : -1;
      if (at > 0) stack.length = at;
    }
    const element: Element = {
      type: "element",
      // SVG keeps its children's camelCase names; the svg element itself is `svg` in any case.
      tagName: inSvg && tagName !== "svg" ? match[2]! : tagName,
      properties: properties(endBreak ? undefined : match[3], inSvg),
      children: [],
    };
    const sourcepos = element.properties.dataSourcepos;
    if (typeof sourcepos === "string") {
      delete element.properties.dataSourcepos;
      if (SOURCEPOS_TAGS.has(tagName) || element.properties.dataDirective !== undefined) {
        const [start, end] = sourcepos.split("-").map((byte) => offsetOf(Number(byte)));
        element.position = {
          start: { line: 1, column: start! + 1, offset: start! },
          end: { line: 1, column: end! + 1, offset: end! },
        };
        positioned.push(element);
      }
    }
    const parent = stack.at(-1)!;
    (parent.children as ElementContent[]).push(element);
    if (
      !inForeign &&
      !endBreak &&
      tagName === "br" &&
      html[last] === "\n" &&
      (match[0] === "<br />" || (rawBreakTag !== undefined && match[0] === rawBreakTag))
    ) {
      hardBreaks.push({ element, raw: match[0] !== "<br />" });
    }
    if (tagName === "a") {
      if (attributed && !inForeign) link = element;
      if (attributed) links.push(anchors.length);
      anchors.push(
        attributed ? null : { element, parent, tag: match[0], nested: anchors.at(-1) === null },
      );
    }
    // The HTML parser ignores `/>` on elements that are not void, such as `<a/>`.
    if (!VOID.has(tagName) && (!match[4] || !inForeign)) {
      stack.push(element);
      if (tagName === "svg") svgDepth++;
      if (tagName === "math") mathDepth++;
    }
    // An HTML parser drops the line ending right after `<pre>` and `<listing>`.
    if (!inForeign && (tagName === "pre" || tagName === "listing")) {
      last += /^(?:\r\n?|\n)/.exec(html.slice(last, last + 2))?.[0].length ?? 0;
    }
  }
  const end = isWholeBlock ? last : html.length;
  if (!isWholeBlock) text(end);
  for (const anchor of anchors) {
    if (anchor) unclosed.set(anchor.element, anchor);
  }
  // One pass per outermost placeholder, so a long chain of them moves each child once.
  for (const [element, { tag, parent }] of unclosed) {
    if (parent.type === "element" && unclosed.has(parent)) continue;
    const flat: ElementContent[] = [{ type: "text", value: tag }];
    const pending = element.children.toReversed();
    element.children = [];
    for (let node = pending.pop(); node; node = pending.pop()) {
      const nested = node.type === "element" ? unclosed.get(node) : undefined;
      if (node.type !== "element" || !nested) {
        flat.push(node);
        continue;
      }
      flat.push({ type: "text", value: nested.tag });
      for (let index = node.children.length - 1; index >= 0; index--) {
        pending.push(node.children[index]!);
      }
      node.children = [];
    }
    const siblings = parent.children as ElementContent[];
    const at = siblings.indexOf(element);
    // Not `splice(...flat)`: a long chain passes more arguments than a call allows.
    if (at >= 0) parent.children = siblings.slice(0, at).concat(flat, siblings.slice(at + 1));
  }
  normalizeRawTables(root);
  // Words ends each block with a newline; hast from remark has none after the last.
  const lastChild = root.children.at(-1);
  if (lastChild?.type === "text") {
    lastChild.value = lastChild.value.replace(/\n$/, "");
    if (lastChild.value.trim() === "") root.children.pop();
  }
  const balanced = !unmatchedClose && stack.length === 1 && !anchors.some((a) => a !== null);
  return { root, positioned, hardBreaks, end, balanced };
}

const positionKey = (node: Element) =>
  `${node.tagName.toLowerCase()}:${node.position!.start.offset}-${node.position!.end.offset}`;

/**
 * Words marks neither an underlined heading nor a raw HTML one, so a raw one shows as a heading
 * that escaping the source's HTML takes away or changes.
 */
function hasRawHeading(source: string, options: RenderOptions): boolean {
  if (options.escapeHtml || options.skipHtml || !RAW_HEADING.test(source)) return false;
  const headings = (node: Root | Element): string[] =>
    node.children.flatMap((child) =>
      child.type !== "element"
        ? []
        : child.tagName === "h1" || child.tagName === "h2"
          ? [child.tagName]
          : headings(child),
    );
  const raw = headings(parse(source, options)).join();
  return raw !== headings(parse(source, { ...options, escapeHtml: true })).join();
}

/**
 * Words' HTML for `markdown` as hast. A position marks what Words generated, so raw HTML that
 * writes its own `data-sourcepos` keeps none: Words' elements are those it also writes with raw
 * HTML escaped, and a range claimed more often than that is trusted for none of its claimants.
 */
function parse(markdown: string, options: RenderOptions): Root {
  return parseHtml(markdownHtml(markdown, options), (html) => html);
}

interface MarkdownHtml {
  readonly markdown: string;
  readonly options: RenderOptions;
  readonly offsetOf: (byte: number) => number;
  /** Words' HTML, for the Markdown as written or as respelled to tell two spellings apart. */
  readonly render: (respell?: (markdown: string) => string, escapeHtml?: true) => string;
  readonly copiesPositions: boolean;
}

function markdownHtml(markdown: string, options: RenderOptions): MarkdownHtml {
  const text = options.texDelimiters ? markdownWithWholeDisplayMath(markdown, false) : markdown;
  const escapes = bareThreadLinkUnderscores(text);
  const source = escapes
    ? text.replaceAll("_", (character, offset: number) => (escapes.has(offset) ? "\\_" : character))
    : text;
  return {
    markdown,
    options,
    offsetOf: utf16Offsets(markdown, escapes),
    render: (respell, escapeHtml) =>
      renderToHtml(
        respell ? respell(source) : source,
        { ...options, ...(escapeHtml && { escapeHtml }), sourcePositions: true },
        markdown,
      ),
    copiesPositions: !options.escapeHtml && !options.skipHtml && /-sourcepos/i.test(markdown),
  };
}

const RAW_BREAK_TAG = `<br data-t3-raw-br-${Math.random().toString(36).slice(2)} />`;
const tagRawBreaks = (markdown: string) => markdown.replaceAll("<br />", RAW_BREAK_TAG);
const respellAlerts = (markdown: string) => markdown.replace(WRITTEN_ALERT_MARKER, "[\uE000");

/** `part` picks what to read from the HTML: all of it, or the same blocks from each render. */
function parseHtml(
  { markdown, options, offsetOf, render, copiesPositions }: MarkdownHtml,
  part: (html: string, respell?: (markdown: string) => string) => string,
): Root {
  const htmlOf = (respell?: (markdown: string) => string) => part(render(respell), respell);
  const { root, positioned, hardBreaks } = tokenize(htmlOf(), offsetOf);
  // Only alert detection asks which breaks are Markdown's, so skip the probe render without a marker.
  if (hardBreaks.length > 0 && markdown.includes("[!")) {
    if (options.escapeHtml || options.skipHtml || !markdown.includes("<br />")) {
      for (const { element } of hardBreaks) markdownHardBreaks.add(element);
    } else {
      const probed = tokenize(htmlOf(tagRawBreaks), offsetOf, RAW_BREAK_TAG).hardBreaks;
      for (let index = 0; index < hardBreaks.length; index++) {
        if (probed[index]?.raw === false) markdownHardBreaks.add(hardBreaks[index]!.element);
      }
    }
  }
  const quotes = markdown.includes(">") ? blockquotes(root) : [];
  if (quotes.some(opensWithAlertMarker)) {
    // Escaped and entity-written markers render as the same text. Respelling each marker written
    // as is leaves the block structure alone, so a quote still showing one got it from an escape.
    const probed = blockquotes(tokenize(htmlOf(respellAlerts), offsetOf).root);
    quotes.forEach((quote, index) => {
      const twin = probed[index];
      if (twin && opensWithAlertMarker(twin) && opensWithAlertMarker(quote))
        escapedAlertQuotes.add(quote);
    });
  }
  if (copiesPositions) {
    verifyPositions(positioned, tokenize(part(render(undefined, true)), offsetOf).positioned);
  }
  if (options.math && markdown.includes("$")) {
    for (const node of positioned) {
      if (node.tagName !== "a" || !node.position || typeof node.properties.href !== "string")
        continue;
      const value = literalFileLinkLabel(markdown, node.properties.href, node.children);
      if (value !== null) node.children = [{ type: "text", value }];
    }
  }
  return root;
}

function verifyPositions(positioned: Element[], escaped: Element[]) {
  const generated = new Map<string, number>();
  for (const node of escaped) {
    const key = positionKey(node);
    generated.set(key, (generated.get(key) ?? 0) + 1);
  }
  const claimed = new Map<string, number>();
  for (const node of positioned) {
    const key = positionKey(node);
    claimed.set(key, (claimed.get(key) ?? 0) + 1);
  }
  for (const node of positioned) {
    const key = positionKey(node);
    if (claimed.get(key)! > (generated.get(key) ?? 0)) delete node.position;
  }
}

/** The stack index of the `<p>` an HTML parser would close, or -1 when none is in scope. */
function openParagraph(stack: ReadonlyArray<Root | Element>): number {
  for (let index = stack.length - 1; index > 0; index--) {
    const tagName = (stack[index] as Element).tagName;
    if (tagName === "p") return index;
    if (PARAGRAPH_SCOPE.has(tagName)) return -1;
  }
  return -1;
}

/** parse5 puts a raw HTML table's rows in a `<tbody>`; Words' own tables start with `<thead>`. */
function normalizeRawTables(root: Root) {
  // A loop, not recursion: raw HTML can nest deeper than the call stack.
  const pending: Array<Root | Element> = [root];
  for (let node = pending.pop(); node; node = pending.pop()) {
    for (const child of node.children) if (child.type === "element") pending.push(child);
    if (node.type === "element" && node.tagName === "table") normalizeRawTable(node);
  }
}

function normalizeRawTable(node: Element) {
  const first = node.children.findIndex((child) => isElement(child, "tr"));
  if (first < 0) return;
  const children = node.children.slice(0, first);
  let rows: ElementContent[] | undefined;
  for (const child of node.children.slice(first)) {
    if (isElement(child, "tr")) {
      if (!rows) {
        rows = [];
        children.push({ type: "element", tagName: "tbody", properties: {}, children: rows });
      }
      rows.push(child);
    } else if (rows && child.type === "text" && /^[\t\n\f\r ]*$/.test(child.value)) {
      rows.push(child);
    } else {
      rows = undefined;
      children.push(child);
    }
  }
  node.children = children;
}

// Words leaves these raw in Markdown destinations, where micromark percent-encodes them.
const UNSAFE_URL_CHARACTERS = /[\\[\]`{}|^"<> ]/g;
const normalizeUri = (value: string) =>
  value.replace(UNSAFE_URL_CHARACTERS, (character) => encodeURIComponent(character));

// Words also escapes the brackets delimiting an IPv6 host. Restore only those, not URL data.
const restoreIpv6Host = (href: string) => {
  const restored = href.replace(
    /^(https?:\/\/)%5B([\da-f:.]+)%5D(?=(?::\d+)?(?:[/?#]|$))/i,
    "$1[$2]",
  );
  return restored !== href && parseUrl(restored) ? restored : href;
};

const windowsPath = (url: string) => {
  const path = url.replace(/%5C/gi, "\\");
  return /^[A-Za-z]:[\\/]/.test(path) ? path : undefined;
};

const normalizeDriveSegment = (value: string) => {
  const escaped = value.replace(/%(?![0-9A-Fa-f]{2})/g, "%25");
  try {
    decodeURIComponent(escaped);
    return normalizeUri(escaped);
  } catch {
    return normalizeUri(value.replaceAll("%", "%25"));
  }
};

const driveFileUrl = (path: string) =>
  `file:///${path
    .replaceAll("\\", "/")
    .split(/([?#])/)
    .map(normalizeDriveSegment)
    .join("")}`;

const isElement = (node: unknown, tagName?: string): node is Element =>
  (node as Element | undefined)?.type === "element" &&
  (tagName === undefined || (node as Element).tagName === tagName);

const isElementNode = (node: ElementContent): node is Element => node.type === "element";

const isMarkdownImage = (node: unknown): boolean =>
  (isElement(node, "img") && node.position !== undefined) ||
  (isElement(node, "a") &&
    node.position !== undefined &&
    node.children.length === 1 &&
    isMarkdownImage(node.children[0]));

const BREAK: ElementContent = { type: "element", tagName: "br", properties: {}, children: [] };

// FastMD's MathML Core: these elements and presentation attributes, and no links or handlers.
const MATH_ELEMENTS = new Set([
  "math",
  "mrow",
  "mi",
  "mn",
  "mo",
  "mtext",
  "mfrac",
  "msqrt",
  "mroot",
  "msub",
  "msup",
  "msubsup",
  "munder",
  "mover",
  "munderover",
  "mtable",
  "mtr",
  "mtd",
  "mspace",
  "mstyle",
  "mpadded",
  "mphantom",
  "semantics",
  "annotation",
  "menclose",
  "mmultiscripts",
  "mprescripts",
  "none",
]);
const MATH_PROPERTIES = new Set([
  "xmlns",
  "display",
  "role",
  "ariaLabel",
  "mathvariant",
  "stretchy",
  "lspace",
  "rspace",
  "linethickness",
  "fence",
  "separator",
  "accent",
  "accentunder",
  "width",
  "height",
  "depth",
  "columnalign",
  "rowalign",
  "columnspacing",
  "rowspacing",
  "mathcolor",
  "mathbackground",
  "mathsize",
  "scriptlevel",
  "displaystyle",
  "notation",
  "encoding",
]);
const MATH_STYLE = /^(?:display|vertical-align|overflow|margin|white-space|border|padding)$/;

function sanitizeMath(node: Element): Element | null {
  if (!MATH_ELEMENTS.has(node.tagName)) return null;
  const properties: Element["properties"] = {};
  for (const [key, value] of Object.entries(node.properties)) {
    if (MATH_PROPERTIES.has(key)) properties[key] = value;
  }
  if (typeof node.properties.style === "string") {
    const style = node.properties.style
      .split(";")
      .filter((rule) => MATH_STYLE.test(rule.split(":")[0]!.trim()))
      .join(";");
    if (style) properties.style = style;
  }
  const children: ElementContent[] = [];
  for (const child of node.children) {
    if (child.type === "text") children.push(child);
    else if (child.type === "element") {
      const clean = sanitizeMath(child);
      if (clean) children.push(clean);
    }
  }
  return { ...node, properties, children };
}

interface StashedMath {
  readonly svg: Element;
  searchText: string;
}

interface Walk {
  /** Words' hast for more Markdown, rendered with the same options; `indent` as leadingWhitespace's. */
  readonly render: (markdown: string, indent: number) => Root;
  /** Reference definitions for re-rendering `markdown`; its own come first, as the first one wins. */
  readonly definitions: (markdown: string) => string;
  readonly source: string;
  readonly options: WordsHastOptions;
  readonly renderOptions: RenderOptions;
  readonly mathEnabled: boolean;
  readonly math: Map<string, StashedMath>;
  readonly mathEntries: StashedMath[];
  /** A per-render id prefix for math placeholders, which authored ids cannot share. */
  readonly mathKey: string;
  /** What insightSource opened each insight block with, when it opened any. */
  readonly insightMarker: RegExp | null;
  /** Soft breaks apply to headings: breaks are on and every heading is Markdown, not raw HTML. */
  readonly breakHeadings: boolean;
}

const OFFSET_STEP = 256;

/** UTF-16 offsets for the UTF-8 byte offsets in Words' `data-sourcepos`. */
function utf16Offsets(source: string, escapes?: ReadonlySet<number>): (byte: number) => number {
  if (!escapes && !/[^\x00-\x7f]/.test(source)) return (byte) => byte;
  const bytesAt = (index: number) => {
    const code = source.charCodeAt(index);
    // An escaped underscore consumes two bytes in Words and one character in the source.
    if (code < 0x80) return escapes?.has(index) ? 2 : 1;
    if (code < 0x800) return 2;
    return source.codePointAt(index)! >= 0x10000 ? 4 : 3;
  };
  // Every OFFSET_STEP bytes, the character there and the byte it starts at; the rest is counted.
  // Read only as far as asked, since a preview shows the start of a file first.
  const steps: number[] = [];
  let readIndex = 0;
  let readByte = 0;
  return (byte) => {
    while (readIndex < source.length && readByte <= byte) {
      const bytes = bytesAt(readIndex);
      if (readByte + bytes > (steps.length / 2) * OFFSET_STEP) steps.push(readIndex, readByte);
      readByte += bytes;
      readIndex += bytes === 4 ? 2 : 1;
    }
    const step = Math.min(Math.floor(byte / OFFSET_STEP), steps.length / 2 - 1) * 2;
    let index = steps[step]!;
    let start = steps[step + 1]!;
    while (index < source.length) {
      const bytes = bytesAt(index);
      if (start + bytes > byte) return index;
      start += bytes;
      index += bytes === 4 ? 2 : 1;
    }
    return source.length;
  };
}

const sourceOf = (node: Element, source: string) =>
  node.position ? source.slice(node.position.start.offset, node.position.end.offset) : "";

const textOf = (node: ElementContent): string =>
  node.type === "text"
    ? node.value
    : node.type === "element"
      ? node.children.map(textOf).join("")
      : "";

/** A directive's attributes, as strings; anything else Words would never write reads as none. */
function directiveAttributes(node: Element): Record<string, string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(node.properties.dataAttributes ?? "{}"));
  } catch {
    return {};
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
  return Object.fromEntries(
    Object.entries(parsed).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
}

/** remarkCodexDirectives: what a directive Words parsed becomes, as the remark plugin builds it. */
function codexDirective(node: Element, walk: Walk, inLink: boolean): ElementContent {
  const name = node.properties.dataDirective;
  const attributes = directiveAttributes(node);
  const asText = (): ElementContent => {
    const value: ElementContent = { type: "text", value: sourceOf(node, walk.source) };
    return node.tagName === "div"
      ? { type: "element", tagName: "p", properties: {}, children: [value] }
      : value;
  };
  if (name === "codex-file-citation") {
    const citation = resolveCodexFileCitationLink(attributes);
    if (!citation || inLink) return asText();
    return {
      type: "element",
      tagName: "a",
      properties: { href: citation.href },
      children: [{ type: "text", value: citation.label }],
      ...(node.position ? { position: node.position } : {}),
    };
  }
  if (name === "codex-followup") {
    if (!attributes.prompt?.trim() || !node.children.map(textOf).join("").trim()) return asText();
    return { type: "element", tagName: "span", properties: {}, children: node.children };
  }
  const template = resolveCodexArtifactTemplate(attributes);
  if (!template) return asText();
  return {
    type: "element",
    tagName: "div",
    properties: {
      dataCodexArtifactTemplate: "true",
      dataArtifactKind: template.artifactKind,
      dataDisplayName: template.displayName,
      ...(template.galleryKind === undefined ? {} : { dataGalleryKind: template.galleryKind }),
      dataSkillDirectory: template.skillDirectory,
      dataSkillName: template.skillName,
    },
    children: [],
  };
}

const INLINE_PREFIX = "t3-markdown-inline-prefix ";

function stripPositions(node: ElementContent) {
  delete node.position;
  if (node.type === "element") node.children.forEach(stripPositions);
}

/**
 * remarkNormalizeListItemIndentation: four spaces after a list marker make indented code, but
 * agents mean wide indentation, so code starting on the marker's line is Markdown again. True
 * when it recovered the item, whose children it then has transformed.
 */
function recoverIndentedCode(
  item: Element,
  loose: () => boolean,
  walk: Walk,
  inLink: boolean,
  inCode: boolean,
): boolean {
  const code = item.children.find((child) => child.type === "element");
  const start = code?.position?.start.offset;
  const itemStart = item.position?.start.offset;
  if (!isElement(code, "pre") || start === undefined || itemStart === undefined) return false;
  let value = textOf(code);
  if (!/^[\t ]/.test(value)) return false;
  if (/[\r\n]/.test(walk.source.slice(itemStart, start)) || /[`~]/.test(walk.source[start]!)) {
    return false;
  }
  value = expandIndentedCodeTabs(value, walk.source, itemStart);
  // The trimmed first line sets where the item's content starts.
  const indent = [.../^[\t ]*/.exec(value)![0]].reduce(
    (column, character) => (character === "\t" ? (Math.floor(column / 4) + 1) * 4 : column + 1),
    0,
  );
  // The prefix keeps block syntax at the start, such as `#`, from opening a block.
  const source = `${walk.definitions(value)}${INLINE_PREFIX}${value.trim()}`;
  const recovered = walk.render(source, indent);
  const block = recovered.children.find((child) => child.type === "element");
  if (!block || !/^(?:p|h[1-6])$/.test(block.tagName)) return false;
  const first = block.children[0];
  if (first?.type !== "text" || !first.value.startsWith(INLINE_PREFIX)) return false;
  first.value = first.value.slice(INLINE_PREFIX.length);
  if (first.value === "") block.children.shift();
  const recoveredWalk: Walk = { ...walk, source, mathEntries: [] };
  transform(recovered, recoveredWalk, inLink, inCode);
  if (recoveredWalk.mathEntries.length > 0) {
    populateMathSearchText(recoveredWalk);
    for (const entry of recoveredWalk.mathEntries) delete entry.svg.position;
  }
  transform(item, walk, inLink, inCode);
  let blocks = recovered.children.filter(
    (child) => !(child.type === "text" && child.value.trim() === ""),
  ) as ElementContent[];
  // Their positions point into `source`, not the message.
  blocks.forEach(stripPositions);
  let at = item.children.indexOf(code);
  let remove = 1;
  if (!loose()) {
    // A tight item shows its text bare, as remark-rehype unwraps its paragraphs.
    blocks = blocks.flatMap((block, index) => [
      ...(index > 0 ? [{ type: "text", value: "\n" } as Text] : []),
      ...(isElement(block, "p") ? block.children : [block]),
    ]);
    if (block.tagName === "p") {
      const isBlank = (node: ElementContent | undefined) =>
        node?.type === "text" && node.value.trim() === "";
      if (at === 1 && isBlank(item.children[0])) [at, remove] = [0, 2];
      if (at + remove === item.children.length - 1 && isBlank(item.children.at(-1))) remove++;
    }
  }
  item.children.splice(at, remove, ...blocks);
  return true;
}

/** remark-rehype's listLoose: a blank line between items, or an item Words wrote as paragraphs. */
function isLooseList(list: Root | Element, source: string): boolean {
  const items = (list.children as ElementContent[]).filter((child): child is Element =>
    isElement(child, "li"),
  );
  return items.some(
    (item, index) =>
      item.children.some((child) => isElement(child, "p")) ||
      (index > 0 &&
        /(?:\r\n|\r(?!\n)|\n)[ \t>]*[\r\n]/.test(
          source.slice(
            items[index - 1]!.position?.end.offset ?? 0,
            item.position?.start.offset ?? 0,
          ),
        )),
  );
}

const WRITTEN_NUMBER = /[ \t]*(\d{1,9})[.)]/y;

function keepListNumbers(list: Element, source: string) {
  let expected = Number(list.properties.start ?? 1);
  for (const item of list.children) {
    if (!isElement(item, "li")) continue;
    const offset = item.position?.start.offset;
    WRITTEN_NUMBER.lastIndex = offset ?? 0;
    const digits = offset === undefined ? undefined : WRITTEN_NUMBER.exec(source)?.[1];
    const value = digits === undefined ? expected : Number(digits);
    if (value !== expected) item.properties.value = String(value);
    expected = value + 1;
  }
}

/** What the chat's remark plugins add that Words does not. */
const link = (href: string, label: string, properties: Element["properties"] = {}): Element => ({
  type: "element",
  tagName: "a",
  properties: { href, ...properties },
  children: [{ type: "text", value: label }],
});

function linkText(value: string, walk: Walk): ElementContent[] | null {
  if (!value.includes(`${THREAD_LINK_PROTOCOL}://`)) return linkFilesAndReferences(value, walk);
  const parts: ElementContent[] = [];
  let offset = 0;
  const appendText = (end: number) => {
    if (end === offset) return;
    const text = value.slice(offset, end);
    const linked = linkFilesAndReferences(text, walk);
    if (linked) parts.push(...linked);
    else parts.push({ type: "text", value: text });
  };
  for (const match of bareThreadLinkMatches(value)) {
    appendText(match.index);
    parts.push(link(match[0], match[0]));
    offset = match.index + match[0].length;
  }
  if (offset === 0) return linkFilesAndReferences(value, walk);
  appendText(value.length);
  return parts;
}

/** Links in text: absolute file paths (remarkLinkAbsoluteFilePaths), then a change request's references. */
function linkFilesAndReferences(value: string, walk: Walk): ElementContent[] | null {
  let parts: ElementContent[] = [];
  let offset = 0;
  const paths = walk.options.localFileLinks === false ? [] : absoluteFilePathMatches(value);
  for (const { index, path, href, isDrivePath } of paths) {
    if (index > offset) parts.push({ type: "text", value: value.slice(offset, index) });
    // A drive path links as a Markdown link to it does; ChatMarkdown keeps it text on a host
    // that cannot open drive paths.
    parts.push(
      link(
        isWindowsDrivePath(path) ? driveFileUrl(href) : href,
        path,
        isDrivePath ? { dataBareDrivePath: "" } : {},
      ),
    );
    offset = index + path.length;
  }
  if (offset < value.length) parts.push({ type: "text", value: value.slice(offset) });
  const autolinks = walk.options.extensions.changeRequest?.autolinks;
  if (autolinks) {
    parts = parts.flatMap((part) => {
      if (part.type !== "text") return [part];
      const found = autolinks(part.value);
      if (found.length === 0) return [part];
      const linked: ElementContent[] = [];
      let start = 0;
      for (const reference of found) {
        if (start < reference.index) {
          linked.push({ type: "text", value: part.value.slice(start, reference.index) });
        }
        linked.push(
          link(reference.url, reference.label, { dataPullRequestAutolink: reference.kind }),
        );
        start = reference.index + reference.text.length;
      }
      if (start < part.value.length) linked.push({ type: "text", value: part.value.slice(start) });
      return linked;
    });
  }
  return parts.length === 1 && parts[0]!.type === "text" ? null : parts;
}

// Copy untouched runs only when the next expansion arrives, so intervening edits stay visible.
function expandChildren(children: ElementContent[]) {
  const output: ElementContent[] = [];
  let next = 0;
  function copyUntil(end: number) {
    while (next < end) output.push(children[next++]!);
  }
  return {
    replace(index: number, parts: ElementContent[]) {
      copyUntil(index);
      next = index + 1;
      for (const part of parts) output.push(part);
    },
    finish() {
      copyUntil(children.length);
      return output;
    },
  };
}

function transform(node: Root | Element, walk: Walk, inLink: boolean, inCode: boolean) {
  let loose: boolean | undefined;
  const listIsLoose = () => (loose ??= isLooseList(node, walk.source));
  const children = node.children as ElementContent[];
  let expanded: ReturnType<typeof expandChildren> | undefined;
  for (let index = 0; index < children.length; index++) {
    const child = children[index]!;
    if (child.type === "text") {
      if (inCode) continue;
      if (walk.options.extensions.githubEmoji && child.value.includes(":")) {
        child.value = expandGithubEmojiAliases(child.value);
      }
      if (inLink) continue;
      const parts = linkText(child.value, walk);
      if (!parts) continue;
      if (parts.length === 1) children[index] = parts[0]!;
      else (expanded ??= expandChildren(children)).replace(index, parts);
      continue;
    }
    if (child.type !== "element") continue;
    // Words gives what it generates a source position; raw HTML that copies its attributes has none.
    if (child.properties.dataDirective !== undefined && child.position) {
      children[index] = codexDirective(child, walk, inLink);
      index--;
      continue;
    }
    const { tagName, properties: props } = child;
    if (tagName === "math") {
      // Sanitizing drops MathML, so math waits under a placeholder until after it.
      const clean = walk.mathEnabled && child.position ? sanitizeMath(child) : null;
      if (clean) {
        const entry: StashedMath = { svg: clean, searchText: "" };
        walk.mathEntries.push(entry);
        const key = `${walk.mathKey}-${walk.math.size}`;
        walk.math.set(key, entry);
        children[index] = {
          type: "element",
          tagName: "span",
          properties: { id: key },
          children: [],
        };
      }
      continue;
    }
    if (tagName === "a" && props.dataFootnoteRef !== undefined) {
      // remark-rehype's footnote markup, before rehype-sanitize prefixes ids again.
      props.href = `#user-content-${String(props.href).slice(1)}`;
      props.id = `user-content-${String(props.id)}`;
      props.ariaDescribedBy = ["footnote-label"];
    } else if (tagName === "a" && props.dataFootnoteBackref !== undefined) {
      const { href, ariaLabel } = props;
      child.properties = {
        href: `#user-content-${String(href).slice(1)}`,
        dataFootnoteBackref: "",
        ariaLabel,
        className: ["data-footnote-backref"],
      };
    } else if (tagName === "li" && typeof props.id === "string" && props.id.startsWith("fn-")) {
      props.id = `user-content-${props.id}`;
    } else if (tagName === "section" && props.dataFootnotes !== undefined) {
      child.properties = { dataFootnotes: "", className: ["footnotes"] };
      child.children.unshift({
        type: "element",
        tagName: "h2",
        properties: { className: ["sr-only"], id: "footnote-label" },
        children: [{ type: "text", value: "Footnotes" }],
      });
    } else if (tagName === "a" && typeof props.href === "string") {
      // remarkNormalizeLinksAndTagInlineCode: a Windows drive path links as a file URL.
      const path = windowsPath(props.href);
      const page = walk.options.extensions.changeRequest ?? walk.options.extensions.mediaPage;
      const href = page ? resolveChangeRequestMediaUrl(props.href, page) : props.href;
      props.href = path ? driveFileUrl(path) : normalizeUri(href);
      if (child.position) props.href = restoreIpv6Host(props.href);
    } else if (tagName === "img" && typeof props.src === "string") {
      const page = walk.options.extensions.changeRequest ?? walk.options.extensions.mediaPage;
      const src = page ? resolveChangeRequestMediaUrl(props.src, page) : props.src;
      props.src = windowsPath(src) ?? normalizeUri(src);
      // Sanitizing drops the scheme from `src`.
      if (walk.options.extensions.inert && src.startsWith("attachment:")) props.dataLocalSrc = src;
    } else if (tagName === "code" && isElement(node, "pre")) {
      if (props.dataMeta !== undefined) {
        props.dataCodeMeta = props.dataMeta;
        delete props.dataMeta;
      }
    } else if (tagName === "code" && !inLink) {
      props.dataInlineCode = "";
    } else if (tagName === "ol" && walk.options.extensions.userMessage) {
      keepListNumbers(child, walk.source);
    } else if (tagName === "li") {
      // A block directive can become a paragraph during transform, making a tight list loose.
      if (
        loose !== undefined &&
        child.children.some(
          (part) => isElementNode(part) && part.properties.dataDirective !== undefined,
        )
      ) {
        loose = undefined;
      }
      const firstBlock = child.children.find(isElementNode);
      if (
        isElement(firstBlock, "pre") &&
        recoverIndentedCode(child, listIsLoose, walk, inLink, inCode)
      ) {
        continue;
      }
      // Tight items put the checkbox directly in `<li>`, loose ones inside its first `<p>`.
      const checkbox = isElement(child.children[0], "input")
        ? child.children[0]
        : isElement(firstBlock, "p") && isElement(firstBlock.children[0], "input")
          ? firstBlock.children[0]
          : undefined;
      if (checkbox) {
        props.className = ["task-list-item"];
        const { checked } = checkbox.properties;
        checkbox.properties = { type: "checkbox", checked, disabled: true };
        // Only the generated checkbox owns the marker, not raw HTML inputs in the same item.
        const start = child.position?.start.offset;
        const marker = start === undefined ? null : taskListMarkerOffset(walk.source, start);
        if (marker !== null) {
          checkbox.position = {
            start: { line: 1, column: marker + 1, offset: marker },
            end: { line: 1, column: marker + 4, offset: marker + 3 },
          };
        }
        if (node.type === "element") node.properties.className = ["contains-task-list"];
      }
      if (child.position) breakLines(child, walk.options.breaks);
    } else if (tagName === "p" && Object.keys(child.properties).length === 0) {
      // Words writes a Markdown paragraph bare; one with attributes is raw HTML, which keeps its
      // lines as written, as remark-breaks never touched raw HTML.
      breakLines(child, walk.options.breaks);
    } else if ((tagName === "h1" || tagName === "h2") && walk.breakHeadings) {
      // An underlined heading can span lines; a raw HTML one keeps its lines as written.
      breakLines(child, true);
    } else if (tagName === "blockquote") {
      // remarkGithubAlerts
      const paragraph = child.children.find((item) => item.type === "element");
      if (isElement(paragraph, "p")) {
        const leadingSpace =
          isElement(paragraph.children[0], "span") &&
          "dataLeadingWhitespace" in paragraph.children[0].properties
            ? 1
            : 0;
        const first = paragraph.children[leadingSpace];
        const text = first?.type === "text" ? first.value : "";
        const insight = leadingSpace === 0 ? walk.insightMarker?.exec(text) : null;
        const alert = insight ? null : GITHUB_ALERT_MARKER.exec(text);
        const hardBreak =
          alert !== null &&
          !/[\r\n]$/.test(alert[0]) &&
          isMarkdownHardBreak(paragraph.children[leadingSpace + 1]);
        // An alert marker followed by more inline content on its line is text, as remarkGithubAlerts reads it.
        const match = insight
          ? ([insight[0], "insight"] as const)
          : alert &&
              !escapedAlertQuotes.has(child) &&
              (hardBreak ||
                (leadingSpace === 0 &&
                  (alert[0].endsWith("\n") || paragraph.children.length === 1)))
            ? alert
            : null;
        if (match && first?.type === "text") {
          if (hardBreak) {
            paragraph.children.splice(0, leadingSpace + 2);
            const next = paragraph.children[0];
            if (next?.type === "text") {
              next.value = next.value.replace(/^\r?\n/, "");
              if (next.value === "") paragraph.children.shift();
            }
          } else {
            first.value = first.value.slice(match[0].length);
            if (first.value === "") paragraph.children.shift();
          }
          if (paragraph.children.length === 0) {
            const at = child.children.indexOf(paragraph);
            const next = child.children[at + 1];
            // The line ending after it goes too, as remark leaves none for a removed paragraph.
            const blank = next?.type === "text" && next.value.trim() === "" ? 2 : 1;
            child.children.splice(at, blank);
          }
          props.dataAlert = match[1]!.toLowerCase();
        }
      }
    }
    transform(
      child,
      walk,
      inLink || tagName === "a",
      inCode || tagName === "code" || tagName === "pre",
    );
  }
  if (expanded) node.children = expanded.finish();
}

/**
 * remark-breaks puts a `<br>` before every soft line ending, and remarkBreakAroundImageLines
 * before those next to a Markdown image. Both keep the line ending after it.
 */
/** A Markdown image alone on its line: nothing but a line ending (or the paragraph's edge) around it. */
function imageOwnsLine(items: ElementContent[], at: number): boolean {
  if (!isMarkdownImage(items[at])) return false;
  const before = items[at - 1];
  const after = items[at + 1];
  const startsLine =
    before === undefined ||
    (before.type === "text" && /\n[ \t]*$/.test(before.value)) ||
    isElement(before, "br");
  const endsLine = after === undefined || (after.type === "text" && /^[ \t]*\n/.test(after.value));
  return startsLine && endsLine;
}

const isBlockElement = (node: ElementContent | undefined) =>
  node?.type === "element" && CLOSES_PARAGRAPH.has(node.tagName);

/** Where the images that end a paragraph after its text start: a caption, then its screenshots. */
function trailingImagesStart(items: ElementContent[]): number | undefined {
  let start: number | undefined;
  for (let at = items.length - 1; at >= 0; at--) {
    const item = items[at]!;
    if (isMarkdownImage(item)) start = at;
    else if (!isElement(item, "br") && !(item.type === "text" && !item.value.trim())) return start;
  }
  return undefined;
}

function breakLines(paragraph: Element, breaks: boolean) {
  const items = paragraph.children;
  // Inline elements recurse here under `breaks`; only a paragraph's own end is a caption's end.
  const trailing =
    paragraph.tagName === "p" || paragraph.tagName === "li"
      ? trailingImagesStart(items)
      : undefined;
  const trailingImage = trailing === undefined ? undefined : items[trailing];
  const beforeTrailing = trailing === undefined ? undefined : items[trailing - 1];
  // A line ending before the images breaks below; kept indentation already starts a line.
  if (
    trailing !== undefined &&
    beforeTrailing &&
    !(
      beforeTrailing.type === "element" &&
      (beforeTrailing.tagName === "br" ||
        (beforeTrailing.tagName === "span" && "dataLeadingWhitespace" in beforeTrailing.properties))
    ) &&
    !(beforeTrailing.type === "text" && /\n[ \t]*$/.test(beforeTrailing.value))
  ) {
    items.splice(trailing, 0, BREAK, { type: "text", value: "\n" });
    if (beforeTrailing.type === "text") {
      beforeTrailing.value = beforeTrailing.value.replace(/[ \t]+$/, "");
      if (!beforeTrailing.value) items.splice(trailing - 1, 1);
    }
  }
  let expanded: ReturnType<typeof expandChildren> | undefined;
  for (let at = 0; at < items.length; at++) {
    const item = items[at]!;
    if (
      item.type === "element" &&
      breaks &&
      item.tagName !== "code" &&
      !CLOSES_PARAGRAPH.has(item.tagName)
    ) {
      breakLines(item, breaks);
    }
    if (item.type !== "text" || !item.value.includes("\n")) continue;
    const afterImage = imageOwnsLine(items, at - 1);
    const beforeImage =
      imageOwnsLine(items, at + 1) ||
      (trailingImage !== undefined && items[at + 1] === trailingImage);
    const afterBlock = isBlockElement(items[at - 1]) || (at === 0 && paragraph.tagName === "li");
    const beforeBlock =
      isBlockElement(items[at + 1]) || (at === items.length - 1 && paragraph.tagName === "li");
    const lines = item.value.split("\n");
    const parts: ElementContent[] = [];
    lines.forEach((line, index) => {
      // A hard break's own line ending follows its <br>, and adds no second one;
      // structural line endings around a list item's block children stay breaks between blocks.
      const afterHardBreak = index === 1 && lines[0] === "" && isElement(items[at - 1], "br");
      const blockBoundary =
        (index === 1 && lines[0] === "" && afterBlock) ||
        (index === lines.length - 1 && line === "" && beforeBlock);
      const breaksHere =
        index > 0 &&
        !afterHardBreak &&
        !blockBoundary &&
        (breaks || (index === 1 && afterImage) || (index === lines.length - 1 && beforeImage));
      if (index > 0) {
        if (breaksHere) {
          const previous = parts.at(-1);
          if (previous?.type === "text") previous.value = previous.value.replace(/[ \t]+$/, "");
          parts.push(BREAK);
        }
        parts.push({ type: "text", value: `\n${line}` });
      } else if (line) {
        parts.push({ type: "text", value: line });
      }
    });
    // Rejoin text that did not break, so the tree matches remark's text nodes.
    const merged: ElementContent[] = [];
    for (const part of parts) {
      const previous = merged.at(-1);
      if (part.type === "text" && previous?.type === "text") previous.value += part.value;
      else merged.push(part);
    }
    if (merged.length === 1) items[at] = merged[0]!;
    else (expanded ??= expandChildren(items)).replace(at, merged);
  }
  if (expanded) paragraph.children = expanded.finish();
}

/**
 * The wrapper copying reads (markdownClipboard's MATH_SELECTOR): the formula's TeX, as the source
 * Words drew it from, so copying any part of a formula copies the whole of it.
 */
// A formula wider than its block scrolls, with room for the glyphs that reach past its box; in a
// table it keeps its width and the table scrolls.
const MATH_SCROLL = [
  "max-w-full",
  "overflow-x-auto",
  "overflow-y-hidden",
  "py-0.75",
  "in-[.chat-markdown-table-container]:max-w-none",
  "in-[.chat-markdown-table-container]:overflow-visible",
];

const THREAD_FIND_MATH_SEGMENT_SEPARATOR = "\u001e";
const MATH_SEARCH_MARKDOWN_SYNTAX = /[\\*_~&<`[\]!@:|\r\n]|www\./i;
// Non-CJK Unicode Po punctuation keeps CommonMark/GFM/CJK flanking identical to `$`, `\`, `)`, `]`.
const MATH_MARKER_BOUND = "\u205c";
const MATH_MARKER_OPEN = "\u205d";
const MATH_MARKER_CLOSE = "\u205e";
const MATH_MARKER_DIGITS = ["\u2058", "\u2059", "\u205a", "\u205b"] as const;

function encodeMathMarker(fence: string, kind: string, index: number): string {
  let digits = "";
  let value = index;
  do {
    digits = MATH_MARKER_DIGITS[value % 4]! + digits;
    value = Math.floor(value / 4);
  } while (value > 0);
  return `${fence}${kind}${digits}${fence}`;
}

function decodeMathMarkerIndex(digits: string): number {
  let value = 0;
  for (let index = 0; index < digits.length; index++) {
    value = value * 4 + (digits.charCodeAt(index) - 0x2058);
  }
  return value;
}

interface MathSearchTarget {
  readonly entry: { searchText: string };
  readonly start: number;
  readonly end: number;
  readonly raw: string;
}

/** Search text normalized as ordinary Markdown without math, matching `threadFindText.ts`. */
function populateMathSearchText(walk: Walk, normalize = walk.options.mathSearch === true): void {
  const targets: MathSearchTarget[] = [];
  let needsParse = false;
  for (const entry of walk.mathEntries) {
    const tex = String(entry.svg.properties.ariaLabel ?? "").trim();
    const start = entry.svg.position?.start.offset;
    const end = entry.svg.position?.end.offset;
    if (start === undefined || end === undefined || start >= end) {
      entry.searchText = tex;
      continue;
    }
    const raw = walk.source.slice(start, end);
    if (/^(?:`{3,}|~{3,})/.test(raw)) {
      entry.searchText = tex;
      continue;
    }
    entry.searchText = raw;
    if (MATH_SEARCH_MARKDOWN_SYNTAX.test(raw)) needsParse = true;
    targets.push({ entry, start, end, raw });
  }
  if (!needsParse || !normalize) return;
  normalizeMathSearchText(targets, walk);
}

const MATH_POSITION = /<math [^<>]*?data-sourcepos="(\d+)-(\d+)"/g;

/** Search text for all of a file's math at once, by `positionKey`: it takes a parse of the file. */
function documentMathSearchTexts(
  html: string,
  walk: Walk,
  offsetOf: (byte: number) => number,
): ReadonlyMap<string, string> {
  const targets = new Map<string, MathSearchTarget>();
  for (const match of html.matchAll(MATH_POSITION)) {
    const start = offsetOf(Number(match[1]));
    const end = offsetOf(Number(match[2]));
    const raw = walk.source.slice(start, end);
    if (raw && !/^(?:`{3,}|~{3,})/.test(raw)) {
      targets.set(`math:${start}-${end}`, { entry: { searchText: raw }, start, end, raw });
    }
  }
  if ([...targets.values()].some(({ raw }) => MATH_SEARCH_MARKDOWN_SYNTAX.test(raw))) {
    normalizeMathSearchText([...targets.values()], walk);
  }
  return new Map([...targets].map(([key, { entry }]) => [key, entry.searchText]));
}

function normalizeMathSearchText(targets: MathSearchTarget[], walk: Walk): void {
  targets.sort((left, right) => left.start - right.start);
  const disjoint: MathSearchTarget[] = [];
  let prevEnd = 0;
  for (const target of targets) {
    if (target.start < prevEnd) continue;
    disjoint.push(target);
    prevEnd = target.end;
  }

  let fence = MATH_MARKER_BOUND;
  while (walk.source.includes(fence)) fence += MATH_MARKER_BOUND;

  let marked = "";
  let cursor = 0;
  for (let index = 0; index < disjoint.length; index++) {
    const target = disjoint[index]!;
    marked += walk.source.slice(cursor, target.start);
    marked += encodeMathMarker(fence, MATH_MARKER_OPEN, index);
    marked += target.raw;
    marked += encodeMathMarker(fence, MATH_MARKER_CLOSE, index);
    cursor = target.end;
  }
  marked += walk.source.slice(cursor);

  const plain = sanitizeChatHast(
    tokenize(
      renderToHtml(marked, {
        ...walk.renderOptions,
        math: false,
        texDelimiters: false,
        leadingWhitespace: false,
      }),
      () => 0,
    ).root,
  );

  const markerRe = new RegExp(`${fence}([\u205d\u205e])([\u2058-\u205b]+)${fence}`, "g");
  const results: Array<string | undefined> = Array.from({ length: disjoint.length });
  const sawOpen = new Uint8Array(disjoint.length);
  const sawClose = new Uint8Array(disjoint.length);
  const breaks = walk.options.breaks;
  let active = -1;
  let segments: string[] = [];
  let text = "";
  let crossedBlock = false;

  const resetActive = () => {
    active = -1;
    segments = [];
    text = "";
    crossedBlock = false;
  };
  const flushActive = () => {
    if (active < 0) return;
    crossedBlock = true;
    if (text.trim()) segments.push(text);
    text = "";
  };
  const appendText = (chunk: string, inPre: boolean) => {
    if (active < 0 || chunk.length === 0) return;
    if (inPre) {
      text += chunk;
    } else if (breaks && /[\r\n]/.test(chunk)) {
      const [first, ...rest] = chunk.split(/\r\n|\r|\n/);
      text += first!;
      for (const line of rest) {
        flushActive();
        text = ` ${line}`;
      }
    } else {
      text += chunk.replace(/\r\n|\r|\n/g, " ");
    }
  };

  const visit = (current: Root | Root["children"][number], inPre: boolean) => {
    if (current.type === "text") {
      const value = current.value;
      if (!value.includes(fence)) {
        appendText(value, inPre);
        return;
      }
      markerRe.lastIndex = 0;
      let offset = 0;
      for (const match of value.matchAll(markerRe)) {
        const matchIndex = match.index;
        if (matchIndex > offset) appendText(value.slice(offset, matchIndex), inPre);
        const idx = decodeMathMarkerIndex(match[2]!);
        if (idx < disjoint.length) {
          if (match[1] === MATH_MARKER_OPEN) {
            sawOpen[idx] = 1;
            resetActive();
            active = idx;
          } else {
            sawClose[idx] = 1;
            if (active === idx) {
              if (crossedBlock ? text.trim() : text.length > 0) segments.push(text);
              results[idx] = segments.join(THREAD_FIND_MATH_SEGMENT_SEPARATOR);
            }
            resetActive();
          }
        }
        offset = matchIndex + match[0].length;
      }
      if (offset < value.length) appendText(value.slice(offset), inPre);
      return;
    }
    if (current.type !== "element") return;
    const className = current.properties.className;
    if (Array.isArray(className) && className.includes("sr-only")) return;
    const block = THREAD_FIND_BLOCK_TAGS.has(current.tagName);
    if (block) flushActive();
    const outer = active;
    for (const child of current.children) visit(child, inPre || current.tagName === "pre");
    if (block) flushActive();
    // An unescaped pipe splits cells, and a row drops extra cells, closing marker included.
    if (current.tagName === "tr" && active >= 0 && active !== outer) {
      results[active] = segments.join(THREAD_FIND_MATH_SEGMENT_SEPARATOR);
      resetActive();
    }
  };

  for (const child of plain.children) visit(child, false);

  for (let index = 0; index < disjoint.length; index++) {
    const result = results[index];
    const target = disjoint[index]!;
    if (result !== undefined) {
      target.entry.searchText = result;
    } else if (!sawOpen[index] && !sawClose[index]) {
      target.entry.searchText = "";
    }
  }
}

function mathWrapper(svg: Element, searchText?: string): Element {
  const tex = String(svg.properties.ariaLabel ?? "").trim();
  const display =
    svg.properties.display === "block" ||
    /display:\s*block/.test(String(svg.properties.style ?? ""));
  // Read aloud tints the formula whose words it is saying by this markdown range.
  const source = svg.position && {
    dataMathStart: svg.position.start.offset,
    dataMathEnd: svg.position.end.offset,
  };
  return {
    type: "element",
    tagName: "span",
    properties: {
      ...source,
      dataThreadFindMath: searchText ?? tex,
      // An inherited rtl direction misplaces and clips the SVG's glyphs.
      dir: "ltr",
      ...(display
        ? {
            className: ["chat-markdown-math-display", "block", "px-0.5", ...MATH_SCROLL],
            dataMarkdownMath: "display",
            dataMarkdownCopy: `\\[\n${tex}\n\\]\n\n`,
          }
        : {
            // Fallback math fonts can overhang Words' SVG by ~0.2em, especially in headings.
            className: ["inline-block", "align-middle", "px-[0.25em]", ...MATH_SCROLL],
            dataMarkdownMath: "inline",
            dataMarkdownCopy: `\\(${tex}\\)`,
          }),
    },
    children: [svg],
  };
}

function restoreMath(node: Root | Element, math: Map<string, StashedMath>) {
  const children = node.children as ElementContent[];
  for (let index = 0; index < children.length; index++) {
    const child = children[index]!;
    if (child.type !== "element") continue;
    const id = child.properties.id;
    const entry = typeof id === "string" ? math.get(id.replace(/^user-content-/, "")) : undefined;
    if (entry) children[index] = mathWrapper(entry.svg, entry.searchText);
    else restoreMath(child, math);
  }
}

const addHeadingIds = rehypeHeadingIds();
const addTextDirection = rehypeTextDirection();
const preserveImageSourceMeta = rehypePreserveImageSourceMeta();
const normalizeLocalFileLinks = rehypeNormalizeLocalFileLinks();
const groupChipPunctuation = rehypeChipPunctuation();

const INSIGHT_OPENING = /^( {0,3})(`?)★ Insight[ \t]+─{3,}\2[ \t]*$/u;
const INSIGHT_CLOSING = /^( {0,3})(`?)─{3,}\2[ \t]*$/u;

interface InsightSource {
  readonly source: string;
  readonly tree: Root;
  readonly marker: RegExp;
  /** The offset in the message for an offset in `source`. */
  readonly toOriginal: (offset: number) => number;
}

/**
 * remarkAssistantInsights: a `★ Insight ───` line opens a quoted insight block, which a `───` line
 * at the same indentation closes; the end of the text closes one that never does. Lines in code
 * neither open nor close one, and an opening Words does not read as a quote's first line, as in
 * an HTML block or a quote's lazy line, stays text.
 */
function insightSource(text: string, options: RenderOptions): InsightSource | null {
  if (!text.includes("★ Insight")) return null;
  const code: Array<MarkdownRange> = [];
  const findCode = (node: Root | Element) => {
    for (const child of node.children) {
      if (child.type !== "element") continue;
      if (child.tagName === "pre" && child.position) {
        code.push([child.position.start.offset!, child.position.end.offset!]);
      } else findCode(child);
    }
  };
  findCode(parse(text, options));
  // Footnotes are the last elements, wherever the message defines them.
  code.sort((a, b) => a[0] - b[0]);
  const nonce = Math.random().toString(36).slice(2);
  const marker = new RegExp(String.raw`^\[!T3-INSIGHT-${nonce}-(\d+)\](?:\r?\n)?`);
  const anywhere = new RegExp(String.raw`\[!T3-INSIGHT-${nonce}-(\d+)\]`, "g");
  const lines = text.split(/(?<=\n)|(?<=\r)(?!\n)/u);
  const skipped = new Set<number>();
  for (;;) {
    const unopened = new Set<number>();
    // Each line's offset in the message and in the source, and how much longer it got.
    const offsets: Array<{ original: number; source: number; length: number; delta: number }> = [];
    let original = 0;
    let rewritten = 0;
    let opened = 0;
    const isCode = ascendingRangeLookup(code);
    let indent: string | undefined;
    const source = lines
      .map((line, lineIndex) => {
        const value = line.replace(/[\r\n]+$/u, "");
        const ending = line.slice(value.length);
        const inCode = isCode(original);
        let output = line;
        if (indent === undefined) {
          const opening = inCode
            ? null
            : INSIGHT_OPENING.exec(lineIndex === 0 ? value.replace(/^\uFEFF/u, "") : value);
          if (opening && !skipped.has(lineIndex)) {
            indent = opening[1] ?? "";
            opened++;
            unopened.add(lineIndex);
            output = `> [!T3-INSIGHT-${nonce}-${lineIndex}]${ending}`;
          }
        } else {
          const closing = inCode ? null : INSIGHT_CLOSING.exec(value);
          if (closing && closing[1] === indent) {
            indent = undefined;
            output = ending;
          } else output = `> ${line}`;
        }
        offsets.push({
          original,
          source: rewritten,
          length: line.length,
          delta: output.length - line.length,
        });
        original += line.length;
        rewritten += output.length;
        return output;
      })
      .join("");
    if (opened === 0) return null;
    const tree = parse(source, options);
    let stranded = false;
    const visit = (node: Root | Element, quoteStart: Text | undefined) => {
      for (const child of node.children) {
        if (child.type === "text") {
          for (const found of child.value.matchAll(anywhere)) {
            if (child === quoteStart && found.index === 0) {
              unopened.delete(Number(found[1]));
              continue;
            }
            skipped.add(Number(found[1]));
            stranded = true;
          }
        } else if (child.type === "element") {
          const paragraph =
            child.tagName === "blockquote" ? child.children.find(isElementNode) : undefined;
          const first = isElement(paragraph, "p") ? paragraph.children[0] : undefined;
          visit(child, first?.type === "text" ? first : quoteStart);
        }
      }
    };
    visit(tree, undefined);
    // A marker the parser dropped, as in an HTML comment, opened no quote.
    for (const lineIndex of unopened) skipped.add(lineIndex);
    if (stranded || unopened.size > 0) continue;
    return {
      source,
      tree,
      marker,
      toOriginal: (offset) => {
        let low = 0;
        let high = offsets.length - 1;
        while (low < high) {
          const mid = (low + high + 1) >>> 1;
          if (offsets[mid]!.source <= offset) low = mid;
          else high = mid - 1;
        }
        const line = offsets[low]!;
        return (
          line.original + Math.min(Math.max(offset - line.source - line.delta, 0), line.length)
        );
      },
    };
  }
}

/** Positions that point into an insight's rewritten source, moved back into the message. */
function restorePositions(node: Root | Element, toOriginal: (offset: number) => number) {
  for (const child of node.children) {
    if (child.type !== "element") continue;
    if (child.position) {
      const start = toOriginal(child.position.start.offset!);
      const end = toOriginal(child.position.end.offset!);
      child.position = {
        start: { line: 1, column: start + 1, offset: start },
        end: { line: 1, column: end + 1, offset: end },
      };
    }
    restorePositions(child, toOriginal);
  }
}

const PREVIEW_SEPARATED = new Set([
  "blockquote",
  "ul",
  "ol",
  "li",
  "table",
  "thead",
  "tbody",
  "tr",
]);

/** remarkThoughtPreview: the message as one line of text, keeping math, cut at `maxLength`. */
function flattenPreview(tree: Root, preview: NonNullable<MarkdownExtensions["preview"]>): Root {
  const children: ElementContent[] = [];
  let remaining = preview.maxLength;
  let fragments: string[] = [];
  const flush = () => {
    if (fragments.length === 0) return;
    children.push({ type: "text", value: fragments.join("").replace(/\s+/g, " ") });
    fragments = [];
  };
  const take = (value: string) => {
    const text = value.slice(0, remaining);
    remaining = text.length < value.length ? 0 : remaining - text.length;
    // A cut must not leave half a surrogate pair.
    return text.replace(/[\uD800-\uDBFF]$/, "");
  };
  const visit = (node: Root | ElementContent) => {
    if (remaining === 0) return;
    if (node.type === "text") {
      fragments.push(take(node.value));
      return;
    }
    if (
      node.type === "element" &&
      (node.properties.dataFootnotes !== undefined || node.properties.dataFootnoteRef !== undefined)
    ) {
      return;
    }
    if (node.type === "element" && node.properties.dataMarkdownMath !== undefined) {
      flush();
      // One line has no room for display math, which a preview shows inline.
      const svg = node.children[0];
      children.push(
        node.properties.dataMarkdownMath === "display" && svg?.type === "element"
          ? mathWrapper(
              {
                ...svg,
                properties: {
                  ...svg.properties,
                  ...(svg.tagName === "math" ? { display: "inline" } : {}),
                  style: "display:inline;vertical-align:middle;overflow:visible",
                },
              },
              typeof node.properties.dataThreadFindMath === "string"
                ? node.properties.dataThreadFindMath
                : undefined,
            )
          : node,
      );
      return;
    }
    if (node.type === "element" && node.tagName === "img") {
      fragments.push(take(String(node.properties.alt ?? "")));
      return;
    }
    if (node.type === "element" && node.tagName === "br") {
      fragments.push(take(" "));
      return;
    }
    if (node.type !== "root" && node.type !== "element") return;
    const separates = node.type === "root" || PREVIEW_SEPARATED.has(node.tagName);
    let first = true;
    for (const child of node.children as ElementContent[]) {
      if (remaining === 0) break;
      if (child.type === "text" && child.value.trim() === "" && separates) continue;
      if (!first && separates) fragments.push(take(" "));
      first = false;
      visit(child);
    }
  };
  visit(tree);
  flush();
  const head = children[0];
  const tail = children.at(-1);
  if (head?.type === "text") head.value = head.value.trimStart();
  if (tail?.type === "text") tail.value = tail.value.trimEnd();
  const visible = children.some((child) => child.type !== "text" || child.value);
  return {
    type: "root",
    children: visible ? children : [{ type: "text", value: preview.fallback }],
  };
}

/**
 * Links become their text, images their alt text unless the file holds them, inline code plain
 * text, Mermaid plain code.
 */
function makeInert(node: Root | Element) {
  const children = node.children as ElementContent[];
  let expanded: ReturnType<typeof expandChildren> | undefined;
  for (let index = 0; index < children.length; index++) {
    const child = children[index]!;
    if (child.type !== "element") continue;
    if (child.tagName === "a") {
      makeInert(child);
      if (child.children.length === 1) children[index] = child.children[0]!;
      else (expanded ??= expandChildren(children)).replace(index, child.children);
      continue;
    }
    if (child.tagName === "img") {
      if (String(child.properties.dataLocalSrc ?? "").startsWith("attachment:")) continue;
      children[index] = { type: "text", value: String(child.properties.alt ?? "") };
      continue;
    }
    if (child.tagName === "code" && child.properties.dataInlineCode !== undefined) {
      children[index] = { type: "text", value: textOf(child) };
      continue;
    }
    if (
      child.tagName === "code" &&
      [child.properties.className]
        .flat()
        .some((name) => String(name).toLowerCase() === "language-mermaid")
    ) {
      child.properties.className = ["language-text"];
    }
    makeInert(child);
  }
  if (expanded) node.children = expanded.finish();
}

function isFootnotesSection(node: Root["children"][number]): boolean {
  return (
    node.type === "element" &&
    node.tagName === "section" &&
    node.properties.dataFootnotes !== undefined
  );
}

function isFootnoteSeedParagraph(node: Root["children"][number]): boolean {
  if (node.type !== "element" || node.tagName !== "p") return false;
  let hasRef = false;
  for (const child of node.children) {
    if (child.type === "text") {
      if (child.value.trim() !== "") return false;
      continue;
    }
    if (
      child.type === "element" &&
      child.tagName === "sup" &&
      child.children.length === 1 &&
      child.children[0]?.type === "element" &&
      child.children[0].tagName === "a" &&
      child.children[0].properties.dataFootnoteRef !== undefined
    ) {
      hasRef = true;
      continue;
    }
    return false;
  }
  return hasRef;
}

function applyFootnoteMode(hast: Root, mode: NonNullable<MarkdownExtensions["footnotes"]>) {
  if (mode === "only") {
    hast.children = hast.children.filter(isFootnotesSection);
    return;
  }
  let droppedSeed = mode !== "omit-seeded";
  const kept: Root["children"] = [];
  for (const child of hast.children) {
    if (isFootnotesSection(child)) continue;
    if (!droppedSeed && isFootnoteSeedParagraph(child)) {
      droppedSeed = true;
      continue;
    }
    if (kept.length === 0 && child.type === "text" && child.value.trim() === "") continue;
    kept.push(child);
  }
  while (kept.length > 0) {
    const tail = kept.at(-1);
    if (tail?.type === "text" && tail.value.trim() === "") kept.pop();
    else break;
  }
  hast.children = kept;
}

/** ChatMarkdown's sanitized hast for `text`, rendered by Words. */
function wordsOptions(options: WordsHastOptions): RenderOptions {
  const { extensions } = options;
  const math = options.math && !extensions.userMessage;
  return {
    math,
    // llm-math's `\(…\)` and `\[…\]`, which agents write as often as `$`. Forges read them as
    // escaped brackets, so change request bodies keep them as text.
    texDelimiters: math && !extensions.changeRequest,
    autolinkBoundaries: true,
    // CommonMark's flanking rules leave `**文本。**后续` unclosed; this lets CJK emphasis close.
    cjk: true,
    singleTilde: !extensions.userMessage,
    leadingWhitespace: extensions.leadingWhitespace === true,
    windowsPaths: true,
    codeMeta: true,
    directives: CODEX_DIRECTIVES,
    // Previews and inert Markdown drop raw HTML, as their remark plugins dropped html nodes.
    ...(extensions.preview?.html === "text"
      ? { escapeHtml: true }
      : extensions.preview || extensions.inert
        ? { skipHtml: true }
        : { escapeHtml: options.escapeHtml }),
  };
}

/** Makes the state for one `transform`. Those for parts of a file share what reads all of it. */
function walks(
  source: string,
  options: WordsHastOptions,
  renderOptions: RenderOptions,
  insightMarker: RegExp | null = null,
): () => Walk {
  const { leadingWhitespace } = options.extensions;
  let documentDefinitions: string[] | undefined;
  const breakHeadings = options.breaks && !hasRawHeading(source, renderOptions);
  return () => ({
    definitions: (markdown) =>
      [
        ...markdownReferenceDefinitions(markdown),
        ...(documentDefinitions ??= markdownReferenceDefinitions(source)),
      ]
        .map((definition) => `${definition}\n\n`)
        .join(""),
    render: (markdown, indent) =>
      parse(markdown, {
        ...renderOptions,
        leadingWhitespace: leadingWhitespace === true && { indent },
      }),
    source,
    options,
    renderOptions,
    mathEnabled: renderOptions.math === true,
    math: new Map(),
    mathEntries: [],
    mathKey: `t3-math-${Math.random().toString(36).slice(2)}`,
    insightMarker,
    breakHeadings,
  });
}

/** Words' hast with the chat's additions, sanitized. Its math waits for `restoreMath`. */
function chatHast(tree: Root, walk: Walk, normalizeMath = walk.options.mathSearch === true): Root {
  transform(tree, walk, false, false);
  if (walk.mathEntries.length > 0) populateMathSearchText(walk, normalizeMath);
  preserveImageSourceMeta(tree as never);
  normalizeLocalFileLinks(tree as never);
  return sanitizeChatHast(tree);
}

export function wordsHast(markdown: string, options: WordsHastOptions): Root {
  const { extensions } = options;
  const text = options.questions === true ? blankCodexQuestionFences(markdown) : markdown;
  const renderOptions = wordsOptions(options);
  const insights = options.insights ? insightSource(text, renderOptions) : null;
  const source = insights?.source ?? text;
  const walk = walks(source, options, renderOptions, insights?.marker)();
  const hast = chatHast(insights?.tree ?? parse(source, renderOptions), walk);
  if (insights) {
    restorePositions(hast, insights.toOriginal);
    // Stashed math sits outside the tree, and its wrapper copies the offsets when restored.
    restorePositions(
      { type: "root", children: [...walk.math.values()].map((entry) => entry.svg) },
      insights.toOriginal,
    );
  }
  if (walk.math.size > 0) restoreMath(hast, walk.math);
  if (extensions.footnotes) applyFootnoteMode(hast, extensions.footnotes);
  if (extensions.inert) makeInert(hast);
  if (extensions.preview) return flattenPreview(hast, extensions.preview);
  addHeadingIds(hast);
  addTextDirection(hast as never);
  groupChipPunctuation(hast as never);
  return hast;
}

export interface WordsBlocks {
  /** The file's top-level blocks. One without a `tagName` stands for the whole file. */
  readonly blocks: ReadonlyArray<Omit<HtmlBlock, "tagName"> & { readonly tagName?: string }>;
  /** Blocks `first` up to `last` as `wordsHast` gives them for the whole file. */
  readonly hast: (first: number, last: number, mathSearch?: boolean) => Root;
  /** The ids in those blocks when headings have them all, which is quicker to tell than `hast`. */
  readonly headingIds: (first: number, last: number) => readonly string[] | null;
}

/**
 * A file's Markdown for a list that shows a few blocks at a time. Words reads the whole file, so
 * references and footnotes resolve, but making hast of its HTML takes over ten times as long, so
 * that waits until blocks are asked for.
 */
export function wordsBlocks(markdown: string, math: boolean): WordsBlocks {
  const options: WordsHastOptions = {
    math,
    breaks: false,
    escapeHtml: false,
    insights: false,
    extensions: {},
  };
  const source = markdownHtml(markdown, wordsOptions(options));
  const renders = new Map<
    ((markdown: string) => string) | undefined,
    { readonly html: string; readonly blocks: readonly HtmlBlock[] }
  >();
  const render = (respell?: (markdown: string) => string) => {
    let result = renders.get(respell);
    if (!result) {
      const html = source.render(respell);
      const blocks = htmlBlocks(html, (start) => {
        const { root, end } = tokenize(html, () => 0, undefined, start);
        return { end, size: hastSize(root) };
      });
      result = { html, blocks };
      renders.set(respell, result);
    }
    return result;
  };
  const part = (first: number, last: number, respell?: (markdown: string) => string) => {
    const { html, blocks } = render(respell);
    return html.slice(first === 0 ? 0 : blocks[first]?.start, blocks[last]?.start);
  };
  // Telling Words' positions from copied ones compares renders whose blocks differ.
  const isWhole = source.copiesPositions || render().blocks.length === 0;
  const parseRange = (first: number, last: number) =>
    parseHtml(
      isWhole ? source : { ...source, render: (respell) => part(first, last, respell) },
      (html) => html,
    );
  const nextWalk = walks(markdown, options, source.options);
  const searchOptions: WordsHastOptions = { ...options, mathSearch: true };
  let searchTexts: ReadonlyMap<string, string> | undefined;
  const contentOf = (first: number, last: number, mathSearch: boolean) => {
    const baseWalk = nextWalk();
    const walk = mathSearch ? { ...baseWalk, options: searchOptions } : baseWalk;
    const hast = chatHast(parseRange(first, last), walk, mathSearch && isWhole);
    if (walk.math.size === 0) return hast;
    if (mathSearch && !isWhole && walk.mathEntries.length > 0) {
      searchTexts ??= documentMathSearchTexts(render().html, walk, source.offsetOf);
      for (const entry of walk.mathEntries) {
        entry.searchText = searchTexts.get(positionKey(entry.svg)) ?? entry.searchText;
      }
    }
    restoreMath(hast, walk.math);
    return hast;
  };

  // A repeated heading's id counts those before it, so they are read once the blocks after are.
  const headingIds = createHeadingIds();
  const idsByBlock = new Map<number, ReadonlyArray<string | undefined>>();
  let idsUpTo = 0;
  let isReserved = false;
  const readIdsUpTo = (block: number) => {
    if (!isReserved) {
      isReserved = true;
      // Words' own footnote ids get two prefixes, so no heading's id meets one.
      if (HAS_ID.test(markdown)) {
        const { blocks } = render();
        for (let index = 0; index < blocks.length; index++) {
          if (HAS_ID.test(part(index, index + 1))) {
            headingIds.reserve(contentOf(index, index + 1, false));
          }
        }
      }
    }
    for (; idsUpTo < block; idsUpTo++) {
      if (!HEADING_TAG.test(part(idsUpTo, idsUpTo + 1))) continue;
      idsByBlock.set(idsUpTo, headingIds.assign(contentOf(idsUpTo, idsUpTo + 1, false)));
    }
  };

  const idsIn = (first: number, last: number) => {
    const ids: Array<string | undefined> = [];
    for (let index = first; index < last; index++) ids.push(...(idsByBlock.get(index) ?? []));
    return ids;
  };

  return {
    blocks: isWhole ? [{ start: 0, end: markdown.length, size: markdown.length }] : render().blocks,
    hast: (first, last, mathSearch = false) => {
      const hast = contentOf(first, last, mathSearch);
      if (isWhole) addHeadingIds(hast);
      else {
        readIdsUpTo(first);
        if (idsUpTo === first) {
          idsByBlock.set(first, headingIds.assign(hast));
          idsUpTo = last;
        } else {
          headingIds.restore(hast, idsIn(first, last));
        }
      }
      addTextDirection(hast as never);
      groupChipPunctuation(hast as never);
      return hast;
    },
    headingIds: (first, last) => {
      if (isWhole || HAS_ID.test(part(first, last))) return null;
      readIdsUpTo(last);
      return idsIn(first, last).filter((id) => id !== undefined);
    },
  };
}

export interface FastMdStreamHast {
  /**
   * Incrementally advance the stream to `fullText` (must extend the previous `fullText`).
   * Returns a sanitized HAST `Root` preserving object identity for every unchanged top-level block,
   * or `null` if the document uses whole-document syntax that requires a full `wordsHast` fallback.
   */
  push(fullText: string): Root | null;
  /** Release the underlying WASM streaming session. */
  free(): void;
}

const STREAM_NEWLINE: Text = { type: "text", value: "\n" };
const CLOSING_FENCE_PREFIX = /^[ ]{0,3}(?:`{3,}|~{3,})[ \t]*$/;

interface StreamBlock {
  readonly id: number;
  kind: BlockKind;
  sealed: boolean;
  nodes: ElementContent[];
  rawNodes: ElementContent[];
  hasHeading: boolean;
  hasAuthoredId: boolean;
  assignedIds: ReadonlyArray<string | undefined> | undefined;
  codeText: string | undefined;
  codePre: Element | undefined;
  codeEl: Element | undefined;
  isMathFence: boolean;
  tableEl: Element | undefined;
  tableBody: Element | undefined;
}

function cloneStrippingHeadingIds(node: ElementContent): ElementContent {
  if (node.type !== "element") return node;
  let props = node.properties;
  if (HEADING.test(node.tagName) && props.id !== undefined) {
    const { id: _id, ...rest } = props;
    props = rest;
  }
  const children = node.children.map(cloneStrippingHeadingIds);
  return { ...node, properties: props, children };
}

function sameIds(
  a: ReadonlyArray<string | undefined> | undefined,
  b: ReadonlyArray<string | undefined>,
): boolean {
  if (a === undefined || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function incrementalUtf16Offsets() {
  const steps: number[] = [];
  let readIndex = 0;
  let readByte = 0;
  let asciiOnly = true;
  let scannedLen = 0;

  return (byte: number, source: string): number => {
    if (source.length > scannedLen) {
      if (asciiOnly) {
        for (let i = scannedLen; i < source.length; i++) {
          if (source.charCodeAt(i) >= 0x80) {
            asciiOnly = false;
            break;
          }
        }
      }
      scannedLen = source.length;
    }
    if (asciiOnly) return Math.min(byte, source.length);
    const bytesAt = (index: number) => {
      const code = source.charCodeAt(index);
      if (code < 0x80) return 1;
      if (code < 0x800) return 2;
      return source.codePointAt(index)! >= 0x10000 ? 4 : 3;
    };
    while (readIndex < source.length && readByte <= byte) {
      const bytes = bytesAt(readIndex);
      if (readByte + bytes > (steps.length / 2) * OFFSET_STEP) steps.push(readIndex, readByte);
      readByte += bytes;
      readIndex += bytes === 4 ? 2 : 1;
    }
    if (steps.length === 0) return 0;
    const step = Math.min(Math.floor(byte / OFFSET_STEP), steps.length / 2 - 1) * 2;
    let index = steps[step]!;
    let start = steps[step + 1]!;
    while (index < source.length) {
      const bytes = bytesAt(index);
      if (start + bytes > byte) return index;
      start += bytes;
      index += bytes === 4 ? 2 : 1;
    }
    return source.length;
  };
}

function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      bytes += 4;
      i += 1;
    } else bytes += 3;
  }
  return bytes;
}

/**
 * Incremental streaming HAST builder powered by FastMD's `FastMdHtmlSession` (`FMD1` patches).
 * Keeps each unchanged top-level block's HAST nodes cached by `BlockId`, avoiding O(N^2) re-parsing
 * and re-sanitization when `splitMarkdownStreamBlocks` falls back to whole-document streaming.
 */
export function createFastMdStreamHast(
  options: WordsHastOptions,
  finalizeBlock?: (blockRoot: Root, text: string) => void,
): FastMdStreamHast | null {
  const { extensions } = options;
  if (
    options.insights ||
    options.mathSearch ||
    extensions.preview ||
    extensions.footnotes ||
    extensions.inert
  ) {
    return null;
  }
  const renderOptions = wordsOptions(options);
  let session: FastMdHtmlSession | null = null;
  try {
    session = createHtmlSession({
      ...toFastMdOptions(renderOptions),
      sourcePositions: true,
      emitBlockIds: false,
    });
  } catch {
    return null;
  }

  let committedLen = 0;
  let seenLen = 0;
  let prevText = "";
  let degraded = false;
  let hasRefDefs = false;
  let refDefsDirty = false;
  let refDefsPrefix = "";
  let refDefsByteLen = 0;
  let anyHeading = false;
  let anyAuthoredId = false;
  let persistentHeadingIds = createHeadingIds();
  let persistentHeadingCount = 0;
  let needsFullHeadingReconcile = false;

  const blocks: StreamBlock[] = [];
  const blockById = new Map<number, StreamBlock>();
  const mapByte = incrementalUtf16Offsets();

  const canHandleChunk = (chunk: string): boolean => {
    if (
      chunk.includes("[^") ||
      chunk.includes("[!") ||
      /-sourcepos/i.test(chunk) ||
      chunk.includes("t3-thread://") ||
      (options.questions && chunk.includes(":::")) ||
      (options.breaks && RAW_HEADING.test(chunk)) ||
      (renderOptions.texDelimiters && (chunk.includes("$$") || chunk.includes("\\[")))
    ) {
      return false;
    }
    if (chunk.includes("]:")) {
      hasRefDefs = true;
      refDefsDirty = true;
    }
    return true;
  };

  const makeBlockWalk = (fullText: string): Walk => ({
    definitions: (md) =>
      [...markdownReferenceDefinitions(md), ...markdownReferenceDefinitions(fullText)]
        .map((def) => `${def}\n\n`)
        .join(""),
    render: (md, indent) =>
      parse(md, {
        ...renderOptions,
        leadingWhitespace: extensions.leadingWhitespace === true && { indent },
      }),
    source: fullText,
    options,
    renderOptions,
    mathEnabled: renderOptions.math === true,
    math: new Map(),
    mathEntries: [],
    mathKey: `t3-math-${Math.random().toString(36).slice(2)}`,
    insightMarker: null,
    breakHeadings: options.breaks,
  });

  const compileHtml = (
    html: string,
    fullText: string,
    offsetOf: (byte: number) => number,
  ): {
    nodes: ElementContent[];
    hasHeading: boolean;
    hasAuthoredId: boolean;
  } | null => {
    const tokenized = tokenize(html, offsetOf);
    if (!tokenized.balanced) return null;
    if (renderOptions.math && fullText.includes("$")) {
      for (const node of tokenized.positioned) {
        if (node.tagName !== "a" || !node.position || typeof node.properties.href !== "string") {
          continue;
        }
        const value = literalFileLinkLabel(fullText, node.properties.href, node.children);
        if (value !== null) node.children = [{ type: "text", value }];
      }
    }
    const walk = makeBlockWalk(fullText);
    const hast = chatHast(tokenized.root, walk, false);
    if (walk.math.size > 0) restoreMath(hast, walk.math);
    addTextDirection(hast as never);
    groupChipPunctuation(hast as never);
    if (finalizeBlock) finalizeBlock(hast, fullText);
    return {
      nodes: hast.children as ElementContent[],
      hasHeading: HEADING_TAG.test(html),
      hasAuthoredId: HAS_ID.test(html),
    };
  };

  const attachBlockMetadata = (block: StreamBlock) => {
    block.codePre = undefined;
    block.codeEl = undefined;
    block.codeText = undefined;
    block.isMathFence = false;
    block.tableEl = undefined;
    block.tableBody = undefined;
    if (block.kind === BlockKind.FencedCode && block.nodes.length === 1) {
      const pre = block.nodes[0];
      if (
        isElement(pre, "pre") &&
        pre.children.length === 1 &&
        isElement(pre.children[0], "code")
      ) {
        const code = pre.children[0];
        block.codePre = pre;
        block.codeEl = code;
        block.codeText = textOf(code);
        const cls = code.properties.className;
        block.isMathFence =
          Array.isArray(cls) && cls.some((c) => String(c).toLowerCase() === "language-math");
      }
    } else if (block.kind === BlockKind.Table && block.nodes.length === 1) {
      const table = block.nodes[0];
      if (isElement(table, "table")) {
        block.tableEl = table;
        block.tableBody = table.children.find((c): c is Element => isElement(c, "tbody"));
      }
    }
  };

  const makeCodeNodes = (
    block: StreamBlock,
    codeText: string,
    endOffset: number,
    fullText: string,
  ): ElementContent[] => {
    const pre = block.codePre!;
    const code = block.codeEl!;
    const nextCode: Element = {
      ...code,
      children: codeText.length > 0 ? [{ type: "text", value: codeText }] : [],
    };
    const nextPre: Element = {
      ...pre,
      ...(pre.position
        ? {
            position: {
              start: pre.position.start,
              end: { line: 1, column: endOffset + 1, offset: endOffset },
            },
          }
        : {}),
      children: [nextCode],
    };
    const root: Root = { type: "root", children: [nextPre] };
    if (finalizeBlock) finalizeBlock(root, fullText);
    return root.children as ElementContent[];
  };

  const ensureRefDefs = (fullText: string, upTo: number) => {
    if (!hasRefDefs || !refDefsDirty) return;
    const defs = markdownReferenceDefinitions(fullText.slice(0, upTo));
    refDefsPrefix = defs.length > 0 ? `${defs.join("\n\n")}\n\n` : "";
    refDefsByteLen = utf8ByteLength(refDefsPrefix);
    refDefsDirty = false;
  };

  const compileSlice = (
    fullText: string,
    sliceStartUtf16: number,
    sliceStartByte: number,
  ): { nodes: ElementContent[]; hasHeading: boolean; hasAuthoredId: boolean } | null => {
    const slice = fullText.slice(sliceStartUtf16);
    if (slice.trim().length === 0) {
      return { nodes: [], hasHeading: false, hasAuthoredId: false };
    }
    const useRefs = hasRefDefs && slice.includes("[");
    if (useRefs) ensureRefDefs(fullText, sliceStartUtf16);
    const input = useRefs && refDefsPrefix ? refDefsPrefix + slice : slice;
    const prefixBytes = useRefs ? refDefsByteLen : 0;
    const html = renderToHtml(input, { ...renderOptions, sourcePositions: true }, slice);
    return compileHtml(html, fullText, (byte) => {
      const rel = byte - prefixBytes;
      return rel <= 0 ? sliceStartUtf16 : mapByte(sliceStartByte + rel, fullText);
    });
  };

  const setHeadingIdFirst = (nodes: ElementContent[]) => {
    for (const node of nodes) {
      if (
        node.type === "element" &&
        HEADING.test(node.tagName) &&
        node.properties.id !== undefined
      ) {
        const { id, ...rest } = node.properties;
        node.properties = { id, ...rest };
      }
    }
  };

  const reconcileHeadingIds = (
    extraTail: { nodes: ElementContent[]; hasHeading: boolean; hasAuthoredId: boolean } | null,
    skipLastCommitted: boolean,
  ): ElementContent[] | null => {
    if (!anyHeading && !extraTail?.hasHeading) return null;
    const limit = skipLastCommitted ? blocks.length - 1 : blocks.length;

    // Fast O(1) append-only path when no authored ids exist and no earlier heading was replaced/removed.
    if (
      !needsFullHeadingReconcile &&
      !anyAuthoredId &&
      !extraTail?.hasAuthoredId &&
      persistentHeadingCount <= limit
    ) {
      for (let i = persistentHeadingCount; i < limit; i++) {
        const b = blocks[i]!;
        if (!b.hasHeading) continue;
        const cloned = b.rawNodes.map(cloneStrippingHeadingIds);
        const assigned = persistentHeadingIds.assign({ type: "root", children: cloned as never });
        setHeadingIdFirst(cloned);
        b.nodes = cloned;
        b.assignedIds = assigned;
      }
      persistentHeadingCount = limit;
      if (!extraTail?.hasHeading) return null;
      // Assign only the transient partial tail heading without re-cloning committed headings.
      const tailIds = createHeadingIds();
      for (let i = 0; i < limit; i++) {
        const b = blocks[i]!;
        if (!b.assignedIds) continue;
        for (const id of b.assignedIds) {
          if (id !== undefined) tailIds.reserve({ properties: { id } });
        }
      }
      const cloned = extraTail.nodes.map(cloneStrippingHeadingIds);
      tailIds.assign({ type: "root", children: cloned as never });
      setHeadingIdFirst(cloned);
      return cloned;
    }

    const ids = createHeadingIds();
    if (anyAuthoredId || extraTail?.hasAuthoredId) {
      for (let i = 0; i < limit; i++) {
        const b = blocks[i]!;
        if (b.hasAuthoredId) ids.reserve({ type: "root", children: b.rawNodes as never });
      }
      if (extraTail?.hasAuthoredId) {
        ids.reserve({ type: "root", children: extraTail.nodes as never });
      }
    }
    for (let i = 0; i < limit; i++) {
      const b = blocks[i]!;
      if (!b.hasHeading) continue;
      const cloned = b.rawNodes.map(cloneStrippingHeadingIds);
      const assigned = ids.assign({ type: "root", children: cloned as never });
      if (!sameIds(b.assignedIds, assigned)) {
        setHeadingIdFirst(cloned);
        b.nodes = cloned;
        b.assignedIds = assigned;
      }
    }
    if (!anyAuthoredId && !extraTail?.hasAuthoredId && !extraTail?.hasHeading) {
      persistentHeadingIds = ids;
      persistentHeadingCount = limit;
      needsFullHeadingReconcile = false;
    } else if (extraTail?.hasHeading) {
      const cloned = extraTail.nodes.map(cloneStrippingHeadingIds);
      ids.assign({ type: "root", children: cloned as never });
      setHeadingIdFirst(cloned);
      return cloned;
    }
    return null;
  };

  const free = () => {
    if (session) {
      session.free();
      session = null;
    }
    blocks.length = 0;
    blockById.clear();
  };

  return {
    push(fullText: string): Root | null {
      if (degraded || !session) return null;
      if (fullText.length < prevText.length || !fullText.startsWith(prevText)) {
        degraded = true;
        free();
        return null;
      }
      if (fullText.length > seenLen) {
        if (!canHandleChunk(fullText.slice(seenLen))) {
          degraded = true;
          free();
          return null;
        }
        seenLen = fullText.length;
      }
      prevText = fullText;

      const lastNl = fullText.lastIndexOf("\n");
      const nextCommittedLen = lastNl >= 0 ? lastNl + 1 : 0;
      let headingsDirty = false;

      if (nextCommittedLen > committedLen) {
        const delta = fullText.slice(committedLen, nextCommittedLen);
        committedLen = nextCommittedLen;
        const offsetFn = (byte: number) => mapByte(byte, fullText);
        let failed = false;

        session.forEachPushOp(delta, (kind, slot, blockKind, _provisional, blockId, html) => {
          if (failed) return;
          if (kind === OpKind.AppendBlock) {
            const compiled = compileHtml(html, fullText, offsetFn);
            if (!compiled) {
              failed = true;
              return;
            }
            const block: StreamBlock = {
              id: blockId,
              kind: blockKind,
              sealed: false,
              nodes: compiled.nodes,
              rawNodes: compiled.nodes,
              hasHeading: compiled.hasHeading,
              hasAuthoredId: compiled.hasAuthoredId,
              assignedIds: undefined,
              codeText: undefined,
              codePre: undefined,
              codeEl: undefined,
              isMathFence: false,
              tableEl: undefined,
              tableBody: undefined,
            };
            attachBlockMetadata(block);
            blocks.push(block);
            blockById.set(blockId, block);
            if (compiled.hasHeading) {
              anyHeading = true;
              headingsDirty = true;
            }
            if (compiled.hasAuthoredId) {
              anyAuthoredId = true;
              headingsDirty = true;
            }
          } else if (kind === OpKind.ReplaceBlock) {
            const existing = blockById.get(blockId);
            const compiled = compileHtml(html, fullText, offsetFn);
            if (!compiled) {
              failed = true;
              return;
            }
            if (existing) {
              if (existing.hasHeading || compiled.hasHeading) {
                anyHeading = true;
                headingsDirty = true;
                needsFullHeadingReconcile = true;
              }
              if (existing.hasAuthoredId || compiled.hasAuthoredId) {
                anyAuthoredId = true;
                headingsDirty = true;
                needsFullHeadingReconcile = true;
              }
              existing.kind = blockKind;
              existing.nodes = compiled.nodes;
              existing.rawNodes = compiled.nodes;
              existing.hasHeading = compiled.hasHeading;
              existing.hasAuthoredId = compiled.hasAuthoredId;
              existing.assignedIds = undefined;
              attachBlockMetadata(existing);
            } else {
              const block: StreamBlock = {
                id: blockId,
                kind: blockKind,
                sealed: false,
                nodes: compiled.nodes,
                rawNodes: compiled.nodes,
                hasHeading: compiled.hasHeading,
                hasAuthoredId: compiled.hasAuthoredId,
                assignedIds: undefined,
                codeText: undefined,
                codePre: undefined,
                codeEl: undefined,
                isMathFence: false,
                tableEl: undefined,
                tableBody: undefined,
              };
              attachBlockMetadata(block);
              blocks.push(block);
              blockById.set(blockId, block);
              if (compiled.hasHeading) {
                anyHeading = true;
                headingsDirty = true;
              }
              if (compiled.hasAuthoredId) {
                anyAuthoredId = true;
                headingsDirty = true;
              }
            }
          } else if (kind === OpKind.AppendBlockContent) {
            const existing = blockById.get(blockId);
            if (!existing) return;
            if (slot === PatchSlot.CodeBody && existing.codePre && existing.codeEl) {
              existing.codeText = (existing.codeText ?? "") + decode(html);
              existing.nodes = makeCodeNodes(existing, existing.codeText, committedLen, fullText);
              existing.rawNodes = existing.nodes;
            } else if (slot === PatchSlot.TableBody && existing.tableEl) {
              const rowCompiled = compileHtml(
                `<table><tbody>${html}</tbody></table>`,
                fullText,
                offsetFn,
              );
              if (!rowCompiled || !isElement(rowCompiled.nodes[0], "table")) {
                failed = true;
                return;
              }
              const newTbody = rowCompiled.nodes[0].children.find((c): c is Element =>
                isElement(c, "tbody"),
              );
              const newRows = newTbody?.children ?? [];
              const prevTbody = existing.tableBody;
              let nextTable: Element;
              let nextTbody: Element;
              if (prevTbody) {
                nextTbody = { ...prevTbody, children: [...prevTbody.children, ...newRows] };
                nextTable = {
                  ...existing.tableEl,
                  children: existing.tableEl.children.map((c) => (c === prevTbody ? nextTbody : c)),
                };
              } else {
                nextTbody = {
                  type: "element",
                  tagName: "tbody",
                  properties: {},
                  children: [STREAM_NEWLINE, ...newRows],
                };
                nextTable = {
                  ...existing.tableEl,
                  children: [...existing.tableEl.children, nextTbody, STREAM_NEWLINE],
                };
              }
              existing.tableEl = nextTable;
              existing.tableBody = nextTbody;
              existing.nodes = [nextTable];
              existing.rawNodes = existing.nodes;
            }
          } else if (kind === OpKind.RemoveBlock) {
            const existing = blockById.get(blockId);
            if (existing) {
              blockById.delete(blockId);
              const idx = blocks.indexOf(existing);
              if (idx >= 0) blocks.splice(idx, 1);
              if (existing.hasHeading || existing.hasAuthoredId) {
                headingsDirty = true;
                needsFullHeadingReconcile = true;
              }
            }
          } else if (kind === OpKind.SealBlock) {
            const existing = blockById.get(blockId);
            if (existing) {
              existing.sealed = true;
              if (existing.kind === BlockKind.FencedCode && existing.codePre && existing.codeEl) {
                if (renderOptions.math && existing.isMathFence && existing.codePre.position) {
                  const startUtf16 = existing.codePre.position.start.offset!;
                  const startByte = utf8ByteLength(fullText.slice(0, startUtf16));
                  const mathSlice = fullText.slice(startUtf16, committedLen);
                  const mathHtml = renderToHtml(
                    mathSlice,
                    { ...renderOptions, sourcePositions: true },
                    mathSlice,
                  );
                  const compiled = compileHtml(mathHtml, fullText, (byte) =>
                    mapByte(startByte + byte, fullText),
                  );
                  if (!compiled) {
                    failed = true;
                    return;
                  }
                  existing.nodes = compiled.nodes;
                  existing.rawNodes = compiled.nodes;
                  existing.codePre = undefined;
                  existing.codeEl = undefined;
                } else {
                  existing.nodes = makeCodeNodes(
                    existing,
                    existing.codeText ?? "",
                    committedLen,
                    fullText,
                  );
                  existing.rawNodes = existing.nodes;
                }
              }
            }
          }
        });

        if (failed) {
          degraded = true;
          free();
          return null;
        }
      }

      const openStartByte = session.openBlockStart();
      const tailLen = fullText.length - committedLen;
      const lastBlock = blocks.at(-1);

      // A pending link reference definition at the tail (`[late]: https://...` before a blank line
      // or EOF) can retroactively resolve an earlier block; render whole just for this transient
      // chunk while keeping the session alive for subsequent lines.
      const openPendingRefDef =
        (tailLen > 0 && fullText.slice(committedLen).includes("]:")) ||
        (openStartByte !== null &&
          lastBlock !== undefined &&
          !lastBlock.sealed &&
          lastBlock.kind === BlockKind.Paragraph &&
          fullText.slice(mapByte(openStartByte, fullText)).includes("]:"));
      if (openPendingRefDef) {
        const fallback = wordsHast(fullText, options);
        if (finalizeBlock) finalizeBlock(fallback, fullText);
        return fallback;
      }

      let skipLastCommitted = false;
      let extraTail: {
        nodes: ElementContent[];
        hasHeading: boolean;
        hasAuthoredId: boolean;
      } | null = null;

      if (openStartByte !== null && lastBlock && !lastBlock.sealed) {
        if (lastBlock.kind === BlockKind.FencedCode && lastBlock.codePre && lastBlock.codeEl) {
          if (tailLen > 0) {
            const tail = fullText.slice(committedLen);
            if (!CLOSING_FENCE_PREFIX.test(tail)) {
              skipLastCommitted = true;
              extraTail = {
                nodes: makeCodeNodes(
                  lastBlock,
                  `${lastBlock.codeText ?? ""}${tail}\n`,
                  fullText.length,
                  fullText,
                ),
                hasHeading: false,
                hasAuthoredId: false,
              };
            }
          }
        } else {
          const openStartUtf16 = mapByte(openStartByte, fullText);
          const needsOpenRender =
            tailLen > 0 ||
            lastBlock.kind === BlockKind.MathBlock ||
            (lastBlock.kind === BlockKind.Paragraph &&
              fullText
                .slice(openStartUtf16, Math.min(fullText.length, openStartUtf16 + 8))
                .trimStart()
                .startsWith("["));
          if (needsOpenRender) {
            const compiled = compileSlice(fullText, openStartUtf16, openStartByte);
            if (!compiled) {
              degraded = true;
              free();
              return null;
            }
            skipLastCommitted = true;
            extraTail = compiled;
            if (compiled.hasHeading || compiled.hasAuthoredId) headingsDirty = true;
          }
        }
      } else if (tailLen > 0) {
        const committedByte = utf8ByteLength(fullText.slice(0, committedLen));
        const compiled = compileSlice(fullText, committedLen, committedByte);
        if (!compiled) {
          degraded = true;
          free();
          return null;
        }
        extraTail = compiled;
        if (compiled.hasHeading || compiled.hasAuthoredId) headingsDirty = true;
      }

      let tailNodes = extraTail?.nodes ?? null;
      if (headingsDirty || extraTail?.hasHeading || extraTail?.hasAuthoredId) {
        const patchedTail = reconcileHeadingIds(extraTail, skipLastCommitted);
        if (patchedTail !== null) tailNodes = patchedTail;
      }

      const children: ElementContent[] = [];
      const limit = skipLastCommitted ? blocks.length - 1 : blocks.length;
      for (let i = 0; i < limit; i++) {
        const nodes = blocks[i]!.nodes;
        if (nodes.length === 0) continue;
        if (children.length > 0) children.push(STREAM_NEWLINE);
        for (const node of nodes) children.push(node);
      }
      if (tailNodes && tailNodes.length > 0) {
        if (children.length > 0) children.push(STREAM_NEWLINE);
        for (const node of tailNodes) children.push(node);
      }

      return { type: "root", children };
    },
    free,
  };
}

// An attribute can follow a quoted value or a `/` with no space.
const HAS_ID = /[\s"'/]id\s*=/i;
const HEADING_TAG = /<h[1-6][\s>]/i;

export interface CodexDirectiveSource {
  readonly name: string;
  readonly attributes: Record<string, string>;
  /** UTF-16 offsets of the whole directive in the source. */
  readonly start: number;
  readonly end: number;
  /** The label's text as written. */
  readonly label: string;
  /** Inside a link, where a file citation stays text. */
  readonly inLink: boolean;
}

/** The Codex directives in `markdown`, as Words reads them. */
export function codexDirectiveSources(markdown: string): CodexDirectiveSource[] {
  const found: CodexDirectiveSource[] = [];
  const visit = (node: Root | Element, inLink: boolean) => {
    for (const child of node.children) {
      if (child.type !== "element") continue;
      const name = child.properties.dataDirective;
      if (typeof name === "string" && child.position) {
        const { start, end } = child.position;
        const attributes = directiveAttributes(child);
        const hasLabel = textOf(child).trim().length > 0;
        found.push({
          name,
          attributes,
          start: start.offset!,
          end: end.offset!,
          label: hasLabel ? directiveLabel(markdown, child) : "",
          inLink,
        });
        if (name === "codex-followup" && (!hasLabel || !attributes.prompt?.trim())) continue;
      }
      visit(child, inLink || child.tagName === "a");
    }
  };
  visit(
    parse(markdown, {
      windowsPaths: true,
      autolinkBoundaries: true,
      directives: CODEX_DIRECTIVES,
    }),
    false,
  );
  return found;
}

/** The label of a directive as written, `:name[label]{…}`: brackets nest in it, and `\` escapes. */
function directiveLabel(markdown: string, directive: Element): string {
  const written = markdown.slice(directive.position!.start.offset, directive.position!.end.offset);
  const open = written.indexOf("[");
  if (open < 0) return "";
  // A nested link's destination can hold `]`, so skip each positioned descendant whole.
  const childEnds = new Map<number, number>();
  const offset = directive.position!.start.offset!;
  const collect = (node: Element) => {
    for (const child of node.children) {
      if (child.type !== "element") continue;
      if (!child.position) collect(child);
      else
        childEnds.set(child.position.start.offset! - offset, child.position.end.offset! - offset);
    }
  };
  collect(directive);
  let depth = 0;
  for (let index = open; index < written.length; index++) {
    const character = written[index];
    if (index > open && childEnds.has(index)) index = childEnds.get(index)! - 1;
    else if (character === "\\") index++;
    else if (character === "[") depth++;
    else if (character === "]" && --depth === 0) return written.slice(open + 1, index);
  }
  return "";
}

/**
 * Words' HTML for `markdown` as hast, unsanitized and without the chat's additions. Code blocks,
 * links, list items and math carry source positions.
 */
export function markdownTree(
  markdown: string,
  options: { skipHtml?: boolean; escapeHtml?: boolean; singleTilde?: boolean; math?: boolean } = {},
): Root {
  return parse(markdown, {
    windowsPaths: true,
    autolinkBoundaries: true,
    cjk: true,
    skipHtml: options.skipHtml === true,
    escapeHtml: options.escapeHtml === true,
    singleTilde: options.singleTilde !== false,
    math: options.math === true,
    texDelimiters: options.math === true,
  });
}

// Raw HTML can hide a formula in an open quote or comment, or write its own `<svg>`.
const RAW_HTML = /<[a-z/!?]/i;
// `parseHtml` turns formulas in a file link's label back into text.
const DOLLAR_LINK = /<a [^>]*?href="[^"]*(?:\$|%24)/;

/** The formulas Words reads in `text`, as source offsets, for editors that keep math as source. */
export function markdownMathRanges(text: string): Array<{ start: number; end: number }> {
  // Most drafts hold none of these, and one scan settles that.
  if (!/[$\\`~]/.test(text)) return [];
  // Words also reads a `$` formula across a line that ends in a backslash.
  if (!mayContainMath(text) && !(text.includes("$") && /\\[\r\n]/.test(text))) return [];
  const rendered = markdownHtml(text, { math: true, texDelimiters: true });
  const html = rendered.render();
  if (!html.includes("<math")) return [];
  // The composer asks on every key press; fast path scans data-sourcepos directly.
  if (!RAW_HTML.test(text) && !DOLLAR_LINK.test(html)) {
    return Array.from(html.matchAll(MATH_POSITION), (match) => ({
      start: rendered.offsetOf(Number(match[1])),
      end: rendered.offsetOf(Number(match[2])),
    }));
  }
  const ranges: Array<{ start: number; end: number }> = [];
  const visit = (node: Root | Element) => {
    for (const child of node.children) {
      if (child.type !== "element") continue;
      if (child.tagName === "math") {
        if (child.position) {
          ranges.push({ start: child.position.start.offset!, end: child.position.end.offset! });
        }
        continue;
      }
      visit(child);
    }
  };
  visit(
    parseHtml(
      {
        ...rendered,
        render: (respell, escapeHtml) =>
          respell || escapeHtml ? rendered.render(respell, escapeHtml) : html,
      },
      (part) => part,
    ),
  );
  return ranges;
}

// Backslashes before a `*` are doubled too, or `\\*` would leave the `*` unescaped.
// The lookbehind starts each match at a run's first backslash, keeping long runs linear.
const escapeAsterisks = (text: string) => text.replace(/(?<!\\)(\\*)\*/g, "$1$1\\*");

/** Text whose emphasis is already resolved, for a Markdown preview: `*` stays literal, formulas stay math. */
export function escapeAsterisksOutsideMath(text: string): string {
  if (!text.includes("*")) return text;
  let escaped = "";
  let from = 0;
  for (const { start, end } of markdownMathRanges(text)) {
    escaped += escapeAsterisks(text.slice(from, start)) + text.slice(start, end);
    from = end;
  }
  return escaped + escapeAsterisks(text.slice(from));
}

/** The HTML comments Words reads as raw HTML in `markdown`, not as code or text, as source offsets. */
export function markdownHtmlComments(markdown: string): Array<{ start: number; end: number }> {
  const openers = [...markdown.matchAll(/<!--(?!-?>)/g)].map((match) => match.index);
  if (openers.length === 0) return [];
  // A mark after each opener keeps a comment a comment; Words writes only real ones unescaped.
  let marked = "";
  let from = 0;
  for (const [index, at] of openers.entries()) {
    marked += `${markdown.slice(from, at + 4)}\uE000${index}\uE001`;
    from = at + 4;
  }
  const html = renderToHtml(marked + markdown.slice(from), { windowsPaths: true });
  return [...html.matchAll(/<!--\uE000(\d+)\uE001/g)].map((match) => {
    const start = openers[Number(match[1])]!;
    const close = markdown.indexOf("-->", start + 4);
    return { start, end: close < 0 ? markdown.length : close + 3 };
  });
}

const footnoteRefAnchor = (node: Element) => {
  const [sup] = node.children;
  return isElement(sup, "sup") && isElement(sup.children[0], "a") ? sup.children[0] : undefined;
};

/** Labels of the footnotes `markdown` defines, in quotes and lists too, as Words reads them. */
export function markdownFootnoteLabels(markdown: string): string[] {
  const candidates = new Map<string, string>();
  for (const match of markdown.matchAll(/\[\^((?:[^\s\\[\]]|\\.)+)\]:/g)) {
    const key = match[1]!.toLowerCase();
    if (!candidates.has(key)) candidates.set(key, match[1]!);
  }
  const labels = [...candidates.values()];
  if (labels.length === 0) return [];
  // Each label is cited in its own paragraph ahead of the text; it links only when defined.
  const probe = `${labels.map((label) => `[^${label}]`).join("\n\n")}\n\n`;
  const paragraphs = parse(probe + markdown.replace(/^\uFEFF/, ""), { windowsPaths: true })
    .children.filter((child) => isElement(child, "p"))
    .slice(0, labels.length);
  return labels.filter((_, index) => {
    const paragraph = paragraphs[index];
    return (
      paragraph !== undefined &&
      footnoteRefAnchor(paragraph)?.properties.dataFootnoteRef !== undefined
    );
  });
}

/** The labels `markdown` cites, in order and once per citation, when `labels` are defined. */
export function markdownFootnoteCitations(markdown: string, labels: readonly string[]): string[] {
  if (labels.length === 0 || !markdown.includes("[^")) return [];
  const stubs = labels.map((label, index) => `[^${label}]: ${index}`).join("\n");
  const tree = parse(`${stubs}\n\n<!-- -->\n\n${markdown}`, { windowsPaths: true });
  const numbers: string[] = [];
  const labelByNumber = new Map<string, string>();
  const visit = (node: Root | Element) => {
    for (const child of node.children) {
      if (child.type !== "element") continue;
      const id = typeof child.properties.id === "string" ? child.properties.id : "";
      if (child.tagName === "a" && child.properties.dataFootnoteRef !== undefined) {
        numbers.push(String(child.properties.href).replace(/^#fn-/, ""));
      } else if (child.tagName === "li" && id.startsWith("fn-")) {
        const text = child.children.find((item) => isElement(item, "p"))?.children[0];
        const label = text?.type === "text" ? labels[Number(text.value.trim())] : undefined;
        if (label !== undefined) labelByNumber.set(id.slice(3), label);
      } else visit(child);
    }
  };
  visit(tree);
  return numbers.flatMap((number) => labelByNumber.get(number) ?? []);
}

/**
 * The first definition of each label in `markdown`, as one line of Markdown. Words decides which
 * `[label]:` text defines one: each label is looked up before the text so an unclosed trailing
 * block cannot consume the lookups.
 */
export function markdownReferenceDefinitions(markdown: string): string[] {
  const labels = new Map<string, string>();
  for (const match of markdown.matchAll(/\[((?:[^\\[\]]|\\.){1,999})\]:/g)) {
    // A label wrapped inside a blockquote continues after `>` prefixes, which may also be text.
    for (const raw of [match[1]!, match[1]!.replace(/(\r\n?|\n)(?:[ \t]*>)+/g, "$1")]) {
      const label = raw.replace(/[ \t\r\n\f\v]+/g, " ");
      const key = label.replace(/^ | $/g, "").toLowerCase();
      if (key !== "" && !labels.has(key)) labels.set(key, label);
    }
  }
  if (labels.size === 0) return [];
  let probe = "";
  const lookups = new Map<number, string>();
  for (const label of labels.values()) {
    lookups.set(probe.length, label);
    probe += `[${label}]\n\n`;
  }
  probe += markdown.replace(/^\uFEFF/, "");
  const definitions: string[] = [];
  const visit = (node: Root | Element) => {
    for (const child of node.children) {
      if (child.type !== "element") continue;
      const label = lookups.get(child.position?.start.offset ?? -1);
      if (
        child.tagName === "a" &&
        label !== undefined &&
        child.properties.dataFootnoteRef === undefined
      ) {
        const href = String(child.properties.href ?? "")
          .replace(/&/g, "&amp;")
          .replace(/[<>\\\n]/g, encodeURIComponent);
        const title = child.properties.title;
        definitions.push(
          `[${label}]: <${href}>${typeof title === "string" ? ` "${title.replace(/\s+/g, " ").replace(/["\\]/g, "\\$&").replace(/&/g, "&amp;")}"` : ""}`,
        );
      } else visit(child);
    }
  };
  visit(parse(probe, { windowsPaths: true }));
  return definitions;
}

// Copy and paste ask Words where a bare URL ends: a trailing "?" stays outside, but "?q" joins it.
setBareLinkMeasure((text) => {
  const [paragraph] = markdownTree(text, { singleTilde: false }).children;
  const link = paragraph?.type === "element" ? paragraph.children[0] : undefined;
  return link?.type === "element" && link.tagName === "a" ? link.position?.end.offset : undefined;
});
