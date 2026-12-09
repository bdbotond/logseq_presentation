import { marked } from 'marked';
import katex from 'katex';
import hljs from 'highlight.js/lib/common';
import type { SlideBlockItem, SlideNode } from '../types';
import {
  classifyAssetKind,
  countStandaloneImageBlockItems,
  hasMarkdownTable,
  isTableHeaderCandidate,
  isTableSeparatorLine,
  parseMarkdownMediaTarget,
  parseWikilinkMediaTarget,
  resolveAssetPath,
  resolveFallbackFileUrl,
  type MediaKind,
} from '../services/slideParser';

let mermaidModule: any = null;
let lastMermaidTheme: 'light' | 'dark' | null = null;
let mermaidCounter = 0;
let placeholderNonce = 0;

let activeRenderGraphPath: string | undefined;
let activeRenderAssetMap: ReadonlyMap<string, string> | undefined;

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function isSafeUrl(url: string): boolean {
  const cleaned = url.replace(/[\u0000-\u0020]+/g, '').trim().toLowerCase();
  if (!cleaned) return false;
  if (/^(?:javascript|vbscript):/.test(cleaned)) return false;
  if (
    cleaned.startsWith('data:') &&
    !/^data:(?:image\/(?:png|jpe?g|gif|webp|avif|bmp|ico|svg\+xml)|video\/(?:mp4|webm|ogg)|audio\/(?:mpeg|mp3|wav|ogg|aac|mp4|flac)|application\/pdf);/i.test(
      cleaned
    )
  ) {
    return false;
  }
  return true;
}

function buildMediaHtml(opts: {
  rawPath: string;
  alt?: string;
  title?: string | null;
  widthPx?: number;
  heightPx?: number;
  isWikilink?: boolean;
  graphPath?: string;
  assetUrlMap?: ReadonlyMap<string, string>;
  forceKind?: MediaKind;
}): { isBlock: boolean; html: string } | null {
  const resolved = resolveAssetPath(
    opts.rawPath,
    opts.graphPath,
    opts.assetUrlMap,
    Boolean(opts.isWikilink)
  );
  if (!resolved || !isSafeUrl(resolved)) return null;

  const fallback = resolveFallbackFileUrl(opts.rawPath, opts.graphPath, Boolean(opts.isWikilink));
  const fallbackAttr =
    fallback && fallback !== resolved && isSafeUrl(fallback)
      ? ` data-fallback-src="${escapeHtml(fallback)}"`
      : '';
  const titleAttr = opts.title ? ` title="${escapeHtml(opts.title)}"` : '';
  const styles: string[] = [];
  if (opts.heightPx && opts.heightPx > 0) styles.push(`height:${opts.heightPx}px`);
  if (opts.widthPx && opts.widthPx > 0) styles.push(`width:${opts.widthPx}px`);
  const styleAttr = styles.length ? ` style="${styles.join(';')}"` : '';

  const kind = opts.forceKind ?? classifyAssetKind(opts.rawPath, 'image');
  if (kind === 'video') {
    return {
      isBlock: true,
      html: `<div class="lsp-video"><video controls preload="metadata" src="${escapeHtml(resolved)}"${fallbackAttr}${styleAttr}></video></div>`,
    };
  }
  if (kind === 'audio') {
    return {
      isBlock: true,
      html: `<div class="lsp-audio"><audio controls preload="metadata" src="${escapeHtml(resolved)}"${fallbackAttr}></audio></div>`,
    };
  }
  if (kind === 'pdf') {
    const label = opts.alt || opts.title || opts.rawPath.split(/[\\/]/).pop() || 'PDF Document';
    return {
      isBlock: true,
      html: `<div class="lsp-pdf-embed"><iframe src="${escapeHtml(resolved)}" title="${escapeHtml(label)}"${styleAttr}></iframe></div>`,
    };
  }

  return {
    isBlock: false,
    html: `<img src="${escapeHtml(resolved)}"${fallbackAttr} alt="${escapeHtml(opts.alt || '')}" class="lsp-img"${titleAttr}${styleAttr} />`,
  };
}

marked.use({
  gfm: true,
  breaks: true,
  renderer: {
    html({ text }: { text: string }) {
      return escapeHtml(text);
    },
    link({ href, title, tokens }: { href: string; title?: string | null; tokens: any[] }) {
      const label = this.parser.parseInline(tokens);
      if (!href || !isSafeUrl(href)) {
        return label;
      }
      const titleAttr = title ? ` title="${escapeHtml(title)}"` : '';
      const targetAttr = /^https?:/i.test(href) ? ' target="_blank" rel="noopener noreferrer"' : '';
      return `<a href="${escapeHtml(href)}"${titleAttr}${targetAttr}>${label}</a>`;
    },
    image({ href, title, text }: { href: string; title?: string | null; text: string }) {
      if (!href) return escapeHtml(text || '');
      const rendered = buildMediaHtml({
        rawPath: href,
        alt: text || '',
        title,
        graphPath: activeRenderGraphPath,
        assetUrlMap: activeRenderAssetMap,
      });
      if (!rendered) return escapeHtml(text || '');
      return rendered.html;
    },
    code({ text, lang }: { text: string; lang?: string }) {
      const language = (lang || '').trim().split(/\s+/)[0];
      let highlighted: string;
      let resolvedLang = language;
      try {
        if (language && hljs.getLanguage(language)) {
          highlighted = hljs.highlight(text, { language }).value;
        } else {
          const auto = hljs.highlightAuto(text);
          highlighted = auto.value;
          resolvedLang = auto.language || '';
        }
      } catch {
        highlighted = escapeHtml(text);
      }
      const cls = resolvedLang ? `hljs language-${escapeHtml(resolvedLang)}` : 'hljs';
      return `<pre class="lsp-code-block"><code class="${cls}">${highlighted}</code></pre>\n`;
    },
  },
});

function renderMath(
  src: string,
  addInline: (html: string) => string,
  addBlock: (html: string) => string
): string {
  let out = src.replace(/\$\$([\s\S]+?)\$\$/g, (match, tex, offset: number, full: string) => {
    const lineStart = full.lastIndexOf('\n', offset) + 1;
    const lineEndIdx = full.indexOf('\n', offset + match.length);
    const lineEnd = lineEndIdx === -1 ? full.length : lineEndIdx;
    const containingLine = full.slice(lineStart, lineEnd);
    const insideTableRow = !match.includes('\n') && containingLine.includes('|');
    try {
      if (insideTableRow) {
        return addInline(
          katex.renderToString(tex.trim(), {
            displayMode: false,
            throwOnError: false,
          })
        );
      }
      return `\n\n${addBlock(
        `<div class="lsp-math-block">${katex.renderToString(tex.trim(), {
          displayMode: true,
          throwOnError: false,
        })}</div>`
      )}\n\n`;
    } catch {
      return insideTableRow
        ? addInline(`<code>${escapeHtml(tex)}</code>`)
        : `\n\n${addBlock(`<pre>${escapeHtml(tex)}</pre>`)}\n\n`;
    }
  });

  out = out.replace(/(?<!\\)\$(?!\s)((?:\\.|[^\\\n$])+?(?<!\s))\$(?![0-9])/g, (_, tex) => {
    try {
      return addInline(
        katex.renderToString(tex.trim(), {
          displayMode: false,
          throwOnError: false,
        })
      );
    } catch {
      return addInline(`<code>${escapeHtml(tex)}</code>`);
    }
  });

  return out;
}

function normalizeTableSeparator(line: string): string {
  // Convert Org-mode table dividers (|---+---| or |===+===|) to valid GFM table separators
  return line.trim().replace(/\+/g, '|').replace(/=/g, '-');
}

export function normalizeMarkdownTables(src: string): string {
  if (!src.includes('|')) return src;
  const lines = src.split(/\r?\n/);
  const out: string[] = [];
  let inFence = false;
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      out.push(line);
      i++;
      continue;
    }

    if (
      !inFence &&
      i + 1 < lines.length &&
      isTableHeaderCandidate(line) &&
      isTableSeparatorLine(lines[i + 1])
    ) {
      // Ensure a blank line precedes the table so GFM parses it even when text comes right before
      if (out.length > 0 && out[out.length - 1].trim() !== '') {
        out.push('');
      }
      out.push(line.trim());
      out.push(normalizeTableSeparator(lines[i + 1]));
      i += 2;

      while (i < lines.length) {
        const row = lines[i];
        if (/^\s*```/.test(row)) break;
        const trimmedRow = row.trim();
        if (!trimmedRow || !trimmedRow.includes('|')) break;
        // Skip extra Org-mode mid-table horizontal rules like |---+---|
        if (isTableSeparatorLine(trimmedRow)) {
          i++;
          continue;
        }
        out.push(trimmedRow);
        i++;
      }

      if (i < lines.length && lines[i].trim() !== '') {
        out.push('');
      }
      continue;
    }

    out.push(line);
    i++;
  }

  return out.join('\n');
}

function readHtmlAttr(attrs: string, name: string): string | undefined {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>"']+))`, 'i');
  const m = attrs.match(re);
  return m ? (m[1] ?? m[2] ?? m[3]) : undefined;
}

function preprocessLogseqSyntax(
  raw: string,
  graphPath: string | undefined,
  assetUrlMap: ReadonlyMap<string, string> | undefined,
  addInline: (html: string) => string,
  addBlock: (html: string) => string,
  hideAllTags = false
): string {
  let text = raw;

  const emitMedia = (rendered: { isBlock: boolean; html: string } | null, fallbackAlt = ''): string => {
    if (!rendered) return escapeHtml(fallbackAlt);
    return rendered.isBlock ? `\n\n${addBlock(rendered.html)}\n\n` : addInline(rendered.html);
  };

  // Safe raw HTML <img ...> tags (reject any tag containing inline on*= event handlers)
  text = text.replace(/<img\b([^>]*)>/gi, (full, attrStr: string) => {
    if (/\bon[a-z]+\s*=/i.test(attrStr)) {
      return full;
    }
    const src = readHtmlAttr(attrStr, 'src');
    if (!src) return full;
    const alt = readHtmlAttr(attrStr, 'alt') ?? '';
    const title = readHtmlAttr(attrStr, 'title');
    const widthRaw = readHtmlAttr(attrStr, 'width');
    const heightRaw = readHtmlAttr(attrStr, 'height');
    const widthPx = widthRaw && /^\d+$/.test(widthRaw) ? Number(widthRaw) : undefined;
    const heightPx = heightRaw && /^\d+$/.test(heightRaw) ? Number(heightRaw) : undefined;
    const rendered = buildMediaHtml({
      rawPath: src,
      alt,
      title,
      widthPx,
      heightPx,
      graphPath,
      assetUrlMap,
    });
    return rendered ? emitMedia(rendered, alt) : full;
  });

  // Handle Logseq media with attributes: ![alt](path){:height 200, :width 300}
  text = text.replace(
    /!\[((?:[^\[\]\n]|\[[^\[\]\n]*\])*)\]\(((?:[^()\n]|\([^()\n]*\))+)\)\{([^}\n]+)\}/g,
    (_, alt: string, rawTarget: string, attrs: string) => {
      const { url, title } = parseMarkdownMediaTarget(rawTarget);
      const heightMatch = attrs.match(/:height\s+(\d+)/);
      const widthMatch = attrs.match(/:width\s+(\d+)/);
      return emitMedia(
        buildMediaHtml({
          rawPath: url,
          alt,
          title,
          heightPx: heightMatch ? Number(heightMatch[1]) : undefined,
          widthPx: widthMatch ? Number(widthMatch[1]) : undefined,
          graphPath,
          assetUrlMap,
        }),
        alt
      );
    }
  );

  // Standard markdown media ![alt](path) (images, dragged .mp4/.mp3/.pdf, <angle paths>, "titles")
  text = text.replace(
    /!\[((?:[^\[\]\n]|\[[^\[\]\n]*\])*)\]\(((?:[^()\n]|\([^()\n]*\))+)\)/g,
    (_, alt: string, rawTarget: string) => {
      const { url, title } = parseMarkdownMediaTarget(rawTarget);
      return emitMedia(
        buildMediaHtml({
          rawPath: url,
          alt,
          title,
          graphPath,
          assetUrlMap,
        }),
        alt
      );
    }
  );

  // Wikilink media embeds ![[image.png]] or ![[../assets/image.png|400]]
  text = text.replace(/!\[\[([^\]]+)\]\]/g, (_, inner: string) => {
    const { rawPath, label, widthPx } = parseWikilinkMediaTarget(inner);
    return emitMedia(
      buildMediaHtml({
        rawPath,
        alt: label || rawPath.split(/[\\/]/).pop() || '',
        widthPx,
        isWikilink: true,
        graphPath,
        assetUrlMap,
      }),
      label || rawPath
    );
  });

  // Video & PDF embeds {{video url}}, {{youtube url}}, {{pdf url}}
  text = text.replace(/\{\{(video|youtube|pdf)\s+([^}]+)\}\}/gi, (_, macroKind: string, url: string) => {
    const cleanUrl = url.trim();
    if (macroKind.toLowerCase() === 'pdf') {
      return emitMedia(
        buildMediaHtml({
          rawPath: cleanUrl,
          alt: cleanUrl.split(/[\\/]/).pop() || 'PDF',
          graphPath,
          assetUrlMap,
          forceKind: 'pdf',
        })
      );
    }
    const ytMatch = cleanUrl.match(
      /(?:youtube(?:-nocookie)?\.com\/(?:watch\?(?:[^#\s]*&)?v=|embed\/|shorts\/)|youtu\.be\/)([a-zA-Z0-9_-]{6,})/
    );
    if (ytMatch) {
      return `\n\n${addBlock(
        `<div class="lsp-video"><iframe src="https://www.youtube.com/embed/${ytMatch[1]}" referrerpolicy="strict-origin-when-cross-origin" frameborder="0" allowfullscreen></iframe></div>`
      )}\n\n`;
    }
    const resolved = resolveAssetPath(cleanUrl, graphPath, assetUrlMap);
    if (!isSafeUrl(resolved)) return '';
    const fallback = resolveFallbackFileUrl(cleanUrl, graphPath);
    const fallbackAttr =
      fallback && fallback !== resolved && isSafeUrl(fallback)
        ? ` data-fallback-src="${escapeHtml(fallback)}"`
        : '';
    return `\n\n${addBlock(
      `<div class="lsp-video"><video controls preload="metadata" src="${escapeHtml(resolved)}"${fallbackAttr}></video></div>`
    )}\n\n`;
  });

  // Task status markers at start
  text = text.replace(
    /^(TODO|DOING|DONE|LATER|NOW|WAITING|CANCELED)\s+/gm,
    (_, status) => `${addInline(`<span class="lsp-task lsp-task-${status}">${status}</span>`)} `
  );

  // Highlights ==text== or ^^text^^ (require non-space boundaries so `a == b && c == d` is untouched)
  text = text.replace(
    /==(?=\S)((?:(?!==)[^\n])*?\S)==|\^\^(?=\S)((?:(?!\^\^)[^\n])*?\S)\^\^/g,
    (_, a, b) => addInline(`<mark class="lsp-mark">${escapeHtml(a ?? b)}</mark>`)
  );

  // Multi-word tags #[[multi word tag]] (handle before [[Page]] references)
  text = text.replace(/(^|\s)#\[\[([^\]]+)\]\]/g, (_, pre: string, tag: string) => {
    if (hideAllTags) return pre;
    return `${pre}${addInline(`<span class="lsp-tag">#${escapeHtml(tag)}</span>`)}`;
  });

  // Org / bracket media links [[../assets/foo.png]] or [[file:../assets/doc.pdf]] before page refs
  text = text.replace(/\[\[([^\]]+)\]\]/g, (_, inner: string) => {
    const trimmedInner = inner.trim();
    const hasFileScheme = /^file:(?!\/\/)/i.test(trimmedInner);
    const { rawPath, label, widthPx } = parseWikilinkMediaTarget(trimmedInner);
    const mediaKind = classifyAssetKind(rawPath, null);
    if (
      rawPath &&
      mediaKind &&
      (hasFileScheme || /[\\/]/.test(rawPath) || /^assets\b/i.test(rawPath))
    ) {
      const rendered = buildMediaHtml({
        rawPath,
        alt: label || rawPath.split(/[\\/]/).pop() || '',
        widthPx,
        graphPath,
        assetUrlMap,
      });
      if (rendered) {
        return emitMedia(rendered, label || rawPath);
      }
    }
    const safe = escapeHtml(inner);
    return addInline(`<span class="lsp-page-ref" data-page-ref="${safe}">${safe}</span>`);
  });

  // Tags #tag (only when preceded by start/whitespace, never markdown headings, pure numbers, or hex colors)
  text = text.replace(/(^|\s)#([a-zA-Z0-9_/-]+)/g, (match, pre: string, tag: string) => {
    if (/^\d+$/.test(tag) || /^(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(tag)) {
      return match;
    }
    if (hideAllTags) return pre;
    return `${pre}${addInline(`<span class="lsp-tag">#${escapeHtml(tag)}</span>`)}`;
  });

  if (hideAllTags) {
    text = text.replace(/[ \t]{2,}/g, ' ').replace(/[ \t]+$/gm, '');
  }

  return text;
}

export function renderMarkdownText(
  raw: string,
  graphPath?: string,
  assetUrlMap?: ReadonlyMap<string, string>,
  hideAllTags = false
): string {
  const nonce = ++placeholderNonce;
  const mermaidBlocks: string[] = [];
  const codeBlocks: string[] = [];
  const inlineCodes: string[] = [];
  const safeInline: string[] = [];
  const safeBlock: string[] = [];

  const addInline = (html: string): string => {
    const idx = safeInline.length;
    safeInline.push(html);
    return `@@LSP${nonce}_INLINE_${idx}@@`;
  };
  const addBlock = (html: string): string => {
    const idx = safeBlock.length;
    safeBlock.push(html);
    return `@@LSP${nonce}_BLOCK_${idx}@@`;
  };

  // 1. Extract mermaid blocks
  let text = raw.replace(/```mermaid\s*\n([\s\S]*?)```/gi, (_, code) => {
    const idx = mermaidBlocks.length;
    mermaidBlocks.push(code.trim());
    return `\n\n@@LSP${nonce}_MERMAID_${idx}@@\n\n`;
  });

  // 2. Protect fenced code blocks from Logseq/math transforms
  text = text.replace(/```[\s\S]*?```/g, (match) => {
    const idx = codeBlocks.length;
    codeBlocks.push(match);
    return `@@LSP${nonce}_CODEBLOCK_${idx}@@`;
  });

  // 3. Protect inline code spans (including multi-backtick spans)
  text = text.replace(/(`+)(?!`)(?:(?!\1)[^\n])+?(?<!`)\1(?!`)/g, (match) => {
    const idx = inlineCodes.length;
    inlineCodes.push(match);
    return `@@LSP${nonce}_INLINECODE_${idx}@@`;
  });

  // 4. Render math before Logseq syntax so LaTeX is not mangled by ==, ^^, #, [[...]]
  text = renderMath(text, addInline, addBlock);
  text = preprocessLogseqSyntax(text, graphPath, assetUrlMap, addInline, addBlock, hideAllTags);
  text = normalizeMarkdownTables(text);

  // 5. Restore protected code blocks before marked parses markdown
  if (codeBlocks.length > 0 || inlineCodes.length > 0) {
    text = text.replace(
      new RegExp(`@@LSP${nonce}_(CODEBLOCK|INLINECODE)_(\\d+)@@`, 'g'),
      (_, kind: string, idxStr: string) =>
        kind === 'CODEBLOCK' ? codeBlocks[Number(idxStr)] : inlineCodes[Number(idxStr)]
    );
  }

  const prevGraphPath = activeRenderGraphPath;
  const prevAssetMap = activeRenderAssetMap;
  activeRenderGraphPath = graphPath;
  activeRenderAssetMap = assetUrlMap;
  let html: string;
  try {
    html = marked.parse(text) as string;
  } finally {
    activeRenderGraphPath = prevGraphPath;
    activeRenderAssetMap = prevAssetMap;
  }

  // 6. Restore trusted generated HTML & mermaid blocks after marked sanitizes raw HTML
  if (safeBlock.length > 0 || mermaidBlocks.length > 0) {
    html = html.replace(
      new RegExp(`(?:<p>)?@@LSP${nonce}_(BLOCK|MERMAID)_(\\d+)@@(?:</p>)?`, 'g'),
      (_, kind: string, idxStr: string) => {
        const idx = Number(idxStr);
        if (kind === 'BLOCK') return safeBlock[idx];
        const id = `lsp-mermaid-${++mermaidCounter}`;
        return `<div class="mermaid lsp-mermaid" id="${id}">${escapeHtml(mermaidBlocks[idx])}</div>`;
      }
    );
  }
  if (safeInline.length > 0) {
    html = html.replace(
      new RegExp(`@@LSP${nonce}_INLINE_(\\d+)@@`, 'g'),
      (_, idxStr: string) => safeInline[Number(idxStr)]
    );
  }

  // Remove empty markdown list items (e.g. from custom markdown with bare `- `)
  html = html.replace(/<li>\s*(?:<p>\s*<\/p>\s*)*<\/li>/gi, '');
  html = html.replace(/<(ul|ol)>\s*<\/\1>/gi, '');

  return html;
}

function isEmptyRenderedHtml(html: string): boolean {
  if (!html || !html.trim()) return true;
  if (/<(?:img|video|audio|iframe|svg|canvas|table|hr|pre)\b/i.test(html)) {
    return false;
  }
  const plain = html
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/[\s\u200B-\u200D\uFEFF]+/g, '');
  return plain.length === 0;
}

function isHeadingBlock(content: string): RegExpMatchArray | null {
  return content.trim().match(/^(#{2,6})\s+(.+)$/);
}

function isStandaloneRichBlock(content: string): boolean {
  const trimmed = content.trim();
  if (!trimmed) return false;
  if (/^```/.test(trimmed)) return true; // code or mermaid
  if (hasMarkdownTable(trimmed)) return true; // markdown / Org table
  if (countStandaloneImageBlockItems(trimmed) > 0) return true; // standalone image(s)
  if (
    /^!\[((?:[^\[\]\n]|\[[^\[\]\n]*\])*)\]\(((?:[^()\n]|\([^()\n]*\))+)\)(?:\{[^}\n]+\})?$/.test(
      trimmed
    )
  ) {
    return true; // standalone markdown media (video/audio/pdf)
  }
  if (/^!\[\[[^\]]+\]\]$/.test(trimmed)) return true; // standalone wikilink media
  if (/^\$\$[\s\S]+\$\$$/.test(trimmed)) return true; // display math
  if (/^\{\{(?:video|youtube|pdf)\s+[^}]+\}\}$/i.test(trimmed)) return true; // video/pdf embed
  if (/^>/.test(trimmed)) return true; // blockquote
  return false;
}

function renderNestedBulletItems(
  blocks: SlideBlockItem[],
  graphPath?: string,
  assetUrlMap?: ReadonlyMap<string, string>,
  hideAllTags = false
): string {
  if (blocks.length === 0) return '';
  return blocks
    .map((block) => {
      const contentHtml = renderMarkdownText(block.content, graphPath, assetUrlMap, hideAllTags);
      const childItemsHtml = renderNestedBulletItems(block.children, graphPath, assetUrlMap, hideAllTags);
      if (isEmptyRenderedHtml(contentHtml)) {
        // Lift non-empty children without rendering an empty bullet point
        return childItemsHtml;
      }
      const childrenHtml = childItemsHtml ? `<ul class="lsp-bullet-list">${childItemsHtml}</ul>` : '';
      const uuidAttr = block.uuid ? ` data-block-uuid="${escapeHtml(block.uuid)}"` : '';
      return `<li class="lsp-bullet-item"${uuidAttr}><div class="lsp-bullet-content">${contentHtml}</div>${childrenHtml}</li>`;
    })
    .filter(Boolean)
    .join('');
}

function renderNestedBullets(
  blocks: SlideBlockItem[],
  graphPath?: string,
  assetUrlMap?: ReadonlyMap<string, string>,
  hideAllTags = false
): string {
  const items = renderNestedBulletItems(blocks, graphPath, assetUrlMap, hideAllTags);
  if (!items) return '';
  return `<ul class="lsp-bullet-list">${items}</ul>`;
}

function renderBodyBlocks(
  blocks: SlideBlockItem[],
  graphPath?: string,
  assetUrlMap?: ReadonlyMap<string, string>,
  hideAllTags = false
): string {
  if (blocks.length === 0) return '';

  const parts: string[] = [];
  let bulletBuffer: SlideBlockItem[] = [];
  let imageGridBuffer: string[] = [];

  const flushBullets = () => {
    if (bulletBuffer.length === 0) return;
    const bulletsHtml = renderNestedBullets(bulletBuffer, graphPath, assetUrlMap, hideAllTags);
    if (bulletsHtml) parts.push(bulletsHtml);
    bulletBuffer = [];
  };

  const flushImageGrid = () => {
    if (imageGridBuffer.length === 0) return;
    if (imageGridBuffer.length === 1) {
      parts.push(`<div class="lsp-rich-block lsp-image-single">${imageGridBuffer[0]}</div>`);
    } else {
      const cols = imageGridBuffer.length === 2 || imageGridBuffer.length === 4 ? 2 : 3;
      const cells = imageGridBuffer
        .map((imgHtml) => `<div class="lsp-image-cell">${imgHtml}</div>`)
        .join('');
      parts.push(`<div class="lsp-rich-block lsp-image-grid lsp-image-grid-${cols}">${cells}</div>`);
    }
    imageGridBuffer = [];
  };

  for (const block of blocks) {
    const standaloneImgCount =
      block.children.length === 0 ? countStandaloneImageBlockItems(block.content) : 0;
    if (standaloneImgCount > 0) {
      flushBullets();
      const lines = block.content
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      for (const line of lines) {
        const renderedLine = renderMarkdownText(line, graphPath, assetUrlMap, hideAllTags).replace(
          /^<p>|<\/p>\s*$/g,
          ''
        );
        imageGridBuffer.push(renderedLine);
      }
      continue;
    }

    const headingMatch = isHeadingBlock(block.content);
    if (headingMatch) {
      flushBullets();
      flushImageGrid();
      const level = Math.min(6, headingMatch[1].length);
      const headingText = renderMarkdownText(
        headingMatch[2],
        graphPath,
        assetUrlMap,
        hideAllTags
      ).replace(/^<p>|<\/p>\s*$/g, '');
      const cls = level === 2 ? 'lsp-subtitle' : 'lsp-subsubtitle';
      const childrenHtml = renderBodyBlocks(block.children, graphPath, assetUrlMap, hideAllTags);
      const uuidAttr = block.uuid ? ` data-block-uuid="${escapeHtml(block.uuid)}"` : '';
      if (isEmptyRenderedHtml(headingText)) {
        if (childrenHtml) parts.push(childrenHtml);
      } else {
        parts.push(
          `<div class="lsp-section"${uuidAttr}><h${level} class="${cls}">${headingText}</h${level}>${childrenHtml}</div>`
        );
      }
      continue;
    }

    if (isStandaloneRichBlock(block.content)) {
      flushBullets();
      flushImageGrid();
      const richHtml = renderMarkdownText(block.content, graphPath, assetUrlMap, hideAllTags);
      const childrenHtml = renderBodyBlocks(block.children, graphPath, assetUrlMap, hideAllTags);
      const uuidAttr = block.uuid ? ` data-block-uuid="${escapeHtml(block.uuid)}"` : '';
      if (!isEmptyRenderedHtml(richHtml) || childrenHtml) {
        parts.push(`<div class="lsp-rich-block"${uuidAttr}>${richHtml}${childrenHtml}</div>`);
      }
      continue;
    }

    flushImageGrid();
    bulletBuffer.push(block);
  }

  flushBullets();
  flushImageGrid();
  return parts.join('\n');
}

function renderTwoColumnBody(
  blocks: SlideBlockItem[],
  graphPath?: string,
  assetUrlMap?: ReadonlyMap<string, string>,
  hideAllTags = false
): string {
  const rich: SlideBlockItem[] = [];
  const text: SlideBlockItem[] = [];
  for (const b of blocks) {
    if (isStandaloneRichBlock(b.content)) rich.push(b);
    else text.push(b);
  }
  let leftBlocks: SlideBlockItem[];
  let rightBlocks: SlideBlockItem[];
  if (text.length > 0 && rich.length > 0) {
    leftBlocks = text;
    rightBlocks = rich;
  } else {
    const mid = Math.ceil(blocks.length / 2);
    leftBlocks = blocks.slice(0, mid);
    rightBlocks = blocks.slice(mid);
  }
  return `
    <div class="lsp-columns">
      <div class="lsp-col">${renderBodyBlocks(leftBlocks, graphPath, assetUrlMap, hideAllTags)}</div>
      <div class="lsp-col">${renderBodyBlocks(rightBlocks, graphPath, assetUrlMap, hideAllTags)}</div>
    </div>
  `;
}

export interface SlideRenderMeta {
  deckTitle?: string;
  slideIndex?: number;
  slideTotal?: number;
  assetUrlMap?: ReadonlyMap<string, string>;
  hideAllTags?: boolean;
}

export function renderSlideHtml(
  slide: SlideNode,
  graphPath?: string,
  meta?: SlideRenderMeta
): string {
  const assetUrlMap = meta?.assetUrlMap;
  const hideAllTags = Boolean(meta?.hideAllTags);
  const titleHtml = renderMarkdownText(slide.title, graphPath, assetUrlMap, hideAllTags).replace(
    /^<p>|<\/p>\s*$/g,
    ''
  );

  const layout = slide.layout ?? 'default';
  const bodyHtml =
    layout === 'two-column' && slide.bodyBlocks.length >= 2
      ? renderTwoColumnBody(slide.bodyBlocks, graphPath, assetUrlMap, hideAllTags)
      : renderBodyBlocks(slide.bodyBlocks, graphPath, assetUrlMap, hideAllTags);

  let footerHtml = '';
  if (layout !== 'cover' && meta && (meta.deckTitle || meta.slideTotal)) {
    const numText =
      meta.slideIndex !== undefined && meta.slideTotal
        ? `${meta.slideIndex + 1} / ${meta.slideTotal}`
        : '';
    footerHtml = `
      <footer class="lsp-slide-footer">
        <span class="lsp-slide-footer-title">${escapeHtml(meta.deckTitle || '')}</span>
        <span class="lsp-slide-footer-num">${numText}</span>
      </footer>
    `;
  }

  return `
    <div class="lsp-slide-inner lsp-layout-${layout}">
      <h1 class="lsp-slide-title">${titleHtml}</h1>
      <div class="lsp-slide-body">${bodyHtml}</div>
      ${footerHtml}
    </div>
  `;
}

export function attachAssetFallbackHandler(container: HTMLElement): void {
  container.addEventListener(
    'error',
    (e) => {
      const el = e.target;
      if (
        el instanceof HTMLElement &&
        (el.tagName === 'IMG' || el.tagName === 'VIDEO' || el.tagName === 'AUDIO')
      ) {
        const fallback = el.dataset.fallbackSrc;
        if (fallback && el.getAttribute('src') !== fallback) {
          el.removeAttribute('data-fallback-src');
          el.setAttribute('src', fallback);
        }
      }
    },
    true
  );
}

export async function hydrateMermaidDiagrams(
  container: HTMLElement,
  theme: 'light' | 'dark' = 'light'
): Promise<void> {
  const nodes = container.querySelectorAll<HTMLElement>('.mermaid');
  if (nodes.length === 0) return;

  try {
    if (!mermaidModule) {
      const mod = await import('mermaid');
      mermaidModule = mod.default;
    }
    if (lastMermaidTheme !== theme) {
      mermaidModule.initialize({
        startOnLoad: false,
        theme: theme === 'dark' ? 'dark' : 'default',
        securityLevel: 'strict',
      });
      lastMermaidTheme = theme;
    }
    await mermaidModule.run({ nodes: Array.from(nodes), suppressErrors: true });
  } catch (err) {
    console.warn('[Presentation] Mermaid render error:', err);
  }
}
