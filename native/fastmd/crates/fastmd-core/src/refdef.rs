//! CommonMark §4.7 Link Reference Definition parser, zero-BTreeMap `RefIndex` with
//! `StrictEventual` reverse-dependency tracking, and compact `FootnoteDefs`.

use crate::ir::BlockId;
use crate::util::{
    decode_entities_only, is_ascii_punctuation, is_windows_path_str, normalize_label,
    unescape_string,
};
use alloc::string::String;
use alloc::vec;
use alloc::vec::Vec;

#[inline]
fn fnv1a_64(bytes: &[u8]) -> u64 {
    let mut h: u64 = 0xcbf29ce484222325;
    for &b in bytes {
        h ^= b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    h
}

/// Compact sorted footnote definition map (`norm_label -> block_idx`).
/// Zero heap allocation when empty and eliminates `BTreeMap<String, usize>` monomorphization.
#[derive(Clone, Debug, Default)]
pub struct FootnoteDefs {
    entries: Vec<(String, usize)>,
}

impl FootnoteDefs {
    #[inline]
    pub const fn new() -> Self {
        Self {
            entries: Vec::new(),
        }
    }

    #[inline]
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    #[inline]
    pub fn len(&self) -> usize {
        self.entries.len()
    }

    #[inline]
    pub fn contains_key(&self, norm_label: &str) -> bool {
        self.get(norm_label).is_some()
    }

    #[inline]
    pub fn get(&self, norm_label: &str) -> Option<&usize> {
        if self.entries.is_empty() {
            return None;
        }
        if self.entries.len() <= 8 {
            return self
                .entries
                .iter()
                .find(|(k, _)| k.as_str() == norm_label)
                .map(|(_, v)| v);
        }
        self.entries
            .binary_search_by(|(k, _)| k.as_str().cmp(norm_label))
            .ok()
            .map(|i| &self.entries[i].1)
    }

    pub fn insert_if_absent(&mut self, norm_label: String, blk_idx: usize) {
        match self
            .entries
            .binary_search_by(|(k, _)| k.as_str().cmp(norm_label.as_str()))
        {
            Ok(_) => {}
            Err(pos) => self.entries.insert(pos, (norm_label, blk_idx)),
        }
    }
}

#[derive(Clone, Eq, PartialEq, Debug)]
pub struct RefDef {
    pub destination: String,
    pub title: Option<String>,
}

const EMPTY_BUCKET: u32 = u32::MAX;

/// Stores link reference definitions and tracks unresolved block IDs so
/// `StreamingPolicy::StrictEventual` can emit surgical `ReplaceBlock` patches
/// when a late reference definition arrives.
///
/// Uses a zero-BTreeMap hybrid linear/open-addressed FNV-1a index: zero allocation when empty,
/// fast linear scan for <= 8 defs, and O(1) hash lookup for large documents.
#[derive(Clone, Debug, Default)]
pub struct RefIndex {
    defs: Vec<(u64, String, RefDef)>,
    /// Open-addressed hash buckets (stores `index_in_defs` or `EMPTY_BUCKET`); lazily built when `defs.len() > 8`.
    buckets: Vec<u32>,
    unresolved: Vec<(u64, String, Vec<BlockId>)>,
    unresolved_footnotes: Vec<(u64, String, Vec<BlockId>)>,
    pending_count: u32,
}

impl RefIndex {
    #[inline]
    pub const fn new() -> Self {
        Self {
            defs: Vec::new(),
            buckets: Vec::new(),
            unresolved: Vec::new(),
            unresolved_footnotes: Vec::new(),
            pending_count: 0,
        }
    }

    #[cold]
    #[inline(never)]
    fn rebuild_buckets(&mut self, min_cap: usize) {
        let cap = min_cap.next_power_of_two().max(32);
        self.buckets.clear();
        self.buckets.resize(cap, EMPTY_BUCKET);
        let mask = cap - 1;
        for (idx, &(h, _, _)) in self.defs.iter().enumerate() {
            let mut slot = (h as usize) & mask;
            while self.buckets[slot] != EMPTY_BUCKET {
                slot = (slot + 1) & mask;
            }
            self.buckets[slot] = idx as u32;
        }
    }

    #[inline]
    fn find_def_idx(&self, hash: u64, norm_label: &str) -> Option<usize> {
        if self.defs.is_empty() {
            return None;
        }
        if self.buckets.is_empty() {
            for (idx, (h, k, _)) in self.defs.iter().enumerate() {
                if *h == hash && k.as_str() == norm_label {
                    return Some(idx);
                }
            }
            return None;
        }
        let mask = self.buckets.len() - 1;
        let mut slot = (hash as usize) & mask;
        loop {
            let entry = self.buckets[slot];
            if entry == EMPTY_BUCKET {
                return None;
            }
            let idx = entry as usize;
            let (h, ref k, _) = self.defs[idx];
            if h == hash && k.as_str() == norm_label {
                return Some(idx);
            }
            slot = (slot + 1) & mask;
        }
    }

    /// Insert a definition if not already present (CommonMark: first definition wins).
    /// Returns any `BlockId`s that previously referenced this label unresolved.
    #[cold]
    #[inline(never)]
    pub fn insert(&mut self, norm_label: String, def: RefDef, max_defs: u32) -> Vec<BlockId> {
        if self.defs.len() as u32 >= max_defs {
            return Vec::new();
        }
        let hash = fnv1a_64(norm_label.as_bytes());
        if self.find_def_idx(hash, &norm_label).is_some() {
            return Vec::new();
        }
        let invalidated = take_unresolved_from(&mut self.unresolved, hash, &norm_label);
        self.pending_count = self.pending_count.saturating_sub(invalidated.len() as u32);

        let new_idx = self.defs.len();
        self.defs.push((hash, norm_label, def));
        if self.defs.len() > 8 {
            if self.buckets.is_empty() || self.defs.len() * 2 >= self.buckets.len() {
                self.rebuild_buckets(self.defs.len() * 3);
            } else {
                let mask = self.buckets.len() - 1;
                let mut slot = (hash as usize) & mask;
                while self.buckets[slot] != EMPTY_BUCKET {
                    slot = (slot + 1) & mask;
                }
                self.buckets[slot] = new_idx as u32;
            }
        }
        invalidated
    }

    #[inline]
    pub fn get(&self, norm_label: &str) -> Option<&RefDef> {
        if self.defs.is_empty() {
            return None;
        }
        let hash = fnv1a_64(norm_label.as_bytes());
        self.find_def_idx(hash, norm_label).map(|i| &self.defs[i].2)
    }

    /// Register that `block_id` had an unresolved reference to `norm_label`.
    #[cold]
    #[inline(never)]
    pub fn record_unresolved(&mut self, norm_label: String, block_id: BlockId, max_pending: u32) {
        if self.pending_count >= max_pending {
            return;
        }
        if record_unresolved_in(&mut self.unresolved, norm_label, block_id) {
            self.pending_count += 1;
        }
    }

    /// Register that `block_id` had an unresolved footnote reference `[^label]`.
    #[cold]
    #[inline(never)]
    pub fn record_unresolved_footnote(&mut self, label: String, block_id: BlockId, max_pending: u32) {
        if self.pending_count >= max_pending {
            return;
        }
        if record_unresolved_in(&mut self.unresolved_footnotes, label, block_id) {
            self.pending_count += 1;
        }
    }

    /// Resolve any blocks waiting on footnote definition `label`.
    #[cold]
    #[inline(never)]
    pub fn resolve_footnote(&mut self, label: &str) -> Vec<BlockId> {
        if self.unresolved_footnotes.is_empty() {
            return Vec::new();
        }
        let hash = fnv1a_64(label.as_bytes());
        let invalidated = take_unresolved_from(&mut self.unresolved_footnotes, hash, label);
        self.pending_count = self.pending_count.saturating_sub(invalidated.len() as u32);
        invalidated
    }

    #[inline]
    pub fn is_empty(&self) -> bool {
        self.defs.is_empty()
    }
}

fn record_unresolved_in(
    list: &mut Vec<(u64, String, Vec<BlockId>)>,
    label: String,
    block_id: BlockId,
) -> bool {
    let hash = fnv1a_64(label.as_bytes());
    for (h, k, ids) in list.iter_mut() {
        if *h == hash && k.as_str() == label.as_str() {
            if !ids.contains(&block_id) {
                ids.push(block_id);
                return true;
            }
            return false;
        }
    }
    list.push((hash, label, vec![block_id]));
    true
}

fn take_unresolved_from(
    list: &mut Vec<(u64, String, Vec<BlockId>)>,
    hash: u64,
    label: &str,
) -> Vec<BlockId> {
    for i in 0..list.len() {
        if list[i].0 == hash && list[i].1.as_str() == label {
            return list.swap_remove(i).2;
        }
    }
    Vec::new()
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
