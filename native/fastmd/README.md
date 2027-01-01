# `fastmd`

**A streaming-first, AI-era Markdown engine — written from scratch in Rust with zero external core dependencies, incremental DOM/TUI patching, and polyglot bindings.**

[![CommonMark 0.31.2](<https://img.shields.io/badge/CommonMark%200.31.2-652%2F652%20(100%25)-brightgreen>)](#verification)
[![GFM 0.29](<https://img.shields.io/badge/GFM%200.29-24%2F24%20(100%25)-brightgreen>)](#verification)
[![Streaming Equivalence](<https://img.shields.io/badge/Streaming%20Equivalence-2704%2F2704%20(100%25)-brightgreen>)](#streaming-semantics-eventual-equivalence-vs-provisional-frames)
[![License](https://img.shields.io/badge/License-MIT-blue)](LICENSE)

---

## Why `fastmd`?

Traditional Markdown parsers (`pulldown-cmark`, `comrak`, `marked`, `markdown-it`, `goldmark`) assume a static, complete document. When LLM clients stream tokens at 50–200 chunks/sec, naive UIs fall into **$O(N^2)$** full-document re-parsing, re-highlighting, and DOM/TUI redraws—plus fragile regex "auto-closers" to stop mid-stream syntax from flickering.

`fastmd` treats **incremental streaming** as the core primitive: sealed blocks above the fold take **0 CPU cycles**, open code blocks stream line-by-line ($O(\text{line})$), open tables stream row-by-row ($O(\text{row})$), and polyglot callers cross FFI/WASM once per chunk via a single flat binary patch buffer (`FMD1`).

### Show, Don't Tell: Real `FMD1` Streaming Patch Trace

Streaming `"See [Docs](https://fastmd.dev) and **fast**:\n\n```rust\nfn main() {}\n```\n"` in 18-byte chunks through `HtmlSession` (`Preset::Ai`, `ProvisionalMode::SmartHeal`):

````text
Chunk 1: "See [Docs](https:/"
  -> AppendBlock(prov=true):
     <p ...>See <span class="fastmd-link-provisional" data-fmd-provisional="true">Docs</span></p>
     // Partial URL hidden; no flicker and no truncated image fetches.

Chunk 2: "/fastmd.dev) and **"
  -> ReplaceBlock(prov=true):
     <p ...>See <a href="https://fastmd.dev">Docs</a> and </p>
     // Link locks in; bare dangling "**" suppressed until the next word arrives.

Chunk 3: "fast**:\n\n```rust\n"
  -> AppendBlock(id=1, prov=false):
     <p data-fmd-id="1">See <a href="https://fastmd.dev">Docs</a> and <strong>fast</strong>:</p>
  -> AppendBlock(id=2, prov=true):
     <pre data-fmd-id="2"><code class="language-rust"></code></pre>

Chunk 4: "fn main() {}\n```\n"
  -> AppendBlockContent(id=2, slot=CodeBody):
     <span class="fmd-kw">fn</span> <span class="fmd-fn">main</span><span class="fmd-pu">()</span> <span class="fmd-pu">{}</span>\n
  -> SealBlock(id=2)
     // Block 1 is never re-parsed or repainted; Block 2 appends O(line) highlighted spans.
````

---

## Streaming Semantics: Eventual Equivalence vs. Provisional Frames

`fastmd` intentionally separates **live mid-stream UX** from **finalized spec conformance**:

- **Live provisional frames (`ProvisionalMode::SmartHeal`, default for `Preset::Ai`):** While a block is open at the streaming frontier, `SmartHeal` speculatively heals unclosed emphasis/code/math/fences and suppresses partial link/image URLs, tagging emitted ops with `provisional = true` (`data-fmd-provisional="true"`). Opt out with `ProvisionalMode::StrictRaw` to emit strict literal CommonMark on every byte boundary.
- **Eventual equivalence (`StreamingPolicy::StrictEventual`):** Once blocks seal and `finish()` runs, `SmartHeal` turns off and lightweight reverse dependencies (`RefIndex`) emit surgical `ReplaceBlock` back-patches for retroactive CommonMark constructs (late `[ref]: /url` definitions, `[^fn]:` footnotes, tight-to-loose list transitions, setext/table line-2 upgrades).
- **What happens if a stream aborts mid-token?** Calling `finish()` on a truncated stream (e.g. a dropped SSE connection after `"See [Docs](https:/"`) disables provisional healing and settles the partial input into the exact CommonMark/GFM result for those bytes (`<p>See [Docs](https:/</p>`), preserving `apply_patches(stream(any_split(D)).finish()) == parse_static(D)` unconditionally.
- **Linear CLI pipes (`StreamingPolicy::AppendOnly`):** Available when back-patching already-flushed scrollback is undesirable (e.g., streaming straight to `stdout`).

---

## Key Capabilities

- **100% CommonMark 0.31.2 + GFM 0.29:** All 652 CommonMark + 24 official GFM extension examples pass statically and across 1-, 3-, 7-byte, and irregular chunk splits (`2,704/2,704`), with guaranteed $O(N)$ anti-DoS bounds.
- **AI-Era Extensions & Security (`StrictAi` default):** Currency-safe `$`/`$$` and `\(`/`\[` math (+ optional `TeX → MathML` & `TeX → Unicode`), GitHub Alerts, footnotes, `<thinking>`/`<artifact>` semantic XML blocks (preserved structurally under `StrictAi` while raw `<script>`/`javascript:` is neutralized), fence metadata/Mermaid hooks, inline citations, chat vs. document soft breaks (`soft_break_as_br`), deduplicated GitHub-style heading anchor IDs (`heading_ids`), and anti-exfiltration `ImagePolicy` (`BlockExternal`, `Allowlist`, `Proxy`) exposed through both Rust and the WASM/C `*_ex` ABI.
- **Built-in 505 MB/s line-stateful highlighter (`fastmd-highlight`):** Zero-alloc bit-packed `u64` `HighlightState` across 28 languages + generic fallback + pluggable `Highlighter` trait.
- **Hardened zero-VDOM DOM applier (`@fastmd/dom`):** Parses every patch fragment inside an inert `<template>` (including `<template><table><tbody>...</tbody></table></template>` for streamed `<tr>` rows), supports an `onBeforeInsert` sanitization hook, and transitions streaming → static via `finalizeInPlace()` with zero DOM teardown.
- **Dual-mode Terminal/TUI engine (`fastmd-term`):** Block-cached `StyledLine` diffs (`TermDocument`) + delta-encoded SGR ANSI (`TrueColor`/`256`/`16`/`Mono`, box-drawing tables, OSC-8 links).
- **Zero-copy `FMD1` binary wire protocol (`fastmd-wire`):** Single flat little-endian buffer across FFI/WASM per chunk — zero JSON or per-node GC churn.

> [!NOTE]
> **Strict CSP (Tauri / Electron / Browser):** `WebAssembly.instantiate` requires `'wasm-unsafe-eval'` in your `script-src` CSP directive (`script-src 'self' 'wasm-unsafe-eval'`). Standard JavaScript `eval()` remains completely blocked.

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the full design specification.

---

## Maturity & Support Tiers

| Tier                                     | Components                                                                                                                                                                                                       | Current Status                                                                                                                                                                             |
| :--------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Tier 1 — Core (Verified & Tested)**    | `fastmd-core`, `fastmd-highlight`, `fastmd-html`, `fastmd-wire`, `fastmd-term`, `fastmd-math`, `fastmd-ffi`, `fastmd-cli`, `bindings/c`                                                                          | Zero external core deps; `no_std + alloc` verified; 100% CommonMark 0.31.2 + GFM 0.29 + 2,704 streaming equivalence tests; C11 verified under GCC 15 & Clang 20 (`-Wall -Wextra -Werror`). |
| **Tier 2 — Verified Bindings**           | `bindings/go` (CGO + `CGO_ENABLED=0`), `bindings/python` (`ctypes`/`FMD1`), `bindings/ts` (`@fastmd/wire`, `@fastmd/dom`), `crates/fastmd-wasm` (Rust ABI)                                                       | Tested live against native `libfastmd_ffi` / `FMD1` streams on Go, Python 3.13, and Node.js v24; `fastmd-wasm` slim & full Rust builds verified.                                           |
| **Tier 3 — Experimental / CI Packaging** | `bindings/python` (PyO3/maturin wheel), `bindings/ts` (`@fastmd/wasm` `.wasm` artifact, `@fastmd/native` NAPI-RS, `@fastmd/react`), `bindings/php` (`ext-php-rs` + Composer `FFI`), Go `wazero` embedded `.wasm` | Source complete and aligned to `FMD1` / C ABI v1; pending release CI matrix (`wasm32-unknown-unknown`, `maturin`, NAPI prebuilds, PHP 8.2 CI runner).                                      |

---

## Benchmarks

### Native Rust & Go (`cargo run --release -p fastmd-cli -- bench`)

Measured on AMD Ryzen 7 5800H (single core):

| Workload                                                                            | Result                                                                                                                               |
| :---------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------- |
| **Streaming HTML + Highlight + `FMD1` Wire** (49 KB LLM stream, 3,165 × 16B chunks) | **`11.53 ms` total** \| **p50 `2.30 µs`** \| **p95 `3.42 µs`** \| **p99 `4.75 µs`** (**45–55× faster** than naive $O(N^2)$ re-parse) |
| **Incremental TUI Streaming (`fastmd-term`)** (49 KB, 1,720 styled rows)            | **`26.41 ms` total** \| **p50 `4.82 µs`** \| **p99 `19.98 µs`**                                                                      |
| **Line-stateful Syntax Highlighting (`fastmd-highlight`, Rust)**                    | **`505.11 MB/s`** (**`0.27 µs/line`**)                                                                                               |
| **Static Batch Parse + HTML (GFM, dense 1 MB corpus)**                              | **`150.30 MB/s`**                                                                                                                    |
| **Go CGO Streaming (`BenchmarkStreamingGo`, 22-line highlighted code block)**       | **`20.19 µs/doc`** (**`~0.88 µs/chunk`** incl. CGO + highlight + `FMD1` decode)                                                      |

### Production WebAssembly Integration (Streamdown + Prism → FastMD WASM)

Measured in a production Tauri/React/Vite desktop app replacing `streamdown` + `remark-gfm` + `remark-breaks` + `react-syntax-highlighter` (Prism) with full `fastmd-wasm` (28 languages + MathML):

| Metric / Workload                                       | Before (Streamdown + Prism)       | After (FastMD WASM)                          | Improvement                               |
| :------------------------------------------------------ | :-------------------------------- | :------------------------------------------- | :---------------------------------------- |
| **Markdown lazy JS chunks**                             | `582.8 KB` (`180.3 KB gz`)        | `21.5 KB` (`7.3 KB gz`)                      | **-96.3% JS**                             |
| **Total lazy payload (JS + WASM)**                      | `582.8 KB` (`180.3 KB gz`)        | `444.3 KB` (`157.2 KB gz`)                   | **-23.1 KB gz**                           |
| **`vite build` duration**                               | `19.96 s`                         | `4.83 s`                                     | **4.1× faster**                           |
| **Static 44.6 KB highlighted tech doc**                 | `558.71 ms` (`653 KB` HTML)       | `0.507 ms` (`83.9 MB/s`, `179 KB` HTML)      | **1,102× faster** (**3.6× smaller HTML**) |
| **Streaming 6.5 KB doc (24 B chunks)**                  | `218.50 ms` (`finish 84.0 ms`)    | `1.27 ms` (`p50 3.6 µs`, `finish 0.011 ms`)  | **172× faster**                           |
| **Streaming 300-line Rust block (39 KB, 120 B chunks)** | `1,672.37 ms` (`finish 1,114 ms`) | `7.65 ms` (`p50 13.8 µs`, `finish 0.011 ms`) | **219× faster** (**no finish freeze**)    |
| **Streaming 44.6 KB coding doc (256 B chunks)**         | `704.08 ms` (`finish 531.6 ms`)   | `2.11 ms` (`p50 11.0 µs`, `finish 0.012 ms`) | **334× faster**                           |
| **WASM cold instantiate**                               | —                                 | `3.48 ms`                                    | One-time per session                      |

---

## Repository Layout

```text
crates/
├── fastmd-core       # no_std+alloc: SIMD scanners, incremental engine, AI extensions, SecurityProfile
├── fastmd-highlight  # no_std+alloc: 505 MB/s line-stateful lexer (28 langs + generic + trait)
├── fastmd-html       # no_std+alloc: Zero-clone SIMD-escaped HTML + 6-op Streaming Patch Protocol
├── fastmd-math       # no_std+alloc: Lightweight TeX -> MathML Core & TeX -> Unicode
├── fastmd-term       # Dual-mode incremental TUI styled-line buffer + streaming ANSI renderer
├── fastmd-wire       # no_std+alloc: Zero-copy FMD1 little-endian binary wire protocol
├── fastmd-wasm       # Lean extern "C" WASM core (slim & full builds over linear memory)
├── fastmd-ffi        # Opaque-handle C ABI (cdylib + staticlib)
└── fastmd-cli        # Reference CLI (`fastmd render`, `fastmd stream-wire`, `fastmd bench`)

bindings/
├── ts/               # @fastmd/wire, @fastmd/dom (<2KB), @fastmd/wasm, @fastmd/react, @fastmd/native (NAPI-RS)
├── python/           # PyO3/maturin ABI3 crate + fastmd package (sync/async iterators + FFI fallback)
├── c/                # fastmd.h (C99/C++11), fastmd.pc.in, native C11 test suite
├── php/              # ext-php-rs native Zend extension + zaguan/fastmd Composer package (FFI fallback)
└── go/               # CGO native binding + CGO_ENABLED=0 pure-Go WASM/wazero fallback
```

---

## Verification

```bash
# 1. Rust conformance (652 CommonMark + 24 GFM + 2,704 streaming equivalence + AI/security + unit tests)
cargo test --workspace

# 2. Verify no_std builds
cargo check -p fastmd-core --no-default-features
cargo check -p fastmd-highlight --no-default-features
cargo check -p fastmd-html --no-default-features
cargo check -p fastmd-math --no-default-features
cargo check -p fastmd-wire --no-default-features
cargo check -p fastmd-wasm --no-default-features

# 3. Release build + benchmarks
cargo build --release -p fastmd-cli -p fastmd-ffi
./target/release/fastmd bench

# 4. TypeScript / Node.js E2E tests
node --test bindings/ts/test/e2e.test.ts

# 5. Python 3 tests
PYTHONPATH=bindings/python/python python3 -m unittest discover -v -s bindings/python/tests

# 6. C11 FFI test
gcc -Wall -Wextra -Werror -std=c11 -Ibindings/c/include bindings/c/tests/test_ffi.c \
  -Ltarget/release -Wl,-rpath,"$(pwd)/target/release" -lfastmd_ffi -o /tmp/test_ffi && /tmp/test_ffi

# 7. Go CGO tests + pure-Go (CGO_ENABLED=0) build check
(cd bindings/go && go test -v -bench=. && CGO_ENABLED=0 go build ./...)
```

## License

MIT — Copyright (c) 2026 ZaguanAI
