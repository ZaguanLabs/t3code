//! Reference CLI & benchmark suite for `fastmd`.
//!
//! Usage:
//!   fastmd render [--html | --ansi] [--preset ai|gfm|cm] [--width 90] [--highlight] [--mathml]
//!   fastmd bench

use fastmd_core::{Extensions, ImagePolicy, Options, Preset};
use fastmd_highlight::{DefaultHighlighter, HighlightState, Highlighter};
use fastmd_html::{HtmlRenderOptions, HtmlSession, render_to_html_with_options};
use fastmd_term::{TermDocument, TermTheme, render_to_ansi};
use fastmd_wire::encode_html_batch;
use std::io::{self, Read};
use std::time::Instant;

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("bench") => run_benchmarks(),
        Some("render") => run_render(&args[1..]),
        Some("stream-wire") => run_stream_wire(&args[1..]),
        _ => {
            eprintln!("fastmd v0.1.0 — Streaming-first AI-era Markdown engine");
            eprintln!();
            eprintln!("Usage:");
            eprintln!("  fastmd render [--ansi | --html] [--preset ai|gfm|cm] [--width N] [--highlight] [--mathml]");
            eprintln!("  fastmd stream-wire [--chunk-size N] [--preset ai|gfm|cm]");
            eprintln!("  fastmd bench");
        }
    }
}

/// Stream stdin in fixed chunks and emit `[u32_le frame_len][FMD1 frame bytes]...` on stdout
/// (for cross-language FMD1 integration testing across TS, Python, PHP, Go).
fn run_stream_wire(args: &[String]) {
    use std::io::Write;
    let mut chunk_size = 16usize;
    let mut preset = Preset::Ai;
    let mut emit_ids = true;
    let mut soft_break_as_br = false;
    let mut heading_ids = false;
    let mut block_external_images = false;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--chunk-size" if i + 1 < args.len() => {
                i += 1;
                chunk_size = args[i].parse().unwrap_or(16).max(1);
            }
            "--preset" if i + 1 < args.len() => {
                i += 1;
                preset = match args[i].as_str() {
                    "cm" | "commonmark" => Preset::CommonMark,
                    "gfm" => Preset::Gfm,
                    _ => Preset::Ai,
                };
            }
            "--no-ids" => emit_ids = false,
            "--breaks" => soft_break_as_br = true,
            "--heading-ids" => heading_ids = true,
            "--block-external-images" => block_external_images = true,
            _ => {}
        }
        i += 1;
    }

    let mut input = Vec::new();
    io::stdin().read_to_end(&mut input).expect("read stdin");

    let mut opts = Options::from_preset(preset);
    if block_external_images {
        opts.image_policy = ImagePolicy::BlockExternal;
    }
    let mut html_opts = HtmlRenderOptions::default();
    html_opts.emit_block_ids = emit_ids;
    html_opts.highlight_code = true;
    html_opts.soft_break_as_br = soft_break_as_br;
    html_opts.heading_ids = heading_ids;
    let mut sess = HtmlSession::with_html_options(opts, html_opts)
        .with_highlighter(Box::new(DefaultHighlighter::new()));
    let mut wire = Vec::with_capacity(4096);
    let mut stdout = io::stdout().lock();

    for chunk in input.chunks(chunk_size) {
        let batch = sess.push(chunk);
        if !batch.is_empty() {
            encode_html_batch(&batch, &mut wire);
            stdout.write_all(&(wire.len() as u32).to_le_bytes()).unwrap();
            stdout.write_all(&wire).unwrap();
        }
    }
    let fin = sess.finish();
    if !fin.is_empty() {
        encode_html_batch(&fin, &mut wire);
        stdout.write_all(&(wire.len() as u32).to_le_bytes()).unwrap();
        stdout.write_all(&wire).unwrap();
    }
    stdout.flush().unwrap();
}

fn run_render(args: &[String]) {
    let mut mode_html = false;
    let mut preset = Preset::Ai;
    let mut width = 90usize;
    let mut highlight = true;
    let mut mathml = false;
    let mut soft_break_as_br = false;
    let mut heading_ids = false;
    let mut block_external_images = false;
    let mut gfm_footnotes = false;
    let mut math_fences = false;
    let mut mathml_aria_label = false;
    let mut require_closed_math = false;
    let mut source_positions = false;
    let mut source_offset = 0u32;
    let mut cjk_friendly = false;
    let mut single_tilde_strikethrough = true;
    let mut windows_paths = false;
    let mut autolink_boundaries = false;
    let mut leading_whitespace = false;
    let mut leading_whitespace_indent = 0usize;
    let mut directives: Vec<String> = Vec::new();
    let mut code_meta = false;
    let mut escape_html = false;
    let mut skip_html = false;
    let mut tex_delims = false;
    let mut disable_gfm_tagfilter = false;

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--html" => mode_html = true,
            "--ansi" => mode_html = false,
            "--highlight" => highlight = true,
            "--no-highlight" => highlight = false,
            "--mathml" => mathml = true,
            "--breaks" => soft_break_as_br = true,
            "--heading-ids" => heading_ids = true,
            "--block-external-images" => block_external_images = true,
            "--gfm-footnotes" => gfm_footnotes = true,
            "--math-fences" => math_fences = true,
            "--mathml-aria" => mathml_aria_label = true,
            "--require-closed-math" => require_closed_math = true,
            "--sourcepos" => source_positions = true,
            "--source-offset" if i + 1 < args.len() => {
                i += 1;
                source_offset = args[i].parse().unwrap_or(0);
            }
            "--cjk-friendly" => cjk_friendly = true,
            "--no-single-tilde" => single_tilde_strikethrough = false,
            "--windows-paths" => windows_paths = true,
            "--autolink-boundaries" => autolink_boundaries = true,
            "--leading-whitespace" => leading_whitespace = true,
            "--leading-whitespace-indent" if i + 1 < args.len() => {
                i += 1;
                leading_whitespace_indent = args[i].parse().unwrap_or(0);
            }
            "--code-meta" => code_meta = true,
            "--escape-html" => escape_html = true,
            "--skip-html" => skip_html = true,
            "--tex-delims" => tex_delims = true,
            "--disable-gfm-tagfilter" => disable_gfm_tagfilter = true,
            "--directives" if i + 1 < args.len() => {
                i += 1;
                directives = args[i]
                    .split(',')
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(String::from)
                    .collect();
            }
            "--preset" if i + 1 < args.len() => {
                i += 1;
                preset = match args[i].as_str() {
                    "cm" | "commonmark" => Preset::CommonMark,
                    "gfm" => Preset::Gfm,
                    _ => Preset::Ai,
                };
            }
            "--width" if i + 1 < args.len() => {
                i += 1;
                width = args[i].parse().unwrap_or(90);
            }
            _ => {}
        }
        i += 1;
    }

    let mut input = String::new();
    io::stdin().read_to_string(&mut input).expect("read stdin");
    let mut opts = Options::from_preset(preset);
    if block_external_images {
        opts.image_policy = ImagePolicy::BlockExternal;
    }
    if mathml {
        opts.extensions |= Extensions::MATH_DOLLAR;
    }
    if gfm_footnotes {
        opts.extensions |= Extensions::FOOTNOTES;
    }
    if tex_delims {
        opts.extensions |= Extensions::MATH_LATEX_DELIMS;
    }
    if disable_gfm_tagfilter {
        opts.extensions.remove(Extensions::DISALLOWED_RAW_HTML);
    }
    opts.require_closed_math = require_closed_math;
    opts.source_positions = source_positions;
    opts.cjk_friendly = cjk_friendly;
    opts.single_tilde_strikethrough = single_tilde_strikethrough;
    opts.windows_paths = windows_paths;
    opts.autolink_boundaries = autolink_boundaries;
    opts.leading_whitespace = leading_whitespace;
    opts.leading_whitespace_indent = leading_whitespace_indent;
    opts.directives = directives;

    if mode_html {
        let mut h = HtmlRenderOptions::default();
        h.highlight_code = highlight;
        h.render_mathml = mathml;
        h.soft_break_as_br = soft_break_as_br;
        h.heading_ids = heading_ids;
        h.gfm_footnotes = gfm_footnotes;
        h.math_fences = math_fences;
        h.mathml_aria_label = mathml_aria_label;
        h.source_positions = source_positions;
        h.source_offset = source_offset;
        h.code_meta = code_meta;
        h.escape_html = escape_html;
        h.skip_html = skip_html;
        print!("{}", render_to_html_with_options(&input, &opts, &h));
    } else {
        print!("{}", render_to_ansi(&input, &opts, width, &TermTheme::dark()));
    }
}

fn generate_realistic_llm_stream(target_bytes: usize) -> String {
    let section = r###"<thinking>
Let's design an incremental parser with O(N) guarantees, zero-copy wire buffers, and SIMD scanners.
</thinking>

## Architecture Overview

Here is a **streaming-first** architecture combining *strict CommonMark 0.31.2* with `GFM` tables, inline math like $O(\Delta)$ and \(\sum_{i=1}^n x_i^2\), and source citations [1].

> [!TIP]
> Sealed blocks above the fold take **0 CPU cycles** during subsequent LLM token arrivals.

| Component | Complexity | Memory | Target |
| :--- | :---: | :---: | ---: |
| `fastmd-core` | $O(N)$ | Arena | `no_std` |
| `fastmd-highlight` | $O(\text{line})$ | `u64` state | ~28 langs |
| `fastmd-term` | $O(\Delta)$ | Block cache | TUI + ANSI |

```rust title="src/engine.rs" {2,5}
pub fn stream_chunk(session: &mut Session, bytes: &[u8]) -> usize {
    /* Multi-line comment
       spanning lines */
    let raw = r##"zero-copy fast path"##;
    let mut total = 0usize;
    for &b in bytes {
        if b == b'\n' {
            total += 1;
        }
    }
    println!("{raw}: {total}");
    total
}
```

- [x] 100% CommonMark 0.31.2 + GFM 0.29 conformance
- [x] Streaming equivalence across arbitrary byte splits
- [ ] Ship TypeScript (WASM + NAPI) and Python bindings

Visit https://github.com/zaguanai/fastmd for details.

"###;
    let mut doc = String::with_capacity(target_bytes + section.len());
    while doc.len() < target_bytes {
        doc.push_str(section);
    }
    doc
}

fn percentile(sorted: &[u128], pct: f64) -> u128 {
    if sorted.is_empty() {
        return 0;
    }
    let idx = ((sorted.len() - 1) as f64 * pct).round() as usize;
    sorted[idx.min(sorted.len() - 1)]
}

fn run_benchmarks() {
    println!("=== fastmd Performance Benchmark Suite ===");
    let opts_gfm = Options::from_preset(Preset::Gfm);
    let opts_ai = Options::from_preset(Preset::Ai);

    // 1. Static batch parse + HTML throughput (1 MB corpus)
    let corpus_1mb = generate_realistic_llm_stream(1_000_000);
    let bytes_1mb = corpus_1mb.len();
    let html_opts_plain = HtmlRenderOptions::default();
    let iters = 10;
    let t0 = Instant::now();
    let mut out_len = 0usize;
    for _ in 0..iters {
        out_len += render_to_html_with_options(&corpus_1mb, &opts_gfm, &html_opts_plain).len();
    }
    let dt = t0.elapsed();
    let mb_per_s = (bytes_1mb as f64 * iters as f64) / dt.as_secs_f64() / 1_000_000.0;
    println!(
        "1. Static parse + HTML (GFM, {:.2} MB x {}): {:.2} MB/s (out={} bytes)",
        bytes_1mb as f64 / 1e6,
        iters,
        mb_per_s,
        out_len / iters
    );

    // 2. Line-stateful `fastmd-highlight` throughput
    let hl = DefaultHighlighter::new();
    let rust_id = hl.resolve_lang("rust");
    let rust_sample = "pub fn process_token(buf: &mut Vec<u8>, idx: usize) -> Option<&str> { /* ok */ let msg = \"hello\"; if idx > 0 { return Some(msg); } None }\n".repeat(5_000);
    let t_hl = Instant::now();
    let mut state = HighlightState::default();
    let mut toks = Vec::with_capacity(64);
    let mut line_count = 0usize;
    let mut tok_count = 0usize;
    for line in rust_sample.lines() {
        state = hl.tokenize_line(rust_id, state, line, &mut toks);
        tok_count += toks.len();
        line_count += 1;
    }
    let dt_hl = t_hl.elapsed();
    let hl_mbs = rust_sample.len() as f64 / dt_hl.as_secs_f64() / 1_000_000.0;
    let us_per_line = dt_hl.as_secs_f64() * 1e6 / line_count as f64;
    println!(
        "2. fastmd-highlight (Rust, {line_count} lines, {tok_count} tokens): {:.2} MB/s ({:.2} us/line)",
        hl_mbs, us_per_line
    );

    // 3. Headline AI Streaming Benchmark: 50 KB LLM response in 16-byte chunks!
    let stream_doc = generate_realistic_llm_stream(50_000);
    let chunk_size = 16usize;

    // 3a. Incremental `fastmd` HtmlSession + Highlight + FMD1 binary wire encoding!
    let mut h_opts = HtmlRenderOptions::default();
    h_opts.emit_block_ids = true;
    h_opts.highlight_code = true;
    let mut sess = HtmlSession::with_html_options(opts_ai.clone(), h_opts)
        .with_highlighter(Box::new(DefaultHighlighter::new()));
    let mut wire_buf = Vec::with_capacity(4096);
    let mut latencies_ns = Vec::with_capacity(stream_doc.len() / chunk_size + 2);
    let mut total_wire_bytes = 0usize;

    let t_inc = Instant::now();
    for chunk in stream_doc.as_bytes().chunks(chunk_size) {
        let tc = Instant::now();
        let batch = sess.push(chunk);
        encode_html_batch(&batch, &mut wire_buf);
        total_wire_bytes += wire_buf.len();
        latencies_ns.push(tc.elapsed().as_nanos());
    }
    let final_b = sess.finish();
    encode_html_batch(&final_b, &mut wire_buf);
    let dt_inc = t_inc.elapsed();
    latencies_ns.sort_unstable();
    println!(
        "3a. fastmd Streaming HTML + Highlight + FMD1 Wire ({} KB, {} chunks of {}B):\n    Total: {:.2} ms | p50: {:.2} us | p95: {:.2} us | p99: {:.2} us | Wire total: {} KB",
        stream_doc.len() / 1024,
        latencies_ns.len(),
        chunk_size,
        dt_inc.as_secs_f64() * 1e3,
        percentile(&latencies_ns, 0.50) as f64 / 1e3,
        percentile(&latencies_ns, 0.95) as f64 / 1e3,
        percentile(&latencies_ns, 0.99) as f64 / 1e3,
        total_wire_bytes / 1024
    );

    // 3b. Naive O(N^2) static re-parse on every chunk (same 50 KB doc, same fast parser!)
    let mut accum = String::with_capacity(stream_doc.len());
    let mut naive_bytes = 0usize;
    let t_naive = Instant::now();
    let mut pos = 0;
    while pos < stream_doc.len() {
        let mut end = (pos + chunk_size).min(stream_doc.len());
        while end < stream_doc.len() && !stream_doc.is_char_boundary(end) {
            end += 1;
        }
        accum.push_str(&stream_doc[pos..end]);
        naive_bytes += render_to_html_with_options(&accum, &opts_ai, &html_opts_plain).len();
        pos = end;
    }
    let dt_naive = t_naive.elapsed();
    let speedup = dt_naive.as_secs_f64() / dt_inc.as_secs_f64().max(1e-9);
    println!(
        "3b. Naive O(N^2) full re-parse per chunk (same 50 KB doc):\n    Total: {:.2} ms (emitted {} MB total HTML) -> fastmd streaming is {:.1}x FASTER!",
        dt_naive.as_secs_f64() * 1e3,
        naive_bytes / 1_000_000,
        speedup
    );

    // 4. Incremental TUI `TermDocument` streaming benchmark (solving the CLI/TUI CPU problem!)
    let mut tdoc = TermDocument::new(opts_ai, 100, TermTheme::dark());
    let mut tui_lat_ns = Vec::with_capacity(stream_doc.len() / chunk_size + 2);
    let t_tui = Instant::now();
    for chunk in stream_doc.as_bytes().chunks(chunk_size) {
        let tc = Instant::now();
        let _patches = tdoc.push(chunk);
        tui_lat_ns.push(tc.elapsed().as_nanos());
    }
    let _ = tdoc.finish();
    let dt_tui = t_tui.elapsed();
    tui_lat_ns.sort_unstable();
    println!(
        "4. fastmd-term Incremental TUI Streaming ({} KB, {} rendered rows):\n    Total: {:.2} ms | p50: {:.2} us | p95: {:.2} us | p99: {:.2} us",
        stream_doc.len() / 1024,
        tdoc.total_lines(),
        dt_tui.as_secs_f64() * 1e3,
        percentile(&tui_lat_ns, 0.50) as f64 / 1e3,
        percentile(&tui_lat_ns, 0.95) as f64 / 1e3,
        percentile(&tui_lat_ns, 0.99) as f64 / 1e3,
    );
}
