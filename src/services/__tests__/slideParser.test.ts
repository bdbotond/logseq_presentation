import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@logseq/libs', () => ({}));

import {
  buildDeckGraphBlocks,
  collectDeckSourcePages,
  extractSlideImageUrls,
  getDeckGraphPageName,
  hasMarkdownTable,
  mergeBlockContentPreservingProps,
  parseBlocksToSlides,
  parseGraphPageToDeck,
  replaceBlockProperty,
  replaceSlideTitleInBlock,
  resolveAssetPath,
  slideBlocksToDeckParts,
  stripBlockProperties,
} from '../slideParser';
import { LogseqService } from '../logseqService';
import { DeckStore } from '../deckStore';
import { renderSlideHtml } from '../../ui/renderer';
import { getThemeClasses, getThemePolarity } from '../../ui/themes';
import type { LogseqBlockNode } from '../../types';

describe('stripBlockProperties', () => {
  it('extracts key:: value lines and returns clean content', () => {
    const res = stripBlockProperties('title:: My Slide\nslide-notes:: Remember demo\nHello World');
    expect(res.clean).toBe('Hello World');
    expect(res.properties.title).toBe('My Slide');
    expect(res.properties['slide-notes']).toBe('Remember demo');
  });

  it('preserves :: inside fenced code blocks', () => {
    const res = stripBlockProperties(
      'slide-layout:: cover\n```cpp\nstd::vector<int> v;\n```\nHello'
    );
    expect(res.properties['slide-layout']).toBe('cover');
    expect(res.clean).toContain('std::vector<int> v;');
  });
});

describe('parseBlocksToSlides (H1 splits, H2 subtitles)', () => {
  it('splits slides by # headings and keeps ## headings as subtitles', () => {
    const blocks: LogseqBlockNode[] = [
      {
        uuid: '1',
        content: '# Intro',
        children: [
          {
            uuid: '1a',
            content: '## Goals',
            children: [{ uuid: '1b', content: 'Ship v1', children: [] }],
          },
          { uuid: '1c', content: 'Notes: Mention Q4 metrics', children: [] },
        ],
      },
      { uuid: '2', content: '## Another Subtitle Under Intro', children: [] },
      { uuid: '3', content: 'Sibling point under Intro', children: [] },
      {
        uuid: '4',
        content: '# Architecture',
        children: [
          {
            uuid: '4a',
            content: '| Col1 | Col2 |\n|---|---|\n| A | B |',
            children: [],
          },
        ],
      },
    ];

    const slides = parseBlocksToSlides(blocks, 'Demo');
    expect(slides).toHaveLength(2);
    expect(slides[0].title).toBe('Intro');
    expect(slides[0].bodyBlocks).toHaveLength(3);
    expect(slides[0].bodyBlocks[0].content).toBe('## Goals');
    expect(slides[0].bodyBlocks[1].content).toBe('## Another Subtitle Under Intro');
    expect(slides[0].bodyBlocks[2].content).toBe('Sibling point under Intro');
    expect(slides[0].notes).toBe('Mention Q4 metrics');
    expect(slides[1].title).toBe('Architecture');
  });

  it('splits on --- divider even without # heading', () => {
    const blocks: LogseqBlockNode[] = [
      { uuid: '1', content: 'Part 1', children: [] },
      { uuid: 'sep', content: '---', children: [] },
      { uuid: '2', content: 'Part 2', children: [] },
    ];

    const slides = parseBlocksToSlides(blocks, 'MyPage');
    expect(slides).toHaveLength(2);
    expect(slides[0].title).toBe('MyPage');
    expect(slides[0].bodyBlocks[0].content).toBe('Part 1');
    expect(slides[1].bodyBlocks[0].content).toBe('Part 2');
  });

  it('splits on nested --- divider inside H1 children', () => {
    const blocks: LogseqBlockNode[] = [
      {
        uuid: '1',
        content: '# Main',
        children: [
          { uuid: '1a', content: 'Before split', children: [] },
          { uuid: 'sep', content: '---', children: [] },
          { uuid: '1b', content: 'After split', children: [] },
        ],
      },
    ];

    const slides = parseBlocksToSlides(blocks, 'NestedPage');
    expect(slides).toHaveLength(2);
    expect(slides[0].title).toBe('Main');
    expect(slides[0].bodyBlocks.map((b) => b.content)).toEqual(['Before split']);
    expect(slides[1].bodyBlocks.map((b) => b.content)).toEqual(['After split']);
  });

  it('parses slide-layout property on H1 slide', () => {
    const blocks: LogseqBlockNode[] = [
      {
        uuid: '1',
        content: 'slide-layout:: cover\n# Welcome',
        children: [{ uuid: '1a', content: 'Subtitle', children: [] }],
      },
    ];
    const slides = parseBlocksToSlides(blocks, 'CoverPage');
    expect(slides[0].layout).toBe('cover');
  });

  it('auto-splits long slides into multiple continuation slides', () => {
    const children: LogseqBlockNode[] = Array.from({ length: 16 }, (_, i) => ({
      uuid: `b-${i}`,
      content: `Bullet point number ${i + 1} with enough text to occupy a line on the slide`,
      children: [],
    }));
    const blocks: LogseqBlockNode[] = [{ uuid: '1', content: '# Long Topic', children }];

    const slides = parseBlocksToSlides(blocks, 'LongPage');
    expect(slides.length).toBeGreaterThanOrEqual(2);
    expect(slides[0].title).toBe('Long Topic');
    expect(slides[1].title).toBe('Long Topic');
    const totalBullets = slides.reduce((sum, s) => sum + s.bodyBlocks.length, 0);
    expect(totalBullets).toBe(16);
  });

  it('auto-splits a single overflowing section while preserving its ## heading', () => {
    const sectionChildren: LogseqBlockNode[] = Array.from({ length: 15 }, (_, i) => ({
      uuid: `c-${i}`,
      content: `Detail item ${i + 1}`,
      children: [],
    }));
    const blocks: LogseqBlockNode[] = [
      {
        uuid: '1',
        content: '# Deep Dive',
        children: [{ uuid: 'sec', content: '## Architecture', children: sectionChildren }],
      },
    ];

    const slides = parseBlocksToSlides(blocks, 'DeepPage');
    expect(slides.length).toBeGreaterThanOrEqual(2);
    expect(slides[0].bodyBlocks[0].content).toBe('## Architecture');
    expect(slides[1].bodyBlocks[0].content).toBe('## Architecture');
    const totalItems = slides.reduce(
      (sum, s) => sum + s.bodyBlocks.reduce((cs, b) => cs + b.children.length, 0),
      0
    );
    expect(totalItems).toBe(15);
  });

  it('respects slide-no-split:: true opt-out', () => {
    const children: LogseqBlockNode[] = Array.from({ length: 16 }, (_, i) => ({
      uuid: `b-${i}`,
      content: `Item ${i + 1}`,
      children: [],
    }));
    const blocks: LogseqBlockNode[] = [
      { uuid: '1', content: 'slide-no-split:: true\n# Keep Together', children },
    ];

    const slides = parseBlocksToSlides(blocks, 'NoSplitPage');
    expect(slides).toHaveLength(1);
    expect(slides[0].bodyBlocks).toHaveLength(16);
  });
});

describe('renderSlideHtml', () => {
  it('renders ## as subtitle without bullet wrapper and tables cleanly', () => {
    const html = renderSlideHtml({
      id: 's1',
      title: 'Overview',
      bodyBlocks: [
        {
          content: '## Key Points',
          children: [{ content: 'Fast', children: [] }],
        },
        {
          content: '| A | B |\n|---|---|\n| 1 | 2 |',
          children: [],
        },
      ],
    });
    expect(html).toContain('<h2 class="lsp-subtitle">Key Points</h2>');
    expect(html).not.toContain('<li class="lsp-bullet-item"><div class="lsp-bullet-content"><h2');
    expect(html).toContain('<div class="lsp-rich-block"><table>');
  });

  it('renders two-column layout and does not treat hex colors as tags', () => {
    const html = renderSlideHtml({
      id: 's2',
      title: 'Split',
      layout: 'two-column',
      bodyBlocks: [
        { content: 'Point with color #4f46e5 and #tag', children: [] },
        { content: '| A | B |\n|---|---|\n| 1 | 2 |', children: [] },
      ],
    });
    expect(html).toContain('lsp-layout-two-column');
    expect(html).toContain('<div class="lsp-columns">');
    expect(html).toContain('#4f46e5');
    expect(html).not.toContain('>#4f46e5<');
    expect(html).toContain('<span class="lsp-tag">#tag</span>');
  });

  it('highlights fenced code blocks with highlight.js', () => {
    const html = renderSlideHtml({
      id: 's3',
      title: 'Code',
      bodyBlocks: [{ content: '```ts\nconst answer: number = 42;\n```', children: [] }],
    });
    expect(html).toContain('class="hljs language-ts"');
    expect(html).toContain('hljs-keyword');
  });

  it('renders slide canvas footer on normal slides and hides it on cover slides', () => {
    const normal = renderSlideHtml(
      { id: 's4', title: 'Agenda', bodyBlocks: [{ content: 'Item', children: [] }] },
      undefined,
      { deckTitle: 'Q4 Review', slideIndex: 1, slideTotal: 5 }
    );
    expect(normal).toContain('lsp-slide-footer');
    expect(normal).toContain('Q4 Review');
    expect(normal).toContain('2 / 5');

    const cover = renderSlideHtml(
      { id: 's5', title: 'Welcome', layout: 'cover', bodyBlocks: [] },
      undefined,
      { deckTitle: 'Q4 Review', slideIndex: 0, slideTotal: 5 }
    );
    expect(cover).not.toContain('lsp-slide-footer');
  });
});

describe('themes', () => {
  it('resolves polarity and classes for preset and auto themes', () => {
    expect(getThemePolarity('midnight', 'light')).toBe('dark');
    expect(getThemePolarity('warm-paper', 'dark')).toBe('light');
    expect(getThemePolarity('logseq', 'light')).toBe('light');
    expect(getThemeClasses('academic', 'dark')).toBe('lsp-theme-light lsp-theme-academic');
  });
});

describe('save deck to graph serialization', () => {
  it('builds graph page blocks with [[Page]] source links and embeds', () => {
    const deck = {
      id: 'd1',
      title: 'Q4 Launch',
      theme: 'midnight' as const,
      aspectRatio: '16:9' as const,
      updatedAt: 0,
      slides: [
        {
          id: 's1',
          title: 'Intro',
          layout: 'cover' as const,
          notes: 'Welcome everyone',
          parts: [
            { id: 'p1', kind: 'page' as const, pageName: 'Roadmap', label: 'Roadmap' },
            {
              id: 'p2',
              kind: 'block' as const,
              pageName: 'Metrics',
              blockUuid: 'abcd-1234',
              label: 'KPIs',
            },
            { id: 'p3', kind: 'custom' as const, label: 'Note', customMarkdown: '## Summary' },
          ],
        },
      ],
    };

    expect(getDeckGraphPageName(deck.title)).toBe('Presentations/Q4 Launch');
    expect(collectDeckSourcePages(deck)).toEqual(['Roadmap', 'Metrics']);

    const blocks = buildDeckGraphBlocks(deck);
    expect(blocks).toHaveLength(2);
    expect(blocks[0].content).toContain('type:: presentation');
    expect(blocks[0].content).toContain('sources:: [[Roadmap]], [[Metrics]]');
    expect(blocks[1].content).toContain('# Intro');
    expect(blocks[1].content).toContain('slide-layout:: cover');
    expect(blocks[1].content).toContain('source:: [[Roadmap]], [[Metrics]]');
    expect(blocks[1].children?.map((c) => c.content)).toEqual([
      '{{embed [[Roadmap]]}}',
      '{{embed ((abcd-1234))}}',
      '## Summary',
    ]);

    // Round-trip back from graph page blocks into Studio deck
    const logseqBlocks: LogseqBlockNode[] = blocks.map((b, i) => ({
      uuid: `u-${i}`,
      content: b.content,
      children: (b.children ?? []).map((c, j) => ({ uuid: `u-${i}-${j}`, content: c.content })),
    }));
    const restored = parseGraphPageToDeck('Presentations/Q4 Launch', logseqBlocks);
    expect(restored.title).toBe('Q4 Launch');
    expect(restored.theme).toBe('midnight');
    expect(restored.aspectRatio).toBe('16:9');
    expect(restored.slides).toHaveLength(1);
    expect(restored.slides[0].layout).toBe('cover');
    expect(restored.slides[0].notes).toBe('Welcome everyone');
    expect(restored.slides[0].parts.map((p) => p.kind)).toEqual(['page', 'block', 'custom']);
    expect(restored.slides[0].parts[0].pageName).toBe('Roadmap');
    expect(restored.slides[0].parts[1].blockUuid).toBe('abcd-1234');
  });
});

describe('resolveAssetPath', () => {
  it('resolves ../assets/ against graphPath', () => {
    expect(resolveAssetPath('../assets/img_123.png', '/home/user/graph/')).toBe(
      'file:///home/user/graph/assets/img_123.png'
    );
  });

  it('leaves external URLs untouched', () => {
    expect(resolveAssetPath('https://example.com/a.png', '/home/user/graph')).toBe(
      'https://example.com/a.png'
    );
  });

  it('normalizes Windows backslashes and URI-encodes spaces and # in asset paths', () => {
    expect(
      resolveAssetPath('../assets/my diagram #1.png', 'C:\\Users\\Alice Smith\\My Graph\\')
    ).toBe('file:///C:/Users/Alice%20Smith/My%20Graph/assets/my%20diagram%20%231.png');

    // Does not double-encode already encoded segments
    expect(resolveAssetPath('assets/100%25%20ready.png', '/home/user/graph')).toBe(
      'file:///home/user/graph/assets/100%25%20ready.png'
    );
  });
});

describe('parser edge cases and regressions', () => {
  it('does not strip :: scope operators without space outside fences and handles CRLF', () => {
    const res = stripBlockProperties(
      'title:: Demo\r\nempty-prop::\r\nstd::vector<int> v;\r\nfoo::bar()'
    );
    expect(res.properties.title).toBe('Demo');
    expect(res.properties['empty-prop']).toBe('');
    expect(res.clean).toBe('std::vector<int> v;\nfoo::bar()');
  });

  it('supports camelCase Logseq block.properties for layout, notes, and no-split', () => {
    const children: LogseqBlockNode[] = Array.from({ length: 16 }, (_, i) => ({
      uuid: `b-${i}`,
      content: `Item ${i + 1}`,
      children: [],
    }));
    const blocks: LogseqBlockNode[] = [
      {
        uuid: '1',
        content: '# Camel Props',
        properties: {
          slideLayout: 'two-column',
          slideNotes: 'Speaker cue',
          slideNoSplit: true,
        },
        children,
      },
    ];
    const slides = parseBlocksToSlides(blocks, 'CamelPage');
    expect(slides).toHaveLength(1);
    expect(slides[0].layout).toBe('two-column');
    expect(slides[0].notes).toBe('Speaker cue');
    expect(slides[0].bodyBlocks).toHaveLength(16);
  });

  it('ignores #slide inside fenced code blocks', () => {
    const blocks: LogseqBlockNode[] = [
      { uuid: '1', content: '# CSS Demo', children: [] },
      { uuid: '2', content: '```css\n#slide { color: red; }\n```', children: [] },
    ];
    const slides = parseBlocksToSlides(blocks, 'CssPage');
    expect(slides).toHaveLength(1);
    expect(slides[0].bodyBlocks[0].content).toContain('#slide { color: red; }');
  });

  it('collects nested children under Notes: blocks into speaker notes', () => {
    const blocks: LogseqBlockNode[] = [
      {
        uuid: '1',
        content: '# Intro',
        children: [
          { uuid: '1a', content: 'Visible bullet', children: [] },
          {
            uuid: '1b',
            content: 'Notes:',
            children: [
              { uuid: '1c', content: 'First talking point', children: [] },
              { uuid: '1d', content: 'Second talking point', children: [] },
            ],
          },
        ],
      },
    ];
    const slides = parseBlocksToSlides(blocks, 'NotesPage');
    expect(slides[0].bodyBlocks.map((b) => b.content)).toEqual(['Visible bullet']);
    expect(slides[0].notes).toBe('First talking point\nSecond talking point');
  });

  it('propagates trailing --- divider inside H1 children to split the next sibling', () => {
    const blocks: LogseqBlockNode[] = [
      {
        uuid: '1',
        content: '# First',
        children: [
          { uuid: '1a', content: 'Body 1', children: [] },
          { uuid: 'sep', content: '---', children: [] },
        ],
      },
      { uuid: '2', content: 'Body 2 on new slide', children: [] },
    ];
    const slides = parseBlocksToSlides(blocks, 'TrailDiv');
    expect(slides).toHaveLength(2);
    expect(slides[0].bodyBlocks.map((b) => b.content)).toEqual(['Body 1']);
    expect(slides[1].bodyBlocks.map((b) => b.content)).toEqual(['Body 2 on new slide']);
  });

  it('auto-splits a single-child deep overflowing subtree', () => {
    const deepItems: LogseqBlockNode[] = Array.from({ length: 16 }, (_, i) => ({
      uuid: `d-${i}`,
      content: `Deep bullet ${i + 1}`,
      children: [],
    }));
    const blocks: LogseqBlockNode[] = [
      {
        uuid: '1',
        content: '# Deep Nest',
        children: [
          {
            uuid: '2',
            content: '## Section',
            children: [{ uuid: '3', content: '### Subsection', children: deepItems }],
          },
        ],
      },
    ];
    const slides = parseBlocksToSlides(blocks, 'DeepNest');
    expect(slides.length).toBeGreaterThanOrEqual(2);
    const total = slides.reduce(
      (sum, s) =>
        sum +
        s.bodyBlocks.reduce(
          (cs, b) => cs + b.children.reduce((gs, g) => gs + g.children.length, 0),
          0
        ),
      0
    );
    expect(total).toBe(16);
  });

  it('preserves nested children of custom blocks and extra slide lines in parseGraphPageToDeck', () => {
    const restored = parseGraphPageToDeck('Presentations/Edited', [
      {
        uuid: 's1',
        content: '# Slide One\nExtra intro line',
        children: [
          {
            uuid: 'c1',
            content: 'Parent point',
            children: [{ uuid: 'c2', content: 'Nested child', children: [] }],
          },
        ],
      },
      { uuid: 'sep', content: '---', children: [] },
    ]);
    expect(restored.slides).toHaveLength(1);
    expect(restored.slides[0].title).toBe('Slide One');
    expect(restored.slides[0].parts).toHaveLength(2);
    expect(restored.slides[0].parts[0].customMarkdown).toBe('Extra intro line');
    expect(restored.slides[0].parts[1].customMarkdown).toBe('Parent point\n- Nested child');
  });

  it('starts a new slide on inline slide:: true property in raw block text', () => {
    const blocks: LogseqBlockNode[] = [
      { uuid: '1', content: '# First', children: [{ uuid: '1a', content: 'One', children: [] }] },
      {
        uuid: '2',
        content: 'slide:: true\nCustom Slide',
        children: [{ uuid: '2a', content: 'Two', children: [] }],
      },
    ];
    const slides = parseBlocksToSlides(blocks, 'PropSlidePage');
    expect(slides).toHaveLength(2);
    expect(slides[1].title).toBe('Custom Slide');
    expect(slides[1].bodyBlocks[0].content).toBe('Two');
  });
});

describe('LogseqService embeds, graph save/load, and navigation', () => {
  const originalLogseq = (globalThis as any).logseq;

  afterEach(() => {
    (globalThis as any).logseq = originalLogseq;
  });

  it('resolves deeply nested block embeds without $ corruption or id:: leakage', async () => {
    const blocksByUuid: Record<string, LogseqBlockNode> = {
      'aaaa-1111': {
        uuid: 'aaaa-1111',
        content: 'id:: aaaa-1111\nFormula $$E = mc^2$$',
        children: [],
      },
    };
    (globalThis as any).logseq = {
      Editor: {
        getPageBlocksTree: vi.fn(async (name: string) => {
          if (name === 'BrokenPage') throw new Error('not found');
          return [
            {
              uuid: 'root',
              content: '# Math',
              children: [
                {
                  uuid: 'd1',
                  content: 'L1',
                  children: [
                    {
                      uuid: 'd2',
                      content: 'L2',
                      children: [
                        {
                          uuid: 'd3',
                          content: 'L3',
                          children: [
                            {
                              uuid: 'd4',
                              content: 'Deep ref: ((aaaa-1111)) and {{embed [[BrokenPage]]}}',
                              children: [],
                            },
                          ],
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ];
        }),
        getBlock: vi.fn(async (uuid: string) => blocksByUuid[uuid] ?? null),
      },
    };

    const svc = new LogseqService();
    const slides = await svc.fetchPageSlides('MathPage');
    const deepContent =
      slides[0].bodyBlocks[0].children[0].children[0].children[0].content;
    expect(deepContent).toContain('Formula $$E = mc^2$$');
    expect(deepContent).not.toContain('id::');
  });

  it('saveDeckToGraph preserves child order and rolls back on write failure without deleting old blocks', async () => {
    const insertedCalls: Array<{ parent: string; content: string; opts: any }> = [];
    const removedUuids: string[] = [];
    let seq = 0;

    (globalThis as any).logseq = {
      Editor: {
        getPage: vi.fn(async () => ({ name: 'Presentations/Demo' })),
        getPageBlocksTree: vi.fn(async () => [{ uuid: 'old-1', content: 'old' }]),
        appendBlockInPage: vi.fn(async (_page: string, _content: string) => ({
          uuid: `new-top-${++seq}`,
        })),
        insertBlock: vi.fn(async (parent: string, content: string, opts: any) => {
          insertedCalls.push({ parent, content, opts });
          return { uuid: `new-child-${++seq}` };
        }),
        removeBlock: vi.fn(async (uuid: string) => {
          removedUuids.push(uuid);
        }),
      },
    };

    const svc = new LogseqService();
    const deck = {
      id: 'd1',
      title: 'Demo',
      theme: 'logseq' as const,
      aspectRatio: '16:9' as const,
      updatedAt: 0,
      slides: [
        {
          id: 's1',
          title: 'Slide 1',
          parts: [
            { id: 'p1', kind: 'custom' as const, label: 'A', customMarkdown: 'First' },
            { id: 'p2', kind: 'custom' as const, label: 'B', customMarkdown: 'Second' },
          ],
        },
      ],
    };

    await svc.saveDeckToGraph(deck);
    expect(insertedCalls[0].opts).toEqual({ sibling: false });
    expect(insertedCalls[1].opts).toEqual({ sibling: true, before: false });
    expect(insertedCalls[1].parent).toBe('new-child-3');
    expect(removedUuids).toEqual(['old-1']);

    // Now simulate failure mid-save: old-1 must NOT be removed, and new-top-4 must be rolled back
    removedUuids.length = 0;
    let failCount = 0;
    (globalThis as any).logseq.Editor.appendBlockInPage = vi.fn(async () => {
      failCount++;
      if (failCount === 2) throw new Error('IPC error');
      return { uuid: 'partial-top-1' };
    });

    await expect(svc.saveDeckToGraph(deck)).rejects.toThrow('IPC error');
    expect(removedUuids).toEqual(['partial-top-1']);
  });

  it('openBlock resolves the owning page before scrolling', async () => {
    const scrollToBlockInPage = vi.fn(async () => {});
    (globalThis as any).logseq = {
      Editor: {
        getBlock: vi.fn(async () => ({ uuid: 'blk-1', page: { id: 42 } })),
        getPage: vi.fn(async () => ({ originalName: 'Target Page' })),
        scrollToBlockInPage,
      },
      App: { pushState: vi.fn(async () => {}) },
    };

    const svc = new LogseqService();
    await svc.openBlock('blk-1');
    expect(scrollToBlockInPage).toHaveBeenCalledWith('Target Page', 'blk-1');
  });

  it('resolveDeckSlideEntry preserves extra lines on matched H1 blocks and stops at nested dividers', async () => {
    (globalThis as any).logseq = {
      Editor: {
        getBlock: vi.fn(async () => ({
          uuid: 'h1-blk',
          content: '# Intro\nLead paragraph',
          children: [
            { uuid: 'c1', content: 'First bullet', children: [] },
            { uuid: 'sep', content: '---', children: [] },
            { uuid: 'c2', content: 'Next slide bullet', children: [] },
          ],
        })),
      },
    };

    const svc = new LogseqService();
    const slides = await svc.resolveDeckSlideEntry({
      id: 'entry-1',
      title: 'Intro',
      parts: [{ id: 'p1', kind: 'block', blockUuid: 'h1-blk', label: 'Intro' }],
    });
    expect(slides).toHaveLength(1);
    expect(slides[0].bodyBlocks.map((b) => b.content)).toEqual(['Lead paragraph', 'First bullet']);
  });
});

describe('DeckStore concurrency and validation', () => {
  const originalLogseq = (globalThis as any).logseq;

  afterEach(() => {
    (globalThis as any).logseq = originalLogseq;
  });

  it('deduplicates concurrent load() and serializes rapid persist() writes', async () => {
    let persistedJson = '';
    let writeCount = 0;
    const getItem = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 15));
      return JSON.stringify([
        null,
        { id: 'existing', title: 'Saved Deck', theme: 'dark', slides: [] },
      ]);
    });
    const setItem = vi.fn(async (_key: string, val: string) => {
      const idx = ++writeCount;
      // Make first write slower than second write to test out-of-order protection
      await new Promise((r) => setTimeout(r, idx === 1 ? 25 : 2));
      persistedJson = val;
    });

    (globalThis as any).logseq = { FileStorage: { getItem, setItem } };

    const store = new DeckStore();
    const [d1, created] = await Promise.all([store.load(), store.createDeck('New Deck')]);
    expect(getItem).toHaveBeenCalledTimes(1);
    expect(d1.some((d) => d.id === 'existing')).toBe(true);
    expect(store.getDecks().some((d) => d.id === created.id)).toBe(true);

    // Fire two rapid renames without awaiting the first
    const p1 = store.renameDeck(created.id, 'Title A');
    const p2 = store.renameDeck(created.id, 'Title B');
    await Promise.all([p1, p2]);

    const finalSaved = JSON.parse(persistedJson);
    const savedCreated = finalSaved.find((d: any) => d.id === created.id);
    expect(savedCreated.title).toBe('Title B');
  });

  it('rejects non-object JSON in importDeckJson and regenerates IDs on valid import', async () => {
    (globalThis as any).logseq = {
      FileStorage: { getItem: vi.fn(async () => null), setItem: vi.fn(async () => {}) },
    };

    const store = new DeckStore();
    await expect(store.importDeckJson('null')).rejects.toThrow('Invalid deck JSON');
    await expect(store.importDeckJson('[]')).rejects.toThrow('Invalid deck JSON');

    const imported = await store.importDeckJson(
      JSON.stringify({
        id: 'orig-deck',
        title: 'Imported',
        slides: [
          {
            id: 'orig-slide',
            title: 'S1',
            parts: [{ id: 'orig-part', kind: 'custom', label: 'C', customMarkdown: 'Hi' }],
          },
        ],
      })
    );
    expect(imported.id).not.toBe('orig-deck');
    expect(imported.slides[0].id).not.toBe('orig-slide');
    expect(imported.slides[0].parts[0].id).not.toBe('orig-part');
  });

  it('replaceSlideWithSlides unpacks a slide in-place preserving surrounding slide order', async () => {
    (globalThis as any).logseq = {
      FileStorage: { getItem: vi.fn(async () => null), setItem: vi.fn(async () => {}) },
    };

    const store = new DeckStore();
    const deck = await store.createDeck('Order Test');
    const first = await store.addSlide(deck.id, 'Before');
    const middle = await store.addSlide(deck.id, 'WholePage', [
      { kind: 'page', pageName: 'WholePage', label: 'WholePage' },
    ]);
    const last = await store.addSlide(deck.id, 'After');

    const unpacked = await store.replaceSlideWithSlides(deck.id, middle!.id, [
      { title: 'Part A', parts: [{ kind: 'custom', label: 'A', customMarkdown: 'Alpha' }] },
      { title: 'Part B', parts: [{ kind: 'custom', label: 'B', customMarkdown: 'Beta' }] },
    ]);

    expect(unpacked).toHaveLength(2);
    expect(store.getDeck(deck.id)!.slides.map((s) => s.title)).toEqual([
      first!.title,
      'Part A',
      'Part B',
      last!.title,
    ]);
  });
});

describe('whole-page live sync, unpacking, drawers, tuples, and Assets.makeUrl', () => {
  const originalLogseq = (globalThis as any).logseq;

  afterEach(() => {
    (globalThis as any).logseq = originalLogseq;
  });

  it('strips :LOGBOOK: drawers outside fences while keeping :LOGBOOK: inside code blocks', () => {
    const res = stripBlockProperties(
      'DOING Ship feature\n:LOGBOOK:\nCLOCK: [2026-12-08 Tue 10:00]--[2026-12-08 Tue 10:25] =>  00:25\n:END:\nslide-layout:: two-column\n```text\n:LOGBOOK:\nkeep me\n:END:\n```'
    );
    expect(res.properties['slide-layout']).toBe('two-column');
    expect(res.clean).toContain('DOING Ship feature');
    expect(res.clean).not.toContain('CLOCK:');
    expect(res.clean).toContain('keep me');
  });

  it('hydrates BlockUUIDTuple children, supports original-name, and detects multiline/wikilink media in outline', async () => {
    (globalThis as any).logseq = {
      Editor: {
        getAllPages: vi.fn(async () => [
          { name: 'architecture notes', 'original-name': 'Architecture Notes' },
          { name: 'architecture notes' },
        ]),
        getCurrentPage: vi.fn(async () => ({ 'original-name': 'Architecture Notes' })),
        getPageBlocksTree: vi.fn(async () => [
          {
            uuid: 'p1',
            content: 'Overview caption\n![[arch_diagram.png]]',
            children: [['uuid', 'tuple-child-1']],
          },
        ]),
        getBlock: vi.fn(async (uuid: string) =>
          uuid === 'tuple-child-1'
            ? { uuid: 'tuple-child-1', content: '![demo.mp4](../assets/demo.mp4)', children: [] }
            : null
        ),
      },
    };

    const svc = new LogseqService();
    expect(await svc.listPages()).toEqual(['Architecture Notes']);
    expect(await svc.getCurrentPageName()).toBe('Architecture Notes');

    const outline = await svc.getPageOutlineBlocks('Architecture Notes');
    expect(outline).toHaveLength(2);
    expect(outline[0].kind).toBe('image');
    expect(outline[0].preview).toContain('arch_diagram.png');
    expect(outline[1].uuid).toBe('tuple-child-1');
    expect(outline[1].kind).toBe('video');

    const slides = await svc.fetchPageSlides('Architecture Notes');
    expect(slides[0].bodyBlocks[0].children[0].content).toContain('demo.mp4');
  });

  it('unpacks nested --- splits, auto-split sections, and images without dropping blocks or breaking on title rename', async () => {
    const blocksByUuid: Record<string, LogseqBlockNode> = {
      u1: {
        uuid: 'u1',
        content: '# Main Topic #slide\nLead intro',
        children: [
          { uuid: 'c1', content: 'First nested bullet', children: [] },
          { uuid: 'sep', content: '---', children: [] },
          { uuid: 'c2', content: 'Post-divider nested bullet', children: [] },
          { uuid: 'c3', content: '![chart](../assets/chart.png)', children: [] },
        ],
      },
      c1: { uuid: 'c1', content: 'First nested bullet', children: [] },
      c2: { uuid: 'c2', content: 'Post-divider nested bullet', children: [] },
      c3: { uuid: 'c3', content: '![chart](../assets/chart.png)', children: [] },
    };

    (globalThis as any).logseq = {
      Editor: {
        getPageBlocksTree: vi.fn(async () => [blocksByUuid.u1]),
        getBlock: vi.fn(async (uuid: string) => blocksByUuid[uuid] ?? null),
      },
      Assets: {
        makeUrl: vi.fn(async (rel: string) => `assets://graph/${rel}`),
      },
    };

    const svc = new LogseqService();
    const deck = {
      id: 'd-live',
      title: 'Deck',
      theme: 'logseq' as const,
      updatedAt: 0,
      slides: [
        {
          id: 'wp-1',
          title: 'SourcePage',
          parts: [{ id: 'p-1', kind: 'page' as const, pageName: 'SourcePage', label: 'SourcePage' }],
        },
      ],
    };

    const { slides, groups } = await svc.resolveExpandedDeckOutline(deck);
    expect(slides).toHaveLength(2);
    expect(groups[0].slides).toHaveLength(2);
    expect(slides[0].title).toBe('Main Topic');
    expect(slides[0].bodyBlocks.map((b) => b.content)).toEqual(['Lead intro', 'First nested bullet']);
    expect(slides[1].bodyBlocks.map((b) => b.content)).toEqual([
      'Post-divider nested bullet',
      '![chart](../assets/chart.png)',
    ]);

    const assetMap = await svc.resolveAssetUrlMap(slides, '/graph');
    expect(assetMap.get('assets/chart.png')).toBe('assets://graph/assets/chart.png');
    expect(extractSlideImageUrls(slides[1], '/graph', assetMap)).toEqual([
      'assets://graph/assets/chart.png',
    ]);

    // Unpack both expanded slides and verify every block & image resolves cleanly even after renaming title
    const unpackedSlide1Parts = slideBlocksToDeckParts(slides[0].bodyBlocks, slides[0].sourcePage);
    const unpackedSlide2Parts = slideBlocksToDeckParts(slides[1].bodyBlocks, slides[1].sourcePage);
    expect(unpackedSlide2Parts.map((p) => p.blockUuid)).toEqual(['c2', 'c3']);

    const resolvedAfterRename = await svc.resolveDeckSlideEntry({
      id: 'unpacked-1',
      title: 'Renamed Main Topic',
      parts: unpackedSlide1Parts.map((p, i) => ({ ...p, id: `up-${i}` })),
    });
    expect(resolvedAfterRename[0].bodyBlocks.map((b) => b.content)).toEqual([
      'Lead intro',
      'First nested bullet',
    ]);

    const resolvedUnpacked2 = await svc.resolveDeckSlideEntry({
      id: 'unpacked-2',
      title: 'Slide 2',
      parts: unpackedSlide2Parts.map((p, i) => ({ ...p, id: `up2-${i}` })),
    });
    expect(resolvedUnpacked2[0].bodyBlocks.map((b) => b.content)).toEqual([
      'Post-divider nested bullet',
      '![chart](../assets/chart.png)',
    ]);
  });

  it('keeps 2-3 consecutive standalone images together on one slide in a grid instead of over-splitting', () => {
    const blocks: LogseqBlockNode[] = [
      {
        uuid: '1',
        content: '# Gallery',
        children: [
          { uuid: 'b1', content: 'Key visual comparison', children: [] },
          { uuid: 'i1', content: '![A](../assets/a.png)', children: [] },
          { uuid: 'i2', content: '![[b.png]]', children: [] },
          { uuid: 'i3', content: '[[../assets/c.png]]', children: [] },
        ],
      },
    ];
    const slides = parseBlocksToSlides(blocks, 'GalleryPage');
    expect(slides).toHaveLength(1);
    expect(extractSlideImageUrls(slides[0], '/home/user/graph')).toEqual([
      'file:///home/user/graph/assets/a.png',
      'file:///home/user/graph/assets/b.png',
      'file:///home/user/graph/assets/c.png',
    ]);
  });

  it('strips {{renderer :better-mermaid}} and lifts child Mermaid block, strips hiddenTags, and skips skipBlockTags', () => {
    const blocks: LogseqBlockNode[] = [
      {
        uuid: '1',
        content: '# System Flow #reference',
        children: [
          {
            uuid: '2',
            content: '{{renderer :better-mermaid}}',
            children: [
              {
                uuid: '3',
                content: '```mermaid\nflowchart LR\n  A --> B\n```',
                children: [],
              },
            ],
          },
          { uuid: '4', content: 'Cited claim #reference and #[[card]] with #keep', children: [] },
          {
            uuid: '5',
            content: 'Internal draft #skip',
            children: [{ uuid: '6', content: 'Hidden child', children: [] }],
          },
          { uuid: '7', content: 'Inline `{{renderer :keep-in-code}}` stays', children: [] },
        ],
      },
    ];

    const filtered = parseBlocksToSlides(blocks, 'FilterPage', {
      filters: {
        stripRendererMacros: true,
        hideAllTags: false,
        hiddenTags: ['reference', 'card'],
        skipBlockTags: ['skip', 'no-slide'],
      },
    });

    expect(filtered).toHaveLength(1);
    expect(filtered[0].title).toBe('System Flow');
    // Mermaid child is lifted directly as bodyBlocks[0] with no empty {{renderer}} wrapper
    expect(filtered[0].bodyBlocks).toHaveLength(3);
    expect(filtered[0].bodyBlocks[0].content).toContain('```mermaid');
    expect(filtered[0].bodyBlocks[1].content).toBe('Cited claim and with #keep');
    expect(filtered[0].bodyBlocks[2].content).toContain('`{{renderer :keep-in-code}}`');

    // When stripRendererMacros is false, {{renderer :better-mermaid}} is preserved
    const unfiltered = parseBlocksToSlides(blocks, 'FilterPage', {
      filters: {
        stripRendererMacros: false,
        hideAllTags: false,
        hiddenTags: [],
        skipBlockTags: [],
      },
    });
    expect(unfiltered[0].bodyBlocks[0].content).toBe('{{renderer :better-mermaid}}');
    expect(unfiltered[0].bodyBlocks[2].content).toContain('Internal draft #skip');
  });
});

describe('Two-way sync helpers and single sub-slide exclusion', () => {
  const originalLogseq = (globalThis as any).logseq;

  afterEach(() => {
    (globalThis as any).logseq = originalLogseq;
  });

  it('mergeBlockContentPreservingProps preserves id::, properties, and :LOGBOOK: drawers', () => {
    const raw = 'Old text\nid:: 1234-5678\ncollapsed:: true\n:LOGBOOK:\nCLOCK: [2026-01-01]\n:END:';
    const merged = mergeBlockContentPreservingProps(raw, 'Updated body\nLine 2');
    expect(merged).toBe(
      'Updated body\nLine 2\nid:: 1234-5678\ncollapsed:: true\n:LOGBOOK:\nCLOCK: [2026-01-01]\n:END:'
    );
  });

  it('replaceBlockProperty adds, updates, and removes a single property without touching others', () => {
    const base = '# Slide Title\nid:: abc\nslide-notes:: Old note';
    expect(replaceBlockProperty(base, 'slide-notes', 'New note')).toBe(
      '# Slide Title\nid:: abc\nslide-notes:: New note'
    );
    expect(replaceBlockProperty(base, 'slide-layout', 'two-column')).toBe(
      '# Slide Title\nid:: abc\nslide-notes:: Old note\nslide-layout:: two-column'
    );
    expect(replaceBlockProperty(base, 'slide-notes', undefined)).toBe('# Slide Title\nid:: abc');
  });

  it('replaceSlideTitleInBlock preserves heading prefix, #slide tag, body lines, and properties', () => {
    expect(replaceSlideTitleInBlock('# Old Heading\nid:: 1\nExtra line', 'New Heading')).toBe(
      '# New Heading\nid:: 1\nExtra line'
    );
    expect(replaceSlideTitleInBlock('Topic #slide\nslide-layout:: cover', 'Renamed Topic')).toBe(
      'Renamed Topic #slide\nslide-layout:: cover'
    );
  });

  it('excludes a single sub-slide from a whole-page entry while keeping remaining slides live', async () => {
    (globalThis as any).logseq = {
      Editor: {
        getPageBlocksTree: vi.fn(async () => [
          { uuid: 's1', content: '# Intro', children: [{ uuid: 'b1', content: 'A', children: [] }] },
          { uuid: 's2', content: '# Details', children: [{ uuid: 'b2', content: 'B', children: [] }] },
          { uuid: 's3', content: '# Wrap', children: [{ uuid: 'b3', content: 'C', children: [] }] },
        ]),
      },
    };

    const svc = new LogseqService();
    const initial = await svc.resolveDeckSlideEntryDetailed({
      id: 'entry-1',
      title: 'DemoPage',
      parts: [{ id: 'p1', kind: 'page', pageName: 'DemoPage', label: 'DemoPage' }],
    });
    expect(initial.slides).toHaveLength(3);
    const secondKey = initial.slides[1].slideKey!;
    expect(secondKey).toBe('DemoPage::s2');

    const filtered = await svc.resolveDeckSlideEntryDetailed({
      id: 'entry-1',
      title: 'DemoPage',
      parts: [{ id: 'p1', kind: 'page', pageName: 'DemoPage', label: 'DemoPage' }],
      excludedSlideKeys: [secondKey],
    });
    expect(filtered.slides.map((s) => s.title)).toEqual(['Intro', 'Wrap']);
    expect(filtered.excludedSlides).toEqual([{ slideKey: 'DemoPage::s2', title: 'Details' }]);
  });

  it('round-trips excludedSlideKeys through graph page serialization and detects flexible tables', () => {
    expect(hasMarkdownTable('  | A | B |\n  |---+---|\n  | 1 | 2 |')).toBe(true);
    expect(hasMarkdownTable('A | B\n--- | ---\n1 | 2')).toBe(true);

    const blocks = buildDeckGraphBlocks({
      id: 'd1',
      title: 'Synced Deck',
      theme: 'dark',
      aspectRatio: '16:9',
      updatedAt: 0,
      slides: [
        {
          id: 'e1',
          title: 'DemoPage',
          parts: [{ id: 'p1', kind: 'page', pageName: 'DemoPage', label: 'DemoPage' }],
          excludedSlideKeys: ['DemoPage::s2'],
        },
      ],
    });
    const parsed = parseGraphPageToDeck(
      'Presentations/Synced Deck',
      blocks.map((b, i) => ({
        uuid: `g-${i}`,
        content: b.content,
        children: (b.children ?? []).map((c, j) => ({
          uuid: `g-${i}-${j}`,
          content: c.content,
          children: [],
        })),
      }))
    );
    expect(parsed.slides[0].excludedSlideKeys).toEqual(['DemoPage::s2']);
  });

  it('DeckStore.addSlide inserts at explicit index (after current slide) or appends at end by default', async () => {
    (globalThis as any).logseq = {
      FileStorage: { getItem: vi.fn(async () => null), setItem: vi.fn(async () => {}) },
    };

    const store = new DeckStore();
    const deck = await store.createDeck('Insert Order');
    await store.addSlide(deck.id, 'First');
    await store.addSlide(deck.id, 'Last');
    await store.addSlide(deck.id, 'After First', [], undefined, undefined, 1);
    await store.addSlide(deck.id, 'At Bottom');

    expect(store.getDeck(deck.id)?.slides.map((s) => s.title)).toEqual([
      'First',
      'After First',
      'Last',
      'At Bottom',
    ]);
  });

  it('replaceBlockProperty and replaceSlideTitleInBlock ignore :LOGBOOK: drawer contents', () => {
    const raw = [
      ':LOGBOOK:',
      'CLOCK: [2026-01-01 Thu 10:00:00]',
      'slide-notes:: fake note inside logbook',
      ':END:',
      '# Old Title #slide',
      'slide-notes:: real note',
    ].join('\n');

    const withNewProp = replaceBlockProperty(raw, 'slide-notes', 'updated note');
    expect(withNewProp).toContain('slide-notes:: fake note inside logbook');
    expect(withNewProp).toContain('slide-notes:: updated note');
    expect(withNewProp).not.toContain('slide-notes:: real note');

    const withNewTitle = replaceSlideTitleInBlock(raw, 'New Title');
    expect(withNewTitle).toContain('CLOCK: [2026-01-01 Thu 10:00:00]');
    expect(withNewTitle).toContain('# New Title #slide');
    expect(withNewTitle).not.toContain('# Old Title');
  });

  it('DeckStore.movePartToSlide moves parts between slides and rejects invalid targets', async () => {
    (globalThis as any).logseq = {
      FileStorage: { getItem: vi.fn(async () => null), setItem: vi.fn(async () => {}) },
    };

    const store = new DeckStore();
    const deck = await store.createDeck('Cross-Slide Move');
    const s1 = (await store.addSlide(deck.id, 'Slide 1', [
      { kind: 'custom', label: 'A', customMarkdown: 'A' },
      { kind: 'custom', label: 'B', customMarkdown: 'B' },
    ]))!;
    const s2 = (await store.addSlide(deck.id, 'Slide 2', [
      { kind: 'custom', label: 'C', customMarkdown: 'C' },
    ]))!;

    const movedDown = await store.movePartToSlide(deck.id, s1.id, s1.parts[1].id, s2.id, 0);
    expect(movedDown).toBe(true);
    expect(s1.parts.map((p) => p.label)).toEqual(['A']);
    expect(s2.parts.map((p) => p.label)).toEqual(['B', 'C']);

    const movedUp = await store.movePartToSlide(deck.id, s2.id, s2.parts[0].id, s1.id);
    expect(movedUp).toBe(true);
    expect(s1.parts.map((p) => p.label)).toEqual(['A', 'B']);
    expect(s2.parts.map((p) => p.label)).toEqual(['C']);

    expect(await store.movePartToSlide(deck.id, s1.id, s1.parts[0].id, s1.id)).toBe(false);
    expect(await store.movePartToSlide(deck.id, s1.id, 'missing', s2.id)).toBe(false);
  });
});
