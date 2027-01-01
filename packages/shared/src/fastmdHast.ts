/**
 * Shared FastMD (WASM) -> sanitized HAST pipeline for Node/server consumers
 * (`chatMarkdownImageSources` and `threadFindText`).
 *
 * Mirrors `apps/web/src/markdown/wordsHast.ts` so server-side image extraction and
 * thread search use the exact same FastMD parser as the web/desktop renderer.
 */

import {
  Preset,
  renderToHtml as fastMdRenderToHtml,
  SecurityProfile,
  type FastMdRenderOptions,
} from "@t3tools/fastmd/core";
import type { Element, ElementContent, Root, Text } from "hast";
import { decodeString } from "micromark-util-decode-string";
import { find, html as htmlSchema, svg as svgSchema } from "property-information";

import { resolveCodexArtifactTemplate } from "./codexArtifactTemplates.ts";
import { resolveCodexFileCitationLink } from "./codexFileCitations.ts";
import { GITHUB_ALERT_MARKER, GITHUB_ALERT_MARKER_PREFIX } from "./markdownGithubAlerts.ts";
import {
  rehypeNormalizeLocalFileLinks,
  rehypePreserveImageSourceMeta,
  sanitizeChatHast,
} from "./markdownHast.ts";
import { absoluteFilePathMatches } from "./markdownLinks.ts";
import { expandIndentedCodeTabs } from "./markdownListIndentation.ts";
import { ascendingRangeLookup, type MarkdownRange } from "./markdownRanges.ts";
import { isWindowsDrivePath } from "./path.ts";
import {
  bareThreadLinkMatches,
  bareThreadLinkUnderscores,
  THREAD_LINK_PROTOCOL,
} from "./threadLinks.ts";
import { parseUrl } from "./url.ts";

export interface FastMdChatHastOptions {
  readonly breaks?: boolean;
  readonly escapeHtml?: boolean;
  readonly singleTilde?: boolean;
  readonly leadingWhitespace?: boolean;
  readonly insights?: boolean;
  readonly userMessage?: boolean;
  readonly sanitize?: boolean;
}

interface InternalRenderOptions {
  readonly singleTilde?: boolean;
  readonly leadingWhitespace?: boolean | { readonly indent: number };
  readonly escapeHtml?: boolean;
  readonly directives?: readonly string[];
  readonly sourcePositions?: boolean;
}

const CODEX_DIRECTIVES = ["codex-file-citation", "codex-followup", "artifact-template"];
const RAW_HEADING = /<h[12][\s/>]/i;
const HEADING = /^h[1-6]$/;
const HTML_ENTITY = /&(?:#(?:[xX][\da-fA-F]+|\d+)|[a-zA-Z][a-zA-Z\d]*);/g;

const VOID = new Set("area base br col embed hr img input link meta source track wbr".split(" "));
const TAG =
  /<(\/?)([a-zA-Z][\w:-]*)((?:(?:(?:[\t\n\f\r ]|(?<=[\t\n\f\r "'])\/(?!>))+|(?<=["']))[^\t\n\f\r "'>/=]+(?:[\t\n\f\r ]*=[\t\n\f\r ]*(?:"[^"]*"|'[^']*'|[^\t\n\f\r "'<>`]+))?)*)(?:[\t\n\f\r ]|(?<=[\t\n\f\r "'])\/(?!>))*(\/?)>|<!--(?:-?>|[\s\S]*?-->)|<![^>]*>|<\?[\s\S]*?\?>/g;
const ATTRIBUTE =
  /([^\t\n\f\r "'>/=]+)(?:[\t\n\f\r ]*=[\t\n\f\r ]*(?:"([^"]*)"|'([^']*)'|([^\t\n\f\r "'<>`]+)))?/g;
const CLOSES_PARAGRAPH = new Set(
  "address article aside blockquote center details dialog dir div dl fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 header hgroup hr li listing main menu nav ol p plaintext pre search section summary table ul xmp dd dt".split(
    " ",
  ),
);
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
const LIST_ITEM_SCOPE = new Set(
  "applet area article aside base basefont bgsound blockquote body br button caption center col colgroup dd details dir dl dt embed fieldset figcaption figure footer form frame frameset h1 h2 h3 h4 h5 h6 head header hgroup hr html iframe img input li link listing main marquee menu meta nav noembed noframes noscript object ol param plaintext pre script search section select source style summary table tbody td template textarea tfoot th thead title tr track ul wbr xmp".split(
    " ",
  ),
);
const RUBY_PARTS = new Set(["rb", "rp", "rt", "rtc"]);
const RUBY_READINGS = new Set(["rb", "rp", "rt"]);
const isRuby = (node: Root | Element) => node.type === "element" && node.tagName === "ruby";
const TABLE_SCOPE = new Set(["table", "tbody", "thead", "tfoot", "tr"]);
const TABLE_SECTIONS = new Set(["thead", "tbody", "tfoot"]);
const CAPTION_AND_COLGROUP = new Set(["caption", "colgroup"]);
const TABLE_PARTS = new Set("caption col colgroup tbody td tfoot th thead tr".split(" "));

const BREAK: ElementContent = { type: "element", tagName: "br", properties: {}, children: [] };

const decodeHtml = (value: string) =>
  value.includes("&") ? value.replace(HTML_ENTITY, (entity) => decodeString(entity)) : value;

function toFastMdOptions(options: InternalRenderOptions): FastMdRenderOptions {
  return {
    preset: Preset.Gfm,
    security: SecurityProfile.UnsafeRaw,
    gfmFootnotes: true,
    disableGfmTagfilter: true,
    disableAlerts: true,
    disableSemanticBlocks: true,
    disableDiagrams: true,
    disableCitations: true,
    cjk: true,
    singleTilde: options.singleTilde !== false,
    windowsPaths: true,
    autolinkBoundaries: true,
    codeMeta: true,
    sourcePositions: Boolean(options.sourcePositions),
    escapeHtml: Boolean(options.escapeHtml),
    leadingWhitespace: options.leadingWhitespace ?? false,
    ...(options.directives ? { directives: options.directives } : {}),
  };
}

function renderHtml(markdown: string, options: InternalRenderOptions): string {
  return fastMdRenderToHtml(markdown, toFastMdOptions(options));
}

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
    const value = decodeHtml(raw);
    result[info.property] =
      info.spaceSeparated || info.commaSeparated
        ? value.split(info.commaSeparated ? "," : /\s+/).filter(Boolean)
        : info.boolean
          ? true
          : value;
  }
  return result;
}

const markdownHardBreaks = new WeakSet<Element>();
const escapedAlertQuotes = new WeakSet<Element>();
const WRITTEN_ALERT_MARKER = /(?<!\\)\[!(?=(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\])/gi;
function rawBreakTagFor(markdown: string): string {
  let tag = "<br data-t3-raw-br />";
  let suffix = 0;
  while (markdown.includes(tag)) tag = `<br data-t3-raw-br-${suffix++} />`;
  return tag;
}
const respellAlerts = (markdown: string) => markdown.replace(WRITTEN_ALERT_MARKER, "[\uE000");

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

function openParagraph(stack: ReadonlyArray<Root | Element>): number {
  for (let index = stack.length - 1; index > 0; index--) {
    const tagName = (stack[index] as Element).tagName;
    if (tagName === "p") return index;
    if (PARAGRAPH_SCOPE.has(tagName)) return -1;
  }
  return -1;
}

const isElement = (node: unknown, tagName?: string): node is Element =>
  (node as Element | undefined)?.type === "element" &&
  (tagName === undefined || (node as Element).tagName === tagName);

const isElementNode = (node: ElementContent): node is Element => node.type === "element";

function normalizeRawTables(root: Root) {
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

function tokenize(
  html: string,
  offsetOf: (byte: number) => number,
  rawBreakTag?: string,
): {
  readonly root: Root;
  readonly positioned: Element[];
  readonly hardBreaks: Array<{ readonly element: Element; readonly raw: boolean }>;
} {
  const root: Root = { type: "root", children: [] };
  const positioned: Element[] = [];
  const hardBreaks: Array<{ readonly element: Element; readonly raw: boolean }> = [];
  const stack: Array<Root | Element> = [root];
  let svgDepth = 0;
  let last = 0;
  const anchors: Array<{
    element: Element;
    parent: Root | Element;
    tag: string;
    nested: boolean;
  } | null> = [];
  const links: number[] = [];
  const popAnchor = () => {
    const anchor = anchors.pop();
    if (links.at(-1) === anchors.length) links.pop();
    return anchor;
  };
  const unclosed = new Map<Element, { tag: string; parent: Root | Element }>();
  let link: Element | undefined;
  const text = (end: number) => {
    if (end <= last) return;
    const parent = stack.at(-1)!;
    const value = decodeHtml(html.slice(last, end));
    const previous = parent.children.at(-1);
    if (previous?.type === "text") previous.value += value;
    else parent.children.push({ type: "text", value } as Text);
  };
  const tags = new RegExp(TAG);
  for (const match of html.matchAll(tags)) {
    text(match.index);
    last = match.index + match[0].length;
    const tagName = match[2]?.toLowerCase();
    if (!tagName) continue;
    const endBreak = Boolean(match[1]) && tagName === "br" && svgDepth === 0;
    if (match[1] && !endBreak) {
      const anchor = tagName === "a" ? popAnchor() : undefined;
      if (tagName === "p" && openParagraph(stack) < 0) {
        (stack.at(-1)!.children as ElementContent[]).push({
          type: "element",
          tagName: "p",
          properties: {},
          children: [],
        });
        continue;
      }
      const heading = HEADING.test(tagName);
      const at = stack.findLastIndex(
        (node) =>
          node.type === "element" &&
          (node.tagName === tagName || (heading && HEADING.test(node.tagName))),
      );
      if (at > 0) {
        for (let index = at; index < stack.length; index++) {
          if ((stack[index] as Element).tagName === "svg") svgDepth--;
        }
        stack.length = at;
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
    if (
      !inSvg &&
      TABLE_PARTS.has(tagName) &&
      !stack.some((node) => node.type === "element" && node.tagName === "table")
    ) {
      continue;
    }
    if (!inSvg && (tagName === "li" || tagName === "dd" || tagName === "dt")) {
      for (let index = stack.length - 1; index > 0; index--) {
        const openTag = (stack[index] as Element).tagName;
        if (tagName === "li" ? openTag === "li" : openTag === "dd" || openTag === "dt") {
          stack.length = index;
          break;
        }
        if (LIST_ITEM_SCOPE.has(openTag)) break;
      }
    }
    if (!inSvg && (tagName === "td" || tagName === "th" || tagName === "tr")) {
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
    if (!inSvg && (TABLE_SECTIONS.has(tagName) || CAPTION_AND_COLGROUP.has(tagName))) {
      for (let index = stack.length - 1; index > 0; index--) {
        const openTag = (stack[index] as Element).tagName;
        if (TABLE_SECTIONS.has(openTag)) stack.length = index;
        else if (openTag === "table") stack.length = index + 1;
        if (TABLE_SECTIONS.has(openTag) || openTag === "table") break;
      }
    }
    if (!inSvg && RUBY_PARTS.has(tagName) && stack.some(isRuby)) {
      const parts = tagName === "rb" || tagName === "rtc" ? RUBY_PARTS : RUBY_READINGS;
      while (parts.has((stack.at(-1) as Element).tagName)) stack.pop();
    }
    if (!inSvg && CLOSES_PARAGRAPH.has(tagName)) {
      const paragraph = openParagraph(stack);
      if (paragraph > 0) stack.length = paragraph;
    }
    const current = stack.at(-1)!;
    if (!inSvg && HEADING.test(tagName) && current.type === "element") {
      if (HEADING.test(current.tagName)) stack.length--;
    }
    const attributed = !endBreak && Boolean(match[3]?.trim());
    const outer = !inSvg && attributed && tagName === "a" ? (links.pop() ?? -1) : -1;
    if (outer >= 0) {
      for (const anchor of anchors.splice(outer)) {
        if (anchor) unclosed.set(anchor.element, anchor);
      }
      const at = link ? stack.indexOf(link) : -1;
      if (at > 0) stack.length = at;
    }
    const element: Element = {
      type: "element",
      tagName: inSvg && tagName !== "svg" ? match[2]! : tagName,
      properties: properties(endBreak ? undefined : match[3], inSvg),
      children: [],
    };
    const sourcepos = element.properties.dataSourcepos;
    if (typeof sourcepos === "string") {
      delete element.properties.dataSourcepos;
      const [start, end] = sourcepos.split("-").map((byte) => offsetOf(Number(byte)));
      element.position = {
        start: { line: 1, column: start! + 1, offset: start! },
        end: { line: 1, column: end! + 1, offset: end! },
      };
      positioned.push(element);
    }
    const parent = stack.at(-1)!;
    (parent.children as ElementContent[]).push(element);
    if (
      !inSvg &&
      !endBreak &&
      tagName === "br" &&
      html[last] === "\n" &&
      (match[0] === "<br />" || (rawBreakTag !== undefined && match[0] === rawBreakTag))
    ) {
      hardBreaks.push({ element, raw: match[0] !== "<br />" });
    }
    if (tagName === "a") {
      if (attributed && !inSvg) link = element;
      if (attributed) links.push(anchors.length);
      anchors.push(
        attributed ? null : { element, parent, tag: match[0], nested: anchors.at(-1) === null },
      );
    }
    if (!VOID.has(tagName) && (!match[4] || !inSvg)) {
      stack.push(element);
      if (tagName === "svg") svgDepth++;
    }
    if (!inSvg && (tagName === "pre" || tagName === "listing")) {
      last += /^(?:\r\n?|\n)/.exec(html.slice(last, last + 2))?.[0].length ?? 0;
    }
  }
  text(html.length);
  for (const anchor of anchors) {
    if (anchor) unclosed.set(anchor.element, anchor);
  }
  for (const [element, { tag, parent }] of unclosed) {
    if (parent.type === "element" && unclosed.has(parent)) continue;
    const flat: ElementContent[] = [{ type: "text", value: tag }];
    const pending = [...element.children].reverse();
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
    if (at >= 0) parent.children = siblings.slice(0, at).concat(flat, siblings.slice(at + 1));
  }
  normalizeRawTables(root);
  const lastChild = root.children.at(-1);
  if (lastChild?.type === "text") {
    lastChild.value = lastChild.value.replace(/\n$/, "");
    if (lastChild.value.trim() === "") root.children.pop();
  }
  return { root, positioned, hardBreaks };
}

const OFFSET_STEP = 256;

function utf16Offsets(source: string, escapes?: ReadonlySet<number>): (byte: number) => number {
  if (!escapes && !/[^\x00-\x7f]/.test(source)) return (byte) => byte;
  const bytesAt = (index: number) => {
    const code = source.charCodeAt(index);
    if (code < 0x80) return escapes?.has(index) ? 2 : 1;
    if (code < 0x800) return 2;
    return source.codePointAt(index)! >= 0x10000 ? 4 : 3;
  };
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

const positionKey = (node: Element) =>
  `${node.tagName.toLowerCase()}:${node.position!.start.offset}-${node.position!.end.offset}`;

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

function parse(markdown: string, options: InternalRenderOptions): Root {
  const escapes = bareThreadLinkUnderscores(markdown);
  const source = escapes
    ? markdown.replaceAll("_", (ch, offset: number) => (escapes.has(offset) ? "\\_" : ch))
    : markdown;
  const offsetOf = utf16Offsets(markdown, escapes);
  const render = (respell?: (md: string) => string, escapeHtml?: true) =>
    renderHtml(respell ? respell(source) : source, {
      ...options,
      ...(escapeHtml && { escapeHtml }),
      sourcePositions: true,
    });
  const { root, positioned, hardBreaks } = tokenize(render(), offsetOf);
  if (hardBreaks.length > 0 && markdown.includes("[!")) {
    if (options.escapeHtml || !markdown.includes("<br />")) {
      for (const { element } of hardBreaks) markdownHardBreaks.add(element);
    } else {
      const rawBreakTag = rawBreakTagFor(markdown);
      const probed = tokenize(
        render((md) => md.replaceAll("<br />", rawBreakTag)),
        offsetOf,
        rawBreakTag,
      ).hardBreaks;
      for (let index = 0; index < hardBreaks.length; index++) {
        if (probed[index]?.raw === false) markdownHardBreaks.add(hardBreaks[index]!.element);
      }
    }
  }
  const quotes = markdown.includes(">") ? blockquotes(root) : [];
  if (quotes.some(opensWithAlertMarker)) {
    const probed = blockquotes(tokenize(render(respellAlerts), offsetOf).root);
    quotes.forEach((quote, index) => {
      const twin = probed[index];
      if (twin && opensWithAlertMarker(twin) && opensWithAlertMarker(quote)) {
        escapedAlertQuotes.add(quote);
      }
    });
  }
  if (!options.escapeHtml && /-sourcepos/i.test(markdown)) {
    verifyPositions(positioned, tokenize(render(undefined, true), offsetOf).positioned);
  }
  return root;
}

function hasRawHeading(source: string, options: InternalRenderOptions): boolean {
  if (options.escapeHtml || !RAW_HEADING.test(source)) return false;
  const headings = (node: Root | Element): string[] =>
    node.children.flatMap((child) =>
      child.type !== "element"
        ? []
        : child.tagName === "h1" || child.tagName === "h2"
          ? [child.tagName]
          : headings(child),
    );
  return (
    headings(parse(source, options)).join() !==
    headings(parse(source, { ...options, escapeHtml: true })).join()
  );
}

const UNSAFE_URL_CHARACTERS = /[\\[\]`{}|^"<> ]/g;
const normalizeUri = (value: string) =>
  value.replace(UNSAFE_URL_CHARACTERS, (character) => encodeURIComponent(character));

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

const isMarkdownImage = (node: unknown): boolean =>
  (isElement(node, "img") && node.position !== undefined) ||
  (isElement(node, "a") &&
    node.position !== undefined &&
    node.children.length === 1 &&
    isMarkdownImage(node.children[0]));

const sourceOf = (node: Element, source: string) =>
  node.position ? source.slice(node.position.start.offset, node.position.end.offset) : "";

const textOf = (node: ElementContent): string =>
  node.type === "text"
    ? node.value
    : node.type === "element"
      ? node.children.map(textOf).join("")
      : "";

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

interface Walk {
  readonly render: (markdown: string, indent: number) => Root;
  readonly definitions: (markdown: string) => string;
  readonly source: string;
  readonly breaks: boolean;
  readonly insightMarker: RegExp | null;
  readonly breakHeadings: boolean;
}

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
  const indent = [.../^[\t ]*/.exec(value)![0]].reduce(
    (column, character) => (character === "\t" ? (Math.floor(column / 4) + 1) * 4 : column + 1),
    0,
  );
  const source = `${walk.definitions(value)}${INLINE_PREFIX}${value.trim()}`;
  const recovered = walk.render(source, indent);
  const block = recovered.children.find((child) => child.type === "element");
  if (!block || !/^(?:p|h[1-6])$/.test(block.tagName)) return false;
  const first = block.children[0];
  if (first?.type !== "text" || !first.value.startsWith(INLINE_PREFIX)) return false;
  first.value = first.value.slice(INLINE_PREFIX.length);
  if (first.value === "") block.children.shift();
  const recoveredWalk: Walk = { ...walk, source };
  transform(recovered, recoveredWalk, inLink, inCode);
  transform(item, walk, inLink, inCode);
  let blocks = recovered.children.filter(
    (child) => !(child.type === "text" && child.value.trim() === ""),
  ) as ElementContent[];
  blocks.forEach(stripPositions);
  let at = item.children.indexOf(code);
  let remove = 1;
  if (!loose()) {
    blocks = blocks.flatMap((blk, index) => [
      ...(index > 0 ? [{ type: "text", value: "\n" } as Text] : []),
      ...(isElement(blk, "p") ? blk.children : [blk]),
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

const link = (href: string, label: string, props: Element["properties"] = {}): Element => ({
  type: "element",
  tagName: "a",
  properties: { href, ...props },
  children: [{ type: "text", value: label }],
});

function linkFiles(value: string): ElementContent[] | null {
  const paths = absoluteFilePathMatches(value);
  if (paths.length === 0) return null;
  const parts: ElementContent[] = [];
  let offset = 0;
  for (const { index, path, href, isDrivePath } of paths) {
    if (index > offset) parts.push({ type: "text", value: value.slice(offset, index) });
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
  return parts;
}

function linkText(value: string): ElementContent[] | null {
  if (!value.includes(`${THREAD_LINK_PROTOCOL}://`)) return linkFiles(value);
  const parts: ElementContent[] = [];
  let offset = 0;
  const appendText = (end: number) => {
    if (end === offset) return;
    const text = value.slice(offset, end);
    const linked = linkFiles(text);
    if (linked) parts.push(...linked);
    else parts.push({ type: "text", value: text });
  };
  for (const match of bareThreadLinkMatches(value)) {
    appendText(match.index);
    parts.push(link(match[0], match[0]));
    offset = match.index + match[0].length;
  }
  if (offset === 0) return linkFiles(value);
  appendText(value.length);
  return parts;
}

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
  const trailing =
    paragraph.tagName === "p" || paragraph.tagName === "li"
      ? trailingImagesStart(items)
      : undefined;
  const trailingImage = trailing === undefined ? undefined : items[trailing];
  const beforeTrailing = trailing === undefined ? undefined : items[trailing - 1];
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

function transform(node: Root | Element, walk: Walk, inLink: boolean, inCode: boolean) {
  let loose: boolean | undefined;
  const listIsLoose = () => (loose ??= isLooseList(node, walk.source));
  const children = node.children as ElementContent[];
  let expanded: ReturnType<typeof expandChildren> | undefined;
  for (let index = 0; index < children.length; index++) {
    const child = children[index]!;
    if (child.type === "text") {
      if (inCode || inLink) continue;
      const parts = linkText(child.value);
      if (!parts) continue;
      if (parts.length === 1) children[index] = parts[0]!;
      else (expanded ??= expandChildren(children)).replace(index, parts);
      continue;
    }
    if (child.type !== "element") continue;
    if (child.properties.dataDirective !== undefined && child.position) {
      children[index] = codexDirective(child, walk, inLink);
      index--;
      continue;
    }
    const { tagName, properties: props } = child;
    if (tagName === "a" && props.dataFootnoteRef !== undefined) {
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
      const path = windowsPath(props.href);
      props.href = path ? driveFileUrl(path) : normalizeUri(props.href);
      if (child.position) props.href = restoreIpv6Host(props.href);
    } else if (tagName === "img" && typeof props.src === "string") {
      props.src = normalizeUri(props.src);
    } else if (tagName === "code" && isElement(node, "pre")) {
      if (props.dataMeta !== undefined) {
        props.dataCodeMeta = props.dataMeta;
        delete props.dataMeta;
      }
    } else if (tagName === "code" && !inLink) {
      props.dataInlineCode = "";
    } else if (tagName === "li") {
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
      if (child.position) breakLines(child, walk.breaks);
    } else if (tagName === "p" && Object.keys(child.properties).length === 0) {
      breakLines(child, walk.breaks);
    } else if ((tagName === "h1" || tagName === "h2") && walk.breakHeadings) {
      breakLines(child, true);
    } else if (tagName === "blockquote") {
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
          paragraph.children[leadingSpace + 1]?.type === "element" &&
          markdownHardBreaks.has(paragraph.children[leadingSpace + 1] as Element);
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

const INSIGHT_OPENING = /^( {0,3})(`?)★ Insight[ \t]+─{3,}\2[ \t]*$/u;
const INSIGHT_CLOSING = /^( {0,3})(`?)─{3,}\2[ \t]*$/u;

function insightSource(text: string, options: InternalRenderOptions) {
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
  code.sort((a, b) => a[0] - b[0]);
  let nonce = "0";
  while (text.includes(`[!T3-INSIGHT-${nonce}-`)) nonce += "x";
  const marker = new RegExp(String.raw`^\[!T3-INSIGHT-${nonce}-(\d+)\](?:\r?\n)?`);
  const anywhere = new RegExp(String.raw`\[!T3-INSIGHT-${nonce}-(\d+)\]`, "g");
  const lines = text.split(/(?<=\n)|(?<=\r)(?!\n)/u);
  const skipped = new Set<number>();
  for (;;) {
    const unopened = new Set<number>();
    let original = 0;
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
        original += line.length;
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
    for (const lineIndex of unopened) skipped.add(lineIndex);
    if (stranded || unopened.size > 0) continue;
    return { source, tree, marker };
  }
}

function referenceDefinitions(markdown: string): string[] {
  const labels = new Map<string, string>();
  for (const match of markdown.matchAll(/\[((?:[^\\[\]]|\\.){1,999})\]:/g)) {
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
  visit(parse(probe, {}));
  return definitions;
}

const preserveImageSourceMeta = rehypePreserveImageSourceMeta();
const normalizeLocalFileLinks = rehypeNormalizeLocalFileLinks();

/** Render `markdown` with FastMD (WASM) into the sanitized chat HAST used by server pipelines. */
export function fastmdChatHast(markdown: string, options: FastMdChatHastOptions = {}): Root {
  const userMessage = options.userMessage === true;
  const breaks = options.breaks ?? userMessage;
  const escapeHtml = options.escapeHtml ?? userMessage;
  const leadingWhitespace = options.leadingWhitespace ?? userMessage;
  const singleTilde = options.singleTilde ?? !userMessage;

  const renderOptions: InternalRenderOptions = {
    singleTilde,
    leadingWhitespace,
    escapeHtml,
    directives: CODEX_DIRECTIVES,
  };

  const insights = options.insights ? insightSource(markdown, renderOptions) : null;
  const source = insights?.source ?? markdown;
  const tree = insights?.tree ?? parse(source, renderOptions);
  let documentDefinitions: string[] | undefined;
  const breakHeadings = breaks && !hasRawHeading(source, renderOptions);
  const walk: Walk = {
    definitions: (md) =>
      [...referenceDefinitions(md), ...(documentDefinitions ??= referenceDefinitions(source))]
        .map((def) => `${def}\n\n`)
        .join(""),
    render: (md, indent) =>
      parse(md, {
        ...renderOptions,
        leadingWhitespace: leadingWhitespace ? { indent } : false,
      }),
    source,
    breaks,
    insightMarker: insights?.marker ?? null,
    breakHeadings,
  };
  transform(tree, walk, false, false);
  preserveImageSourceMeta(tree as never);
  normalizeLocalFileLinks(tree as never);
  return options.sanitize === false ? tree : sanitizeChatHast(tree);
}

/** Fast, zero-unified link destination unescaper matching CommonMark & Windows drive/UNC rules. */
export function fastmdDecodeHtmlEntities(value: string): string {
  return decodeHtml(value);
}
