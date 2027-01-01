//! C ABI bindings for `fastmd` (ABI v1 + backward-compatible `*_ex` flag API).
//!
//! All streaming calls return a zero-copy `FmdSlice` pointing into the session's owned
//! `fastmd-wire` (`FMD1`) scratch buffer (valid until the next `push`, `finish`, or `free`).

use fastmd_core::{Extensions, ImagePolicy, Options, Preset, SecurityProfile};
use fastmd_html::{HtmlRenderOptions, HtmlSession, render_to_html_with_options};
use fastmd_term::{TermTheme, render_to_ansi};
use fastmd_wire::encode_html_batch;
use std::slice;

pub const FASTMD_ABI_VERSION: u32 = 1;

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

#[repr(C)]
#[derive(Copy, Clone, Debug)]
pub struct FmdSlice {
    pub ptr: *const u8,
    pub len: usize,
}

impl FmdSlice {
    const EMPTY: Self = Self {
        ptr: std::ptr::null(),
        len: 0,
    };
}

pub struct FmdHtmlSession {
    session: HtmlSession,
    wire_buf: Vec<u8>,
}

fn build_options(preset: u8, security: u8, flags: u32) -> (Options, HtmlRenderOptions) {
    let mut opts = match preset {
        0 => Options::from_preset(Preset::CommonMark),
        1 => Options::from_preset(Preset::Gfm),
        _ => Options::from_preset(Preset::Ai),
    };
    if preset == 1 {
        opts.extensions = Extensions::GFM;
    }
    opts.security = match security {
        0 => SecurityProfile::StrictAi,
        1 => SecurityProfile::StandardSafe,
        2 => SecurityProfile::UnsafeRaw,
        _ => opts.security,
    };
    if (flags & FMD_FLAG_BLOCK_EXTERNAL_IMAGES) != 0 {
        opts.image_policy = ImagePolicy::BlockExternal;
    }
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

#[unsafe(no_mangle)]
pub extern "C" fn fmd_abi_version() -> u32 {
    FASTMD_ABI_VERSION
}

/// Create a new incremental HTML streaming session (ABI v1 compatible).
#[unsafe(no_mangle)]
pub extern "C" fn fmd_html_session_new(
    preset: u8,
    security: u8,
    highlight: u8,
) -> *mut FmdHtmlSession {
    let flags = if highlight != 0 { FMD_FLAG_HIGHLIGHT } else { 0 };
    fmd_html_session_new_ex(preset, security, flags)
}

/// Create a new incremental HTML streaming session with full `FMD_FLAG_*` bitflags.
#[unsafe(no_mangle)]
pub extern "C" fn fmd_html_session_new_ex(
    preset: u8,
    security: u8,
    flags: u32,
) -> *mut FmdHtmlSession {
    let (opts, html_opts) = build_options(preset, security, flags);
    let mut session = HtmlSession::with_html_options(opts, html_opts);
    if (flags & FMD_FLAG_HIGHLIGHT) != 0 {
        session = session.with_highlighter(Box::new(fastmd_highlight::DefaultHighlighter::new()));
    }
    Box::into_raw(Box::new(FmdHtmlSession {
        session,
        wire_buf: Vec::with_capacity(4096),
    }))
}

/// Push raw UTF-8 chunk bytes into the session; returns a borrowed `FMD1` binary wire slice.
///
/// # Safety
/// `sess` must be a valid non-null pointer returned by `fmd_html_session_new*`.
/// If `len > 0`, `ptr` must be valid for reads of `len` bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn fmd_html_session_push(
    sess: *mut FmdHtmlSession,
    ptr: *const u8,
    len: usize,
) -> FmdSlice {
    if sess.is_null() {
        return FmdSlice::EMPTY;
    }
    let s = unsafe { &mut *sess };
    let input = if ptr.is_null() || len == 0 {
        &[]
    } else {
        unsafe { slice::from_raw_parts(ptr, len) }
    };
    let batch = s.session.push(input);
    encode_html_batch(&batch, &mut s.wire_buf);
    FmdSlice {
        ptr: s.wire_buf.as_ptr(),
        len: s.wire_buf.len(),
    }
}

/// Finalize the streaming session and return the final `FMD1` binary wire slice.
///
/// # Safety
/// `sess` must be a valid non-null pointer returned by `fmd_html_session_new*`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn fmd_html_session_finish(sess: *mut FmdHtmlSession) -> FmdSlice {
    if sess.is_null() {
        return FmdSlice::EMPTY;
    }
    let s = unsafe { &mut *sess };
    let batch = s.session.finish();
    encode_html_batch(&batch, &mut s.wire_buf);
    FmdSlice {
        ptr: s.wire_buf.as_ptr(),
        len: s.wire_buf.len(),
    }
}

/// Return the UTF-8 byte offset where the current open top-level block began,
/// or `u32::MAX` (`UINT32_MAX`) when no top-level block is open (Issue #8.3).
///
/// # Safety
/// `sess` must be a valid non-null pointer returned by `fmd_html_session_new*`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn fmd_html_session_open_block_start(sess: *mut FmdHtmlSession) -> u32 {
    if sess.is_null() {
        return u32::MAX;
    }
    let s = unsafe { &*sess };
    s.session.open_block_start().unwrap_or(u32::MAX)
}

/// Configure comma-separated allowlisted directive names on an open session (Issue #9.7).
///
/// # Safety
/// `sess` must be a valid non-null pointer returned by `fmd_html_session_new*`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn fmd_html_session_set_directives(
    sess: *mut FmdHtmlSession,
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
        std::str::from_utf8(unsafe { slice::from_raw_parts(ptr, len) }).unwrap_or("")
    };
    s.session.stream.engine.options.directives = csv
        .split(',')
        .map(str::trim)
        .filter(|d| !d.is_empty())
        .map(String::from)
        .collect();
}

/// Configure baseline `leading_whitespace_indent` on an open session (Issue #10/#11).
///
/// # Safety
/// `sess` must be a valid non-null pointer returned by `fmd_html_session_new*`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn fmd_html_session_set_leading_whitespace_indent(
    sess: *mut FmdHtmlSession,
    indent: u32,
) {
    if sess.is_null() {
        return;
    }
    let s = unsafe { &mut *sess };
    s.session.stream.engine.options.leading_whitespace_indent = indent as usize;
}

/// Free a session created by `fmd_html_session_new*`.
///
/// # Safety
/// `sess` must be null or a valid pointer returned by `fmd_html_session_new*` (called at most once).
#[unsafe(no_mangle)]
pub unsafe extern "C" fn fmd_html_session_free(sess: *mut FmdHtmlSession) {
    if !sess.is_null() {
        drop(unsafe { Box::from_raw(sess) });
    }
}

/// Owned UTF-8 byte buffer returned by one-shot renderers (free with `fmd_buffer_free`).
#[repr(C)]
pub struct FmdOwnedBuffer {
    pub ptr: *mut u8,
    pub len: usize,
    pub cap: usize,
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn fmd_render_html(
    ptr: *const u8,
    len: usize,
    preset: u8,
    security: u8,
) -> FmdOwnedBuffer {
    unsafe { fmd_render_html_ex(ptr, len, preset, security, FMD_FLAG_NO_BLOCK_IDS) }
}

/// One-shot Markdown -> HTML render with full `FMD_FLAG_*` bitflags (free with `fmd_buffer_free`).
#[unsafe(no_mangle)]
pub unsafe extern "C" fn fmd_render_html_ex(
    ptr: *const u8,
    len: usize,
    preset: u8,
    security: u8,
    flags: u32,
) -> FmdOwnedBuffer {
    let input = if ptr.is_null() || len == 0 {
        ""
    } else {
        let bytes = unsafe { slice::from_raw_parts(ptr, len) };
        std::str::from_utf8(bytes).unwrap_or("")
    };
    let (opts, mut html_opts) = build_options(preset, security, flags);
    html_opts.emit_block_ids = false;
    let mut out = render_to_html_with_options(input, &opts, &html_opts).into_bytes();
    let buf = FmdOwnedBuffer {
        ptr: out.as_mut_ptr(),
        len: out.len(),
        cap: out.capacity(),
    };
    std::mem::forget(out);
    buf
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn fmd_render_ansi(
    ptr: *const u8,
    len: usize,
    width: u32,
) -> FmdOwnedBuffer {
    let input = if ptr.is_null() || len == 0 {
        ""
    } else {
        let bytes = unsafe { slice::from_raw_parts(ptr, len) };
        std::str::from_utf8(bytes).unwrap_or("")
    };
    let opts = Options::from_preset(Preset::Ai);
    let mut out = render_to_ansi(input, &opts, width as usize, &TermTheme::dark()).into_bytes();
    let buf = FmdOwnedBuffer {
        ptr: out.as_mut_ptr(),
        len: out.len(),
        cap: out.capacity(),
    };
    std::mem::forget(out);
    buf
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn fmd_buffer_free(buf: FmdOwnedBuffer) {
    if !buf.ptr.is_null() && buf.cap > 0 {
        drop(unsafe { Vec::from_raw_parts(buf.ptr, buf.len, buf.cap) });
    }
}
