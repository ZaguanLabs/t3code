/**
 * Synchronous, zero-copy WebAssembly runtime wrapper for upstream `fastmd-wasm`.
 *
 * Uses upstream `fmd_wasm_render_html_reuse` (zero alloc/copy/dealloc per static render)
 * and `fmd_wasm_session_*` (`FMD1` incremental binary patches).
 */

import fastmdWasmBytes from "./wasm/fastmd.wasm.mjs";
import {
  BlockKind,
  decodeFmd1,
  forEachFmd1Op,
  OpKind,
  PatchSlot,
  type WirePatchOp,
} from "./wire.ts";

export { BlockKind, OpKind, PatchSlot };

export const Preset = {
  CommonMark: 0,
  Gfm: 1,
  Ai: 2,
} as const;
export type Preset = (typeof Preset)[keyof typeof Preset];

export const SecurityProfile = {
  StrictAi: 0,
  StandardSafe: 1,
  UnsafeRaw: 2,
  PresetDefault: 255,
} as const;
export type SecurityProfile = (typeof SecurityProfile)[keyof typeof SecurityProfile];

export const Flags = {
  Highlight: 1 << 0,
  MathML: 1 << 1,
  SoftBreakBr: 1 << 2,
  HeadingIds: 1 << 3,
  BlockExternalImages: 1 << 4,
  ExternalLinkRel: 1 << 5,
  NoBlockIds: 1 << 6,
  GfmFootnotes: 1 << 7,
  MathFences: 1 << 8,
  MathMlAriaLabel: 1 << 9,
  RequireClosedMath: 1 << 10,
  SourcePositions: 1 << 11,
  CjkFriendly: 1 << 12,
  NoSingleTilde: 1 << 13,
  WindowsPaths: 1 << 14,
  AutolinkBoundaries: 1 << 15,
  LeadingWhitespace: 1 << 16,
  CodeMeta: 1 << 17,
  EscapeHtml: 1 << 18,
  SkipHtml: 1 << 19,
  TexDelims: 1 << 20,
  DisableGfmTagfilter: 1 << 21,
} as const;

export interface FastMdRenderOptions {
  readonly preset?: Preset;
  readonly security?: SecurityProfile;
  readonly highlight?: boolean;
  readonly math?: boolean;
  readonly texDelimiters?: boolean;
  readonly softBreakAsBr?: boolean;
  readonly headingIds?: boolean;
  readonly blockExternalImages?: boolean;
  readonly externalLinkRel?: boolean;
  readonly emitBlockIds?: boolean;
  readonly cjk?: boolean;
  readonly singleTilde?: boolean;
  readonly windowsPaths?: boolean;
  readonly autolinkBoundaries?: boolean;
  readonly codeMeta?: boolean;
  readonly sourcePositions?: boolean;
  readonly escapeHtml?: boolean;
  readonly skipHtml?: boolean;
  readonly leadingWhitespace?: boolean | { readonly indent: number };
  readonly directives?: readonly string[];
  readonly gfmFootnotes?: boolean;
  readonly disableAlerts?: boolean;
  readonly disableSemanticBlocks?: boolean;
  readonly disableDiagrams?: boolean;
  readonly disableCitations?: boolean;
  readonly strictRawProvisional?: boolean;
  readonly disableGfmTagfilter?: boolean;
  readonly requireClosedMath?: boolean;
  readonly mathFences?: boolean;
  readonly mathMlAriaLabel?: boolean;
}

interface FastMdWasmExports {
  readonly memory: WebAssembly.Memory;
  fmd_alloc(len: number): number;
  fmd_dealloc(ptr: number, len: number): void;
  fmd_wasm_session_new_ex(preset: number, security: number, flags: number): number;
  fmd_wasm_session_set_directives(sess: number, ptr: number, len: number): void;
  fmd_wasm_session_set_leading_whitespace_indent(sess: number, indent: number): void;
  fmd_wasm_session_open_block_start(sess: number): number;
  fmd_wasm_session_push(sess: number, ptr: number, len: number): bigint;
  fmd_wasm_session_finish(sess: number): bigint;
  fmd_wasm_session_free(sess: number): void;
  fmd_wasm_set_static_directives(ptr: number, len: number): void;
  fmd_wasm_set_static_leading_whitespace_indent(indent: number): void;
  fmd_wasm_render_html_reuse(
    ptr: number,
    len: number,
    preset: number,
    security: number,
    flags: number,
  ): bigint;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8");

export function encodeRenderFlags(opts: FastMdRenderOptions = {}, isStatic = false): number {
  let flags = 0;
  if (opts.highlight) flags |= Flags.Highlight;
  if (opts.math) flags |= Flags.MathML;
  if (opts.softBreakAsBr) flags |= Flags.SoftBreakBr;
  if (opts.headingIds) flags |= Flags.HeadingIds;
  if (opts.blockExternalImages) flags |= Flags.BlockExternalImages;
  if (opts.externalLinkRel) flags |= Flags.ExternalLinkRel;
  if (isStatic || opts.emitBlockIds === false) flags |= Flags.NoBlockIds;
  if (opts.gfmFootnotes) flags |= Flags.GfmFootnotes;
  if (opts.mathFences) flags |= Flags.MathFences;
  if (opts.mathMlAriaLabel) flags |= Flags.MathMlAriaLabel;
  if (opts.requireClosedMath) flags |= Flags.RequireClosedMath;
  if (opts.sourcePositions) flags |= Flags.SourcePositions;
  if (opts.cjk) flags |= Flags.CjkFriendly;
  if (opts.singleTilde === false) flags |= Flags.NoSingleTilde;
  if (opts.windowsPaths) flags |= Flags.WindowsPaths;
  if (opts.autolinkBoundaries) flags |= Flags.AutolinkBoundaries;
  if (opts.leadingWhitespace) flags |= Flags.LeadingWhitespace;
  if (opts.codeMeta) flags |= Flags.CodeMeta;
  if (opts.escapeHtml) flags |= Flags.EscapeHtml;
  if (opts.skipHtml) flags |= Flags.SkipHtml;
  if (opts.texDelimiters) flags |= Flags.TexDelims;
  if (opts.disableGfmTagfilter) flags |= Flags.DisableGfmTagfilter;
  return flags >>> 0;
}

export class FastMdRuntime {
  readonly exports: FastMdWasmExports;
  private scratchPtr = 0;
  private scratchCap = 0;
  private activeDirectivesRef: readonly string[] | undefined = undefined;
  private activeDirectivesCsv = "";
  private activeStaticIndent = 0;

  constructor(module: WebAssembly.Module) {
    const instance = new WebAssembly.Instance(module, {});
    this.exports = instance.exports as unknown as FastMdWasmExports;
  }

  private ensureScratch(minBytes: number): number {
    if (minBytes <= this.scratchCap && this.scratchPtr !== 0) {
      return this.scratchPtr;
    }
    if (this.scratchPtr !== 0) {
      this.exports.fmd_dealloc(this.scratchPtr, this.scratchCap);
    }
    const nextCap = Math.max(4096, minBytes * 2);
    this.scratchPtr = this.exports.fmd_alloc(nextCap);
    this.scratchCap = nextCap;
    return this.scratchPtr;
  }

  writeChunk(chunk: string | Uint8Array): [number, number] {
    if (typeof chunk === "string") {
      if (chunk.length === 0) return [0, 0];
      const maxLen = chunk.length * 3;
      const ptr = this.ensureScratch(maxLen);
      const mem = new Uint8Array(this.exports.memory.buffer, ptr, this.scratchCap);
      const { written } = encoder.encodeInto(chunk, mem);
      return [ptr, written ?? 0];
    }
    if (chunk.byteLength === 0) return [0, 0];
    const ptr = this.ensureScratch(chunk.byteLength);
    new Uint8Array(this.exports.memory.buffer, ptr, chunk.byteLength).set(chunk);
    return [ptr, chunk.byteLength];
  }

  private syncStaticDirectives(directives: readonly string[] | undefined): void {
    if (directives === this.activeDirectivesRef) return;
    const csv = directives && directives.length > 0 ? directives.join(",") : "";
    this.activeDirectivesRef = directives;
    if (csv === this.activeDirectivesCsv) return;
    if (csv.length > 0) {
      const [dPtr, dLen] = this.writeChunk(csv);
      this.exports.fmd_wasm_set_static_directives(dPtr, dLen);
    } else {
      this.exports.fmd_wasm_set_static_directives(0, 0);
    }
    this.activeDirectivesCsv = csv;
  }

  unpackSlice(packed: bigint): Uint8Array {
    const ptr = Number(packed & 0xffffffffn);
    const len = Number((packed >> 32n) & 0xffffffffn);
    if (ptr === 0 || len === 0) return new Uint8Array(0);
    return new Uint8Array(this.exports.memory.buffer, ptr, len);
  }

  renderHtml(markdown: string, opts: FastMdRenderOptions = {}): string {
    this.syncStaticDirectives(opts.directives);
    const indent = typeof opts.leadingWhitespace === "object" ? opts.leadingWhitespace.indent : 0;
    if (indent !== this.activeStaticIndent) {
      this.exports.fmd_wasm_set_static_leading_whitespace_indent(indent >>> 0);
      this.activeStaticIndent = indent;
    }
    const [inPtr, inLen] = this.writeChunk(markdown);
    const preset = opts.preset ?? Preset.Gfm;
    const security = opts.security ?? SecurityProfile.UnsafeRaw;
    const packed = this.exports.fmd_wasm_render_html_reuse(
      inPtr,
      inLen,
      preset,
      security,
      encodeRenderFlags(opts, true),
    );
    const outPtr = Number(packed & 0xffffffffn);
    const outLen = Number((packed >> 32n) & 0xffffffffn);
    if (outPtr === 0 || outLen === 0) return "";
    return decoder.decode(new Uint8Array(this.exports.memory.buffer, outPtr, outLen));
  }

  createSession(opts: FastMdRenderOptions = {}): FastMdHtmlSession {
    return new FastMdHtmlSession(this, opts);
  }
}

export class FastMdHtmlSession {
  private readonly runtime: FastMdRuntime;
  private handle: number;

  constructor(runtime: FastMdRuntime, opts: FastMdRenderOptions = {}) {
    this.runtime = runtime;
    const preset = opts.preset ?? Preset.Gfm;
    const security = opts.security ?? SecurityProfile.UnsafeRaw;
    this.handle = runtime.exports.fmd_wasm_session_new_ex(
      preset,
      security,
      encodeRenderFlags(opts, false),
    );
    if (opts.directives && opts.directives.length > 0) {
      const [dPtr, dLen] = runtime.writeChunk(opts.directives.join(","));
      runtime.exports.fmd_wasm_session_set_directives(this.handle, dPtr, dLen);
    }
    if (typeof opts.leadingWhitespace === "object") {
      runtime.exports.fmd_wasm_session_set_leading_whitespace_indent(
        this.handle,
        opts.leadingWhitespace.indent >>> 0,
      );
    }
  }

  pushWire(chunk: string | Uint8Array): Uint8Array {
    if (this.handle === 0) throw new Error("FastMdHtmlSession already freed");
    const [ptr, len] = this.runtime.writeChunk(chunk);
    const packed = this.runtime.exports.fmd_wasm_session_push(this.handle, ptr, len);
    return this.runtime.unpackSlice(packed);
  }

  push(chunk: string | Uint8Array): WirePatchOp[] {
    return decodeFmd1(this.pushWire(chunk));
  }

  forEachPushOp(chunk: string | Uint8Array, visitor: Parameters<typeof forEachFmd1Op>[1]): number {
    return forEachFmd1Op(this.pushWire(chunk), visitor);
  }

  finishWire(): Uint8Array {
    if (this.handle === 0) throw new Error("FastMdHtmlSession already freed");
    const packed = this.runtime.exports.fmd_wasm_session_finish(this.handle);
    return this.runtime.unpackSlice(packed);
  }

  finish(): WirePatchOp[] {
    return decodeFmd1(this.finishWire());
  }

  forEachFinishOp(visitor: Parameters<typeof forEachFmd1Op>[1]): number {
    return forEachFmd1Op(this.finishWire(), visitor);
  }

  /** UTF-8 byte offset where the current open top-level block starts, or `null` if none is open. */
  openBlockStart(): number | null {
    if (this.handle === 0) return null;
    const start = this.runtime.exports.fmd_wasm_session_open_block_start(this.handle) >>> 0;
    return start === 0xffffffff ? null : start;
  }

  free(): void {
    if (this.handle !== 0) {
      this.runtime.exports.fmd_wasm_session_free(this.handle);
      this.handle = 0;
    }
  }
}

let defaultRuntime: FastMdRuntime | null = null;
let defaultInitAttempted = false;

export function initFastMd(module?: WebAssembly.Module): FastMdRuntime {
  if (module) {
    defaultRuntime = new FastMdRuntime(module);
    defaultInitAttempted = true;
    return defaultRuntime;
  }
  if (!defaultRuntime) {
    defaultInitAttempted = true;
    defaultRuntime = new FastMdRuntime(new WebAssembly.Module(fastmdWasmBytes));
  }
  return defaultRuntime;
}

export function getFastMdRuntime(): FastMdRuntime | null {
  if (defaultRuntime) return defaultRuntime;
  if (defaultInitAttempted) return null;
  defaultInitAttempted = true;
  try {
    defaultRuntime = new FastMdRuntime(new WebAssembly.Module(fastmdWasmBytes));
    return defaultRuntime;
  } catch {
    return null;
  }
}

export function renderToHtml(markdown: string, opts: FastMdRenderOptions = {}): string {
  const rt = getFastMdRuntime();
  if (!rt) {
    throw new Error("WebAssembly is unavailable for @t3tools/fastmd");
  }
  return rt.renderHtml(markdown, opts);
}

export function createHtmlSession(opts: FastMdRenderOptions = {}): FastMdHtmlSession {
  const rt = getFastMdRuntime();
  if (!rt) {
    throw new Error("WebAssembly is unavailable for @t3tools/fastmd");
  }
  return rt.createSession(opts);
}
