#![cfg_attr(not(feature = "std"), no_std)]
#![deny(unsafe_code)]

//! Lightweight, zero-dependency TeX → MathML Core (HTML) and TeX → Unicode (Terminal)
//! renderer for AI-era STEM responses.
//!
//! Supports environments (`aligned`, `align`, `matrix`, `pmatrix`, `bmatrix`, `Bmatrix`,
//! `vmatrix`, `Vmatrix`, `cases`, `array`, `gathered`, `split`, `smallmatrix`), `\\` row
//! breaks, math alphabets (`\mathbb`, `\mathcal`, `\mathfrak`, `\mathbf`, `\boldsymbol`,
//! `\mathrm`, `\mathsf`, `\mathtt`), accents (`\vec`, `\hat`, `\bar`, `\tilde`, `\overline`,
//! `\underline`, `\dot`, `\ddot`), structural commands (`\frac`, `\sqrt`, `\binom`,
//! `\overset`, `\underset`, `\overbrace`, `\underbrace`, `\substack`, `\xrightarrow`,
//! `\xleftarrow`, `\boxed`, `\quad`, `\qquad`, `\not`, `\limits`), stretchy `\left...\right`
//! delimiters, and ~140 sorted TeX symbols.

extern crate alloc;

use alloc::boxed::Box;
use alloc::string::String;
use alloc::vec;
use alloc::vec::Vec;

const MAX_TEX_DEPTH: usize = 64;

/// Convert a TeX expression into clean HTML5 MathML Core markup.
pub fn tex_to_mathml(tex: &str, display: bool) -> String {
    tex_to_mathml_with_options(tex, display, false)
}

/// Convert a TeX expression into HTML5 MathML Core markup with optional
/// `role="img" aria-label="..."` accessibility/copy attribute.
pub fn tex_to_mathml_with_options(tex: &str, display: bool, emit_aria_label: bool) -> String {
    let mut out = String::with_capacity(tex.len() * 3 + 48);
    tex_to_mathml_into(tex, display, emit_aria_label, None, &mut out);
    out
}

/// Render MathML directly into an existing `String` buffer with optional `data-sourcepos`
/// and `role="img" aria-label="..."`.
pub fn tex_to_mathml_into(
    tex: &str,
    display: bool,
    emit_aria_label: bool,
    sourcepos: Option<(u32, u32)>,
    out: &mut String,
) {
    out.push_str("<math");
    if display {
        out.push_str(" display=\"block\"");
    }
    out.push_str(" xmlns=\"http://www.w3.org/1998/Math/MathML\"");
    if emit_aria_label {
        out.push_str(" role=\"img\" aria-label=\"");
        escape_xml_clean(tex.trim(), out);
        out.push('"');
    }
    if let Some((s, e)) = sourcepos {
        out.push_str(" data-sourcepos=\"");
        push_u32(out, s);
        out.push('-');
        push_u32(out, e);
        out.push('"');
    }
    out.push('>');
    let mut parser = TexParser::new(tex, display);
    let nodes = parser.parse_top();
    emit_mathml_seq(&nodes, out);
    out.push_str("</math>");
}

/// Convert a TeX expression into crisp Unicode text for terminal/TUI rendering.
pub fn tex_to_unicode(tex: &str) -> String {
    let mut parser = TexParser::new(tex, false);
    let nodes = parser.parse_top();
    let mut out = String::with_capacity(tex.len());
    emit_unicode_seq(&nodes, &mut out);
    out
}

#[inline]
fn push_u32(out: &mut String, mut n: u32) {
    if n == 0 {
        out.push('0');
        return;
    }
    let mut buf = [0u8; 10];
    let mut i = 10;
    while n > 0 {
        i -= 1;
        buf[i] = b'0' + (n % 10) as u8;
        n /= 10;
    }
    if let Ok(s) = core::str::from_utf8(&buf[i..]) {
        out.push_str(s);
    }
}

#[derive(Clone, Debug)]
enum MathNode {
    Ident(String),
    Number(String),
    Op(String),
    StretchyOp(String),
    Text(String),
    Space(&'static str),
    Group(Vec<MathNode>),
    Styled {
        variant: &'static str,
        body: Vec<MathNode>,
    },
    Boxed(Vec<MathNode>),
    Frac {
        num: Vec<MathNode>,
        den: Vec<MathNode>,
        linethickness_zero: bool,
    },
    Sqrt(Option<Vec<MathNode>>, Vec<MathNode>),
    SubSup {
        base: Box<MathNode>,
        sub: Option<Vec<MathNode>>,
        sup: Option<Vec<MathNode>>,
        underover: bool,
    },
    Over {
        base: Vec<MathNode>,
        over: Vec<MathNode>,
        accent: bool,
    },
    Under {
        base: Vec<MathNode>,
        under: Vec<MathNode>,
        accent: bool,
    },
    Fenced {
        open: String,
        close: String,
        body: Vec<MathNode>,
    },
    Table(Vec<Vec<Vec<MathNode>>>),
}

impl MathNode {
    fn prefers_underover(&self) -> bool {
        match self {
            MathNode::Op(s) => matches!(
                s.as_str(),
                "∑" | "∏" | "∐" | "⋃" | "⋂" | "⨁" | "⨂" | "⋁" | "⋀"
            ),
            MathNode::Text(s) => matches!(
                s.as_str(),
                "lim" | "sup" | "inf" | "max" | "min" | "det" | "Pr" | "gcd"
            ),
            MathNode::Over { .. } | MathNode::Under { .. } => true,
            _ => false,
        }
    }
}

#[derive(Copy, Clone, Eq, PartialEq)]
enum StopReason {
    Eof,
    CloseBrace,
    RightDelim,
    EndEnv,
    CellSep,
    RowSep,
}

struct TexParser<'a> {
    src: &'a str,
    bytes: &'a [u8],
    pos: usize,
    display: bool,
    depth: usize,
}

impl<'a> TexParser<'a> {
    fn new(src: &'a str, display: bool) -> Self {
        Self {
            src,
            bytes: src.as_bytes(),
            pos: 0,
            display,
            depth: 0,
        }
    }

    /// Skip ASCII whitespace AND ASCII C0/DEL control bytes (prevents invalid XML 1.0 `<mo>\x1b</mo>`).
    fn skip_ws(&mut self) {
        while self.pos < self.bytes.len()
            && (self.bytes[self.pos].is_ascii_whitespace()
                || self.bytes[self.pos].is_ascii_control())
        {
            self.pos += 1;
        }
    }

    /// Parse top-level expression; if top-level `\\` row breaks or `&` alignment tabs occur,
    /// automatically wrap rows into `<mtable>`.
    fn parse_top(&mut self) -> Vec<MathNode> {
        let rows = self.parse_table_rows(false, None);
        if rows.len() == 1 && rows[0].len() == 1 {
            rows.into_iter().next().unwrap().into_iter().next().unwrap()
        } else {
            vec![MathNode::Table(rows)]
        }
    }

    fn parse_table_rows(&mut self, stop_brace: bool, end_env: Option<&str>) -> Vec<Vec<Vec<MathNode>>> {
        let mut rows: Vec<Vec<Vec<MathNode>>> = Vec::new();
        let mut cur_row: Vec<Vec<MathNode>> = Vec::new();
        loop {
            let (cell, reason) = self.parse_seq_until(stop_brace, false, end_env, true);
            cur_row.push(cell);
            match reason {
                StopReason::CellSep => {}
                StopReason::RowSep => {
                    rows.push(core::mem::take(&mut cur_row));
                    // Optional spacing bracket like `\\[4pt]`
                    self.skip_opt_spacing_bracket();
                }
                StopReason::EndEnv | StopReason::CloseBrace | StopReason::Eof | StopReason::RightDelim => {
                    if !cur_row.is_empty() {
                        // Drop trailing empty row caused by trailing `\\` right before `\end{...}`
                        let is_trailing_empty =
                            !rows.is_empty() && cur_row.len() == 1 && cur_row[0].is_empty();
                        if !is_trailing_empty {
                            rows.push(cur_row);
                        }
                    }
                    break;
                }
            }
        }
        if rows.is_empty() {
            rows.push(vec![Vec::new()]);
        }
        rows
    }

    fn skip_opt_spacing_bracket(&mut self) {
        self.skip_ws();
        if self.pos < self.bytes.len() && self.bytes[self.pos] == b'[' {
            let save = self.pos;
            self.pos += 1;
            let mut ok = false;
            while self.pos < self.bytes.len() {
                if self.bytes[self.pos] == b']' {
                    self.pos += 1;
                    ok = true;
                    break;
                }
                if matches!(self.bytes[self.pos], b'{' | b'}' | b'\\') {
                    break;
                }
                self.pos += 1;
            }
            if !ok {
                self.pos = save;
            }
        }
    }

    fn parse_seq_until(
        &mut self,
        stop_brace: bool,
        stop_right: bool,
        end_env: Option<&str>,
        allow_table_seps: bool,
    ) -> (Vec<MathNode>, StopReason) {
        let mut nodes = Vec::new();
        if self.depth >= MAX_TEX_DEPTH {
            return (nodes, StopReason::Eof);
        }
        self.depth += 1;

        let reason = loop {
            self.skip_ws();
            if self.pos >= self.bytes.len() {
                break StopReason::Eof;
            }
            let b = self.bytes[self.pos];
            if stop_brace && b == b'}' {
                self.pos += 1;
                break StopReason::CloseBrace;
            }
            if allow_table_seps && b == b'&' {
                self.pos += 1;
                break StopReason::CellSep;
            }
            if b == b'\\' {
                // Check `\\` or `\cr` row break
                if allow_table_seps && self.pos + 1 < self.bytes.len() && self.bytes[self.pos + 1] == b'\\' {
                    self.pos += 2;
                    // Optional star `\\*`
                    if self.pos < self.bytes.len() && self.bytes[self.pos] == b'*' {
                        self.pos += 1;
                    }
                    break StopReason::RowSep;
                }
                if stop_right && self.starts_with_cmd("right") {
                    self.pos += 6; // `\right`
                    break StopReason::RightDelim;
                }
                if let Some(target_env) = end_env {
                    if self.starts_with_cmd("end") {
                        let save = self.pos;
                        self.pos += 4; // `\end`
                        let got_env = self.parse_braced_text();
                        if got_env == target_env || got_env.is_empty() {
                            break StopReason::EndEnv;
                        }
                        self.pos = save;
                    }
                }
                if allow_table_seps && self.starts_with_cmd("cr") {
                    self.pos += 3;
                    break StopReason::RowSep;
                }
            }

            if let Some(mut atom) = self.parse_atom() {
                let mut sub = None;
                let mut sup = None;
                let mut force_limits: Option<bool> = None;
                loop {
                    self.skip_ws();
                    if self.pos < self.bytes.len() && self.bytes[self.pos] == b'\\' {
                        if self.starts_with_cmd("limits") {
                            self.pos += 7;
                            force_limits = Some(true);
                            continue;
                        }
                        if self.starts_with_cmd("nolimits") {
                            self.pos += 9;
                            force_limits = Some(false);
                            continue;
                        }
                    }
                    if self.pos < self.bytes.len() && self.bytes[self.pos] == b'_' && sub.is_none()
                    {
                        self.pos += 1;
                        sub = Some(self.parse_arg());
                    } else if self.pos < self.bytes.len()
                        && self.bytes[self.pos] == b'^'
                        && sup.is_none()
                    {
                        self.pos += 1;
                        sup = Some(self.parse_arg());
                    } else if self.pos < self.bytes.len() && self.bytes[self.pos] == b'\'' {
                        // Prime(s) `x'`, `x''` -> superscript prime
                        let mut primes = String::new();
                        while self.pos < self.bytes.len() && self.bytes[self.pos] == b'\'' {
                            primes.push('′');
                            self.pos += 1;
                        }
                        let pnode = MathNode::Op(primes);
                        if let Some(ref mut sp) = sup {
                            sp.push(pnode);
                        } else {
                            sup = Some(vec![pnode]);
                        }
                    } else {
                        break;
                    }
                }
                if sub.is_some() || sup.is_some() {
                    let underover = match force_limits {
                        Some(v) => v,
                        None => {
                            matches!(atom, MathNode::Over { .. } | MathNode::Under { .. })
                                || (self.display && atom.prefers_underover())
                        }
                    };
                    atom = MathNode::SubSup {
                        base: Box::new(atom),
                        sub,
                        sup,
                        underover,
                    };
                }
                nodes.push(atom);
            }
        };

        self.depth -= 1;
        (nodes, reason)
    }

    #[inline]
    fn starts_with_cmd(&self, cmd: &str) -> bool {
        let rest = &self.bytes[self.pos..];
        let clen = cmd.len();
        if rest.len() < 1 + clen || rest[0] != b'\\' {
            return false;
        }
        if &rest[1..1 + clen] != cmd.as_bytes() {
            return false;
        }
        rest.len() == 1 + clen || !rest[1 + clen].is_ascii_alphabetic()
    }

    fn parse_arg(&mut self) -> Vec<MathNode> {
        self.skip_ws();
        if self.pos < self.bytes.len() && self.bytes[self.pos] == b'{' {
            self.pos += 1;
            self.parse_seq_until(true, false, None, false).0
        } else if let Some(atom) = self.parse_atom() {
            vec![atom]
        } else {
            Vec::new()
        }
    }

    fn parse_braced_text(&mut self) -> String {
        self.skip_ws();
        if self.pos < self.bytes.len() && self.bytes[self.pos] == b'{' {
            self.pos += 1;
            let s = self.pos;
            let mut depth = 1usize;
            while self.pos < self.bytes.len() && depth > 0 {
                match self.bytes[self.pos] {
                    b'\\' if self.pos + 1 < self.bytes.len() => {
                        self.pos += 2;
                        continue;
                    }
                    b'{' => depth += 1,
                    b'}' => depth -= 1,
                    _ => {}
                }
                if depth > 0 {
                    self.pos += 1;
                }
            }
            let txt = String::from(&self.src[s..self.pos]);
            if self.pos < self.bytes.len() {
                self.pos += 1;
            }
            txt
        } else if self.pos < self.bytes.len() {
            let ch = self.src[self.pos..].chars().next().unwrap();
            self.pos += ch.len_utf8();
            let mut s = String::new();
            s.push(ch);
            s
        } else {
            String::new()
        }
    }

    fn parse_opt_bracket_arg(&mut self) -> Option<Vec<MathNode>> {
        self.skip_ws();
        if self.pos < self.bytes.len() && self.bytes[self.pos] == b'[' {
            self.pos += 1;
            let start = self.pos;
            let mut depth = 1usize;
            while self.pos < self.bytes.len() && depth > 0 {
                match self.bytes[self.pos] {
                    b'[' => depth += 1,
                    b']' => depth -= 1,
                    _ => {}
                }
                if depth > 0 {
                    self.pos += 1;
                }
            }
            let inner = &self.src[start..self.pos];
            if self.pos < self.bytes.len() {
                self.pos += 1;
            }
            let mut sub = TexParser::new(inner, false);
            sub.depth = self.depth + 1;
            Some(sub.parse_seq_until(false, false, None, false).0)
        } else {
            None
        }
    }

    fn parse_delimiter(&mut self) -> String {
        self.skip_ws();
        if self.pos >= self.bytes.len() {
            return String::new();
        }
        let b = self.bytes[self.pos];
        if b == b'.' {
            self.pos += 1;
            return String::new();
        }
        if b == b'\\' {
            self.pos += 1;
            if self.pos >= self.bytes.len() {
                return String::new();
            }
            if !self.bytes[self.pos].is_ascii_alphabetic() {
                let ch = self.src[self.pos..].chars().next().unwrap();
                self.pos += ch.len_utf8();
                return match ch {
                    '{' => String::from("{"),
                    '}' => String::from("}"),
                    '|' => String::from("‖"),
                    '\\' => String::from("\\"),
                    _ => {
                        let mut s = String::new();
                        s.push(ch);
                        s
                    }
                };
            }
            let start = self.pos;
            while self.pos < self.bytes.len() && self.bytes[self.pos].is_ascii_alphabetic() {
                self.pos += 1;
            }
            let cmd = &self.src[start..self.pos];
            return match cmd {
                "lbrace" => String::from("{"),
                "rbrace" => String::from("}"),
                "vert" => String::from("|"),
                "Vert" => String::from("‖"),
                "backslash" => String::from("\\"),
                _ => {
                    if let Some((sym, _)) = lookup_tex_symbol(cmd) {
                        String::from(sym)
                    } else {
                        String::new()
                    }
                }
            };
        }
        let ch = self.src[self.pos..].chars().next().unwrap();
        self.pos += ch.len_utf8();
        let mut s = String::new();
        s.push(ch);
        s
    }

    fn parse_atom(&mut self) -> Option<MathNode> {
        self.skip_ws();
        if self.pos >= self.bytes.len() {
            return None;
        }
        let b = self.bytes[self.pos];
        match b {
            b'{' => {
                self.pos += 1;
                Some(MathNode::Group(
                    self.parse_seq_until(true, false, None, false).0,
                ))
            }
            b'}' => {
                self.pos += 1;
                None
            }
            b'\\' => self.parse_command(),
            b'~' => {
                self.pos += 1;
                Some(MathNode::Space("0.25em"))
            }
            b'0'..=b'9' => {
                let start = self.pos;
                while self.pos < self.bytes.len()
                    && (self.bytes[self.pos].is_ascii_digit() || self.bytes[self.pos] == b'.')
                {
                    self.pos += 1;
                }
                Some(MathNode::Number(String::from(&self.src[start..self.pos])))
            }
            b'A'..=b'Z' | b'a'..=b'z' => {
                let s = String::from(&self.src[self.pos..self.pos + 1]);
                self.pos += 1;
                Some(MathNode::Ident(s))
            }
            b'+' | b'-' | b'=' | b'<' | b'>' | b'/' | b'*' | b'(' | b')' | b'[' | b']' | b'|'
            | b',' | b';' | b':' | b'!' => {
                let s = if b == b'-' {
                    String::from("\u{2212}")
                } else {
                    String::from(&self.src[self.pos..self.pos + 1])
                };
                self.pos += 1;
                Some(MathNode::Op(s))
            }
            _ => {
                let ch = self.src[self.pos..].chars().next()?;
                self.pos += ch.len_utf8();
                if ch.is_control() {
                    return None;
                }
                let mut s = String::new();
                s.push(ch);
                Some(MathNode::Op(s))
            }
        }
    }

    fn parse_command(&mut self) -> Option<MathNode> {
        self.pos += 1; // '\'
        if self.pos >= self.bytes.len() {
            return None;
        }
        if !self.bytes[self.pos].is_ascii_alphabetic() {
            let ch = self.src[self.pos..].chars().next()?;
            self.pos += ch.len_utf8();
            if ch.is_control() {
                return None;
            }
            return match ch {
                ',' => Some(MathNode::Space("0.167em")),
                ':' => Some(MathNode::Space("0.222em")),
                ';' => Some(MathNode::Space("0.278em")),
                '!' => Some(MathNode::Space("-0.167em")),
                ' ' => Some(MathNode::Space("0.25em")),
                '{' => Some(MathNode::Op(String::from("{"))),
                '}' => Some(MathNode::Op(String::from("}"))),
                '|' => Some(MathNode::Op(String::from("‖"))),
                '%' => Some(MathNode::Op(String::from("%"))),
                '&' => Some(MathNode::Op(String::from("&"))),
                '$' => Some(MathNode::Op(String::from("$"))),
                '#' => Some(MathNode::Op(String::from("#"))),
                '_' => Some(MathNode::Op(String::from("_"))),
                _ => {
                    let mut tmp = String::new();
                    tmp.push(ch);
                    Some(MathNode::Op(tmp))
                }
            };
        }
        let start = self.pos;
        while self.pos < self.bytes.len() && self.bytes[self.pos].is_ascii_alphabetic() {
            self.pos += 1;
        }
        let cmd = &self.src[start..self.pos];
        match cmd {
            "begin" => self.parse_environment(),
            "left" => {
                let open = self.parse_delimiter();
                let (body, reason) = self.parse_seq_until(false, true, None, false);
                let close = if reason == StopReason::RightDelim {
                    self.parse_delimiter()
                } else {
                    String::new()
                };
                Some(MathNode::Fenced { open, close, body })
            }
            "right" => {
                // Stray unmatched `\right`: consume delimiter gracefully
                let d = self.parse_delimiter();
                if d.is_empty() {
                    None
                } else {
                    Some(MathNode::StretchyOp(d))
                }
            }
            "big" | "Big" | "bigg" | "Bigg" | "bigl" | "bigr" | "Bigl" | "Bigr" | "biggl"
            | "biggr" | "Biggl" | "Biggr" => {
                let d = self.parse_delimiter();
                if d.is_empty() {
                    None
                } else {
                    Some(MathNode::StretchyOp(d))
                }
            }
            "frac" | "dfrac" | "tfrac" | "cfrac" => {
                let num = self.parse_arg();
                let den = self.parse_arg();
                Some(MathNode::Frac {
                    num,
                    den,
                    linethickness_zero: false,
                })
            }
            "binom" | "tbinom" | "dbinom" => {
                let num = self.parse_arg();
                let den = self.parse_arg();
                Some(MathNode::Fenced {
                    open: String::from("("),
                    close: String::from(")"),
                    body: vec![MathNode::Frac {
                        num,
                        den,
                        linethickness_zero: true,
                    }],
                })
            }
            "sqrt" => {
                let deg = self.parse_opt_bracket_arg();
                let rad = self.parse_arg();
                Some(MathNode::Sqrt(deg, rad))
            }
            "text" | "textrm" | "mathrm" | "operatorname" | "textbf" | "textit" | "mbox" => {
                let txt = self.parse_braced_text();
                Some(MathNode::Text(txt))
            }
            "mathbb" => {
                let raw = self.parse_braced_text();
                Some(MathNode::Ident(map_math_alphabet(&raw, Alphabet::Blackboard)))
            }
            "mathcal" | "mathscr" => {
                let raw = self.parse_braced_text();
                Some(MathNode::Ident(map_math_alphabet(&raw, Alphabet::Calligraphic)))
            }
            "mathfrak" => {
                let raw = self.parse_braced_text();
                Some(MathNode::Ident(map_math_alphabet(&raw, Alphabet::Fraktur)))
            }
            "mathbf" | "boldsymbol" | "bm" => Some(MathNode::Styled {
                variant: "bold",
                body: self.parse_arg(),
            }),
            "mathit" => Some(MathNode::Styled {
                variant: "italic",
                body: self.parse_arg(),
            }),
            "mathsf" => Some(MathNode::Styled {
                variant: "sans-serif",
                body: self.parse_arg(),
            }),
            "mathtt" => Some(MathNode::Styled {
                variant: "monospace",
                body: self.parse_arg(),
            }),
            "vec" => Some(MathNode::Over {
                base: self.parse_arg(),
                over: vec![MathNode::Op(String::from("→"))],
                accent: true,
            }),
            "hat" | "widehat" => Some(MathNode::Over {
                base: self.parse_arg(),
                over: vec![MathNode::Op(String::from("^"))],
                accent: true,
            }),
            "bar" | "overline" => Some(MathNode::Over {
                base: self.parse_arg(),
                over: vec![MathNode::Op(String::from("¯"))],
                accent: true,
            }),
            "underline" => Some(MathNode::Under {
                base: self.parse_arg(),
                under: vec![MathNode::Op(String::from("_"))],
                accent: true,
            }),
            "tilde" | "widetilde" => Some(MathNode::Over {
                base: self.parse_arg(),
                over: vec![MathNode::Op(String::from("~"))],
                accent: true,
            }),
            "dot" => Some(MathNode::Over {
                base: self.parse_arg(),
                over: vec![MathNode::Op(String::from("˙"))],
                accent: true,
            }),
            "ddot" => Some(MathNode::Over {
                base: self.parse_arg(),
                over: vec![MathNode::Op(String::from("¨"))],
                accent: true,
            }),
            "acute" => Some(MathNode::Over {
                base: self.parse_arg(),
                over: vec![MathNode::Op(String::from("´"))],
                accent: true,
            }),
            "grave" => Some(MathNode::Over {
                base: self.parse_arg(),
                over: vec![MathNode::Op(String::from("`"))],
                accent: true,
            }),
            "breve" => Some(MathNode::Over {
                base: self.parse_arg(),
                over: vec![MathNode::Op(String::from("˘"))],
                accent: true,
            }),
            "check" => Some(MathNode::Over {
                base: self.parse_arg(),
                over: vec![MathNode::Op(String::from("ˇ"))],
                accent: true,
            }),
            "overbrace" => Some(MathNode::Over {
                base: self.parse_arg(),
                over: vec![MathNode::StretchyOp(String::from("⏞"))],
                accent: false,
            }),
            "underbrace" => Some(MathNode::Under {
                base: self.parse_arg(),
                under: vec![MathNode::StretchyOp(String::from("⏟"))],
                accent: false,
            }),
            "overset" => {
                let over = self.parse_arg();
                let base = self.parse_arg();
                Some(MathNode::Over {
                    base,
                    over,
                    accent: false,
                })
            }
            "underset" => {
                let under = self.parse_arg();
                let base = self.parse_arg();
                Some(MathNode::Under {
                    base,
                    under,
                    accent: false,
                })
            }
            "substack" => {
                self.skip_ws();
                if self.pos < self.bytes.len() && self.bytes[self.pos] == b'{' {
                    self.pos += 1;
                    let rows = self.parse_table_rows(true, None);
                    Some(MathNode::Table(rows))
                } else {
                    Some(MathNode::Group(self.parse_arg()))
                }
            }
            "xrightarrow" | "xleftarrow" => {
                let below = self.parse_opt_bracket_arg();
                let above = self.parse_arg();
                let arrow = if cmd == "xrightarrow" { "→" } else { "←" };
                Some(MathNode::SubSup {
                    base: Box::new(MathNode::StretchyOp(String::from(arrow))),
                    sub: below,
                    sup: Some(above),
                    underover: true,
                })
            }
            "boxed" => Some(MathNode::Boxed(self.parse_arg())),
            "not" => self.parse_not_negation(),
            "quad" => Some(MathNode::Space("1em")),
            "qquad" => Some(MathNode::Space("2em")),
            "enspace" => Some(MathNode::Space("0.5em")),
            "thinspace" => Some(MathNode::Space("0.167em")),
            "medspace" => Some(MathNode::Space("0.222em")),
            "thickspace" => Some(MathNode::Space("0.278em")),
            "limits" | "nolimits" | "displaystyle" | "textstyle" | "scriptstyle"
            | "scriptscriptstyle" | "nonumber" | "notag" => None,
            "color" => {
                let _ = self.parse_braced_text();
                None
            }
            "textcolor" => {
                let _ = self.parse_braced_text();
                Some(MathNode::Group(self.parse_arg()))
            }
            "phantom" | "hphantom" | "vphantom" => {
                let _ = self.parse_arg();
                None
            }
            "sin" | "cos" | "tan" | "cot" | "sec" | "csc" | "arcsin" | "arccos" | "arctan"
            | "sinh" | "cosh" | "tanh" | "log" | "ln" | "exp" | "lim" | "limsup" | "liminf"
            | "max" | "min" | "sup" | "inf" | "det" | "arg" | "mod" | "bmod" | "pmod" | "gcd"
            | "deg" | "dim" | "hom" | "ker" | "Pr" => {
                let label = match cmd {
                    "bmod" | "pmod" => "mod",
                    other => other,
                };
                Some(MathNode::Text(String::from(label)))
            }
            _ => {
                if let Some((sym, is_op)) = lookup_tex_symbol(cmd) {
                    if is_op {
                        Some(MathNode::Op(String::from(sym)))
                    } else {
                        Some(MathNode::Ident(String::from(sym)))
                    }
                } else {
                    let mut s = String::with_capacity(cmd.len() + 1);
                    s.push('\\');
                    s.push_str(cmd);
                    Some(MathNode::Text(s))
                }
            }
        }
    }

    #[cold]
    #[inline(never)]
    fn parse_environment(&mut self) -> Option<MathNode> {
        let env = self.parse_braced_text();
        if env.is_empty() {
            return None;
        }
        // `array` takes a mandatory column-spec argument like `{ccc}` or `{l|r}`
        if env == "array" {
            let _col_spec = self.parse_braced_text();
        }
        let rows = self.parse_table_rows(false, Some(&env));
        let table = MathNode::Table(rows);
        let (open, close) = match env.as_str() {
            "pmatrix" => ("(", ")"),
            "bmatrix" => ("[", "]"),
            "Bmatrix" => ("{", "}"),
            "vmatrix" => ("|", "|"),
            "Vmatrix" => ("‖", "‖"),
            "cases" | "dcases" => ("{", ""),
            "rcases" => ("", "}"),
            _ => return Some(table),
        };
        Some(MathNode::Fenced {
            open: String::from(open),
            close: String::from(close),
            body: vec![table],
        })
    }

    #[cold]
    #[inline(never)]
    fn parse_not_negation(&mut self) -> Option<MathNode> {
        let next = self.parse_atom()?;
        if let MathNode::Op(ref s) = next {
            let negated = match s.as_str() {
                "=" => Some("≠"),
                "∈" => Some("∉"),
                "⊂" => Some("⊄"),
                "⊆" => Some("⊈"),
                "⊃" => Some("⊅"),
                "⊇" => Some("⊉"),
                "≡" => Some("≢"),
                "≈" => Some("≉"),
                "∼" => Some("≁"),
                "≅" => Some("≇"),
                "<" => Some("≮"),
                ">" => Some("≯"),
                "≤" => Some("≰"),
                "≥" => Some("≱"),
                "∣" | "|" => Some("∤"),
                "∥" => Some("∦"),
                _ => None,
            };
            if let Some(n) = negated {
                return Some(MathNode::Op(String::from(n)));
            }
            let mut combined = s.clone();
            combined.push('\u{0338}');
            return Some(MathNode::Op(combined));
        }
        Some(next)
    }
}

#[derive(Copy, Clone)]
enum Alphabet {
    Blackboard,
    Calligraphic,
    Fraktur,
}

fn map_math_alphabet(s: &str, alpha: Alphabet) -> String {
    let mut out = String::with_capacity(s.len() * 4);
    for ch in s.chars() {
        let mapped = match alpha {
            Alphabet::Blackboard => match ch {
                'C' => Some('ℂ'),
                'H' => Some('ℍ'),
                'N' => Some('ℕ'),
                'P' => Some('ℙ'),
                'Q' => Some('ℚ'),
                'R' => Some('ℝ'),
                'Z' => Some('ℤ'),
                'A'..='Z' => char::from_u32(0x1D538 + (ch as u32 - 'A' as u32)),
                'a'..='z' => char::from_u32(0x1D552 + (ch as u32 - 'a' as u32)),
                '0'..='9' => char::from_u32(0x1D7D8 + (ch as u32 - '0' as u32)),
                _ => None,
            },
            Alphabet::Calligraphic => match ch {
                'B' => Some('ℬ'),
                'E' => Some('ℰ'),
                'F' => Some('ℱ'),
                'H' => Some('ℋ'),
                'I' => Some('ℐ'),
                'L' => Some('ℒ'),
                'M' => Some('ℳ'),
                'R' => Some('ℛ'),
                'A'..='Z' => char::from_u32(0x1D49C + (ch as u32 - 'A' as u32)),
                'a'..='z' => char::from_u32(0x1D4B6 + (ch as u32 - 'a' as u32)),
                _ => None,
            },
            Alphabet::Fraktur => match ch {
                'C' => Some('ℭ'),
                'H' => Some('ℌ'),
                'I' => Some('ℑ'),
                'R' => Some('ℜ'),
                'Z' => Some('ℨ'),
                'A'..='Z' => char::from_u32(0x1D504 + (ch as u32 - 'A' as u32)),
                'a'..='z' => char::from_u32(0x1D51E + (ch as u32 - 'a' as u32)),
                _ => None,
            },
        };
        out.push(mapped.unwrap_or(ch));
    }
    out
}

/// Strictly sorted TeX symbol table: `(command, unicode, is_operator)`.
/// Binary searched to avoid kilobytes of generated `match` jump tables in WASM.
static TEX_SYMBOLS: &[(&str, &str, bool)] = &[
    ("Delta", "Δ", false),
    ("Downarrow", "⇓", true),
    ("Gamma", "Γ", false),
    ("Im", "ℑ", false),
    ("Lambda", "Λ", false),
    ("Leftarrow", "⇐", true),
    ("Leftrightarrow", "⇔", true),
    ("Omega", "Ω", false),
    ("Phi", "Φ", false),
    ("Pi", "Π", false),
    ("Psi", "Ψ", false),
    ("Re", "ℜ", false),
    ("Rightarrow", "⇒", true),
    ("Sigma", "Σ", false),
    ("Theta", "Θ", false),
    ("Uparrow", "⇑", true),
    ("Updownarrow", "⇕", true),
    ("Upsilon", "Υ", false),
    ("Vert", "‖", true),
    ("Xi", "Ξ", false),
    ("aleph", "ℵ", false),
    ("alpha", "α", false),
    ("angle", "∠", true),
    ("approx", "≈", true),
    ("ast", "∗", true),
    ("asymp", "≍", true),
    ("backslash", "\\", true),
    ("because", "∵", true),
    ("beta", "β", false),
    ("bigcap", "⋂", true),
    ("bigcirc", "◯", true),
    ("bigcup", "⋃", true),
    ("bigoplus", "⨁", true),
    ("bigotimes", "⨂", true),
    ("bigvee", "⋁", true),
    ("bigwedge", "⋀", true),
    ("bot", "⊥", true),
    ("bullet", "•", true),
    ("cap", "∩", true),
    ("cdot", "·", true),
    ("cdots", "⋯", true),
    ("chi", "χ", false),
    ("circ", "∘", true),
    ("cong", "≅", true),
    ("coprod", "∐", true),
    ("cup", "∪", true),
    ("dagger", "†", true),
    ("dashv", "⊣", true),
    ("ddagger", "‡", true),
    ("ddots", "⋱", true),
    ("delta", "δ", false),
    ("diamond", "⋄", true),
    ("div", "÷", true),
    ("dots", "…", true),
    ("downarrow", "↓", true),
    ("ell", "ℓ", false),
    ("emptyset", "∅", false),
    ("epsilon", "ε", false),
    ("equiv", "≡", true),
    ("eta", "η", false),
    ("exists", "∃", true),
    ("forall", "∀", true),
    ("gamma", "γ", false),
    ("ge", "≥", true),
    ("geq", "≥", true),
    ("gg", "≫", true),
    ("hbar", "ℏ", false),
    ("hookrightarrow", "↪", true),
    ("iff", "⇔", true),
    ("iiint", "∭", true),
    ("iint", "∬", true),
    ("implies", "⇒", true),
    ("in", "∈", true),
    ("infty", "∞", false),
    ("int", "∫", true),
    ("iota", "ι", false),
    ("kappa", "κ", false),
    ("lambda", "λ", false),
    ("land", "∧", true),
    ("langle", "⟨", true),
    ("lbrace", "{", true),
    ("lceil", "⌈", true),
    ("ldots", "…", true),
    ("le", "≤", true),
    ("leftarrow", "←", true),
    ("leftrightarrow", "↔", true),
    ("leq", "≤", true),
    ("lfloor", "⌊", true),
    ("ll", "≪", true),
    ("lnot", "¬", true),
    ("longleftarrow", "⟵", true),
    ("longleftrightarrow", "⟷", true),
    ("longrightarrow", "⟶", true),
    ("lor", "∨", true),
    ("mapsto", "↦", true),
    ("mid", "∣", true),
    ("models", "⊨", true),
    ("mp", "∓", true),
    ("mu", "μ", false),
    ("nabla", "∇", true),
    ("ne", "≠", true),
    ("neg", "¬", true),
    ("neq", "≠", true),
    ("nexists", "∄", true),
    ("ni", "∋", true),
    ("notin", "∉", true),
    ("nu", "ν", false),
    ("odot", "⊙", true),
    ("oint", "∮", true),
    ("omega", "ω", false),
    ("ominus", "⊖", true),
    ("oplus", "⊕", true),
    ("otimes", "⊗", true),
    ("parallel", "∥", true),
    ("partial", "∂", true),
    ("perp", "⊥", true),
    ("phi", "φ", false),
    ("pi", "π", false),
    ("pm", "±", true),
    ("prec", "≺", true),
    ("preceq", "⪯", true),
    ("prime", "′", true),
    ("prod", "∏", true),
    ("propto", "∝", true),
    ("psi", "ψ", false),
    ("rangle", "⟩", true),
    ("rbrace", "}", true),
    ("rceil", "⌉", true),
    ("rfloor", "⌋", true),
    ("rho", "ρ", false),
    ("rightarrow", "→", true),
    ("setminus", "∖", true),
    ("sigma", "σ", false),
    ("sim", "∼", true),
    ("simeq", "≃", true),
    ("sqcap", "⊓", true),
    ("sqcup", "⊔", true),
    ("sqsubseteq", "⊑", true),
    ("sqsupseteq", "⊒", true),
    ("star", "⋆", true),
    ("subset", "⊂", true),
    ("subseteq", "⊆", true),
    ("succ", "≻", true),
    ("succeq", "⪰", true),
    ("sum", "∑", true),
    ("supset", "⊃", true),
    ("supseteq", "⊇", true),
    ("tau", "τ", false),
    ("therefore", "∴", true),
    ("theta", "θ", false),
    ("times", "×", true),
    ("to", "→", true),
    ("top", "⊤", true),
    ("triangle", "△", true),
    ("uparrow", "↑", true),
    ("updownarrow", "↕", true),
    ("upsilon", "υ", false),
    ("varepsilon", "ε", false),
    ("varnothing", "∅", false),
    ("varphi", "φ", false),
    ("varpi", "ϖ", false),
    ("varrho", "ϱ", false),
    ("varsigma", "ς", false),
    ("vartheta", "ϑ", false),
    ("vdash", "⊢", true),
    ("vdots", "⋮", true),
    ("vee", "∨", true),
    ("vert", "|", true),
    ("wedge", "∧", true),
    ("wp", "℘", false),
    ("xi", "ξ", false),
    ("zeta", "ζ", false),
];

#[inline]
fn lookup_tex_symbol(cmd: &str) -> Option<(&'static str, bool)> {
    TEX_SYMBOLS
        .binary_search_by_key(&cmd, |&(k, _, _)| k)
        .ok()
        .map(|i| (TEX_SYMBOLS[i].1, TEX_SYMBOLS[i].2))
}

fn escape_xml_clean(s: &str, out: &mut String) {
    for ch in s.chars() {
        // Strip disallowed XML 1.0 C0 control characters (keep tab, LF, CR)
        if ch.is_control() && !matches!(ch, '\t' | '\n' | '\r') {
            continue;
        }
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            _ => out.push(ch),
        }
    }
}

fn emit_mathml_seq(nodes: &[MathNode], out: &mut String) {
    if nodes.len() > 1 {
        out.push_str("<mrow>");
        for n in nodes {
            emit_mathml_node(n, out);
        }
        out.push_str("</mrow>");
    } else if let Some(n) = nodes.first() {
        emit_mathml_node(n, out);
    } else {
        out.push_str("<mrow></mrow>");
    }
}

fn emit_mathml_node(node: &MathNode, out: &mut String) {
    match node {
        MathNode::Ident(s) => {
            out.push_str("<mi>");
            escape_xml_clean(s, out);
            out.push_str("</mi>");
        }
        MathNode::Number(s) => {
            out.push_str("<mn>");
            escape_xml_clean(s, out);
            out.push_str("</mn>");
        }
        MathNode::Op(s) => {
            out.push_str("<mo>");
            escape_xml_clean(s, out);
            out.push_str("</mo>");
        }
        MathNode::StretchyOp(s) => {
            out.push_str("<mo stretchy=\"true\">");
            escape_xml_clean(s, out);
            out.push_str("</mo>");
        }
        MathNode::Text(s) => {
            let preserve_ws = s.starts_with(char::is_whitespace) || s.ends_with(char::is_whitespace);
            if preserve_ws {
                out.push_str("<mtext style=\"white-space:pre\">");
            } else {
                out.push_str("<mtext>");
            }
            escape_xml_clean(s, out);
            out.push_str("</mtext>");
        }
        MathNode::Space(w) => {
            out.push_str("<mspace width=\"");
            out.push_str(w);
            out.push_str("\"/>");
        }
        MathNode::Group(inner) => emit_mathml_seq(inner, out),
        MathNode::Styled { variant, body } => {
            out.push_str("<mstyle mathvariant=\"");
            out.push_str(variant);
            out.push_str("\">");
            emit_mathml_seq(body, out);
            out.push_str("</mstyle>");
        }
        MathNode::Boxed(body) => {
            out.push_str("<mrow style=\"border:1px solid currentColor;padding:0.15em\">");
            for n in body {
                emit_mathml_node(n, out);
            }
            out.push_str("</mrow>");
        }
        MathNode::Frac {
            num,
            den,
            linethickness_zero,
        } => {
            if *linethickness_zero {
                out.push_str("<mfrac linethickness=\"0\">");
            } else {
                out.push_str("<mfrac>");
            }
            emit_mathml_seq(num, out);
            emit_mathml_seq(den, out);
            out.push_str("</mfrac>");
        }
        MathNode::Sqrt(deg, rad) => {
            if let Some(d) = deg {
                out.push_str("<mroot>");
                emit_mathml_seq(rad, out);
                emit_mathml_seq(d, out);
                out.push_str("</mroot>");
            } else {
                out.push_str("<msqrt>");
                emit_mathml_seq(rad, out);
                out.push_str("</msqrt>");
            }
        }
        MathNode::SubSup {
            base,
            sub,
            sup,
            underover,
        } => match (sub, sup, *underover) {
            (Some(sb), Some(sp), true) => {
                out.push_str("<munderover>");
                emit_mathml_node(base, out);
                emit_mathml_seq(sb, out);
                emit_mathml_seq(sp, out);
                out.push_str("</munderover>");
            }
            (Some(sb), None, true) => {
                out.push_str("<munder>");
                emit_mathml_node(base, out);
                emit_mathml_seq(sb, out);
                out.push_str("</munder>");
            }
            (None, Some(sp), true) => {
                out.push_str("<mover>");
                emit_mathml_node(base, out);
                emit_mathml_seq(sp, out);
                out.push_str("</mover>");
            }
            (Some(sb), Some(sp), false) => {
                out.push_str("<msubsup>");
                emit_mathml_node(base, out);
                emit_mathml_seq(sb, out);
                emit_mathml_seq(sp, out);
                out.push_str("</msubsup>");
            }
            (Some(sb), None, false) => {
                out.push_str("<msub>");
                emit_mathml_node(base, out);
                emit_mathml_seq(sb, out);
                out.push_str("</msub>");
            }
            (None, Some(sp), false) => {
                out.push_str("<msup>");
                emit_mathml_node(base, out);
                emit_mathml_seq(sp, out);
                out.push_str("</msup>");
            }
            (None, None, _) => emit_mathml_node(base, out),
        },
        MathNode::Over { base, over, accent } => {
            if *accent {
                out.push_str("<mover accent=\"true\">");
            } else {
                out.push_str("<mover>");
            }
            emit_mathml_seq(base, out);
            emit_mathml_seq(over, out);
            out.push_str("</mover>");
        }
        MathNode::Under {
            base,
            under,
            accent,
        } => {
            if *accent {
                out.push_str("<munder accentunder=\"true\">");
            } else {
                out.push_str("<munder>");
            }
            emit_mathml_seq(base, out);
            emit_mathml_seq(under, out);
            out.push_str("</munder>");
        }
        MathNode::Fenced { open, close, body } => {
            out.push_str("<mrow>");
            if !open.is_empty() {
                out.push_str("<mo stretchy=\"true\">");
                escape_xml_clean(open, out);
                out.push_str("</mo>");
            }
            for n in body {
                emit_mathml_node(n, out);
            }
            if !close.is_empty() {
                out.push_str("<mo stretchy=\"true\">");
                escape_xml_clean(close, out);
                out.push_str("</mo>");
            }
            out.push_str("</mrow>");
        }
        MathNode::Table(rows) => {
            out.push_str("<mtable>");
            for row in rows {
                out.push_str("<mtr>");
                for cell in row {
                    out.push_str("<mtd>");
                    emit_mathml_seq(cell, out);
                    out.push_str("</mtd>");
                }
                out.push_str("</mtr>");
            }
            out.push_str("</mtable>");
        }
    }
}

fn emit_unicode_seq(nodes: &[MathNode], out: &mut String) {
    for n in nodes {
        emit_unicode_node(n, out);
    }
}

fn emit_unicode_node(node: &MathNode, out: &mut String) {
    match node {
        MathNode::Ident(s) | MathNode::Number(s) | MathNode::Text(s) => out.push_str(s),
        MathNode::Space(_) => out.push(' '),
        MathNode::Op(s) | MathNode::StretchyOp(s) => {
            if matches!(
                s.as_str(),
                "+" | "\u{2212}" | "=" | "<" | ">" | "≤" | "≥" | "≠" | "≈" | "→" | "⇒" | "∈"
            ) {
                out.push(' ');
                out.push_str(s);
                out.push(' ');
            } else {
                out.push_str(s);
            }
        }
        MathNode::Group(inner) | MathNode::Styled { body: inner, .. } => {
            emit_unicode_seq(inner, out);
        }
        MathNode::Boxed(inner) => {
            out.push('[');
            emit_unicode_seq(inner, out);
            out.push(']');
        }
        MathNode::Frac {
            num,
            den,
            linethickness_zero,
        } => {
            let mut n = String::new();
            let mut d = String::new();
            emit_unicode_seq(num, &mut n);
            emit_unicode_seq(den, &mut d);
            if *linethickness_zero {
                out.push_str(&n);
                out.push_str(" choose ");
                out.push_str(&d);
            } else {
                if n.chars().count() > 1 {
                    out.push('(');
                    out.push_str(&n);
                    out.push(')');
                } else {
                    out.push_str(&n);
                }
                out.push('/');
                if d.chars().count() > 1 {
                    out.push('(');
                    out.push_str(&d);
                    out.push(')');
                } else {
                    out.push_str(&d);
                }
            }
        }
        MathNode::Sqrt(deg, rad) => {
            if let Some(d) = deg {
                let mut ds = String::new();
                emit_unicode_seq(d, &mut ds);
                push_superscript(&ds, out);
            }
            out.push('√');
            let mut r = String::new();
            emit_unicode_seq(rad, &mut r);
            if r.chars().count() > 1 {
                out.push('(');
                out.push_str(&r);
                out.push(')');
            } else {
                out.push_str(&r);
            }
        }
        MathNode::SubSup { base, sub, sup, .. } => {
            emit_unicode_node(base, out);
            if let Some(sb) = sub {
                let mut s = String::new();
                emit_unicode_seq(sb, &mut s);
                push_subscript(&s, out);
            }
            if let Some(sp) = sup {
                let mut s = String::new();
                emit_unicode_seq(sp, &mut s);
                push_superscript(&s, out);
            }
        }
        MathNode::Over { base, .. } | MathNode::Under { base, .. } => {
            emit_unicode_seq(base, out);
        }
        MathNode::Fenced { open, close, body } => {
            out.push_str(open);
            emit_unicode_seq(body, out);
            out.push_str(close);
        }
        MathNode::Table(rows) => {
            for (ri, row) in rows.iter().enumerate() {
                if ri > 0 {
                    out.push_str("; ");
                }
                for (ci, cell) in row.iter().enumerate() {
                    if ci > 0 {
                        out.push_str(", ");
                    }
                    emit_unicode_seq(cell, out);
                }
            }
        }
    }
}

fn push_superscript(s: &str, out: &mut String) {
    let mut all_ok = true;
    let mut mapped = String::new();
    for ch in s.chars() {
        if let Some(sup) = match ch {
            '0' => Some('⁰'),
            '1' => Some('¹'),
            '2' => Some('²'),
            '3' => Some('³'),
            '4' => Some('⁴'),
            '5' => Some('⁵'),
            '6' => Some('⁶'),
            '7' => Some('⁷'),
            '8' => Some('⁸'),
            '9' => Some('⁹'),
            '+' => Some('⁺'),
            '-' | '\u{2212}' => Some('⁻'),
            '=' => Some('⁼'),
            '(' => Some('⁽'),
            ')' => Some('⁾'),
            'n' => Some('ⁿ'),
            'i' => Some('ⁱ'),
            _ => None,
        } {
            mapped.push(sup);
        } else {
            all_ok = false;
            break;
        }
    }
    if all_ok && !mapped.is_empty() {
        out.push_str(&mapped);
    } else {
        out.push('^');
        if s.chars().count() > 1 {
            out.push('(');
            out.push_str(s);
            out.push(')');
        } else {
            out.push_str(s);
        }
    }
}

fn push_subscript(s: &str, out: &mut String) {
    let mut all_ok = true;
    let mut mapped = String::new();
    for ch in s.chars() {
        if let Some(sub) = match ch {
            '0' => Some('₀'),
            '1' => Some('₁'),
            '2' => Some('₂'),
            '3' => Some('₃'),
            '4' => Some('₄'),
            '5' => Some('₅'),
            '6' => Some('₆'),
            '7' => Some('₇'),
            '8' => Some('₈'),
            '9' => Some('₉'),
            '+' => Some('₊'),
            '-' | '\u{2212}' => Some('₋'),
            '=' => Some('₌'),
            '(' => Some('₍'),
            ')' => Some('₎'),
            'i' => Some('ᵢ'),
            'j' => Some('ⱼ'),
            'n' => Some('ₙ'),
            'x' => Some('ₓ'),
            _ => None,
        } {
            mapped.push(sub);
        } else {
            all_ok = false;
            break;
        }
    }
    if all_ok && !mapped.is_empty() {
        out.push_str(&mapped);
    } else {
        out.push('_');
        if s.chars().count() > 1 {
            out.push('(');
            out.push_str(s);
            out.push(')');
        } else {
            out.push_str(s);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tex_symbols_table_is_strictly_sorted() {
        for w in TEX_SYMBOLS.windows(2) {
            assert!(
                w[0].0 < w[1].0,
                "TEX_SYMBOLS out of order: {:?} >= {:?}",
                w[0].0,
                w[1].0
            );
        }
    }

    #[test]
    fn mathml_and_unicode_outputs() {
        let ml = tex_to_mathml(r"\frac{\alpha + x^2}{\sqrt{n}}", true);
        assert!(ml.contains("<math display=\"block\""));
        assert!(ml.contains("<mfrac>"));
        assert!(ml.contains("<msqrt>"));
        assert!(ml.contains("<msup>"));
        assert!(ml.contains("α"));

        let u = tex_to_unicode(r"\sum_{i=1}^n x_i^2 = \frac{a}{b}");
        assert!(u.contains('∑'), "got: {u}");
        assert!(u.contains("ᵢ"), "got: {u}");
        assert!(u.contains("xᵢ²"), "got: {u}");
        assert!(u.contains("a/b"), "got: {u}");
    }

    #[test]
    fn issue7_control_bytes_mtext_whitespace_and_aria_label() {
        let ctrl = tex_to_mathml("a\x1bb + c", false);
        assert!(!ctrl.contains('\x1b'), "ESC control byte leaked into MathML: {ctrl:?}");
        assert!(!ctrl.contains("<mo>\x1b</mo>"));
        assert!(ctrl.contains("<mi>a</mi><mi>b</mi>"));

        let txt = tex_to_mathml(r"x^2 \text{ for } n", false);
        assert!(
            txt.contains("<mtext style=\"white-space:pre\"> for </mtext>"),
            "edge whitespace not preserved: {txt}"
        );

        let aria = tex_to_mathml_with_options(r"x^2 < y", false, true);
        assert!(
            aria.contains("role=\"img\" aria-label=\"x^2 &lt; y\""),
            "missing aria-label: {aria}"
        );
    }

    #[test]
    fn latex_environments_alphabets_accents_structural_and_stretchy_delimiters() {
        // 1. Top-level `\\` row break -> <mtable>
        let multi = tex_to_mathml(r"a = 1 \\ b = 2", true);
        assert!(multi.contains("<mtable><mtr><mtd>"), "{multi}");
        assert!(!multi.contains("<mo>\\</mo>"), "literal backslash leaked: {multi}");

        // 2. \begin{pmatrix}, \begin{cases}, \begin{aligned}
        let pmat = tex_to_mathml(r"\begin{pmatrix} 1 & 2 \\ 3 & 4 \end{pmatrix}", true);
        assert!(pmat.contains("<mo stretchy=\"true\">(</mo><mtable><mtr><mtd><mn>1</mn></mtd><mtd><mn>2</mn></mtd></mtr>"), "{pmat}");
        assert!(pmat.contains("<mo stretchy=\"true\">)</mo>"), "{pmat}");

        let cases = tex_to_mathml(r"f(x) = \begin{cases} x & x \ge 0 \\ -x & x < 0 \end{cases}", true);
        assert!(cases.contains("<mo stretchy=\"true\">{</mo><mtable>"), "{cases}");

        // 3. Math alphabets: \mathbb{R}, \mathcal{L}, \mathfrak{g}, \boldsymbol{x}
        let alpha = tex_to_mathml(r"\mathbb{R} + \mathcal{L} + \mathfrak{g} + \boldsymbol{x}", false);
        assert!(alpha.contains("<mi>ℝ</mi>"), "{alpha}");
        assert!(alpha.contains("<mi>ℒ</mi>"), "{alpha}");
        assert!(alpha.contains("<mi>𝔤</mi>"), "{alpha}");
        assert!(alpha.contains("<mstyle mathvariant=\"bold\"><mi>x</mi></mstyle>"), "{alpha}");

        // 4. Accents: \vec, \hat, \overline, \underline, \tilde, \dot
        let acc = tex_to_mathml(r"\vec{v} + \hat{x} + \overline{ab} + \underline{c} + \tilde{y} + \dot{q}", false);
        assert!(acc.contains("<mover accent=\"true\"><mi>v</mi><mo>→</mo></mover>"), "{acc}");
        assert!(acc.contains("<mover accent=\"true\"><mi>x</mi><mo>^</mo></mover>"), "{acc}");
        assert!(acc.contains("<munder accentunder=\"true\"><mi>c</mi><mo>_</mo></munder>"), "{acc}");

        // 5. Structural commands: \binom, \overset, \underset, \overbrace, \underbrace, \substack, \xrightarrow, \boxed, \quad, \not, \limits
        let struc = tex_to_mathml(
            r"\binom{n}{k} + \overset{?}{=} + \underset{x \to 0}{\lim} + \overbrace{a+b}^{2} + \underbrace{c+d}_{n} + \sum_{\substack{i=1 \\ j=1}}^n + A \xrightarrow[f]{g} B + \boxed{E=mc^2} \quad x \not= y \sum\limits_{i=0}^n",
            true,
        );
        assert!(struc.contains("<mfrac linethickness=\"0\">"), "{struc}");
        assert!(struc.contains("<mover>"), "{struc}");
        assert!(struc.contains("<munder>"), "{struc}");
        assert!(struc.contains("⏞") && struc.contains("⏟"), "{struc}");
        assert!(struc.contains("<munderover><mo stretchy=\"true\">→</mo>"), "{struc}");
        assert!(struc.contains("border:1px solid currentColor"), "{struc}");
        assert!(struc.contains("<mspace width=\"1em\"/>"), "{struc}");
        assert!(struc.contains("<mo>≠</mo>"), "{struc}");
        assert!(!struc.contains("\\limits"), "literal \\limits leaked: {struc}");

        // 6. Stretchy delimiters \left( ... \right)
        let delim = tex_to_mathml(r"\left( \frac{a}{b} \right)", false);
        assert!(
            delim.contains("<mrow><mo stretchy=\"true\">(</mo><mfrac><mi>a</mi><mi>b</mi></mfrac><mo stretchy=\"true\">)</mo></mrow>"),
            "{delim}"
        );
    }
}
