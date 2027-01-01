#![deny(unsafe_code)]

//! Dual-mode incremental Terminal & TUI renderer for `fastmd`.
//!
//! - **Mode A (`TermDocument`):** Incremental block-cached styled-line buffer for full-screen TUIs
//!   (Ratatui, Crossterm, custom terminals). Sealed scrollback blocks incur 0 CPU cycles on new chunks;
//!   emits exact `TermLinePatch` diffs (`InsertLines` / `ReplaceLines` / `RemoveLines`).
//! - **Mode B (`AnsiStream` / `render_to_ansi`):** Delta-encoded SGR ANSI serializer with
//!   TrueColor / Ansi256 / Ansi16 / Mono degradation, Unicode width wrapping, syntax-highlighted
//!   boxed code blocks, box-drawing GFM tables, colored GitHub Alerts, dimmed `<thinking>` blocks,
//!   OSC-8 hyperlinks, and Unicode math rendering.

use fastmd_core::{
    AlertKind, Alignment, BlockData, BlockDelta, BlockEngine, BlockId, BlockNode, Inline,
    InlineContext, ListKind, Options, RefIndex, StreamSession, extract_plain_text, parse_document,
    parse_inlines,
};
use std::collections::BTreeMap;

#[cfg(feature = "highlight")]
use fastmd_highlight::{DefaultHighlighter, HighlightState, Highlighter, TokenKind};

#[derive(Copy, Clone, Eq, PartialEq, Debug)]
pub enum ColorDepth {
    TrueColor,
    Ansi256,
    Ansi16,
    Mono,
}

#[derive(Copy, Clone, Eq, PartialEq, Default, Debug)]
pub struct Rgb(pub u8, pub u8, pub u8);

#[derive(Copy, Clone, Eq, PartialEq, Default, Debug)]
pub struct TermStyle {
    pub fg: Option<Rgb>,
    pub bg: Option<Rgb>,
    pub bold: bool,
    pub italic: bool,
    pub dim: bool,
    pub underline: bool,
    pub strikethrough: bool,
}

impl TermStyle {
    #[inline]
    pub const fn fg(mut self, r: u8, g: u8, b: u8) -> Self {
        self.fg = Some(Rgb(r, g, b));
        self
    }

    #[inline]
    pub const fn bg(mut self, r: u8, g: u8, b: u8) -> Self {
        self.bg = Some(Rgb(r, g, b));
        self
    }

    #[inline]
    pub const fn bold(mut self) -> Self {
        self.bold = true;
        self
    }

    #[inline]
    pub const fn italic(mut self) -> Self {
        self.italic = true;
        self
    }

    #[inline]
    pub const fn dim(mut self) -> Self {
        self.dim = true;
        self
    }

    #[inline]
    pub const fn underline(mut self) -> Self {
        self.underline = true;
        self
    }

    #[inline]
    pub const fn strike(mut self) -> Self {
        self.strikethrough = true;
        self
    }
}

#[derive(Clone, Eq, PartialEq, Debug)]
pub struct StyledSpan {
    pub text: String,
    pub style: TermStyle,
    pub link_url: Option<String>,
}

#[derive(Clone, Eq, PartialEq, Default, Debug)]
pub struct StyledLine {
    pub spans: Vec<StyledSpan>,
}

impl StyledLine {
    pub fn new() -> Self {
        Self { spans: Vec::new() }
    }

    pub fn push(&mut self, text: impl Into<String>, style: TermStyle, link_url: Option<String>) {
        let t = text.into();
        if t.is_empty() {
            return;
        }
        if let Some(last) = self.spans.last_mut() {
            if last.style == style && last.link_url == link_url {
                last.text.push_str(&t);
                return;
            }
        }
        self.spans.push(StyledSpan {
            text: t,
            style,
            link_url,
        });
    }

    pub fn display_width(&self) -> usize {
        self.spans.iter().map(|s| str_width(&s.text)).sum()
    }
}

#[derive(Clone, Debug)]
pub struct TermTheme {
    pub heading: [TermStyle; 6],
    pub code_inline: TermStyle,
    pub code_border: TermStyle,
    pub code_header: TermStyle,
    pub quote_bar: TermStyle,
    pub quote_text: TermStyle,
    pub link: TermStyle,
    pub table_border: TermStyle,
    pub table_header: TermStyle,
    pub math: TermStyle,
    pub semantic_border: TermStyle,
    pub semantic_text: TermStyle,
    pub rule: TermStyle,
    pub citation: TermStyle,
    pub color_depth: ColorDepth,
    pub osc8_links: bool,
}

impl Default for TermTheme {
    fn default() -> Self {
        Self::dark()
    }
}

impl TermTheme {
    pub fn dark() -> Self {
        Self {
            heading: [
                TermStyle::default().fg(125, 207, 255).bold().underline(),
                TermStyle::default().fg(122, 162, 247).bold(),
                TermStyle::default().fg(187, 154, 247).bold(),
                TermStyle::default().fg(158, 206, 106).bold(),
                TermStyle::default().fg(224, 175, 104).bold(),
                TermStyle::default().fg(169, 177, 214).bold(),
            ],
            code_inline: TermStyle::default().fg(255, 158, 100).bg(36, 40, 59),
            code_border: TermStyle::default().fg(86, 95, 137),
            code_header: TermStyle::default().fg(122, 162, 247).bold(),
            quote_bar: TermStyle::default().fg(122, 162, 247),
            quote_text: TermStyle::default().fg(169, 177, 214).italic(),
            link: TermStyle::default().fg(125, 207, 255).underline(),
            table_border: TermStyle::default().fg(86, 95, 137),
            table_header: TermStyle::default().fg(192, 202, 245).bold(),
            math: TermStyle::default().fg(115, 218, 202).italic(),
            semantic_border: TermStyle::default().fg(86, 95, 137).dim(),
            semantic_text: TermStyle::default().fg(140, 148, 180).dim().italic(),
            rule: TermStyle::default().fg(86, 95, 137),
            citation: TermStyle::default().fg(187, 154, 247).bold(),
            color_depth: ColorDepth::TrueColor,
            osc8_links: true,
        }
    }

    pub fn mono() -> Self {
        let mut t = Self::dark();
        t.color_depth = ColorDepth::Mono;
        t.osc8_links = false;
        t
    }
}

/// Incremental line-level patch emitted by `TermDocument` for full-screen TUIs.
#[derive(Clone, Eq, PartialEq, Debug)]
pub enum TermLinePatch {
    InsertLines {
        at_row: usize,
        lines: Vec<StyledLine>,
    },
    ReplaceLines {
        at_row: usize,
        old_count: usize,
        lines: Vec<StyledLine>,
    },
    RemoveLines {
        at_row: usize,
        count: usize,
    },
}

struct CachedBlock {
    arena_idx: usize,
    revision: u32,
    width: usize,
    lines: Vec<StyledLine>,
}

/// Mode A: Incremental block-cached TUI document engine.
///
/// Sealed scrollback blocks are cached per `(BlockId, revision, width)` so streaming
/// chunks only re-wrap and re-style the active dirty block(s).
pub struct TermDocument {
    pub stream: StreamSession,
    pub theme: TermTheme,
    width: usize,
    order: Vec<BlockId>,
    cache: BTreeMap<BlockId, CachedBlock>,
    id_to_idx: BTreeMap<BlockId, usize>,
    provisional_tail_id: Option<BlockId>,
}

impl TermDocument {
    pub fn new(options: Options, width: usize, theme: TermTheme) -> Self {
        Self {
            stream: StreamSession::new(options),
            theme,
            width: width.max(20),
            order: Vec::new(),
            cache: BTreeMap::new(),
            id_to_idx: BTreeMap::new(),
            provisional_tail_id: None,
        }
    }

    #[inline]
    pub fn width(&self) -> usize {
        self.width
    }

    /// Reflow all cached blocks on terminal resize without re-parsing Markdown.
    pub fn set_width(&mut self, new_width: usize) -> Vec<TermLinePatch> {
        let w = new_width.max(20);
        if w == self.width {
            return Vec::new();
        }
        self.width = w;
        let old_total: usize = self.total_lines();
        let mut all_lines = Vec::new();
        let ids = self.order.clone();
        for id in ids {
            if let Some(&idx) = self.id_to_idx.get(&id) {
                let is_open = self.stream.engine.blocks[idx].open;
                let lines = render_block_to_lines(
                    &mut self.stream.engine,
                    idx,
                    self.width,
                    &self.theme,
                    is_open,
                );
                let rev = self.stream.engine.blocks[idx].revision;
                all_lines.extend(lines.iter().cloned());
                self.cache.insert(
                    id,
                    CachedBlock {
                        arena_idx: idx,
                        revision: rev,
                        width: self.width,
                        lines,
                    },
                );
            }
        }
        vec![TermLinePatch::ReplaceLines {
            at_row: 0,
            old_count: old_total,
            lines: all_lines,
        }]
    }

    pub fn push(&mut self, chunk: &[u8]) -> Vec<TermLinePatch> {
        let deltas = self.stream.push(chunk);
        let mut patches = Vec::new();
        self.apply_deltas(&deltas, &mut patches);
        self.update_partial_preview(&mut patches);
        patches
    }

    pub fn push_str(&mut self, chunk: &str) -> Vec<TermLinePatch> {
        self.push(chunk.as_bytes())
    }

    pub fn finish(&mut self) -> Vec<TermLinePatch> {
        let mut patches = Vec::new();
        if let Some(tid) = self.provisional_tail_id.take() {
            self.remove_block_entry(tid, &mut patches);
        }
        let deltas = self.stream.finish();
        self.apply_deltas(&deltas, &mut patches);
        patches
    }

    pub fn total_lines(&self) -> usize {
        self.order
            .iter()
            .filter_map(|id| self.cache.get(id))
            .map(|c| c.lines.len())
            .sum()
    }

    /// Iterate all rendered `StyledLine`s across the document (for full viewport draws).
    pub fn all_lines(&self) -> Vec<&StyledLine> {
        let mut out = Vec::with_capacity(self.total_lines());
        for id in &self.order {
            if let Some(cb) = self.cache.get(id) {
                out.extend(cb.lines.iter());
            }
        }
        out
    }

    /// Render the full cached document into an ANSI string using delta-encoded SGR.
    pub fn to_ansi_string(&self) -> String {
        let mut out = String::new();
        for line in self.all_lines() {
            serialize_line_ansi(line, &self.theme, &mut out);
            out.push('\n');
        }
        out
    }

    fn row_offset_of(&self, target: BlockId) -> usize {
        let mut row = 0;
        for &id in &self.order {
            if id == target {
                break;
            }
            if let Some(cb) = self.cache.get(&id) {
                row += cb.lines.len();
            }
        }
        row
    }

    fn remove_block_entry(&mut self, id: BlockId, patches: &mut Vec<TermLinePatch>) {
        if let Some(pos) = self.order.iter().position(|&x| x == id) {
            let row = self.row_offset_of(id);
            self.order.remove(pos);
            if let Some(old) = self.cache.remove(&id) {
                if !old.lines.is_empty() {
                    patches.push(TermLinePatch::RemoveLines {
                        at_row: row,
                        count: old.lines.len(),
                    });
                }
            }
        }
        self.id_to_idx.remove(&id);
    }

    fn upsert_block_lines(
        &mut self,
        id: BlockId,
        arena_idx: usize,
        revision: u32,
        lines: Vec<StyledLine>,
        patches: &mut Vec<TermLinePatch>,
    ) {
        if let Some(existing) = self.cache.get(&id) {
            let row = self.row_offset_of(id);
            let old_count = existing.lines.len();
            patches.push(TermLinePatch::ReplaceLines {
                at_row: row,
                old_count,
                lines: lines.clone(),
            });
            self.cache.insert(
                id,
                CachedBlock {
                    arena_idx,
                    revision,
                    width: self.width,
                    lines,
                },
            );
        } else {
            let row = self.total_lines();
            self.order.push(id);
            patches.push(TermLinePatch::InsertLines {
                at_row: row,
                lines: lines.clone(),
            });
            self.cache.insert(
                id,
                CachedBlock {
                    arena_idx,
                    revision,
                    width: self.width,
                    lines,
                },
            );
        }
    }

    fn apply_deltas(&mut self, deltas: &[BlockDelta], patches: &mut Vec<TermLinePatch>) {
        if deltas.is_empty() {
            return;
        }
        if let Some(tid) = self.provisional_tail_id.take() {
            self.remove_block_entry(tid, patches);
        }

        let mut dirty: Vec<usize> = Vec::new();
        for d in deltas {
            match *d {
                BlockDelta::Created(idx)
                | BlockDelta::Modified(idx)
                | BlockDelta::Sealed(idx)
                | BlockDelta::CodeLineAppended { top_idx: idx, .. }
                | BlockDelta::TableRowAppended { top_idx: idx, .. } => {
                    if !dirty.contains(&idx) {
                        dirty.push(idx);
                    }
                }
                BlockDelta::Removed(idx) => {
                    let id = self.stream.engine.blocks[idx].stable_id;
                    dirty.retain(|&x| x != idx);
                    self.remove_block_entry(id, patches);
                }
                BlockDelta::InvalidatedByRef(bid) => {
                    if let Some(&idx) = self.id_to_idx.get(&bid) {
                        if !dirty.contains(&idx) {
                            dirty.push(idx);
                        }
                    }
                }
            }
        }

        for idx in dirty {
            let id = self.stream.engine.blocks[idx].stable_id;
            let rev = self.stream.engine.blocks[idx].revision;
            let is_open = self.stream.engine.blocks[idx].open;
            self.id_to_idx.insert(id, idx);

            // Skip re-rendering if cached revision + width already match and block isn't transitioning state
            if let Some(c) = self.cache.get(&id) {
                if c.arena_idx == idx && c.revision == rev && c.width == self.width && !is_open {
                    continue;
                }
            }

            let lines = render_block_to_lines(
                &mut self.stream.engine,
                idx,
                self.width,
                &self.theme,
                is_open,
            );
            self.upsert_block_lines(id, idx, rev, lines, patches);
        }
    }

    fn update_partial_preview(&mut self, patches: &mut Vec<TermLinePatch>) {
        let partial = self.stream.partial_line();
        if partial.is_empty() || self.stream.engine.finished {
            if let Some(tid) = self.provisional_tail_id.take() {
                self.remove_block_entry(tid, patches);
            }
            return;
        }
        let synth_id = BlockId(u32::MAX);
        let partial_owned = String::from(partial);
        let mut ctx = InlineContext {
            options: &self.stream.engine.options,
            refs: &mut self.stream.engine.refs,
            footnote_defs: &self.stream.engine.footnote_defs,
            block_id: synth_id,
            is_live_tail: true,
            track_unresolved: false,
        };
        let inlines = parse_inlines(&partial_owned, &mut ctx);
        let mut spans = Vec::new();
        flatten_inlines(&inlines, TermStyle::default(), None, &self.theme, &mut spans);
        let lines = wrap_spans(&spans, self.width, "", "", TermStyle::default());
        self.provisional_tail_id = Some(synth_id);
        self.upsert_block_lines(synth_id, usize::MAX, 0, lines, patches);
    }
}

/// One-shot convenience renderer from Markdown to ANSI string.
pub fn render_to_ansi(input: &str, options: &Options, width: usize, theme: &TermTheme) -> String {
    let mut engine = parse_document(input, options.clone());
    let mut out = String::with_capacity(input.len() * 2);
    let top = engine.blocks[0].children.clone();
    for idx in top {
        let lines = render_block_to_lines(&mut engine, idx, width.max(20), theme, false);
        for line in &lines {
            serialize_line_ansi(line, theme, &mut out);
            out.push('\n');
        }
    }
    out
}

/// Delta-encoded SGR ANSI serializer for a single `StyledLine`.
pub fn serialize_line_ansi(line: &StyledLine, theme: &TermTheme, out: &mut String) {
    let mut active = TermStyle::default();
    let mut active_link: Option<&str> = None;

    for span in &line.spans {
        let want_link = if theme.osc8_links {
            span.link_url.as_deref()
        } else {
            None
        };
        if active_link != want_link {
            if active_link.is_some() {
                out.push_str("\x1b]8;;\x1b\\");
            }
            if let Some(url) = want_link {
                out.push_str("\x1b]8;;");
                out.push_str(url);
                out.push_str("\x1b\\");
            }
            active_link = want_link;
        }

        if theme.color_depth != ColorDepth::Mono && span.style != active {
            emit_style_transition(active, span.style, theme.color_depth, out);
            active = span.style;
        }

        out.push_str(&span.text);
    }

    if active_link.is_some() {
        out.push_str("\x1b]8;;\x1b\\");
    }
    if theme.color_depth != ColorDepth::Mono && active != TermStyle::default() {
        out.push_str("\x1b[0m");
    }
}

fn emit_style_transition(prev: TermStyle, next: TermStyle, depth: ColorDepth, out: &mut String) {
    // If any attribute turned off or color reset needed, reset cleanly and apply `next`
    let needs_reset = (prev.bold && !next.bold)
        || (prev.italic && !next.italic)
        || (prev.dim && !next.dim)
        || (prev.underline && !next.underline)
        || (prev.strikethrough && !next.strikethrough)
        || (prev.fg.is_some() && next.fg.is_none())
        || (prev.bg.is_some() && next.bg.is_none());

    out.push_str("\x1b[");
    let mut first = true;
    if needs_reset {
        out.push('0');
        first = false;
    }

    let mut sep = |buf: &mut String| {
        if !first {
            buf.push(';');
        }
        first = false;
    };

    if next.bold && (needs_reset || !prev.bold) {
        sep(out);
        out.push('1');
    }
    if next.dim && (needs_reset || !prev.dim) {
        sep(out);
        out.push('2');
    }
    if next.italic && (needs_reset || !prev.italic) {
        sep(out);
        out.push('3');
    }
    if next.underline && (needs_reset || !prev.underline) {
        sep(out);
        out.push('4');
    }
    if next.strikethrough && (needs_reset || !prev.strikethrough) {
        sep(out);
        out.push('9');
    }
    if let Some(rgb) = next.fg {
        if needs_reset || prev.fg != Some(rgb) {
            sep(out);
            write_color_code(rgb, false, depth, out);
        }
    }
    if let Some(rgb) = next.bg {
        if needs_reset || prev.bg != Some(rgb) {
            sep(out);
            write_color_code(rgb, true, depth, out);
        }
    }
    out.push('m');
}

fn write_color_code(rgb: Rgb, is_bg: bool, depth: ColorDepth, out: &mut String) {
    match depth {
        ColorDepth::TrueColor => {
            let prefix = if is_bg { "48;2;" } else { "38;2;" };
            out.push_str(&format!("{prefix}{};{};{}", rgb.0, rgb.1, rgb.2));
        }
        ColorDepth::Ansi256 => {
            let idx = rgb_to_ansi256(rgb);
            let prefix = if is_bg { "48;5;" } else { "38;5;" };
            out.push_str(&format!("{prefix}{idx}"));
        }
        ColorDepth::Ansi16 => {
            let code = rgb_to_ansi16(rgb, is_bg);
            out.push_str(&format!("{code}"));
        }
        ColorDepth::Mono => {}
    }
}

fn rgb_to_ansi256(rgb: Rgb) -> u8 {
    let r = (rgb.0 as u16 * 5 / 255) as u8;
    let g = (rgb.1 as u16 * 5 / 255) as u8;
    let b = (rgb.2 as u16 * 5 / 255) as u8;
    16 + 36 * r + 6 * g + b
}

fn rgb_to_ansi16(rgb: Rgb, is_bg: bool) -> u8 {
    let base = if is_bg { 40 } else { 30 };
    let r = rgb.0 > 127;
    let g = rgb.1 > 127;
    let b = rgb.2 > 127;
    base + (u8::from(r)) + (u8::from(g) << 1) + (u8::from(b) << 2)
}

// ============================================================================
// Block -> StyledLine Layout Engine
// ============================================================================

fn render_block_to_lines(
    engine: &mut BlockEngine,
    idx: usize,
    width: usize,
    theme: &TermTheme,
    is_live_tail: bool,
) -> Vec<StyledLine> {
    let mut lines = Vec::new();
    let blocks = &engine.blocks;
    let options = &engine.options;
    let refs = &mut engine.refs;
    let footnote_defs = &engine.footnote_defs;
    render_block_inner(
        blocks,
        options,
        refs,
        footnote_defs,
        idx,
        width,
        theme,
        is_live_tail,
        &mut lines,
    );
    // Add blank separator line between top-level blocks
    if !lines.is_empty() {
        lines.push(StyledLine::new());
    }
    lines
}

#[allow(clippy::too_many_arguments)]
fn render_block_inner(
    blocks: &[BlockNode],
    options: &Options,
    refs: &mut RefIndex,
    footnote_defs: &BTreeMap<String, usize>,
    idx: usize,
    width: usize,
    theme: &TermTheme,
    is_live_tail: bool,
    out: &mut Vec<StyledLine>,
) {
    let blk = &blocks[idx];
    let block_id = blk.stable_id;

    match &blk.data {
        BlockData::Document => {
            for &c in &blk.children {
                render_block_inner(
                    blocks,
                    options,
                    refs,
                    footnote_defs,
                    c,
                    width,
                    theme,
                    is_live_tail,
                    out,
                );
            }
        }
        BlockData::Heading { level, content, .. } => {
            let mut ctx = InlineContext {
                options,
                refs,
                footnote_defs,
                block_id,
                is_live_tail,
                track_unresolved: false,
            };
            let inlines = parse_inlines(content, &mut ctx);
            let hstyle = theme.heading[(*level as usize).saturating_sub(1).min(5)];
            let mut spans = Vec::new();
            flatten_inlines(&inlines, hstyle, None, theme, &mut spans);
            let wrapped = wrap_spans(&spans, width, "", "", hstyle);
            out.extend(wrapped);
            if *level == 1 {
                let mut rule = StyledLine::new();
                rule.push("─".repeat(width.min(60)), theme.rule, None);
                out.push(rule);
            }
        }
        BlockData::Paragraph { content, .. } => {
            let mut ctx = InlineContext {
                options,
                refs,
                footnote_defs,
                block_id,
                is_live_tail,
                track_unresolved: false,
            };
            let inlines = parse_inlines(content, &mut ctx);
            let mut spans = Vec::new();
            flatten_inlines(&inlines, TermStyle::default(), None, theme, &mut spans);
            out.extend(wrap_spans(&spans, width, "", "", TermStyle::default()));
        }
        BlockData::ThematicBreak => {
            let mut l = StyledLine::new();
            l.push("─".repeat(width), theme.rule, None);
            out.push(l);
        }
        BlockData::FencedCode {
            lang,
            title,
            content,
            ..
        } => {
            let inner_w = width.saturating_sub(4).max(12);
            let label = match (title, lang.is_empty()) {
                (Some(t), false) => format!(" {lang} · {t} "),
                (Some(t), true) => format!(" {t} "),
                (None, false) => format!(" {lang} "),
                (None, true) => String::new(),
            };
            let top_fill = inner_w.saturating_sub(str_width(&label) + 1);
            let mut top = StyledLine::new();
            top.push("╭─", theme.code_border, None);
            if !label.is_empty() {
                top.push(label, theme.code_header, None);
            }
            top.push("─".repeat(top_fill), theme.code_border, None);
            top.push("─╮", theme.code_border, None);
            out.push(top);

            #[cfg(feature = "highlight")]
            {
                let hl = DefaultHighlighter::new();
                let lid = hl.resolve_lang(lang);
                let mut state = HighlightState::default();
                let mut toks = Vec::new();
                for raw_line in content.lines() {
                    state = hl.tokenize_line(lid, state, raw_line, &mut toks);
                    let mut sl = StyledLine::new();
                    sl.push("│ ", theme.code_border, None);
                    let mut used = 0usize;
                    let mut pos = 0usize;
                    for tok in &toks {
                        let s = tok.start as usize;
                        let e = tok.end as usize;
                        if s > pos {
                            let seg = &raw_line[pos..s];
                            used += str_width(seg);
                            sl.push(seg, TermStyle::default(), None);
                        }
                        let seg = &raw_line[s..e];
                        used += str_width(seg);
                        sl.push(seg, token_term_style(tok.kind), None);
                        pos = e;
                    }
                    if pos < raw_line.len() {
                        let seg = &raw_line[pos..];
                        used += str_width(seg);
                        sl.push(seg, TermStyle::default(), None);
                    }
                    if used < inner_w {
                        sl.push(" ".repeat(inner_w - used), TermStyle::default(), None);
                    }
                    sl.push(" │", theme.code_border, None);
                    out.push(sl);
                }
            }
            #[cfg(not(feature = "highlight"))]
            {
                for raw_line in content.lines() {
                    let mut sl = StyledLine::new();
                    sl.push("│ ", theme.code_border, None);
                    sl.push(raw_line, TermStyle::default(), None);
                    let used = str_width(raw_line);
                    if used < inner_w {
                        sl.push(" ".repeat(inner_w - used), TermStyle::default(), None);
                    }
                    sl.push(" │", theme.code_border, None);
                    out.push(sl);
                }
            }

            let mut bot = StyledLine::new();
            bot.push("╰", theme.code_border, None);
            bot.push("─".repeat(inner_w + 2), theme.code_border, None);
            bot.push("╯", theme.code_border, None);
            out.push(bot);
        }
        BlockData::IndentedCode { content } => {
            for raw_line in content.lines() {
                let mut sl = StyledLine::new();
                sl.push("    ", TermStyle::default(), None);
                sl.push(raw_line, theme.code_inline, None);
                out.push(sl);
            }
        }
        BlockData::BlockQuote => {
            let mut inner = Vec::new();
            for &c in &blk.children {
                render_block_inner(
                    blocks,
                    options,
                    refs,
                    footnote_defs,
                    c,
                    width.saturating_sub(3).max(10),
                    theme,
                    is_live_tail,
                    &mut inner,
                );
            }
            for mut line in inner {
                let mut prefixed = StyledLine::new();
                prefixed.push("┃ ", theme.quote_bar, None);
                for mut sp in line.spans.drain(..) {
                    if sp.style == TermStyle::default() {
                        sp.style = theme.quote_text;
                    }
                    prefixed.push(sp.text, sp.style, sp.link_url);
                }
                out.push(prefixed);
            }
        }
        BlockData::Alert { kind } => {
            let (icon, label, color) = match *kind {
                AlertKind::Note => ("ℹ", "NOTE", Rgb(122, 162, 247)),
                AlertKind::Tip => ("💡", "TIP", Rgb(158, 206, 106)),
                AlertKind::Important => ("❗", "IMPORTANT", Rgb(187, 154, 247)),
                AlertKind::Warning => ("⚠", "WARNING", Rgb(224, 175, 104)),
                AlertKind::Caution => ("🛑", "CAUTION", Rgb(247, 118, 142)),
            };
            let bar = TermStyle::default().fg(color.0, color.1, color.2).bold();
            let mut hdr = StyledLine::new();
            hdr.push("┃ ", bar, None);
            hdr.push(format!("{icon} {label}"), bar, None);
            out.push(hdr);

            let mut inner = Vec::new();
            for &c in &blk.children {
                render_block_inner(
                    blocks,
                    options,
                    refs,
                    footnote_defs,
                    c,
                    width.saturating_sub(3).max(10),
                    theme,
                    is_live_tail,
                    &mut inner,
                );
            }
            for line in inner {
                let mut prefixed = StyledLine::new();
                prefixed.push("┃ ", bar, None);
                for sp in line.spans {
                    prefixed.push(sp.text, sp.style, sp.link_url);
                }
                out.push(prefixed);
            }
        }
        BlockData::List { kind, start, .. } => {
            for (i, &item_idx) in blk.children.iter().enumerate() {
                let task = match &blocks[item_idx].data {
                    BlockData::ListItem { task_checked, .. } => *task_checked,
                    _ => None,
                };
                let bullet = match (*kind, task) {
                    (_, Some(true)) => String::from("☑ "),
                    (_, Some(false)) => String::from("☐ "),
                    (ListKind::Bullet, None) => String::from("• "),
                    (ListKind::Ordered, None) => format!("{}. ", *start as usize + i),
                };
                let pad = " ".repeat(str_width(&bullet));
                let mut item_lines = Vec::new();
                for &c in &blocks[item_idx].children {
                    render_block_inner(
                        blocks,
                        options,
                        refs,
                        footnote_defs,
                        c,
                        width.saturating_sub(str_width(&bullet)).max(10),
                        theme,
                        is_live_tail,
                        &mut item_lines,
                    );
                }
                for (li, line) in item_lines.into_iter().enumerate() {
                    let mut prefixed = StyledLine::new();
                    if li == 0 {
                        prefixed.push(bullet.clone(), theme.quote_bar, None);
                    } else {
                        prefixed.push(pad.clone(), TermStyle::default(), None);
                    }
                    for sp in line.spans {
                        prefixed.push(sp.text, sp.style, sp.link_url);
                    }
                    out.push(prefixed);
                }
            }
        }
        BlockData::ListItem { .. } => {
            for &c in &blk.children {
                render_block_inner(
                    blocks,
                    options,
                    refs,
                    footnote_defs,
                    c,
                    width,
                    theme,
                    is_live_tail,
                    out,
                );
            }
        }
        BlockData::Table {
            alignments,
            header,
            rows,
        } => {
            render_term_table(
                options,
                refs,
                footnote_defs,
                block_id,
                alignments,
                header,
                rows,
                width,
                theme,
                out,
            );
        }
        BlockData::MathBlock { content, .. } => {
            #[cfg(feature = "math")]
            let rendered = fastmd_math::tex_to_unicode(content.trim());
            #[cfg(not(feature = "math"))]
            let rendered = String::from(content.trim());
            let mut l = StyledLine::new();
            l.push("  ", TermStyle::default(), None);
            l.push(rendered, theme.math, None);
            out.push(l);
        }
        BlockData::SemanticBlock {
            tag_name,
            raw_mode,
            content,
            ..
        } => {
            let mut hdr = StyledLine::new();
            hdr.push(format!("┌─ {tag_name} "), theme.semantic_border, None);
            out.push(hdr);
            if *raw_mode {
                for line in content.lines() {
                    let mut l = StyledLine::new();
                    l.push("│ ", theme.semantic_border, None);
                    l.push(line, theme.semantic_text, None);
                    out.push(l);
                }
            } else {
                let mut inner = Vec::new();
                for &c in &blk.children {
                    render_block_inner(
                        blocks,
                        options,
                        refs,
                        footnote_defs,
                        c,
                        width.saturating_sub(3).max(10),
                        theme,
                        is_live_tail,
                        &mut inner,
                    );
                }
                for line in inner {
                    let mut prefixed = StyledLine::new();
                    prefixed.push("│ ", theme.semantic_border, None);
                    for mut sp in line.spans {
                        if sp.style == TermStyle::default() {
                            sp.style = theme.semantic_text;
                        }
                        prefixed.push(sp.text, sp.style, sp.link_url);
                    }
                    out.push(prefixed);
                }
            }
            let mut bot = StyledLine::new();
            bot.push("└──────", theme.semantic_border, None);
            out.push(bot);
        }
        BlockData::HtmlBlock { content, .. } => {
            for l in content.lines() {
                let mut sl = StyledLine::new();
                sl.push(l, TermStyle::default().dim(), None);
                out.push(sl);
            }
        }
        BlockData::FootnoteDef { label } => {
            let mut hdr = StyledLine::new();
            hdr.push(format!("[^{label}]: "), theme.citation, None);
            out.push(hdr);
            for &c in &blk.children {
                render_block_inner(
                    blocks,
                    options,
                    refs,
                    footnote_defs,
                    c,
                    width.saturating_sub(2).max(10),
                    theme,
                    is_live_tail,
                    out,
                );
            }
        }
        BlockData::Directive { name, label, .. } => {
            let mut l = StyledLine::new();
            l.push(format!("::{name}"), theme.citation, None);
            if !label.is_empty() {
                l.push(format!(" {label}"), TermStyle::default(), None);
            }
            out.push(l);
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn render_term_table(
    options: &Options,
    refs: &mut RefIndex,
    footnote_defs: &BTreeMap<String, usize>,
    block_id: BlockId,
    alignments: &[Alignment],
    header: &[String],
    rows: &[Vec<String>],
    max_width: usize,
    theme: &TermTheme,
    out: &mut Vec<StyledLine>,
) {
    let cols = alignments.len().max(1);
    let mut plain_header = Vec::with_capacity(cols);
    let mut col_w = vec![3usize; cols];

    for (i, cell) in header.iter().enumerate().take(cols) {
        let mut ctx = InlineContext {
            options,
            refs,
            footnote_defs,
            block_id,
            is_live_tail: false,
            track_unresolved: false,
        };
        let inlines = parse_inlines(cell, &mut ctx);
        let mut txt = String::new();
        extract_plain_text(&inlines, &mut txt);
        col_w[i] = col_w[i].max(str_width(&txt));
        plain_header.push(txt);
    }

    let mut plain_rows = Vec::with_capacity(rows.len());
    for row in rows {
        let mut prow = Vec::with_capacity(cols);
        for (i, cell) in row.iter().enumerate().take(cols) {
            let mut ctx = InlineContext {
                options,
                refs,
                footnote_defs,
                block_id,
                is_live_tail: false,
                track_unresolved: false,
            };
            let inlines = parse_inlines(cell, &mut ctx);
            let mut txt = String::new();
            extract_plain_text(&inlines, &mut txt);
            col_w[i] = col_w[i].max(str_width(&txt));
            prow.push(txt);
        }
        while prow.len() < cols {
            prow.push(String::new());
        }
        plain_rows.push(prow);
    }

    // Clamp total table width proportionally if wider than viewport
    let overhead = cols * 3 + 1;
    let total_w: usize = col_w.iter().sum::<usize>() + overhead;
    if total_w > max_width && max_width > overhead + cols {
        let avail = max_width - overhead;
        let sum: usize = col_w.iter().sum::<usize>().max(1);
        for w in &mut col_w {
            *w = ((*w * avail) / sum).max(3);
        }
    }

    let draw_border = |left: &str, mid: &str, right: &str| {
        let mut l = StyledLine::new();
        let mut s = String::from(left);
        for (i, &w) in col_w.iter().enumerate() {
            if i > 0 {
                s.push_str(mid);
            }
            s.push_str(&"─".repeat(w + 2));
        }
        s.push_str(right);
        l.push(s, theme.table_border, None);
        l
    };

    let draw_row = |cells: &[String], style: TermStyle| {
        let mut l = StyledLine::new();
        l.push("│", theme.table_border, None);
        for (i, cell) in cells.iter().enumerate().take(cols) {
            let w = col_w[i];
            let cw = str_width(cell);
            let pad = w.saturating_sub(cw);
            let align = alignments.get(i).copied().unwrap_or(Alignment::None);
            let (lpad, rpad) = match align {
                Alignment::Right => (pad, 0),
                Alignment::Center => (pad / 2, pad - pad / 2),
                Alignment::Left | Alignment::None => (0, pad),
            };
            l.push(" ", TermStyle::default(), None);
            if lpad > 0 {
                l.push(" ".repeat(lpad), style, None);
            }
            l.push(truncate_width(cell, w), style, None);
            if rpad > 0 {
                l.push(" ".repeat(rpad), style, None);
            }
            l.push(" ", TermStyle::default(), None);
            l.push("│", theme.table_border, None);
        }
        l
    };

    out.push(draw_border("┌", "┬", "┐"));
    out.push(draw_row(&plain_header, theme.table_header));
    if !plain_rows.is_empty() {
        out.push(draw_border("├", "┼", "┤"));
        for row in &plain_rows {
            out.push(draw_row(row, TermStyle::default()));
        }
    }
    out.push(draw_border("└", "┴", "┘"));
}

fn flatten_inlines(
    inlines: &[Inline<'_>],
    style: TermStyle,
    link: Option<&str>,
    theme: &TermTheme,
    out: &mut Vec<StyledSpan>,
) {
    for node in inlines {
        match node {
            Inline::Text(s) => out.push(StyledSpan {
                text: String::from(s.as_ref()),
                style,
                link_url: link.map(String::from),
            }),
            Inline::SoftBreak => out.push(StyledSpan {
                text: String::from(" "),
                style,
                link_url: link.map(String::from),
            }),
            Inline::HardBreak => out.push(StyledSpan {
                text: String::from("\n"),
                style,
                link_url: None,
            }),
            Inline::CodeSpan { code, .. } => out.push(StyledSpan {
                text: format!(" {code} "),
                style: theme.code_inline,
                link_url: link.map(String::from),
            }),
            Inline::Emph { children, .. } => {
                let mut s = style;
                s.italic = true;
                flatten_inlines(children, s, link, theme, out);
            }
            Inline::Strong { children, .. } => {
                let mut s = style;
                s.bold = true;
                flatten_inlines(children, s, link, theme, out);
            }
            Inline::Strikethrough { children, .. } => {
                let mut s = style;
                s.strikethrough = true;
                flatten_inlines(children, s, link, theme, out);
            }
            Inline::Link {
                url,
                children,
                provisional,
                ..
            } => {
                let l = if *provisional || url.is_empty() {
                    None
                } else {
                    Some(url.as_ref())
                };
                flatten_inlines(children, theme.link, l, theme, out);
            }
            Inline::Image { alt_children, .. } => {
                let mut alt = String::new();
                extract_plain_text(alt_children, &mut alt);
                out.push(StyledSpan {
                    text: format!("[image: {alt}]"),
                    style: theme.link,
                    link_url: None,
                });
            }
            Inline::InlineMath { tex, .. } | Inline::DisplayMath { tex, .. } => {
                #[cfg(feature = "math")]
                let txt = fastmd_math::tex_to_unicode(tex);
                #[cfg(not(feature = "math"))]
                let txt = String::from(*tex);
                out.push(StyledSpan {
                    text: txt,
                    style: theme.math,
                    link_url: None,
                });
            }
            Inline::Citation { text } => out.push(StyledSpan {
                text: format!("[{text}]"),
                style: theme.citation,
                link_url: None,
            }),
            Inline::FootnoteRef { label } => out.push(StyledSpan {
                text: format!("[^{label}]"),
                style: theme.citation,
                link_url: None,
            }),
            Inline::Directive { name, children, .. } => {
                if children.is_empty() {
                    out.push(StyledSpan {
                        text: format!(":{name}"),
                        style: theme.citation,
                        link_url: None,
                    });
                } else {
                    flatten_inlines(children, theme.citation, link, theme, out);
                }
            }
            Inline::HtmlInline(raw) => out.push(StyledSpan {
                text: String::from(*raw),
                style: style.dim(),
                link_url: None,
            }),
        }
    }
}

fn wrap_spans(
    spans: &[StyledSpan],
    width: usize,
    first_prefix: &str,
    cont_prefix: &str,
    prefix_style: TermStyle,
) -> Vec<StyledLine> {
    let mut lines = Vec::new();
    let mut cur = StyledLine::new();
    if !first_prefix.is_empty() {
        cur.push(first_prefix, prefix_style, None);
    }
    let mut col = str_width(first_prefix);

    for sp in spans {
        for part in sp.text.split_inclusive('\n') {
            let (seg, has_nl) = match part.strip_suffix('\n') {
                Some(s) => (s, true),
                None => (part, false),
            };
            // Word-aware greedy wrapping
            let mut i = 0;
            let bytes = seg.as_bytes();
            while i < bytes.len() {
                let start = i;
                let is_ws = bytes[i].is_ascii_whitespace();
                while i < bytes.len() && bytes[i].is_ascii_whitespace() == is_ws {
                    i += 1;
                }
                let word = &seg[start..i];
                let w = str_width(word);
                if !is_ws && col > str_width(cont_prefix) && col + w > width {
                    lines.push(cur);
                    cur = StyledLine::new();
                    if !cont_prefix.is_empty() {
                        cur.push(cont_prefix, prefix_style, None);
                    }
                    col = str_width(cont_prefix);
                }
                if is_ws && col == str_width(cont_prefix) && !lines.is_empty() {
                    continue;
                }
                cur.push(word, sp.style, sp.link_url.clone());
                col += w;
            }
            if has_nl {
                lines.push(cur);
                cur = StyledLine::new();
                if !cont_prefix.is_empty() {
                    cur.push(cont_prefix, prefix_style, None);
                }
                col = str_width(cont_prefix);
            }
        }
    }

    if !cur.spans.is_empty() || lines.is_empty() {
        lines.push(cur);
    }
    lines
}

#[cfg(feature = "highlight")]
fn token_term_style(kind: TokenKind) -> TermStyle {
    match kind {
        TokenKind::Plain => TermStyle::default().fg(192, 202, 245),
        TokenKind::Keyword => TermStyle::default().fg(187, 154, 247).bold(),
        TokenKind::ControlFlow => TermStyle::default().fg(247, 118, 142).bold(),
        TokenKind::Type => TermStyle::default().fg(42, 195, 222),
        TokenKind::Function => TermStyle::default().fg(122, 162, 247),
        TokenKind::Macro => TermStyle::default().fg(125, 207, 255),
        TokenKind::String | TokenKind::Escape => TermStyle::default().fg(158, 206, 106),
        TokenKind::Number | TokenKind::Constant => TermStyle::default().fg(255, 158, 100),
        TokenKind::Comment => TermStyle::default().fg(86, 95, 137).italic(),
        TokenKind::DocComment => TermStyle::default().fg(115, 128, 175).italic(),
        TokenKind::Operator => TermStyle::default().fg(137, 221, 255),
        TokenKind::Punctuation => TermStyle::default().fg(169, 177, 214),
        TokenKind::Attribute => TermStyle::default().fg(224, 175, 104),
        TokenKind::Tag => TermStyle::default().fg(247, 118, 142),
        TokenKind::Property => TermStyle::default().fg(115, 218, 202),
        TokenKind::DiffAdd => TermStyle::default().fg(158, 206, 106),
        TokenKind::DiffDel => TermStyle::default().fg(247, 118, 142),
        TokenKind::DiffHeader => TermStyle::default().fg(122, 162, 247).bold(),
    }
}

/// Zero-dependency Unicode display width approximation (ASCII=1, combining=0, CJK/Emoji=2).
#[inline]
pub fn char_width(c: char) -> usize {
    let cp = c as u32;
    if cp < 0x20 || cp == 0x7F {
        0
    } else if cp < 0x7F {
        1
    } else if (0x0300..=0x036F).contains(&cp)
        || (0x1AB0..=0x1AFF).contains(&cp)
        || (0x200B..=0x200F).contains(&cp)
        || (0xFE00..=0xFE0F).contains(&cp)
    {
        0
    } else if (0x1100..=0x115F).contains(&cp)
        || (0x2E80..=0xA4CF).contains(&cp)
        || (0xAC00..=0xD7A3).contains(&cp)
        || (0xF900..=0xFAFF).contains(&cp)
        || (0xFE10..=0xFE6F).contains(&cp)
        || (0xFF00..=0xFF60).contains(&cp)
        || (0x1F300..=0x1FAFF).contains(&cp)
    {
        2
    } else {
        1
    }
}

#[inline]
pub fn str_width(s: &str) -> usize {
    if s.is_ascii() {
        return s.len();
    }
    s.chars().map(char_width).sum()
}

fn truncate_width(s: &str, max_w: usize) -> String {
    let mut out = String::new();
    let mut w = 0;
    for ch in s.chars() {
        let cw = char_width(ch);
        if w + cw > max_w {
            break;
        }
        out.push(ch);
        w += cw;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use fastmd_core::Preset;

    #[test]
    fn incremental_tui_document_caches_sealed_blocks() {
        let opts = Options::from_preset(Preset::Ai);
        let mut doc = TermDocument::new(opts, 80, TermTheme::dark());

        let p1 = doc.push_str("# Title\n\nFirst paragraph.\n\n");
        assert!(!p1.is_empty());
        let p2 = doc.push_str("```rust\nfn main() {\n    println!(\"hi\");\n}\n```\n");
        assert!(!p2.is_empty());
        let _p3 = doc.push_str("| A | B |\n|---|---|\n| 1 | 2 |\n");
        let _p4 = doc.finish();

        let ansi = doc.to_ansi_string();
        assert!(ansi.contains("Title"));
        assert!(ansi.contains("╭─"));
        assert!(ansi.contains("┌"));
        assert!(ansi.contains("println!"));
    }
}
