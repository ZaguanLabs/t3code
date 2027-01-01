import { toHtml } from "hast-util-to-html";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import { wordsHast } from "../../markdown/wordsHast";
import { createMarkdownRenderer } from "./markdownRenderer";

// Visible in the markup, so every URL attribute must pass through it.
const urlTransform = (url: string) => `${url}#seen`;

describe("createMarkdownRenderer", () => {
  const options = {
    markdown: { math: false, breaks: false, escapeHtml: false, insights: false, extensions: {} },
    components: {},
    urlTransform,
  };
  const renderer = createMarkdownRenderer(options);
  const render = (text: string) => renderer.element(renderer.parse(text));
  const renderAndRemember = (text: string) => {
    const entry = renderer.parse(text);
    renderer.remember(entry);
    return renderer.element(entry);
  };

  it("passes every URL attribute through the transform", () => {
    const html = renderToStaticMarkup(
      render('![shot](./shot.png) and [a link](https://example.com "t") and <img src="b.png">'),
    );
    expect(html).toContain('src="./shot.png#seen"');
    expect(html).toContain('href="https://example.com#seen"');
    expect(html).toContain('src="b.png#seen"');
  });

  it("reuses a remembered message's element", () => {
    const element = renderAndRemember("# Title\n\nText with `code` and **bold**.");
    expect(render("# Title\n\nText with `code` and **bold**.")).toBe(element);
  });

  it("adds speech offsets only when requested", () => {
    const text = "- Item";
    const withSpeech = createMarkdownRenderer({
      ...options,
      markdown: { ...options.markdown, speechOffsets: true },
    });
    expect(renderToStaticMarkup(render(text))).not.toContain("data-speech-");
    const html = renderToStaticMarkup(withSpeech.element(withSpeech.parse(text)));
    expect(html).toContain('data-speech-start="0"');
    expect(html).toContain('data-speech-end="6"');
  });

  it("matches full-document wordsHast on every streaming chunk across refs, repeated headings, tables, code, and HTML", () => {
    const samples = [
      // Ref def at top + repeated headings + inline HTML + code blocks
      `[docs]: https://t3.codes/docs\n\n### Setup\n\nSee [documentation][docs] and <kbd>Cmd+0</kbd> for details.\n\n\`\`\`ts title="a.ts"\nconst v0 = compute(0);\nconst v1 = compute(1);\n\`\`\`\n\n### Setup\n\n| Col A | Col B |\n| --- | --- |\n| \`a\` | **b** |\n| c | d |\n\nDone with **中文。**后续。`,
      // Late reference definition resolving an earlier block
      `# Intro\n\nRead [the spec][late] first.\n\n## Details\n\nMore text here.\n\n[late]: https://example.com/spec "Spec"\n`,
      // Unbalanced cross-block raw HTML gracefully degrades to full parse
      `Before.\n\n<details>\n<summary>More</summary>\n\nHidden **bold**\n\n</details>\n\nAfter.`,
    ];
    for (const full of samples) {
      const streamingRenderer = createMarkdownRenderer({
        ...options,
        urlTransform: (url) => url,
      });
      let lastEntry: ReturnType<typeof streamingRenderer.parse> | undefined;
      for (let end = 17; end <= full.length + 16; end += 17) {
        const prefix = full.slice(0, Math.min(end, full.length));
        const entry = streamingRenderer.parse(prefix, 0);
        streamingRenderer.retain(prefix, 0, entry);
        lastEntry = entry;
        const expected = toHtml(wordsHast(prefix, options.markdown));
        expect(toHtml(entry.tree), `prefix len=${prefix.length}`).toBe(expected);
        if (prefix.length === full.length) break;
      }
      if (lastEntry) streamingRenderer.release(lastEntry);
    }
  });
});
