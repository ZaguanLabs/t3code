//! Guaranteed linear-time $O(N)$ CommonMark 0.31.2 + GFM 0.29 + AI-Era inline parser
//! with zero-copy `Cow<'a, str>` text borrowing and `ProvisionalMode::SmartHeal` support.

use crate::config::{Extensions, Options, ProvisionalMode};
use crate::ir::BlockId;
use crate::refdef::{FootnoteDefs, RefIndex, parse_link_destination, parse_link_title};
use crate::simd::find_any_lut_mask;
use crate::util::{
    decode_entities_only, decode_entity, is_ascii_punctuation, is_cjk_char, is_cm_punctuation,
    is_cm_whitespace, is_script_autolink_boundary, is_windows_path_str, normalize_label,
    parse_directive_attrs, scan_html_closing_tag, scan_html_open_tag, unescape_string,
};
use alloc::borrow::Cow;
use alloc::string::String;
use alloc::vec::Vec;

/// Zero-copy structured inline AST node borrowing directly from block source slices whenever possible.
#[derive(Clone, Eq, PartialEq, Debug)]
pub enum Inline<'a> {
    Text(Cow<'a, str>),
    SoftBreak,
    HardBreak,
    CodeSpan {
        code: Cow<'a, str>,
        provisional: bool,
    },
    Emph {
        children: Vec<Inline<'a>>,
        provisional: bool,
    },
    Strong {
        children: Vec<Inline<'a>>,
        provisional: bool,
    },
    Strikethrough {
        children: Vec<Inline<'a>>,
        provisional: bool,
    },
    Link {
        url: Cow<'a, str>,
        title: Option<Cow<'a, str>>,
        children: Vec<Inline<'a>>,
        provisional: bool,
        span: Option<(u32, u32)>,
    },
    Image {
        url: Cow<'a, str>,
        title: Option<Cow<'a, str>>,
        alt_children: Vec<Inline<'a>>,
        provisional: bool,
        span: Option<(u32, u32)>,
    },
    HtmlInline(&'a str),
    InlineMath {
        tex: &'a str,
        provisional: bool,
        span: Option<(u32, u32)>,
    },
    DisplayMath {
        tex: &'a str,
        provisional: bool,
        span: Option<(u32, u32)>,
    },
    FootnoteRef {
        label: &'a str,
    },
    Citation {
        text: &'a str,
    },
    Directive {
        name: &'a str,
        children: Vec<Inline<'a>>,
        attrs: Vec<(String, String)>,
        span: Option<(u32, u32)>,
    },
}

/// Context for resolving references and recording unresolved labels in `StrictEventual` mode.
pub struct InlineContext<'a> {
    pub options: &'a Options,
    pub refs: &'a mut RefIndex,
    pub footnote_defs: &'a FootnoteDefs,
    pub block_id: BlockId,
    /// True when parsing an unsealed streaming frontier tail (enables `SmartHeal`).
    pub is_live_tail: bool,
    /// True if unresolved labels should be recorded for `StrictEventual` back-patching.
    pub track_unresolved: bool,
}

struct RawNode<'a> {
    inline: Inline<'a>,
    prev: Option<usize>,
    next: Option<usize>,
    alive: bool,
}

struct Delimiter {
    node_idx: usize,
    delim_char: u8,
    len: usize,
    orig_len: usize,
    can_open: bool,
    can_close: bool,
    active: bool,
    prev: Option<usize>,
    next: Option<usize>,
}

struct Bracket {
    node_idx: usize,
    byte_pos: usize,
    is_image: bool,
    active: bool,
    bracket_after: bool,
    delim_bottom: Option<usize>,
}

const TRIG_BASE: u8 = 1 << 0;
const TRIG_TILDE: u8 = 1 << 1;
const TRIG_DOLLAR: u8 = 1 << 2;
const TRIG_AT: u8 = 1 << 3;
const TRIG_COLON: u8 = 1 << 4;
const TRIG_W: u8 = 1 << 5;

const fn make_inline_lut() -> [u8; 256] {
    let mut lut = [0u8; 256];
    let base = b"\\`*_[]!<\n&\r";
    let mut i = 0;
    while i < base.len() {
        lut[base[i] as usize] |= TRIG_BASE;
        i += 1;
    }
    lut[b'~' as usize] |= TRIG_TILDE;
    lut[b'$' as usize] |= TRIG_DOLLAR;
    lut[b'@' as usize] |= TRIG_AT;
    lut[b':' as usize] |= TRIG_COLON;
    lut[b'w' as usize] |= TRIG_W;
    lut
}

static INLINE_LUT: [u8; 256] = make_inline_lut();

#[inline]
fn trigger_mask_for(exts: Extensions) -> u8 {
    let mut m = TRIG_BASE;
    if exts.contains(Extensions::STRIKETHROUGH) {
        m |= TRIG_TILDE;
    }
    if exts.contains(Extensions::MATH_DOLLAR) {
        m |= TRIG_DOLLAR;
    }
    m
}

/// Fast single-pass check: returns `Some(trimmed)` if `input` is pure plain text containing
/// zero Markdown inline triggers, zero GFM autolink starters, and zero active directives.
#[inline]
fn scan_plain_inline<'a>(input: &'a str, exts: Extensions, has_directives: bool) -> Option<&'a str> {
    let trimmed = input.trim_matches(|c| c == ' ' || c == '\t');
    let bytes = trimmed.as_bytes();
    let autolinks = exts.contains(Extensions::AUTOLINKS);
    let mut mask = trigger_mask_for(exts);
    if autolinks {
        mask |= TRIG_AT | TRIG_COLON | TRIG_W;
    } else if has_directives {
        mask |= TRIG_COLON;
    }
    let hard_stop = trigger_mask_for(exts) | if autolinks { TRIG_AT } else { 0 };

    let mut pos = 0usize;
    let len = bytes.len();
    while pos < len {
        let Some(rel) = find_any_lut_mask(&bytes[pos..], &INLINE_LUT, mask) else {
            return Some(trimmed);
        };
        let i = pos + rel;
        let f = INLINE_LUT[bytes[i] as usize] & mask;
        if (f & hard_stop) != 0 {
            return None;
        }
        if (f & TRIG_COLON) != 0 {
            if has_directives || (i + 2 < len && bytes[i + 1] == b'/' && bytes[i + 2] == b'/') {
                return None;
            }
        }
        if (f & TRIG_W) != 0
            && i + 3 < len
            && bytes[i + 1] == b'w'
            && bytes[i + 2] == b'w'
            && bytes[i + 3] == b'.'
        {
            return None;
        }
        pos = i + 1;
    }
    Some(trimmed)
}

/// Fast check: returns `Some(trimmed)` if `input` is pure plain text containing zero
/// Markdown inline triggers and zero GFM autolink starters (`://`, `www.`, `@`).
#[inline]
pub fn try_plain_inline_fast_path(input: &str, exts: Extensions) -> Option<&str> {
    scan_plain_inline(input, exts, false)
}

/// Option-aware plain-text inline fast path (also skips fast path when directives are active).
#[inline]
pub fn try_plain_inline_fast_path_with_options<'a>(
    input: &'a str,
    options: &Options,
) -> Option<&'a str> {
    scan_plain_inline(input, options.extensions, !options.directives.is_empty())
}

#[inline]
fn may_contain_gfm_url_autolink(bytes: &[u8]) -> bool {
    // SIMD-accelerated scan for `://`
    let mut off = 0;
    while let Some(rel) = crate::simd::find_byte(&bytes[off..], b':') {
        let pos = off + rel;
        if pos + 2 < bytes.len() && bytes[pos + 1] == b'/' && bytes[pos + 2] == b'/' {
            return true;
        }
        off = pos + 1;
    }
    // SIMD-accelerated scan for `www.`
    let mut off = 0;
    while let Some(rel) = crate::simd::find_byte(&bytes[off..], b'w') {
        let pos = off + rel;
        if pos + 3 < bytes.len()
            && bytes[pos + 1] == b'w'
            && bytes[pos + 2] == b'w'
            && bytes[pos + 3] == b'.'
        {
            return true;
        }
        off = pos + 1;
    }
    false
}

#[inline]
fn may_contain_gfm_autolink(bytes: &[u8]) -> bool {
    if crate::simd::find_byte(bytes, b'@').is_some() {
        return true;
    }
    may_contain_gfm_url_autolink(bytes)
}

/// Parse inline content into a vector of zero-copy `Inline<'a>` nodes in guaranteed $O(N)$ time.
pub fn parse_inlines<'a>(input: &'a str, ctx: &mut InlineContext<'_>) -> Vec<Inline<'a>> {
    let trimmed_start = input.trim_start_matches(|c| c == ' ' || c == '\t');
    let trim_lead = (input.len() - trimmed_start.len()) as u32;
    let trimmed = trimmed_start.trim_end_matches(|c| c == ' ' || c == '\t');
    if trimmed.is_empty() {
        return Vec::new();
    }

    let trig_mask = trigger_mask_for(ctx.options.extensions);
    let has_directives = !ctx.options.directives.is_empty()
        && crate::simd::find_byte(trimmed.as_bytes(), b':').is_some();
    if !has_directives && find_any_lut_mask(trimmed.as_bytes(), &INLINE_LUT, trig_mask).is_none() {
        let mut out = alloc::vec![Inline::Text(Cow::Borrowed(trimmed))];
        if ctx.options.extensions.contains(Extensions::AUTOLINKS)
            && may_contain_gfm_autolink(trimmed.as_bytes())
        {
            apply_gfm_autolinks(
                &mut out,
                false,
                ctx.options.autolink_boundaries,
                ctx.options.source_positions.then_some(trim_lead),
            );
        }
        return out;
    }

    let autolinks_enabled = ctx.options.extensions.contains(Extensions::AUTOLINKS);
    let check_inline_url_autolinks =
        autolinks_enabled && may_contain_gfm_url_autolink(trimmed.as_bytes());

    let est_nodes = (trimmed.len() / 16).clamp(4, 32);
    let mut parser = InlineParser {
        src: trimmed,
        bytes: trimmed.as_bytes(),
        pos: 0,
        trim_lead,
        trig_mask,
        nodes: Vec::with_capacity(est_nodes),
        head: None,
        tail: None,
        delims: Vec::new(),
        delim_head: None,
        delim_tail: None,
        brackets: Vec::new(),
        unmatched_backtick_mask: 0,
        no_more_latex_paren_close: false,
        no_more_latex_bracket_close: false,
        no_more_double_dollar: false,
        no_more_single_dollar: false,
        check_inline_url_autolinks,
        check_directives: has_directives,
        smart_heal: ctx.is_live_tail && ctx.options.provisional_mode == ProvisionalMode::SmartHeal,
        ctx,
    };

    parser.run();
    let mut out = parser.collect_list(parser.head, None);

    if autolinks_enabled
        && (check_inline_url_autolinks
            || crate::simd::find_byte(trimmed.as_bytes(), b'@').is_some())
    {
        apply_gfm_autolinks(
            &mut out,
            false,
            parser.ctx.options.autolink_boundaries,
            None,
        );
    }

    out
}

struct InlineParser<'a, 'b, 'c> {
    src: &'a str,
    bytes: &'a [u8],
    pos: usize,
    trim_lead: u32,
    trig_mask: u8,
    nodes: Vec<RawNode<'a>>,
    head: Option<usize>,
    tail: Option<usize>,
    delims: Vec<Delimiter>,
    delim_head: Option<usize>,
    delim_tail: Option<usize>,
    brackets: Vec<Bracket>,
    unmatched_backtick_mask: u64,
    /// Per-paragraph O(N) guards preventing quadratic rescans on unclosed TeX delimiters (Issue #2).
    no_more_latex_paren_close: bool,
    no_more_latex_bracket_close: bool,
    no_more_double_dollar: bool,
    no_more_single_dollar: bool,
    check_inline_url_autolinks: bool,
    check_directives: bool,
    smart_heal: bool,
    ctx: &'b mut InlineContext<'c>,
}

impl<'a, 'b, 'c> InlineParser<'a, 'b, 'c> {
    #[inline]
    fn push_node(&mut self, inline: Inline<'a>) -> usize {
        let idx = self.nodes.len();
        let prev = self.tail;
        self.nodes.push(RawNode {
            inline,
            prev,
            next: None,
            alive: true,
        });
        if let Some(p) = prev {
            self.nodes[p].next = Some(idx);
        } else {
            self.head = Some(idx);
        }
        self.tail = Some(idx);
        idx
    }

    #[inline]
    fn push_borrowed_text(&mut self, s: &'a str) {
        if s.is_empty() {
            return;
        }
        self.push_node(Inline::Text(Cow::Borrowed(s)));
    }

    #[inline]
    fn push_owned_text(&mut self, s: String) {
        if s.is_empty() {
            return;
        }
        self.push_node(Inline::Text(Cow::Owned(s)));
    }

    fn push_delim(&mut self, mut d: Delimiter) {
        let idx = self.delims.len();
        d.prev = self.delim_tail;
        d.next = None;
        self.delims.push(d);
        if let Some(p) = self.delim_tail {
            self.delims[p].next = Some(idx);
        } else {
            self.delim_head = Some(idx);
        }
        self.delim_tail = Some(idx);
    }

    fn remove_delim(&mut self, idx: usize) {
        let prev = self.delims[idx].prev;
        let next = self.delims[idx].next;
        if let Some(p) = prev {
            self.delims[p].next = next;
        } else {
            self.delim_head = next;
        }
        if let Some(n) = next {
            self.delims[n].prev = prev;
        } else {
            self.delim_tail = prev;
        }
        self.delims[idx].active = false;
    }

    fn remove_node(&mut self, idx: usize) {
        if !self.nodes[idx].alive {
            return;
        }
        self.nodes[idx].alive = false;
        let prev = self.nodes[idx].prev;
        let next = self.nodes[idx].next;
        if let Some(p) = prev {
            self.nodes[p].next = next;
        } else {
            self.head = next;
        }
        if let Some(n) = next {
            self.nodes[n].prev = prev;
        } else {
            self.tail = prev;
        }
    }

    fn extract_between(&mut self, first: Option<usize>, stop_at: Option<usize>) -> Vec<Inline<'a>> {
        let mut out = Vec::new();
        let mut cur = first;
        while let Some(idx) = cur {
            if Some(idx) == stop_at {
                break;
            }
            let next = self.nodes[idx].next;
            if self.nodes[idx].alive {
                let item = core::mem::replace(&mut self.nodes[idx].inline, Inline::SoftBreak);
                self.remove_node(idx);
                push_inline_item(&mut out, item);
            }
            cur = next;
        }
        out
    }

    fn collect_list(&mut self, first: Option<usize>, stop_at: Option<usize>) -> Vec<Inline<'a>> {
        let mut out = Vec::with_capacity(self.nodes.len());
        let mut cur = first;
        while let Some(idx) = cur {
            if Some(idx) == stop_at {
                break;
            }
            let next = self.nodes[idx].next;
            if self.nodes[idx].alive {
                let item = core::mem::replace(&mut self.nodes[idx].inline, Inline::SoftBreak);
                push_inline_item(&mut out, item);
            }
            cur = next;
        }
        out
    }

    #[inline]
    fn make_span(&self, start: usize, end: usize) -> Option<(u32, u32)> {
        if self.ctx.options.source_positions {
            Some((
                self.trim_lead.saturating_add(start as u32),
                self.trim_lead.saturating_add(end as u32),
            ))
        } else {
            None
        }
    }

    #[inline]
    fn inside_active_link_bracket(&self) -> bool {
        self.brackets.iter().any(|b| b.active && !b.is_image)
    }

    #[inline]
    fn has_active_opener(&self, delim_char: u8) -> bool {
        let mut cur = self.delim_tail;
        while let Some(idx) = cur {
            let d = &self.delims[idx];
            if d.active && d.can_open && d.delim_char == delim_char {
                return true;
            }
            cur = d.prev;
        }
        false
    }

    fn run(&mut self) {
        while self.pos < self.bytes.len() {
            let b = self.bytes[self.pos];
            if (INLINE_LUT[b as usize] & self.trig_mask) == 0 {
                let start = self.pos;
                let run_end = if let Some(rel) =
                    find_any_lut_mask(&self.bytes[start..], &INLINE_LUT, self.trig_mask)
                {
                    start + rel
                } else {
                    self.bytes.len()
                };

                // Issue #4.1 & #9.5: Scan GFM extended URL autolinks BEFORE `*`/`_`/`~` enter emphasis!
                let url_hit = if self.check_inline_url_autolinks && !self.inside_active_link_bracket()
                {
                    find_next_gfm_url_start(
                        self.src,
                        start,
                        run_end,
                        self.ctx.options.autolink_boundaries,
                    )
                } else {
                    None
                };

                // Issue #9.7: Scan allowlisted inline text directives (`:name[label]{attrs}`)
                let dir_hit = if self.check_directives {
                    find_next_inline_directive(
                        self.src,
                        start,
                        run_end,
                        &self.ctx.options.directives,
                    )
                } else {
                    None
                };

                match (url_hit, dir_hit) {
                    (Some((u_pos, u_kind, u_prefix)), d)
                        if d.as_ref().is_none_or(|(d_pos, ..)| u_pos <= *d_pos) =>
                    {
                        let require_dot = matches!(u_kind, GfmLinkKind::Www);
                        let autolink_bounds = self.ctx.options.autolink_boundaries;
                        if let Some(body_end) =
                            scan_gfm_url_body(self.src, u_pos + u_prefix, require_dot, autolink_bounds)
                        {
                            let trim_u = !autolink_bounds || self.has_active_opener(b'_');
                            let trim_t = !autolink_bounds || self.has_active_opener(b'~');
                            if let Some(trimmed) =
                                trim_gfm_url(&self.src[u_pos..body_end], trim_u, trim_t)
                            {
                                if require_dot || trimmed.len() > u_prefix {
                                    let link_end = u_pos + trimmed.len();
                                    if u_pos > start {
                                        self.push_borrowed_text(&self.src[start..u_pos]);
                                    }
                                    let url = match u_kind {
                                        GfmLinkKind::Www => {
                                            let mut h = String::with_capacity(7 + trimmed.len());
                                            h.push_str("http://");
                                            h.push_str(trimmed);
                                            Cow::Owned(h)
                                        }
                                        GfmLinkKind::Scheme => Cow::Borrowed(trimmed),
                                        GfmLinkKind::Email => unreachable!(),
                                    };
                                    let span = self.make_span(u_pos, link_end);
                                    self.push_node(Inline::Link {
                                        url,
                                        title: None,
                                        children: alloc::vec![Inline::Text(Cow::Borrowed(trimmed))],
                                        provisional: false,
                                        span,
                                    });
                                    self.pos = link_end;
                                    continue;
                                }
                            }
                        }
                        // False alarm prefix (e.g. `http:// `): advance past prefix safely
                        let advance_to = (u_pos + u_prefix).min(run_end);
                        self.push_borrowed_text(&self.src[start..advance_to]);
                        self.pos = advance_to;
                        continue;
                    }
                    (_, Some((d_pos, d_end, d_name, d_label, d_attrs))) => {
                        if d_pos > start {
                            self.push_borrowed_text(&self.src[start..d_pos]);
                        }
                        let children = if let Some(lbl) = d_label {
                            if lbl.is_empty() {
                                Vec::new()
                            } else {
                                parse_inlines(lbl, self.ctx)
                            }
                        } else {
                            Vec::new()
                        };
                        let span = self.make_span(d_pos, d_end);
                        self.push_node(Inline::Directive {
                            name: d_name,
                            children,
                            attrs: d_attrs,
                            span,
                        });
                        self.pos = d_end;
                        continue;
                    }
                    _ => {}
                }

                self.pos = run_end;
                self.push_borrowed_text(&self.src[start..self.pos]);
                continue;
            }

            match b {
                b'\n' => self.handle_newline(),
                b'\\' => self.handle_backslash(),
                b'`' => self.handle_backticks(),
                b'*' | b'_' | b'~' => self.handle_delimiter(b),
                b'&' => self.handle_entity(),
                b'<' => self.handle_open_angle(),
                b'[' => self.handle_open_bracket(false),
                b'!' => {
                    if self.pos + 1 < self.bytes.len() && self.bytes[self.pos + 1] == b'[' {
                        self.handle_open_bracket(true);
                    } else {
                        self.pos += 1;
                        self.push_borrowed_text("!");
                    }
                }
                b']' => self.handle_close_bracket(),
                b'$' => self.handle_dollar_math(),
                _ => {
                    let s = &self.src[self.pos..self.pos + 1];
                    self.pos += 1;
                    self.push_borrowed_text(s);
                }
            }
        }

        if self.smart_heal {
            self.heal_unclosed_brackets();
        }
        self.process_emphasis(None);
        if self.smart_heal {
            self.heal_unclosed_delimiters();
        }
    }

    fn handle_newline(&mut self) {
        self.pos += 1;
        let mut hard_break = false;
        // Strip trailing spaces across one or more trailing text nodes (e.g. from adjacent borrowed spans)
        let mut trailing_spaces = 0usize;
        let mut cur = self.tail;
        while let Some(t) = cur {
            let prev = self.nodes[t].prev;
            if !self.nodes[t].alive {
                cur = prev;
                continue;
            }
            let is_ref = self.delim_tail.is_some_and(|d| self.delims[d].node_idx == t)
                || self.brackets.last().is_some_and(|b| b.node_idx == t);
            match &mut self.nodes[t].inline {
                Inline::Text(cow) => {
                    let s: &str = cow.as_ref();
                    let trimmed_len = s.trim_end_matches(' ').len();
                    let sp = s.len() - trimmed_len;
                    if sp > 0 {
                        trailing_spaces += sp;
                        match cow {
                            Cow::Borrowed(b) => *b = &b[..trimmed_len],
                            Cow::Owned(o) => o.truncate(trimmed_len),
                        }
                        if trimmed_len == 0 && !is_ref {
                            self.remove_node(t);
                            cur = prev;
                            continue;
                        }
                    }
                    break;
                }
                _ => break,
            }
        }
        if trailing_spaces >= 2 {
            hard_break = true;
        }
        while self.pos < self.bytes.len() && matches!(self.bytes[self.pos], b' ' | b'\t') {
            self.pos += 1;
        }
        if hard_break {
            self.push_node(Inline::HardBreak);
        } else {
            self.push_node(Inline::SoftBreak);
        }
    }

    fn handle_backslash(&mut self) {
        let bs_pos = self.pos;
        self.pos += 1;
        if self.pos >= self.bytes.len() {
            self.push_borrowed_text("\\");
            return;
        }
        let next = self.bytes[self.pos];
        if next == b'\n' {
            self.pos += 1;
            while self.pos < self.bytes.len() && matches!(self.bytes[self.pos], b' ' | b'\t') {
                self.pos += 1;
            }
            self.push_node(Inline::HardBreak);
            return;
        }

        // Issue #9.4 & #14: Preserve literal backslashes inside Windows drive/UNC paths in prose.
        // For `\[`, consume `[` as literal text so it does not push an unmatched bracket opener,
        // while emitting both `\` and `[` so `[C:\work\[id&#93;\page.tsx](url)` stays a valid link
        // AND preserves the literal path separator before `[id]`.
        if self.ctx.options.windows_paths && is_backslash_in_windows_path(self.bytes, bs_pos) {
            if next == b'[' {
                self.pos += 1;
                self.push_borrowed_text(&self.src[bs_pos..self.pos]);
                return;
            }
            if next != b']' {
                self.push_borrowed_text("\\");
                return;
            }
        }

        if self.ctx.options.extensions.contains(Extensions::MATH_LATEX_DELIMS) {
            if next == b'(' {
                if !self.no_more_latex_paren_close {
                    if let Some(end) = find_latex_closer(&self.bytes[self.pos + 1..], b')') {
                        let tex = &self.src[self.pos + 1..self.pos + 1 + end];
                        let close_end = self.pos + 1 + end + 2;
                        let span = self.make_span(bs_pos, close_end);
                        self.pos = close_end;
                        self.push_node(Inline::InlineMath {
                            tex,
                            provisional: false,
                            span,
                        });
                        return;
                    }
                    self.no_more_latex_paren_close = true;
                }
                if self.smart_heal && self.pos + 1 < self.bytes.len() {
                    let tex = &self.src[self.pos + 1..];
                    if !tex.trim().is_empty() {
                        let span = self.make_span(bs_pos, self.bytes.len());
                        self.pos = self.bytes.len();
                        self.push_node(Inline::InlineMath {
                            tex,
                            provisional: true,
                            span,
                        });
                        return;
                    }
                }
            } else if next == b'[' {
                if !self.no_more_latex_bracket_close {
                    if let Some(end) = find_latex_closer(&self.bytes[self.pos + 1..], b']') {
                        let tex = &self.src[self.pos + 1..self.pos + 1 + end];
                        let close_end = self.pos + 1 + end + 2;
                        let span = self.make_span(bs_pos, close_end);
                        self.pos = close_end;
                        self.push_node(Inline::DisplayMath {
                            tex,
                            provisional: false,
                            span,
                        });
                        return;
                    }
                    self.no_more_latex_bracket_close = true;
                }
                if self.smart_heal && self.pos + 1 < self.bytes.len() {
                    let tex = &self.src[self.pos + 1..];
                    if !tex.trim().is_empty() {
                        let span = self.make_span(bs_pos, self.bytes.len());
                        self.pos = self.bytes.len();
                        self.push_node(Inline::DisplayMath {
                            tex,
                            provisional: true,
                            span,
                        });
                        return;
                    }
                }
            }
        }

        if is_ascii_punctuation(next) {
            let s = &self.src[self.pos..self.pos + 1];
            self.pos += 1;
            self.push_borrowed_text(s);
        } else {
            self.push_borrowed_text("\\");
        }
    }

    fn handle_backticks(&mut self) {
        let start = self.pos;
        while self.pos < self.bytes.len() && self.bytes[self.pos] == b'`' {
            self.pos += 1;
        }
        let ticks = self.pos - start;
        let content_start = self.pos;

        let bit = if ticks <= 64 {
            Some(1u64 << (ticks - 1))
        } else {
            None
        };
        if bit.is_some_and(|b| (self.unmatched_backtick_mask & b) != 0) {
            if self.smart_heal && content_start < self.bytes.len() {
                let raw = &self.src[content_start..];
                if !raw.ends_with('`') {
                    let code = normalize_code_span_cow(raw);
                    self.pos = self.bytes.len();
                    self.push_node(Inline::CodeSpan {
                        code,
                        provisional: true,
                    });
                    return;
                }
            }
            self.push_borrowed_text(&self.src[start..self.pos]);
            return;
        }

        let mut scan = content_start;
        while scan < self.bytes.len() {
            if let Some(rel) = crate::simd::find_byte(&self.bytes[scan..], b'`') {
                let run_start = scan + rel;
                let mut run_end = run_start;
                while run_end < self.bytes.len() && self.bytes[run_end] == b'`' {
                    run_end += 1;
                }
                if run_end - run_start == ticks {
                    let code = normalize_code_span_cow(&self.src[content_start..run_start]);
                    self.pos = run_end;
                    self.push_node(Inline::CodeSpan {
                        code,
                        provisional: false,
                    });
                    return;
                }
                scan = run_end;
            } else {
                break;
            }
        }

        if let Some(b) = bit {
            self.unmatched_backtick_mask |= b;
        }

        if self.smart_heal && content_start < self.bytes.len() {
            let raw = &self.src[content_start..];
            if !raw.ends_with('`') {
                let code = normalize_code_span_cow(raw);
                self.pos = self.bytes.len();
                self.push_node(Inline::CodeSpan {
                    code,
                    provisional: true,
                });
                return;
            }
        }

        self.push_borrowed_text(&self.src[start..self.pos]);
    }

    fn handle_delimiter(&mut self, delim_char: u8) {
        let start = self.pos;
        while self.pos < self.bytes.len() && self.bytes[self.pos] == delim_char {
            self.pos += 1;
        }
        let count = self.pos - start;

        let before = self.src[..start].chars().next_back().unwrap_or('\n');
        let after = self.src[self.pos..].chars().next().unwrap_or('\n');

        let before_ws = is_cm_whitespace(before);
        let after_ws = is_cm_whitespace(after);
        let before_punct = is_cm_punctuation(before);
        let after_punct = is_cm_punctuation(after);

        let mut left_flanking = !after_ws && (!after_punct || before_ws || before_punct);
        let mut right_flanking = !before_ws && (!before_punct || after_ws || after_punct);

        // Issue #9.2: Opt-in `cjk_friendly` flanking for `*` and `~` next to CJK / CJK punctuation.
        if self.ctx.options.cjk_friendly && (delim_char == b'*' || delim_char == b'~') {
            let before_cjk = is_cjk_char(before);
            let after_cjk = is_cjk_char(after);
            if !after_ws && (before_cjk || (after_punct && after_cjk)) {
                left_flanking = true;
            }
            if !before_ws && (after_cjk || (before_punct && before_cjk)) {
                right_flanking = true;
            }
        }

        let (can_open, can_close) = match delim_char {
            b'_' => (
                left_flanking && (!right_flanking || before_punct),
                right_flanking && (!left_flanking || after_punct),
            ),
            b'~' => {
                // Issue #9.3: Allow disabling single-tilde `~x~` strikethrough while keeping `~~x~~`.
                let allowed = if self.ctx.options.single_tilde_strikethrough {
                    count <= 2
                } else {
                    count == 2
                };
                if allowed {
                    (left_flanking, right_flanking)
                } else {
                    (false, false)
                }
            }
            _ => (left_flanking, right_flanking),
        };

        if self.smart_heal
            && self.pos == self.bytes.len()
            && count <= 3
            && (before_ws || start == 0)
        {
            return;
        }

        let node_idx = self.push_node(Inline::Text(Cow::Borrowed(&self.src[start..self.pos])));

        if can_open || can_close {
            self.push_delim(Delimiter {
                node_idx,
                delim_char,
                len: count,
                orig_len: count,
                can_open,
                can_close,
                active: true,
                prev: None,
                next: None,
            });
        }
    }

    fn handle_entity(&mut self) {
        if let Some((decoded, len)) = decode_entity(&self.bytes[self.pos..]) {
            self.pos += len;
            match decoded {
                crate::util::DecodedEntity::Static(s) => self.push_borrowed_text(s),
                crate::util::DecodedEntity::Char(c) => {
                    let mut s = String::with_capacity(4);
                    s.push(c);
                    self.push_owned_text(s);
                }
            }
        } else {
            self.pos += 1;
            self.push_borrowed_text("&");
        }
    }

    fn handle_open_angle(&mut self) {
        let start = self.pos;
        let rest = &self.bytes[self.pos..];

        if let Some((uri, len)) = scan_uri_autolink(rest) {
            let uri_str = &self.src[self.pos + 1..self.pos + 1 + uri.len()];
            self.pos += len;
            let span = self.make_span(start, self.pos);
            self.push_node(Inline::Link {
                url: Cow::Borrowed(uri_str),
                title: None,
                children: alloc::vec![Inline::Text(Cow::Borrowed(uri_str))],
                provisional: false,
                span,
            });
            return;
        }

        if let Some((email_len, total_len)) = scan_email_autolink(rest) {
            let email = &self.src[self.pos + 1..self.pos + 1 + email_len];
            let mut url = String::with_capacity(7 + email.len());
            url.push_str("mailto:");
            url.push_str(email);
            self.pos += total_len;
            let span = self.make_span(start, self.pos);
            self.push_node(Inline::Link {
                url: Cow::Owned(url),
                title: None,
                children: alloc::vec![Inline::Text(Cow::Borrowed(email))],
                provisional: false,
                span,
            });
            return;
        }

        if let Some(len) = scan_inline_html(rest) {
            let raw = &self.src[self.pos..self.pos + len];
            self.pos += len;
            self.push_node(Inline::HtmlInline(raw));
            return;
        }

        self.pos += 1;
        self.push_borrowed_text("<");
    }

    fn handle_open_bracket(&mut self, is_image: bool) {
        let start = self.pos;
        self.pos += if is_image { 2 } else { 1 };
        let text: &'static str = if is_image { "![" } else { "[" };
        let node_idx = self.push_node(Inline::Text(Cow::Borrowed(text)));

        if let Some(last) = self.brackets.last_mut() {
            last.bracket_after = true;
        }
        self.brackets.push(Bracket {
            node_idx,
            byte_pos: start,
            is_image,
            active: true,
            bracket_after: false,
            delim_bottom: self.delim_tail,
        });
    }

    fn handle_close_bracket(&mut self) {
        self.pos += 1;

        let Some(opener) = self.brackets.pop() else {
            self.push_borrowed_text("]");
            return;
        };

        if !opener.active {
            self.push_borrowed_text("]");
            return;
        }

        let label_start = opener.byte_pos + if opener.is_image { 2 } else { 1 };
        let label_end = self.pos - 1;
        let raw_label = &self.src[label_start..label_end];

        if !opener.is_image
            && self.ctx.options.extensions.contains(Extensions::FOOTNOTES)
            && raw_label.starts_with('^')
            && raw_label.len() > 1
            && !raw_label[1..]
                .bytes()
                .any(|b| matches!(b, b' ' | b'\t' | b'\n' | b'[' | b']'))
        {
            let fn_label = &raw_label[1..];
            // Issue #3.2: Case-insensitive Unicode-normalized footnote label lookup.
            let norm_fn = normalize_label(fn_label);
            if self.ctx.footnote_defs.contains_key(&norm_fn) {
                let first_child = self.nodes[opener.node_idx].next;
                self.extract_between(first_child, None);
                self.remove_node(opener.node_idx);
                self.push_node(Inline::FootnoteRef { label: fn_label });
                return;
            } else if self.ctx.track_unresolved {
                self.ctx.refs.record_unresolved_footnote(
                    norm_fn,
                    self.ctx.block_id,
                    self.ctx.options.limits.max_pending_backrefs,
                );
            }
        }

        if self.pos < self.bytes.len() && self.bytes[self.pos] == b'(' {
            let win_paths = self.ctx.options.windows_paths;
            if let Some((dest, title, end_pos)) =
                parse_inline_link_tail(self.src, self.pos, win_paths)
            {
                self.pos = end_pos;
                self.finalize_link_or_image(opener, dest, title, false);
                return;
            }
            if self.smart_heal {
                let tail = &self.src[self.pos + 1..];
                if !tail.contains('\n') && !tail.contains(')') {
                    self.pos = self.bytes.len();
                    self.finalize_link_or_image(opener, Cow::Borrowed(""), None, true);
                    return;
                }
            }
        }

        let mut ref_label_raw: Option<&str> = None;
        let mut after_ref_pos = self.pos;

        if self.pos < self.bytes.len() && self.bytes[self.pos] == b'[' {
            if let Some((lbl, end_pos)) = scan_link_label(self.src, self.pos) {
                if lbl.is_empty() {
                    if !opener.bracket_after {
                        ref_label_raw = Some(raw_label);
                        after_ref_pos = end_pos;
                    }
                } else {
                    ref_label_raw = Some(lbl);
                    after_ref_pos = end_pos;
                }
            }
        } else if !opener.bracket_after {
            ref_label_raw = Some(raw_label);
        }

        if let Some(rlbl) = ref_label_raw {
            // Fast skip when no reference definitions exist and we aren't tracking unresolved refs!
            if !self.ctx.refs.is_empty() || self.ctx.track_unresolved {
                let norm = normalize_label(rlbl);
                if !norm.is_empty() {
                    if let Some(def) = self.ctx.refs.get(&norm).cloned() {
                        self.pos = after_ref_pos;
                        self.finalize_link_or_image(
                            opener,
                            Cow::Owned(def.destination),
                            def.title.map(Cow::Owned),
                            false,
                        );
                        return;
                    } else if self.ctx.track_unresolved {
                        self.ctx.refs.record_unresolved(
                            norm,
                            self.ctx.block_id,
                            self.ctx.options.limits.max_pending_backrefs,
                        );
                    }
                }
            }
        }

        if !opener.is_image
            && !opener.bracket_after
            && self.ctx.options.extensions.contains(Extensions::CITATIONS)
            && is_citation_label(raw_label)
        {
            if !(self.smart_heal && self.pos == self.bytes.len()) {
                let first_child = self.nodes[opener.node_idx].next;
                self.extract_between(first_child, None);
                self.remove_node(opener.node_idx);
                self.push_node(Inline::Citation {
                    text: raw_label.trim(),
                });
                return;
            }
        }

        self.push_borrowed_text("]");
    }

    fn finalize_link_or_image(
        &mut self,
        opener: Bracket,
        url: Cow<'a, str>,
        title: Option<Cow<'a, str>>,
        provisional: bool,
    ) {
        self.process_emphasis(opener.delim_bottom);
        let mut cur_d = match opener.delim_bottom {
            Some(sb) => self.delims[sb].next,
            None => self.delim_head,
        };
        while let Some(d_idx) = cur_d {
            let next_d = self.delims[d_idx].next;
            self.remove_delim(d_idx);
            cur_d = next_d;
        }

        let first_child = self.nodes[opener.node_idx].next;
        let children = self.extract_between(first_child, None);
        self.remove_node(opener.node_idx);

        if !opener.is_image {
            for b in &mut self.brackets {
                if !b.is_image {
                    b.active = false;
                }
            }
        }

        let span = self.make_span(opener.byte_pos, self.pos);
        if opener.is_image {
            self.push_node(Inline::Image {
                url,
                title,
                alt_children: children,
                provisional,
                span,
            });
        } else {
            self.push_node(Inline::Link {
                url,
                title,
                children,
                provisional,
                span,
            });
        }
    }

    fn handle_dollar_math(&mut self) {
        let start = self.pos;
        if self.pos + 1 < self.bytes.len() && self.bytes[self.pos + 1] == b'$' {
            let content_start = self.pos + 2;
            if !self.no_more_double_dollar {
                if let Some(rel) = find_double_dollar(&self.bytes[content_start..]) {
                    let tex = self.src[content_start..content_start + rel].trim();
                    let close_end = content_start + rel + 2;
                    let span = self.make_span(start, close_end);
                    self.pos = close_end;
                    self.push_node(Inline::DisplayMath {
                        tex,
                        provisional: false,
                        span,
                    });
                    return;
                }
                self.no_more_double_dollar = true;
            }
            if self.smart_heal && content_start < self.bytes.len() {
                let tex = self.src[content_start..].trim();
                if !tex.is_empty() {
                    let span = self.make_span(start, self.bytes.len());
                    self.pos = self.bytes.len();
                    self.push_node(Inline::DisplayMath {
                        tex,
                        provisional: true,
                        span,
                    });
                    return;
                }
            }
            self.pos += 2;
            self.push_borrowed_text("$$");
            return;
        }

        let content_start = self.pos + 1;
        if content_start >= self.bytes.len()
            || matches!(self.bytes[content_start], b' ' | b'\t' | b'\n')
        {
            self.pos += 1;
            self.push_borrowed_text("$");
            return;
        }

        // Issue #2 & #12: Skip code spans & balanced Markdown link destinations, abort immediately
        // when crossing out of an enclosing link label (`bracket_depth == 0` at `](...)`) or hitting
        // invalid unescaped `$` (currency / env vars / route params / spaced `$`), and cache EOF for O(N).
        if !self.no_more_single_dollar {
            let win_paths = self.ctx.options.windows_paths;
            let mut scan = content_start;
            let mut bracket_depth: usize = 0;
            let mut aborted = false;
            while scan < self.bytes.len() {
                match self.bytes[scan] {
                    b'\\' if scan + 1 < self.bytes.len() => {
                        scan += 2;
                    }
                    b'`' => {
                        let run_start = scan;
                        while scan < self.bytes.len() && self.bytes[scan] == b'`' {
                            scan += 1;
                        }
                        let ticks = scan - run_start;
                        let bit = if ticks <= 64 { Some(1u64 << (ticks - 1)) } else { None };
                        if bit.is_none_or(|b| (self.unmatched_backtick_mask & b) == 0) {
                            if let Some(close_end) =
                                find_matching_backticks_inline(self.bytes, scan, ticks)
                            {
                                scan = close_end;
                            } else if let Some(b) = bit {
                                self.unmatched_backtick_mask |= b;
                            }
                        }
                    }
                    b'[' => {
                        bracket_depth += 1;
                        scan += 1;
                    }
                    b']' => {
                        if scan + 1 < self.bytes.len() && self.bytes[scan + 1] == b'(' {
                            if let Some((_, _, end_pos)) =
                                parse_inline_link_tail(self.src, scan + 1, win_paths)
                            {
                                if bracket_depth == 0 {
                                    // `](...)` closes an enclosing link opened BEFORE `$` -> abort!
                                    aborted = true;
                                    break;
                                }
                                bracket_depth -= 1;
                                scan = end_pos;
                                continue;
                            }
                        }
                        bracket_depth = bracket_depth.saturating_sub(1);
                        scan += 1;
                    }
                    b'$' => {
                        let prev_b = self.bytes[scan - 1];
                        let next_b = self.bytes.get(scan + 1).copied();
                        let prev_is_ws = matches!(prev_b, b' ' | b'\t' | b'\n');
                        let next_is_digit = next_b.is_some_and(|b| b.is_ascii_digit());
                        let env_var_boundary = matches!(
                            prev_b,
                            b'/' | b',' | b'-' | b'[' | b'(' | b'.' | b'{' | b':' | b'='
                        ) && next_b
                            .is_some_and(|b| b.is_ascii_alphabetic() || b == b'_');
                        let link_math_opener = prev_b == b'['
                            && scan >= 2
                            && self.bytes[scan - 2].is_ascii_whitespace();
                        if !prev_is_ws && !next_is_digit && !env_var_boundary && !link_math_opener {
                            let tex = &self.src[content_start..scan];
                            let close_end = scan + 1;
                            let span = self.make_span(start, close_end);
                            self.pos = close_end;
                            self.push_node(Inline::InlineMath {
                                tex,
                                provisional: false,
                                span,
                            });
                            return;
                        }
                        // Unescaped `$` failed closing validation (e.g. `$HOME,$PATH`, `$5 ... $id`):
                        // abort immediately so prose / env vars / currency never pair across tokens.
                        aborted = true;
                        break;
                    }
                    _ => scan += 1,
                }
            }
            if !aborted {
                self.no_more_single_dollar = true;
            }
        }

        if self.smart_heal {
            let tail = &self.src[content_start..];
            let looks_like_currency = tail.as_bytes()[0].is_ascii_digit()
                && tail
                    .bytes()
                    .all(|b| b.is_ascii_digit() || matches!(b, b'.' | b',' | b'k' | b'M' | b'B'));
            if !tail.is_empty() && !looks_like_currency && !tail.contains('\n') {
                let span = self.make_span(start, self.bytes.len());
                self.pos = self.bytes.len();
                self.push_node(Inline::InlineMath {
                    tex: tail,
                    provisional: true,
                    span,
                });
                return;
            }
        }

        self.pos = start + 1;
        self.push_borrowed_text("$");
    }

    fn process_emphasis(&mut self, stack_bottom: Option<usize>) {
        let mut openers_bottom: [[[Option<usize>; 2]; 3]; 3] = [[[stack_bottom; 2]; 3]; 3];

        let mut closer = match stack_bottom {
            Some(b) => self.delims[b].next,
            None => self.delim_head,
        };

        while let Some(c_idx) = closer {
            if !self.delims[c_idx].can_close || !self.delims[c_idx].active {
                closer = self.delims[c_idx].next;
                continue;
            }

            let c_char = self.delims[c_idx].delim_char;
            let c_len = self.delims[c_idx].len;
            let c_orig = self.delims[c_idx].orig_len;
            let c_can_open = self.delims[c_idx].can_open;

            let d_slot = match c_char {
                b'*' => 0,
                b'_' => 1,
                b'~' => 2,
                _ => {
                    closer = self.delims[c_idx].next;
                    continue;
                }
            };
            let bottom = openers_bottom[d_slot][c_orig % 3][usize::from(c_can_open)];

            let mut opener = self.delims[c_idx].prev;
            let mut found = None;

            while let Some(o_idx) = opener {
                if Some(o_idx) == bottom || Some(o_idx) == stack_bottom {
                    break;
                }
                let o = &self.delims[o_idx];
                if o.active && o.can_open && o.delim_char == c_char {
                    let odd_match = if c_char == b'~' {
                        o.orig_len != c_orig
                    } else {
                        (o.can_close || c_can_open)
                            && ((o.orig_len + c_orig) % 3 == 0)
                            && (o.orig_len % 3 != 0 || c_orig % 3 != 0)
                    };
                    if !odd_match {
                        found = Some(o_idx);
                        break;
                    }
                }
                opener = self.delims[o_idx].prev;
            }

            if let Some(o_idx) = found {
                let use_delims = if c_char == b'~' {
                    c_len
                } else if self.delims[o_idx].len >= 2 && c_len >= 2 {
                    2
                } else {
                    1
                };

                let o_node = self.delims[o_idx].node_idx;
                let c_node = self.delims[c_idx].node_idx;

                let mut mid = self.delims[o_idx].next;
                while let Some(m_idx) = mid {
                    if m_idx == c_idx {
                        break;
                    }
                    let next_m = self.delims[m_idx].next;
                    self.remove_delim(m_idx);
                    mid = next_m;
                }

                self.delims[o_idx].len -= use_delims;
                self.delims[c_idx].len -= use_delims;
                shrink_text_node(&mut self.nodes[o_node], use_delims);
                shrink_text_node(&mut self.nodes[c_node], use_delims);

                let first_child = self.nodes[o_node].next;
                let children = self.extract_between(first_child, Some(c_node));

                let wrapped = if c_char == b'~' {
                    Inline::Strikethrough {
                        children,
                        provisional: false,
                    }
                } else if use_delims == 2 {
                    Inline::Strong {
                        children,
                        provisional: false,
                    }
                } else {
                    Inline::Emph {
                        children,
                        provisional: false,
                    }
                };

                let w_idx = self.nodes.len();
                self.nodes.push(RawNode {
                    inline: wrapped,
                    prev: Some(o_node),
                    next: Some(c_node),
                    alive: true,
                });
                self.nodes[o_node].next = Some(w_idx);
                self.nodes[c_node].prev = Some(w_idx);

                if self.delims[o_idx].len == 0 {
                    self.remove_node(o_node);
                    self.remove_delim(o_idx);
                }

                if self.delims[c_idx].len == 0 {
                    let next_c = self.delims[c_idx].next;
                    self.remove_node(c_node);
                    self.remove_delim(c_idx);
                    closer = next_c;
                }
            } else {
                openers_bottom[d_slot][c_orig % 3][usize::from(c_can_open)] =
                    self.delims[c_idx].prev;
                let next_c = self.delims[c_idx].next;
                if !c_can_open {
                    self.remove_delim(c_idx);
                }
                closer = next_c;
            }
        }

        if let Some(sb) = stack_bottom {
            let mut cur = self.delims[sb].next;
            while let Some(d_idx) = cur {
                let next = self.delims[d_idx].next;
                self.remove_delim(d_idx);
                cur = next;
            }
        }
    }

    fn heal_unclosed_brackets(&mut self) {
        if let Some(opener) = self.brackets.pop() {
            if opener.active {
                let first_child = self.nodes[opener.node_idx].next;
                if first_child.is_some() {
                    self.finalize_link_or_image(opener, Cow::Borrowed(""), None, true);
                }
            }
        }
    }

    fn heal_unclosed_delimiters(&mut self) {
        while let Some(o_idx) = self.delim_tail {
            if !self.delims[o_idx].active || !self.delims[o_idx].can_open {
                self.remove_delim(o_idx);
                continue;
            }
            let d_char = self.delims[o_idx].delim_char;
            let len = self.delims[o_idx].len;
            let o_node = self.delims[o_idx].node_idx;
            let first_after = self.nodes[o_node].next;

            if first_after.is_none() {
                self.remove_node(o_node);
                self.remove_delim(o_idx);
                continue;
            }

            let children = self.extract_between(first_after, None);
            self.remove_node(o_node);
            self.remove_delim(o_idx);

            let healed = if d_char == b'~' {
                Inline::Strikethrough {
                    children,
                    provisional: true,
                }
            } else if len >= 3 {
                Inline::Emph {
                    children: alloc::vec![Inline::Strong {
                        children,
                        provisional: true,
                    }],
                    provisional: true,
                }
            } else if len == 2 {
                Inline::Strong {
                    children,
                    provisional: true,
                }
            } else {
                Inline::Emph {
                    children,
                    provisional: true,
                }
            };
            self.push_node(healed);
        }
    }
}

#[inline]
fn shrink_text_node(node: &mut RawNode<'_>, count: usize) {
    if let Inline::Text(cow) = &mut node.inline {
        match cow {
            Cow::Borrowed(s) => {
                let new_len = s.len().saturating_sub(count);
                *s = &s[..new_len];
            }
            Cow::Owned(s) => {
                let new_len = s.len().saturating_sub(count);
                s.truncate(new_len);
            }
        }
    }
}

#[inline]
fn push_inline_item<'a>(out: &mut Vec<Inline<'a>>, item: Inline<'a>) {
    if let Inline::Text(ref s) = item {
        if s.is_empty() {
            return;
        }
    }
    out.push(item);
}

#[inline]
fn normalize_code_span_cow<'a>(raw: &'a str) -> Cow<'a, str> {
    if crate::simd::find_byte(raw.as_bytes(), b'\n').is_none() {
        if raw.len() >= 2
            && raw.starts_with(' ')
            && raw.ends_with(' ')
            && raw.bytes().any(|b| b != b' ')
        {
            return Cow::Borrowed(&raw[1..raw.len() - 1]);
        }
        return Cow::Borrowed(raw);
    }
    let mut s = String::with_capacity(raw.len());
    for ch in raw.chars() {
        if ch == '\n' {
            s.push(' ');
        } else {
            s.push(ch);
        }
    }
    if s.len() >= 2
        && s.starts_with(' ')
        && s.ends_with(' ')
        && s.bytes().any(|b| b != b' ')
    {
        s.pop();
        s.remove(0);
    }
    Cow::Owned(s)
}

#[inline]
fn unescape_cow<'a>(input: &'a str) -> Cow<'a, str> {
    let bytes = input.as_bytes();
    if crate::simd::find_byte(bytes, b'\\').is_none()
        && crate::simd::find_byte(bytes, b'&').is_none()
    {
        Cow::Borrowed(input)
    } else {
        Cow::Owned(unescape_string(input))
    }
}

fn parse_inline_link_tail<'a>(
    src: &'a str,
    open_paren_pos: usize,
    windows_paths: bool,
) -> Option<(Cow<'a, str>, Option<Cow<'a, str>>, usize)> {
    let bytes = src.as_bytes();
    let mut i = open_paren_pos + 1;
    while i < bytes.len() && matches!(bytes[i], b' ' | b'\t' | b'\n') {
        i += 1;
    }
    if i >= bytes.len() {
        return None;
    }
    if bytes[i] == b')' {
        return Some((Cow::Borrowed(""), None, i + 1));
    }

    let (dest_raw, dest_len) = parse_link_destination(&bytes[i..])?;
    let dest_str = core::str::from_utf8(dest_raw).ok()?;
    i += dest_len;

    let ws_start = i;
    while i < bytes.len() && matches!(bytes[i], b' ' | b'\t' | b'\n') {
        i += 1;
    }
    if i >= bytes.len() {
        return None;
    }

    let mut title = None;
    if bytes[i] != b')' {
        if i == ws_start {
            return None;
        }
        let (title_raw, title_len) = parse_link_title(&bytes[i..])?;
        let title_str = core::str::from_utf8(title_raw).ok()?;
        title = Some(unescape_cow(title_str));
        i += title_len;
        while i < bytes.len() && matches!(bytes[i], b' ' | b'\t' | b'\n') {
            i += 1;
        }
        if i >= bytes.len() || bytes[i] != b')' {
            return None;
        }
    }

    let final_dest = if windows_paths && is_windows_path_str(dest_str) {
        if crate::simd::find_byte(dest_str.as_bytes(), b'&').is_none() {
            Cow::Borrowed(dest_str)
        } else {
            Cow::Owned(decode_entities_only(dest_str))
        }
    } else {
        unescape_cow(dest_str)
    };

    Some((final_dest, title, i + 1))
}

fn scan_link_label(src: &str, open_bracket: usize) -> Option<(&str, usize)> {
    let bytes = src.as_bytes();
    if bytes.get(open_bracket) != Some(&b'[') {
        return None;
    }
    let mut i = open_bracket + 1;
    let mut chars = 0usize;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b']' {
            return Some((&src[open_bracket + 1..i], i + 1));
        }
        if b == b'[' {
            return None;
        }
        if b == b'\\' && i + 1 < bytes.len() && is_ascii_punctuation(bytes[i + 1]) {
            i += 2;
            chars += 2;
        } else {
            if (b & 0xC0) != 0x80 {
                chars += 1;
            }
            i += 1;
        }
        if chars > 999 {
            return None;
        }
    }
    None
}

fn scan_uri_autolink(bytes: &[u8]) -> Option<(&[u8], usize)> {
    if bytes.len() < 5 || bytes[0] != b'<' || !bytes[1].is_ascii_alphabetic() {
        return None;
    }
    let mut i = 2;
    while i < bytes.len()
        && i <= 32
        && (bytes[i].is_ascii_alphanumeric() || matches!(bytes[i], b'+' | b'.' | b'-'))
    {
        i += 1;
    }
    if i < 3 || i >= bytes.len() || bytes[i] != b':' {
        return None;
    }
    i += 1;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'>' {
            return Some((&bytes[1..i], i + 1));
        }
        if b <= 0x20 || b == b'<' {
            return None;
        }
        i += 1;
    }
    None
}

fn scan_email_autolink(bytes: &[u8]) -> Option<(usize, usize)> {
    if bytes.len() < 5 || bytes[0] != b'<' {
        return None;
    }
    let mut i = 1;
    let local_start = i;
    while i < bytes.len() && is_email_local_byte(bytes[i]) {
        i += 1;
    }
    if i == local_start || i >= bytes.len() || bytes[i] != b'@' {
        return None;
    }
    i += 1;
    let domain_start = i;
    loop {
        let lbl_start = i;
        if i >= bytes.len() || !bytes[i].is_ascii_alphanumeric() {
            return None;
        }
        while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'-') {
            i += 1;
        }
        let lbl_len = i - lbl_start;
        if lbl_len == 0 || lbl_len > 63 || bytes[i - 1] == b'-' {
            return None;
        }
        if i < bytes.len() && bytes[i] == b'.' {
            i += 1;
            continue;
        }
        break;
    }
    if i > domain_start && i < bytes.len() && bytes[i] == b'>' {
        Some((i - 1, i + 1))
    } else {
        None
    }
}

#[inline]
fn is_email_local_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric()
        || matches!(
            b,
            b'.' | b'!'
                | b'#'
                | b'$'
                | b'%'
                | b'&'
                | b'\''
                | b'*'
                | b'+'
                | b'/'
                | b'='
                | b'?'
                | b'^'
                | b'_'
                | b'`'
                | b'{'
                | b'|'
                | b'}'
                | b'~'
                | b'-'
        )
}

fn scan_inline_html(bytes: &[u8]) -> Option<usize> {
    if bytes.len() < 3 || bytes[0] != b'<' {
        return None;
    }
    if bytes.starts_with(b"<!--") {
        if bytes.starts_with(b"<!-->") {
            return Some(5);
        }
        if bytes.starts_with(b"<!--->") {
            return Some(6);
        }
        let mut i = 4;
        while i + 2 < bytes.len() {
            if bytes[i] == b'-' && bytes[i + 1] == b'-' && bytes[i + 2] == b'>' {
                return Some(i + 3);
            }
            i += 1;
        }
        return None;
    }
    if bytes.starts_with(b"<?") {
        let mut i = 2;
        while i + 1 < bytes.len() {
            if bytes[i] == b'?' && bytes[i + 1] == b'>' {
                return Some(i + 2);
            }
            i += 1;
        }
        return None;
    }
    if bytes.starts_with(b"<![CDATA[") {
        let mut i = 9;
        while i + 2 < bytes.len() {
            if bytes[i] == b']' && bytes[i + 1] == b']' && bytes[i + 2] == b'>' {
                return Some(i + 3);
            }
            i += 1;
        }
        return None;
    }
    if bytes.len() >= 4 && bytes[1] == b'!' && bytes[2].is_ascii_alphabetic() {
        let mut i = 3;
        while i < bytes.len() {
            if bytes[i] == b'>' {
                return Some(i + 1);
            }
            i += 1;
        }
        return None;
    }
    scan_html_open_tag(bytes).or_else(|| scan_html_closing_tag(bytes))
}

fn find_latex_closer(bytes: &[u8], close_byte: u8) -> Option<usize> {
    let mut i = 0;
    while i + 1 < bytes.len() {
        if bytes[i] == b'\\' && bytes[i + 1] == close_byte {
            return Some(i);
        }
        i += 1;
    }
    None
}

fn find_double_dollar(bytes: &[u8]) -> Option<usize> {
    let mut i = 0;
    while i + 1 < bytes.len() {
        if bytes[i] == b'\\' && i + 1 < bytes.len() {
            i += 2;
            continue;
        }
        if bytes[i] == b'$' && bytes[i + 1] == b'$' {
            return Some(i);
        }
        i += 1;
    }
    None
}

fn is_citation_label(raw: &str) -> bool {
    let t = raw.trim();
    if t.is_empty() || t.len() > 32 {
        return false;
    }
    let mut has_digit = false;
    for b in t.bytes() {
        if b.is_ascii_digit() {
            has_digit = true;
        } else if !matches!(b, b',' | b' ' | b'-') {
            return false;
        }
    }
    has_digit
}

pub fn extract_plain_text(inlines: &[Inline<'_>], out: &mut String) {
    for node in inlines {
        match node {
            Inline::Text(s) => out.push_str(s),
            Inline::CodeSpan { code, .. } => out.push_str(code),
            Inline::SoftBreak | Inline::HardBreak => out.push('\n'),
            Inline::Emph { children, .. }
            | Inline::Strong { children, .. }
            | Inline::Strikethrough { children, .. }
            | Inline::Link { children, .. } => extract_plain_text(children, out),
            Inline::Image { alt_children, .. } => extract_plain_text(alt_children, out),
            Inline::InlineMath { tex, .. } | Inline::DisplayMath { tex, .. } => out.push_str(tex),
            Inline::FootnoteRef { label } => {
                out.push_str("[^");
                out.push_str(label);
                out.push(']');
            }
            Inline::Citation { text } => {
                out.push('[');
                out.push_str(text);
                out.push(']');
            }
            Inline::Directive { children, .. } => extract_plain_text(children, out),
            Inline::HtmlInline(_) => {}
        }
    }
}

fn find_matching_backticks_inline(bytes: &[u8], start: usize, ticks: usize) -> Option<usize> {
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

/// True if the backslash at `bs_pos` lies inside a Windows drive path (`C:\...`)
/// or UNC path (`\\HOST\Share\...`) in prose (Issue #9.4).
fn is_backslash_in_windows_path(bytes: &[u8], bs_pos: usize) -> bool {
    // 1. Direct start of UNC path `\\HOST...`
    if bs_pos + 2 < bytes.len()
        && bytes[bs_pos + 1] == b'\\'
        && bytes[bs_pos + 2].is_ascii_alphanumeric()
        && (bs_pos == 0 || is_win_path_boundary(bytes[bs_pos - 1]))
    {
        return true;
    }

    // 2. Scan backwards over continuous path segment to find `[A-Za-z]:\` or `\\HOST`
    let mut k = bs_pos;
    while k > 0 {
        let prev = bytes[k - 1];
        if prev <= 0x20 || matches!(prev, b'<' | b'>' | b'"' | b'\'' | b'(' | b')' | b'[' | b']' | b'`') {
            break;
        }
        k -= 1;
    }
    // Check drive prefix `[A-Za-z]:\` at `k`
    if k + 2 <= bs_pos
        && bytes[k].is_ascii_alphabetic()
        && bytes[k + 1] == b':'
        && bytes[k + 2] == b'\\'
        && (k == 0 || is_win_path_boundary(bytes[k - 1]))
    {
        return true;
    }
    // Check UNC prefix `\\<alnum>` at `k`
    if k + 2 < bytes.len()
        && k + 1 <= bs_pos
        && bytes[k] == b'\\'
        && bytes[k + 1] == b'\\'
        && bytes[k + 2].is_ascii_alphanumeric()
        && (k == 0 || is_win_path_boundary(bytes[k - 1]))
    {
        return true;
    }
    false
}

#[inline]
fn is_win_path_boundary(b: u8) -> bool {
    b <= 0x20 || matches!(b, b'<' | b'>' | b'"' | b'\'' | b'(' | b')' | b'[' | b']' | b'`' | b',' | b';')
}

/// Find the earliest allowlisted inline text directive (`:name[label]{attrs}`) in `src[start..limit]`.
fn find_next_inline_directive<'a>(
    src: &'a str,
    start: usize,
    limit: usize,
    allowlist: &[String],
) -> Option<(usize, usize, &'a str, Option<&'a str>, Vec<(String, String)>)> {
    let bytes = src.as_bytes();
    let mut scan = start;
    while scan < limit {
        let rel = crate::simd::find_byte(&bytes[scan..limit], b':')?;
        let pos = scan + rel;
        if let Some((end, name, label, attrs)) = try_parse_inline_directive(src, pos, allowlist) {
            return Some((pos, end, name, label, attrs));
        }
        scan = pos + 1;
    }
    None
}

#[cold]
#[inline(never)]
fn try_parse_inline_directive<'a>(
    src: &'a str,
    pos: usize,
    allowlist: &[String],
) -> Option<(usize, &'a str, Option<&'a str>, Vec<(String, String)>)> {
    let bytes = src.as_bytes();
    if pos + 1 >= bytes.len() || bytes[pos] != b':' || !bytes[pos + 1].is_ascii_alphabetic() {
        return None;
    }
    if pos > 0 && (bytes[pos - 1] == b':' || bytes[pos - 1].is_ascii_alphanumeric()) {
        return None;
    }
    let mut i = pos + 2;
    while i < bytes.len()
        && (bytes[i].is_ascii_alphanumeric() || matches!(bytes[i], b'-' | b'_'))
    {
        i += 1;
    }
    let name = &src[pos + 1..i];
    if !allowlist.iter().any(|allowed| allowed == name) {
        return None;
    }

    let mut label = None;
    if i < bytes.len() && bytes[i] == b'[' {
        i += 1;
        let l_start = i;
        let mut depth = 1u32;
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
                    label = Some(&src[l_start..i]);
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
                attrs = parse_directive_attrs(&src[a_start..i]);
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

    Some((i, name, label, attrs))
}

/// Find the earliest GFM extended URL autolink starter (`www.`, `http://`, `https://`, `ftp://`)
/// whose start index lies in `[start, limit)`.
fn find_next_gfm_url_start(
    src: &str,
    start: usize,
    limit: usize,
    autolink_boundaries: bool,
) -> Option<(usize, GfmLinkKind, usize)> {
    let bytes = src.as_bytes();
    let mut i = start;
    while i < limit {
        let b = bytes[i];
        if b == b'w' && bytes[i..].starts_with(b"www.") && is_url_start_boundary(src, i, autolink_boundaries)
        {
            return Some((i, GfmLinkKind::Www, 4));
        }
        if matches!(b, b'h' | b'H' | b'f' | b'F') {
            let scheme_len =
                if bytes[i..].len() >= 8 && bytes[i..i + 8].eq_ignore_ascii_case(b"https://") {
                    8
                } else if bytes[i..].len() >= 7 && bytes[i..i + 7].eq_ignore_ascii_case(b"http://")
                {
                    7
                } else if bytes[i..].len() >= 6 && bytes[i..i + 6].eq_ignore_ascii_case(b"ftp://") {
                    6
                } else {
                    0
                };
            if scheme_len > 0 && is_url_start_boundary(src, i, autolink_boundaries) {
                return Some((i, GfmLinkKind::Scheme, scheme_len));
            }
        }
        i += 1;
    }
    None
}

#[inline]
fn is_url_start_boundary(src: &str, pos: usize, autolink_boundaries: bool) -> bool {
    if pos == 0 {
        return true;
    }
    let b = src.as_bytes()[pos - 1];
    if is_autolink_boundary(b) {
        return true;
    }
    if autolink_boundaries && b >= 0x80 {
        if let Some(ch) = src[..pos].chars().next_back() {
            return is_script_autolink_boundary(ch) || is_cjk_char(ch);
        }
    }
    false
}

// ============================================================================
// GFM §6.9 Extended Autolinks (handles contiguous adjacent Text nodes cleanly)
// ============================================================================

#[cold]
#[inline(never)]
fn apply_gfm_autolinks<'a>(
    nodes: &mut Vec<Inline<'a>>,
    in_link: bool,
    autolink_boundaries: bool,
    plain_base_offset: Option<u32>,
) {
    if in_link {
        return;
    }
    // First merge any adjacent Text runs ONLY if there are autolink triggers in the block
    let has_trigger = nodes.iter().any(|n| match n {
        Inline::Text(s) => may_contain_gfm_autolink(s.as_bytes()),
        Inline::Emph { .. } | Inline::Strong { .. } | Inline::Strikethrough { .. } => true,
        _ => false,
    });
    if !has_trigger {
        return;
    }

    // Coalesce adjacent Text runs that could span an autolink (e.g. `foo` + `_` + `bar@baz.com`)
    let mut idx = 0;
    while idx + 1 < nodes.len() {
        if matches!(nodes[idx], Inline::Text(_)) && matches!(nodes[idx + 1], Inline::Text(_)) {
            if let Inline::Text(next_s) = nodes.remove(idx + 1) {
                if let Inline::Text(prev_s) = &mut nodes[idx] {
                    prev_s.to_mut().push_str(&next_s);
                }
            }
        } else {
            idx += 1;
        }
    }

    let mut i = 0;
    while i < nodes.len() {
        match &mut nodes[i] {
            Inline::Link { .. } => i += 1,
            Inline::Emph { children, .. }
            | Inline::Strong { children, .. }
            | Inline::Strikethrough { children, .. } => {
                apply_gfm_autolinks(children, false, autolink_boundaries, None);
                i += 1;
            }
            Inline::Text(cow) => {
                if !may_contain_gfm_autolink(cow.as_bytes()) {
                    i += 1;
                    continue;
                }
                let replacement = match cow {
                    Cow::Borrowed(s) => {
                        split_gfm_autolinks_borrowed(s, autolink_boundaries, plain_base_offset)
                    }
                    Cow::Owned(s) => {
                        split_gfm_autolinks_owned(s, autolink_boundaries, plain_base_offset)
                    }
                };
                if let Some(rep) = replacement {
                    let count = rep.len();
                    nodes.splice(i..=i, rep);
                    i += count;
                } else {
                    i += 1;
                }
            }
            _ => i += 1,
        }
    }
}

fn split_gfm_autolinks_borrowed<'a>(
    text: &'a str,
    autolink_boundaries: bool,
    base_off: Option<u32>,
) -> Option<Vec<Inline<'a>>> {
    let spans = find_gfm_autolink_spans(text, autolink_boundaries)?;
    let mut out = Vec::with_capacity(spans.len() * 2 + 1);
    let mut last = 0;
    for (start, end, kind) in spans {
        if start > last {
            out.push(Inline::Text(Cow::Borrowed(&text[last..start])));
        }
        let matched = &text[start..end];
        let url = match kind {
            GfmLinkKind::Www => {
                let mut h = String::with_capacity(7 + matched.len());
                h.push_str("http://");
                h.push_str(matched);
                Cow::Owned(h)
            }
            GfmLinkKind::Scheme => Cow::Borrowed(matched),
            GfmLinkKind::Email => {
                let mut h = String::with_capacity(7 + matched.len());
                h.push_str("mailto:");
                h.push_str(matched);
                Cow::Owned(h)
            }
        };
        let span = base_off.map(|b| (b.saturating_add(start as u32), b.saturating_add(end as u32)));
        out.push(Inline::Link {
            url,
            title: None,
            children: alloc::vec![Inline::Text(Cow::Borrowed(matched))],
            provisional: false,
            span,
        });
        last = end;
    }
    if last < text.len() {
        out.push(Inline::Text(Cow::Borrowed(&text[last..])));
    }
    Some(out)
}

fn split_gfm_autolinks_owned<'a>(
    text: &str,
    autolink_boundaries: bool,
    base_off: Option<u32>,
) -> Option<Vec<Inline<'a>>> {
    let spans = find_gfm_autolink_spans(text, autolink_boundaries)?;
    let mut out = Vec::with_capacity(spans.len() * 2 + 1);
    let mut last = 0;
    for (start, end, kind) in spans {
        if start > last {
            out.push(Inline::Text(Cow::Owned(String::from(&text[last..start]))));
        }
        let matched = &text[start..end];
        let url = match kind {
            GfmLinkKind::Www => {
                let mut h = String::with_capacity(7 + matched.len());
                h.push_str("http://");
                h.push_str(matched);
                Cow::Owned(h)
            }
            GfmLinkKind::Scheme => Cow::Owned(String::from(matched)),
            GfmLinkKind::Email => {
                let mut h = String::with_capacity(7 + matched.len());
                h.push_str("mailto:");
                h.push_str(matched);
                Cow::Owned(h)
            }
        };
        let span = base_off.map(|b| (b.saturating_add(start as u32), b.saturating_add(end as u32)));
        out.push(Inline::Link {
            url,
            title: None,
            children: alloc::vec![Inline::Text(Cow::Owned(String::from(matched)))],
            provisional: false,
            span,
        });
        last = end;
    }
    if last < text.len() {
        out.push(Inline::Text(Cow::Owned(String::from(&text[last..]))));
    }
    Some(out)
}

#[derive(Copy, Clone)]
enum GfmLinkKind {
    Www,
    Scheme,
    Email,
}

fn find_gfm_autolink_spans(
    text: &str,
    autolink_boundaries: bool,
) -> Option<Vec<(usize, usize, GfmLinkKind)>> {
    let bytes = text.as_bytes();
    let mut spans = Vec::new();
    let mut last_emit = 0usize;
    let mut i = 0usize;

    while i < bytes.len() {
        if i + 4 < bytes.len()
            && bytes[i..].starts_with(b"www.")
            && is_url_start_boundary(text, i, autolink_boundaries)
        {
            if let Some(end) = scan_gfm_url_body(text, i + 4, true, autolink_boundaries) {
                if let Some(trimmed) =
                    trim_gfm_url(&text[i..end], !autolink_boundaries, !autolink_boundaries)
                {
                    let link_end = i + trimmed.len();
                    spans.push((i, link_end, GfmLinkKind::Www));
                    last_emit = link_end;
                    i = link_end;
                    continue;
                }
            }
        }

        let scheme_len = if bytes[i..].len() >= 8 && bytes[i..i + 8].eq_ignore_ascii_case(b"https://")
        {
            8
        } else if bytes[i..].len() >= 7 && bytes[i..i + 7].eq_ignore_ascii_case(b"http://") {
            7
        } else if bytes[i..].len() >= 6 && bytes[i..i + 6].eq_ignore_ascii_case(b"ftp://") {
            6
        } else {
            0
        };
        if scheme_len > 0 && is_url_start_boundary(text, i, autolink_boundaries) {
            if let Some(end) = scan_gfm_url_body(text, i + scheme_len, false, autolink_boundaries) {
                if let Some(trimmed) =
                    trim_gfm_url(&text[i..end], !autolink_boundaries, !autolink_boundaries)
                {
                    if trimmed.len() > scheme_len {
                        let link_end = i + trimmed.len();
                        spans.push((i, link_end, GfmLinkKind::Scheme));
                        last_emit = link_end;
                        i = link_end;
                        continue;
                    }
                }
            }
        }

        if bytes[i] == b'@' && i > last_emit {
            if let Some((e_start, e_end)) = scan_gfm_email(text, i, last_emit) {
                spans.push((e_start, e_end, GfmLinkKind::Email));
                // Issue #4.2: If a separator like `+` directly follows a matched email
                // (`ops@example.com+admin@example.com`), skip past it so it is not swallowed
                // into the next email's local part.
                if e_end < bytes.len() && matches!(bytes[e_end], b'+' | b'.' | b'-' | b'_') {
                    last_emit = e_end + 1;
                    i = e_end + 1;
                } else {
                    last_emit = e_end;
                    i = e_end;
                }
                continue;
            }
        }

        i += 1;
    }

    if spans.is_empty() {
        None
    } else {
        Some(spans)
    }
}

#[inline]
fn is_autolink_boundary(b: u8) -> bool {
    b.is_ascii_whitespace() || matches!(b, b'(' | b'*' | b'_' | b'~')
}

fn scan_gfm_url_body(
    text: &str,
    domain_start: usize,
    require_dot: bool,
    autolink_boundaries: bool,
) -> Option<usize> {
    let bytes = text.as_bytes();
    let mut i = domain_start;

    // Issue #9.5: Bracketed IPv6 literal host (e.g. `http://[::1]:5173/`)
    if autolink_boundaries && !require_dot && i < bytes.len() && bytes[i] == b'[' {
        i += 1;
        let v6_start = i;
        let mut has_colon = false;
        while i < bytes.len() && (bytes[i].is_ascii_hexdigit() || bytes[i] == b':') {
            if bytes[i] == b':' {
                has_colon = true;
            }
            i += 1;
        }
        if !has_colon || i == v6_start || i >= bytes.len() || bytes[i] != b']' {
            return None;
        }
        i += 1; // consume ']'
    } else {
        let mut dots = 0usize;
        let mut seg_len = 0usize;
        let mut last_seg_has_underscore = false;
        let mut prev_seg_has_underscore = false;

        while i < bytes.len() {
            let b = bytes[i];
            if b.is_ascii_alphanumeric() || b == b'-' {
                seg_len += 1;
                i += 1;
            } else if b == b'_' {
                seg_len += 1;
                last_seg_has_underscore = true;
                i += 1;
            } else if b == b'.' {
                if seg_len == 0 {
                    break;
                }
                dots += 1;
                prev_seg_has_underscore = last_seg_has_underscore;
                last_seg_has_underscore = false;
                seg_len = 0;
                i += 1;
            } else {
                break;
            }
        }

        if seg_len == 0 && i > domain_start && bytes[i - 1] == b'.' {
            dots = dots.saturating_sub(1);
        }

        if (require_dot && dots == 0) || i == domain_start {
            return None;
        }
        if last_seg_has_underscore || prev_seg_has_underscore {
            return None;
        }
    }

    while i < bytes.len() && !bytes[i].is_ascii_whitespace() && bytes[i] != b'<' {
        if autolink_boundaries && bytes[i] >= 0x80 {
            if let Some(ch) = text[i..].chars().next() {
                if is_script_autolink_boundary(ch) {
                    break;
                }
                i += ch.len_utf8();
                continue;
            }
        }
        i += 1;
    }
    Some(i)
}

fn trim_gfm_url(mut s: &str, trim_underscore: bool, trim_tilde: bool) -> Option<&str> {
    loop {
        let prev_len = s.len();
        s = s.trim_end_matches(|c| {
            matches!(c, '?' | '!' | '.' | ',' | ':' | '*')
                || (trim_underscore && c == '_')
                || (trim_tilde && c == '~')
        });
        if s.ends_with(')') {
            let opens = s.bytes().filter(|&b| b == b'(').count();
            let closes = s.bytes().filter(|&b| b == b')').count();
            if closes > opens {
                s = &s[..s.len() - 1];
            }
        }
        if s.ends_with(';') {
            if let Some(amp) = s.rfind('&') {
                let name = &s[amp + 1..s.len() - 1];
                if !name.is_empty() && name.bytes().all(|b| b.is_ascii_alphanumeric()) {
                    s = &s[..amp];
                }
            }
        }
        if s.len() == prev_len {
            break;
        }
    }
    if s.is_empty() {
        None
    } else {
        Some(s)
    }
}

fn scan_gfm_email(text: &str, at_pos: usize, min_start: usize) -> Option<(usize, usize)> {
    let bytes = text.as_bytes();
    let mut start = at_pos;
    while start > min_start {
        let b = bytes[start - 1];
        if b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_' | b'+') {
            start -= 1;
        } else {
            break;
        }
    }
    if start == at_pos {
        return None;
    }

    let mut end = at_pos + 1;
    let mut has_dot = false;
    while end < bytes.len() {
        let b = bytes[end];
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_') {
            end += 1;
        } else if b == b'.' {
            if end == at_pos + 1 || bytes[end - 1] == b'.' {
                break;
            }
            has_dot = true;
            end += 1;
        } else {
            break;
        }
    }
    while end > at_pos + 1 && bytes[end - 1] == b'.' {
        end -= 1;
    }
    if end <= at_pos + 1 || matches!(bytes[end - 1], b'-' | b'_') {
        return None;
    }
    let domain = &bytes[at_pos + 1..end];
    if !has_dot || !domain.contains(&b'.') {
        return None;
    }

    Some((start, end))
}
