//! CommonMark §4.7 Link Reference Definition parser & `RefIndex` with
//! `StrictEventual` reverse-dependency tracking.

use crate::ir::BlockId;
use crate::util::{
    decode_entities_only, is_ascii_punctuation, is_windows_path_str, normalize_label,
    unescape_string,
};
use alloc::collections::BTreeMap;
use alloc::string::String;
use alloc::vec::Vec;

#[derive(Clone, Eq, PartialEq, Debug)]
pub struct RefDef {
    pub destination: String,
    pub title: Option<String>,
}

/// Stores link reference definitions and tracks unresolved block IDs so
/// `StreamingPolicy::StrictEventual` can emit surgical `ReplaceBlock` patches
/// when a late reference definition arrives.
#[derive(Clone, Debug, Default)]
pub struct RefIndex {
    defs: BTreeMap<String, RefDef>,
    unresolved: BTreeMap<String, Vec<BlockId>>,
    unresolved_footnotes: BTreeMap<String, Vec<BlockId>>,
    pending_count: u32,
}

impl RefIndex {
    pub fn new() -> Self {
        Self::default()
    }

    /// Insert a definition if not already present (CommonMark: first definition wins).
    /// Returns any `BlockId`s that previously referenced this label unresolved.
    pub fn insert(&mut self, norm_label: String, def: RefDef, max_defs: u32) -> Vec<BlockId> {
        if self.defs.contains_key(&norm_label) || self.defs.len() as u32 >= max_defs {
            return Vec::new();
        }
        let invalidated = self.unresolved.remove(&norm_label).unwrap_or_default();
        self.pending_count = self.pending_count.saturating_sub(invalidated.len() as u32);
        self.defs.insert(norm_label, def);
        invalidated
    }

    #[inline]
    pub fn get(&self, norm_label: &str) -> Option<&RefDef> {
        self.defs.get(norm_label)
    }

    /// Register that `block_id` had an unresolved reference to `norm_label`.
    pub fn record_unresolved(&mut self, norm_label: String, block_id: BlockId, max_pending: u32) {
        if self.pending_count >= max_pending {
            return;
        }
        let entry = self.unresolved.entry(norm_label).or_default();
        if !entry.contains(&block_id) {
            entry.push(block_id);
            self.pending_count += 1;
        }
    }

    /// Register that `block_id` had an unresolved footnote reference `[^label]`.
    pub fn record_unresolved_footnote(&mut self, label: String, block_id: BlockId, max_pending: u32) {
        if self.pending_count >= max_pending {
            return;
        }
        let entry = self.unresolved_footnotes.entry(label).or_default();
        if !entry.contains(&block_id) {
            entry.push(block_id);
            self.pending_count += 1;
        }
    }

    /// Resolve any blocks waiting on footnote definition `label`.
    pub fn resolve_footnote(&mut self, label: &str) -> Vec<BlockId> {
        let invalidated = self.unresolved_footnotes.remove(label).unwrap_or_default();
        self.pending_count = self.pending_count.saturating_sub(invalidated.len() as u32);
        invalidated
    }

    pub fn is_empty(&self) -> bool {
        self.defs.is_empty()
    }
}

/// Parse a link destination per CommonMark §6.3 starting at `bytes[0]`.
/// Returns `(raw_destination_slice, bytes_consumed)`.
pub fn parse_link_destination(bytes: &[u8]) -> Option<(&[u8], usize)> {
    if bytes.is_empty() {
        return None;
    }
    if bytes[0] == b'<' {
        // Pointy-bracketed destination: no unescaped '<', '>', or line endings
        let mut i = 1;
        while i < bytes.len() {
            match bytes[i] {
                b'\n' | b'\r' | b'<' => return None,
                b'>' => return Some((&bytes[1..i], i + 1)),
                b'\\' if i + 1 < bytes.len() && is_ascii_punctuation(bytes[i + 1]) => {
                    i += 2;
                }
                _ => i += 1,
            }
        }
        None
    } else {
        // Bare destination: nonempty, no ASCII control/space, balanced unescaped parens (up to 32 deep)
        let mut i = 0;
        let mut parens = 0u32;
        while i < bytes.len() {
            let b = bytes[i];
            if b <= 0x20 || b == 0x7F {
                break;
            }
            if b == b'\\' && i + 1 < bytes.len() && is_ascii_punctuation(bytes[i + 1]) {
                i += 2;
                continue;
            }
            if b == b'(' {
                parens += 1;
                if parens > 32 {
                    return None;
                }
            } else if b == b')' {
                if parens == 0 {
                    break;
                }
                parens -= 1;
            }
            i += 1;
        }
        if i == 0 || parens != 0 {
            return None;
        }
        Some((&bytes[..i], i))
    }
}

/// Parse a link title per CommonMark §6.3 starting at `bytes[0]`.
/// Returns `(raw_title_inner_slice, bytes_consumed)`.
/// Rejects blank lines inside the title (CommonMark §4.7 / §6.3).
pub fn parse_link_title(bytes: &[u8]) -> Option<(&[u8], usize)> {
    if bytes.len() < 2 {
        return None;
    }
    let (open, close) = match bytes[0] {
        b'"' => (b'"', b'"'),
        b'\'' => (b'\'', b'\''),
        b'(' => (b'(', b')'),
        _ => return None,
    };

    let mut i = 1;
    let mut blank_line_check = false;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'\n' {
            if blank_line_check {
                return None; // blank line inside title is forbidden
            }
            blank_line_check = true;
            i += 1;
            continue;
        }
        if blank_line_check && !matches!(b, b' ' | b'\t') {
            blank_line_check = false;
        }
        if b == b'\\' && i + 1 < bytes.len() && is_ascii_punctuation(bytes[i + 1]) {
            i += 2;
            continue;
        }
        if b == close {
            return Some((&bytes[1..i], i + 1));
        }
        if open == b'(' && b == b'(' {
            return None; // unescaped '(' inside parenthesized title is forbidden
        }
        i += 1;
    }
    None
}

/// Try to parse one link reference definition at the beginning of `text` (CommonMark §4.7).
/// Returns `(normalized_label, RefDef, bytes_consumed)` if valid.
pub fn parse_link_ref_def(text: &str) -> Option<(String, RefDef, usize)> {
    parse_link_ref_def_with_options(text, false)
}

/// Same as `parse_link_ref_def`, optionally preserving backslashes in Windows drive/UNC destinations.
pub fn parse_link_ref_def_with_options(
    text: &str,
    windows_paths: bool,
) -> Option<(String, RefDef, usize)> {
    let bytes = text.as_bytes();
    let mut i = 0;

    // 0..=3 leading spaces
    let mut spaces = 0;
    while i < bytes.len() && bytes[i] == b' ' && spaces < 3 {
        i += 1;
        spaces += 1;
    }
    if i >= bytes.len() || bytes[i] != b'[' {
        return None;
    }
    i += 1;
    let label_start = i;
    let mut has_non_ws = false;
    let mut label_chars = 0usize;

    while i < bytes.len() {
        let b = bytes[i];
        if b == b']' {
            break;
        }
        if b == b'[' {
            return None; // unescaped '[' forbidden in link label
        }
        if b == b'\\' && i + 1 < bytes.len() && is_ascii_punctuation(bytes[i + 1]) {
            has_non_ws = true;
            i += 2;
            label_chars += 2;
            if label_chars > 999 {
                return None;
            }
            continue;
        }
        if !matches!(b, b' ' | b'\t' | b'\n' | b'\r') {
            has_non_ws = true;
        }
        // Count characters (UTF-8 leading bytes)
        if (b & 0xC0) != 0x80 {
            label_chars += 1;
            if label_chars > 999 {
                return None;
            }
        }
        i += 1;
    }

    if !has_non_ws || i >= bytes.len() || bytes[i] != b']' {
        return None;
    }
    let label_raw = &text[label_start..i];
    i += 1; // skip ']'

    if i >= bytes.len() || bytes[i] != b':' {
        return None;
    }
    i += 1; // skip ':'

    // Optional whitespace including at most one line ending
    i = skip_opt_spaces_one_newline(bytes, i)?;

    // Link destination
    let (dest_raw, dest_len) = parse_link_destination(&bytes[i..])?;
    i += dest_len;
    let dest_str = core::str::from_utf8(dest_raw).ok()?;

    // Save end-of-destination position (valid even if title fails!)
    let after_dest = i;
    let after_dest_eol = skip_spaces_to_eol(bytes, after_dest);

    // Optional title: requires at least one whitespace/newline before title
    let ws_before_title_start = i;
    let after_ws = skip_opt_spaces_one_newline(bytes, i);
    let mut title: Option<String> = None;
    let mut end_pos: Option<usize> = None;

    if let Some(t_start) = after_ws {
        if t_start > ws_before_title_start {
            if let Some((title_raw, title_len)) = parse_link_title(&bytes[t_start..]) {
                let after_title = t_start + title_len;
                if let Some(eol_end) = skip_spaces_to_eol(bytes, after_title) {
                    let title_str = core::str::from_utf8(title_raw).ok()?;
                    title = Some(unescape_string(title_str));
                    end_pos = Some(eol_end);
                }
            }
        }
    }

    let consumed = match end_pos {
        Some(pos) => pos,
        None => after_dest_eol?,
    };

    let norm_label = normalize_label(label_raw);
    if norm_label.is_empty() {
        return None;
    }
    let destination = if windows_paths && is_windows_path_str(dest_str) {
        decode_entities_only(dest_str)
    } else {
        unescape_string(dest_str)
    };

    Some((
        norm_label,
        RefDef { destination, title },
        consumed,
    ))
}

/// Skip spaces/tabs and up to one `\n` followed by spaces/tabs.
fn skip_opt_spaces_one_newline(bytes: &[u8], mut i: usize) -> Option<usize> {
    while i < bytes.len() && matches!(bytes[i], b' ' | b'\t') {
        i += 1;
    }
    if i < bytes.len() && bytes[i] == b'\n' {
        i += 1;
        while i < bytes.len() && matches!(bytes[i], b' ' | b'\t') {
            i += 1;
        }
    }
    Some(i)
}

/// Verify only spaces/tabs remain until `\n` or EOF; returns position after `\n` (or EOF).
fn skip_spaces_to_eol(bytes: &[u8], mut i: usize) -> Option<usize> {
    while i < bytes.len() && matches!(bytes[i], b' ' | b'\t') {
        i += 1;
    }
    if i == bytes.len() {
        Some(i)
    } else if bytes[i] == b'\n' {
        Some(i + 1)
    } else {
        None
    }
}
