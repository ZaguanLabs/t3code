//! CommonMark 0.31.2 character classes, entity decoding, unescaping,
//! URL percent-encoding, and link label normalization.

use crate::tables::entities::lookup_entity;
use crate::tables::unicode::{casefold_char, is_unicode_punctuation, is_unicode_whitespace};
use alloc::string::String;

/// CommonMark §2.4 ASCII punctuation characters (escapable with `\`).
#[inline]
pub const fn is_ascii_punctuation(b: u8) -> bool {
    matches!(
        b,
        b'!' | b'"'
            | b'#'
            | b'$'
            | b'%'
            | b'&'
            | b'\''
            | b'('
            | b')'
            | b'*'
            | b'+'
            | b','
            | b'-'
            | b'.'
            | b'/'
            | b':'
            | b';'
            | b'<'
            | b'='
            | b'>'
            | b'?'
            | b'@'
            | b'['
            | b'\\'
            | b']'
            | b'^'
            | b'_'
            | b'`'
            | b'{'
            | b'|'
            | b'}'
            | b'~'
    )
}

#[inline]
pub const fn is_ascii_whitespace(b: u8) -> bool {
    matches!(b, b' ' | b'\t' | b'\n' | b'\r' | 0x0B | 0x0C)
}

#[inline]
pub fn is_cm_whitespace(c: char) -> bool {
    is_unicode_whitespace(c)
}

#[inline]
pub fn is_cm_punctuation(c: char) -> bool {
    is_unicode_punctuation(c)
}

/// Normalize a CommonMark link reference label (§4.7):
/// strip leading/trailing whitespace, collapse internal whitespace runs to a single space,
/// and apply full Unicode case folding.
pub fn normalize_label(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut in_ws = false;
    let mut started = false;
    for ch in raw.chars() {
        if matches!(ch, ' ' | '\t' | '\n' | '\r') {
            if started {
                in_ws = true;
            }
        } else {
            if in_ws {
                out.push(' ');
                in_ws = false;
            }
            started = true;
            casefold_char(ch, &mut out);
        }
    }
    out
}

/// Try to decode an HTML character reference starting at `bytes[0] == b'&'`.
/// Returns `(decoded_str_or_char, bytes_consumed)` if valid.
pub enum DecodedEntity {
    Static(&'static str),
    Char(char),
}

impl DecodedEntity {
    #[inline]
    pub fn push_to(&self, out: &mut String) {
        match *self {
            DecodedEntity::Static(s) => out.push_str(s),
            DecodedEntity::Char(c) => out.push(c),
        }
    }
}

pub fn decode_entity(bytes: &[u8]) -> Option<(DecodedEntity, usize)> {
    if bytes.len() < 4 || bytes[0] != b'&' {
        return None;
    }
    if bytes[1] == b'#' {
        // Numeric character reference
        if bytes.len() >= 5 && (bytes[2] == b'x' || bytes[2] == b'X') {
            // Hexadecimal: 1..=6 hex digits + ';'
            let mut i = 3;
            let mut val: u32 = 0;
            while i < bytes.len() && i - 3 < 6 && bytes[i].is_ascii_hexdigit() {
                let d = match bytes[i] {
                    b'0'..=b'9' => (bytes[i] - b'0') as u32,
                    b'a'..=b'f' => (bytes[i] - b'a' + 10) as u32,
                    b'A'..=b'F' => (bytes[i] - b'A' + 10) as u32,
                    _ => unreachable!(),
                };
                val = (val << 4) | d;
                i += 1;
            }
            if i > 3 && i < bytes.len() && bytes[i] == b';' {
                let ch = if val == 0 {
                    '\u{FFFD}'
                } else {
                    char::from_u32(val).unwrap_or('\u{FFFD}')
                };
                return Some((DecodedEntity::Char(ch), i + 1));
            }
        } else {
            // Decimal: 1..=7 decimal digits + ';'
            let mut i = 2;
            let mut val: u32 = 0;
            while i < bytes.len() && i - 2 < 7 && bytes[i].is_ascii_digit() {
                val = val * 10 + (bytes[i] - b'0') as u32;
                i += 1;
            }
            if i > 2 && i < bytes.len() && bytes[i] == b';' {
                let ch = if val == 0 {
                    '\u{FFFD}'
                } else {
                    char::from_u32(val).unwrap_or('\u{FFFD}')
                };
                return Some((DecodedEntity::Char(ch), i + 1));
            }
        }
        return None;
    }

    // Named HTML5 entity: ASCII alpha + up to 31 alphanumeric + ';'
    if !bytes[1].is_ascii_alphabetic() {
        return None;
    }
    let mut i = 2;
    while i < bytes.len() && i < 34 && bytes[i].is_ascii_alphanumeric() {
        i += 1;
    }
    if i < bytes.len() && bytes[i] == b';' {
        let name = &bytes[1..i];
        if let Some(s) = lookup_entity(name) {
            return Some((DecodedEntity::Static(s), i + 1));
        }
    }
    None
}

/// Unescape CommonMark backslash escapes and HTML entities in a string
/// (used for code fence info strings, link destinations, and link titles).
pub fn unescape_string(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;
    let mut copy_start = 0;

    while i < bytes.len() {
        match bytes[i] {
            b'\\' if i + 1 < bytes.len() && is_ascii_punctuation(bytes[i + 1]) => {
                out.push_str(&input[copy_start..i]);
                out.push(bytes[i + 1] as char);
                i += 2;
                copy_start = i;
            }
            b'&' => {
                if let Some((ent, len)) = decode_entity(&bytes[i..]) {
                    out.push_str(&input[copy_start..i]);
                    ent.push_to(&mut out);
                    i += len;
                    copy_start = i;
                } else {
                    i += 1;
                }
            }
            _ => i += 1,
        }
    }
    if copy_start == 0 {
        return String::from(input);
    }
    out.push_str(&input[copy_start..]);
    out
}

/// Decode only HTML character references (`&...;`), preserving backslashes verbatim
/// (used for Windows drive/UNC destinations when `Options::windows_paths` is enabled).
pub fn decode_entities_only(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;
    let mut copy_start = 0;

    while i < bytes.len() {
        if bytes[i] == b'&' {
            if let Some((ent, len)) = decode_entity(&bytes[i..]) {
                out.push_str(&input[copy_start..i]);
                ent.push_to(&mut out);
                i += len;
                copy_start = i;
                continue;
            }
        }
        i += 1;
    }
    if copy_start == 0 {
        return String::from(input);
    }
    out.push_str(&input[copy_start..]);
    out
}

/// True if `s` starts with a Windows drive path (`C:\...`) or UNC path (`\\HOST\...`).
#[inline]
pub fn is_windows_path_str(s: &str) -> bool {
    let b = s.as_bytes();
    (b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && b[2] == b'\\')
        || (b.len() >= 3 && b[0] == b'\\' && b[1] == b'\\' && b[2].is_ascii_alphanumeric())
}

/// Percent-encode a URL destination for HTML `href`/`src` per CommonMark spec,
/// preserving already-valid `%XX` hex escapes and RFC 3986 safe characters.
pub fn percent_encode_url(url: &str, out: &mut String) {
    percent_encode_url_with_options(url, false, out);
}

/// Percent-encode a URL destination, optionally preserving bare `%` signs (for Windows path URLs
/// like `notes%5C100%.md` when `preserve_bare_percent` is true).
pub fn percent_encode_url_with_options(url: &str, preserve_bare_percent: bool, out: &mut String) {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let bytes = url.as_bytes();
    let mut i = 0;

    // Preserve RFC 3986 IPv6 literal host brackets (`scheme://[...]` with hex/colons) unencoded.
    if let Some(scheme_end) = url.find("://[") {
        let host_open = scheme_end + 3;
        let mut j = host_open + 1;
        let mut has_colon = false;
        while j < bytes.len() && (bytes[j].is_ascii_hexdigit() || bytes[j] == b':') {
            if bytes[j] == b':' {
                has_colon = true;
            }
            j += 1;
        }
        if has_colon && j > host_open + 1 && j < bytes.len() && bytes[j] == b']' {
            out.push_str(&url[..=j]);
            i = j + 1;
        }
    }

    while i < bytes.len() {
        let b = bytes[i];
        match b {
            b'%' if i + 2 < bytes.len()
                && bytes[i + 1].is_ascii_hexdigit()
                && bytes[i + 2].is_ascii_hexdigit() =>
            {
                out.push('%');
                out.push(bytes[i + 1] as char);
                out.push(bytes[i + 2] as char);
                i += 3;
            }
            b'%' if preserve_bare_percent => {
                out.push('%');
                i += 1;
            }
            // Characters left unencoded by CommonMark / cmark
            b'A'..=b'Z'
            | b'a'..=b'z'
            | b'0'..=b'9'
            | b'-'
            | b'_'
            | b'.'
            | b'!'
            | b'~'
            | b'*'
            | b'\''
            | b'('
            | b')'
            | b';'
            | b'/'
            | b'?'
            | b':'
            | b'@'
            | b'&'
            | b'='
            | b'+'
            | b'$'
            | b','
            | b'#' => {
                // Note: '&' will be HTML-escaped by the HTML writer if needed;
                // callers pass through escape_html_attr when emitting attributes.
                out.push(b as char);
                i += 1;
            }
            _ => {
                out.push('%');
                out.push(HEX[(b >> 4) as usize] as char);
                out.push(HEX[(b & 0x0F) as usize] as char);
                i += 1;
            }
        }
    }
}

/// True if `c` is a CJK ideograph, Kana, Hangul, or CJK/fullwidth punctuation character
/// (used by `Options::cjk_friendly` flanking rules).
#[inline]
pub fn is_cjk_char(c: char) -> bool {
    let cp = c as u32;
    matches!(
        cp,
        0x1100..=0x11FF // Hangul Jamo
        | 0x2E80..=0x2EFF // CJK Radicals Supplement
        | 0x2F00..=0x2FDF // Kangxi Radicals
        | 0x3000..=0x303F // CJK Symbols and Punctuation
        | 0x3040..=0x309F // Hiragana
        | 0x30A0..=0x30FF // Katakana
        | 0x3100..=0x312F // Bopomofo
        | 0x3130..=0x318F // Hangul Compatibility Jamo
        | 0x31F0..=0x31FF // Katakana Phonetic Extensions
        | 0x3400..=0x4DBF // CJK Unified Ideographs Extension A
        | 0x4E00..=0x9FFF // CJK Unified Ideographs
        | 0xAC00..=0xD7AF // Hangul Syllables
        | 0xF900..=0xFAFF // CJK Compatibility Ideographs
        | 0xFE10..=0xFE1F // Vertical Forms
        | 0xFE30..=0xFE4F // CJK Compatibility Forms
        | 0xFE50..=0xFE6F // Small Form Variants
        | 0xFF00..=0xFFEF // Halfwidth and Fullwidth Forms
        | 0x20000..=0x2FA1F // CJK Unified Ideographs Extensions B-F & Compat Supplement
    )
}

/// True if `c` is a CJK or Arabic script punctuation/delimiter character that should
/// terminate a bare ASCII URL when `Options::autolink_boundaries` is enabled.
#[inline]
pub fn is_script_autolink_boundary(c: char) -> bool {
    let cp = c as u32;
    matches!(
        cp,
        0x3000..=0x303F // CJK Symbols & Punctuation (。、「」《》【】etc.)
        | 0xFF01..=0xFF0F // Fullwidth ! " # $ % & ' ( ) * + , - . /
        | 0xFF1A..=0xFF20 // Fullwidth : ; < = > ? @
        | 0xFF3B..=0xFF40 // Fullwidth [ \ ] ^ _ `
        | 0xFF5B..=0xFF65 // Fullwidth { | } ~ and halfwidth CJK punct
        | 0xFE10..=0xFE1F // Vertical punctuation
        | 0xFE30..=0xFE6F // CJK compatibility & small forms
        | 0x2018..=0x201F // Curly quotes
        | 0x2026 // Ellipsis
        | 0x060C // Arabic comma ،
        | 0x061B // Arabic semicolon ؛
        | 0x061F // Arabic question mark ؟
        | 0x06D4 // Arabic full stop ۔
    )
}

/// Parse remark-style directive attributes inside `{...}` into key-value pairs.
/// Supports `#id`, `.class` (merged space-separated), `key="val"`, `key='val'`, `key=val`, and bare `key`.
#[cold]
#[inline(never)]
pub fn parse_directive_attrs(input: &str) -> alloc::vec::Vec<(String, String)> {
    let mut attrs: alloc::vec::Vec<(String, String)> = alloc::vec::Vec::new();
    let bytes = input.as_bytes();
    let mut i = 0;

    while i < bytes.len() {
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        match bytes[i] {
            b'#' => {
                i += 1;
                let start = i;
                while i < bytes.len()
                    && !bytes[i].is_ascii_whitespace()
                    && !matches!(bytes[i], b'.' | b'#' | b'}')
                {
                    i += 1;
                }
                if i > start {
                    let val = String::from(&input[start..i]);
                    if let Some((_, existing)) = attrs.iter_mut().find(|(k, _)| k == "id") {
                        *existing = val;
                    } else {
                        attrs.push((String::from("id"), val));
                    }
                }
            }
            b'.' => {
                i += 1;
                let start = i;
                while i < bytes.len()
                    && !bytes[i].is_ascii_whitespace()
                    && !matches!(bytes[i], b'.' | b'#' | b'}')
                {
                    i += 1;
                }
                if i > start {
                    let cls = &input[start..i];
                    if let Some((_, existing)) = attrs.iter_mut().find(|(k, _)| k == "class") {
                        if !existing.is_empty() {
                            existing.push(' ');
                        }
                        existing.push_str(cls);
                    } else {
                        attrs.push((String::from("class"), String::from(cls)));
                    }
                }
            }
            _ => {
                let k_start = i;
                while i < bytes.len()
                    && !bytes[i].is_ascii_whitespace()
                    && !matches!(bytes[i], b'=' | b'}')
                {
                    i += 1;
                }
                let key = &input[k_start..i];
                while i < bytes.len() && bytes[i].is_ascii_whitespace() {
                    i += 1;
                }
                let val = if i < bytes.len() && bytes[i] == b'=' {
                    i += 1;
                    while i < bytes.len() && bytes[i].is_ascii_whitespace() {
                        i += 1;
                    }
                    if i < bytes.len() && (bytes[i] == b'"' || bytes[i] == b'\'') {
                        let q = bytes[i];
                        i += 1;
                        let mut v = String::new();
                        while i < bytes.len() && bytes[i] != q {
                            if bytes[i] == b'\\' && i + 1 < bytes.len() {
                                i += 1;
                                v.push(bytes[i] as char);
                                i += 1;
                            } else {
                                let ch = input[i..].chars().next().unwrap();
                                v.push(ch);
                                i += ch.len_utf8();
                            }
                        }
                        if i < bytes.len() && bytes[i] == q {
                            i += 1;
                        }
                        v
                    } else {
                        let v_start = i;
                        while i < bytes.len() && !bytes[i].is_ascii_whitespace() && bytes[i] != b'}' {
                            i += 1;
                        }
                        String::from(&input[v_start..i])
                    }
                } else {
                    String::new()
                };
                if !key.is_empty() {
                    if let Some((_, existing)) = attrs.iter_mut().find(|(k, _)| k == key) {
                        *existing = val;
                    } else {
                        attrs.push((String::from(key), val));
                    }
                }
            }
        }
    }

    attrs
}

/// HTML block type 6 tag names (CommonMark §4.6, sorted lowercase for binary search).
pub static HTML_BLOCK_TYPE6_TAGS: &[&[u8]] = &[
    b"address",
    b"article",
    b"aside",
    b"base",
    b"basefont",
    b"blockquote",
    b"body",
    b"caption",
    b"center",
    b"col",
    b"colgroup",
    b"dd",
    b"details",
    b"dialog",
    b"dir",
    b"div",
    b"dl",
    b"dt",
    b"fieldset",
    b"figcaption",
    b"figure",
    b"footer",
    b"form",
    b"frame",
    b"frameset",
    b"h1",
    b"h2",
    b"h3",
    b"h4",
    b"h5",
    b"h6",
    b"head",
    b"header",
    b"hr",
    b"html",
    b"iframe",
    b"legend",
    b"li",
    b"link",
    b"main",
    b"menu",
    b"menuitem",
    b"nav",
    b"noframes",
    b"ol",
    b"optgroup",
    b"option",
    b"p",
    b"param",
    b"search",
    b"section",
    b"summary",
    b"table",
    b"tbody",
    b"td",
    b"tfoot",
    b"th",
    b"thead",
    b"title",
    b"tr",
    b"track",
    b"ul",
];

#[inline]
pub fn is_html_block_type6_tag(tag: &[u8]) -> bool {
    if tag.is_empty() || tag.len() > 16 {
        return false;
    }
    let mut lower = [0u8; 16];
    for (i, &b) in tag.iter().enumerate() {
        lower[i] = b.to_ascii_lowercase();
    }
    HTML_BLOCK_TYPE6_TAGS
        .binary_search(&&lower[..tag.len()])
        .is_ok()
}

/// Check if `bytes` starts with an ASCII case-insensitive prefix.
#[inline]
pub fn starts_with_ignore_ascii_case(bytes: &[u8], prefix: &[u8]) -> bool {
    bytes.len() >= prefix.len() && bytes[..prefix.len()].eq_ignore_ascii_case(prefix)
}

/// Match an HTML open tag (`<tagname ...>`) starting at `bytes[0] == b'<'`.
/// Returns total bytes consumed if valid per CommonMark §6.6.
pub fn scan_html_open_tag(bytes: &[u8]) -> Option<usize> {
    if bytes.len() < 3 || bytes[0] != b'<' || !bytes[1].is_ascii_alphabetic() {
        return None;
    }
    let mut i = 2;
    while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'-') {
        i += 1;
    }
    // Attributes
    loop {
        let ws_start = i;
        while i < bytes.len() && matches!(bytes[i], b' ' | b'\t' | b'\n' | b'\r') {
            i += 1;
        }
        let had_ws = i > ws_start;
        if i >= bytes.len() {
            return None;
        }
        if bytes[i] == b'>' {
            return Some(i + 1);
        }
        if bytes[i] == b'/' {
            if i + 1 < bytes.len() && bytes[i + 1] == b'>' {
                return Some(i + 2);
            }
            return None;
        }
        if !had_ws {
            return None;
        }
        // Attribute name: [A-Za-z_:][A-Za-z0-9_.:-]*
        if !(bytes[i].is_ascii_alphabetic() || bytes[i] == b'_' || bytes[i] == b':') {
            return None;
        }
        i += 1;
        while i < bytes.len()
            && (bytes[i].is_ascii_alphanumeric()
                || matches!(bytes[i], b'_' | b'.' | b':' | b'-'))
        {
            i += 1;
        }
        // Optional attribute value specification
        let save = i;
        while i < bytes.len() && matches!(bytes[i], b' ' | b'\t' | b'\n' | b'\r') {
            i += 1;
        }
        if i < bytes.len() && bytes[i] == b'=' {
            i += 1;
            while i < bytes.len() && matches!(bytes[i], b' ' | b'\t' | b'\n' | b'\r') {
                i += 1;
            }
            if i >= bytes.len() {
                return None;
            }
            match bytes[i] {
                b'\'' => {
                    i += 1;
                    while i < bytes.len() && bytes[i] != b'\'' {
                        i += 1;
                    }
                    if i >= bytes.len() {
                        return None;
                    }
                    i += 1;
                }
                b'"' => {
                    i += 1;
                    while i < bytes.len() && bytes[i] != b'"' {
                        i += 1;
                    }
                    if i >= bytes.len() {
                        return None;
                    }
                    i += 1;
                }
                _ => {
                    let vstart = i;
                    while i < bytes.len()
                        && !matches!(
                            bytes[i],
                            b' ' | b'\t'
                                | b'\n'
                                | b'\r'
                                | b'"'
                                | b'\''
                                | b'='
                                | b'<'
                                | b'>'
                                | b'`'
                        )
                    {
                        i += 1;
                    }
                    if i == vstart {
                        return None;
                    }
                }
            }
        } else {
            i = save;
        }
    }
}

/// Match an HTML closing tag (`</tagname>`) starting at `bytes[0] == b'<'`.
pub fn scan_html_closing_tag(bytes: &[u8]) -> Option<usize> {
    if bytes.len() < 4 || bytes[0] != b'<' || bytes[1] != b'/' || !bytes[2].is_ascii_alphabetic() {
        return None;
    }
    let mut i = 3;
    while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'-') {
        i += 1;
    }
    while i < bytes.len() && matches!(bytes[i], b' ' | b'\t' | b'\n' | b'\r') {
        i += 1;
    }
    if i < bytes.len() && bytes[i] == b'>' {
        Some(i + 1)
    } else {
        None
    }
}
