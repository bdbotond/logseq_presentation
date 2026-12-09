import { describe, expect, it } from 'vitest';
import { renderMarkdownText, renderSlideHtml } from '../renderer';
import { inferImageMimeType, sanitizeExportKatexCss } from '../exporter';

describe('renderMarkdownText security and edge cases', () => {
  it('escapes raw HTML tags to prevent XSS', () => {
    const html = renderMarkdownText('<script>alert(1)</script><img src=x onerror=alert(1)>');
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<img src=x');
    expect(html).toContain('&lt;script&gt;');
  });

  it('strips javascript: and vbscript: URLs from links, images, and videos', () => {
    const html = renderMarkdownText(
      '[click](javascript:alert(1)) ![pic](javascript:alert(2)) {{video javascript:alert(3)}}'
    );
    expect(html).not.toContain('javascript:');
    expect(html).toContain('click');
  });

  it('adds target and rel attributes to external http(s) links', () => {
    const html = renderMarkdownText('[docs](https://example.com)');
    expect(html).toContain('href="https://example.com"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
  });

  it('preserves $&, $$, and $1 inside fenced and inline code blocks', () => {
    const html = renderMarkdownText('Inline `$& $$ $1`\n\n```js\nconst s = "$& $$ $1";\n```');
    expect(html).toContain('$&amp; $$ $1');
  });

  it('renders math before Logseq syntax so ==, ^^, #, and [[...]] inside LaTeX are not mangled', () => {
    const html = renderMarkdownText('Math $a == b$ and $[[x]]$ and ==highlight==');
    expect(html).toContain('katex');
    expect(html).not.toContain('lsp-page-ref');
    expect(html).toContain('<mark class="lsp-mark">highlight</mark>');
  });

  it('adds strict-origin-when-cross-origin referrerpolicy on YouTube iframes', () => {
    const html = renderMarkdownText('{{youtube https://youtu.be/dQw4w9WgXcQ}}');
    expect(html).toContain('https://www.youtube.com/embed/dQw4w9WgXcQ');
    expect(html).toContain('referrerpolicy="strict-origin-when-cross-origin"');

    const shortsHtml = renderMarkdownText(
      '{{video https://www.youtube.com/shorts/dQw4w9WgXcQ}}'
    );
    expect(shortsHtml).toContain('https://www.youtube.com/embed/dQw4w9WgXcQ');
  });

  it('does not treat currency amounts, equality operators, or numeric #1 as math/highlights/tags', () => {
    const html = renderMarkdownText(
      'Saved $10k in Q1 and $25k in Q2; check a == b && c == d; Goal #1 with #roadmap'
    );
    expect(html).not.toContain('katex');
    expect(html).not.toContain('<mark');
    expect(html).not.toContain('>#1<');
    expect(html).toContain('<span class="lsp-tag">#roadmap</span>');
  });

  it('supports multi-backtick code spans and asset paths containing parentheses', () => {
    const html = renderMarkdownText(
      'Use ``code with ` backtick and $x$``\n\n![diagram](../assets/arch (1).png)',
      '/home/user/graph'
    );
    expect(html).toContain('code with ` backtick and $x$');
    expect(html).not.toContain('katex');
    expect(html).toContain('file:///home/user/graph/assets/arch%20(1).png');
  });
});

describe('sanitizeExportKatexCss', () => {
  it('rewrites local file:// and hashed Vite KaTeX font URLs to CDN without leaking paths', () => {
    const raw =
      "@font-face{src:url(file:///Users/Alice's%20PC/.logseq/plugins/lsp/assets/KaTeX_AMS-Regular-BQhdFMY1.woff2) format(\"woff2\"),url(file:///Users/Alice's%20PC/other.ttf)}";
    const out = sanitizeExportKatexCss(raw);
    expect(out).not.toContain('file://');
    expect(out).not.toContain('Alice');
    expect(out).toContain(
      'url(https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/fonts/KaTeX_AMS-Regular.woff2)'
    );
  });
});

describe('Logseq universal media syntax, Assets.makeUrl fallback, and image grids', () => {
  it('resolves wikilinks, Org asset links, angle-bracket/titled markdown images, and safe HTML <img> with Assets.makeUrl + file:// fallback', () => {
    const assetMap = new Map<string, string>([
      ['assets/wiki pic.png', 'assets://graph/assets/wiki%20pic.png'],
      ['assets/spaced file.png', 'assets://graph/assets/spaced%20file.png'],
    ]);

    const html = renderMarkdownText(
      [
        '![[wiki pic.png|320]]',
        '![Fig [1]](<../assets/spaced file.png> "Figure 1")',
        '[[../assets/org_chart.svg]]',
        '<img src="../assets/html_pic.webp" width="240" alt="HTML Pic">',
        '[[Normal Page Link]]',
      ].join('\n\n'),
      '/home/user/graph',
      assetMap
    );

    expect(html).toContain('src="assets://graph/assets/wiki%20pic.png"');
    expect(html).toContain('data-fallback-src="file:///home/user/graph/assets/wiki%20pic.png"');
    expect(html).toContain('style="width:320px"');
    expect(html).toContain('src="assets://graph/assets/spaced%20file.png"');
    expect(html).toContain('alt="Fig [1]"');
    expect(html).toContain('title="Figure 1"');
    expect(html).toContain('src="file:///home/user/graph/assets/org_chart.svg"');
    expect(html).toContain('src="file:///home/user/graph/assets/html_pic.webp"');
    expect(html).toContain('style="width:240px"');
    expect(html).toContain('data-page-ref="Normal Page Link"');
  });

  it('renders dragged .mp4, .mp3, and .pdf assets as video/audio/pdf players instead of broken <img> tags', () => {
    const html = renderMarkdownText(
      [
        '![demo.mp4](../assets/demo.mp4)',
        '![voice.mp3](../assets/voice.mp3)',
        '![slides.pdf](../assets/slides.pdf)',
        '{{pdf ../assets/handout.pdf}}',
      ].join('\n\n'),
      '/home/user/graph'
    );

    expect(html).not.toContain('<img');
    expect(html).toContain('<video controls preload="metadata" src="file:///home/user/graph/assets/demo.mp4"');
    expect(html).toContain('<audio controls preload="metadata" src="file:///home/user/graph/assets/voice.mp3"');
    expect(html).toContain('<div class="lsp-pdf-embed"><iframe src="file:///home/user/graph/assets/slides.pdf"');
    expect(html).toContain('src="file:///home/user/graph/assets/handout.pdf"');
  });

  it('groups consecutive standalone image blocks into side-by-side 2- and 3-column image grids', () => {
    const twoCol = renderSlideHtml(
      {
        id: 'g2',
        title: 'Comparison',
        bodyBlocks: [
          { content: 'Summary bullet', children: [] },
          { content: '![Before](../assets/before.png)', children: [] },
          { content: '![[after.png]]', children: [] },
        ],
      },
      '/graph'
    );
    expect(twoCol).toContain('lsp-image-grid lsp-image-grid-2');
    expect(twoCol).toContain('file:///graph/assets/before.png');
    expect(twoCol).toContain('file:///graph/assets/after.png');

    const threeCol = renderSlideHtml(
      {
        id: 'g3',
        title: 'Trio',
        bodyBlocks: [
          { content: '![1](../assets/1.png)\n![2](../assets/2.png)\n![3](../assets/3.png)', children: [] },
        ],
      },
      '/graph'
    );
    expect(threeCol).toContain('lsp-image-grid lsp-image-grid-3');
    expect(inferImageMimeType('file:///graph/assets/org_chart.svg')).toBe('image/svg+xml');
    expect(inferImageMimeType('assets://graph/photo.JPG?v=1')).toBe('image/jpeg');
  });

  it('hides #tags and #[[multi word tags]] when hideAllTags is true while preserving hex colors, #1, and inline code', () => {
    const raw = 'Metric #1 with #4f46e5, #reference, #[[project alpha]], and `#code-tag`';
    const shown = renderMarkdownText(raw, undefined, undefined, false);
    expect(shown).toContain('<span class="lsp-tag">#reference</span>');
    expect(shown).toContain('<span class="lsp-tag">#project alpha</span>');

    const hidden = renderMarkdownText(raw, undefined, undefined, true);
    expect(hidden).not.toContain('lsp-tag');
    expect(hidden).not.toContain('#reference');
    expect(hidden).not.toContain('project alpha');
    expect(hidden).toContain('#1');
    expect(hidden).toContain('#4f46e5');
    expect(hidden).toContain('<code>#code-tag</code>');
  });

  it('renders indented, Org-mode, outer-pipe-less, preceded-by-text, and math-in-cell tables', () => {
    const indented = renderMarkdownText('    | Col A | Col B |\n    |---|---|\n    | 1 | 2 |');
    expect(indented).toContain('<table>');
    expect(indented).toContain('<th>Col A</th>');
    expect(indented).toContain('<td>2</td>');

    const orgTable = renderMarkdownText('| Name | Val |\n|---+---|\n| X | 10 |\n|===+===|\n| Y | 20 |');
    expect(orgTable).toContain('<table>');
    expect(orgTable).toContain('<td>X</td>');
    expect(orgTable).toContain('<td>20</td>');

    const noOuterPipes = renderMarkdownText('Key | Value\n--- | ---\nfoo | bar');
    expect(noOuterPipes).toContain('<table>');
    expect(noOuterPipes).toContain('<td>bar</td>');

    const precededByText = renderMarkdownText('Summary:\n| Metric | Score |\n|---|---|\n| Speed | 99 |');
    expect(precededByText).toContain('<p>Summary:</p>');
    expect(precededByText).toContain('<table>');
    expect(precededByText).toContain('<td>99</td>');

    const mathAndWiki = renderMarkdownText('| Expr | Ref |\n|---|---|\n| $$x^2$$ | [[Page A]] |');
    expect(mathAndWiki).toContain('<table>');
    expect(mathAndWiki).toContain('katex');
    expect(mathAndWiki).toContain('lsp-page-ref');
  });

  it('omits empty bullet points when blocks become empty after hiding tags or whitespace', () => {
    const html = renderSlideHtml(
      {
        id: 'empty-bullets',
        title: 'Clean List',
        bodyBlocks: [
          { uuid: 'u1', content: '#only-tag', children: [] },
          {
            uuid: 'u2',
            content: '#wrapper-tag',
            children: [{ uuid: 'u3', content: 'Visible child', children: [] }],
          },
          { uuid: 'u4', content: '   \u200B  ', children: [] },
          { uuid: 'u5', content: '- \n- Keep me', children: [] },
        ],
      },
      undefined,
      { hideAllTags: true }
    );
    expect(html).not.toMatch(/<li[^>]*>\s*(?:<div[^>]*>\s*(?:<p>\s*<\/p>)?\s*<\/div>)?\s*<\/li>/);
    expect(html).toContain('Visible child');
    expect(html).toContain('Keep me');
    expect(html).toContain('data-block-uuid="u3"');
  });

  it('renders {{pdf ...}} macro without .pdf extension as a PDF iframe embed', () => {
    const html = renderMarkdownText('{{pdf https://example.com/document}}');
    expect(html).toContain('<div class="lsp-pdf-embed"><iframe src="https://example.com/document"');
    expect(html).not.toContain('<img');
  });
});
