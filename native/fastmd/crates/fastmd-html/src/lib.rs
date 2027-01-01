#![cfg_attr(not(feature = "std"), no_std)]
#![deny(unsafe_code)]

extern crate alloc;

use alloc::string::String;
use alloc::vec::Vec;
use core::ops::Range;

use fastmd_core::inline::try_plain_inline_fast_path_with_options;
use fastmd_core::security::{
    ImageDecision, escape_html_text, evaluate_image_url_with_options, is_safe_url_with_options,
    write_sanitized_raw_html,
};
use fastmd_core::util::{normalize_label, percent_encode_url_with_options};
use fastmd_core::{
    AlertKind, Alignment, BlockData, BlockDelta, BlockEngine, BlockId, BlockKind, BlockNode,
    Extensions, FenceKind, FootnoteDefs, Inline, InlineContext, ListKind, Options, RefIndex,
    SecurityProfile, StreamSession, StreamingPolicy, extract_plain_text, parse_document,
    parse_inlines,
};

#[cfg(feature = "highlight")]
use fastmd_highlight::{HighlightState, Highlighter, LangId, Token, TokenKind};

/// Fine-grained patch operation kind for streaming web UIs.
#[repr(u8)]
#[derive(Copy, Clone, Eq, PartialEq, Debug)]
pub enum HtmlPatchOpKind {
    AppendBlock = 0,
    ReplaceBlock = 1,
    AppendBlockContent = 2,
    ReplaceBlockTail = 3,
    RemoveBlock = 4,
    SealBlock = 5,
}

/// Target slot inside an open container block for `AppendBlockContent` / `ReplaceBlockTail`.
#[repr(u8)]
#[derive(Copy, Clone, Eq, PartialEq, Debug)]
pub enum PatchSlot {
    None = 0,
    CodeBody = 1,
    TableBody = 2,
    ListItems = 3,
    SemanticBody = 4,
}

/// Single incremental HTML patch operation referencing a slice in `HtmlPatchBatch::payload`.
#[derive(Clone, Eq, PartialEq, Debug)]
pub struct HtmlPatchOp {
    pub kind: HtmlPatchOpKind,
    pub block_id: BlockId,
    pub block_kind: BlockKind,
    pub slot: PatchSlot,
    pub provisional: bool,
    pub html_range: Range<u32>,
}

/// One push/finish batch of HTML patches backed by a single contiguous payload buffer.
#[derive(Clone, Eq, PartialEq, Debug, Default)]
pub struct HtmlPatchBatch {
    pub ops: Vec<HtmlPatchOp>,
    pub payload: String,
}

impl HtmlPatchBatch {
    #[inline]
    pub fn html_for(&self, op: &HtmlPatchOp) -> &str {
        &self.payload[op.html_range.start as usize..op.html_range.end as usize]
    }

    #[inline]
    pub fn is_empty(&self) -> bool {
        self.ops.is_empty()
    }

    fn push_op(
        &mut self,
        kind: HtmlPatchOpKind,
        block_id: BlockId,
        block_kind: BlockKind,
        slot: PatchSlot,
        provisional: bool,
        html: &str,
    ) {
        let start = self.payload.len() as u32;
        self.payload.push_str(html);
        let end = self.payload.len() as u32;
        self.ops.push(HtmlPatchOp {
            kind,
            block_id,
            block_kind,
            slot,
            provisional,
            html_range: start..end,
        });
    }
}

/// Rendering configuration for `fastmd-html`.
#[derive(Clone, Debug)]
pub struct HtmlRenderOptions {
    /// Emit `data-fmd-id` and `data-fmd-provisional` attributes on top-level blocks (for DOM patching).
    pub emit_block_ids: bool,
    /// Enable syntax highlighting on fenced code blocks when a highlighter is supplied.
    pub highlight_code: bool,
    /// Use built-in `fastmd-math` TeX->MathML renderer when `math` feature is enabled.
    pub render_mathml: bool,
    /// Add `rel="noopener noreferrer"` on external links in `StrictAi` profile.
    pub external_link_rel: bool,
    /// Render single soft line breaks (`\n`) as `<br />\n` (chat mode) instead of CommonMark reflow.
    pub soft_break_as_br: bool,
    /// Auto-generate deduplicated GitHub-style `id="..."` anchor attributes on headings (`h1`..`h6`).
    pub heading_ids: bool,
    /// Collect cited footnotes into a trailing GFM `<section data-footnotes="">` block with
    /// sequential numbering, repeated-citation IDs (`fnref-1`, `fnref-1-2`), and backrefs (Issue #3).
    pub gfm_footnotes: bool,
    /// Render closed ```` ```math ```` fenced code blocks as display MathML when `render_mathml` is true (Issue #5).
    pub math_fences: bool,
    /// Emit `role="img" aria-label="..."` with the raw TeX source on `<math>` elements (Issue #7).
    pub mathml_aria_label: bool,
    /// Emit `data-sourcepos="<start>-<end>"` UTF-8 byte range attributes on links, images,
    /// code blocks (`<pre>`), list items (`<li>`), math, and directives (Issue #9.1).
    pub source_positions: bool,
    /// Base UTF-8 byte offset added to every emitted `data-sourcepos` range (useful for chunked/tail static renders).
    pub source_offset: u32,
    /// Emit fenced code info text after the language identifier as `data-meta="..."` on `<code>` (Issue #9.8).
    pub code_meta: bool,
    /// Escape raw HTML blocks and inline HTML tags as literal text, independent of `SecurityProfile` (Issue #9.9).
    pub escape_html: bool,
    /// Drop raw HTML blocks and inline HTML tags completely, independent of `SecurityProfile` (Issue #9.9).
    pub skip_html: bool,
}

impl Default for HtmlRenderOptions {
    fn default() -> Self {
        Self {
            emit_block_ids: false,
            highlight_code: false,
            render_mathml: false,
            external_link_rel: false,
            soft_break_as_br: false,
            heading_ids: false,
            gfm_footnotes: false,
            math_fences: false,
            mathml_aria_label: false,
            source_positions: false,
            source_offset: 0,
            code_meta: false,
            escape_html: false,
            skip_html: false,
        }
    }
}

/// Lightweight zero-`core::fmt` decimal integer formatter (shrinks WASM binary size & avoids `format!`).
#[inline]
fn push_u32(out: &mut String, mut n: u32) {
    let mut buf = [0u8; 10];
    let mut i = buf.len();
    loop {
        i -= 1;
        buf[i] = b'0' + (n % 10) as u8;
        n /= 10;
        if n == 0 {
            break;
        }
    }
    // SAFETY: `buf[i..]` contains only ASCII digits `'0'..='9'`.
    if let Ok(s) = core::str::from_utf8(&buf[i..]) {
        out.push_str(s);
    }
}

#[inline]
fn write_sourcepos_attr(out: &mut String, start: u32, end: u32) {
    out.push_str(" data-sourcepos=\"");
    push_u32(out, start);
    out.push('-');
    push_u32(out, end);
    out.push('"');
}

/// Write a valid JSON object string (HTML-attribute escaped) for directive `data-attributes="{...}"`.
#[cold]
#[inline(never)]
fn write_json_attrs_html(attrs: &[(String, String)], out: &mut String) {
    out.push('{');
    for (idx, (k, v)) in attrs.iter().enumerate() {
        if idx > 0 {
            out.push(',');
        }
        write_json_str_html(k, out);
        out.push(':');
        write_json_str_html(v, out);
    }
    out.push('}');
}

fn write_json_str_html(s: &str, out: &mut String) {
    out.push_str("&quot;");
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\&quot;"),
            '\\' => out.push_str("\\\\"),
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                out.push_str("\\u00");
                let b = c as u8;
                const HEX: &[u8; 16] = b"0123456789abcdef";
                out.push(HEX[(b >> 4) as usize] as char);
                out.push(HEX[(b & 0x0F) as usize] as char);
            }
            c => out.push(c),
        }
    }
    out.push_str("&quot;");
}

/// Maps inline relative byte spans back to document UTF-8 byte spans.
#[derive(Copy, Clone)]
enum SourceMap<'a> {
    None,
    Offset(u32),
    Lines {
        first_doc_off: u32,
        rest: &'a [(u32, u32)],
        base_offset: u32,
    },
}

impl<'a> SourceMap<'a> {
    #[inline]
    fn map(&self, rel: (u32, u32)) -> Option<(u32, u32)> {
        match *self {
            SourceMap::None => None,
            SourceMap::Offset(base) => Some((
                base.saturating_add(rel.0),
                base.saturating_add(rel.1),
            )),
            SourceMap::Lines {
                first_doc_off,
                rest,
                base_offset,
            } => {
                let map_pt = |p: u32| -> u32 {
                    let idx = rest.partition_point(|&(coff, _)| coff <= p);
                    if idx > 0 {
                        let (coff, doff) = rest[idx - 1];
                        doff.saturating_add(p - coff).saturating_add(base_offset)
                    } else {
                        first_doc_off.saturating_add(p).saturating_add(base_offset)
                    }
                };
                Some((map_pt(rel.0), map_pt(rel.1)))
            }
        }
    }
}

/// Tracks footnote citations in citation order for GFM `<section data-footnotes="">` rendering (Issue #3).
/// Uses a lean flat `Vec` (zero `BTreeMap` monomorphization overhead).
#[derive(Clone, Debug, Default)]
struct FootnoteTracker {
    /// Ordered by first citation: `(norm_label, 1-based display index, citation count)`.
    entries: Vec<(String, u32, u32)>,
}

impl FootnoteTracker {
    fn cite(&mut self, norm_label: &str) -> (u32, u32) {
        for (lbl, num, count) in &mut self.entries {
            if lbl == norm_label {
                *count += 1;
                return (*num, *count);
            }
        }
        let num = self.entries.len() as u32 + 1;
        self.entries.push((String::from(norm_label), num, 1));
        (num, 1)
    }

    #[inline]
    fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    #[inline]
    fn total_citations(&self) -> u32 {
        self.entries.iter().map(|e| e.2).sum()
    }
}

const SYNTH_TAIL_ID: BlockId = BlockId(u32::MAX);
const FOOTNOTES_SECTION_ID: BlockId = BlockId(u32::MAX - 1);

/// Deterministic GitHub-style heading slug tracker with per-`BlockId` stability across streaming updates.
/// Uses a lean flat `Vec` (zero `BTreeMap` monomorphization overhead).
#[derive(Clone, Debug, Default)]
pub struct HeadingSlugger {
    by_block: Vec<(BlockId, String, String)>, // (BlockId, base_slug, assigned_slug)
}

impl HeadingSlugger {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn remove(&mut self, id: BlockId) {
        if let Some(pos) = self.by_block.iter().position(|e| e.0 == id) {
            self.by_block.swap_remove(pos);
        }
    }

    /// Assign or return the deduplicated slug for `block_id` given its plain heading text.
    /// In static mode pass unique sequential `BlockId`s; in streaming mode pass the block's stable `BlockId`.
    #[cold]
    #[inline(never)]
    pub fn slug_for(&mut self, block_id: BlockId, heading_plain_text: &str) -> String {
        let base = github_slug(heading_plain_text);
        if let Some(pos) = self.by_block.iter().position(|e| e.0 == block_id) {
            if self.by_block[pos].1 == base {
                return self.by_block[pos].2.clone();
            }
            self.by_block.swap_remove(pos);
        }
        let mut candidate = base.clone();
        let mut suffix = 1u32;
        while self.by_block.iter().any(|e| e.2 == candidate) {
            candidate.clear();
            candidate.push_str(&base);
            candidate.push('-');
            push_u32(&mut candidate, suffix);
            suffix += 1;
        }
        self.by_block.push((block_id, base, candidate.clone()));
        candidate
    }
}

/// Convert heading plain text into a GitHub-style anchor slug.
pub fn github_slug(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for ch in text.trim().chars() {
        if ch == ' ' || ch == '-' {
            out.push('-');
        } else if ch == '_' {
            out.push('_');
        } else if ch.is_alphanumeric() {
            for lc in ch.to_lowercase() {
                out.push(lc);
            }
        }
    }
    if out.is_empty() {
        String::from("section")
    } else {
        out
    }
}

/// Render a complete Markdown string directly to HTML (static fast path).
pub fn render_to_html(input: &str, options: &Options) -> String {
    render_to_html_with_options(input, options, &HtmlRenderOptions::default())
}

/// Render a complete Markdown string to HTML with custom HTML render options.
pub fn render_to_html_with_options(
    input: &str,
    options: &Options,
    html_opts: &HtmlRenderOptions,
) -> String {
    let mut out = String::with_capacity(input.len() + (input.len() >> 2) + 64);
    render_to_html_into(input, options, html_opts, &mut out);
    out
}

/// Render a complete Markdown string directly into a caller-owned `String` buffer
/// (clearing `out` first, enabling zero-allocation buffer reuse in WASM/FFI — Issue #6.2 & #6.3).
pub fn render_to_html_into(
    input: &str,
    options: &Options,
    html_opts: &HtmlRenderOptions,
    out: &mut String,
) {
    out.clear();
    if input.is_empty() {
        return;
    }

    // Fast static single-paragraph path (Issue #6.3): bypasses BlockEngine/StreamSession
    // completely when input is guaranteed to be a single paragraph with no block-level triggers,
    // including when `gfm_footnotes` (without `^`) or `leading_whitespace` (without leading spaces) are active.
    if let Some(body) = try_single_paragraph_static_fast_path(input, options, html_opts) {
        let emit_sp = html_opts.source_positions || options.source_positions;
        out.push_str("<p>");
        let mut refs = RefIndex::new();
        let fn_defs = FootnoteDefs::new();
        let smap = if emit_sp {
            SourceMap::Offset(html_opts.source_offset)
        } else {
            SourceMap::None
        };
        render_inline_text_fast(
            body,
            options,
            &mut refs,
            &fn_defs,
            BlockId(1),
            false,
            false,
            html_opts,
            smap,
            &[],
            None,
            out,
        );
        out.push_str("</p>\n");
        return;
    }

    let mut engine = parse_document(input, options.clone());
    render_engine_into(&mut engine, html_opts, out);
}

/// Returns `Some(body)` if `input` is strictly guaranteed to parse as a single `Paragraph`
/// block under CommonMark 0.31.2 + GFM 0.29 + AI extensions without constructing `BlockEngine`.
fn try_single_paragraph_static_fast_path<'a>(
    input: &'a str,
    options: &Options,
    html_opts: &HtmlRenderOptions,
) -> Option<&'a str> {
    if html_opts.emit_block_ids {
        return None;
    }
    let bytes = input.as_bytes();
    if bytes.is_empty() || bytes.len() > options.limits.max_input_bytes as usize {
        return None;
    }
    if fastmd_core::simd::find_byte(bytes, b'\r').is_some()
        || fastmd_core::simd::find_byte(bytes, 0).is_some()
    {
        return None;
    }
    // Strip a single optional trailing '\n'
    let body_end = if bytes[bytes.len() - 1] == b'\n' {
        bytes.len() - 1
    } else {
        bytes.len()
    };
    if body_end == 0 {
        return None;
    }
    let body = &bytes[..body_end];
    if html_opts.gfm_footnotes && fastmd_core::simd::find_byte(body, b'^').is_some() {
        return None;
    }
    // Every line must be non-empty and start with an ASCII letter or non-ASCII UTF-8 byte
    // (cannot start any ATX/setext heading, list, quote, fence, hr, html, math, directive, refdef,
    // footnote def, or leading-whitespace span).
    let mut line_start = 0usize;
    loop {
        if line_start >= body.len() {
            return None; // trailing blank line
        }
        let first = body[line_start];
        if !(first.is_ascii_alphabetic() || first >= 0x80) {
            return None;
        }
        match fastmd_core::simd::find_byte(&body[line_start..], b'\n') {
            Some(rel) => {
                line_start += rel + 1;
            }
            None => break,
        }
    }
    Some(&input[..body_end])
}

/// Render an already-parsed `BlockEngine` to HTML.
pub fn render_engine_to_html(engine: &mut BlockEngine, html_opts: &HtmlRenderOptions) -> String {
    let mut out = String::with_capacity(512);
    render_engine_into(engine, html_opts, &mut out);
    out
}

fn render_engine_into(engine: &mut BlockEngine, html_opts: &HtmlRenderOptions, out: &mut String) {
    let blocks = &engine.blocks;
    let options = &engine.options;
    let refs = &mut engine.refs;
    let footnote_defs = &engine.footnote_defs;
    let mut slugger = HeadingSlugger::new();
    let mut fn_tracker = if html_opts.gfm_footnotes {
        Some(FootnoteTracker::default())
    } else {
        None
    };

    for &blk_idx in &blocks[0].children {
        render_block_ref(
            blocks,
            options,
            refs,
            footnote_defs,
            blk_idx,
            false,
            false,
            false,
            html_opts,
            &mut slugger,
            fn_tracker.as_mut(),
            out,
        );
    }

    if let Some(mut tracker) = fn_tracker {
        if !tracker.is_empty() {
            render_gfm_footnotes_section(
                blocks,
                options,
                refs,
                footnote_defs,
                html_opts,
                &mut slugger,
                &mut tracker,
                false,
                out,
            );
        }
    }
}

#[cold]
#[inline(never)]
#[allow(clippy::too_many_arguments)]
fn render_gfm_footnotes_section(
    blocks: &[BlockNode],
    options: &Options,
    refs: &mut RefIndex,
    footnote_defs: &FootnoteDefs,
    html_opts: &HtmlRenderOptions,
    slugger: &mut HeadingSlugger,
    tracker: &mut FootnoteTracker,
    emit_section_block_id: bool,
    out: &mut String,
) {
    out.push_str("<section data-footnotes=\"\" class=\"footnotes\"");
    if emit_section_block_id {
        out.push_str(" data-fmd-id=\"");
        push_u32(out, FOOTNOTES_SECTION_ID.0);
        out.push('"');
    }
    out.push_str(">\n<ol>\n");

    let mut i = 0;
    while i < tracker.entries.len() {
        let norm_label = tracker.entries[i].0.clone();
        let num = tracker.entries[i].1;
        if let Some(&def_idx) = footnote_defs.get(&norm_label) {
            out.push_str("<li id=\"fn-");
            push_u32(out, num);
            out.push_str("\">\n");

            let mut body = String::new();
            for &c in &blocks[def_idx].children {
                render_block_ref(
                    blocks,
                    options,
                    refs,
                    footnote_defs,
                    c,
                    false,
                    false,
                    false,
                    html_opts,
                    slugger,
                    Some(tracker),
                    &mut body,
                );
            }

            // Re-read final citation count (in case another footnote also cited this one)
            let final_count = tracker.entries[i].2;
            let mut backrefs = String::new();
            for k in 1..=final_count {
                backrefs.push_str(" <a href=\"#fnref-");
                push_u32(&mut backrefs, num);
                if k > 1 {
                    backrefs.push('-');
                    push_u32(&mut backrefs, k);
                }
                backrefs.push_str("\" class=\"footnote-backref\" data-footnote-backref=\"\" aria-label=\"Back to reference ");
                push_u32(&mut backrefs, num);
                if k > 1 {
                    backrefs.push('-');
                    push_u32(&mut backrefs, k);
                }
                backrefs.push_str("\">↩");
                if k > 1 {
                    backrefs.push_str("<sup>");
                    push_u32(&mut backrefs, k);
                    backrefs.push_str("</sup>");
                }
                backrefs.push_str("</a>");
            }

            if body.ends_with("</p>\n") {
                let split_at = body.len() - "</p>\n".len();
                out.push_str(&body[..split_at]);
                out.push_str(&backrefs);
                out.push_str("</p>\n");
            } else {
                out.push_str(&body);
                if !backrefs.is_empty() {
                    out.push_str(backrefs.trim_start());
                    out.push('\n');
                }
            }
            out.push_str("</li>\n");
        }
        i += 1;
    }

    out.push_str("</ol>\n</section>\n");
}

#[cfg(feature = "highlight")]
struct CodeBlockStreamState {
    lang: LangId,
    highlight_state: HighlightState,
    emitted_lines: usize,
}

#[cfg(not(feature = "highlight"))]
struct CodeBlockStreamState {
    emitted_lines: usize,
}

struct TrackedBlock {
    arena_idx: usize,
    emitted: bool,
    sealed: bool,
    preview_dirty: bool,
    code_stream: Option<CodeBlockStreamState>,
    table_emitted_rows: usize,
}

/// Stateful incremental HTML streaming session emitting fine-grained 6-op `HtmlPatchBatch`es.
pub struct HtmlSession {
    pub stream: StreamSession,
    pub html_opts: HtmlRenderOptions,
    /// Direct O(1) slot table indexed by `BlockId.0` (zero `BTreeMap` overhead).
    tracked: Vec<Option<TrackedBlock>>,
    /// Deduplicated heading anchor tracker persistent across streaming patches.
    slugger: HeadingSlugger,
    /// Currently displayed provisional tail block ID (if partial line creates a synthetic block).
    provisional_tail_id: Option<BlockId>,
    provisional_tail_kind: BlockKind,
    #[cfg(feature = "highlight")]
    highlighter: Option<alloc::boxed::Box<dyn Highlighter>>,
}

impl HtmlSession {
    pub fn new(options: Options) -> Self {
        let mut html_opts = HtmlRenderOptions::default();
        html_opts.emit_block_ids = true;
        Self::with_html_options(options, html_opts)
    }

    pub fn with_html_options(options: Options, html_opts: HtmlRenderOptions) -> Self {
        Self {
            stream: StreamSession::new(options),
            html_opts,
            tracked: Vec::new(),
            slugger: HeadingSlugger::new(),
            provisional_tail_id: None,
            provisional_tail_kind: BlockKind::Paragraph,
            #[cfg(feature = "highlight")]
            highlighter: None,
        }
    }

    #[inline]
    fn tracked_get(&self, id: BlockId) -> Option<&TrackedBlock> {
        self.tracked.get(id.0 as usize).and_then(|o| o.as_ref())
    }

    #[inline]
    fn tracked_get_mut(&mut self, id: BlockId) -> Option<&mut TrackedBlock> {
        self.tracked.get_mut(id.0 as usize).and_then(|o| o.as_mut())
    }

    #[inline]
    fn tracked_set(&mut self, id: BlockId, tb: TrackedBlock) {
        let idx = id.0 as usize;
        if idx >= self.tracked.len() {
            self.tracked.resize_with(idx + 1, || None);
        }
        self.tracked[idx] = Some(tb);
    }

    #[inline]
    fn tracked_take(&mut self, id: BlockId) -> Option<TrackedBlock> {
        self.tracked.get_mut(id.0 as usize).and_then(Option::take)
    }

    #[cfg(feature = "highlight")]
    pub fn with_highlighter(mut self, hl: alloc::boxed::Box<dyn Highlighter>) -> Self {
        self.html_opts.highlight_code = true;
        self.highlighter = Some(hl);
        self
    }

    /// Return the UTF-8 byte offset where the current open top-level block began,
    /// or `None` when no top-level block is currently open (Issue #8.3).
    #[inline]
    pub fn open_block_start(&self) -> Option<u32> {
        self.stream.open_block_start()
    }

    /// Push a chunk of UTF-8/raw bytes and return incremental HTML patch operations.
    pub fn push(&mut self, chunk: &[u8]) -> HtmlPatchBatch {
        let deltas = self.stream.push(chunk);
        let mut batch = HtmlPatchBatch::default();
        self.apply_deltas(&deltas, &mut batch);
        self.emit_partial_line_preview(&mut batch);
        batch
    }

    #[inline]
    pub fn push_str(&mut self, chunk: &str) -> HtmlPatchBatch {
        self.push(chunk.as_bytes())
    }

    /// Finalize the stream, flush any remaining partial line, resolve strict CommonMark rules,
    /// seal all blocks, and return the final patch batch.
    pub fn finish(&mut self) -> HtmlPatchBatch {
        let mut batch = HtmlPatchBatch::default();
        if let Some(tid) = self.provisional_tail_id.take() {
            batch.push_op(
                HtmlPatchOpKind::RemoveBlock,
                tid,
                self.provisional_tail_kind,
                PatchSlot::None,
                false,
                "",
            );
        }
        let deltas = self.stream.finish();
        self.apply_deltas(&deltas, &mut batch);

        // Issue #3.3: When `gfm_footnotes` is enabled and footnote definitions exist, perform a
        // deterministic document-wide citation pass so numbering/repeated-ref IDs/backrefs match
        // static rendering 100%, and emit the collected `<section data-footnotes="">` block.
        if self.html_opts.gfm_footnotes && !self.stream.engine.footnote_defs.is_empty() {
            let mut tracker = FootnoteTracker::default();
            let mut final_slugger = HeadingSlugger::new();
            let top_children: Vec<usize> = self.stream.engine.blocks[0].children.clone();
            for idx in top_children {
                if matches!(self.stream.engine.blocks[idx].data, BlockData::FootnoteDef { .. }) {
                    continue;
                }
                let id = self.stream.engine.blocks[idx].stable_id;
                let bk = block_kind_of(&self.stream.engine.blocks[idx].data);
                let mut html = String::new();
                let before_citations = tracker.total_citations();
                render_block(
                    &mut self.stream.engine,
                    idx,
                    false,
                    false,
                    false,
                    &self.html_opts,
                    &mut final_slugger,
                    Some(&mut tracker),
                    &mut html,
                );
                let after_citations = tracker.total_citations();
                if after_citations > before_citations {
                    let op = if self.tracked_get(id).is_some_and(|t| t.emitted) {
                        HtmlPatchOpKind::ReplaceBlock
                    } else {
                        HtmlPatchOpKind::AppendBlock
                    };
                    batch.push_op(op, id, bk, PatchSlot::None, false, &html);
                    batch.push_op(HtmlPatchOpKind::SealBlock, id, bk, PatchSlot::None, false, "");
                }
            }
            if !tracker.is_empty() {
                let mut sec_html = String::new();
                let blocks = &self.stream.engine.blocks;
                let options = &self.stream.engine.options;
                let refs = &mut self.stream.engine.refs;
                let footnote_defs = &self.stream.engine.footnote_defs;
                render_gfm_footnotes_section(
                    blocks,
                    options,
                    refs,
                    footnote_defs,
                    &self.html_opts,
                    &mut final_slugger,
                    &mut tracker,
                    self.html_opts.emit_block_ids,
                    &mut sec_html,
                );
                batch.push_op(
                    HtmlPatchOpKind::AppendBlock,
                    FOOTNOTES_SECTION_ID,
                    BlockKind::FootnoteDef,
                    PatchSlot::None,
                    false,
                    &sec_html,
                );
                batch.push_op(
                    HtmlPatchOpKind::SealBlock,
                    FOOTNOTES_SECTION_ID,
                    BlockKind::FootnoteDef,
                    PatchSlot::None,
                    false,
                    "",
                );
            }
        }

        batch
    }

    /// Render the complete current document state as a single HTML string (useful for verification).
    pub fn render_full_html(&mut self) -> String {
        render_engine_to_html(&mut self.stream.engine, &self.html_opts)
    }

    fn apply_deltas(&mut self, deltas: &[BlockDelta], batch: &mut HtmlPatchBatch) {
        if deltas.is_empty() {
            return;
        }
        // Remove synthetic partial-line block before committing real blocks
        if let Some(tid) = self.provisional_tail_id.take() {
            batch.push_op(
                HtmlPatchOpKind::RemoveBlock,
                tid,
                self.provisional_tail_kind,
                PatchSlot::None,
                false,
                "",
            );
        }

        let strict_eventual =
            self.stream.engine.options.streaming_policy == StreamingPolicy::StrictEventual;

        // Track blocks needing full re-render vs incremental line/row append in this batch
        let mut dirty_full: Vec<usize> = Vec::new();
        let mut removed: Vec<(BlockId, BlockKind)> = Vec::new();
        let mut sealed: Vec<usize> = Vec::new();
        let mut code_appends: Vec<(usize, usize)> = Vec::new();
        let mut table_appends: Vec<(usize, usize)> = Vec::new();

        for d in deltas {
            match *d {
                BlockDelta::Created(idx) | BlockDelta::Modified(idx) => {
                    if !dirty_full.contains(&idx) {
                        dirty_full.push(idx);
                    }
                }
                BlockDelta::CodeLineAppended { top_idx, line_idx } => {
                    code_appends.push((top_idx, line_idx));
                }
                BlockDelta::TableRowAppended { top_idx, row_idx } => {
                    let id = self.stream.engine.blocks[top_idx].stable_id;
                    if self.tracked_get(id).is_some_and(|t| t.preview_dirty) {
                        if !dirty_full.contains(&top_idx) {
                            dirty_full.push(top_idx);
                        }
                    } else {
                        table_appends.push((top_idx, row_idx));
                    }
                }
                BlockDelta::Removed(idx) => {
                    let id = self.stream.engine.blocks[idx].stable_id;
                    let bk = block_kind_of(&self.stream.engine.blocks[idx].data);
                    dirty_full.retain(|&x| x != idx);
                    sealed.retain(|&x| x != idx);
                    if self.tracked_take(id).is_some_and(|t| t.emitted) {
                        removed.push((id, bk));
                    }
                }
                BlockDelta::Sealed(idx) => {
                    if !sealed.contains(&idx) {
                        sealed.push(idx);
                    }
                }
                BlockDelta::InvalidatedByRef(bid) => {
                    if strict_eventual {
                        if let Some(tb) = self.tracked_get(bid) {
                            let idx = tb.arena_idx;
                            if !dirty_full.contains(&idx) {
                                dirty_full.push(idx);
                            }
                        }
                    }
                }
            }
        }

        // 1. Emit removals
        for (id, bk) in removed {
            self.slugger.remove(id);
            batch.push_op(HtmlPatchOpKind::RemoveBlock, id, bk, PatchSlot::None, false, "");
        }

        // 2. Emit Created / Modified / Back-patched blocks
        for idx in dirty_full {
            // In GFM footnotes mode, FootnoteDef blocks are collected at finish() rather than rendered inline.
            if self.html_opts.gfm_footnotes
                && matches!(self.stream.engine.blocks[idx].data, BlockData::FootnoteDef { .. })
            {
                continue;
            }
            let id = self.stream.engine.blocks[idx].stable_id;
            let bk = block_kind_of(&self.stream.engine.blocks[idx].data);
            let is_open = self.stream.engine.blocks[idx].open;

            let already_emitted = self.tracked_get(id).is_some_and(|t| t.emitted);
            let mut html = String::new();
            let track_unres = strict_eventual;
            let mut tmp_fn_tracker = if self.html_opts.gfm_footnotes {
                Some(FootnoteTracker::default())
            } else {
                None
            };
            render_block(
                &mut self.stream.engine,
                idx,
                false,
                is_open,
                track_unres,
                &self.html_opts,
                &mut self.slugger,
                tmp_fn_tracker.as_mut(),
                &mut html,
            );

            let op_kind = if already_emitted {
                HtmlPatchOpKind::ReplaceBlock
            } else {
                HtmlPatchOpKind::AppendBlock
            };
            batch.push_op(op_kind, id, bk, PatchSlot::None, is_open, &html);

            let code_lines_now = match &self.stream.engine.blocks[idx].data {
                BlockData::FencedCode { line_spans, .. } => Some(line_spans.len()),
                _ => None,
            };
            let table_rows_now = match &self.stream.engine.blocks[idx].data {
                BlockData::Table { rows, .. } => rows.len(),
                _ => 0,
            };

            let code_stream = code_lines_now.map(|emitted_lines| {
                #[cfg(feature = "highlight")]
                {
                    let lang_str = match &self.stream.engine.blocks[idx].data {
                        BlockData::FencedCode { lang, .. } => lang.as_str(),
                        _ => "",
                    };
                    let lang = self
                        .highlighter
                        .as_ref()
                        .map(|h| h.resolve_lang(lang_str))
                        .unwrap_or_default();
                    CodeBlockStreamState {
                        lang,
                        highlight_state: HighlightState::default(),
                        emitted_lines,
                    }
                }
                #[cfg(not(feature = "highlight"))]
                {
                    CodeBlockStreamState { emitted_lines }
                }
            });

            self.tracked_set(
                id,
                TrackedBlock {
                    arena_idx: idx,
                    emitted: true,
                    sealed: !is_open,
                    preview_dirty: false,
                    code_stream,
                    table_emitted_rows: table_rows_now,
                },
            );
        }

        // 3. Emit O(line) AppendBlockContent for open FencedCode blocks!
        for (top_idx, line_idx) in code_appends {
            let id = self.stream.engine.blocks[top_idx].stable_id;
            let Some(tb) = self.tracked.get_mut(id.0 as usize).and_then(|o| o.as_mut()) else {
                continue;
            };
            let Some(cs) = tb.code_stream.as_mut() else {
                continue;
            };
            if line_idx < cs.emitted_lines {
                continue;
            }
            let line_str = match &self.stream.engine.blocks[top_idx].data {
                BlockData::FencedCode {
                    content,
                    line_spans,
                    ..
                } => {
                    let (s, e) = line_spans[line_idx];
                    &content[s as usize..e as usize]
                }
                _ => continue,
            };
            let mut line_html = String::with_capacity(line_str.len() + 32);
            #[cfg(feature = "highlight")]
            if self.html_opts.highlight_code {
                if let Some(hl) = self.highlighter.as_ref() {
                    let mut toks = Vec::new();
                    cs.highlight_state = hl.tokenize_line(cs.lang, cs.highlight_state, line_str, &mut toks);
                    render_highlighted_line(line_str, &toks, &mut line_html);
                    line_html.push('\n');
                } else {
                    escape_html_text(line_str, &mut line_html);
                    line_html.push('\n');
                }
            } else {
                escape_html_text(line_str, &mut line_html);
                line_html.push('\n');
            }
            #[cfg(not(feature = "highlight"))]
            {
                escape_html_text(line_str, &mut line_html);
                line_html.push('\n');
            }
            cs.emitted_lines = line_idx + 1;
            // Clear tail and append committed line
            batch.push_op(
                HtmlPatchOpKind::ReplaceBlockTail,
                id,
                BlockKind::FencedCode,
                PatchSlot::CodeBody,
                true,
                "",
            );
            batch.push_op(
                HtmlPatchOpKind::AppendBlockContent,
                id,
                BlockKind::FencedCode,
                PatchSlot::CodeBody,
                true,
                &line_html,
            );
        }

        // 4. Emit O(row) AppendBlockContent for open GFM Table blocks!
        for (top_idx, row_idx) in table_appends {
            let id = self.stream.engine.blocks[top_idx].stable_id;
            let Some(tb) = self.tracked.get_mut(id.0 as usize).and_then(|o| o.as_mut()) else {
                continue;
            };
            if row_idx < tb.table_emitted_rows {
                continue;
            }
            let mut row_html = String::new();
            let (alignments, row_cells) = match &self.stream.engine.blocks[top_idx].data {
                BlockData::Table {
                    alignments, rows, ..
                } => (alignments.clone(), rows[row_idx].clone()),
                _ => continue,
            };
            let track_unres = strict_eventual;
            render_table_row(
                &mut self.stream.engine,
                id,
                &alignments,
                &row_cells,
                false,
                false,
                track_unres,
                &self.html_opts,
                None,
                &mut row_html,
            );
            tb.table_emitted_rows = row_idx + 1;
            batch.push_op(
                HtmlPatchOpKind::ReplaceBlockTail,
                id,
                BlockKind::Table,
                PatchSlot::TableBody,
                true,
                "",
            );
            batch.push_op(
                HtmlPatchOpKind::AppendBlockContent,
                id,
                BlockKind::Table,
                PatchSlot::TableBody,
                true,
                &row_html,
            );
        }

        // 5. Seal finalized blocks (and re-render once if provisional healing or preview changed on close)
        for idx in sealed {
            if self.html_opts.gfm_footnotes
                && matches!(self.stream.engine.blocks[idx].data, BlockData::FootnoteDef { .. })
            {
                continue;
            }
            let id = self.stream.engine.blocks[idx].stable_id;
            let bk = block_kind_of(&self.stream.engine.blocks[idx].data);
            let is_math_fence = self.html_opts.math_fences
                && self.html_opts.render_mathml
                && matches!(
                    &self.stream.engine.blocks[idx].data,
                    BlockData::FencedCode { lang, closed: true, .. } if lang.eq_ignore_ascii_case("math")
                );
            let was_preview_dirty = self.tracked_get(id).is_some_and(|t| t.preview_dirty);
            let needs_final_replace = !matches!(bk, BlockKind::FencedCode | BlockKind::Table)
                || matches!(self.stream.engine.blocks[idx].data, BlockData::List { .. })
                || is_math_fence
                || was_preview_dirty
                || (self.html_opts.source_positions || self.stream.engine.options.source_positions);

            if let Some(tb) = self.tracked.get_mut(id.0 as usize).and_then(|o| o.as_mut()) {
                if !tb.sealed {
                    tb.preview_dirty = false;
                    if needs_final_replace {
                        let mut final_html = String::new();
                        let mut tmp_fn_tracker = if self.html_opts.gfm_footnotes {
                            Some(FootnoteTracker::default())
                        } else {
                            None
                        };
                        render_block(
                            &mut self.stream.engine,
                            idx,
                            false,
                            false,
                            strict_eventual,
                            &self.html_opts,
                            &mut self.slugger,
                            tmp_fn_tracker.as_mut(),
                            &mut final_html,
                        );
                        batch.push_op(
                            HtmlPatchOpKind::ReplaceBlock,
                            id,
                            bk,
                            PatchSlot::None,
                            false,
                            &final_html,
                        );
                    } else if bk == BlockKind::FencedCode {
                        // Clear any live partial line (e.g. closing fence bytes) from CodeTail
                        batch.push_op(
                            HtmlPatchOpKind::ReplaceBlockTail,
                            id,
                            bk,
                            PatchSlot::CodeBody,
                            false,
                            "",
                        );
                    } else if bk == BlockKind::Table {
                        // Clear any live partial row from TableBody tail
                        batch.push_op(
                            HtmlPatchOpKind::ReplaceBlockTail,
                            id,
                            bk,
                            PatchSlot::TableBody,
                            false,
                            "",
                        );
                    }
                    batch.push_op(HtmlPatchOpKind::SealBlock, id, bk, PatchSlot::None, false, "");
                    tb.sealed = true;
                }
            }
        }
    }

    /// Emit ultra-low-latency live tail preview for the current incomplete line (`partial_line`).
    /// Handles top-level FencedCode, top-level Paragraph, single-line block starters at Document tip
    /// (`# Title`, `- item`, `> quote`, ```` ```ts ````), and open container blocks (`List`, `BlockQuote`,
    /// `Table`, `MathBlock`, `SemanticBlock`, nested `Paragraph`) in $O(\text{active block})$ time (Issue #8).
    #[inline(never)]
    fn emit_partial_line_preview(&mut self, batch: &mut HtmlPatchBatch) {
        let partial = self.stream.partial_line();
        if partial.is_empty() || self.stream.engine.finished {
            if let Some(tid) = self.provisional_tail_id.take() {
                batch.push_op(
                    HtmlPatchOpKind::RemoveBlock,
                    tid,
                    self.provisional_tail_kind,
                    PatchSlot::None,
                    false,
                    "",
                );
            }
            return;
        }
        let tip_idx = *self.stream.engine.open_stack.last().unwrap();
        match &self.stream.engine.blocks[tip_idx].data {
            BlockData::FencedCode { fence_char, .. }
                if self.stream.engine.blocks[tip_idx].parent == 0 =>
            {
                // Suppress potential closing fence prefix (e.g. `` ` `` / `~`) to avoid closing-fence flicker!
                let trimmed = partial.trim_start_matches(' ');
                if !trimmed.is_empty() && trimmed.bytes().all(|b| b == *fence_char) {
                    return;
                }
                // O(line) live tail update inside open code block!
                let top_id = self.stream.engine.blocks[tip_idx].stable_id;
                let mut tail_html = String::with_capacity(partial.len() + 16);
                #[cfg(feature = "highlight")]
                if self.html_opts.highlight_code {
                    if let (Some(hl), Some(tb)) =
                        (self.highlighter.as_ref(), self.tracked_get(top_id))
                    {
                        if let Some(cs) = tb.code_stream.as_ref() {
                            let mut toks = Vec::new();
                            let _ =
                                hl.tokenize_line(cs.lang, cs.highlight_state, partial, &mut toks);
                            render_highlighted_line(partial, &toks, &mut tail_html);
                        } else {
                            escape_html_text(partial, &mut tail_html);
                        }
                    } else {
                        escape_html_text(partial, &mut tail_html);
                    }
                } else {
                    escape_html_text(partial, &mut tail_html);
                }
                #[cfg(not(feature = "highlight"))]
                {
                    escape_html_text(partial, &mut tail_html);
                }
                batch.push_op(
                    HtmlPatchOpKind::ReplaceBlockTail,
                    top_id,
                    BlockKind::FencedCode,
                    PatchSlot::CodeBody,
                    true,
                    &tail_html,
                );
            }
            BlockData::Paragraph {
                content,
                line_leading_ws,
                ..
            } if self.stream.engine.blocks[tip_idx].parent == 0 => {
                let top_id = self.stream.engine.blocks[tip_idx].stable_id;
                let mut combined = String::with_capacity(content.len() + 1 + partial.len());
                combined.push_str(content);
                if !combined.is_empty() {
                    combined.push('\n');
                }
                let trimmed_partial = partial.trim_start_matches([' ', '\t']);
                combined.push_str(trimmed_partial);
                let mut lw_vec: Vec<String> = Vec::new();
                if self.stream.engine.options.leading_whitespace {
                    lw_vec.extend_from_slice(line_leading_ws);
                    let p_ws = capture_leading_ws(
                        partial,
                        self.stream.engine.options.leading_whitespace_indent,
                    );
                    if !p_ws.is_empty() {
                        let prev_lines = content.bytes().filter(|&b| b == b'\n').count()
                            + usize::from(!content.is_empty());
                        if lw_vec.len() < prev_lines {
                            lw_vec.resize_with(prev_lines, String::new);
                        }
                        lw_vec.push(p_ws);
                    }
                }
                let mut html = String::new();
                let mut ctx = InlineContext {
                    options: &self.stream.engine.options,
                    refs: &mut self.stream.engine.refs,
                    footnote_defs: &self.stream.engine.footnote_defs,
                    block_id: top_id,
                    is_live_tail: true,
                    track_unresolved: false,
                };
                let inlines = parse_inlines(&combined, &mut ctx);
                write_open_tag(&mut html, "p", top_id, true, &self.html_opts);
                let mut line_idx = 0usize;
                if self.stream.engine.options.leading_whitespace && !lw_vec.is_empty() {
                    emit_leading_ws(&lw_vec, line_idx, &mut html);
                }
                render_inlines(
                    &inlines,
                    &self.stream.engine.options,
                    &self.html_opts,
                    SourceMap::None,
                    &lw_vec,
                    &mut line_idx,
                    None,
                    &mut html,
                );
                html.push_str("</p>\n");
                batch.push_op(
                    HtmlPatchOpKind::ReplaceBlock,
                    top_id,
                    BlockKind::Paragraph,
                    PatchSlot::None,
                    true,
                    &html,
                );
            }
            BlockData::Table { alignments, .. }
                if self.stream.engine.blocks[tip_idx].parent == 0 =>
            {
                // O(1) live partial-row preview via ReplaceBlockTail(TableBody), preserving
                // O(row) AppendBlockContent(TableBody) when the row completes with `\n`!
                let trimmed = partial.trim_start_matches([' ', '\t']);
                if trimmed.is_empty()
                    || trimmed.starts_with('>')
                    || trimmed.starts_with('#')
                    || trimmed.starts_with("```")
                    || trimmed.starts_with("~~~")
                {
                    return;
                }
                let top_id = self.stream.engine.blocks[tip_idx].stable_id;
                let aligns = alignments.clone();
                let col_count = aligns.len();
                let exts = self.stream.engine.options.extensions;
                let mut cells = fastmd_core::block::split_table_row_with_ext(trimmed, exts);
                cells.truncate(col_count);
                while cells.len() < col_count {
                    cells.push(String::new());
                }
                let mut row_html = String::new();
                render_table_row(
                    &mut self.stream.engine,
                    top_id,
                    &aligns,
                    &cells,
                    false,
                    true,
                    false,
                    &self.html_opts,
                    None,
                    &mut row_html,
                );
                batch.push_op(
                    HtmlPatchOpKind::ReplaceBlockTail,
                    top_id,
                    BlockKind::Table,
                    PatchSlot::TableBody,
                    true,
                    &row_html,
                );
            }
            BlockData::Document => {
                // Issue #8.1: Parse single-line block starters (`# Title`, `- item`, `> quote`,
                // ```` ```ts ````) with an ephemeral 4-slot BlockEngine instead of flashing `<p>`.
                let trimmed = partial.trim();
                if trimmed.is_empty() {
                    if let Some(tid) = self.provisional_tail_id.take() {
                        batch.push_op(
                            HtmlPatchOpKind::RemoveBlock,
                            tid,
                            self.provisional_tail_kind,
                            PatchSlot::None,
                            false,
                            "",
                        );
                    }
                    return;
                }
                // Suppress 1-2 char bare fence prefixes (`\``, `\`\``, `~`, `~~`) to prevent flicker.
                let lead_trim = partial.trim_start_matches(' ');
                if lead_trim.len() <= 2
                    && (lead_trim.bytes().all(|b| b == b'`')
                        || lead_trim.bytes().all(|b| b == b'~'))
                {
                    return;
                }
                let partial_owned = String::from(partial);
                let mut ephem_opts = self.stream.engine.options.clone();
                ephem_opts.require_closed_math = false;
                let mut ephem = BlockEngine::with_capacity(ephem_opts, 4, false);
                ephem.feed_line(&partial_owned);
                ephem.finish();

                if let Some(&first_blk) = ephem.blocks[0].children.first() {
                    if self.html_opts.gfm_footnotes
                        && matches!(ephem.blocks[first_blk].data, BlockData::FootnoteDef { .. })
                    {
                        return;
                    }
                    ephem.blocks[first_blk].stable_id = SYNTH_TAIL_ID;
                    let bk = block_kind_of(&ephem.blocks[first_blk].data);
                    let mut html = String::new();
                    let mut tmp_slugger = self.slugger.clone();
                    let mut tmp_fn = if self.html_opts.gfm_footnotes {
                        Some(FootnoteTracker::default())
                    } else {
                        None
                    };
                    render_block_ref(
                        &ephem.blocks,
                        &ephem.options,
                        &mut self.stream.engine.refs,
                        &self.stream.engine.footnote_defs,
                        first_blk,
                        false,
                        true,
                        false,
                        &self.html_opts,
                        &mut tmp_slugger,
                        tmp_fn.as_mut(),
                        &mut html,
                    );
                    let op = if self.provisional_tail_id.is_some() {
                        HtmlPatchOpKind::ReplaceBlock
                    } else {
                        self.provisional_tail_id = Some(SYNTH_TAIL_ID);
                        HtmlPatchOpKind::AppendBlock
                    };
                    self.provisional_tail_kind = bk;
                    batch.push_op(op, SYNTH_TAIL_ID, bk, PatchSlot::None, true, &html);
                } else if let Some(tid) = self.provisional_tail_id.take() {
                    batch.push_op(
                        HtmlPatchOpKind::RemoveBlock,
                        tid,
                        self.provisional_tail_kind,
                        PatchSlot::None,
                        false,
                        "",
                    );
                }
            }
            _ => {
                // Issue #8.2: Preview incomplete lines inside open containers (`List`, `BlockQuote`,
                // `Alert`, `Table`, `MathBlock`, `SemanticBlock`, nested `Paragraph`) in O(active block).
                if self.stream.engine.open_stack.len() <= 1 {
                    return;
                }
                let top_idx = self.stream.engine.open_stack[1];
                if self.html_opts.gfm_footnotes
                    && matches!(
                        self.stream.engine.blocks[top_idx].data,
                        BlockData::FootnoteDef { .. }
                    )
                {
                    return;
                }
                let top_id = self.stream.engine.blocks[top_idx].stable_id;
                let top_bk = block_kind_of(&self.stream.engine.blocks[top_idx].data);
                let partial_owned = String::from(partial);

                // Clone ONLY the contiguous tail slice belonging to the active top-level block.
                let shift = top_idx - 1;
                let sub_slice = &self.stream.engine.blocks[top_idx..];
                let mut ephem_opts = self.stream.engine.options.clone();
                ephem_opts.require_closed_math = false;
                let mut ephem = BlockEngine::with_capacity(ephem_opts, sub_slice.len() + 4, false);
                ephem.blocks[0].children.push(1);
                for orig in sub_slice {
                    let mut cloned = orig.clone();
                    cloned.idx -= shift;
                    if cloned.parent != 0 {
                        cloned.parent -= shift;
                    }
                    for c in &mut cloned.children {
                        *c -= shift;
                    }
                    ephem.blocks.push(cloned);
                }
                ephem.open_stack.clear();
                ephem.open_stack.push(0);
                for &s_idx in &self.stream.engine.open_stack[1..] {
                    ephem.open_stack.push(s_idx - shift);
                }

                ephem.feed_line(&partial_owned);
                ephem.finish();

                if let Some(&first_blk) = ephem.blocks[0].children.first() {
                    ephem.blocks[first_blk].stable_id = top_id;
                    let mut html = String::new();
                    let mut tmp_slugger = self.slugger.clone();
                    let mut tmp_fn = if self.html_opts.gfm_footnotes {
                        Some(FootnoteTracker::default())
                    } else {
                        None
                    };
                    render_block_ref(
                        &ephem.blocks,
                        &ephem.options,
                        &mut self.stream.engine.refs,
                        &self.stream.engine.footnote_defs,
                        first_blk,
                        false,
                        true,
                        false,
                        &self.html_opts,
                        &mut tmp_slugger,
                        tmp_fn.as_mut(),
                        &mut html,
                    );
                    if let Some(tb) = self.tracked_get_mut(top_id) {
                        tb.preview_dirty = true;
                    }
                    batch.push_op(
                        HtmlPatchOpKind::ReplaceBlock,
                        top_id,
                        top_bk,
                        PatchSlot::None,
                        true,
                        &html,
                    );
                }
            }
        }
    }
}

fn block_kind_of(data: &BlockData) -> BlockKind {
    match data {
        BlockData::Paragraph { .. } | BlockData::Document => BlockKind::Paragraph,
        BlockData::Heading { .. } => BlockKind::Heading,
        BlockData::ThematicBreak => BlockKind::ThematicBreak,
        BlockData::FencedCode { .. } => BlockKind::FencedCode,
        BlockData::IndentedCode { .. } => BlockKind::IndentedCode,
        BlockData::HtmlBlock { .. } => BlockKind::HtmlBlock,
        BlockData::BlockQuote => BlockKind::BlockQuote,
        BlockData::List { .. } => BlockKind::List,
        BlockData::ListItem { .. } => BlockKind::ListItem,
        BlockData::Table { .. } => BlockKind::Table,
        BlockData::MathBlock { .. } => BlockKind::MathBlock,
        BlockData::Alert { .. } => BlockKind::Alert,
        BlockData::SemanticBlock { .. } => BlockKind::SemanticBlock,
        BlockData::FootnoteDef { .. } => BlockKind::FootnoteDef,
        BlockData::Directive { .. } => BlockKind::Directive,
    }
}

fn write_open_tag(
    out: &mut String,
    tag: &str,
    id: BlockId,
    provisional: bool,
    html_opts: &HtmlRenderOptions,
) {
    out.push('<');
    out.push_str(tag);
    if html_opts.emit_block_ids {
        out.push_str(" data-fmd-id=\"");
        push_u32(out, id.0);
        out.push('"');
        if provisional {
            out.push_str(" data-fmd-provisional=\"true\"");
        }
    }
    out.push('>');
}

/// Capture raw leading whitespace (preserving literal `\t` and spaces) after subtracting
/// `baseline_cols` visual columns for partial-line previews.
fn capture_leading_ws(line: &str, baseline_cols: usize) -> String {
    let bytes = line.as_bytes();
    let mut pos = 0usize;
    let mut col = 0usize;
    let mut rem_tab = 0usize;
    let mut skip = baseline_cols;
    while skip > 0 {
        if rem_tab > 0 {
            if skip >= rem_tab {
                skip -= rem_tab;
                col += rem_tab;
                rem_tab = 0;
                pos += 1;
            } else {
                rem_tab -= skip;
                col += skip;
                skip = 0;
            }
        } else if pos < bytes.len() {
            match bytes[pos] {
                b' ' => {
                    pos += 1;
                    col += 1;
                    skip -= 1;
                }
                b'\t' => {
                    let tab_w = 4 - (col % 4);
                    if skip >= tab_w {
                        pos += 1;
                        col += tab_w;
                        skip -= tab_w;
                    } else {
                        col += skip;
                        rem_tab = tab_w - skip;
                        skip = 0;
                    }
                }
                _ => return String::new(),
            }
        } else {
            return String::new();
        }
    }
    let start = if rem_tab > 0 { pos + 1 } else { pos };
    let mut end = start;
    while end < bytes.len() && matches!(bytes[end], b' ' | b'\t') {
        end += 1;
    }
    if rem_tab == 0 && start == end {
        return String::new();
    }
    let mut out = String::with_capacity(rem_tab + (end - start));
    for _ in 0..rem_tab {
        out.push(' ');
    }
    out.push_str(&line[start..end]);
    out
}

#[inline]
fn emit_leading_ws(leading_ws: &[String], line_idx: usize, out: &mut String) {
    if let Some(ws) = leading_ws.get(line_idx) {
        if !ws.is_empty() {
            out.push_str("<span data-leading-whitespace=\"\">");
            out.push_str(ws);
            out.push_str("</span>");
        }
    }
}

#[inline]
fn write_raw_html_node(
    raw: &str,
    options: &Options,
    html_opts: &HtmlRenderOptions,
    out: &mut String,
) {
    if html_opts.skip_html {
        return;
    }
    if html_opts.escape_html {
        escape_html_text(raw, out);
        return;
    }
    let tagfilter = options.extensions.contains(Extensions::DISALLOWED_RAW_HTML);
    write_sanitized_raw_html(raw, options.security, tagfilter, out);
}

#[allow(clippy::too_many_arguments)]
fn render_block(
    engine: &mut BlockEngine,
    idx: usize,
    in_tight_list: bool,
    is_live_tail: bool,
    track_unresolved: bool,
    html_opts: &HtmlRenderOptions,
    slugger: &mut HeadingSlugger,
    fn_tracker: Option<&mut FootnoteTracker>,
    out: &mut String,
) {
    let blocks = &engine.blocks;
    let options = &engine.options;
    let refs = &mut engine.refs;
    let footnote_defs = &engine.footnote_defs;
    render_block_ref(
        blocks,
        options,
        refs,
        footnote_defs,
        idx,
        in_tight_list,
        is_live_tail,
        track_unresolved,
        html_opts,
        slugger,
        fn_tracker,
        out,
    );
}

#[inline]
#[allow(clippy::too_many_arguments)]
fn render_inline_text_fast(
    text: &str,
    options: &Options,
    refs: &mut RefIndex,
    footnote_defs: &FootnoteDefs,
    block_id: BlockId,
    is_live_tail: bool,
    track_unresolved: bool,
    html_opts: &HtmlRenderOptions,
    source_map: SourceMap<'_>,
    leading_ws: &[String],
    fn_tracker: Option<&mut FootnoteTracker>,
    out: &mut String,
) {
    if leading_ws.is_empty() {
        if let Some(plain) = try_plain_inline_fast_path_with_options(text, options) {
            escape_html_text(plain, out);
            return;
        }
    } else if leading_ws.len() == 1 {
        if let Some(plain) = try_plain_inline_fast_path_with_options(text, options) {
            emit_leading_ws(leading_ws, 0, out);
            escape_html_text(plain, out);
            return;
        }
    }
    let mut ctx = InlineContext {
        options,
        refs,
        footnote_defs,
        block_id,
        is_live_tail,
        track_unresolved,
    };
    let inlines = parse_inlines(text, &mut ctx);
    let mut line_idx = 0usize;
    if options.leading_whitespace && !leading_ws.is_empty() {
        emit_leading_ws(leading_ws, line_idx, out);
    }
    render_inlines(
        &inlines,
        options,
        html_opts,
        source_map,
        leading_ws,
        &mut line_idx,
        fn_tracker,
        out,
    );
}

/// Zero-clone recursive block renderer borrowing `&[BlockNode]` separately from `&mut RefIndex`.
#[allow(clippy::too_many_arguments)]
fn render_block_ref(
    blocks: &[BlockNode],
    options: &Options,
    refs: &mut RefIndex,
    footnote_defs: &FootnoteDefs,
    idx: usize,
    in_tight_list: bool,
    is_live_tail: bool,
    track_unresolved: bool,
    html_opts: &HtmlRenderOptions,
    slugger: &mut HeadingSlugger,
    mut fn_tracker: Option<&mut FootnoteTracker>,
    out: &mut String,
) {
    let blk = &blocks[idx];
    let block_id = blk.stable_id;
    let is_top = blk.parent == 0;
    let emit_id = is_top && html_opts.emit_block_ids;
    let emit_sp = html_opts.source_positions || options.source_positions;
    let off = html_opts.source_offset;
    let block_sp = emit_sp.then_some((
        blk.source_start.saturating_add(off),
        blk.source_end.saturating_add(off),
    ));

    match &blk.data {
        BlockData::Document => {
            for &c in &blk.children {
                render_block_ref(
                    blocks,
                    options,
                    refs,
                    footnote_defs,
                    c,
                    false,
                    is_live_tail,
                    track_unresolved,
                    html_opts,
                    slugger,
                    fn_tracker.as_deref_mut(),
                    out,
                );
            }
        }
        BlockData::ThematicBreak => {
            out.push_str("<hr");
            if emit_id {
                out.push_str(" data-fmd-id=\"");
                push_u32(out, block_id.0);
                out.push('"');
            }
            out.push_str(" />\n");
        }
        BlockData::Paragraph {
            content,
            line_leading_ws,
            first_line_source_start,
            line_source_offsets,
        } => {
            if !in_tight_list {
                if emit_id {
                    write_open_tag(out, "p", block_id, is_live_tail, html_opts);
                } else {
                    out.push_str("<p>");
                }
            }
            let smap = if emit_sp {
                if line_source_offsets.is_empty() {
                    SourceMap::Offset(first_line_source_start.saturating_add(off))
                } else {
                    SourceMap::Lines {
                        first_doc_off: *first_line_source_start,
                        rest: line_source_offsets,
                        base_offset: off,
                    }
                }
            } else {
                SourceMap::None
            };
            render_inline_text_fast(
                content,
                options,
                refs,
                footnote_defs,
                block_id,
                is_live_tail,
                track_unresolved,
                html_opts,
                smap,
                line_leading_ws,
                fn_tracker,
                out,
            );
            if !in_tight_list {
                out.push_str("</p>\n");
            }
        }
        BlockData::Heading {
            level,
            content,
            content_source_start,
            ..
        } => {
            let tag = match *level {
                1 => "h1",
                2 => "h2",
                3 => "h3",
                4 => "h4",
                5 => "h5",
                _ => "h6",
            };
            let smap = if emit_sp {
                SourceMap::Offset(content_source_start.saturating_add(off))
            } else {
                SourceMap::None
            };
            if html_opts.heading_ids {
                let mut ctx = InlineContext {
                    options,
                    refs,
                    footnote_defs,
                    block_id,
                    is_live_tail,
                    track_unresolved,
                };
                let inlines = parse_inlines(content, &mut ctx);
                let mut plain = String::new();
                extract_plain_text(&inlines, &mut plain);
                // Use arena `idx` as unique key for nested headings, `block_id` for top-level
                let slug_key = if is_top {
                    block_id
                } else {
                    BlockId((idx as u32) | 0x8000_0000)
                };
                let slug = slugger.slug_for(slug_key, &plain);
                out.push('<');
                out.push_str(tag);
                out.push_str(" id=\"");
                escape_html_text(&slug, out);
                out.push('"');
                if emit_id {
                    out.push_str(" data-fmd-id=\"");
                    push_u32(out, block_id.0);
                    out.push('"');
                    if is_live_tail {
                        out.push_str(" data-fmd-provisional=\"true\"");
                    }
                }
                out.push('>');
                let mut line_idx = 0;
                render_inlines(
                    &inlines,
                    options,
                    html_opts,
                    smap,
                    &[],
                    &mut line_idx,
                    fn_tracker,
                    out,
                );
                out.push_str("</");
                out.push_str(tag);
                out.push_str(">\n");
                return;
            }
            if emit_id {
                write_open_tag(out, tag, block_id, is_live_tail, html_opts);
            } else {
                out.push('<');
                out.push_str(tag);
                out.push('>');
            }
            render_inline_text_fast(
                content,
                options,
                refs,
                footnote_defs,
                block_id,
                is_live_tail,
                track_unresolved,
                html_opts,
                smap,
                &[],
                fn_tracker,
                out,
            );
            out.push_str("</");
            out.push_str(tag);
            out.push_str(">\n");
        }
        BlockData::FencedCode {
            info,
            lang,
            title,
            fence_kind,
            content,
            closed,
            ..
        } => {
            // Issue #5.3: Render closed ```math fences as display MathML when `math_fences` & `render_mathml` are enabled.
            #[cfg(feature = "math")]
            if html_opts.math_fences
                && html_opts.render_mathml
                && *closed
                && lang.eq_ignore_ascii_case("math")
            {
                fastmd_math::tex_to_mathml_into(
                    content.trim(),
                    true,
                    html_opts.mathml_aria_label,
                    block_sp,
                    out,
                );
                out.push('\n');
                return;
            }
            #[cfg(not(feature = "math"))]
            let _ = closed;

            if *fence_kind == FenceKind::Diagram {
                out.push_str("<div class=\"fastmd-diagram\" data-lang=\"");
                escape_html_text(lang, out);
                out.push('"');
                if emit_id {
                    out.push_str(" data-fmd-id=\"");
                    push_u32(out, block_id.0);
                    out.push('"');
                }
                if let Some((s, e)) = block_sp {
                    write_sourcepos_attr(out, s, e);
                }
                out.push('>');
                escape_html_text(content, out);
                out.push_str("</div>\n");
                return;
            }
            out.push_str("<pre");
            if emit_id {
                out.push_str(" data-fmd-id=\"");
                push_u32(out, block_id.0);
                out.push('"');
                if let Some(t) = title {
                    out.push_str(" data-title=\"");
                    escape_html_text(t, out);
                    out.push('"');
                }
            }
            if let Some((s, e)) = block_sp {
                write_sourcepos_attr(out, s, e);
            }
            out.push_str("><code");
            if !lang.is_empty() {
                out.push_str(" class=\"language-");
                escape_html_text(lang, out);
                out.push('"');
            }
            // Issue #9.8: Emit fenced code info text after language as `data-meta="..."`.
            if html_opts.code_meta {
                let meta = info.get(lang.len()..).map(str::trim).unwrap_or("");
                if !meta.is_empty() {
                    out.push_str(" data-meta=\"");
                    escape_html_text(meta, out);
                    out.push('"');
                }
            }
            out.push('>');
            #[cfg(feature = "highlight")]
            if html_opts.highlight_code {
                let hl = fastmd_highlight::DefaultHighlighter::new();
                let lang_id = hl.resolve_lang(lang);
                let mut state = HighlightState::default();
                let mut toks = Vec::new();
                for segment in content.split_inclusive('\n') {
                    let (line, has_nl) = match segment.strip_suffix('\n') {
                        Some(l) => (l, true),
                        None => (segment, false),
                    };
                    state = hl.tokenize_line(lang_id, state, line, &mut toks);
                    render_highlighted_line(line, &toks, out);
                    if has_nl {
                        out.push('\n');
                    }
                }
            } else {
                escape_html_text(content, out);
            }
            #[cfg(not(feature = "highlight"))]
            {
                escape_html_text(content, out);
            }
            out.push_str("</code></pre>\n");
        }
        BlockData::IndentedCode { content } => {
            out.push_str("<pre");
            if emit_id {
                out.push_str(" data-fmd-id=\"");
                push_u32(out, block_id.0);
                out.push('"');
            }
            if let Some((s, e)) = block_sp {
                write_sourcepos_attr(out, s, e);
            }
            out.push_str("><code>");
            escape_html_text(content, out);
            out.push_str("</code></pre>\n");
        }
        BlockData::HtmlBlock { content, .. } => {
            write_raw_html_node(content, options, html_opts, out);
        }
        BlockData::BlockQuote => {
            if emit_id {
                write_open_tag(out, "blockquote", block_id, is_live_tail, html_opts);
                out.push('\n');
            } else {
                out.push_str("<blockquote>\n");
            }
            for &c in &blk.children {
                render_block_ref(
                    blocks,
                    options,
                    refs,
                    footnote_defs,
                    c,
                    false,
                    is_live_tail,
                    track_unresolved,
                    html_opts,
                    slugger,
                    fn_tracker.as_deref_mut(),
                    out,
                );
            }
            out.push_str("</blockquote>\n");
        }
        BlockData::Alert { kind } => {
            let name = match *kind {
                AlertKind::Note => "note",
                AlertKind::Tip => "tip",
                AlertKind::Important => "important",
                AlertKind::Warning => "warning",
                AlertKind::Caution => "caution",
            };
            out.push_str("<div class=\"fastmd-alert fastmd-alert-");
            out.push_str(name);
            out.push_str("\" data-alert=\"");
            out.push_str(name);
            out.push('"');
            if emit_id {
                out.push_str(" data-fmd-id=\"");
                push_u32(out, block_id.0);
                out.push('"');
            }
            out.push_str(">\n");
            for &c in &blk.children {
                render_block_ref(
                    blocks,
                    options,
                    refs,
                    footnote_defs,
                    c,
                    false,
                    is_live_tail,
                    track_unresolved,
                    html_opts,
                    slugger,
                    fn_tracker.as_deref_mut(),
                    out,
                );
            }
            out.push_str("</div>\n");
        }
        BlockData::List {
            kind, start, tight, ..
        } => {
            match *kind {
                ListKind::Bullet => {
                    if emit_id {
                        write_open_tag(out, "ul", block_id, is_live_tail, html_opts);
                        out.push('\n');
                    } else {
                        out.push_str("<ul>\n");
                    }
                }
                ListKind::Ordered => {
                    out.push_str("<ol");
                    if *start != 1 {
                        out.push_str(" start=\"");
                        push_u32(out, *start);
                        out.push('"');
                    }
                    if emit_id {
                        out.push_str(" data-fmd-id=\"");
                        push_u32(out, block_id.0);
                        out.push('"');
                    }
                    out.push_str(">\n");
                }
            }
            for &item_idx in &blk.children {
                render_list_item_ref(
                    blocks,
                    options,
                    refs,
                    footnote_defs,
                    item_idx,
                    *tight,
                    is_live_tail,
                    track_unresolved,
                    html_opts,
                    slugger,
                    fn_tracker.as_deref_mut(),
                    out,
                );
            }
            match *kind {
                ListKind::Bullet => out.push_str("</ul>\n"),
                ListKind::Ordered => out.push_str("</ol>\n"),
            }
        }
        BlockData::ListItem { .. } => {
            render_list_item_ref(
                blocks,
                options,
                refs,
                footnote_defs,
                idx,
                in_tight_list,
                is_live_tail,
                track_unresolved,
                html_opts,
                slugger,
                fn_tracker,
                out,
            );
        }
        BlockData::Table {
            alignments,
            header,
            rows,
        } => {
            if emit_id {
                write_open_tag(out, "table", block_id, is_live_tail, html_opts);
                out.push('\n');
            } else {
                out.push_str("<table>\n");
            }
            out.push_str("<thead>\n");
            render_table_row_ref(
                options,
                refs,
                footnote_defs,
                block_id,
                alignments,
                header,
                true,
                is_live_tail,
                track_unresolved,
                html_opts,
                fn_tracker.as_deref_mut(),
                out,
            );
            out.push_str("</thead>\n");
            if !rows.is_empty() {
                out.push_str("<tbody>\n");
                for row in rows {
                    render_table_row_ref(
                        options,
                        refs,
                        footnote_defs,
                        block_id,
                        alignments,
                        row,
                        false,
                        is_live_tail,
                        track_unresolved,
                        html_opts,
                        fn_tracker.as_deref_mut(),
                        out,
                    );
                }
                out.push_str("</tbody>\n");
            }
            out.push_str("</table>\n");
        }
        BlockData::MathBlock { content, .. } => {
            let trimmed = content.trim();
            #[cfg(feature = "math")]
            if html_opts.render_mathml {
                fastmd_math::tex_to_mathml_into(
                    trimmed,
                    true,
                    html_opts.mathml_aria_label,
                    block_sp,
                    out,
                );
                out.push('\n');
                return;
            }
            out.push_str("<div class=\"fastmd-math\" data-math-style=\"display\"");
            if emit_id {
                out.push_str(" data-fmd-id=\"");
                push_u32(out, block_id.0);
                out.push('"');
            }
            if let Some((s, e)) = block_sp {
                write_sourcepos_attr(out, s, e);
            }
            out.push('>');
            escape_html_text(trimmed, out);
            out.push_str("</div>\n");
        }
        BlockData::SemanticBlock {
            tag_name,
            attrs,
            raw_mode,
            content,
            ..
        } => {
            out.push_str("<div class=\"fastmd-semantic fastmd-semantic-");
            escape_html_text(tag_name, out);
            out.push_str("\" data-tag=\"");
            escape_html_text(tag_name, out);
            out.push('"');
            for (k, v) in attrs {
                out.push_str(" data-attr-");
                escape_html_text(k, out);
                out.push_str("=\"");
                escape_html_text(v, out);
                out.push('"');
            }
            if emit_id {
                out.push_str(" data-fmd-id=\"");
                push_u32(out, block_id.0);
                out.push('"');
            }
            out.push_str(">\n");
            if *raw_mode {
                escape_html_text(content, out);
            } else {
                if !content.is_empty() {
                    let mut sub = parse_document(content, options.clone());
                    let inner = render_engine_to_html(&mut sub, &HtmlRenderOptions::default());
                    out.push_str(&inner);
                }
                for &c in &blk.children {
                    render_block_ref(
                        blocks,
                        options,
                        refs,
                        footnote_defs,
                        c,
                        false,
                        is_live_tail,
                        track_unresolved,
                        html_opts,
                        slugger,
                        fn_tracker.as_deref_mut(),
                        out,
                    );
                }
            }
            out.push_str("</div>\n");
        }
        BlockData::FootnoteDef { label } => {
            if html_opts.gfm_footnotes {
                // Collected into `<section data-footnotes="">` at document end (Issue #3).
                return;
            }
            out.push_str("<div class=\"fastmd-footnote-def\" id=\"fn-");
            escape_html_text(label, out);
            out.push_str("\">\n");
            for &c in &blk.children {
                render_block_ref(
                    blocks,
                    options,
                    refs,
                    footnote_defs,
                    c,
                    false,
                    is_live_tail,
                    track_unresolved,
                    html_opts,
                    slugger,
                    fn_tracker.as_deref_mut(),
                    out,
                );
            }
            out.push_str("</div>\n");
        }
        BlockData::Directive { name, label, attrs } => {
            out.push_str("<div data-directive=\"");
            escape_html_text(name, out);
            out.push_str("\" data-attributes=\"");
            write_json_attrs_html(attrs, out);
            out.push('"');
            if emit_id {
                out.push_str(" data-fmd-id=\"");
                push_u32(out, block_id.0);
                out.push('"');
            }
            if let Some((s, e)) = block_sp {
                write_sourcepos_attr(out, s, e);
            }
            out.push('>');
            if !label.is_empty() {
                render_inline_text_fast(
                    label,
                    options,
                    refs,
                    footnote_defs,
                    block_id,
                    is_live_tail,
                    track_unresolved,
                    html_opts,
                    SourceMap::None,
                    &[],
                    fn_tracker,
                    out,
                );
            }
            out.push_str("</div>\n");
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn render_list_item_ref(
    blocks: &[BlockNode],
    options: &Options,
    refs: &mut RefIndex,
    footnote_defs: &FootnoteDefs,
    item_idx: usize,
    tight: bool,
    is_live_tail: bool,
    track_unresolved: bool,
    html_opts: &HtmlRenderOptions,
    slugger: &mut HeadingSlugger,
    mut fn_tracker: Option<&mut FootnoteTracker>,
    out: &mut String,
) {
    let emit_sp = html_opts.source_positions || options.source_positions;
    let off = html_opts.source_offset;
    let item_sp = emit_sp.then_some((
        blocks[item_idx].source_start.saturating_add(off),
        blocks[item_idx].source_end.saturating_add(off),
    ));
    let (task_checked, task_extra_ws) = match &blocks[item_idx].data {
        BlockData::ListItem {
            task_checked,
            task_extra_ws,
            ..
        } => (*task_checked, task_extra_ws.as_str()),
        _ => (None, ""),
    };
    let children = &blocks[item_idx].children;
    if children.is_empty() {
        out.push_str("<li");
        if let Some((s, e)) = item_sp {
            write_sourcepos_attr(out, s, e);
        }
        out.push_str("></li>\n");
        return;
    }

    let first_is_para = matches!(blocks[children[0]].data, BlockData::Paragraph { .. });
    out.push_str("<li");
    if let Some((s, e)) = item_sp {
        write_sourcepos_attr(out, s, e);
    }
    out.push('>');
    if !tight || !first_is_para {
        out.push('\n');
    }

    for (i, &c_idx) in children.iter().enumerate() {
        let child_is_para = matches!(blocks[c_idx].data, BlockData::Paragraph { .. });
        if i == 0 && task_checked.is_some() {
            let checkbox = if task_checked == Some(true) {
                "<input checked=\"\" disabled=\"\" type=\"checkbox\"> "
            } else {
                "<input disabled=\"\" type=\"checkbox\"> "
            };
            if tight && child_is_para {
                out.push_str(checkbox);
                out.push_str(task_extra_ws);
                render_block_ref(
                    blocks,
                    options,
                    refs,
                    footnote_defs,
                    c_idx,
                    true,
                    is_live_tail,
                    track_unresolved,
                    html_opts,
                    slugger,
                    fn_tracker.as_deref_mut(),
                    out,
                );
            } else if child_is_para {
                out.push_str("<p>");
                out.push_str(checkbox);
                out.push_str(task_extra_ws);
                render_block_ref(
                    blocks,
                    options,
                    refs,
                    footnote_defs,
                    c_idx,
                    true,
                    is_live_tail,
                    track_unresolved,
                    html_opts,
                    slugger,
                    fn_tracker.as_deref_mut(),
                    out,
                );
                out.push_str("</p>\n");
            } else {
                out.push_str(checkbox);
                out.push_str(task_extra_ws);
                render_block_ref(
                    blocks,
                    options,
                    refs,
                    footnote_defs,
                    c_idx,
                    tight,
                    is_live_tail,
                    track_unresolved,
                    html_opts,
                    slugger,
                    fn_tracker.as_deref_mut(),
                    out,
                );
            }
        } else {
            if tight && i > 0 && matches!(blocks[children[i - 1]].data, BlockData::Paragraph { .. })
            {
                out.push('\n');
            }
            render_block_ref(
                blocks,
                options,
                refs,
                footnote_defs,
                c_idx,
                tight && child_is_para,
                is_live_tail,
                track_unresolved,
                html_opts,
                slugger,
                fn_tracker.as_deref_mut(),
                out,
            );
        }
    }

    out.push_str("</li>\n");
}

#[allow(clippy::too_many_arguments)]
fn render_table_row(
    engine: &mut BlockEngine,
    block_id: BlockId,
    alignments: &[Alignment],
    cells: &[String],
    is_header: bool,
    is_live_tail: bool,
    track_unresolved: bool,
    html_opts: &HtmlRenderOptions,
    fn_tracker: Option<&mut FootnoteTracker>,
    out: &mut String,
) {
    render_table_row_ref(
        &engine.options,
        &mut engine.refs,
        &engine.footnote_defs,
        block_id,
        alignments,
        cells,
        is_header,
        is_live_tail,
        track_unresolved,
        html_opts,
        fn_tracker,
        out,
    );
}

#[allow(clippy::too_many_arguments)]
fn render_table_row_ref(
    options: &Options,
    refs: &mut RefIndex,
    footnote_defs: &FootnoteDefs,
    block_id: BlockId,
    alignments: &[Alignment],
    cells: &[String],
    is_header: bool,
    is_live_tail: bool,
    track_unresolved: bool,
    html_opts: &HtmlRenderOptions,
    mut fn_tracker: Option<&mut FootnoteTracker>,
    out: &mut String,
) {
    let tag = if is_header { "th" } else { "td" };
    out.push_str("<tr>\n");
    for (i, cell) in cells.iter().enumerate() {
        out.push('<');
        out.push_str(tag);
        match alignments.get(i).copied().unwrap_or(Alignment::None) {
            Alignment::Left => out.push_str(" align=\"left\""),
            Alignment::Center => out.push_str(" align=\"center\""),
            Alignment::Right => out.push_str(" align=\"right\""),
            Alignment::None => {}
        }
        out.push('>');
        render_inline_text_fast(
            cell,
            options,
            refs,
            footnote_defs,
            block_id,
            is_live_tail,
            track_unresolved,
            html_opts,
            SourceMap::None,
            &[],
            fn_tracker.as_deref_mut(),
            out,
        );
        out.push_str("</");
        out.push_str(tag);
        out.push_str(">\n");
    }
    out.push_str("</tr>\n");
}

#[allow(clippy::too_many_arguments)]
fn render_inlines(
    inlines: &[Inline<'_>],
    options: &Options,
    html_opts: &HtmlRenderOptions,
    source_map: SourceMap<'_>,
    leading_ws: &[String],
    line_idx: &mut usize,
    mut fn_tracker: Option<&mut FootnoteTracker>,
    out: &mut String,
) {
    let emit_sp = html_opts.source_positions || options.source_positions;

    for node in inlines {
        match node {
            Inline::Text(s) => escape_html_text(s, out),
            Inline::SoftBreak => {
                if html_opts.soft_break_as_br {
                    out.push_str("<br />\n");
                } else {
                    out.push('\n');
                }
                *line_idx += 1;
                if options.leading_whitespace && !leading_ws.is_empty() {
                    emit_leading_ws(leading_ws, *line_idx, out);
                }
            }
            Inline::HardBreak => {
                out.push_str("<br />\n");
                *line_idx += 1;
                if options.leading_whitespace && !leading_ws.is_empty() {
                    emit_leading_ws(leading_ws, *line_idx, out);
                }
            }
            Inline::CodeSpan { code, provisional } => {
                if *provisional && html_opts.emit_block_ids {
                    out.push_str("<code data-fmd-provisional=\"true\">");
                } else {
                    out.push_str("<code>");
                }
                escape_html_text(code, out);
                out.push_str("</code>");
            }
            Inline::Emph {
                children,
                provisional,
            } => {
                if *provisional && html_opts.emit_block_ids {
                    out.push_str("<em data-fmd-provisional=\"true\">");
                } else {
                    out.push_str("<em>");
                }
                render_inlines(
                    children,
                    options,
                    html_opts,
                    source_map,
                    leading_ws,
                    line_idx,
                    fn_tracker.as_deref_mut(),
                    out,
                );
                out.push_str("</em>");
            }
            Inline::Strong {
                children,
                provisional,
            } => {
                if *provisional && html_opts.emit_block_ids {
                    out.push_str("<strong data-fmd-provisional=\"true\">");
                } else {
                    out.push_str("<strong>");
                }
                render_inlines(
                    children,
                    options,
                    html_opts,
                    source_map,
                    leading_ws,
                    line_idx,
                    fn_tracker.as_deref_mut(),
                    out,
                );
                out.push_str("</strong>");
            }
            Inline::Strikethrough {
                children,
                provisional,
            } => {
                if *provisional && html_opts.emit_block_ids {
                    out.push_str("<del data-fmd-provisional=\"true\">");
                } else {
                    out.push_str("<del>");
                }
                render_inlines(
                    children,
                    options,
                    html_opts,
                    source_map,
                    leading_ws,
                    line_idx,
                    fn_tracker.as_deref_mut(),
                    out,
                );
                out.push_str("</del>");
            }
            Inline::Link {
                url,
                title,
                children,
                provisional,
                span,
            } => {
                if *provisional {
                    out.push_str("<span class=\"fastmd-link-provisional\" data-fmd-provisional=\"true\">");
                    render_inlines(
                        children,
                        options,
                        html_opts,
                        source_map,
                        leading_ws,
                        line_idx,
                        fn_tracker.as_deref_mut(),
                        out,
                    );
                    out.push_str("</span>");
                    continue;
                }
                let safe_href =
                    if is_safe_url_with_options(url, options.security, options.windows_paths) {
                        let mut encoded = String::with_capacity(url.len());
                        percent_encode_url_with_options(url, options.windows_paths, &mut encoded);
                        encoded
                    } else {
                        String::new()
                    };
                out.push_str("<a href=\"");
                escape_html_text(&safe_href, out);
                out.push('"');
                if let Some(t) = title {
                    out.push_str(" title=\"");
                    escape_html_text(t, out);
                    out.push('"');
                }
                if html_opts.external_link_rel && options.security == SecurityProfile::StrictAi {
                    out.push_str(" rel=\"noopener noreferrer\"");
                }
                if emit_sp {
                    if let Some((s, e)) = span.and_then(|sp| source_map.map(sp)) {
                        write_sourcepos_attr(out, s, e);
                    }
                }
                out.push('>');
                render_inlines(
                    children,
                    options,
                    html_opts,
                    source_map,
                    leading_ws,
                    line_idx,
                    fn_tracker.as_deref_mut(),
                    out,
                );
                out.push_str("</a>");
            }
            Inline::Image {
                url,
                title,
                alt_children,
                provisional,
                span,
            } => {
                let mut alt = String::new();
                extract_plain_text(alt_children, &mut alt);
                if *provisional {
                    out.push_str("<span class=\"fastmd-img-provisional\" data-fmd-provisional=\"true\">");
                    escape_html_text(&alt, out);
                    out.push_str("</span>");
                    continue;
                }
                match evaluate_image_url_with_options(
                    url,
                    options.security,
                    &options.image_policy,
                    options.windows_paths,
                ) {
                    ImageDecision::Allow(final_url) => {
                        let mut encoded = String::with_capacity(final_url.len());
                        percent_encode_url_with_options(
                            &final_url,
                            options.windows_paths,
                            &mut encoded,
                        );
                        out.push_str("<img src=\"");
                        escape_html_text(&encoded, out);
                        out.push_str("\" alt=\"");
                        escape_html_text(&alt, out);
                        out.push('"');
                        if let Some(t) = title {
                            out.push_str(" title=\"");
                            escape_html_text(t, out);
                            out.push('"');
                        }
                        if emit_sp {
                            if let Some((s, e)) = span.and_then(|sp| source_map.map(sp)) {
                                write_sourcepos_attr(out, s, e);
                            }
                        }
                        out.push_str(" />");
                    }
                    ImageDecision::Block => {
                        out.push_str("<span class=\"fastmd-img-blocked\" data-blocked=\"true\">");
                        escape_html_text(&alt, out);
                        out.push_str("</span>");
                    }
                }
            }
            Inline::HtmlInline(raw) => {
                write_raw_html_node(raw, options, html_opts, out);
            }
            Inline::InlineMath {
                tex,
                provisional,
                span,
            } => {
                let mapped_sp = if emit_sp {
                    span.and_then(|sp| source_map.map(sp))
                } else {
                    None
                };
                #[cfg(feature = "math")]
                if html_opts.render_mathml && !provisional {
                    fastmd_math::tex_to_mathml_into(
                        tex,
                        false,
                        html_opts.mathml_aria_label,
                        mapped_sp,
                        out,
                    );
                    continue;
                }
                out.push_str("<span class=\"fastmd-math\" data-math-style=\"inline\"");
                if *provisional {
                    out.push_str(" data-fmd-provisional=\"true\"");
                }
                if let Some((s, e)) = mapped_sp {
                    write_sourcepos_attr(out, s, e);
                }
                out.push('>');
                escape_html_text(tex, out);
                out.push_str("</span>");
            }
            Inline::DisplayMath {
                tex,
                provisional,
                span,
            } => {
                let mapped_sp = if emit_sp {
                    span.and_then(|sp| source_map.map(sp))
                } else {
                    None
                };
                #[cfg(feature = "math")]
                if html_opts.render_mathml && !provisional {
                    fastmd_math::tex_to_mathml_into(
                        tex,
                        true,
                        html_opts.mathml_aria_label,
                        mapped_sp,
                        out,
                    );
                    continue;
                }
                out.push_str("<span class=\"fastmd-math\" data-math-style=\"display\"");
                if *provisional {
                    out.push_str(" data-fmd-provisional=\"true\"");
                }
                if let Some((s, e)) = mapped_sp {
                    write_sourcepos_attr(out, s, e);
                }
                out.push('>');
                escape_html_text(tex, out);
                out.push_str("</span>");
            }
            Inline::FootnoteRef { label } => {
                if html_opts.gfm_footnotes {
                    if let Some(tracker) = fn_tracker.as_deref_mut() {
                        let norm = normalize_label(label);
                        let (num, count) = tracker.cite(&norm);
                        out.push_str("<sup class=\"footnote-ref\"><a href=\"#fn-");
                        push_u32(out, num);
                        out.push_str("\" id=\"fnref-");
                        push_u32(out, num);
                        if count > 1 {
                            out.push('-');
                            push_u32(out, count);
                        }
                        out.push_str("\" data-footnote-ref=\"\">");
                        push_u32(out, num);
                        out.push_str("</a></sup>");
                        continue;
                    }
                }
                out.push_str("<sup class=\"fastmd-footnote-ref\"><a href=\"#fn-");
                escape_html_text(label, out);
                out.push_str("\">");
                escape_html_text(label, out);
                out.push_str("</a></sup>");
            }
            Inline::Citation { text } => {
                out.push_str("<sup class=\"fastmd-citation\" data-citation=\"");
                escape_html_text(text, out);
                out.push_str("\">[");
                escape_html_text(text, out);
                out.push_str("]</sup>");
            }
            Inline::Directive {
                name,
                children,
                attrs,
                span,
            } => {
                out.push_str("<span data-directive=\"");
                escape_html_text(name, out);
                out.push_str("\" data-attributes=\"");
                write_json_attrs_html(attrs, out);
                out.push('"');
                if emit_sp {
                    if let Some((s, e)) = span.and_then(|sp| source_map.map(sp)) {
                        write_sourcepos_attr(out, s, e);
                    }
                }
                out.push('>');
                render_inlines(
                    children,
                    options,
                    html_opts,
                    source_map,
                    leading_ws,
                    line_idx,
                    fn_tracker.as_deref_mut(),
                    out,
                );
                out.push_str("</span>");
            }
        }
    }
}

#[cfg(feature = "highlight")]
fn render_highlighted_line(line: &str, tokens: &[Token], out: &mut String) {
    let mut pos = 0usize;
    for tok in tokens {
        let start = tok.start as usize;
        let end = tok.end as usize;
        if start > pos {
            escape_html_text(&line[pos..start], out);
        }
        if tok.kind == TokenKind::Plain {
            escape_html_text(&line[start..end], out);
        } else {
            out.push_str("<span class=\"fmd-");
            out.push_str(token_css_class(tok.kind));
            out.push_str("\">");
            escape_html_text(&line[start..end], out);
            out.push_str("</span>");
        }
        pos = end;
    }
    if pos < line.len() {
        escape_html_text(&line[pos..], out);
    }
}

#[cfg(feature = "highlight")]
fn token_css_class(kind: TokenKind) -> &'static str {
    match kind {
        TokenKind::Plain => "pl",
        TokenKind::Keyword => "kw",
        TokenKind::ControlFlow => "cf",
        TokenKind::Type => "ty",
        TokenKind::Function => "fn",
        TokenKind::Macro => "mc",
        TokenKind::String => "st",
        TokenKind::Escape => "es",
        TokenKind::Number => "nu",
        TokenKind::Constant => "co",
        TokenKind::Comment => "cm",
        TokenKind::DocComment => "dc",
        TokenKind::Operator => "op",
        TokenKind::Punctuation => "pu",
        TokenKind::Attribute => "at",
        TokenKind::Tag => "tg",
        TokenKind::Property => "pr",
        TokenKind::DiffAdd => "da",
        TokenKind::DiffDel => "dd",
        TokenKind::DiffHeader => "dh",
    }
}
