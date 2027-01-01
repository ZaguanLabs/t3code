//! Zero-allocation Security Profiles (`StrictAi`, `StandardSafe`, `UnsafeRaw`),
//! URL allowlisting, prompt-injection image exfiltration guardrails, and GFM tagfilter.

use crate::config::{ImagePolicy, SecurityProfile};
use alloc::string::String;

/// GFM §6.11 Disallowed Raw HTML tags (sorted lowercase).
static GFM_DISALLOWED_TAGS: &[&[u8]] = &[
    b"iframe",
    b"noembed",
    b"noframes",
    b"plaintext",
    b"script",
    b"style",
    b"textarea",
    b"title",
    b"xmp",
];

/// Safe HTML tags allowed under `SecurityProfile::StandardSafe` (sorted lowercase).
static STANDARD_SAFE_TAGS: &[&[u8]] = &[
    b"a",
    b"abbr",
    b"b",
    b"blockquote",
    b"br",
    b"caption",
    b"code",
    b"col",
    b"colgroup",
    b"dd",
    b"del",
    b"details",
    b"div",
    b"dl",
    b"dt",
    b"em",
    b"h1",
    b"h2",
    b"h3",
    b"h4",
    b"h5",
    b"h6",
    b"hr",
    b"i",
    b"img",
    b"ins",
    b"kbd",
    b"li",
    b"mark",
    b"ol",
    b"p",
    b"pre",
    b"q",
    b"rp",
    b"rt",
    b"ruby",
    b"s",
    b"samp",
    b"small",
    b"span",
    b"strong",
    b"sub",
    b"summary",
    b"sup",
    b"table",
    b"tbody",
    b"td",
    b"tfoot",
    b"th",
    b"thead",
    b"tr",
    b"u",
    b"ul",
    b"var",
    b"wbr",
];

#[inline]
fn is_in_sorted(tag: &[u8], list: &[&[u8]]) -> bool {
    if tag.is_empty() || tag.len() > 16 {
        return false;
    }
    let mut lower = [0u8; 16];
    for (i, &b) in tag.iter().enumerate() {
        lower[i] = b.to_ascii_lowercase();
    }
    list.binary_search(&&lower[..tag.len()]).is_ok()
}

/// Apply GFM §6.11 Disallowed Raw HTML filter: escapes the leading `<` of disallowed
/// open/closing tags to `&lt;`, leaving everything else untouched.
pub fn write_gfm_tagfiltered(raw_html: &str, out: &mut String) {
    let bytes = raw_html.as_bytes();
    let mut i = 0;
    let mut last_copy = 0;

    while i < bytes.len() {
        if bytes[i] == b'<' {
            let mut j = i + 1;
            if j < bytes.len() && bytes[j] == b'/' {
                j += 1;
            }
            let name_start = j;
            while j < bytes.len() && bytes[j].is_ascii_alphabetic() {
                j += 1;
            }
            let name = &bytes[name_start..j];
            let followed_ok = j >= bytes.len()
                || matches!(bytes[j], b' ' | b'\t' | b'\n' | b'\r' | b'>' | b'/');
            if !name.is_empty() && followed_ok && is_in_sorted(name, GFM_DISALLOWED_TAGS) {
                out.push_str(&raw_html[last_copy..i]);
                out.push_str("&lt;");
                i += 1;
                last_copy = i;
                continue;
            }
        }
        i += 1;
    }
    out.push_str(&raw_html[last_copy..]);
}

/// Check if a URL is permitted under the active `SecurityProfile`.
pub fn is_safe_url(url: &str, profile: SecurityProfile) -> bool {
    is_safe_url_with_options(url, profile, false)
}

/// Check if a URL is permitted under the active `SecurityProfile`, optionally allowing
/// Windows drive paths (`C:\...`) and UNC paths (`\\HOST\Share\...`) when `windows_paths` is true.
pub fn is_safe_url_with_options(url: &str, profile: SecurityProfile, windows_paths: bool) -> bool {
    if profile == SecurityProfile::UnsafeRaw {
        return true;
    }
    // Strip ASCII control characters and leading whitespace before checking scheme
    let trimmed = url.trim_start_matches(|c: char| c.is_ascii_whitespace() || c.is_ascii_control());
    if trimmed.is_empty() {
        return true;
    }
    // Relative paths, fragments, and query-only URLs are always safe
    if trimmed.starts_with('/') || trimmed.starts_with('#') || trimmed.starts_with('?') || trimmed.starts_with('.') {
        return true;
    }
    let bytes = trimmed.as_bytes();
    if windows_paths
        && ((bytes.len() >= 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && matches!(bytes[2], b'\\' | b'/'))
            || bytes.starts_with(b"\\\\"))
    {
        return true;
    }
    // Find scheme prefix before ':', '/', '?', '#'
    let mut colon_pos = None;
    for (idx, &b) in bytes.iter().enumerate() {
        match b {
            b':' => {
                colon_pos = Some(idx);
                break;
            }
            b'/' | b'?' | b'#' => return true, // relative path without scheme
            _ => {}
        }
    }
    let Some(cpos) = colon_pos else {
        return true; // relative path like `foo/bar`
    };

    // Extract normalized lowercase ASCII scheme (ignoring embedded control chars/tabs)
    let mut scheme = [0u8; 16];
    let mut slen = 0usize;
    for &b in &bytes[..cpos] {
        if b <= 0x20 {
            continue;
        }
        if slen >= scheme.len() {
            return false;
        }
        scheme[slen] = b.to_ascii_lowercase();
        slen += 1;
    }
    let s = &scheme[..slen];
    matches!(s, b"http" | b"https" | b"mailto" | b"tel")
}

/// Result of evaluating an image URL against `ImagePolicy` + `SecurityProfile`.
#[derive(Clone, Eq, PartialEq, Debug)]
pub enum ImageDecision {
    Allow(String),
    Block,
}

/// Enforce `SecurityProfile` + `ImagePolicy` (prompt-injection exfiltration guardrail).
pub fn evaluate_image_url(
    url: &str,
    profile: SecurityProfile,
    policy: &ImagePolicy,
) -> ImageDecision {
    evaluate_image_url_with_options(url, profile, policy, false)
}

/// Enforce `SecurityProfile` + `ImagePolicy`, optionally allowing Windows drive/UNC paths.
pub fn evaluate_image_url_with_options(
    url: &str,
    profile: SecurityProfile,
    policy: &ImagePolicy,
    windows_paths: bool,
) -> ImageDecision {
    if !is_safe_url_with_options(url, profile, windows_paths) {
        return ImageDecision::Block;
    }
    if profile == SecurityProfile::UnsafeRaw {
        return ImageDecision::Allow(String::from(url));
    }

    match policy {
        ImagePolicy::AllowAll => ImageDecision::Allow(String::from(url)),
        ImagePolicy::BlockExternal => {
            if is_external_url(url) {
                ImageDecision::Block
            } else {
                ImageDecision::Allow(String::from(url))
            }
        }
        ImagePolicy::Allowlist(domains) => {
            if !is_external_url(url) {
                return ImageDecision::Allow(String::from(url));
            }
            if let Some(host) = extract_url_host(url) {
                let allowed = domains.iter().any(|d| {
                    host.eq_ignore_ascii_case(d)
                        || (host.len() > d.len()
                            && host.as_bytes()[host.len() - d.len() - 1] == b'.'
                            && host[host.len() - d.len()..].eq_ignore_ascii_case(d))
                });
                if allowed {
                    return ImageDecision::Allow(String::from(url));
                }
            }
            ImageDecision::Block
        }
        ImagePolicy::Proxy(template) => {
            if !is_external_url(url) {
                return ImageDecision::Allow(String::from(url));
            }
            let mut encoded = String::with_capacity(url.len() + 16);
            for b in url.bytes() {
                if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
                    encoded.push(b as char);
                } else {
                    const HEX: &[u8; 16] = b"0123456789ABCDEF";
                    encoded.push('%');
                    encoded.push(HEX[(b >> 4) as usize] as char);
                    encoded.push(HEX[(b & 0x0F) as usize] as char);
                }
            }
            if template.contains("{url}") {
                ImageDecision::Allow(template.replace("{url}", &encoded))
            } else {
                let mut out = template.clone();
                out.push_str(&encoded);
                ImageDecision::Allow(out)
            }
        }
    }
}

fn is_external_url(url: &str) -> bool {
    let t = url.trim_start();
    t.starts_with("//")
        || t.len() >= 7 && t[..7].eq_ignore_ascii_case("http://")
        || t.len() >= 8 && t[..8].eq_ignore_ascii_case("https://")
}

fn extract_url_host(url: &str) -> Option<&str> {
    let t = url.trim_start();
    let after_scheme = if let Some(rest) = t.strip_prefix("//") {
        rest
    } else if let Some(idx) = t.find("://") {
        &t[idx + 3..]
    } else {
        return None;
    };
    let host_port = after_scheme
        .split(['/', '?', '#'])
        .next()
        .unwrap_or("");
    let host = host_port.rsplit('@').next().unwrap_or(host_port);
    let host = host.split(':').next().unwrap_or(host);
    if host.is_empty() {
        None
    } else {
        Some(host)
    }
}

/// Sanitize raw HTML string according to `SecurityProfile` and `disallowed_raw_html` GFM flag.
pub fn write_sanitized_raw_html(
    raw_html: &str,
    profile: SecurityProfile,
    gfm_tagfilter: bool,
    out: &mut String,
) {
    match profile {
        SecurityProfile::UnsafeRaw => {
            if gfm_tagfilter {
                write_gfm_tagfiltered(raw_html, out);
            } else {
                out.push_str(raw_html);
            }
        }
        SecurityProfile::StrictAi => {
            // StrictAi: escape raw HTML completely so LLM/RAG raw HTML cannot inject DOM/JS
            escape_html_text(raw_html, out);
        }
        SecurityProfile::StandardSafe => {
            // Allow safe tags without event handlers (`on*`) or `javascript:` attrs; escape others
            if is_safe_standard_html_tag(raw_html) {
                out.push_str(raw_html);
            } else {
                escape_html_text(raw_html, out);
            }
        }
    }
}

fn is_safe_standard_html_tag(raw: &str) -> bool {
    let t = raw.trim();
    let bytes = t.as_bytes();
    if bytes.len() < 3 || bytes[0] != b'<' || bytes[bytes.len() - 1] != b'>' {
        return false;
    }
    let mut j = 1;
    if bytes[j] == b'/' {
        j += 1;
    }
    let start = j;
    while j < bytes.len() && bytes[j].is_ascii_alphanumeric() {
        j += 1;
    }
    if !is_in_sorted(&bytes[start..j], STANDARD_SAFE_TAGS) {
        return false;
    }
    // Reject any `on...=` event handler, `javascript:`, `vbscript:`, or `style=` attribute
    let attrs = &t[j..bytes.len() - 1];
    let lower = attrs.to_ascii_lowercase();
    if lower.contains("javascript:")
        || lower.contains("vbscript:")
        || lower.contains("data:")
        || lower.contains("style=")
        || has_on_event_attr(&lower)
    {
        return false;
    }
    true
}

fn has_on_event_attr(lower_attrs: &str) -> bool {
    let bytes = lower_attrs.as_bytes();
    for i in 0..bytes.len().saturating_sub(3) {
        if bytes[i] == b'o'
            && bytes[i + 1] == b'n'
            && bytes[i + 2].is_ascii_alphabetic()
            && (i == 0 || bytes[i - 1].is_ascii_whitespace())
        {
            return true;
        }
    }
    false
}

/// SIMD-accelerated HTML text escaping (`&`, `<`, `>`, `"`).
#[inline]
pub fn escape_html_text(input: &str, out: &mut String) {
    let bytes = input.as_bytes();
    let mut pos = 0;
    while pos < bytes.len() {
        match crate::simd::find_html_escape(&bytes[pos..]) {
            Some(rel) => {
                let hit = pos + rel;
                out.push_str(&input[pos..hit]);
                match bytes[hit] {
                    b'&' => out.push_str("&amp;"),
                    b'<' => out.push_str("&lt;"),
                    b'>' => out.push_str("&gt;"),
                    b'"' => out.push_str("&quot;"),
                    _ => unreachable!(),
                }
                pos = hit + 1;
            }
            None => {
                out.push_str(&input[pos..]);
                break;
            }
        }
    }
}
