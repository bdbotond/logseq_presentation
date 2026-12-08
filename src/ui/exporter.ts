import type { AspectRatio, SlideNode, ThemeId } from '../types';
import { LogseqService } from '../services/logseqService';
import { getSlideFilterConfig } from '../services/settings';
import { escapeHtml, hydrateMermaidDiagrams, renderSlideHtml } from './renderer';
import {
  getAspectRatioClass,
  getThemeClasses,
  getThemePolarity,
  readLogseqHostThemeVars,
} from './themes';
import mainCss from '../styles/main.css?inline';
import katexCss from 'katex/dist/katex.min.css?inline';

export function sanitizeExportKatexCss(css: string): string {
  return css
    .replace(
      /url\(\s*(['"]?)(?:(?!\1\))[^)])*?(?:\/|^)(KaTeX_[A-Za-z0-9_]+-[A-Za-z]+)(?:-[A-Za-z0-9_-]+)?\.(woff2|woff|ttf)\1\s*\)/g,
      'url(https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/fonts/$2.$3)'
    )
    .replace(/url\(\s*(['"]?)file:\/\/[^)]+\)/gi, 'none');
}

export function inferImageMimeType(url: string): string {
  const clean = url.split(/[?#]/)[0].toLowerCase();
  if (clean.endsWith('.svg')) return 'image/svg+xml';
  if (clean.endsWith('.jpg') || clean.endsWith('.jpeg')) return 'image/jpeg';
  if (clean.endsWith('.gif')) return 'image/gif';
  if (clean.endsWith('.webp')) return 'image/webp';
  if (clean.endsWith('.avif')) return 'image/avif';
  if (clean.endsWith('.bmp')) return 'image/bmp';
  if (clean.endsWith('.ico')) return 'image/x-icon';
  return 'image/png';
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') resolve(reader.result);
      else reject(new Error('Empty FileReader result'));
    };
    reader.onerror = () => reject(reader.error ?? new Error('FileReader error'));
    reader.readAsDataURL(blob);
  });
}

function loadImageViaCanvasDataUrl(url: string, mime: string): Promise<string | null> {
  if (typeof Image === 'undefined' || typeof document === 'undefined') {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    const img = new Image();
    let settled = false;
    const finish = (val: string | null) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      resolve(val);
    };
    const timer = window.setTimeout(() => finish(null), 2500);
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      try {
        const w = img.naturalWidth || img.width;
        const h = img.naturalHeight || img.height;
        if (!w || !h) {
          finish(null);
          return;
        }
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          finish(null);
          return;
        }
        ctx.drawImage(img, 0, 0);
        const outMime = mime === 'image/svg+xml' || mime === 'image/gif' ? 'image/png' : mime;
        finish(canvas.toDataURL(outMime));
      } catch {
        finish(null);
      }
    };
    img.onerror = () => finish(null);
    img.src = url;
  });
}

async function fetchLocalUrlAsDataUrl(url: string): Promise<string | null> {
  const mime = inferImageMimeType(url);
  if (typeof fetch === 'function') {
    try {
      const resp = await fetch(url);
      if (resp.ok || resp.status === 0) {
        const rawBlob = await resp.blob();
        if (rawBlob && rawBlob.size > 0) {
          const typedBlob =
            rawBlob.type && rawBlob.type.startsWith('image/')
              ? rawBlob
              : new Blob([rawBlob], { type: mime });
          return await blobToDataUrl(typedBlob);
        }
      }
    } catch {
      // Fall back to Image + canvas below
    }
  }
  return loadImageViaCanvasDataUrl(url, mime);
}

export async function inlineLocalImagesInHtml(
  markup: string,
  forPrint = false
): Promise<string> {
  if (typeof document === 'undefined' || !markup.includes('<img')) return markup;

  const tpl = document.createElement('template');
  tpl.innerHTML = markup;
  const imgs = Array.from(tpl.content.querySelectorAll('img'));
  if (imgs.length === 0) return markup;

  const cache = new Map<string, Promise<string | null>>();
  const resolveOnce = (candidate: string): Promise<string | null> => {
    let p = cache.get(candidate);
    if (!p) {
      p = fetchLocalUrlAsDataUrl(candidate);
      cache.set(candidate, p);
    }
    return p;
  };

  await Promise.all(
    imgs.map(async (img) => {
      const src = img.getAttribute('src')?.trim() || '';
      const fallback = img.getAttribute('data-fallback-src')?.trim() || '';
      img.removeAttribute('data-fallback-src');

      if (!src || /^data:/i.test(src) || /^https?:/i.test(src)) {
        return;
      }

      const candidates = [src, fallback].filter(Boolean);
      for (const candidate of candidates) {
        const dataUrl = await resolveOnce(candidate);
        if (dataUrl) {
          img.setAttribute('src', dataUrl);
          return;
        }
      }

      // If inlining failed on standalone HTML export, prefer non-assets:// URL if available
      if (!forPrint && /^assets:/i.test(src) && fallback) {
        img.setAttribute('src', fallback);
      }
    })
  );

  return tpl.innerHTML;
}

async function renderSlidesWithMermaid(
  title: string,
  slides: SlideNode[],
  polarity: 'light' | 'dark',
  ratioClass: string,
  graphPath?: string,
  assetUrlMap?: ReadonlyMap<string, string>,
  forPrint = false,
  hideAllTags = false
): Promise<string> {
  const rawMarkup = slides
    .map(
      (s, i) => `
      <section class="lsp-export-slide ${i === 0 ? 'active' : ''}" data-index="${i}">
        <div class="lsp-slide-frame ${ratioClass}">
          ${renderSlideHtml(s, graphPath, {
            deckTitle: title,
            slideIndex: i,
            slideTotal: slides.length,
            assetUrlMap,
            hideAllTags,
          })}
        </div>
      </section>`
    )
    .join('\n');

  const inlinedMarkup = await inlineLocalImagesInHtml(rawMarkup, forPrint);

  if (!inlinedMarkup.includes('class="mermaid')) return inlinedMarkup;

  const offscreen = document.createElement('div');
  offscreen.style.cssText = 'position:fixed;left:-99999px;top:0;width:1120px;visibility:hidden;';
  offscreen.innerHTML = inlinedMarkup;
  document.body.appendChild(offscreen);
  try {
    await hydrateMermaidDiagrams(offscreen, polarity);
    return offscreen.innerHTML;
  } finally {
    offscreen.remove();
  }
}

export interface ExportDeckOptions {
  logseqMode?: 'light' | 'dark';
  aspectRatio?: AspectRatio;
  assetUrlMap?: ReadonlyMap<string, string>;
  hideAllTags?: boolean;
}

async function buildStandaloneDocument(
  title: string,
  slides: SlideNode[],
  theme: ThemeId,
  graphPath?: string,
  forPrint = false,
  options?: ExportDeckOptions
): Promise<string> {
  const logseqMode = options?.logseqMode ?? 'dark';
  const polarity = getThemePolarity(theme, logseqMode);
  const themeClasses = getThemeClasses(theme, logseqMode);
  const ratioClass = getAspectRatioClass(options?.aspectRatio);
  const hideAllTags = options?.hideAllTags ?? getSlideFilterConfig().hideAllTags;
  const assetUrlMap =
    options?.assetUrlMap ??
    (await LogseqService.getInstance().resolveAssetUrlMap(slides, graphPath));
  const slidesMarkup = await renderSlidesWithMermaid(
    title,
    slides,
    polarity,
    ratioClass,
    graphPath,
    assetUrlMap,
    forPrint,
    hideAllTags
  );

  const logseqVarsCss =
    theme === 'logseq'
      ? (() => {
          const entries = Object.entries(readLogseqHostThemeVars());
          if (entries.length === 0) return '';
          return `:root, body { ${entries
            .map(([k, v]) => `${k}: ${v.replace(/<\/style/gi, '')};`)
            .join(' ')} }`;
        })()
      : '';

  const effectiveKatexCss = forPrint ? katexCss : sanitizeExportKatexCss(katexCss);

  const interactiveScript = forPrint
    ? `<script>
        window.addEventListener('load', () => {
          const fontsReady = document.fonts && document.fonts.ready ? document.fonts.ready : Promise.resolve();
          const imgsReady = Promise.all(
            Array.from(document.images || []).map((img) =>
              img.complete
                ? Promise.resolve()
                : new Promise((res) => {
                    img.addEventListener('load', res, { once: true });
                    img.addEventListener('error', res, { once: true });
                  })
            )
          );
          Promise.race([
            Promise.all([fontsReady, imgsReady]),
            new Promise((r) => setTimeout(r, 2500)),
          ]).then(() => {
            setTimeout(() => window.print(), 150);
          });
        });
      </script>`
    : `<script>
        (function() {
          const slides = Array.from(document.querySelectorAll('.lsp-export-slide'));
          const counter = document.getElementById('counter');
          const bar = document.getElementById('bar');
          let idx = 0;
          function show(n) {
            if (slides.length === 0) {
              if (counter) counter.textContent = '0 / 0';
              if (bar) bar.style.width = '0%';
              return;
            }
            idx = Math.max(0, Math.min(slides.length - 1, n));
            slides.forEach((s, i) => s.classList.toggle('active', i === idx));
            if (counter) counter.textContent = (idx + 1) + ' / ' + slides.length;
            if (bar) bar.style.width = (((idx + 1) / slides.length) * 100) + '%';
          }
          document.addEventListener('keydown', (e) => {
            if (e.ctrlKey || e.metaKey || e.altKey) return;
            if (e.key === 'ArrowRight' || e.key === ' ' || e.key === 'PageDown') { e.preventDefault(); show(idx + 1); }
            if (e.key === 'ArrowLeft' || e.key === 'PageUp') { e.preventDefault(); show(idx - 1); }
            if (e.key === 'Home') show(0);
            if (e.key === 'End') show(slides.length - 1);
            if (e.key.toLowerCase() === 'f') {
              if (!document.fullscreenElement) document.documentElement.requestFullscreen?.();
              else document.exitFullscreen?.();
            }
          });
          document.getElementById('prev')?.addEventListener('click', () => show(idx - 1));
          document.getElementById('next')?.addEventListener('click', () => show(idx + 1));
          show(0);
        })();
      </script>`;

  const extraStyles = forPrint
    ? `
      @page { size: landscape; margin: 0; }
      html, body {
        margin: 0;
        padding: 0;
        height: auto;
        -webkit-print-color-adjust: exact;
        print-color-adjust: exact;
        background: var(--lsp-bg) !important;
        color: var(--lsp-text) !important;
      }
      .lsp-export-slide {
        display: flex !important;
        width: 100vw;
        height: 100vh;
        box-sizing: border-box;
        padding: 24px 36px;
        overflow: hidden;
        page-break-after: always;
        break-after: page;
        align-items: center;
        justify-content: center;
        background: var(--lsp-bg);
        container-type: size;
      }
      .lsp-export-slide:last-child {
        page-break-after: auto;
        break-after: auto;
      }
      .lsp-export-controls,
      .lsp-export-progress { display: none !important; }
    `
    : `
      body { margin: 0; overflow: hidden; }
      .lsp-export-deck { width: 100vw; height: 100vh; position: relative; }
      .lsp-export-slide {
        display: none;
        width: 100%;
        height: 100%;
        box-sizing: border-box;
        padding: 24px 36px;
        align-items: center;
        justify-content: center;
        overflow: hidden;
        container-type: size;
      }
      .lsp-export-slide.active { display: flex; }
      .lsp-export-controls {
        position: fixed; bottom: 16px; right: 20px; z-index: 10; display: flex; gap: 8px; align-items: center;
        background: rgba(15, 23, 42, 0.72); color: #fff; padding: 6px 12px; border-radius: 999px;
        font-family: system-ui, sans-serif; font-size: 13px;
      }
      .lsp-export-controls button {
        background: transparent; border: none; color: #fff; cursor: pointer; font-size: 14px; padding: 2px 6px;
      }
      .lsp-export-progress { position: fixed; bottom: 0; left: 0; right: 0; z-index: 10; height: 4px; background: rgba(128,128,128,0.2); }
      .lsp-export-progress-bar { height: 100%; background: #4f46e5; transition: width 0.2s ease; }
      .lsp-export-deck .lsp-page-ref { cursor: default; }
    `;

  const controlsMarkup = forPrint
    ? ''
    : `
  <div class="lsp-export-controls">
    <button id="prev">←</button>
    <span id="counter">${slides.length > 0 ? `1 / ${slides.length}` : '0 / 0'}</span>
    <button id="next">→</button>
  </div>
  <div class="lsp-export-progress"><div id="bar" class="lsp-export-progress-bar"></div></div>`;

  return `<!DOCTYPE html>
<html lang="en" class="${themeClasses}">
<head>
  <meta charset="UTF-8" />
  <title>${escapeHtml(title)}</title>
  <style>
    ${effectiveKatexCss}
    ${mainCss}
    ${logseqVarsCss}
    ${extraStyles}
  </style>
</head>
<body class="${themeClasses}">
  <main class="lsp-export-deck">
    ${slidesMarkup}
  </main>${controlsMarkup}
  ${interactiveScript}
</body>
</html>`;
}

export async function exportDeckToHtml(
  title: string,
  slides: SlideNode[],
  theme: ThemeId,
  graphPath?: string,
  options?: ExportDeckOptions
): Promise<void> {
  const html = await buildStandaloneDocument(title, slides, theme, graphPath, false, options);
  const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  const safeName =
    title
      .toLowerCase()
      .replace(/[^a-z0-9-_]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'presentation';
  a.href = url;
  a.download = `${safeName}.html`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function printDeckToPdf(
  title: string,
  slides: SlideNode[],
  theme: ThemeId,
  graphPath?: string,
  options?: ExportDeckOptions
): Promise<void> {
  const html = await buildStandaloneDocument(title, slides, theme, graphPath, true, options);
  const iframe = document.createElement('iframe');
  iframe.style.position = 'fixed';
  iframe.style.width = '0';
  iframe.style.height = '0';
  iframe.style.border = '0';
  iframe.style.opacity = '0';
  document.body.appendChild(iframe);

  const win = iframe.contentWindow;
  const doc = win?.document;
  if (!doc || !win) {
    iframe.remove();
    return;
  }

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    iframe.remove();
  };
  win.addEventListener('afterprint', cleanup, { once: true });

  doc.open();
  doc.write(html);
  doc.close();

  setTimeout(cleanup, 60_000);
}
