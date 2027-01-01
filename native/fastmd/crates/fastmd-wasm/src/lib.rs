//! Ultra-lean `extern "C"` WebAssembly ABI for `fastmd` (`slim` and `full` variants).
//!
//! Compiles `#![no_std]` on `wasm32` with a built-in zero-dependency coalescing free-list
//! allocator (`alloc_wasm`) and returns bit-packed `(ptr | (len << 32))` handles pointing
//! directly into WASM linear memory containing zero-copy `FMD1` binary patches.

#![cfg_attr(all(target_arch = "wasm32", not(test)), no_std)]

extern crate alloc;

#[cfg(any(target_arch = "wasm32", test))]
mod alloc_wasm;

#[cfg(all(target_arch = "wasm32", not(test)))]
#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

use alloc::alloc::{Layout, alloc, dealloc};
use alloc::boxed::Box;
use alloc::string::String;
use alloc::vec::Vec;
use core::slice;

use fastmd_core::{Extensions, ImagePolicy, Options, Preset, SecurityProfile};
use fastmd_html::{HtmlRenderOptions, HtmlSession, render_to_html_into};
use fastmd_wire::encode_html_batch;

/// Extended option bitflags for `fmd_wasm_session_new_ex` and `fmd_wasm_render_html_*`.
pub const FMD_FLAG_HIGHLIGHT: u32 = 1 << 0;
pub const FMD_FLAG_MATHML: u32 = 1 << 1;
pub const FMD_FLAG_SOFT_BREAK_BR: u32 = 1 << 2;
pub const FMD_FLAG_HEADING_IDS: u32 = 1 << 3;
pub const FMD_FLAG_BLOCK_EXTERNAL_IMAGES: u32 = 1 << 4;
pub const FMD_FLAG_EXTERNAL_LINK_REL: u32 = 1 << 5;
pub const FMD_FLAG_NO_BLOCK_IDS: u32 = 1 << 6;
pub const FMD_FLAG_GFM_FOOTNOTES: u32 = 1 << 7;
pub const FMD_FLAG_MATH_FENCES: u32 = 1 << 8;
pub const FMD_FLAG_MATHML_ARIA_LABEL: u32 = 1 << 9;
pub const FMD_FLAG_REQUIRE_CLOSED_MATH: u32 = 1 << 10;
pub const FMD_FLAG_SOURCE_POSITIONS: u32 = 1 << 11;
pub const FMD_FLAG_CJK_FRIENDLY: u32 = 1 << 12;
pub const FMD_FLAG_NO_SINGLE_TILDE: u32 = 1 << 13;
pub const FMD_FLAG_WINDOWS_PATHS: u32 = 1 << 14;
pub const FMD_FLAG_AUTOLINK_BOUNDARIES: u32 = 1 << 15;
pub const FMD_FLAG_LEADING_WHITESPACE: u32 = 1 << 16;
pub const FMD_FLAG_CODE_META: u32 = 1 << 17;
pub const FMD_FLAG_ESCAPE_HTML: u32 = 1 << 18;
pub const FMD_FLAG_SKIP_HTML: u32 = 1 << 19;
pub const FMD_FLAG_TEX_DELIMS: u32 = 1 << 20;
pub const FMD_FLAG_DISABLE_GFM_TAGFILTER: u32 = 1 << 21;

#[cfg(target_arch = "wasm32")]
mod state {
    use super::*;
    use core::cell::UnsafeCell;

    struct SingleThreadCell<T>(UnsafeCell<T>);
    // SAFETY: `wasm32` without atomics is single-threaded and exported calls never re-enter.
    unsafe impl<T> Sync for SingleThreadCell<T> {}

    static STATIC_HTML_BUF: SingleThreadCell<String> = SingleThreadCell(UnsafeCell::new(String::new()));
    static STATIC_DIRECTIVES: SingleThreadCell<Vec<String>> =
        SingleThreadCell(UnsafeCell::new(Vec::new()));
    static STATIC_LEADING_WHITESPACE_INDENT: SingleThreadCell<usize> =
        SingleThreadCell(UnsafeCell::new(0));
    static STATIC_SOURCE_OFFSET: SingleThreadCell<u32> = SingleThreadCell(UnsafeCell::new(0));

    #[inline]
    pub fn with_html_buf<R>(f: impl FnOnce(&mut String) -> R) -> R {
        f(unsafe { &mut *STATIC_HTML_BUF.0.get() })
    }

    #[inline]
    pub fn set_directives(dirs: Vec<String>) {
        unsafe { *STATIC_DIRECTIVES.0.get() = dirs };
    }

    #[inline]
    pub fn apply_static_config(opts: &mut Options, html_opts: &mut HtmlRenderOptions) {
        let dirs = unsafe { &*STATIC_DIRECTIVES.0.get() };
        if !dirs.is_empty() {
            opts.directives = dirs.clone();
        }
        opts.leading_whitespace_indent = unsafe { *STATIC_LEADING_WHITESPACE_INDENT.0.get() };
        html_opts.source_offset = unsafe { *STATIC_SOURCE_OFFSET.0.get() };
    }

    #[inline]
    pub fn set_lw_indent(indent: usize) {
        unsafe { *STATIC_LEADING_WHITESPACE_INDENT.0.get() = indent };
    }

    #[inline]
    pub fn set_source_offset(offset: u32) {
        unsafe { *STATIC_SOURCE_OFFSET.0.get() = offset };
    }
}

#[cfg(not(target_arch = "wasm32"))]
mod state {
    use super::*;
    use std::cell::{Cell, RefCell};

    thread_local! {
        /// Reusable static HTML output buffer for `fmd_wasm_render_html_reuse` (Issue #6.2).
        pub(super) static STATIC_HTML_BUF: RefCell<String> = RefCell::new(String::with_capacity(4096));
        /// Optional static directive allowlist configured via `fmd_wasm_set_static_directives`.
        static STATIC_DIRECTIVES: RefCell<Vec<String>> = const { RefCell::new(Vec::new()) };
        /// Optional static baseline indent offset configured via `fmd_wasm_set_static_leading_whitespace_indent`.
        static STATIC_LEADING_WHITESPACE_INDENT: Cell<usize> = const { Cell::new(0) };
        /// Optional static base UTF-8 byte offset added to emitted `data-sourcepos` ranges.
        static STATIC_SOURCE_OFFSET: Cell<u32> = const { Cell::new(0) };
    }

    #[inline]
    pub fn with_html_buf<R>(f: impl FnOnce(&mut String) -> R) -> R {
        STATIC_HTML_BUF.with(|b| f(&mut b.borrow_mut()))
    }

    #[inline]
    pub fn set_directives(dirs: Vec<String>) {
        STATIC_DIRECTIVES.with(|d| *d.borrow_mut() = dirs);
    }

    #[inline]
    pub fn apply_static_config(opts: &mut Options, html_opts: &mut HtmlRenderOptions) {
        STATIC_DIRECTIVES.with(|d| {
            let dir = d.borrow();
            if !dir.is_empty() {
                opts.directives = dir.clone();
            }
        });
        STATIC_LEADING_WHITESPACE_INDENT.with(|c| {
            opts.leading_whitespace_indent = c.get();
        });
        STATIC_SOURCE_OFFSET.with(|c| {
            html_opts.source_offset = c.get();
        });
    }

    #[inline]
    pub fn set_lw_indent(indent: usize) {
        STATIC_LEADING_WHITESPACE_INDENT.with(|c| c.set(indent));
    }

    #[inline]
    pub fn set_source_offset(offset: u32) {
        STATIC_SOURCE_OFFSET.with(|c| c.set(offset));
    }
}

#[inline]
fn pack_ptr_len(ptr: *const u8, len: usize) -> u64 {
    ((ptr as usize as u64) & 0xFFFF_FFFF) | ((len as u64) << 32)
}

fn make_options(preset: u8, security: u8, flags: u32) -> (Options, HtmlRenderOptions) {
    let mut opts = match preset {
        0 => Options::from_preset(Preset::CommonMark),
        1 => Options::from_preset(Preset::Gfm),
        _ => Options::from_preset(Preset::Ai),
    };
    opts.security = match security {
        0 => SecurityProfile::StrictAi,
        1 => SecurityProfile::StandardSafe,
        2 => SecurityProfile::UnsafeRaw,
        _ => opts.security,
    };
    if (flags & FMD_FLAG_BLOCK_EXTERNAL_IMAGES) != 0 {
        opts.image_policy = ImagePolicy::BlockExternal;
    }
    // Issue #11: Enable parser extensions when opt-in render flags are requested (e.g. on Preset::Gfm).
    if (flags & FMD_FLAG_MATHML) != 0 {
        opts.extensions |= Extensions::MATH_DOLLAR;
    }
    if (flags & FMD_FLAG_GFM_FOOTNOTES) != 0 {
        opts.extensions |= Extensions::FOOTNOTES;
    }
    if (flags & FMD_FLAG_TEX_DELIMS) != 0 {
        opts.extensions |= Extensions::MATH_LATEX_DELIMS;
    }
    if (flags & FMD_FLAG_DISABLE_GFM_TAGFILTER) != 0 {
        opts.extensions.remove(Extensions::DISALLOWED_RAW_HTML);
    }
    opts.require_closed_math = (flags & FMD_FLAG_REQUIRE_CLOSED_MATH) != 0;
    opts.source_positions = (flags & FMD_FLAG_SOURCE_POSITIONS) != 0;
    opts.cjk_friendly = (flags & FMD_FLAG_CJK_FRIENDLY) != 0;
    opts.single_tilde_strikethrough = (flags & FMD_FLAG_NO_SINGLE_TILDE) == 0;
    opts.windows_paths = (flags & FMD_FLAG_WINDOWS_PATHS) != 0;
    opts.autolink_boundaries = (flags & FMD_FLAG_AUTOLINK_BOUNDARIES) != 0;
    opts.leading_whitespace = (flags & FMD_FLAG_LEADING_WHITESPACE) != 0;

    let html_opts = HtmlRenderOptions {
        emit_block_ids: (flags & FMD_FLAG_NO_BLOCK_IDS) == 0,
        highlight_code: (flags & FMD_FLAG_HIGHLIGHT) != 0,
        render_mathml: (flags & FMD_FLAG_MATHML) != 0,
        external_link_rel: (flags & FMD_FLAG_EXTERNAL_LINK_REL) != 0,
        soft_break_as_br: (flags & FMD_FLAG_SOFT_BREAK_BR) != 0,
        heading_ids: (flags & FMD_FLAG_HEADING_IDS) != 0,
        gfm_footnotes: (flags & FMD_FLAG_GFM_FOOTNOTES) != 0,
        math_fences: (flags & FMD_FLAG_MATH_FENCES) != 0,
        mathml_aria_label: (flags & FMD_FLAG_MATHML_ARIA_LABEL) != 0,
        source_positions: (flags & FMD_FLAG_SOURCE_POSITIONS) != 0,
        source_offset: 0,
        code_meta: (flags & FMD_FLAG_CODE_META) != 0,
        escape_html: (flags & FMD_FLAG_ESCAPE_HTML) != 0,
        skip_html: (flags & FMD_FLAG_SKIP_HTML) != 0,
    };
    (opts, html_opts)
}

fn parse_csv_directives(s: &str) -> Vec<String> {
    s.split(',')
        .map(str::trim)
        .filter(|d| !d.is_empty())
        .map(String::from)
        .collect()
}

pub struct WasmHtmlSession {
    session: HtmlSession,
    wire_buf: Vec<u8>,
}

/// Allocate `len` bytes in WASM linear memory for host-side chunk writes.
#[unsafe(no_mangle)]
pub extern "C" fn fmd_alloc(len: usize) -> *mut u8 {
    if len == 0 {
        return core::ptr::null_mut();
    }
    let Ok(layout) = Layout::from_size_align(len, 1) else {
        return core::ptr::null_mut();
    };
    // SAFETY: layout size > 0 and alignment is valid (1).
    unsafe { alloc(layout) }
}

/// Free memory previously allocated by `fmd_alloc` or `fmd_wasm_render_html*`.
///
/// # Safety
/// `ptr` and `len` must match a prior allocation from this module.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn fmd_dealloc(ptr: *mut u8, len: usize) {
    if ptr.is_null() || len == 0 {
        return;
    }
    if let Ok(layout) = Layout::from_size_align(len, 1) {
        unsafe { dealloc(ptr, layout) };
    }
}

/// Create a new incremental HTML streaming session (ABI v1 compatible).
#[unsafe(no_mangle)]
pub extern "C" fn fmd_wasm_session_new(
    preset: u8,
    security: u8,
    highlight: u8,
    mathml: u8,
) -> *mut WasmHtmlSession {
    let mut flags = 0u32;
    if highlight != 0 {
        flags |= FMD_FLAG_HIGHLIGHT;
    }
    if mathml != 0 {
        flags |= FMD_FLAG_MATHML;
    }
    fmd_wasm_session_new_ex(preset, security, flags)
}

/// Create a new incremental HTML streaming session with full `FMD_FLAG_*` bitflags.
#[unsafe(no_mangle)]
pub extern "C" fn fmd_wasm_session_new_ex(
    preset: u8,
    security: u8,
    flags: u32,
) -> *mut WasmHtmlSession {
    let (opts, html_opts) = make_options(preset, security, flags);

    #[allow(unused_mut)]
    let mut session = HtmlSession::with_html_options(opts, html_opts);
    #[cfg(feature = "highlight")]
    if (flags & FMD_FLAG_HIGHLIGHT) != 0 {
        session = session.with_highlighter(Box::new(fastmd_highlight::DefaultHighlighter::new()));
    }

    Box::into_raw(Box::new(WasmHtmlSession {
        session,
        wire_buf: Vec::with_capacity(4096),
    }))
}

/// Configure comma-separated allowlisted directive names on an open session (Issue #9.7).
///
/// # Safety
/// `sess` must be a valid pointer from `fmd_wasm_session_new*`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn fmd_wasm_session_set_directives(
    sess: *mut WasmHtmlSession,
    ptr: *const u8,
    len: usize,
) {
    if sess.is_null() {
        return;
    }
    let s = unsafe { &mut *sess };
    let csv = if ptr.is_null() || len == 0 {
        ""
    } else {
        core::str::from_utf8(unsafe { slice::from_raw_parts(ptr, len) }).unwrap_or("")
    };
    s.session.stream.engine.options.directives = parse_csv_directives(csv);
}

/// Configure `leading_whitespace_indent` on an open session (Issue #9.6).
///
/// # Safety
/// `sess` must be a valid pointer from `fmd_wasm_session_new*`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn fmd_wasm_session_set_leading_whitespace_indent(
    sess: *mut WasmHtmlSession,
    indent: u32,
) {
    if sess.is_null() {
        return;
    }
    let s = unsafe { &mut *sess };
    s.session.stream.engine.options.leading_whitespace_indent = indent as usize;
}

/// Return the UTF-8 byte offset where the current open top-level block began,
/// or `u32::MAX` (`0xFFFF_FFFF`) when no top-level block is open (Issue #8.3).
///
/// # Safety
/// `sess` must be a valid pointer from `fmd_wasm_session_new*`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn fmd_wasm_session_open_block_start(sess: *mut WasmHtmlSession) -> u32 {
    if sess.is_null() {
        return u32::MAX;
    }
    let s = unsafe { &*sess };
    s.session.open_block_start().unwrap_or(u32::MAX)
}

/// Push UTF-8 chunk bytes into the session; returns packed `(ptr | (len << 32))`
/// pointing to an `FMD1` binary wire buffer valid until the next push/finish/free.
///
/// # Safety
/// `sess` must be a valid pointer from `fmd_wasm_session_new*`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn fmd_wasm_session_push(
    sess: *mut WasmHtmlSession,
    ptr: *const u8,
    len: usize,
) -> u64 {
    if sess.is_null() {
        return 0;
    }
    let s = unsafe { &mut *sess };
    let input = if ptr.is_null() || len == 0 {
        &[]
    } else {
        unsafe { slice::from_raw_parts(ptr, len) }
    };
    let batch = s.session.push(input);
    encode_html_batch(&batch, &mut s.wire_buf);
    pack_ptr_len(s.wire_buf.as_ptr(), s.wire_buf.len())
}

/// Finalize session and return packed `(ptr | (len << 32))` to final `FMD1` wire buffer.
///
/// # Safety
/// `sess` must be a valid pointer from `fmd_wasm_session_new*`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn fmd_wasm_session_finish(sess: *mut WasmHtmlSession) -> u64 {
    if sess.is_null() {
        return 0;
    }
    let s = unsafe { &mut *sess };
    let batch = s.session.finish();
    encode_html_batch(&batch, &mut s.wire_buf);
    pack_ptr_len(s.wire_buf.as_ptr(), s.wire_buf.len())
}

/// Free a WASM session.
///
/// # Safety
/// `sess` must be null or a valid pointer from `fmd_wasm_session_new*` (called once).
#[unsafe(no_mangle)]
pub unsafe extern "C" fn fmd_wasm_session_free(sess: *mut WasmHtmlSession) {
    if !sess.is_null() {
        drop(unsafe { Box::from_raw(sess) });
    }
}

/// Configure comma-separated allowlisted directive names for static `fmd_wasm_render_html_*` calls.
/// Pass `len == 0` to clear.
///
/// # Safety
/// If `len > 0`, `ptr` must be valid for reads of `len` bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn fmd_wasm_set_static_directives(ptr: *const u8, len: usize) {
    let csv = if ptr.is_null() || len == 0 {
        ""
    } else {
        core::str::from_utf8(unsafe { slice::from_raw_parts(ptr, len) }).unwrap_or("")
    };
    state::set_directives(parse_csv_directives(csv));
}

/// Configure baseline `leading_whitespace_indent` for static `fmd_wasm_render_html_*` calls (Issue #11).
#[unsafe(no_mangle)]
pub extern "C" fn fmd_wasm_set_static_leading_whitespace_indent(indent: u32) {
    state::set_lw_indent(indent as usize);
}

/// Configure base UTF-8 byte `source_offset` added to `data-sourcepos` ranges for static `fmd_wasm_render_html_*` calls.
#[unsafe(no_mangle)]
pub extern "C" fn fmd_wasm_set_static_source_offset(offset: u32) {
    state::set_source_offset(offset);
}

/// One-shot static Markdown -> HTML render (ABI v1 compatible).
///
/// # Safety
/// If `len > 0`, `ptr` must be valid for reads of `len` bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn fmd_wasm_render_html(
    ptr: *const u8,
    len: usize,
    preset: u8,
    security: u8,
    highlight: u8,
    mathml: u8,
) -> u64 {
    let mut flags = FMD_FLAG_NO_BLOCK_IDS;
    if highlight != 0 {
        flags |= FMD_FLAG_HIGHLIGHT;
    }
    if mathml != 0 {
        flags |= FMD_FLAG_MATHML;
    }
    unsafe { fmd_wasm_render_html_ex(ptr, len, preset, security, flags) }
}

/// One-shot static Markdown -> HTML render returning an owned buffer (free with `fmd_dealloc`).
///
/// # Safety
/// If `len > 0`, `ptr` must be valid for reads of `len` bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn fmd_wasm_render_html_ex(
    ptr: *const u8,
    len: usize,
    preset: u8,
    security: u8,
    flags: u32,
) -> u64 {
    let input = if ptr.is_null() || len == 0 {
        ""
    } else {
        let bytes = unsafe { slice::from_raw_parts(ptr, len) };
        core::str::from_utf8(bytes).unwrap_or("")
    };
    let (mut opts, mut html_opts) = make_options(preset, security, flags);
    state::apply_static_config(&mut opts, &mut html_opts);
    // Static renders omit data-fmd-id unless explicitly requested
    html_opts.emit_block_ids = false;

    state::with_html_buf(|out| {
        render_to_html_into(input, &opts, &html_opts, out);
        let bytes = out.as_bytes();
        let out_ptr = fmd_alloc(bytes.len());
        if out_ptr.is_null() {
            return 0;
        }
        unsafe {
            core::ptr::copy_nonoverlapping(bytes.as_ptr(), out_ptr, bytes.len());
        }
        pack_ptr_len(out_ptr, bytes.len())
    })
}

/// Zero-alloc/zero-copy one-shot static Markdown -> HTML render writing directly into a
/// reusable internal `String` buffer (Issue #6.2).
///
/// Returns packed `(ptr | (len << 32))` pointing to UTF-8 HTML bytes valid until the next
/// `fmd_wasm_render_html_*` call. Do NOT pass the returned pointer to `fmd_dealloc`.
///
/// # Safety
/// If `len > 0`, `ptr` must be valid for reads of `len` bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn fmd_wasm_render_html_reuse(
    ptr: *const u8,
    len: usize,
    preset: u8,
    security: u8,
    flags: u32,
) -> u64 {
    let input = if ptr.is_null() || len == 0 {
        ""
    } else {
        let bytes = unsafe { slice::from_raw_parts(ptr, len) };
        core::str::from_utf8(bytes).unwrap_or("")
    };
    let (mut opts, mut html_opts) = make_options(preset, security, flags);
    state::apply_static_config(&mut opts, &mut html_opts);
    html_opts.emit_block_ids = false;

    state::with_html_buf(|out| {
        render_to_html_into(input, &opts, &html_opts, out);
        pack_ptr_len(out.as_ptr(), out.len())
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use fastmd_wire::WireReader;

    #[test]
    fn wasm_abi_session_and_ex_flags_roundtrip() {
        let flags = FMD_FLAG_HIGHLIGHT
            | FMD_FLAG_SOFT_BREAK_BR
            | FMD_FLAG_HEADING_IDS
            | FMD_FLAG_BLOCK_EXTERNAL_IMAGES
            | FMD_FLAG_GFM_FOOTNOTES
            | FMD_FLAG_SOURCE_POSITIONS;
        let sess = fmd_wasm_session_new_ex(2, 0, flags);
        assert!(!sess.is_null());
        let chunk = b"# Title\n\nA\nB";
        let packed = unsafe { fmd_wasm_session_push(sess, chunk.as_ptr(), chunk.len()) };
        let len = (packed >> 32) as usize;
        assert!(len >= 16);
        let open_start = unsafe { fmd_wasm_session_open_block_start(sess) };
        assert_eq!(open_start, 9, "open paragraph starts at byte offset 9");
        let fin = unsafe { fmd_wasm_session_finish(sess) };
        let fin_len = (fin >> 32) as usize;
        assert!(fin_len >= 16);
        assert_eq!(
            unsafe { fmd_wasm_session_open_block_start(sess) },
            u32::MAX,
            "finished session has no open block"
        );
        let _ = WireReader::parse(&[]);
        unsafe { fmd_wasm_session_free(sess) };

        // Reusable static render buffer (Issue #6.2)
        let doc = b"Hello **world**";
        let p1 = unsafe { fmd_wasm_render_html_reuse(doc.as_ptr(), doc.len(), 2, 0, FMD_FLAG_NO_BLOCK_IDS) };
        let len1 = (p1 >> 32) as usize;
        assert!(len1 > 0);
        let p2 = unsafe { fmd_wasm_render_html_reuse(doc.as_ptr(), doc.len(), 2, 0, FMD_FLAG_NO_BLOCK_IDS) };
        let len2 = (p2 >> 32) as usize;
        assert_eq!(len1, len2);
    }

    #[test]
    fn issue11_gfm_preset_enables_math_footnotes_tex_delims_tagfilter_and_static_lw_indent() {
        let render_reuse = |md: &str, preset: u8, security: u8, flags: u32| -> String {
            let packed = unsafe {
                fmd_wasm_render_html_reuse(md.as_ptr(), md.len(), preset, security, flags)
            };
            let len = (packed >> 32) as usize;
            assert!(len > 0);
            // Note: `pack_ptr_len` packs 32-bit WASM linear-memory addresses, so on 64-bit host tests
            // we read the exact rendered bytes from `STATIC_HTML_BUF` and assert length parity.
            let out = state::STATIC_HTML_BUF.with(|b| b.borrow().clone());
            assert_eq!(out.len(), len);
            out
        };

        // 1. Preset::Gfm (1) + FMD_FLAG_MATHML parses `$...$` math while keeping `\[foo\]` escaped
        let math_html = render_reuse(
            "$x^2$ and \\[foo\\]\n",
            1,
            2,
            FMD_FLAG_NO_BLOCK_IDS | FMD_FLAG_MATHML,
        );
        assert!(math_html.contains("<math "), "expected MathML on Preset::Gfm: {math_html}");
        assert!(
            math_html.contains("[foo]"),
            "expected escaped \\[foo\\] without FMD_FLAG_TEX_DELIMS: {math_html}"
        );

        // 2. Adding FMD_FLAG_TEX_DELIMS enables `\[...\]` / `\(...\)` independently
        let tex_html = render_reuse(
            "\\(y+1\\)\n",
            1,
            2,
            FMD_FLAG_NO_BLOCK_IDS | FMD_FLAG_MATHML | FMD_FLAG_TEX_DELIMS,
        );
        assert!(tex_html.contains("<math "), "expected MathML with FMD_FLAG_TEX_DELIMS: {tex_html}");

        // 3. Preset::Gfm (1) + FMD_FLAG_GFM_FOOTNOTES parses & collects footnotes
        let fn_html = render_reuse(
            "See [^a].\n\n[^a]: Footnote body.\n",
            1,
            2,
            FMD_FLAG_NO_BLOCK_IDS | FMD_FLAG_GFM_FOOTNOTES,
        );
        assert!(
            fn_html.contains("<section data-footnotes=\"\" class=\"footnotes\">"),
            "expected footnotes section on Preset::Gfm: {fn_html}"
        );

        // 4. FMD_FLAG_DISABLE_GFM_TAGFILTER leaves `<style>` unescaped under UnsafeRaw
        let filtered = render_reuse("<style>a{}</style>\n", 1, 2, FMD_FLAG_NO_BLOCK_IDS);
        assert!(filtered.contains("&lt;style>"), "default GFM should tagfilter: {filtered}");
        let unfiltered = render_reuse(
            "<style>a{}</style>\n",
            1,
            2,
            FMD_FLAG_NO_BLOCK_IDS | FMD_FLAG_DISABLE_GFM_TAGFILTER,
        );
        assert!(
            unfiltered.contains("<style>a{}</style>"),
            "FMD_FLAG_DISABLE_GFM_TAGFILTER should preserve raw tag: {unfiltered}"
        );

        // 5. Static `fmd_wasm_set_static_leading_whitespace_indent` baseline subtraction
        fmd_wasm_set_static_leading_whitespace_indent(1);
        let lw_html = render_reuse(
            "wide\n   continued\n",
            1,
            2,
            FMD_FLAG_NO_BLOCK_IDS | FMD_FLAG_LEADING_WHITESPACE,
        );
        fmd_wasm_set_static_leading_whitespace_indent(0);
        assert_eq!(
            lw_html,
            "<p>wide\n<span data-leading-whitespace=\"\">  </span>continued</p>\n"
        );

        // 6. Static `fmd_wasm_set_static_source_offset` shifts `data-sourcepos` on both fast path & multi-block
        fmd_wasm_set_static_source_offset(100);
        let sp_single = render_reuse(
            "See [a](https://x.dev).\n",
            1,
            2,
            FMD_FLAG_NO_BLOCK_IDS | FMD_FLAG_SOURCE_POSITIONS | FMD_FLAG_GFM_FOOTNOTES | FMD_FLAG_LEADING_WHITESPACE,
        );
        assert!(
            sp_single.contains("<a href=\"https://x.dev\" data-sourcepos=\"104-122\">a</a>"),
            "expected shifted single-paragraph link sourcepos: {sp_single}"
        );
        assert!(
            !sp_single.contains("<p data-sourcepos"),
            "scoped sourcepos must omit <p>: {sp_single}"
        );
        let sp_multi = render_reuse(
            "- item\n\n```rs\nfn f(){}\n```\n",
            1,
            2,
            FMD_FLAG_NO_BLOCK_IDS | FMD_FLAG_SOURCE_POSITIONS,
        );
        fmd_wasm_set_static_source_offset(0);
        assert!(
            sp_multi.contains("<li data-sourcepos=\"100-106\">"),
            "expected shifted li sourcepos: {sp_multi}"
        );
        assert!(
            sp_multi.contains("<pre data-sourcepos=\"108-126\">"),
            "expected shifted pre sourcepos: {sp_multi}"
        );
    }
}
