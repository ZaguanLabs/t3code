//! Stateful, line-driven CommonMark 0.31.2 + GFM 0.29 + AI-era incremental block engine.
//!
//! Both static `parse()` and incremental `StreamSession` drive this exact engine line-by-line,
//! ensuring mathematical equivalence between static and streaming parses.

use crate::config::{Extensions, Options, SemanticTagMode};
use crate::ir::{AlertKind, Alignment, BlockId, FenceKind, ListKind};
use crate::refdef::{FootnoteDefs, RefIndex, parse_link_ref_def_with_options};
use crate::util::{
    is_html_block_type6_tag, normalize_label, parse_directive_attrs, scan_html_closing_tag,
    scan_html_open_tag, starts_with_ignore_ascii_case, unescape_string,
};
use alloc::string::String;
use alloc::vec;
use alloc::vec::Vec;

#[derive(Copy, Clone, Eq, PartialEq, Debug)]
pub enum MathBlockDelim {
    Dollar,  // $$ ... $$
    Bracket, // \[ ... \]
}

/// Rich block-level AST node owned by the `BlockEngine` arena.
#[derive(Clone, Debug)]
pub struct BlockNode {
    pub idx: usize,
    pub stable_id: BlockId,
    pub parent: usize,
    pub children: Vec<usize>,
    pub open: bool,
    pub last_line_blank: bool,
    pub revision: u32,
    /// UTF-8 byte offset in the source document where this block started.
    pub source_start: u32,
    /// Exclusive UTF-8 byte offset in the source document where this block ended.
    pub source_end: u32,
    pub data: BlockData,
}

#[derive(Clone, Debug)]
pub enum BlockData {
    Document,
    BlockQuote,
    Alert {
        kind: AlertKind,
    },
    List {
        kind: ListKind,
        delimiter: u8,
        start: u32,
        tight: bool,
        marker_offset: usize,
    },
    ListItem {
        marker_offset: usize,
        padding: usize,
        started_blank: bool,
        task_checked: Option<bool>,
        /// Extra spaces/tabs after the single space following `[x]` / `[ ]` (Issue #9.10).
        task_extra_ws: String,
    },
    Paragraph {
        content: String,
        /// Per-line raw leading whitespace (preserving spaces and literal `\t`; lazily populated only when a line has non-empty leading whitespace).
        line_leading_ws: Vec<String>,
        /// Document UTF-8 byte offset of line 0 of `content` (valid when `Options::source_positions` is true).
        first_line_source_start: u32,
        /// Per-line `(content_byte_offset, doc_byte_offset)` mapping for continuation lines `1..N` (empty for 1-line paragraphs).
        line_source_offsets: Vec<(u32, u32)>,
    },
    Heading {
        level: u8,
        content: String,
        is_setext: bool,
        /// Document UTF-8 byte offset where `content` starts (for inline `data-sourcepos`).
        content_source_start: u32,
    },
    ThematicBreak,
    FencedCode {
        fence_char: u8,
        fence_len: usize,
        fence_indent: usize,
        info: String,
        lang: String,
        title: Option<String>,
        highlight_lines: Vec<(u32, u32)>,
        show_line_numbers: bool,
        fence_kind: FenceKind,
        content: String,
        line_spans: Vec<(u32, u32)>,
        closed: bool,
    },
    IndentedCode {
        content: String,
    },
    HtmlBlock {
        html_type: u8,
        content: String,
    },
    Table {
        alignments: Vec<Alignment>,
        header: Vec<String>,
        rows: Vec<Vec<String>>,
    },
    MathBlock {
        delim: MathBlockDelim,
        content: String,
        /// Original opening delimiter line (used if demoted to Paragraph under `require_closed_math`).
        raw_opening: String,
        /// Bytes of `content` originating from the opening line (including its `\n` if any).
        opening_body_len: usize,
        closed: bool,
    },
    SemanticBlock {
        tag_name: String,
        attrs: Vec<(String, String)>,
        raw_mode: bool,
        content: String,
        closed: bool,
    },
    FootnoteDef {
        label: String,
    },
    Directive {
        name: String,
        label: String,
        attrs: Vec<(String, String)>,
    },
}

impl BlockData {
    #[inline]
    pub fn is_container(&self) -> bool {
        matches!(
            self,
            BlockData::Document
                | BlockData::BlockQuote
                | BlockData::Alert { .. }
                | BlockData::List { .. }
                | BlockData::ListItem { .. }
                | BlockData::FootnoteDef { .. }
                | BlockData::SemanticBlock { raw_mode: false, .. }
        )
    }

    #[inline]
    pub fn accepts_lines(&self) -> bool {
        matches!(
            self,
            BlockData::Paragraph { .. }
                | BlockData::FencedCode { .. }
                | BlockData::IndentedCode { .. }
                | BlockData::HtmlBlock { .. }
                | BlockData::Table { .. }
                | BlockData::MathBlock { .. }
                | BlockData::SemanticBlock { raw_mode: true, .. }
        )
    }
}

/// Exact CommonMark §2.2 tab-aware cursor over a single line (without trailing `\n`).
#[derive(Clone, Debug)]
struct LineCursor<'a> {
    line: &'a str,
    bytes: &'a [u8],
    pos: usize,
    col: usize,
    /// If > 0, `bytes[pos]` is `b'\t'` and `remaining_tab_spaces` columns of that tab remain.
    remaining_tab_spaces: usize,
}

impl<'a> LineCursor<'a> {
    #[inline]
    fn new(line: &'a str) -> Self {
        Self {
            line,
            bytes: line.as_bytes(),
            pos: 0,
            col: 0,
            remaining_tab_spaces: 0,
        }
    }

    #[inline]
    fn is_eol(&self) -> bool {
        self.remaining_tab_spaces == 0 && self.pos >= self.bytes.len()
    }

    /// Scan ahead over spaces/tabs without modifying cursor.
    /// Returns `(indent_cols, next_pos, next_col, is_blank)`.
    fn peek_indent(&self) -> (usize, usize, usize, bool) {
        let mut col = self.col;
        let mut pos = self.pos;
        if self.remaining_tab_spaces > 0 {
            col += self.remaining_tab_spaces;
            pos += 1; // move past the partially consumed '\t'
        }
        while pos < self.bytes.len() {
            match self.bytes[pos] {
                b' ' => {
                    col += 1;
                    pos += 1;
                }
                b'\t' => {
                    col += 4 - (col % 4);
                    pos += 1;
                }
                _ => return (col - self.col, pos, col, false),
            }
        }
        (col - self.col, pos, col, true)
    }

    /// Advance cursor by `count` visual columns (splitting tabs per CommonMark §2.2).
    fn advance_cols(&mut self, mut count: usize) {
        while count > 0 {
            if self.remaining_tab_spaces > 0 {
                if count >= self.remaining_tab_spaces {
                    count -= self.remaining_tab_spaces;
                    self.col += self.remaining_tab_spaces;
                    self.remaining_tab_spaces = 0;
                    self.pos += 1;
                } else {
                    self.remaining_tab_spaces -= count;
                    self.col += count;
                    count = 0;
                }
            } else if self.pos < self.bytes.len() {
                match self.bytes[self.pos] {
                    b' ' => {
                        self.pos += 1;
                        self.col += 1;
                        count -= 1;
                    }
                    b'\t' => {
                        let tab_w = 4 - (self.col % 4);
                        if count >= tab_w {
                            self.pos += 1;
                            self.col += tab_w;
                            count -= tab_w;
                        } else {
                            self.col += count;
                            self.remaining_tab_spaces = tab_w - count;
                            count = 0;
                        }
                    }
                    _ => break,
                }
            } else {
                break;
            }
        }
    }

    /// Advance cursor directly to the first non-space/tab byte.
    #[inline]
    fn advance_to_non_space(&mut self) {
        let (_, pos, col, _) = self.peek_indent();
        self.pos = pos;
        self.col = col;
        self.remaining_tab_spaces = 0;
    }

    /// Advance cursor by `n` literal ASCII bytes (non-tab, non-space or known width).
    #[inline]
    fn advance_bytes(&mut self, n: usize) {
        debug_assert_eq!(self.remaining_tab_spaces, 0);
        self.pos += n;
        self.col += n;
    }

    /// Append the remaining line text (converting any partially-consumed tab remnant to spaces).
    #[inline]
    fn rest_byte_len(&self) -> usize {
        let start = if self.remaining_tab_spaces > 0 {
            self.pos + 1
        } else {
            self.pos
        };
        self.remaining_tab_spaces + self.line.len().saturating_sub(start)
    }

    /// Append the remaining line text (converting any partially-consumed tab remnant to spaces).
    fn push_rest_to(&self, out: &mut String) {
        for _ in 0..self.remaining_tab_spaces {
            out.push(' ');
        }
        let start = if self.remaining_tab_spaces > 0 {
            self.pos + 1
        } else {
            self.pos
        };
        if start < self.line.len() {
            out.push_str(&self.line[start..]);
        }
    }

    fn rest_str_after_non_space(&self) -> &'a str {
        let (_, pos, _, _) = self.peek_indent();
        &self.line[pos..]
    }

    /// Capture raw leading whitespace (preserving literal `\t` and spaces) after subtracting
    /// `baseline_cols` visual columns (for `Options::leading_whitespace` + `leading_whitespace_indent`).
    fn leading_ws_after_baseline(&self, baseline_cols: usize) -> String {
        let (indent, next_pos, _, _) = self.peek_indent();
        if indent <= baseline_cols {
            return String::new();
        }
        if baseline_cols == 0 && self.remaining_tab_spaces == 0 {
            return String::from(&self.line[self.pos..next_pos]);
        }
        let mut c = self.clone();
        c.advance_cols(baseline_cols);
        let mut out = String::new();
        for _ in 0..c.remaining_tab_spaces {
            out.push(' ');
        }
        let start = if c.remaining_tab_spaces > 0 {
            c.pos + 1
        } else {
            c.pos
        };
        if start < next_pos {
            out.push_str(&self.line[start..next_pos]);
        }
        out
    }
}

/// Events emitted by `BlockEngine` during incremental line ingestion so
/// `StreamSession` and renderers know exactly which top-level blocks changed.
#[derive(Clone, Eq, PartialEq, Debug)]
pub enum BlockDelta {
    /// A new top-level block was created.
    Created(usize),
    /// An existing top-level block's content or structure changed.
    Modified(usize),
    /// A new line was appended to an open FencedCode block (code_line_index).
    CodeLineAppended { top_idx: usize, line_idx: usize },
    /// A new row was appended to an open Table block (row_index).
    TableRowAppended { top_idx: usize, row_idx: usize },
    /// A top-level block was removed (e.g., pure LinkRefDef paragraph).
    Removed(usize),
    /// A top-level block was finalized/sealed.
    Sealed(usize),
    /// Earlier top-level blocks invalidated by a newly parsed ref-def (`StrictEventual`).
    InvalidatedByRef(BlockId),
}

/// Stateful incremental block structure parser.
#[derive(Clone, Debug)]
pub struct BlockEngine {
    pub options: Options,
    pub blocks: Vec<BlockNode>,
    /// Indices of currently open blocks from root (`0`) down to active tip.
    pub open_stack: Vec<usize>,
    pub refs: RefIndex,
    pub footnote_defs: FootnoteDefs,
    pub deltas: Vec<BlockDelta>,
    pub emit_deltas: bool,
    next_stable_id: u32,
    cur_line_start: u32,
    cur_line_end: u32,
    fallback_cursor: u32,
    pub finished: bool,
}

impl BlockEngine {
    pub fn new(options: Options) -> Self {
        Self::with_capacity(options, 16, true)
    }

    pub fn with_capacity(options: Options, cap: usize, emit_deltas: bool) -> Self {
        let mut blocks = Vec::with_capacity(cap.max(8));
        blocks.push(BlockNode {
            idx: 0,
            stable_id: BlockId(0),
            parent: 0,
            children: Vec::new(),
            open: true,
            last_line_blank: false,
            revision: 0,
            source_start: 0,
            source_end: 0,
            data: BlockData::Document,
        });
        Self {
            options,
            blocks,
            open_stack: vec![0],
            refs: RefIndex::new(),
            footnote_defs: FootnoteDefs::new(),
            deltas: Vec::new(),
            emit_deltas,
            next_stable_id: 1,
            cur_line_start: 0,
            cur_line_end: 0,
            fallback_cursor: 0,
            finished: false,
        }
    }

    #[inline]
    fn push_delta(&mut self, delta: BlockDelta) {
        if self.emit_deltas {
            self.deltas.push(delta);
        }
    }

    #[inline]
    pub fn top_level_blocks(&self) -> &[usize] {
        &self.blocks[0].children
    }

    #[inline]
    fn extend_open_source_end(&mut self, end: u32) {
        for &idx in &self.open_stack[1..] {
            if end > self.blocks[idx].source_end {
                self.blocks[idx].source_end = end;
            }
        }
    }

    #[inline]
    fn extend_ancestors_source_end(&mut self, mut idx: usize, end: u32) {
        while idx != 0 {
            if end > self.blocks[idx].source_end {
                self.blocks[idx].source_end = end;
            }
            idx = self.blocks[idx].parent;
        }
    }

    #[inline]
    fn alloc_block(&mut self, parent: usize, data: BlockData) -> usize {
        self.alloc_block_at(parent, data, self.cur_line_start)
    }

    #[inline]
    fn alloc_block_at(&mut self, parent: usize, data: BlockData, source_start: u32) -> usize {
        let idx = self.blocks.len();
        let stable_id = if parent == 0 {
            let id = BlockId(self.next_stable_id);
            self.next_stable_id += 1;
            id
        } else {
            self.blocks[parent].stable_id
        };
        let s_end = self.cur_line_end;
        self.blocks.push(BlockNode {
            idx,
            stable_id,
            parent,
            children: Vec::new(),
            open: true,
            last_line_blank: false,
            revision: 1,
            source_start,
            source_end: s_end,
            data,
        });
        self.blocks[parent].children.push(idx);
        self.extend_ancestors_source_end(parent, s_end);
        if parent == 0 {
            self.push_delta(BlockDelta::Created(idx));
        } else {
            self.mark_top_modified(parent);
        }
        idx
    }

    #[inline]
    fn top_ancestor(&self, mut idx: usize) -> Option<usize> {
        if idx == 0 {
            return None;
        }
        while self.blocks[idx].parent != 0 {
            idx = self.blocks[idx].parent;
        }
        Some(idx)
    }

    #[inline]
    fn mark_top_modified(&mut self, idx: usize) {
        if !self.emit_deltas {
            return;
        }
        if let Some(top) = self.top_ancestor(idx) {
            self.blocks[top].revision = self.blocks[top].revision.wrapping_add(1);
            self.deltas.push(BlockDelta::Modified(top));
        }
    }

    /// Process a single normalized line (without trailing `\n`).
    pub fn feed_line(&mut self, line: &str) {
        let start = self.fallback_cursor;
        let end = start.saturating_add(line.len() as u32);
        self.fallback_cursor = end.saturating_add(1);
        self.feed_line_with_span(line, start, end);
    }

    /// Process a single normalized line with explicit UTF-8 byte offsets `[line_start, line_end)` in the source stream.
    pub fn feed_line_with_span(&mut self, line: &str, line_start: u32, line_end: u32) {
        if self.finished {
            return;
        }
        self.cur_line_start = line_start;
        self.cur_line_end = line_end;

        let mut cur = LineCursor::new(line);

        // ============================================================
        // PHASE 1: Match existing open containers from root downward
        // ============================================================
        let mut matched_depth = 1usize; // Document (index 0) always matches
        let stack_len = self.open_stack.len();

        while matched_depth < stack_len {
            let blk_idx = self.open_stack[matched_depth];
            let (indent, next_pos, _, is_blank) = cur.peek_indent();

            match &self.blocks[blk_idx].data {
                BlockData::BlockQuote | BlockData::Alert { .. } => {
                    if !is_blank && indent <= 3 && cur.bytes[next_pos] == b'>' {
                        cur.advance_to_non_space();
                        cur.advance_bytes(1); // '>'
                        // Consume optional single space (or 1 col of a tab)
                        if !cur.is_eol() && matches!(cur.bytes[cur.pos], b' ' | b'\t') {
                            cur.advance_cols(1);
                        }
                        matched_depth += 1;
                    } else {
                        break;
                    }
                }
                BlockData::List { .. } => {
                    matched_depth += 1;
                }
                BlockData::ListItem {
                    marker_offset,
                    padding,
                    started_blank,
                    ..
                } => {
                    let req = *marker_offset + *padding;
                    let has_children = !self.blocks[blk_idx].children.is_empty();
                    if is_blank {
                        if !has_children && *started_blank {
                            // CommonMark §5.2: A list item can begin with at most one blank line.
                            break;
                        }
                        cur.advance_to_non_space();
                        matched_depth += 1;
                    } else if indent >= req {
                        cur.advance_cols(req);
                        matched_depth += 1;
                    } else {
                        break;
                    }
                }
                BlockData::FootnoteDef { .. } => {
                    if is_blank {
                        cur.advance_to_non_space();
                        matched_depth += 1;
                    } else if indent >= 4 {
                        cur.advance_cols(4);
                        matched_depth += 1;
                    } else {
                        break;
                    }
                }
                BlockData::IndentedCode { .. } => {
                    if indent >= 4 {
                        cur.advance_cols(4);
                        matched_depth += 1;
                    } else if is_blank {
                        cur.advance_to_non_space();
                        matched_depth += 1;
                    } else {
                        break;
                    }
                }
                BlockData::FencedCode {
                    fence_char,
                    fence_len,
                    fence_indent,
                    ..
                } => {
                    let fchar = *fence_char;
                    let flen = *fence_len;
                    let findent = *fence_indent;
                    if !is_blank
                        && indent <= 3
                        && is_closing_code_fence(&cur.line[next_pos..], fchar, flen)
                    {
                        // Close fenced code block and consume line completely
                        if let BlockData::FencedCode { closed, .. } = &mut self.blocks[blk_idx].data
                        {
                            *closed = true;
                        }
                        self.blocks[blk_idx].last_line_blank = false;
                        self.extend_ancestors_source_end(blk_idx, self.cur_line_end);
                        self.close_unmatched(matched_depth);
                        return;
                    }
                    // Strip up to `fence_indent` columns
                    let strip = indent.min(findent);
                    cur.advance_cols(strip);
                    matched_depth += 1;
                }
                BlockData::HtmlBlock { html_type, .. } => {
                    let htype = *html_type;
                    if (htype == 6 || htype == 7) && is_blank {
                        break;
                    }
                    matched_depth += 1;
                }
                BlockData::MathBlock { delim, .. } => {
                    let d = *delim;
                    if !is_blank && indent <= 3 && is_closing_math_fence(&cur.line[next_pos..], d) {
                        if let BlockData::MathBlock { closed, .. } = &mut self.blocks[blk_idx].data
                        {
                            *closed = true;
                        }
                        self.blocks[blk_idx].last_line_blank = false;
                        self.extend_ancestors_source_end(blk_idx, self.cur_line_end);
                        self.close_unmatched(matched_depth);
                        return;
                    }
                    matched_depth += 1;
                }
                BlockData::SemanticBlock {
                    tag_name, raw_mode, ..
                } => {
                    let tname = tag_name.clone();
                    let is_raw = *raw_mode;
                    if !is_blank
                        && indent <= 3
                        && is_closing_semantic_tag(&cur.line[next_pos..], &tname)
                    {
                        if let BlockData::SemanticBlock { closed, .. } =
                            &mut self.blocks[blk_idx].data
                        {
                            *closed = true;
                        }
                        self.blocks[blk_idx].last_line_blank = false;
                        self.extend_ancestors_source_end(blk_idx, self.cur_line_end);
                        self.close_unmatched(matched_depth);
                        return;
                    }
                    if is_raw {
                        matched_depth += 1;
                    } else {
                        matched_depth += 1;
                    }
                }
                BlockData::Paragraph { .. } => {
                    if is_blank {
                        break;
                    }
                    matched_depth += 1;
                }
                BlockData::Table { .. } => {
                    if is_blank {
                        break;
                    }
                    matched_depth += 1;
                }
                BlockData::Document
                | BlockData::Heading { .. }
                | BlockData::ThematicBreak
                | BlockData::Directive { .. } => {
                    break;
                }
            }
        }

        let all_matched = matched_depth == stack_len;
        let mut container_idx = self.open_stack[matched_depth - 1];
        let old_tip = *self.open_stack.last().unwrap();
        let old_tip_is_paragraph = matches!(self.blocks[old_tip].data, BlockData::Paragraph { .. });
        let old_tip_is_table = matches!(self.blocks[old_tip].data, BlockData::Table { .. });

        // Helper depth when closing unmatched blocks:
        // - If the new block is NOT a ListItem, we must also close any open `List` at the tip
        //   (since only `ListItem`s may be direct children of a `List`).
        // - If the open tip is an interruptible leaf (`Paragraph` or `Table`), close it too.
        let mut interrupt_depth = matched_depth;
        if matches!(
            self.blocks[self.open_stack[interrupt_depth - 1]].data,
            BlockData::Paragraph { .. } | BlockData::Table { .. }
        ) {
            interrupt_depth -= 1;
        }
        let non_list_interrupt_depth = if matches!(
            self.blocks[self.open_stack[interrupt_depth - 1]].data,
            BlockData::List { .. }
        ) {
            interrupt_depth - 1
        } else {
            interrupt_depth
        };

        let mut closed_unmatched = false;

        // ============================================================
        // PHASE 2: Check for new block starts (unless inside leaf code/html/math/raw-semantic)
        // ============================================================
        let can_start_blocks = !matches!(
            self.blocks[container_idx].data,
            BlockData::FencedCode { .. }
                | BlockData::IndentedCode { .. }
                | BlockData::HtmlBlock { .. }
                | BlockData::MathBlock { .. }
                | BlockData::SemanticBlock { raw_mode: true, .. }
        );

        while can_start_blocks {
            let (indent, next_pos, next_col, is_blank) = cur.peek_indent();
            if is_blank {
                break;
            }

            let rest = &cur.line[next_pos..];
            let first = rest.as_bytes()[0];
            let marker_start = self.cur_line_start.saturating_add(next_pos as u32);
            let max_depth_hit = self.open_stack.len() >= self.options.limits.max_nesting_depth as usize;

            // --- Indented code block (only if NOT interrupting a paragraph/table) ---
            // Issue #10: `leading_whitespace_indent` is a baseline indent offset (`4 + baseline`).
            let code_indent_threshold = if self.options.leading_whitespace {
                4usize.saturating_add(self.options.leading_whitespace_indent)
            } else {
                4
            };
            if indent >= code_indent_threshold {
                if !(!closed_unmatched && (old_tip_is_paragraph || old_tip_is_table)) && !is_blank {
                    if !closed_unmatched {
                        self.close_unmatched(non_list_interrupt_depth);
                        closed_unmatched = true;
                        container_idx = *self.open_stack.last().unwrap();
                    }
                    cur.advance_cols(4);
                    let code_start = self.cur_line_start.saturating_add(cur.pos as u32);
                    let blk = self.alloc_block_at(
                        container_idx,
                        BlockData::IndentedCode {
                            content: String::new(),
                        },
                        code_start,
                    );
                    self.open_stack.push(blk);
                    container_idx = blk;
                }
                break;
            }
            if indent >= 4 {
                // Allowed leading whitespace paragraph indent (when `leading_whitespace_indent > 0`)
                break;
            }

            // Below here: indent <= 3
            // 1. Blockquote (`>`)
            if first == b'>' && !max_depth_hit {
                if !closed_unmatched {
                    self.close_unmatched(non_list_interrupt_depth);
                    closed_unmatched = true;
                    container_idx = *self.open_stack.last().unwrap();
                }
                cur.advance_to_non_space();
                cur.advance_bytes(1); // '>'
                if !cur.is_eol() && matches!(cur.bytes[cur.pos], b' ' | b'\t') {
                    cur.advance_cols(1);
                }

                // Check GitHub Alert (`> [!NOTE]`, etc.) if enabled
                if self.options.extensions.contains(Extensions::GITHUB_ALERTS) {
                    let after = cur.rest_str_after_non_space();
                    if let Some(alert_kind) = parse_github_alert_marker(after) {
                        let blk = self.alloc_block_at(
                            container_idx,
                            BlockData::Alert { kind: alert_kind },
                            marker_start,
                        );
                        self.open_stack.push(blk);
                        // Consume the `[!KIND]` marker line completely
                        return;
                    }
                }

                let blk = self.alloc_block_at(container_idx, BlockData::BlockQuote, marker_start);
                self.open_stack.push(blk);
                container_idx = blk;
                continue;
            }

            // 2. ATX Heading (`#`)
            if first == b'#' {
                if let Some((level, heading_text, content_off_in_rest)) = parse_atx_heading(rest) {
                    if !closed_unmatched {
                        self.close_unmatched(non_list_interrupt_depth);
                        container_idx = *self.open_stack.last().unwrap();
                    }
                    let content_source_start = self
                        .cur_line_start
                        .saturating_add((next_pos + content_off_in_rest) as u32);
                    let blk = self.alloc_block_at(
                        container_idx,
                        BlockData::Heading {
                            level,
                            content: String::from(heading_text),
                            is_setext: false,
                            content_source_start,
                        },
                        marker_start,
                    );
                    self.blocks[blk].open = false;
                    if self.blocks[blk].parent == 0 {
                        self.push_delta(BlockDelta::Sealed(blk));
                    }
                    return;
                }
            }

            // 3. Fenced Code Block (``` or ~~~)
            if first == b'`' || first == b'~' {
                if let Some((fchar, flen, info_raw)) = parse_opening_code_fence(rest) {
                    if !closed_unmatched {
                        self.close_unmatched(non_list_interrupt_depth);
                        container_idx = *self.open_stack.last().unwrap();
                    }
                    let meta = parse_fence_meta(
                        info_raw,
                        self.options.extensions.contains(Extensions::FENCE_METADATA),
                        &self.options.diagram_langs,
                    );
                    let blk = self.alloc_block_at(
                        container_idx,
                        BlockData::FencedCode {
                            fence_char: fchar,
                            fence_len: flen,
                            fence_indent: indent,
                            info: meta.info,
                            lang: meta.lang,
                            title: meta.title,
                            highlight_lines: meta.highlight_lines,
                            show_line_numbers: meta.show_line_numbers,
                            fence_kind: meta.kind,
                            content: String::new(),
                            line_spans: Vec::new(),
                            closed: false,
                        },
                        marker_start,
                    );
                    self.open_stack.push(blk);
                    return;
                }
            }

            // 4. Math Block (`$$` or `\[`)
            if (first == b'$' && self.options.extensions.contains(Extensions::MATH_DOLLAR))
                || (first == b'\\' && self.options.extensions.contains(Extensions::MATH_LATEX_DELIMS))
            {
                if let Some((delim, inline_content, single_line_closed)) =
                    parse_opening_math_block(rest, &self.options.extensions)
                {
                    if !closed_unmatched {
                        self.close_unmatched(non_list_interrupt_depth);
                        container_idx = *self.open_stack.last().unwrap();
                    }
                    let mut content = String::from(inline_content);
                    let opening_body_len = if !single_line_closed && !content.is_empty() {
                        content.push('\n');
                        content.len()
                    } else {
                        0
                    };
                    let raw_opening = if !single_line_closed && self.options.require_closed_math {
                        String::from(rest)
                    } else {
                        String::new()
                    };
                    let blk = self.alloc_block_at(
                        container_idx,
                        BlockData::MathBlock {
                            delim,
                            content,
                            raw_opening,
                            opening_body_len,
                            closed: single_line_closed,
                        },
                        marker_start,
                    );
                    if single_line_closed {
                        self.blocks[blk].open = false;
                        if self.blocks[blk].parent == 0 {
                            self.push_delta(BlockDelta::Sealed(blk));
                        }
                    } else {
                        self.open_stack.push(blk);
                    }
                    return;
                }
            }

            // 4b. Opt-in Allowlisted Leaf Directive (`::name[label]{attrs}`)
            if first == b':' && !self.options.directives.is_empty() {
                if let Some((name, label, attrs)) =
                    parse_leaf_directive(rest, &self.options.directives)
                {
                    if !closed_unmatched {
                        self.close_unmatched(non_list_interrupt_depth);
                        container_idx = *self.open_stack.last().unwrap();
                    }
                    let blk = self.alloc_block_at(
                        container_idx,
                        BlockData::Directive { name, label, attrs },
                        marker_start,
                    );
                    self.blocks[blk].open = false;
                    if self.blocks[blk].parent == 0 {
                        self.push_delta(BlockDelta::Sealed(blk));
                    }
                    return;
                }
            }

            // 5. Semantic XML Block (`<thinking>`, `<artifact ...>`, etc.)
            if first == b'<'
                && self.options.extensions.contains(Extensions::SEMANTIC_BLOCKS)
                && !self.options.semantic_tags.is_empty()
                && !max_depth_hit
            {
                if let Some((tag_name, attrs, raw_mode, inline_body, self_closed)) =
                    parse_opening_semantic_tag(rest, &self.options.semantic_tags)
                {
                    if !closed_unmatched {
                        self.close_unmatched(non_list_interrupt_depth);
                        container_idx = *self.open_stack.last().unwrap();
                    }
                    let blk = self.alloc_block_at(
                        container_idx,
                        BlockData::SemanticBlock {
                            tag_name,
                            attrs,
                            raw_mode,
                            content: String::from(inline_body),
                            closed: self_closed,
                        },
                        marker_start,
                    );
                    if self_closed {
                        self.blocks[blk].open = false;
                        if self.blocks[blk].parent == 0 {
                            self.push_delta(BlockDelta::Sealed(blk));
                        }
                    } else {
                        self.open_stack.push(blk);
                    }
                    return;
                }
            }

            // 6. HTML Block (Types 1-7)
            if first == b'<' {
                let interrupting_para = !closed_unmatched && all_matched && old_tip_is_paragraph;
                if let Some(html_type) = detect_html_block_start(rest, interrupting_para) {
                    if !closed_unmatched {
                        self.close_unmatched(non_list_interrupt_depth);
                        closed_unmatched = true;
                        container_idx = *self.open_stack.last().unwrap();
                    }
                    let blk = self.alloc_block_at(
                        container_idx,
                        BlockData::HtmlBlock {
                            html_type,
                            content: String::new(),
                        },
                        marker_start,
                    );
                    self.open_stack.push(blk);
                    container_idx = blk;
                    break;
                }
            }

            // 7. Setext Heading Underline (`===` or `---`)
            // Only when matched right up to an open Paragraph!
            if (first == b'=' || first == b'-') && !closed_unmatched && all_matched && old_tip_is_paragraph
            {
                if let Some(level) = parse_setext_underline(rest) {
                    // CommonMark §4.7: extract leading link reference definitions FIRST!
                    let remaining_non_empty = self.extract_paragraph_refdefs(old_tip);
                    if remaining_non_empty {
                        // Convert Paragraph into Heading!
                        let (content, content_source_start) = match &self.blocks[old_tip].data {
                            BlockData::Paragraph {
                                content,
                                first_line_source_start,
                                ..
                            } => {
                                let trimmed = content.trim_end_matches('\n');
                                (String::from(trimmed), *first_line_source_start)
                            }
                            _ => unreachable!(),
                        };
                        self.blocks[old_tip].data = BlockData::Heading {
                            level,
                            content,
                            is_setext: true,
                            content_source_start,
                        };
                        self.extend_ancestors_source_end(old_tip, self.cur_line_end);
                        self.blocks[old_tip].open = false;
                        self.open_stack.pop();
                        self.mark_top_modified(old_tip);
                        if self.blocks[old_tip].parent == 0 {
                            self.push_delta(BlockDelta::Sealed(old_tip));
                        }
                        return;
                    } else {
                        // Paragraph was ONLY ref-defs -> remove it now; `---` may still be ThematicBreak!
                        self.remove_empty_paragraph(old_tip);
                        closed_unmatched = true;
                        container_idx = *self.open_stack.last().unwrap();
                        // Fall through so `---` becomes ThematicBreak and `===` starts new Paragraph!
                    }
                }
            }

            // 8. GFM Table Delimiter Row (`| --- | --- |`)
            if self.options.extensions.contains(Extensions::TABLES)
                && matches!(first, b'|' | b'-' | b':')
                && !closed_unmatched
                && all_matched
                && old_tip_is_paragraph
            {
                if let Some(alignments) =
                    parse_table_delimiter_row(rest, self.options.limits.max_table_columns as usize)
                {
                    if self.try_upgrade_paragraph_to_table(old_tip, alignments) {
                        return;
                    }
                }
            }

            // 9. Thematic Break (`---`, `***`, `___`)
            if matches!(first, b'-' | b'*' | b'_') && is_thematic_break(rest) {
                if !closed_unmatched {
                    self.close_unmatched(non_list_interrupt_depth);
                    container_idx = *self.open_stack.last().unwrap();
                }
                let blk = self.alloc_block_at(container_idx, BlockData::ThematicBreak, marker_start);
                self.blocks[blk].open = false;
                if self.blocks[blk].parent == 0 {
                    self.push_delta(BlockDelta::Sealed(blk));
                }
                return;
            }

            // 10. Footnote Definition (`[^label]: ...`)
            // Allowed to interrupt paragraphs / immediately follow link reference definitions (Issue #3).
            if first == b'['
                && self.options.extensions.contains(Extensions::FOOTNOTES)
                && !max_depth_hit
            {
                if let Some((label, after_colon_bytes)) = parse_footnote_def_start(rest) {
                    if !closed_unmatched {
                        self.close_unmatched(non_list_interrupt_depth);
                        closed_unmatched = true;
                        container_idx = *self.open_stack.last().unwrap();
                    }
                    cur.advance_to_non_space();
                    cur.advance_bytes(after_colon_bytes);
                    if !cur.is_eol() && matches!(cur.bytes[cur.pos], b' ' | b'\t') {
                        cur.advance_cols(1);
                    }
                    let norm_label = normalize_label(&label);
                    let blk = self.alloc_block_at(
                        container_idx,
                        BlockData::FootnoteDef { label },
                        marker_start,
                    );
                    let invalidated = self.refs.resolve_footnote(&norm_label);
                    for bid in invalidated {
                        self.push_delta(BlockDelta::InvalidatedByRef(bid));
                    }
                    self.footnote_defs.insert_if_absent(norm_label, blk);
                    self.open_stack.push(blk);
                    container_idx = blk;
                    continue;
                }
            }

            // 11. List Item (`-`, `+`, `*`, `1.`, `1)`)
            if !max_depth_hit {
                let interrupting_para = !closed_unmatched && all_matched && old_tip_is_paragraph;
                if let Some(lm) = parse_list_marker(rest, interrupting_para) {
                    if !closed_unmatched {
                        self.close_unmatched(interrupt_depth);
                        closed_unmatched = true;
                        container_idx = *self.open_stack.last().unwrap();
                    }
                    let marker_offset = indent;
                    cur.advance_to_non_space();
                    cur.advance_bytes(lm.marker_bytes);
                    let after_marker_col = cur.col;
                    let (spaces_after, _, _, rest_blank) = cur.peek_indent();

                    // CommonMark §5.2 padding calculation
                    let padding = if rest_blank || spaces_after >= 5 {
                        if !rest_blank {
                            cur.advance_cols(1);
                        } else {
                            cur.advance_to_non_space();
                        }
                        lm.marker_bytes + 1
                    } else {
                        cur.advance_cols(spaces_after);
                        lm.marker_bytes + spaces_after
                    };
                    let _ = (next_col, after_marker_col);

                    // Reuse existing compatible open List, or open a new List
                    let need_new_list = match &self.blocks[container_idx].data {
                        BlockData::List {
                            kind, delimiter, ..
                        } => *kind != lm.kind || *delimiter != lm.delimiter,
                        _ => true,
                    };

                    if need_new_list {
                        // If container was an incompatible List, close it first
                        if matches!(self.blocks[container_idx].data, BlockData::List { .. }) {
                            let new_depth = self.open_stack.len() - 1;
                            self.close_unmatched(new_depth);
                            container_idx = *self.open_stack.last().unwrap();
                        }
                        // Issue #13: Top-level List keeps `cur_line_start` (preserves open_block_start());
                        // nested Lists start at their own marker offset.
                        let list_start = if container_idx == 0 {
                            self.cur_line_start
                        } else {
                            marker_start
                        };
                        let list_blk = self.alloc_block_at(
                            container_idx,
                            BlockData::List {
                                kind: lm.kind,
                                delimiter: lm.delimiter,
                                start: lm.start,
                                tight: true,
                                marker_offset,
                            },
                            list_start,
                        );
                        self.open_stack.push(list_blk);
                        container_idx = list_blk;
                    }

                    let item_blk = self.alloc_block_at(
                        container_idx,
                        BlockData::ListItem {
                            marker_offset,
                            padding,
                            started_blank: rest_blank,
                            task_checked: None,
                            task_extra_ws: String::new(),
                        },
                        marker_start,
                    );
                    self.open_stack.push(item_blk);
                    container_idx = item_blk;
                    continue;
                }
            }

            // No new block started
            break;
        }

        // ============================================================
        // PHASE 3: Handle blank line, lazy continuation, or attach line to tip
        // ============================================================
        let (_, _, _, rest_is_blank) = cur.peek_indent();

        // Update `last_line_blank` tracking for tight/loose lists
        if rest_is_blank {
            // Blank line closes unmatched blocks
            if !closed_unmatched {
                self.close_unmatched(matched_depth);
                container_idx = *self.open_stack.last().unwrap();
            }

            match &mut self.blocks[container_idx].data {
                BlockData::IndentedCode { content } => {
                    cur.push_rest_to(content);
                    content.push('\n');
                    self.blocks[container_idx].last_line_blank = true;
                    self.extend_open_source_end(self.cur_line_end);
                    self.mark_top_modified(container_idx);
                }
                BlockData::FencedCode {
                    content,
                    line_spans,
                    ..
                } => {
                    let start = content.len() as u32;
                    cur.push_rest_to(content);
                    let end = content.len() as u32;
                    content.push('\n');
                    let maybe_line_idx = if self.emit_deltas {
                        let line_idx = line_spans.len();
                        line_spans.push((start, end));
                        Some(line_idx)
                    } else {
                        None
                    };
                    self.blocks[container_idx].last_line_blank = false;
                    self.extend_open_source_end(self.cur_line_end);
                    if let Some(line_idx) = maybe_line_idx {
                        if let Some(top) = self.top_ancestor(container_idx) {
                            self.blocks[top].revision = self.blocks[top].revision.wrapping_add(1);
                            if top == container_idx {
                                self.deltas.push(BlockDelta::CodeLineAppended { top_idx: top, line_idx });
                            } else {
                                self.deltas.push(BlockDelta::Modified(top));
                            }
                        }
                    }
                }
                BlockData::HtmlBlock { html_type, content } => {
                    let htype = *html_type;
                    cur.push_rest_to(content);
                    content.push('\n');
                    self.blocks[container_idx].last_line_blank = false;
                    self.extend_open_source_end(self.cur_line_end);
                    self.mark_top_modified(container_idx);
                    if html_block_end_condition(htype, line) {
                        let depth = self.open_stack.len() - 1;
                        self.close_unmatched(depth);
                    }
                }
                BlockData::MathBlock { content, .. } => {
                    content.push('\n');
                    self.blocks[container_idx].last_line_blank = false;
                    self.extend_open_source_end(self.cur_line_end);
                    self.mark_top_modified(container_idx);
                }
                BlockData::SemanticBlock {
                    raw_mode: true,
                    content,
                    ..
                } => {
                    content.push('\n');
                    self.blocks[container_idx].last_line_blank = false;
                    self.extend_open_source_end(self.cur_line_end);
                    self.mark_top_modified(container_idx);
                }
                _ => {
                    // Mark last closed child as followed by a blank line
                    if let Some(&last_child) = self.blocks[container_idx].children.last() {
                        self.blocks[last_child].last_line_blank = true;
                    }
                    // For a ListItem that already has children, mark the ListItem itself as ending with blank.
                    // Note: a blank line *inside* a BlockQuote (`> `) is blank inside the quote, NOT after it!
                    let set_container_blank = match &self.blocks[container_idx].data {
                        BlockData::BlockQuote | BlockData::Alert { .. } => false,
                        BlockData::ListItem { .. } => !self.blocks[container_idx].children.is_empty(),
                        _ => true,
                    };
                    if set_container_blank {
                        self.blocks[container_idx].last_line_blank = true;
                    }
                }
            }
            return;
        }

        // Non-blank line!
        // Check for lazy paragraph continuation (CommonMark §5.1 / §5.2):
        if !closed_unmatched && !all_matched && old_tip_is_paragraph {
            let record_lw = self.options.leading_whitespace;
            let lw_str = if record_lw {
                cur.leading_ws_after_baseline(self.options.leading_whitespace_indent)
            } else {
                String::new()
            };
            cur.advance_to_non_space();
            let doc_off = self.cur_line_start.saturating_add(cur.pos as u32);
            let record_sp = self.options.source_positions;
            if let BlockData::Paragraph {
                content,
                line_leading_ws,
                line_source_offsets,
                ..
            } = &mut self.blocks[old_tip].data
            {
                if !content.is_empty() {
                    content.push('\n');
                }
                let content_off = content.len() as u32;
                cur.push_rest_to(content);
                if record_lw && !lw_str.is_empty() {
                    let line_idx = content[..content_off as usize]
                        .bytes()
                        .filter(|&b| b == b'\n')
                        .count();
                    if line_leading_ws.len() < line_idx {
                        line_leading_ws.resize_with(line_idx, String::new);
                    }
                    line_leading_ws.push(lw_str);
                }
                if record_sp {
                    line_source_offsets.push((content_off, doc_off));
                }
            }
            self.blocks[old_tip].last_line_blank = false;
            self.extend_ancestors_source_end(old_tip, self.cur_line_end);
            self.mark_top_modified(old_tip);
            return;
        }

        // Close any unmatched blocks now (and also close any open `List` since we're attaching non-list content)
        if !closed_unmatched {
            self.close_unmatched(matched_depth);
            container_idx = *self.open_stack.last().unwrap();
        }
        if matches!(self.blocks[container_idx].data, BlockData::List { .. }) {
            let new_depth = self.open_stack.len() - 1;
            self.close_unmatched(new_depth);
            container_idx = *self.open_stack.last().unwrap();
        }

        // Clear last_line_blank along active open stack (except when inside code/html)
        for &idx in &self.open_stack {
            if idx != 0 {
                self.blocks[idx].last_line_blank = false;
            }
        }

        let record_lw = self.options.leading_whitespace;
        let lw_base = self.options.leading_whitespace_indent;
        let record_sp = self.options.source_positions;
        let cur_exts = self.options.extensions;
        let cur_line_start = self.cur_line_start;
        let cur_line_end = self.cur_line_end;

        // Attach remaining text to `container_idx`
        match &mut self.blocks[container_idx].data {
            BlockData::Paragraph {
                content,
                line_leading_ws,
                line_source_offsets,
                ..
            } => {
                let lw_str = if record_lw {
                    cur.leading_ws_after_baseline(lw_base)
                } else {
                    String::new()
                };
                cur.advance_to_non_space();
                let doc_off = cur_line_start.saturating_add(cur.pos as u32);
                if !content.is_empty() {
                    content.push('\n');
                }
                let content_off = content.len() as u32;
                cur.push_rest_to(content);
                if record_lw && !lw_str.is_empty() {
                    let line_idx = content[..content_off as usize]
                        .bytes()
                        .filter(|&b| b == b'\n')
                        .count();
                    if line_leading_ws.len() < line_idx {
                        line_leading_ws.resize_with(line_idx, String::new);
                    }
                    line_leading_ws.push(lw_str);
                }
                if record_sp {
                    line_source_offsets.push((content_off, doc_off));
                }
                self.extend_open_source_end(cur_line_end);
                self.mark_top_modified(container_idx);
            }
            BlockData::FencedCode {
                content,
                line_spans,
                ..
            } => {
                let start = content.len() as u32;
                cur.push_rest_to(content);
                let end = content.len() as u32;
                content.push('\n');
                let maybe_line_idx = if self.emit_deltas {
                    let line_idx = line_spans.len();
                    line_spans.push((start, end));
                    Some(line_idx)
                } else {
                    None
                };
                self.extend_open_source_end(cur_line_end);
                if let Some(line_idx) = maybe_line_idx {
                    if let Some(top) = self.top_ancestor(container_idx) {
                        self.blocks[top].revision = self.blocks[top].revision.wrapping_add(1);
                        if top == container_idx {
                            self.deltas.push(BlockDelta::CodeLineAppended { top_idx: top, line_idx });
                        } else {
                            self.deltas.push(BlockDelta::Modified(top));
                        }
                    }
                }
            }
            BlockData::IndentedCode { content } => {
                cur.push_rest_to(content);
                content.push('\n');
                self.extend_open_source_end(cur_line_end);
                self.mark_top_modified(container_idx);
            }
            BlockData::HtmlBlock { html_type, content } => {
                let htype = *html_type;
                let line_start = content.len();
                cur.push_rest_to(content);
                let added_slice_has_end = html_block_end_condition(htype, &content[line_start..]);
                content.push('\n');
                self.extend_open_source_end(cur_line_end);
                self.mark_top_modified(container_idx);
                if added_slice_has_end {
                    let depth = self.open_stack.len() - 1;
                    self.close_unmatched(depth);
                }
            }
            BlockData::Table {
                alignments, rows, ..
            } => {
                let col_count = alignments.len();
                let mut row_line = String::new();
                cur.advance_to_non_space();
                cur.push_rest_to(&mut row_line);
                let mut cells = split_table_row_with_ext(&row_line, cur_exts);
                cells.truncate(col_count);
                while cells.len() < col_count {
                    cells.push(String::new());
                }
                let row_idx = rows.len();
                rows.push(cells);
                self.extend_open_source_end(cur_line_end);
                if self.emit_deltas {
                    if let Some(top) = self.top_ancestor(container_idx) {
                        self.blocks[top].revision = self.blocks[top].revision.wrapping_add(1);
                        if top == container_idx {
                            self.deltas.push(BlockDelta::TableRowAppended { top_idx: top, row_idx });
                        } else {
                            self.deltas.push(BlockDelta::Modified(top));
                        }
                    }
                }
            }
            BlockData::MathBlock { content, .. } => {
                cur.push_rest_to(content);
                content.push('\n');
                self.extend_open_source_end(cur_line_end);
                self.mark_top_modified(container_idx);
            }
            BlockData::SemanticBlock {
                raw_mode: true,
                content,
                ..
            } => {
                cur.push_rest_to(content);
                content.push('\n');
                self.extend_open_source_end(cur_line_end);
                self.mark_top_modified(container_idx);
            }
            _ => {
                // Container accepts a new Paragraph
                let lw_str = if record_lw {
                    cur.leading_ws_after_baseline(lw_base)
                } else {
                    String::new()
                };
                cur.advance_to_non_space();
                let mut doc_off = cur_line_start.saturating_add(cur.pos as u32);
                let mut para_text = String::with_capacity(cur.rest_byte_len());
                cur.push_rest_to(&mut para_text);
                let mut is_task_para = false;

                // Check GFM Task List Item marker if first child of a ListItem
                if self.options.extensions.contains(Extensions::TASK_LISTS)
                    && matches!(self.blocks[container_idx].data, BlockData::ListItem { .. })
                    && self.blocks[container_idx].children.is_empty()
                {
                    if let Some((checked, skip)) = parse_task_list_marker(&para_text) {
                        // Preserve extra spaces/tabs after `[x] ` (Issue #9.10)
                        let after_marker = &para_text[skip..];
                        let extra_len = after_marker
                            .bytes()
                            .take_while(|&b| matches!(b, b' ' | b'\t'))
                            .count();
                        let extra_ws = if extra_len > 0 {
                            String::from(&after_marker[..extra_len])
                        } else {
                            String::new()
                        };
                        if let BlockData::ListItem {
                            task_checked,
                            task_extra_ws,
                            ..
                        } = &mut self.blocks[container_idx].data
                        {
                            *task_checked = Some(checked);
                            *task_extra_ws = extra_ws;
                        }
                        let total_drain = skip + extra_len;
                        para_text.drain(..total_drain);
                        doc_off = doc_off.saturating_add(total_drain as u32);
                        is_task_para = true;
                    }
                }

                let para_start = if container_idx == 0 {
                    cur_line_start
                } else {
                    cur_line_start.saturating_add(cur.pos as u32)
                };
                let line_leading_ws = if record_lw && !is_task_para && !lw_str.is_empty() {
                    vec![lw_str]
                } else {
                    Vec::new()
                };

                let blk = self.alloc_block_at(
                    container_idx,
                    BlockData::Paragraph {
                        content: para_text,
                        line_leading_ws,
                        first_line_source_start: if record_sp { doc_off } else { para_start },
                        line_source_offsets: Vec::new(),
                    },
                    para_start,
                );
                self.open_stack.push(blk);
            }
        }
    }

    /// Finalize all remaining open blocks at end-of-document.
    pub fn finish(&mut self) {
        if self.finished {
            return;
        }
        self.close_unmatched(1);
        self.finished = true;
    }

    /// Close all open blocks at stack depth `>= keep_depth`.
    fn close_unmatched(&mut self, keep_depth: usize) {
        while self.open_stack.len() > keep_depth {
            let idx = self.open_stack.pop().unwrap();
            self.finalize_block(idx);
        }
    }

    fn finalize_block(&mut self, idx: usize) {
        self.blocks[idx].open = false;

        match &mut self.blocks[idx].data {
            BlockData::Paragraph { .. } => {
                let non_empty = self.extract_paragraph_refdefs(idx);
                if !non_empty {
                    self.remove_empty_paragraph(idx);
                    return;
                }
            }
            BlockData::IndentedCode { content } => {
                // CommonMark §4.4: strip trailing blank lines
                while content.ends_with('\n') {
                    let without_nl = &content[..content.len() - 1];
                    let last_line_start = without_nl.rfind('\n').map(|p| p + 1).unwrap_or(0);
                    if without_nl[last_line_start..]
                        .bytes()
                        .all(|b| b == b' ' || b == b'\t')
                    {
                        content.truncate(last_line_start);
                    } else {
                        break;
                    }
                }
            }
            BlockData::MathBlock {
                content,
                raw_opening,
                opening_body_len,
                closed,
                ..
            } => {
                // Issue #5.2: Opt-in strict mode demotes unclosed MathBlock back to Paragraph.
                if !*closed && self.options.require_closed_math {
                    let mut para = core::mem::take(raw_opening);
                    let rest_body = content
                        .get(*opening_body_len..)
                        .unwrap_or("")
                        .trim_end_matches('\n');
                    if !rest_body.is_empty() {
                        if !para.is_empty() {
                            para.push('\n');
                        }
                        para.push_str(rest_body);
                    }
                    self.blocks[idx].data = BlockData::Paragraph {
                        content: para,
                        line_leading_ws: Vec::new(),
                        first_line_source_start: self.blocks[idx].source_start,
                        line_source_offsets: Vec::new(),
                    };
                    self.mark_top_modified(idx);
                }
            }
            BlockData::List { .. } => {
                let is_tight = self.compute_list_tightness(idx);
                if let BlockData::List { tight, .. } = &mut self.blocks[idx].data {
                    if *tight != is_tight {
                        *tight = is_tight;
                        self.mark_top_modified(idx);
                    }
                }
            }
            _ => {}
        }

        if self.blocks[idx].parent == 0 {
            self.push_delta(BlockDelta::Sealed(idx));
        }
    }

    /// Extract any leading link reference definitions from a Paragraph block.
    /// Returns `true` if non-empty paragraph content remains, `false` if entirely consumed.
    fn extract_paragraph_refdefs(&mut self, para_idx: usize) -> bool {
        // Fast path: 99%+ of paragraphs don't begin with `[` (or up to 3 spaces before `[`)
        if let BlockData::Paragraph { content, .. } = &self.blocks[para_idx].data {
            let b = content.as_bytes();
            if b.is_empty() {
                return false;
            }
            if b[0] != b'[' && b[0] != b' ' {
                return true;
            }
        }

        let mut consumed = 0usize;
        let max_defs = self.options.limits.max_link_ref_defs;
        let mut new_defs = Vec::new();

        let win_paths = self.options.windows_paths;
        if let BlockData::Paragraph { content, .. } = &self.blocks[para_idx].data {
            while consumed < content.len() {
                if let Some((label, def, len)) =
                    parse_link_ref_def_with_options(&content[consumed..], win_paths)
                {
                    new_defs.push((label, def));
                    consumed += len;
                } else {
                    break;
                }
            }
        }

        if !new_defs.is_empty() {
            for (label, def) in new_defs {
                let invalidated = self.refs.insert(label, def, max_defs);
                for bid in invalidated {
                    self.push_delta(BlockDelta::InvalidatedByRef(bid));
                }
            }
            let mut new_source_start = None;
            if let BlockData::Paragraph {
                content,
                line_leading_ws,
                first_line_source_start,
                line_source_offsets,
            } = &mut self.blocks[para_idx].data
            {
                let consumed_lines = content[..consumed].bytes().filter(|&b| b == b'\n').count();
                content.drain(..consumed);
                if !line_leading_ws.is_empty() {
                    let drop_n = consumed_lines.min(line_leading_ws.len());
                    line_leading_ws.drain(..drop_n);
                }
                let c32 = consumed as u32;
                if !line_source_offsets.is_empty() {
                    line_source_offsets.retain_mut(|(coff, _)| {
                        if *coff >= c32 {
                            *coff -= c32;
                            true
                        } else {
                            false
                        }
                    });
                    if line_source_offsets.first().is_some_and(|&(coff, _)| coff == 0) {
                        let (_, dstart) = line_source_offsets.remove(0);
                        *first_line_source_start = dstart;
                        new_source_start = Some(dstart);
                    } else {
                        *first_line_source_start = first_line_source_start.saturating_add(c32);
                        new_source_start = Some(*first_line_source_start);
                    }
                } else {
                    *first_line_source_start = first_line_source_start.saturating_add(c32);
                }
                let remaining = !content.bytes().all(|b| matches!(b, b' ' | b'\t' | b'\n'));
                if let Some(s) = new_source_start {
                    self.blocks[para_idx].source_start = s;
                }
                return remaining;
            }
        }

        match &self.blocks[para_idx].data {
            BlockData::Paragraph { content, .. } => {
                !content.bytes().all(|b| matches!(b, b' ' | b'\t' | b'\n'))
            }
            _ => true,
        }
    }

    fn remove_empty_paragraph(&mut self, para_idx: usize) {
        let parent = self.blocks[para_idx].parent;
        if let Some(pos) = self.blocks[parent].children.iter().position(|&c| c == para_idx) {
            self.blocks[parent].children.remove(pos);
        }
        if let Some(&top_open) = self.open_stack.last() {
            if top_open == para_idx {
                self.open_stack.pop();
            }
        }
        if parent == 0 {
            self.push_delta(BlockDelta::Removed(para_idx));
        } else {
            self.mark_top_modified(parent);
        }
    }

    fn try_upgrade_paragraph_to_table(
        &mut self,
        para_idx: usize,
        alignments: Vec<Alignment>,
    ) -> bool {
        let (prior_text, header_line, header_doc_start) = match &self.blocks[para_idx].data {
            BlockData::Paragraph {
                content,
                line_source_offsets,
                ..
            } => {
                if let Some(nl) = content.rfind('\n') {
                    let hstart = line_source_offsets
                        .last()
                        .map(|&(_, d)| d)
                        .unwrap_or(self.cur_line_start);
                    (
                        Some(String::from(&content[..nl])),
                        String::from(&content[nl + 1..]),
                        hstart,
                    )
                } else {
                    (None, content.clone(), self.blocks[para_idx].source_start)
                }
            }
            _ => return false,
        };

        let header_cells = split_table_row_with_ext(&header_line, self.options.extensions);
        if header_cells.len() != alignments.len() {
            return false;
        }

        if let Some(prior) = prior_text {
            // Split paragraph: earlier lines stay as a finalized Paragraph, header + delim become Table!
            let parent = self.blocks[para_idx].parent;
            if let BlockData::Paragraph {
                content,
                line_leading_ws,
                line_source_offsets,
                ..
            } = &mut self.blocks[para_idx].data
            {
                *content = prior;
                let rem_lines = content.bytes().filter(|&b| b == b'\n').count() + 1;
                if line_leading_ws.len() > rem_lines {
                    line_leading_ws.truncate(rem_lines);
                }
                if !line_source_offsets.is_empty() {
                    line_source_offsets.pop();
                }
            }
            self.open_stack.pop();
            self.finalize_block(para_idx);

            let tbl = self.alloc_block(
                parent,
                BlockData::Table {
                    alignments,
                    header: header_cells,
                    rows: Vec::new(),
                },
            );
            self.blocks[tbl].source_start = header_doc_start;
            self.blocks[tbl].source_end = self.cur_line_end;
            self.open_stack.push(tbl);
        } else {
            // Replace the single-line Paragraph directly with Table (preserving stable_id!)
            self.blocks[para_idx].data = BlockData::Table {
                alignments,
                header: header_cells,
                rows: Vec::new(),
            };
            self.extend_ancestors_source_end(para_idx, self.cur_line_end);
            self.mark_top_modified(para_idx);
        }
        true
    }

    /// CommonMark §5.3 exact tight/loose list check.
    fn compute_list_tightness(&self, list_idx: usize) -> bool {
        let items = &self.blocks[list_idx].children;
        for (i, &item_idx) in items.iter().enumerate() {
            // 1. Blank line directly separating two list items
            if i + 1 < items.len() && self.ends_with_blank_line(item_idx) {
                return false;
            }
            // 2. Blank line directly separating two block children inside a list item
            let children = &self.blocks[item_idx].children;
            for j in 0..children.len().saturating_sub(1) {
                if self.ends_with_blank_line(children[j]) {
                    return false;
                }
            }
        }
        true
    }

    fn ends_with_blank_line(&self, mut idx: usize) -> bool {
        loop {
            if self.blocks[idx].last_line_blank {
                return true;
            }
            match &self.blocks[idx].data {
                BlockData::List { .. } | BlockData::ListItem { .. } => {
                    if let Some(&last) = self.blocks[idx].children.last() {
                        idx = last;
                    } else {
                        return false;
                    }
                }
                _ => return false,
            }
        }
    }
}

// ============================================================================
// Block Starter & Closer Recognizers (CommonMark 0.31.2 + GFM 0.29 + AI)
// ============================================================================

fn parse_atx_heading(s: &str) -> Option<(u8, &str, usize)> {
    let bytes = s.as_bytes();
    let mut hashes = 0usize;
    while hashes < bytes.len() && bytes[hashes] == b'#' {
        hashes += 1;
    }
    if hashes == 0 || hashes > 6 {
        return None;
    }
    if hashes < bytes.len() && !matches!(bytes[hashes], b' ' | b'\t') {
        return None;
    }

    let mut lead = hashes;
    while lead < bytes.len() && matches!(bytes[lead], b' ' | b'\t') {
        lead += 1;
    }
    let mut content = s[lead..].trim_end_matches(|c| c == ' ' || c == '\t');

    // Optional closing sequence of '#' preceded by space/tab (or whole content is '#')
    let cbytes = content.as_bytes();
    let mut end = cbytes.len();
    while end > 0 && cbytes[end - 1] == b'#' {
        end -= 1;
    }
    if end < cbytes.len() {
        if end == 0 {
            content = "";
        } else if matches!(cbytes[end - 1], b' ' | b'\t') {
            content = content[..end].trim_end_matches(|c| c == ' ' || c == '\t');
        }
    }

    Some((hashes as u8, content, lead))
}

fn parse_setext_underline(s: &str) -> Option<u8> {
    let bytes = s.as_bytes();
    if bytes.is_empty() {
        return None;
    }
    let ch = bytes[0];
    if ch != b'=' && ch != b'-' {
        return None;
    }
    let mut i = 1;
    while i < bytes.len() && bytes[i] == ch {
        i += 1;
    }
    while i < bytes.len() && matches!(bytes[i], b' ' | b'\t') {
        i += 1;
    }
    if i == bytes.len() {
        Some(if ch == b'=' { 1 } else { 2 })
    } else {
        None
    }
}

fn is_thematic_break(s: &str) -> bool {
    let bytes = s.as_bytes();
    if bytes.len() < 3 {
        return false;
    }
    let ch = bytes[0];
    if !matches!(ch, b'-' | b'*' | b'_') {
        return false;
    }
    let mut count = 0usize;
    for &b in bytes {
        if b == ch {
            count += 1;
        } else if !matches!(b, b' ' | b'\t') {
            return false;
        }
    }
    count >= 3
}

fn parse_opening_code_fence(s: &str) -> Option<(u8, usize, &str)> {
    let bytes = s.as_bytes();
    if bytes.len() < 3 {
        return None;
    }
    let ch = bytes[0];
    if ch != b'`' && ch != b'~' {
        return None;
    }
    let mut len = 0;
    while len < bytes.len() && bytes[len] == ch {
        len += 1;
    }
    if len < 3 {
        return None;
    }
    let info = &s[len..];
    // Backtick fence info strings cannot contain backticks (CommonMark §4.5)
    if ch == b'`' && info.as_bytes().contains(&b'`') {
        return None;
    }
    Some((ch, len, info.trim_matches(|c| c == ' ' || c == '\t')))
}

fn is_closing_code_fence(s: &str, fence_char: u8, min_len: usize) -> bool {
    let bytes = s.as_bytes();
    let mut i = 0;
    while i < bytes.len() && bytes[i] == fence_char {
        i += 1;
    }
    if i < min_len {
        return false;
    }
    while i < bytes.len() && matches!(bytes[i], b' ' | b'\t') {
        i += 1;
    }
    i == bytes.len()
}

struct ParsedFenceMeta {
    info: String,
    lang: String,
    title: Option<String>,
    highlight_lines: Vec<(u32, u32)>,
    show_line_numbers: bool,
    kind: FenceKind,
}

#[cold]
#[inline(never)]
fn parse_fence_meta(
    raw_info: &str,
    parse_metadata: bool,
    diagram_langs: &[String],
) -> ParsedFenceMeta {
    let info = unescape_string(raw_info);
    let lang_end = info
        .find(|c: char| matches!(c, ' ' | '\t'))
        .unwrap_or(info.len());
    let lang = String::from(&info[..lang_end]);

    let kind = if parse_metadata
        && diagram_langs
            .iter()
            .any(|d| d.eq_ignore_ascii_case(&lang))
    {
        FenceKind::Diagram
    } else {
        FenceKind::Code
    };

    let mut title = None;
    let mut highlight_lines = Vec::new();
    let mut show_line_numbers = false;

    if parse_metadata && lang_end < info.len() {
        let rest = info[lang_end..].trim();
        let mut cur = rest;
        while !cur.is_empty() {
            cur = cur.trim_start();
            if cur.starts_with("title=\"") {
                if let Some(end_q) = cur[7..].find('"') {
                    title = Some(String::from(&cur[7..7 + end_q]));
                    cur = &cur[7 + end_q + 1..];
                    continue;
                }
            } else if cur.starts_with('{') {
                if let Some(end_b) = cur.find('}') {
                    let spec = &cur[1..end_b];
                    for part in spec.split(',') {
                        let p = part.trim();
                        if let Some((a, b)) = p.split_once('-') {
                            if let (Ok(s), Ok(e)) = (a.trim().parse::<u32>(), b.trim().parse::<u32>())
                            {
                                highlight_lines.push((s, e));
                            }
                        } else if let Ok(n) = p.parse::<u32>() {
                            highlight_lines.push((n, n));
                        }
                    }
                    cur = &cur[end_b + 1..];
                    continue;
                }
            }
            let next_sp = cur.find(|c: char| c.is_ascii_whitespace()).unwrap_or(cur.len());
            let tok = &cur[..next_sp];
            if tok == "showLineNumbers" || tok == "linenos" {
                show_line_numbers = true;
            }
            cur = &cur[next_sp..];
        }
    }

    ParsedFenceMeta {
        info,
        lang,
        title,
        highlight_lines,
        show_line_numbers,
        kind,
    }
}

struct ListMarker {
    kind: ListKind,
    delimiter: u8,
    start: u32,
    marker_bytes: usize,
}

fn parse_list_marker(s: &str, interrupting_para: bool) -> Option<ListMarker> {
    let bytes = s.as_bytes();
    if bytes.is_empty() {
        return None;
    }

    let (kind, delimiter, start, marker_bytes) = match bytes[0] {
        b'-' | b'+' | b'*' => (ListKind::Bullet, bytes[0], 1u32, 1usize),
        b'0'..=b'9' => {
            let mut i = 0;
            while i < bytes.len() && i < 9 && bytes[i].is_ascii_digit() {
                i += 1;
            }
            if i == 0 || i >= bytes.len() || !matches!(bytes[i], b'.' | b')') {
                return None;
            }
            let delim = bytes[i];
            let num: u32 = s[..i].parse().ok()?;
            // CommonMark §5.2: only ordered list starting with 1 can interrupt a paragraph
            if interrupting_para && num != 1 {
                return None;
            }
            (ListKind::Ordered, delim, num, i + 1)
        }
        _ => return None,
    };

    // Must be followed by space, tab, or EOL
    if marker_bytes < bytes.len() && !matches!(bytes[marker_bytes], b' ' | b'\t') {
        return None;
    }

    // CommonMark §5.2: an empty list item cannot interrupt a paragraph
    if interrupting_para {
        let rest_blank = bytes[marker_bytes..]
            .iter()
            .all(|&b| matches!(b, b' ' | b'\t'));
        if rest_blank {
            return None;
        }
    }

    Some(ListMarker {
        kind,
        delimiter,
        start,
        marker_bytes,
    })
}

#[cold]
#[inline(never)]
fn detect_html_block_start(s: &str, interrupting_para: bool) -> Option<u8> {
    let bytes = s.as_bytes();
    if bytes.len() < 2 || bytes[0] != b'<' {
        return None;
    }

    // Type 2: <!--
    if bytes.starts_with(b"<!--") {
        return Some(2);
    }
    // Type 3: <?
    if bytes.starts_with(b"<?") {
        return Some(3);
    }
    // Type 5: <![CDATA[
    if bytes.starts_with(b"<![CDATA[") {
        return Some(5);
    }
    // Type 4: <![A-Za-z]
    if bytes.len() >= 3 && bytes[1] == b'!' && bytes[2].is_ascii_alphabetic() {
        return Some(4);
    }

    // Type 1: <pre, <script, <style, <textarea (case-insensitive) followed by space/tab/>/EOL
    for tag in [b"<pre".as_slice(), b"<script", b"<style", b"<textarea"] {
        if starts_with_ignore_ascii_case(bytes, tag) {
            if bytes.len() == tag.len()
                || matches!(bytes[tag.len()], b' ' | b'\t' | b'>')
            {
                return Some(1);
            }
        }
    }

    // Type 6: <tag or </tag where tag is in HTML_BLOCK_TYPE6_TAGS, followed by ws, EOL, >, or />
    {
        let start = if bytes[1] == b'/' { 2 } else { 1 };
        let mut end = start;
        while end < bytes.len() && bytes[end].is_ascii_alphanumeric() {
            end += 1;
        }
        if end > start && is_html_block_type6_tag(&bytes[start..end]) {
            if end == bytes.len()
                || matches!(bytes[end], b' ' | b'\t' | b'>')
                || (bytes[end] == b'/' && end + 1 < bytes.len() && bytes[end + 1] == b'>')
            {
                return Some(6);
            }
        }
    }

    // Type 7: complete open tag (not pre/script/style/textarea) or closing tag + only ws to EOL
    // Cannot interrupt a paragraph!
    if !interrupting_para {
        if let Some(len) = scan_html_open_tag(bytes) {
            if bytes[len..].iter().all(|&b| matches!(b, b' ' | b'\t')) {
                // Exclude pre/script/style/textarea (already handled by type 1 unless followed by /)
                let mut t_end = 1;
                while t_end < len && (bytes[t_end].is_ascii_alphanumeric() || bytes[t_end] == b'-') {
                    t_end += 1;
                }
                let tname = &bytes[1..t_end];
                let is_t1 = tname.eq_ignore_ascii_case(b"pre")
                    || tname.eq_ignore_ascii_case(b"script")
                    || tname.eq_ignore_ascii_case(b"style")
                    || tname.eq_ignore_ascii_case(b"textarea");
                if !is_t1 {
                    return Some(7);
                }
            }
        } else if let Some(len) = scan_html_closing_tag(bytes) {
            if bytes[len..].iter().all(|&b| matches!(b, b' ' | b'\t')) {
                return Some(7);
            }
        }
    }

    None
}

fn html_block_end_condition(html_type: u8, line: &str) -> bool {
    let bytes = line.as_bytes();
    match html_type {
        1 => {
            contains_ignore_ascii_case(bytes, b"</pre>")
                || contains_ignore_ascii_case(bytes, b"</script>")
                || contains_ignore_ascii_case(bytes, b"</style>")
                || contains_ignore_ascii_case(bytes, b"</textarea>")
        }
        2 => line.contains("-->"),
        3 => line.contains("?>"),
        4 => line.contains('>'),
        5 => line.contains("]]>"),
        _ => false,
    }
}

fn contains_ignore_ascii_case(haystack: &[u8], needle: &[u8]) -> bool {
    if needle.len() > haystack.len() {
        return false;
    }
    haystack
        .windows(needle.len())
        .any(|w| w.eq_ignore_ascii_case(needle))
}

// --- GFM Tables ---

pub fn split_table_row(line: &str) -> Vec<String> {
    split_table_row_with_ext(line, Extensions::GFM)
}

/// Split a GFM table row into trimmed cells, skipping unescaped `|` inside matched
/// backtick code spans, balanced Markdown link destinations `](...)`, and (when math
/// extensions are active) inline `$...$` / `$$...$$` / `\(...\)` math spans (Issue #1).
/// Strictly $O(N)$ linear time even on pathological unclosed delimiters.
pub fn split_table_row_with_ext(line: &str, exts: Extensions) -> Vec<String> {
    let trimmed = line.trim_matches(|c| c == ' ' || c == '\t');
    let bytes = trimmed.as_bytes();
    let mut start = 0;
    let mut end = bytes.len();

    if start < end && bytes[start] == b'|' {
        start += 1;
    }
    // Strip trailing unescaped '|'
    if end > start && bytes[end - 1] == b'|' {
        let mut bs = 0usize;
        let mut k = end - 1;
        while k > start && bytes[k - 1] == b'\\' {
            bs += 1;
            k -= 1;
        }
        if bs % 2 == 0 {
            end -= 1;
        }
    }

    let inner = &trimmed[start..end];
    let ibytes = inner.as_bytes();
    let math_dollar = exts.contains(Extensions::MATH_DOLLAR);
    let math_latex = exts.contains(Extensions::MATH_LATEX_DELIMS);

    // Zero-copy fast path: no `\`, no `` ` ``, and no `$` (when math_dollar is active).
    if crate::simd::find_byte(ibytes, b'\\').is_none()
        && crate::simd::find_byte(ibytes, b'`').is_none()
        && (!math_dollar || crate::simd::find_byte(ibytes, b'$').is_none())
    {
        let mut cells = Vec::new();
        for part in inner.split('|') {
            cells.push(String::from(part.trim_matches(|c| c == ' ' || c == '\t')));
        }
        return cells;
    }

    let mut cells = Vec::new();
    let mut cur = String::new();
    let mut i = 0;
    let mut seg = 0;
    let mut unmatched_bt_mask: u64 = 0;
    let mut no_more_single_dollar = false;
    let mut no_more_double_dollar = false;
    let mut no_more_latex_paren = false;

    while i < ibytes.len() {
        match ibytes[i] {
            b'\\' => {
                if i + 1 < ibytes.len() && ibytes[i + 1] == b'|' {
                    cur.push_str(&inner[seg..i]);
                    cur.push('|');
                    i += 2;
                    seg = i;
                } else if math_latex
                    && !no_more_latex_paren
                    && i + 1 < ibytes.len()
                    && ibytes[i + 1] == b'('
                {
                    if let Some(rel) = find_table_latex_close(&ibytes[i + 2..], b')') {
                        i = i + 2 + rel + 2;
                    } else {
                        no_more_latex_paren = true;
                        i += 2;
                    }
                } else {
                    i += 1;
                }
            }
            b'`' => {
                let run_start = i;
                while i < ibytes.len() && ibytes[i] == b'`' {
                    i += 1;
                }
                let ticks = i - run_start;
                let bit = if ticks <= 64 { Some(1u64 << (ticks - 1)) } else { None };
                if bit.is_some_and(|b| (unmatched_bt_mask & b) != 0) {
                    continue;
                }
                if let Some(close_end) = find_matching_backticks(ibytes, i, ticks) {
                    // Preserve `\|` -> `|` inside code spans for GFM Example 200 (`| b `\|` az |`)
                    // while keeping bare `|` inside the code span as literal text (Issue #1).
                    cur.push_str(&inner[seg..run_start]);
                    push_unescaped_table_pipes(&inner[run_start..close_end], &mut cur);
                    i = close_end;
                    seg = i;
                } else if let Some(b) = bit {
                    unmatched_bt_mask |= b;
                }
            }
            b']' if i + 1 < ibytes.len() && ibytes[i + 1] == b'(' => {
                // Skip balanced Markdown link destination `](...)` (if it contains no unescaped `|`)
                // so `$` inside a URL like `[a](https://example.com/$x)` cannot pair across columns.
                if let Some(dest_end) = scan_table_link_dest(ibytes, i + 1) {
                    i = dest_end;
                } else {
                    i += 1;
                }
            }
            b'$' if math_dollar => {
                if i + 1 < ibytes.len() && ibytes[i + 1] == b'$' {
                    if !no_more_double_dollar {
                        if let Some(close_end) = find_table_double_dollar(ibytes, i + 2) {
                            i = close_end;
                            continue;
                        } else {
                            no_more_double_dollar = true;
                        }
                    }
                    i += 2;
                } else if !no_more_single_dollar
                    && i + 1 < ibytes.len()
                    && !matches!(ibytes[i + 1], b' ' | b'\t')
                {
                    match find_table_single_dollar(ibytes, i + 1) {
                        TableDollarResult::Closed(close_end) => {
                            i = close_end;
                        }
                        TableDollarResult::Aborted => {
                            i += 1;
                        }
                        TableDollarResult::Eof => {
                            no_more_single_dollar = true;
                            i += 1;
                        }
                    }
                } else {
                    i += 1;
                }
            }
            b'|' => {
                cur.push_str(&inner[seg..i]);
                cells.push(String::from(cur.trim_matches(|c| c == ' ' || c == '\t')));
                cur.clear();
                i += 1;
                seg = i;
            }
            _ => i += 1,
        }
    }
    cur.push_str(&inner[seg..]);
    cells.push(String::from(cur.trim_matches(|c| c == ' ' || c == '\t')));
    cells
}

fn push_unescaped_table_pipes(s: &str, out: &mut String) {
    let bytes = s.as_bytes();
    let mut i = 0;
    let mut seg = 0;
    while i < bytes.len() {
        if bytes[i] == b'\\' && i + 1 < bytes.len() && bytes[i + 1] == b'|' {
            out.push_str(&s[seg..i]);
            out.push('|');
            i += 2;
            seg = i;
        } else {
            i += 1;
        }
    }
    out.push_str(&s[seg..]);
}

fn find_matching_backticks(bytes: &[u8], start: usize, ticks: usize) -> Option<usize> {
    let mut scan = start;
    while scan < bytes.len() {
        if let Some(rel) = crate::simd::find_byte(&bytes[scan..], b'`') {
            let run_start = scan + rel;
            let mut run_end = run_start;
            while run_end < bytes.len() && bytes[run_end] == b'`' {
                run_end += 1;
            }
            if run_end - run_start == ticks {
                return Some(run_end);
            }
            scan = run_end;
        } else {
            break;
        }
    }
    None
}

fn scan_table_link_dest(bytes: &[u8], open_paren: usize) -> Option<usize> {
    if bytes.get(open_paren) != Some(&b'(') {
        return None;
    }
    let mut i = open_paren + 1;
    let mut depth = 1u32;
    while i < bytes.len() {
        match bytes[i] {
            b'\\' if i + 1 < bytes.len() => i += 2,
            b'|' => return None, // unescaped table cell separator breaks link destination
            b'(' => {
                depth += 1;
                if depth > 32 {
                    return None;
                }
                i += 1;
            }
            b')' => {
                depth -= 1;
                i += 1;
                if depth == 0 {
                    return Some(i);
                }
            }
            _ => i += 1,
        }
    }
    None
}

fn find_table_latex_close(bytes: &[u8], close_byte: u8) -> Option<usize> {
    let mut i = 0;
    while i + 1 < bytes.len() {
        if bytes[i] == b'\\' && bytes[i + 1] == close_byte {
            return Some(i);
        }
        i += 1;
    }
    None
}

fn find_table_double_dollar(bytes: &[u8], start: usize) -> Option<usize> {
    let mut i = start;
    while i + 1 < bytes.len() {
        if bytes[i] == b'\\' {
            i += 2;
            continue;
        }
        if bytes[i] == b'$' && bytes[i + 1] == b'$' {
            return Some(i + 2);
        }
        i += 1;
    }
    None
}

enum TableDollarResult {
    Closed(usize),
    Aborted,
    Eof,
}

fn find_table_single_dollar(bytes: &[u8], start: usize) -> TableDollarResult {
    let mut i = start;
    let mut bracket_depth: usize = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'\\' if i + 1 < bytes.len() => i += 2,
            b'`' => {
                // Skip matched code spans inside table cell scan
                let run_start = i;
                while i < bytes.len() && bytes[i] == b'`' {
                    i += 1;
                }
                let ticks = i - run_start;
                if let Some(close_end) = find_matching_backticks(bytes, i, ticks) {
                    i = close_end;
                }
            }
            b'[' => {
                bracket_depth += 1;
                i += 1;
            }
            b']' => {
                if i + 1 < bytes.len() && bytes[i + 1] == b'(' {
                    if let Some(dest_end) = scan_table_link_dest(bytes, i + 1) {
                        if bracket_depth == 0 {
                            return TableDollarResult::Aborted;
                        }
                        bracket_depth -= 1;
                        i = dest_end;
                        continue;
                    }
                }
                bracket_depth = bracket_depth.saturating_sub(1);
                i += 1;
            }
            b'$' => {
                let prev = bytes[i - 1];
                let next = bytes.get(i + 1).copied();
                let next_is_digit = next.is_some_and(|b| b.is_ascii_digit());
                let prev_is_ws = matches!(prev, b' ' | b'\t');
                let env_var_boundary =
                    matches!(prev, b'/' | b',' | b'-' | b'[' | b'(' | b'.' | b'{' | b':' | b'=')
                        && next.is_some_and(|b| b.is_ascii_alphabetic() || b == b'_');
                let link_math_opener =
                    prev == b'[' && i >= 2 && bytes[i - 2].is_ascii_whitespace();
                if !prev_is_ws && !next_is_digit && !env_var_boundary && !link_math_opener {
                    return TableDollarResult::Closed(i + 1);
                }
                // Encountered an invalid unescaped `$` (currency, env var, or spaced `$`): abort!
                return TableDollarResult::Aborted;
            }
            _ => i += 1,
        }
    }
    TableDollarResult::Eof
}

#[cold]
#[inline(never)]
fn parse_table_delimiter_row(line: &str, max_cols: usize) -> Option<Vec<Alignment>> {
    let trimmed = line.trim_matches(|c| c == ' ' || c == '\t');
    if trimmed.is_empty() {
        return None;
    }
    // Must contain only |, -, :, space, tab, and at least one '-'
    let mut has_dash = false;
    for b in trimmed.bytes() {
        match b {
            b'-' => has_dash = true,
            b'|' | b':' | b' ' | b'\t' => {}
            _ => return None,
        }
    }
    if !has_dash {
        return None;
    }

    let mut inner = trimmed;
    if let Some(s) = inner.strip_prefix('|') {
        inner = s;
    }
    if let Some(s) = inner.strip_suffix('|') {
        inner = s;
    }

    let mut aligns = Vec::new();
    for raw_cell in inner.split('|') {
        if aligns.len() >= max_cols {
            return None;
        }
        let cell = raw_cell.trim_matches(|c| c == ' ' || c == '\t');
        if cell.is_empty() {
            return None;
        }
        let left = cell.starts_with(':');
        let right = cell.ends_with(':');
        let mid = &cell[usize::from(left)..cell.len() - usize::from(right)];
        if mid.is_empty() || !mid.bytes().all(|b| b == b'-') {
            return None;
        }
        let align = match (left, right) {
            (true, true) => Alignment::Center,
            (true, false) => Alignment::Left,
            (false, true) => Alignment::Right,
            (false, false) => Alignment::None,
        };
        aligns.push(align);
    }

    if aligns.is_empty() {
        None
    } else {
        Some(aligns)
    }
}

// --- GFM Task List Item ---

fn parse_task_list_marker(s: &str) -> Option<(bool, usize)> {
    let bytes = s.as_bytes();
    if bytes.len() < 4 || bytes[0] != b'[' || bytes[2] != b']' {
        return None;
    }
    if !matches!(bytes[3], b' ' | b'\t') {
        return None;
    }
    match bytes[1] {
        b' ' => Some((false, 4)),
        b'x' | b'X' => Some((true, 4)),
        _ => None,
    }
}

// --- AI Extensions: GitHub Alerts, Math Blocks, Semantic XML Blocks, Footnote Defs ---

fn parse_github_alert_marker(s: &str) -> Option<AlertKind> {
    let trimmed = s.trim_matches(|c| c == ' ' || c == '\t');
    match trimmed {
        "[!NOTE]" | "[!note]" => Some(AlertKind::Note),
        "[!TIP]" | "[!tip]" => Some(AlertKind::Tip),
        "[!IMPORTANT]" | "[!important]" => Some(AlertKind::Important),
        "[!WARNING]" | "[!warning]" => Some(AlertKind::Warning),
        "[!CAUTION]" | "[!caution]" => Some(AlertKind::Caution),
        _ => None,
    }
}

#[cold]
#[inline(never)]
fn parse_opening_math_block<'a>(
    s: &'a str,
    exts: &Extensions,
) -> Option<(MathBlockDelim, &'a str, bool)> {
    let trimmed = s.trim_end_matches(|c| c == ' ' || c == '\t');
    if exts.contains(Extensions::MATH_DOLLAR) && trimmed.starts_with("$$") {
        let after = &trimmed[2..];
        if after.is_empty() {
            return Some((MathBlockDelim::Dollar, "", false));
        }
        // Single-line `$$ expr $$`
        if let Some(inner) = after.strip_suffix("$$") {
            return Some((MathBlockDelim::Dollar, inner.trim(), true));
        }
        return Some((MathBlockDelim::Dollar, after.trim_start(), false));
    }
    if exts.contains(Extensions::MATH_LATEX_DELIMS) && trimmed.starts_with("\\[") {
        let after = &trimmed[2..];
        if after.is_empty() {
            return Some((MathBlockDelim::Bracket, "", false));
        }
        if let Some(inner) = after.strip_suffix("\\]") {
            return Some((MathBlockDelim::Bracket, inner.trim(), true));
        }
        // Issue #5.1: Do not open a multi-line MathBlock when `\[` has trailing text without `\]`
        // (e.g. escaped `\[Note] Identity` followed by a setext underline `=`).
        return None;
    }
    None
}

/// Parse an allowlisted remark-style leaf directive: `::name[label]{attrs}` (Issue #9.7).
#[cold]
#[inline(never)]
fn parse_leaf_directive(
    s: &str,
    allowlist: &[String],
) -> Option<(String, String, Vec<(String, String)>)> {
    let bytes = s.as_bytes();
    if bytes.len() < 3 || bytes[0] != b':' || bytes[1] != b':' || bytes[2] == b':' {
        return None;
    }
    if !bytes[2].is_ascii_alphabetic() {
        return None;
    }
    let mut i = 3;
    while i < bytes.len()
        && (bytes[i].is_ascii_alphanumeric() || matches!(bytes[i], b'-' | b'_'))
    {
        i += 1;
    }
    let name = &s[2..i];
    if !allowlist.iter().any(|allowed| allowed == name) {
        return None;
    }

    let mut label = String::new();
    if i < bytes.len() && bytes[i] == b'[' {
        i += 1;
        let mut depth = 1u32;
        let l_start = i;
        while i < bytes.len() {
            if bytes[i] == b'\\' && i + 1 < bytes.len() {
                i += 2;
                continue;
            }
            if bytes[i] == b'[' {
                depth += 1;
            } else if bytes[i] == b']' {
                depth -= 1;
                if depth == 0 {
                    label = unescape_string(&s[l_start..i]);
                    i += 1;
                    break;
                }
            }
            i += 1;
        }
        if depth != 0 {
            return None;
        }
    }

    let mut attrs = Vec::new();
    if i < bytes.len() && bytes[i] == b'{' {
        i += 1;
        let a_start = i;
        let mut quote: Option<u8> = None;
        let mut closed = false;
        while i < bytes.len() {
            let b = bytes[i];
            if let Some(q) = quote {
                if b == b'\\' && i + 1 < bytes.len() {
                    i += 2;
                    continue;
                }
                if b == q {
                    quote = None;
                }
            } else if b == b'"' || b == b'\'' {
                quote = Some(b);
            } else if b == b'}' {
                attrs = parse_directive_attrs(&s[a_start..i]);
                i += 1;
                closed = true;
                break;
            }
            i += 1;
        }
        if !closed {
            return None;
        }
    }

    // Only trailing spaces/tabs allowed after a leaf directive
    if bytes[i..].iter().any(|&b| !matches!(b, b' ' | b'\t')) {
        return None;
    }

    Some((String::from(name), label, attrs))
}

fn is_closing_math_fence(s: &str, delim: MathBlockDelim) -> bool {
    let trimmed = s.trim_matches(|c| c == ' ' || c == '\t');
    match delim {
        MathBlockDelim::Dollar => trimmed == "$$",
        MathBlockDelim::Bracket => trimmed == "\\]",
    }
}

#[cold]
#[inline(never)]
fn parse_opening_semantic_tag<'a>(
    s: &'a str,
    configs: &[crate::config::SemanticTagConfig],
) -> Option<(String, Vec<(String, String)>, bool, &'a str, bool)> {
    let bytes = s.as_bytes();
    if bytes.len() < 3 || bytes[0] != b'<' || bytes[1] == b'/' {
        return None;
    }
    let mut i = 1;
    while i < bytes.len()
        && (bytes[i].is_ascii_alphanumeric() || matches!(bytes[i], b'-' | b'_' | b':'))
    {
        i += 1;
    }
    let tag_name = &s[1..i];
    let cfg = configs
        .iter()
        .find(|c| c.name.eq_ignore_ascii_case(tag_name))?;

    // Find closing '>'
    let close_gt = s[i..].find('>')? + i;
    let attr_str = s[i..close_gt].trim();
    let self_closing_slash = attr_str.ends_with('/');
    let attr_clean = if self_closing_slash {
        attr_str[..attr_str.len() - 1].trim()
    } else {
        attr_str
    };
    let attrs = parse_xml_attrs(attr_clean);
    let raw_mode = cfg.mode == SemanticTagMode::RawBody;
    let after = s[close_gt + 1..].trim_matches(|c| c == ' ' || c == '\t');

    if self_closing_slash {
        return Some((cfg.name.clone(), attrs, raw_mode, "", true));
    }

    // Check single-line `<tag>body</tag>`
    let closing_pat = alloc::format!("</{}>", cfg.name);
    if after.len() >= closing_pat.len()
        && after[after.len() - closing_pat.len()..].eq_ignore_ascii_case(&closing_pat)
    {
        let body = &after[..after.len() - closing_pat.len()];
        return Some((cfg.name.clone(), attrs, raw_mode, body, true));
    }

    if !after.is_empty() && !raw_mode {
        // Inline content on same line as opening tag not yet closed
        return Some((cfg.name.clone(), attrs, raw_mode, after, false));
    }

    Some((cfg.name.clone(), attrs, raw_mode, after, false))
}

fn is_closing_semantic_tag(s: &str, tag_name: &str) -> bool {
    let trimmed = s.trim_matches(|c| c == ' ' || c == '\t');
    if !trimmed.starts_with("</") || !trimmed.ends_with('>') {
        return false;
    }
    let inner = trimmed[2..trimmed.len() - 1].trim();
    inner.eq_ignore_ascii_case(tag_name)
}

fn parse_xml_attrs(s: &str) -> Vec<(String, String)> {
    let mut attrs = Vec::new();
    let bytes = s.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        let k_start = i;
        while i < bytes.len() && !matches!(bytes[i], b'=' | b' ' | b'\t') {
            i += 1;
        }
        let key = &s[k_start..i];
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i < bytes.len() && bytes[i] == b'=' {
            i += 1;
            while i < bytes.len() && bytes[i].is_ascii_whitespace() {
                i += 1;
            }
            if i < bytes.len() && (bytes[i] == b'"' || bytes[i] == b'\'') {
                let q = bytes[i];
                i += 1;
                let v_start = i;
                while i < bytes.len() && bytes[i] != q {
                    i += 1;
                }
                attrs.push((String::from(key), String::from(&s[v_start..i])));
                if i < bytes.len() {
                    i += 1;
                }
            } else {
                let v_start = i;
                while i < bytes.len() && !bytes[i].is_ascii_whitespace() {
                    i += 1;
                }
                attrs.push((String::from(key), String::from(&s[v_start..i])));
            }
        } else if !key.is_empty() {
            attrs.push((String::from(key), String::new()));
        }
    }
    attrs
}

fn parse_footnote_def_start(s: &str) -> Option<(String, usize)> {
    let bytes = s.as_bytes();
    if bytes.len() < 5 || bytes[0] != b'[' || bytes[1] != b'^' {
        return None;
    }
    let mut i = 2;
    while i < bytes.len() && bytes[i] != b']' {
        if matches!(bytes[i], b' ' | b'\t' | b'\n' | b'[' | b'^') {
            return None;
        }
        i += 1;
    }
    if i == 2 || i + 1 >= bytes.len() || bytes[i] != b']' || bytes[i + 1] != b':' {
        return None;
    }
    Some((String::from(&s[2..i]), i + 2))
}
