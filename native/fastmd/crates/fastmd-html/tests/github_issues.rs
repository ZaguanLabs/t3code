//! Comprehensive regression test suite covering GitHub Issues #1–#9.
//! Verifies every exact reproduction case, edge case, O(N) scaling bound,
//! and static vs incremental streaming parity.

use fastmd_core::{BlockKind, Options, Preset, SecurityProfile};
use fastmd_html::{
    HtmlPatchOpKind, HtmlRenderOptions, HtmlSession, render_to_html, render_to_html_into,
    render_to_html_with_options,
};
use std::time::Instant;

// ============================================================================
// Issue #1: GFM table splitting across code spans, inline math, and links
// ============================================================================

#[test]
fn issue1_gfm_table_pipes_in_code_math_and_links() {
    let opts = Options::from_preset(Preset::Ai);
    let md = "\
| a | b |
| --- | --- |
| `x | y` | **2** |

| m |
| --- |
| $a|b$ |

| l | c | t |
| --- | --- | --- |
| [a](https://example.com/$x) | `$x` | y$ |
";
    let html = render_to_html(md, &opts);
    assert!(
        html.contains("<td><code>x | y</code></td>\n<td><strong>2</strong></td>"),
        "code span pipe split cell or dropped trailing column: {html}"
    );
    assert!(
        html.contains("<td><span class=\"fastmd-math\" data-math-style=\"inline\">a|b</span></td>"),
        "inline math pipe split cell: {html}"
    );
    assert!(
        html.contains("<td><a href=\"https://example.com/$x\">a</a></td>\n<td><code>$x</code></td>\n<td>y$</td>"),
        "dollar inside link destination paired across columns: {html}"
    );
}

// ============================================================================
// Issue #2: Inline math false positives & O(N) anti-DoS on unclosed delimiters
// ============================================================================

#[test]
fn issue2_inline_math_false_positives_and_linear_scaling() {
    let opts = Options::from_preset(Preset::Ai);

    let md = "Set $HOME,$PATH and $FOO to `$BAR`.\n\nPay $5 for [page.ts](src/(app)/$id/page.ts).\n";
    let html = render_to_html(md, &opts);
    assert_eq!(
        html,
        "<p>Set $HOME,$PATH and $FOO to <code>$BAR</code>.</p>\n<p>Pay $5 for <a href=\"src/(app)/$id/page.ts\">page.ts</a>.</p>\n"
    );

    // Valid math must still work cleanly!
    let valid_math = render_to_html("Compute $a + b = c$ and \\(x^2\\) and $$y = 1$$.", &opts);
    assert!(valid_math.contains("data-math-style=\"inline\">a + b = c</span>"));
    assert!(valid_math.contains("data-math-style=\"inline\">x^2</span>"));
    assert!(valid_math.contains("data-math-style=\"display\">y = 1</span>"));

    // O(N) scaling check on 8,000 unclosed `\(i`, `\[i`, `$$i`, `$i` tokens in a single paragraph
    for pat in ["\\(i ", "\\[i ", "$$i ", "$i "] {
        let evil = pat.repeat(8_000);
        let t0 = Instant::now();
        let out = render_to_html(&evil, &opts);
        let elapsed_ms = t0.elapsed().as_millis();
        assert!(!out.is_empty());
        assert!(
            elapsed_ms < 250,
            "unclosed pattern {pat:?} took {elapsed_ms} ms (quadratic regression!)"
        );
    }
}

// ============================================================================
// Issue #3: Footnotes interrupting refdefs/paragraphs, case-insensitive lookup,
//           and GFM `<section data-footnotes>` (static + streaming)
// ============================================================================

#[test]
fn issue3_footnotes_interrupt_case_insensitive_and_gfm_section() {
    let opts = Options::from_preset(Preset::Ai);
    let md = "\
[docs]: https://example.com
[^a]: Details.

See [^a], [^A], and [docs].

See [^Note].

[^note]: Case-insensitive note.
[^unused]: Should be skipped in GFM section.
";

    // Default (legacy inline) mode: ref-def + footnote def + case-insensitive lookup
    let legacy = render_to_html(md, &opts);
    assert!(
        legacy.contains("<a href=\"https://example.com\">docs</a>"),
        "refdef before footnote def was lost: {legacy}"
    );
    assert!(
        !legacy.contains("<a href=\"Details.\">"),
        "footnote def was misparsed as link refdef: {legacy}"
    );
    assert!(
        legacy.contains("<sup class=\"fastmd-footnote-ref\"><a href=\"#fn-Note\">Note</a></sup>"),
        "case-insensitive [^Note] failed to resolve: {legacy}"
    );

    // GFM footnotes mode (static)
    let mut h_opts = HtmlRenderOptions::default();
    h_opts.gfm_footnotes = true;
    let gfm_html = render_to_html_with_options(md, &opts, &h_opts);
    assert!(gfm_html.contains("href=\"#fn-1\" id=\"fnref-1\" data-footnote-ref=\"\">1</a>"));
    assert!(gfm_html.contains("href=\"#fn-1\" id=\"fnref-1-2\" data-footnote-ref=\"\">1</a>"));
    assert!(gfm_html.contains("href=\"#fn-2\" id=\"fnref-2\" data-footnote-ref=\"\">2</a>"));
    assert!(gfm_html.contains("<section data-footnotes=\"\" class=\"footnotes\">"));
    assert!(gfm_html.contains("<li id=\"fn-1\">\n<p>Details."));
    assert!(gfm_html.contains("href=\"#fnref-1\""));
    assert!(gfm_html.contains("href=\"#fnref-1-2\""));
    assert!(gfm_html.contains("↩<sup>2</sup>"));
    assert!(gfm_html.contains("<li id=\"fn-2\">\n<p>Case-insensitive note."));
    assert!(
        !gfm_html.contains("Should be skipped"),
        "uncited footnote must be omitted: {gfm_html}"
    );

    // GFM footnotes mode (streaming with arbitrary chunk splits!)
    let mut sess_h = h_opts.clone();
    sess_h.emit_block_ids = true;
    let mut sess = HtmlSession::with_html_options(opts.clone(), sess_h);
    let mut saw_footnotes_section = false;
    for chunk in md.as_bytes().chunks(7) {
        let _ = sess.push(chunk);
    }
    let fin = sess.finish();
    for op in &fin.ops {
        if fin.html_for(op).contains("data-footnotes=\"\"") {
            saw_footnotes_section = true;
        }
    }
    assert!(
        saw_footnotes_section,
        "streaming HtmlSession::finish() must emit <section data-footnotes>"
    );
    assert_eq!(
        sess.render_full_html()
            .replace(" data-fmd-id=\"1\"", "")
            .replace(" data-fmd-id=\"2\"", "")
            .replace(" data-fmd-id=\"3\"", "")
            .replace(" data-fmd-id=\"4\"", ""),
        gfm_html
    );
}

// ============================================================================
// Issue #4: GFM extended autolinks with `*`/`~` and email `+` separator
// ============================================================================

#[test]
fn issue4_gfm_extended_autolinks_emphasis_and_email_plus() {
    let opts = Options::from_preset(Preset::Ai);
    let md = "\
https://example.com/**(beta)** and https://example.com/foo*bar*baz

ops@example.com+admin@example.com
";
    let html = render_to_html(md, &opts);
    assert_eq!(
        html,
        "<p><a href=\"https://example.com/**(beta)\">https://example.com/**(beta)</a>** and <a href=\"https://example.com/foo*bar*baz\">https://example.com/foo*bar*baz</a></p>\n\
<p><a href=\"mailto:ops@example.com\">ops@example.com</a>+<a href=\"mailto:admin@example.com\">admin@example.com</a></p>\n"
    );
}

// ============================================================================
// Issue #5: Block math `\[` trailing text, `require_closed_math`, `math_fences`
// ============================================================================

#[test]
fn issue5_block_math_bracket_unclosed_and_math_fences() {
    let mut opts = Options::from_preset(Preset::Ai);
    opts.require_closed_math = true;
    let mut h_opts = HtmlRenderOptions::default();
    h_opts.render_mathml = true;
    h_opts.math_fences = true;

    let md = "\
\\[Note] Identity
=

```math
x^2
```

```math
unclosed_fence

$$
\\frac{a}{b}
";
    // Test 1: `\[Note] Identity\n=` parses as Setext <h1>, NOT unclosed MathBlock!
    let doc1 = "\\[Note] Identity\n=\n\n```math\nx^2\n```\n\n$$\n\\frac{a}{b}\n";
    let html1 = render_to_html_with_options(doc1, &opts, &h_opts);
    assert!(
        html1.contains("<h1>[Note] Identity</h1>"),
        "expected setext h1, got: {html1}"
    );
    assert!(
        html1.contains("<math display=\"block\" xmlns=\"http://www.w3.org/1998/Math/MathML\">")
            && html1.contains("<msup><mi>x</mi><mn>2</mn></msup>"),
        "closed ```math fence should render as display MathML: {html1}"
    );
    assert!(
        html1.contains("<p>$$\n\\frac{a}{b}</p>"),
        "unclosed $$ under require_closed_math should fall back to paragraph: {html1}"
    );

    // Test 2: Unclosed ```math fence stays as code block
    let unclosed_fence = "```math\nx^2\n";
    let html2 = render_to_html_with_options(unclosed_fence, &opts, &h_opts);
    assert!(
        html2.contains("<pre><code class=\"language-math\">"),
        "unclosed ```math fence should stay code block: {html2}"
    );
    let _ = md;
}

// ============================================================================
// Issue #6: Static `render_to_html_into` buffer reuse & single-paragraph fast path
// ============================================================================

#[test]
fn issue6_render_to_html_into_reuse_and_fast_path() {
    let opts = Options::from_preset(Preset::Ai);
    let h_opts = HtmlRenderOptions::default();
    let mut buf = String::with_capacity(256);

    render_to_html_into("Hello **fastmd** world!\n", &opts, &h_opts, &mut buf);
    assert_eq!(buf, "<p>Hello <strong>fastmd</strong> world!</p>\n");

    let cap_before = buf.capacity();
    render_to_html_into("Second short reply.", &opts, &h_opts, &mut buf);
    assert_eq!(buf, "<p>Second short reply.</p>\n");
    assert_eq!(buf.capacity(), cap_before, "buffer should be reused without realloc");
}

// ============================================================================
// Issue #7: fastmd-math C0 control bytes, `\text{ ... }` spacing, `aria-label`
// ============================================================================

#[test]
fn issue7_mathml_control_bytes_mtext_spacing_and_aria_label() {
    let opts = Options::from_preset(Preset::Ai);
    let mut h_opts = HtmlRenderOptions::default();
    h_opts.render_mathml = true;
    h_opts.mathml_aria_label = true;

    let md = "$x^2 \\text{ for } n$\n\n$a\x1bb + c$\n";
    let html = render_to_html_with_options(md, &opts, &h_opts);
    assert!(
        html.contains("<mtext style=\"white-space:pre\"> for </mtext>"),
        "expected white-space:pre on edge-spaced mtext: {html}"
    );
    assert!(
        !html.contains('\x1b'),
        "C0 ESC control byte leaked into MathML: {html:?}"
    );
    assert!(
        html.contains("role=\"img\" aria-label=\"x^2 \\text{ for } n\""),
        "missing role/aria-label on <math>: {html}"
    );
}

// ============================================================================
// Issue #8: Partial-line previews for headings/lists/quotes/fences/containers
//           and `open_block_start()` byte offset accessor
// ============================================================================

#[test]
fn issue8_partial_line_previews_and_open_block_start() {
    let opts = Options::from_preset(Preset::Ai);

    // 1. Document tip mid-line starters must NOT flash as `<p>`!
    for (partial, expected_tag, expected_kind) in [
        ("# Title", "<h1 ", BlockKind::Heading),
        ("- item", "<ul ", BlockKind::List),
        ("> quote", "<blockquote ", BlockKind::BlockQuote),
        ("```ts", "<pre ", BlockKind::FencedCode),
    ] {
        let mut sess = HtmlSession::new(opts.clone());
        let batch = sess.push_str(partial);
        assert_eq!(sess.open_block_start(), Some(0));
        let op = batch
            .ops
            .iter()
            .find(|o| o.kind == HtmlPatchOpKind::AppendBlock)
            .expect("expected AppendBlock preview");
        assert_eq!(op.block_kind, expected_kind, "wrong BlockKind for {partial:?}");
        let html = batch.html_for(op);
        assert!(
            html.starts_with(expected_tag),
            "expected {expected_tag} preview for {partial:?}, got: {html}"
        );
        assert!(
            !html.starts_with("<p ") && !html.starts_with("<p>"),
            "flashed as <p> for {partial:?}: {html}"
        );
    }

    // 2. Open container partial-line preview (List, BlockQuote, Table) & open_block_start()
    let mut sess = HtmlSession::new(opts.clone());
    let _ = sess.push_str("# Header\n\n");
    assert_eq!(sess.open_block_start(), None, "header sealed; no open block");

    let _ = sess.push_str("- first\n");
    assert_eq!(sess.open_block_start(), Some(10), "open list starts at byte 10");

    let b_mid = sess.push_str("- second_in_progress");
    assert_eq!(sess.open_block_start(), Some(10), "list still starts at byte 10");
    let preview_html = b_mid
        .ops
        .iter()
        .find(|o| o.kind == HtmlPatchOpKind::ReplaceBlock)
        .map(|o| b_mid.html_for(o))
        .unwrap_or("");
    assert!(
        preview_html.contains("second_in_progress"),
        "missing live partial line inside open List: {preview_html}"
    );

    // CommonMark §5.2: a single blank line keeps the List open for loose-list continuation
    let _ = sess.push_str("\n\n");
    assert_eq!(sess.open_block_start(), Some(10), "loose list still open after blank line");

    // A non-list sealed block (ATX heading) closes the list and leaves no open block
    let _ = sess.push_str("# Done\n");
    assert_eq!(sess.open_block_start(), None, "list closed and heading sealed");

    // Open BlockQuote partial-line preview
    let _ = sess.push_str("> line 1\n");
    let b_q = sess.push_str("> line 2_partial");
    let q_html = b_q
        .ops
        .iter()
        .find(|o| o.kind == HtmlPatchOpKind::ReplaceBlock)
        .map(|o| b_q.html_for(o))
        .unwrap_or("");
    assert!(
        q_html.contains("line 2_partial"),
        "missing live partial line inside open BlockQuote: {q_html}"
    );

    let _ = sess.finish();
    assert_eq!(sess.open_block_start(), None);
}

// ============================================================================
// Issue #9: All 10 opt-in parser & HTML features for AI IDE / chat apps
// ============================================================================

#[test]
fn issue9_opt_in_ai_ide_options() {
    // 1. source_positions: UTF-8 byte ranges on blocks & inline elements
    {
        let mut opts = Options::from_preset(Preset::Ai);
        opts.source_positions = true;
        let mut h_opts = HtmlRenderOptions::default();
        h_opts.source_positions = true;
        h_opts.render_mathml = true;

        let md = "See [link](https://x.dev) and ![alt](img.png) and $x^2$.\n\n- item\n\n```rs\nfn a(){}\n```\n";
        let html = render_to_html_with_options(md, &opts, &h_opts);
        let link_start = md.find("[link]").unwrap();
        let link_end = link_start + "[link](https://x.dev)".len();
        assert!(
            html.contains(&format!("data-sourcepos=\"{link_start}-{link_end}\"")),
            "missing exact link sourcepos: {html}"
        );
        let img_start = md.find("![alt]").unwrap();
        let img_end = img_start + "![alt](img.png)".len();
        assert!(
            html.contains(&format!("data-sourcepos=\"{img_start}-{img_end}\"")),
            "missing exact img sourcepos: {html}"
        );
        let math_start = md.find("$x^2$").unwrap();
        let math_end = math_start + "$x^2$".len();
        assert!(
            html.contains(&format!("data-sourcepos=\"{math_start}-{math_end}\"")),
            "missing exact math sourcepos: {html}"
        );
        let li_start = md.find("- item").unwrap();
        let li_end = li_start + "- item".len();
        assert!(
            html.contains(&format!("<li data-sourcepos=\"{li_start}-{li_end}\">")),
            "missing exact li sourcepos: {html}"
        );
        let pre_start = md.find("```rs").unwrap();
        let pre_end = md.rfind("```").unwrap() + 3;
        assert!(
            html.contains(&format!("<pre data-sourcepos=\"{pre_start}-{pre_end}\">")),
            "missing exact pre sourcepos: {html}"
        );
    }

    // 2. cjk_friendly: emphasis & strikethrough next to CJK punctuation
    {
        let mut opts = Options::from_preset(Preset::Ai);
        opts.cjk_friendly = true;
        let html = render_to_html("**已返回总部工作。**据美联社报道 ~~已删除。~~后续", &opts);
        assert_eq!(
            html,
            "<p><strong>已返回总部工作。</strong>据美联社报道 <del>已删除。</del>后续</p>\n"
        );
    }

    // 3. single_tilde_strikethrough: false preserves `~/a and ~/b` while keeping `~~del~~`
    {
        let mut opts = Options::from_preset(Preset::Ai);
        opts.single_tilde_strikethrough = false;
        let html = render_to_html("Check ~/a and ~/b plus ~~removed~~.", &opts);
        assert_eq!(
            html,
            "<p>Check ~/a and ~/b plus <del>removed</del>.</p>\n"
        );
    }

    // 4. windows_paths: drive paths, UNC destinations, `[C:\work\[id&#93;\page.tsx](url)`, bare `%`
    {
        let mut opts = Options::from_preset(Preset::Ai);
        opts.windows_paths = true;
        let md = "\
Open C:\\Users\\me\\.t3\\shot.png and ![shot](C:\\Users\\me\\.t3\\shot.png).

UNC ![d](<\\\\HOST\\Share\\d.png>) and [C:\\work\\[id&#93;\\page.tsx](notes%5C100%.md).
";
        let html = render_to_html(md, &opts);
        assert!(
            html.contains("Open C:\\Users\\me\\.t3\\shot.png"),
            "prose backslash before `.t3` was lost: {html}"
        );
        assert!(
            html.contains("src=\"C:%5CUsers%5Cme%5C.t3%5Cshot.png\""),
            "drive destination lost backslash: {html}"
        );
        assert!(
            html.contains("src=\"%5C%5CHOST%5CShare%5Cd.png\""),
            "UNC destination lost leading backslash: {html}"
        );
        assert!(
            html.contains("<a href=\"notes%5C100%.md\">C:\\work\\[id]\\page.tsx</a>"),
            "escaped bracket Windows link or bare % failed: {html}"
        );
    }

    // 5. autolink_boundaries: CJK/Arabic punctuation, IPv6 `[::1]`, trailing `_`/`~`
    {
        let mut opts = Options::from_preset(Preset::Ai);
        opts.autolink_boundaries = true;
        let md = "访问https://x.dev/a。 和 https://x.dev/a، 和 http://[::1]:5173/ 和 https://x.dev/foo_ 和 _https://x.dev/bar_";
        let html = render_to_html(md, &opts);
        assert!(html.contains("<a href=\"https://x.dev/a\">https://x.dev/a</a>。"), "{html}");
        assert!(html.contains("<a href=\"https://x.dev/a\">https://x.dev/a</a>،"), "{html}");
        assert!(html.contains("<a href=\"http://[::1]:5173/\">http://[::1]:5173/</a>"), "{html}");
        assert!(html.contains("<a href=\"https://x.dev/foo_\">https://x.dev/foo_</a>"), "{html}");
        assert!(html.contains("<em><a href=\"https://x.dev/bar\">https://x.dev/bar</a></em>"), "{html}");
    }

    // 6. leading_whitespace + leading_whitespace_indent (default 0 baseline)
    {
        let mut opts = Options::from_preset(Preset::Ai);
        opts.leading_whitespace = true;
        assert_eq!(opts.leading_whitespace_indent, 0);
        let html = render_to_html("  hello\n   world\n", &opts);
        assert_eq!(
            html,
            "<p><span data-leading-whitespace=\"\">  </span>hello\n<span data-leading-whitespace=\"\">   </span>world</p>\n"
        );
    }

    // 7. directives: allowlisted text `:name[label]{attrs}` and leaf `::name[label]{attrs}`
    {
        let mut opts = Options::from_preset(Preset::Ai);
        opts.directives = vec!["cite".into(), "artifact".into()];
        let md = "Fact :cite[Source 1]{id=\"s1\" .badge} and :ignored[x].\n\n::artifact[Plan]{kind=\"doc\" #p1}\n";
        let html = render_to_html(md, &opts);
        assert!(
            html.contains("<span data-directive=\"cite\" data-attributes=\"{&quot;id&quot;:&quot;s1&quot;,&quot;class&quot;:&quot;badge&quot;}\">Source 1</span>"),
            "text directive mismatch: {html}"
        );
        assert!(
            html.contains(":ignored[x]"),
            "non-allowlisted directive should remain literal: {html}"
        );
        assert!(
            html.contains("<div data-directive=\"artifact\" data-attributes=\"{&quot;kind&quot;:&quot;doc&quot;,&quot;id&quot;:&quot;p1&quot;}\">Plan</div>"),
            "leaf directive mismatch: {html}"
        );
    }

    // 8. code_meta: `data-meta="..."` on `<code>`
    {
        let opts = Options::from_preset(Preset::Ai);
        let mut h_opts = HtmlRenderOptions::default();
        h_opts.code_meta = true;
        let html = render_to_html_with_options("```ts title=\"a.ts\"\nconst x = 1;\n```\n", &opts, &h_opts);
        assert!(
            html.contains("<code class=\"language-ts\" data-meta=\"title=&quot;a.ts&quot;\">"),
            "code_meta missing: {html}"
        );
    }

    // 9. escape_html & skip_html independent of SecurityProfile URL filtering
    {
        let mut opts = Options::from_preset(Preset::Ai);
        opts.security = SecurityProfile::UnsafeRaw;
        let md = "<div>raw</div>\n\nHi <b>bold</b>!\n";

        let mut esc_opts = HtmlRenderOptions::default();
        esc_opts.escape_html = true;
        let escaped = render_to_html_with_options(md, &opts, &esc_opts);
        assert!(escaped.contains("&lt;div&gt;raw&lt;/div&gt;"), "{escaped}");
        assert!(escaped.contains("Hi &lt;b&gt;bold&lt;/b&gt;!"), "{escaped}");

        let mut skip_opts = HtmlRenderOptions::default();
        skip_opts.skip_html = true;
        let skipped = render_to_html_with_options(md, &opts, &skip_opts);
        assert_eq!(skipped, "<p>Hi bold!</p>\n");
    }

    // 10. Preserve extra spaces after GFM task-list `[X]` markers
    {
        let opts = Options::from_preset(Preset::Gfm);
        let html = render_to_html("- [X]   spaced\n- [ ] normal\n", &opts);
        assert_eq!(
            html,
            "<ul>\n<li><input checked=\"\" disabled=\"\" type=\"checkbox\">   spaced</li>\n<li><input disabled=\"\" type=\"checkbox\"> normal</li>\n</ul>\n"
        );
    }
}

// ============================================================================
// Issue #10: leading_whitespace_indent subtracts baseline indent instead of capping
// ============================================================================

#[test]
fn issue10_leading_whitespace_baseline_subtraction() {
    // 1. Continuation lines with >= 4 spaces are preserved in full when baseline is 0
    let mut opts = Options::from_preset(Preset::Ai);
    opts.leading_whitespace = true;
    assert_eq!(opts.leading_whitespace_indent, 0);
    let html1 = render_to_html("hello\n      world\n", &opts);
    assert_eq!(
        html1,
        "<p>hello\n<span data-leading-whitespace=\"\">      </span>world</p>\n"
    );

    // 2. Non-zero baseline subtracts from each line's indent (e.g. 3 - 1 = 2 spaces)
    opts.leading_whitespace_indent = 1;
    let html2 = render_to_html("wide\n   continued\n", &opts);
    assert_eq!(
        html2,
        "<p>wide\n<span data-leading-whitespace=\"\">  </span>continued</p>\n"
    );

    // 3. New paragraph line at indent 4 with baseline 1 does not turn into IndentedCode (threshold = 5)
    let html3 = render_to_html("    four_spaces\n", &opts);
    assert_eq!(
        html3,
        "<p><span data-leading-whitespace=\"\">   </span>four_spaces</p>\n"
    );
    let html4 = render_to_html("     five_spaces\n", &opts);
    assert!(
        html4.starts_with("<pre><code>"),
        "indent >= 4 + baseline should open IndentedCode: {html4}"
    );
}

// ============================================================================
// Issue #12: Inline math dollar scanner route params (.$id) & enclosing links
// ============================================================================

#[test]
fn issue12_inline_math_dot_route_params_and_enclosing_links() {
    let opts = Options::from_preset(Preset::Ai);

    // 1. Price followed by dot-prefixed route parameter (`$id`)
    let md1 = "Pay $5 for [\\_app.$id.tsx](/repo/_app.%24id.tsx).\n";
    let html1 = render_to_html(md1, &opts);
    assert_eq!(
        html1,
        "<p>Pay $5 for <a href=\"/repo/_app.%24id.tsx\">_app.$id.tsx</a>.</p>\n"
    );

    // 2. Route parameter inside link label followed by linked math formula and $[a,b](x)$
    let md2 = "Pay $5 for [$org-$repo.ts](/r/$org-$repo.ts), then see [$[0,1)$](/r/$id.ts) and $[a,b](x)$.\n";
    let html2 = render_to_html(md2, &opts);
    assert_eq!(
        html2,
        "<p>Pay $5 for <a href=\"/r/$org-$repo.ts\">$org-$repo.ts</a>, then see <a href=\"/r/$id.ts\"><span class=\"fastmd-math\" data-math-style=\"inline\">[0,1)</span></a> and <span class=\"fastmd-math\" data-math-style=\"inline\">[a,b](x)</span>.</p>\n"
    );

    // 3. Price followed directly by `[$[0,1)$](url)`
    let md3 = "Pay $5, then see [$[0,1)$](https://example.com).\n";
    let html3 = render_to_html(md3, &opts);
    assert_eq!(
        html3,
        "<p>Pay $5, then see <a href=\"https://example.com\"><span class=\"fastmd-math\" data-math-style=\"inline\">[0,1)</span></a>.</p>\n"
    );
}

// ============================================================================
// Issue #13: Nested/indented blocks record source_start at their own marker offset
// ============================================================================

#[test]
fn issue13_nested_block_source_positions() {
    let mut opts = Options::from_preset(Preset::Ai);
    opts.source_positions = true;
    opts.directives = vec!["artifact-template".into()];
    let mut h_opts = HtmlRenderOptions::default();
    h_opts.source_positions = true;

    // 1. Fenced code block inside blockquote
    let md1 = "> ```bash\n> echo quote\n> ```\n";
    let html1 = render_to_html_with_options(md1, &opts, &h_opts);
    let fence_start = md1.find("```bash").unwrap();
    let fence_end = md1.rfind("```").unwrap() + 3;
    assert_eq!(fence_start, 2);
    assert!(
        html1.contains(&format!("<pre data-sourcepos=\"{fence_start}-{fence_end}\">")),
        "expected nested fence sourcepos {fence_start}-{fence_end}, got: {html1}"
    );

    // 2. Task list item inside blockquote
    let md2 = "> - [ ] two\n";
    let html2 = render_to_html_with_options(md2, &opts, &h_opts);
    assert!(
        html2.contains("<li data-sourcepos=\"2-11\">"),
        "expected nested task item sourcepos 2-11, got: {html2}"
    );

    // 3. Leaf directive inside list item
    let md3 = "- ::artifact-template{}\n";
    let html3 = render_to_html_with_options(md3, &opts, &h_opts);
    assert!(
        html3.contains("<div data-directive=\"artifact-template\" data-attributes=\"{}\" data-sourcepos=\"2-23\">"),
        "expected nested directive sourcepos 2-23, got: {html3}"
    );

    // 4. Top-level indented paragraph keeps open_block_start() at column 0
    let mut sess = HtmlSession::with_html_options(opts.clone(), h_opts.clone());
    let _ = sess.push_str("# Hi\n\n  indented para");
    assert_eq!(sess.open_block_start(), Some(6));
}

// ============================================================================
// Issue #14: windows_paths preserves literal `\` before `[` in `[C:\work\[id&#93;\page.tsx](url)`
// ============================================================================

#[test]
fn issue14_windows_paths_preserves_backslash_before_open_bracket() {
    let mut opts = Options::from_preset(Preset::Ai);
    opts.windows_paths = true;
    let md = "[C:\\work\\[id&#93;\\page.tsx](https://example.com)\n";
    let html = render_to_html(md, &opts);
    assert_eq!(
        html,
        "<p><a href=\"https://example.com\">C:\\work\\[id]\\page.tsx</a></p>\n"
    );
}

// ============================================================================
// T3 Code parity & performance regressions:
//   - Single-paragraph fast path with gfm_footnotes + leading_whitespace + source_offset
//   - Literal `\t` preservation in leading_whitespace (static + streaming preview)
//   - Scoped data-sourcepos (only a, img, pre, li, math, directives) + source_offset
//   - Extended fastmd-math LaTeX coverage in HTML output
// ============================================================================

#[test]
fn t3code_single_paragraph_fast_path_with_footnotes_leading_ws_and_source_offset() {
    let mut opts = Options::from_preset(Preset::Ai);
    opts.leading_whitespace = true;
    opts.source_positions = true;

    let mut h_opts = HtmlRenderOptions::default();
    h_opts.gfm_footnotes = true;
    h_opts.source_positions = true;
    h_opts.source_offset = 100;

    // 1. Plain single paragraph with gfm_footnotes + leading_whitespace enabled
    let plain = render_to_html_with_options("Hello world\n", &opts, &h_opts);
    assert_eq!(plain, "<p>Hello world</p>\n");

    // 2. Single paragraph with inline link + shifted source_offset
    let linked = render_to_html_with_options("See [docs](https://example.com)!\n", &opts, &h_opts);
    assert_eq!(
        linked,
        "<p>See <a href=\"https://example.com\" data-sourcepos=\"104-131\">docs</a>!</p>\n"
    );

    // 3. Paragraph with footnote citation still resolves via BlockEngine
    let cited = render_to_html_with_options("See [^a].\n\n[^a]: Note body.\n", &opts, &h_opts);
    assert!(
        cited.contains("<section data-footnotes=\"\" class=\"footnotes\">"),
        "expected footnotes section: {cited}"
    );
}

#[test]
fn t3code_literal_tab_preserved_in_leading_whitespace() {
    let mut opts = Options::from_preset(Preset::Ai);
    opts.leading_whitespace = true;

    let md = "hello\n\tworld\n \tindented\n";
    let html = render_to_html(md, &opts);
    assert_eq!(
        html,
        "<p>hello\n<span data-leading-whitespace=\"\">\t</span>world\n<span data-leading-whitespace=\"\"> \t</span>indented</p>\n"
    );

    // Streaming live partial-line preview must also preserve literal `\t`
    let mut sess = HtmlSession::new(opts);
    let _ = sess.push_str("hello\n");
    let preview = sess.push_str("\twor");
    let preview_html = preview
        .ops
        .iter()
        .find(|o| o.kind == HtmlPatchOpKind::ReplaceBlock)
        .map(|o| preview.html_for(o))
        .unwrap_or("");
    assert!(
        preview_html.contains("<span data-leading-whitespace=\"\">\t</span>wor"),
        "streaming preview dropped literal tab: {preview_html}"
    );
}

#[test]
fn t3code_scoped_sourcepos_and_source_offset() {
    let mut opts = Options::from_preset(Preset::Ai);
    opts.source_positions = true;
    opts.directives = vec!["card".into(), "tag".into()];

    let mut h_opts = HtmlRenderOptions::default();
    h_opts.source_positions = true;
    h_opts.source_offset = 50;
    h_opts.render_mathml = true;

    let md = "\
# Heading

Paragraph with [link](https://x.dev), ![alt](img.png), $x^2$, and :tag[v]{a=\"1\"}.

- item

> quote

| h |
| - |
| c |

---

```rs
fn a(){}
```

::card[Hello]{k=\"v\"}
";
    let html = render_to_html_with_options(md, &opts, &h_opts);

    // MUST emit shifted data-sourcepos on: a, img, math, inline directive, li, pre, leaf directive
    let link_s = md.find("[link]").unwrap() + 50;
    let link_e = link_s + "[link](https://x.dev)".len();
    assert!(html.contains(&format!("<a href=\"https://x.dev\" data-sourcepos=\"{link_s}-{link_e}\">")), "{html}");

    let img_s = md.find("![alt]").unwrap() + 50;
    let img_e = img_s + "![alt](img.png)".len();
    assert!(html.contains(&format!("data-sourcepos=\"{img_s}-{img_e}\" />")), "{html}");

    let math_s = md.find("$x^2$").unwrap() + 50;
    let math_e = math_s + "$x^2$".len();
    assert!(html.contains(&format!("data-sourcepos=\"{math_s}-{math_e}\"")), "{html}");

    let tag_s = md.find(":tag[v]").unwrap() + 50;
    let tag_e = tag_s + ":tag[v]{a=\"1\"}".len();
    assert!(html.contains(&format!("<span data-directive=\"tag\" data-attributes=\"{{&quot;a&quot;:&quot;1&quot;}}\" data-sourcepos=\"{tag_s}-{tag_e}\">")), "{html}");

    let li_s = md.find("- item").unwrap() + 50;
    let li_e = li_s + "- item".len();
    assert!(html.contains(&format!("<li data-sourcepos=\"{li_s}-{li_e}\">")), "{html}");

    let pre_s = md.find("```rs").unwrap() + 50;
    let pre_e = md.rfind("```").unwrap() + 3 + 50;
    assert!(html.contains(&format!("<pre data-sourcepos=\"{pre_s}-{pre_e}\">")), "{html}");

    let card_s = md.find("::card").unwrap() + 50;
    let card_e = card_s + "::card[Hello]{k=\"v\"}".len();
    assert!(html.contains(&format!("<div data-directive=\"card\" data-attributes=\"{{&quot;k&quot;:&quot;v&quot;}}\" data-sourcepos=\"{card_s}-{card_e}\">")), "{html}");

    // MUST NOT emit data-sourcepos on: <p>, <h1>, <ul>, <blockquote>, <table>, <hr>
    assert!(html.contains("<h1>Heading</h1>"), "h1 should not have data-sourcepos: {html}");
    assert!(html.contains("<p>Paragraph with"), "p should not have data-sourcepos: {html}");
    assert!(html.contains("<ul>\n"), "ul should not have data-sourcepos: {html}");
    assert!(html.contains("<blockquote>\n"), "blockquote should not have data-sourcepos: {html}");
    assert!(html.contains("<table>\n"), "table should not have data-sourcepos: {html}");
    assert!(html.contains("<hr />\n"), "hr should not have data-sourcepos: {html}");
}

#[cfg(feature = "math")]
#[test]
fn t3code_fastmd_math_latex_coverage_in_html() {
    let opts = Options::from_preset(Preset::Ai);
    let mut h_opts = HtmlRenderOptions::default();
    h_opts.render_mathml = true;

    let md = "\
$$
\\begin{aligned}
a &= \\mathbb{R} \\\\
b &= \\binom{n}{k} + \\vec{x}
\\end{aligned}
$$

Inline $\\left(\\frac{a}{b}\\right) + \\mathcal{L} + \\overset{?}{=} + \\not= + \\boxed{42}$.
";
    let html = render_to_html_with_options(md, &opts, &h_opts);
    assert!(html.contains("<mtable><mtr><mtd>"), "expected mtable for aligned env: {html}");
    assert!(html.contains("<mi>ℝ</mi>"), "expected mathbb R: {html}");
    assert!(html.contains("<mfrac linethickness=\"0\">"), "expected binom: {html}");
    assert!(html.contains("<mover accent=\"true\"><mi>x</mi><mo>⃗</mo></mover>") || html.contains("→"), "expected vec accent: {html}");
    assert!(html.contains("<mo stretchy=\"true\">(</mo>"), "expected stretchy delimiter: {html}");
    assert!(html.contains("<mi>ℒ</mi>"), "expected mathcal L: {html}");
    assert!(html.contains("<mover><mo>=</mo><mo>?</mo></mover>"), "expected overset: {html}");
    assert!(html.contains("<mo>≠</mo>"), "expected \\not=: {html}");
    assert!(html.contains("border:1px solid currentColor"), "expected boxed: {html}");
}
