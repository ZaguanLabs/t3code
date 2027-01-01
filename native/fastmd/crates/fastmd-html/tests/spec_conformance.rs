//! Official CommonMark 0.31.2 (652 examples) & GFM 0.29 Conformance Test Harness.
//! Zero external dependencies — parses `spec/commonmark-0.31.2.json` and `spec/gfm-0.29.json` directly.

use fastmd_core::{BlockId, BlockKind, Extensions, Options, Preset};
use fastmd_html::{
    HtmlPatchBatch, HtmlPatchOpKind, HtmlRenderOptions, HtmlSession, PatchSlot, render_to_html,
};
use std::collections::BTreeMap;
use std::path::Path;

#[derive(Debug, Clone)]
enum JsonVal {
    Null,
    Bool,
    Num(f64),
    Str(String),
    Arr(Vec<JsonVal>),
    Obj(BTreeMap<String, JsonVal>),
}

impl JsonVal {
    fn as_str(&self) -> Option<&str> {
        match self {
            JsonVal::Str(s) => Some(s),
            _ => None,
        }
    }
    fn as_u64(&self) -> Option<u64> {
        match self {
            JsonVal::Num(n) => Some(*n as u64),
            _ => None,
        }
    }
    fn as_arr(&self) -> Option<&[JsonVal]> {
        match self {
            JsonVal::Arr(a) => Some(a),
            _ => None,
        }
    }
    fn as_obj(&self) -> Option<&BTreeMap<String, JsonVal>> {
        match self {
            JsonVal::Obj(o) => Some(o),
            _ => None,
        }
    }
}

struct JsonParser<'a> {
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> JsonParser<'a> {
    fn new(s: &'a str) -> Self {
        Self {
            bytes: s.as_bytes(),
            pos: 0,
        }
    }

    fn skip_ws(&mut self) {
        while self.pos < self.bytes.len() {
            match self.bytes[self.pos] {
                b' ' | b'\t' | b'\r' | b'\n' => self.pos += 1,
                _ => break,
            }
        }
    }

    fn parse_value(&mut self) -> JsonVal {
        self.skip_ws();
        match self.bytes[self.pos] {
            b'{' => self.parse_obj(),
            b'[' => self.parse_arr(),
            b'"' => JsonVal::Str(self.parse_str()),
            b't' => {
                self.pos += 4;
                JsonVal::Bool
            }
            b'f' => {
                self.pos += 5;
                JsonVal::Bool
            }
            b'n' => {
                self.pos += 4;
                JsonVal::Null
            }
            _ => self.parse_num(),
        }
    }

    fn parse_obj(&mut self) -> JsonVal {
        self.pos += 1; // '{'
        let mut map = BTreeMap::new();
        loop {
            self.skip_ws();
            if self.bytes[self.pos] == b'}' {
                self.pos += 1;
                return JsonVal::Obj(map);
            }
            let key = self.parse_str();
            self.skip_ws();
            assert_eq!(self.bytes[self.pos], b':');
            self.pos += 1;
            let val = self.parse_value();
            map.insert(key, val);
            self.skip_ws();
            if self.bytes[self.pos] == b',' {
                self.pos += 1;
            }
        }
    }

    fn parse_arr(&mut self) -> JsonVal {
        self.pos += 1; // '['
        let mut arr = Vec::new();
        loop {
            self.skip_ws();
            if self.bytes[self.pos] == b']' {
                self.pos += 1;
                return JsonVal::Arr(arr);
            }
            arr.push(self.parse_value());
            self.skip_ws();
            if self.bytes[self.pos] == b',' {
                self.pos += 1;
            }
        }
    }

    fn parse_str(&mut self) -> String {
        assert_eq!(self.bytes[self.pos], b'"');
        self.pos += 1;
        let mut out = String::new();
        while self.pos < self.bytes.len() {
            let b = self.bytes[self.pos];
            self.pos += 1;
            if b == b'"' {
                return out;
            }
            if b == b'\\' {
                let esc = self.bytes[self.pos];
                self.pos += 1;
                match esc {
                    b'"' => out.push('"'),
                    b'\\' => out.push('\\'),
                    b'/' => out.push('/'),
                    b'b' => out.push('\x08'),
                    b'f' => out.push('\x0C'),
                    b'n' => out.push('\n'),
                    b'r' => out.push('\r'),
                    b't' => out.push('\t'),
                    b'u' => {
                        let hex = std::str::from_utf8(&self.bytes[self.pos..self.pos + 4]).unwrap();
                        let code = u16::from_str_radix(hex, 16).unwrap();
                        self.pos += 4;
                        if (0xD800..=0xDBFF).contains(&code) {
                            assert_eq!(&self.bytes[self.pos..self.pos + 2], b"\\u");
                            self.pos += 2;
                            let hex2 =
                                std::str::from_utf8(&self.bytes[self.pos..self.pos + 4]).unwrap();
                            let low = u16::from_str_radix(hex2, 16).unwrap();
                            self.pos += 4;
                            let cp = 0x10000
                                + (((code as u32 - 0xD800) << 10) | (low as u32 - 0xDC00));
                            out.push(char::from_u32(cp).unwrap());
                        } else {
                            out.push(char::from_u32(code as u32).unwrap());
                        }
                    }
                    other => panic!("unexpected json escape: {}", other as char),
                }
            } else if b < 0x80 {
                out.push(b as char);
            } else {
                // Multi-byte UTF-8 sequence
                let start = self.pos - 1;
                let width = if b & 0xE0 == 0xC0 {
                    2
                } else if b & 0xF0 == 0xE0 {
                    3
                } else {
                    4
                };
                let s = std::str::from_utf8(&self.bytes[start..start + width]).unwrap();
                out.push_str(s);
                self.pos = start + width;
            }
        }
        panic!("unterminated json string");
    }

    fn parse_num(&mut self) -> JsonVal {
        let start = self.pos;
        while self.pos < self.bytes.len() {
            match self.bytes[self.pos] {
                b'-' | b'+' | b'0'..=b'9' | b'.' | b'e' | b'E' => self.pos += 1,
                _ => break,
            }
        }
        let s = std::str::from_utf8(&self.bytes[start..self.pos]).unwrap();
        JsonVal::Num(s.parse().unwrap())
    }
}

struct SpecExample {
    example: u64,
    section: String,
    markdown: String,
    html: String,
    extensions: Vec<String>,
}

fn load_commonmark_spec() -> Vec<SpecExample> {
    let manifest_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
    let path = manifest_dir.join("../../spec/commonmark-0.31.2.json");
    let raw = std::fs::read_to_string(&path).expect("failed to read spec/commonmark-0.31.2.json");
    let val = JsonParser::new(&raw).parse_value();
    val.as_arr()
        .unwrap()
        .iter()
        .map(|item| {
            let obj = item.as_obj().unwrap();
            SpecExample {
                example: obj["example"].as_u64().unwrap(),
                section: obj["section"].as_str().unwrap().to_string(),
                markdown: obj["markdown"].as_str().unwrap().to_string(),
                html: obj["html"].as_str().unwrap().to_string(),
                extensions: Vec::new(),
            }
        })
        .collect()
}

fn load_gfm_spec() -> Vec<SpecExample> {
    let manifest_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
    let path = manifest_dir.join("../../spec/gfm-0.29.json");
    let raw = std::fs::read_to_string(&path).expect("failed to read spec/gfm-0.29.json");
    let val = JsonParser::new(&raw).parse_value();
    let root = val.as_obj().unwrap();
    root["gfm_spec_extensions"]
        .as_arr()
        .unwrap()
        .iter()
        .map(|item| {
            let obj = item.as_obj().unwrap();
            let exts = obj["extensions"]
                .as_arr()
                .unwrap()
                .iter()
                .map(|e| e.as_str().unwrap().to_string())
                .collect();
            SpecExample {
                example: obj["example"].as_u64().unwrap(),
                section: obj["section"].as_str().unwrap().to_string(),
                markdown: obj["markdown"].as_str().unwrap().to_string(),
                html: obj["html"].as_str().unwrap().to_string(),
                extensions: exts,
            }
        })
        .collect()
}

#[test]
fn commonmark_0_31_2_conformance() {
    let examples = load_commonmark_spec();
    assert_eq!(examples.len(), 652, "expected 652 CommonMark 0.31.2 examples");

    let opts = Options::from_preset(Preset::CommonMark);
    let mut passed = 0usize;
    let mut failures = Vec::new();

    for ex in &examples {
        let actual = render_to_html(&ex.markdown, &opts);
        if actual == ex.html {
            passed += 1;
        } else {
            failures.push((ex.example, ex.section.clone(), ex.markdown.clone(), ex.html.clone(), actual));
        }
    }

    if !failures.is_empty() {
        let mut msg = format!(
            "CommonMark 0.31.2: {passed}/{} passed ({} failed). First 15 failures:\n",
            examples.len(),
            failures.len()
        );
        for (num, sec, md, exp, act) in failures.iter().take(15) {
            msg.push_str(&format!(
                "\n--- Example {num} [{sec}] ---\nMD:  {md:?}\nEXP: {exp:?}\nACT: {act:?}\n"
            ));
        }
        panic!("{msg}");
    }
}

#[test]
fn gfm_0_29_conformance() {
    let examples = load_gfm_spec();
    assert_eq!(examples.len(), 24, "expected 24 official GFM 0.29 extension examples");

    let mut passed = 0usize;
    let mut failures = Vec::new();

    for ex in &examples {
        let mut opts = Options::from_preset(Preset::CommonMark);
        for ext in &ex.extensions {
            match ext.as_str() {
                "table" => opts.extensions |= Extensions::TABLES,
                "strikethrough" => opts.extensions |= Extensions::STRIKETHROUGH,
                "autolink" => opts.extensions |= Extensions::AUTOLINKS,
                "tagfilter" => opts.extensions |= Extensions::DISALLOWED_RAW_HTML,
                "disabled" => opts.extensions |= Extensions::TASK_LISTS,
                _ => {}
            }
        }
        if ex.section.contains("Task list") {
            opts.extensions |= Extensions::TASK_LISTS;
        }

        let actual = render_to_html(&ex.markdown, &opts);
        if actual == ex.html {
            passed += 1;
        } else {
            failures.push((ex.example, ex.section.clone(), ex.markdown.clone(), ex.html.clone(), actual));
        }
    }

    if !failures.is_empty() {
        let mut msg = format!(
            "GFM 0.29: {passed}/{} passed ({} failed). First 15 failures:\n",
            examples.len(),
            failures.len()
        );
        for (num, sec, md, exp, act) in failures.iter().take(15) {
            msg.push_str(&format!(
                "\n--- GFM Example {num} [{sec}] ---\nMD:  {md:?}\nEXP: {exp:?}\nACT: {act:?}\n"
            ));
        }
        panic!("{msg}");
    }
}

/// Virtual DOM simulator exercising ALL 6 `HtmlPatchOpKind` operations to verify
/// the Streaming Equivalence Invariant across arbitrary byte-level chunk splits.
struct VirtualDom {
    order: Vec<BlockId>,
    blocks: BTreeMap<BlockId, VirtualBlock>,
}

struct VirtualBlock {
    kind: BlockKind,
    html: String,
    code_tail: String,
    table_extra_rows: String,
}

impl VirtualDom {
    fn new() -> Self {
        Self {
            order: Vec::new(),
            blocks: BTreeMap::new(),
        }
    }

    fn apply(&mut self, batch: &HtmlPatchBatch) {
        for op in &batch.ops {
            let chunk = batch.html_for(op);
            match op.kind {
                HtmlPatchOpKind::AppendBlock => {
                    if !self.order.contains(&op.block_id) {
                        self.order.push(op.block_id);
                    }
                    self.blocks.insert(
                        op.block_id,
                        VirtualBlock {
                            kind: op.block_kind,
                            html: chunk.to_string(),
                            code_tail: String::new(),
                            table_extra_rows: String::new(),
                        },
                    );
                }
                HtmlPatchOpKind::ReplaceBlock => {
                    if !self.order.contains(&op.block_id) {
                        self.order.push(op.block_id);
                    }
                    self.blocks.insert(
                        op.block_id,
                        VirtualBlock {
                            kind: op.block_kind,
                            html: chunk.to_string(),
                            code_tail: String::new(),
                            table_extra_rows: String::new(),
                        },
                    );
                }
                HtmlPatchOpKind::AppendBlockContent => {
                    let blk = self.blocks.get_mut(&op.block_id).expect("missing block for AppendBlockContent");
                    match op.slot {
                        PatchSlot::CodeBody => {
                            let suffix = "</code></pre>\n";
                            assert!(blk.html.ends_with(suffix));
                            let insert_at = blk.html.len() - suffix.len();
                            blk.html.insert_str(insert_at, chunk);
                        }
                        PatchSlot::TableBody => {
                            blk.table_extra_rows.push_str(chunk);
                        }
                        _ => blk.html.push_str(chunk),
                    }
                }
                HtmlPatchOpKind::ReplaceBlockTail => {
                    if let Some(blk) = self.blocks.get_mut(&op.block_id) {
                        blk.code_tail.clear();
                        blk.code_tail.push_str(chunk);
                    }
                }
                HtmlPatchOpKind::RemoveBlock => {
                    self.order.retain(|&id| id != op.block_id);
                    self.blocks.remove(&op.block_id);
                }
                HtmlPatchOpKind::SealBlock => {}
            }
        }
    }

    fn materialize(&self) -> String {
        let mut out = String::new();
        for id in &self.order {
            if let Some(blk) = self.blocks.get(id) {
                if blk.kind == BlockKind::Table && !blk.table_extra_rows.is_empty() {
                    if blk.html.contains("</tbody>\n") {
                        let suffix = "</tbody>\n</table>\n";
                        let idx = blk.html.len() - suffix.len();
                        out.push_str(&blk.html[..idx]);
                        out.push_str(&blk.table_extra_rows);
                        out.push_str(suffix);
                    } else {
                        let suffix = "</table>\n";
                        let idx = blk.html.len() - suffix.len();
                        out.push_str(&blk.html[..idx]);
                        out.push_str("<tbody>\n");
                        out.push_str(&blk.table_extra_rows);
                        out.push_str("</tbody>\n");
                        out.push_str(suffix);
                    }
                } else if blk.kind == BlockKind::FencedCode && !blk.code_tail.is_empty() {
                    let suffix = "</code></pre>\n";
                    let idx = blk.html.len() - suffix.len();
                    out.push_str(&blk.html[..idx]);
                    out.push_str(&blk.code_tail);
                    out.push_str(suffix);
                } else {
                    out.push_str(&blk.html);
                }
            }
        }
        out
    }
}

fn stream_via_patches(markdown: &str, opts: &Options, chunk_sizes: &[usize]) -> String {
    let mut html_opts = HtmlRenderOptions::default();
    html_opts.emit_block_ids = false;
    let mut session = HtmlSession::with_html_options(opts.clone(), html_opts);
    let mut dom = VirtualDom::new();

    let bytes = markdown.as_bytes();
    let mut pos = 0;
    let mut step = 0;
    while pos < bytes.len() {
        let sz = chunk_sizes[step % chunk_sizes.len()].max(1);
        let end = (pos + sz).min(bytes.len());
        let batch = session.push(&bytes[pos..end]);
        dom.apply(&batch);
        pos = end;
        step += 1;
    }
    let final_batch = session.finish();
    dom.apply(&final_batch);
    dom.materialize()
}

#[test]
fn streaming_equivalence_all_676_spec_examples() {
    let cm = load_commonmark_spec();
    let cm_opts = Options::from_preset(Preset::CommonMark);

    let split_patterns: &[(&str, &[usize])] = &[
        ("1-byte", &[1]),
        ("3-byte", &[3]),
        ("7-byte", &[7]),
        ("irregular", &[1, 2, 5, 1, 13, 3, 2, 8]),
    ];

    for (name, pattern) in split_patterns {
        for ex in &cm {
            let actual = stream_via_patches(&ex.markdown, &cm_opts, pattern);
            assert_eq!(
                actual, ex.html,
                "Streaming mismatch ({name}) on CommonMark Example {} [{}]\nMD: {:?}",
                ex.example, ex.section, ex.markdown
            );
        }
    }

    let gfm = load_gfm_spec();
    for (name, pattern) in split_patterns {
        for ex in &gfm {
            let mut opts = Options::from_preset(Preset::CommonMark);
            for ext in &ex.extensions {
                match ext.as_str() {
                    "table" => opts.extensions |= Extensions::TABLES,
                    "strikethrough" => opts.extensions |= Extensions::STRIKETHROUGH,
                    "autolink" => opts.extensions |= Extensions::AUTOLINKS,
                    "tagfilter" => opts.extensions |= Extensions::DISALLOWED_RAW_HTML,
                    "disabled" => opts.extensions |= Extensions::TASK_LISTS,
                    _ => {}
                }
            }
            if ex.section.contains("Task list") {
                opts.extensions |= Extensions::TASK_LISTS;
            }
            let actual = stream_via_patches(&ex.markdown, &opts, pattern);
            assert_eq!(
                actual, ex.html,
                "Streaming mismatch ({name}) on GFM Example {} [{}]\nMD: {:?}",
                ex.example, ex.section, ex.markdown
            );
        }
    }
}

#[test]
fn linear_time_adversarial_dos_immunity() {
    let opts = Options::from_preset(Preset::Gfm);
    let pathological_cases: &[(&str, String)] = &[
        ("nested_brackets", "[".repeat(20_000)),
        ("nested_links", "[a](b".repeat(5_000)),
        ("alternating_emph", "*a _b ".repeat(5_000)),
        ("unmatched_backticks", "` ".repeat(10_000)),
        ("deep_blockquotes", "> ".repeat(2_000) + "hi\n"),
        ("many_stars", "*".repeat(20_000)),
        ("many_underscores", "_a_".repeat(5_000)),
        ("giant_table_pipes", "|a".repeat(2_000) + "\n" + &"|---".repeat(2_000) + "\n"),
    ];

    for (name, input) in pathological_cases {
        let start = std::time::Instant::now();
        let _html = render_to_html(input, &opts);
        let elapsed = start.elapsed();
        assert!(
            elapsed.as_millis() < 500,
            "Pathological case '{name}' took {:?} (expected strictly linear <500ms in debug!)",
            elapsed
        );
    }
}
