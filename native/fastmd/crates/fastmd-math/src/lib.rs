#![cfg_attr(not(feature = "std"), no_std)]
#![deny(unsafe_code)]

//! Lightweight, zero-dependency TeX → MathML Core (HTML) and TeX → Unicode (Terminal)
//! renderer for AI-era STEM responses.

extern crate alloc;

use alloc::string::String;
use alloc::vec::Vec;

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
    let mut parser = TexParser::new(tex);
    let nodes = parser.parse_seq(false);
    emit_mathml_seq(&nodes, out);
    out.push_str("</math>");
}

/// Convert a TeX expression into crisp Unicode text for terminal/TUI rendering.
pub fn tex_to_unicode(tex: &str) -> String {
    let mut parser = TexParser::new(tex);
    let nodes = parser.parse_seq(false);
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
    out.push_str(core::str::from_utf8(&buf[i..]).unwrap());
}

#[derive(Clone, Debug)]
enum MathNode {
    Ident(String),
    Number(String),
    Op(String),
    Text(String),
    Group(Vec<MathNode>),
    Frac(Vec<MathNode>, Vec<MathNode>),
    Sqrt(Option<Vec<MathNode>>, Vec<MathNode>),
    SubSup {
        base: alloc::boxed::Box<MathNode>,
        sub: Option<Vec<MathNode>>,
        sup: Option<Vec<MathNode>>,
    },
}

struct TexParser<'a> {
    src: &'a str,
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> TexParser<'a> {
    fn new(src: &'a str) -> Self {
        Self {
            src,
            bytes: src.as_bytes(),
            pos: 0,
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

    fn parse_seq(&mut self, stop_at_brace: bool) -> Vec<MathNode> {
        let mut nodes = Vec::new();
        loop {
            self.skip_ws();
            if self.pos >= self.bytes.len() {
                break;
            }
            if stop_at_brace && self.bytes[self.pos] == b'}' {
                self.pos += 1;
                break;
            }
            if let Some(mut atom) = self.parse_atom() {
                let mut sub = None;
                let mut sup = None;
                loop {
                    self.skip_ws();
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
                    } else {
                        break;
                    }
                }
                if sub.is_some() || sup.is_some() {
                    atom = MathNode::SubSup {
                        base: alloc::boxed::Box::new(atom),
                        sub,
                        sup,
                    };
                }
                nodes.push(atom);
            }
        }
        nodes
    }

    fn parse_arg(&mut self) -> Vec<MathNode> {
        self.skip_ws();
        if self.pos < self.bytes.len() && self.bytes[self.pos] == b'{' {
            self.pos += 1;
            self.parse_seq(true)
        } else if let Some(atom) = self.parse_atom() {
            alloc::vec![atom]
        } else {
            Vec::new()
        }
    }

    fn parse_opt_bracket_arg(&mut self) -> Option<Vec<MathNode>> {
        self.skip_ws();
        if self.pos < self.bytes.len() && self.bytes[self.pos] == b'[' {
            self.pos += 1;
            let start = self.pos;
            while self.pos < self.bytes.len() && self.bytes[self.pos] != b']' {
                self.pos += 1;
            }
            let inner = &self.src[start..self.pos];
            if self.pos < self.bytes.len() {
                self.pos += 1;
            }
            let mut sub = TexParser::new(inner);
            Some(sub.parse_seq(false))
        } else {
            None
        }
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
                Some(MathNode::Group(self.parse_seq(true)))
            }
            b'}' => {
                self.pos += 1;
                None
            }
            b'\\' => self.parse_command(),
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
            let s = match ch {
                ',' | ';' | ':' | ' ' => " ",
                '{' => "{",
                '}' => "}",
                '%' => "%",
                _ => {
                    let mut tmp = String::new();
                    tmp.push(ch);
                    return Some(MathNode::Op(tmp));
                }
            };
            return Some(MathNode::Op(String::from(s)));
        }
        let start = self.pos;
        while self.pos < self.bytes.len() && self.bytes[self.pos].is_ascii_alphabetic() {
            self.pos += 1;
        }
        let cmd = &self.src[start..self.pos];
        match cmd {
            "frac" | "dfrac" | "tfrac" => {
                let num = self.parse_arg();
                let den = self.parse_arg();
                Some(MathNode::Frac(num, den))
            }
            "sqrt" => {
                let deg = self.parse_opt_bracket_arg();
                let rad = self.parse_arg();
                Some(MathNode::Sqrt(deg, rad))
            }
            "text" | "mathrm" | "operatorname" | "mathbf" | "mathit" => {
                self.skip_ws();
                if self.pos < self.bytes.len() && self.bytes[self.pos] == b'{' {
                    self.pos += 1;
                    let s = self.pos;
                    let mut depth = 1usize;
                    while self.pos < self.bytes.len() && depth > 0 {
                        match self.bytes[self.pos] {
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
                    Some(MathNode::Text(txt))
                } else {
                    Some(MathNode::Text(String::from(cmd)))
                }
            }
            "left" | "right" | "big" | "Big" | "bigg" | "Bigg" => self.parse_atom(),
            "sin" | "cos" | "tan" | "log" | "ln" | "exp" | "lim" | "max" | "min" | "sup" | "inf"
            | "det" | "arg" | "mod" => Some(MathNode::Text(String::from(cmd))),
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
}

fn lookup_tex_symbol(cmd: &str) -> Option<(&'static str, bool)> {
    Some(match cmd {
        "alpha" => ("α", false),
        "beta" => ("β", false),
        "gamma" => ("γ", false),
        "delta" => ("δ", false),
        "epsilon" | "varepsilon" => ("ε", false),
        "zeta" => ("ζ", false),
        "eta" => ("η", false),
        "theta" | "vartheta" => ("θ", false),
        "iota" => ("ι", false),
        "kappa" => ("κ", false),
        "lambda" => ("λ", false),
        "mu" => ("μ", false),
        "nu" => ("ν", false),
        "xi" => ("ξ", false),
        "pi" | "varpi" => ("π", false),
        "rho" | "varrho" => ("ρ", false),
        "sigma" | "varsigma" => ("σ", false),
        "tau" => ("τ", false),
        "upsilon" => ("υ", false),
        "phi" | "varphi" => ("φ", false),
        "chi" => ("χ", false),
        "psi" => ("ψ", false),
        "omega" => ("ω", false),
        "Gamma" => ("Γ", false),
        "Delta" => ("Δ", false),
        "Theta" => ("Θ", false),
        "Lambda" => ("Λ", false),
        "Xi" => ("Ξ", false),
        "Pi" => ("Π", false),
        "Sigma" => ("Σ", false),
        "Phi" => ("Φ", false),
        "Psi" => ("Ψ", false),
        "Omega" => ("Ω", false),
        "sum" => ("∑", true),
        "prod" => ("∏", true),
        "int" => ("∫", true),
        "iint" => ("∬", true),
        "oint" => ("∮", true),
        "infty" => ("∞", false),
        "partial" => ("∂", true),
        "nabla" => ("∇", true),
        "pm" => ("±", true),
        "mp" => ("∓", true),
        "times" => ("×", true),
        "div" => ("÷", true),
        "cdot" => ("·", true),
        "cdots" => ("⋯", true),
        "ldots" | "dots" => ("…", true),
        "le" | "leq" => ("≤", true),
        "ge" | "geq" => ("≥", true),
        "ne" | "neq" => ("≠", true),
        "approx" => ("≈", true),
        "equiv" => ("≡", true),
        "sim" => ("∼", true),
        "propto" => ("∝", true),
        "to" | "rightarrow" => ("→", true),
        "leftarrow" => ("←", true),
        "leftrightarrow" => ("↔", true),
        "Rightarrow" | "implies" => ("⇒", true),
        "Leftarrow" => ("⇐", true),
        "Leftrightarrow" | "iff" => ("⇔", true),
        "mapsto" => ("↦", true),
        "in" => ("∈", true),
        "notin" => ("∉", true),
        "subset" => ("⊂", true),
        "subseteq" => ("⊆", true),
        "supset" => ("⊃", true),
        "supseteq" => ("⊇", true),
        "cup" => ("∪", true),
        "cap" => ("∩", true),
        "emptyset" | "varnothing" => ("∅", false),
        "forall" => ("∀", true),
        "exists" => ("∃", true),
        "neg" | "lnot" => ("¬", true),
        "land" | "wedge" => ("∧", true),
        "lor" | "vee" => ("∨", true),
        "oplus" => ("⊕", true),
        "otimes" => ("⊗", true),
        "langle" => ("⟨", true),
        "rangle" => ("⟩", true),
        "lfloor" => ("⌊", true),
        "rfloor" => ("⌋", true),
        "lceil" => ("⌈", true),
        "rceil" => ("⌉", true),
        "quad" => (" ", true),
        "qquad" => ("  ", true),
        _ => return None,
    })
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
        MathNode::Group(inner) => emit_mathml_seq(inner, out),
        MathNode::Frac(num, den) => {
            out.push_str("<mfrac>");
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
        MathNode::SubSup { base, sub, sup } => match (sub, sup) {
            (Some(sb), Some(sp)) => {
                out.push_str("<msubsup>");
                emit_mathml_node(base, out);
                emit_mathml_seq(sb, out);
                emit_mathml_seq(sp, out);
                out.push_str("</msubsup>");
            }
            (Some(sb), None) => {
                out.push_str("<msub>");
                emit_mathml_node(base, out);
                emit_mathml_seq(sb, out);
                out.push_str("</msub>");
            }
            (None, Some(sp)) => {
                out.push_str("<msup>");
                emit_mathml_node(base, out);
                emit_mathml_seq(sp, out);
                out.push_str("</msup>");
            }
            (None, None) => emit_mathml_node(base, out),
        },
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
        MathNode::Op(s) => {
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
        MathNode::Group(inner) => emit_unicode_seq(inner, out),
        MathNode::Frac(num, den) => {
            let mut n = String::new();
            let mut d = String::new();
            emit_unicode_seq(num, &mut n);
            emit_unicode_seq(den, &mut d);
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
        MathNode::SubSup { base, sub, sup } => {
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
}
