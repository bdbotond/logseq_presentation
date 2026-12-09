import type {
  AspectRatio,
  DeckContentPart,
  DeckSlideEntry,
  LogseqBlockNode,
  PresentationDeck,
  SlideBlockItem,
  SlideLayout,
  SlideNode,
  ThemeId,
} from '../types';
import { isValidAspectRatio, isValidTheme } from '../ui/themes';
import { normalizeTagName, type SlideFilterConfig } from './settings';

const PROP_LINE_RE = /^([a-zA-Z0-9_-]+)::(?:\s+(.*)|\s*)$/;
const SLIDE_TAG_RE = /(?:^|\s)#slide\b|\[\[slide\]\]/i;
const DIVIDER_RE = /^(?:---+|\*\*\*+)$/;
const H1_RE = /^#\s+(.+)$/;

export function isTableSeparatorLine(line: string): boolean {
  const t = line.trim();
  if (!t) return false;
  if (!/[-=]/.test(t)) return false;
  // Standard GFM or Org-mode separator row: |---|---| , ---|--- , |---+---| , |===+===|
  return /^\|?(?:\s*:?[-=]+:?\s*[|+])+\s*:?[-=]+:?\s*\|?$/.test(t) || /^\|\s*:?[-=]+:?\s*\|$/.test(t);
}

export function isTableHeaderCandidate(line: string): boolean {
  const t = line.trim();
  return Boolean(t) && t.includes('|');
}

export function hasMarkdownTable(text: string): boolean {
  if (!text) return false;
  const lines = text.split(/\r?\n/);
  let inFence = false;
  for (let i = 0; i < lines.length - 1; i++) {
    if (/^\s*```/.test(lines[i])) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (isTableHeaderCandidate(lines[i]) && isTableSeparatorLine(lines[i + 1])) {
      return true;
    }
  }
  return false;
}

export function isBlankSlideText(text: string): boolean {
  return text.replace(/[\s\u200B-\u200D\uFEFF]+/g, '').length === 0;
}

export type MediaKind = 'image' | 'video' | 'audio' | 'pdf';

const VIDEO_EXT_RE = /\.(?:mp4|webm|ogv|mov|m4v)(?:[?#].*)?$/i;
const AUDIO_EXT_RE = /\.(?:mp3|wav|ogg|oga|flac|aac|m4a|opus)(?:[?#].*)?$/i;
const PDF_EXT_RE = /\.pdf(?:[?#].*)?$/i;
const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|avif|svg|bmp|ico|tiff?)(?:[?#].*)?$/i;

export function classifyAssetKind(
  url: string,
  defaultKind: MediaKind | null = 'image'
): MediaKind | null {
  const clean = url.trim().replace(/^<|>$/g, '').trim();
  if (!clean) return null;
  if (/^data:image\//i.test(clean)) return 'image';
  if (/^data:video\//i.test(clean)) return 'video';
  if (/^data:audio\//i.test(clean)) return 'audio';
  if (/^data:application\/pdf/i.test(clean)) return 'pdf';
  if (VIDEO_EXT_RE.test(clean)) return 'video';
  if (AUDIO_EXT_RE.test(clean)) return 'audio';
  if (PDF_EXT_RE.test(clean)) return 'pdf';
  if (IMAGE_EXT_RE.test(clean)) return 'image';
  return defaultKind;
}

export function parseMarkdownMediaTarget(rawTarget: string): { url: string; title?: string } {
  const trimmed = rawTarget.trim();
  const angleMatch = trimmed.match(
    /^<([^>\n]+)>(?:\s+(?:"([^"\n]*)"|'([^'\n]*)'|\(([^)\n]*)\)))?$/
  );
  if (angleMatch) {
    return {
      url: angleMatch[1].trim(),
      title: angleMatch[2] ?? angleMatch[3] ?? angleMatch[4],
    };
  }
  const titledMatch = trimmed.match(/^([\s\S]+?)\s+(?:"([^"\n]*)"|'([^'\n]*)')$/);
  if (titledMatch) {
    return {
      url: titledMatch[1].trim(),
      title: titledMatch[2] ?? titledMatch[3],
    };
  }
  return { url: trimmed };
}

export function parseWikilinkMediaTarget(rawInner: string): {
  rawPath: string;
  label?: string;
  widthPx?: number;
} {
  const parts = rawInner.split('|');
  const first = (parts[0] ?? '').trim().replace(/^file:(?!\/\/)/i, '');
  const rest = parts.slice(1).join('|').trim();
  const sizeMatch = rest.match(/^(\d+)(?:x\d+)?$/);
  return {
    rawPath: first,
    label: sizeMatch ? undefined : rest || undefined,
    widthPx: sizeMatch ? Number(sizeMatch[1]) : undefined,
  };
}

function stripProtectedCodeForScan(text: string): string {
  let out = '';
  let inFence = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (!inFence) out += `${line}\n`;
  }
  return out.replace(/(`+)(?!`)(?:(?!\1)[^\n])+?(?<!`)\1(?!`)/g, ' ');
}

export interface ExtractedMediaRef {
  rawPath: string;
  kind: MediaKind;
  isWikilink?: boolean;
  label?: string;
}

export function extractMediaReferencesFromText(text: string): ExtractedMediaRef[] {
  const clean = stripProtectedCodeForScan(text);
  const refs: ExtractedMediaRef[] = [];

  // 1. Markdown ![alt](target)
  const mdRe = /!\[((?:[^\[\]\n]|\[[^\[\]\n]*\])*)\]\(((?:[^()\n]|\([^()\n]*\))+)\)/g;
  for (const m of clean.matchAll(mdRe)) {
    const { url } = parseMarkdownMediaTarget(m[2]);
    const kind = classifyAssetKind(url, 'image');
    if (url && kind) {
      refs.push({ rawPath: url, kind, label: m[1]?.trim() || undefined });
    }
  }

  // 2. Wikilink ![[target]] or ![[target|size/caption]]
  const wikiRe = /!\[\[([^\]]+)\]\]/g;
  for (const m of clean.matchAll(wikiRe)) {
    const { rawPath, label } = parseWikilinkMediaTarget(m[1]);
    const kind = classifyAssetKind(rawPath, 'image');
    if (rawPath && kind) {
      refs.push({ rawPath, kind, isWikilink: true, label });
    }
  }

  // 3. Org / bracket file link [[../assets/foo.png]] or [[file:../assets/foo.pdf]]
  const orgRe = /(?<!!)\[\[([^\]]+)\]\]/g;
  for (const m of clean.matchAll(orgRe)) {
    const rawInner = m[1].trim();
    const hasFileScheme = /^file:(?!\/\/)/i.test(rawInner);
    const { rawPath, label } = parseWikilinkMediaTarget(rawInner);
    const kind = classifyAssetKind(rawPath, null);
    if (rawPath && kind && (hasFileScheme || /[\\/]/.test(rawPath) || /^assets\b/i.test(rawPath))) {
      refs.push({ rawPath, kind, isWikilink: false, label });
    }
  }

  // 4. Raw HTML <img src="...">
  const htmlImgRe = /<img\b[^>]*?\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>"']+))[^>]*>/gi;
  for (const m of clean.matchAll(htmlImgRe)) {
    const url = (m[1] ?? m[2] ?? m[3] ?? '').trim();
    const kind = classifyAssetKind(url, 'image');
    if (url && kind) {
      refs.push({ rawPath: url, kind });
    }
  }

  // 5. Logseq {{video ...}}, {{youtube ...}}, {{pdf ...}}
  const macroRe = /\{\{(video|youtube|pdf)\s+([^}]+)\}\}/gi;
  for (const m of clean.matchAll(macroRe)) {
    const tag = m[1].toLowerCase();
    const url = m[2].trim();
    if (!url) continue;
    refs.push({
      rawPath: url,
      kind: tag === 'pdf' ? 'pdf' : 'video',
    });
  }

  return refs;
}

export function isStandaloneImageLine(line: string): boolean {
  const t = line.trim();
  if (!t) return false;
  const mdMatch = t.match(
    /^!\[((?:[^\[\]\n]|\[[^\[\]\n]*\])*)\]\(((?:[^()\n]|\([^()\n]*\))+)\)(?:\{[^}\n]+\})?$/
  );
  if (mdMatch) {
    const { url } = parseMarkdownMediaTarget(mdMatch[2]);
    return classifyAssetKind(url, 'image') === 'image';
  }
  const wikiMatch = t.match(/^!\[\[([^\]]+)\]\]$/);
  if (wikiMatch) {
    const { rawPath } = parseWikilinkMediaTarget(wikiMatch[1]);
    return classifyAssetKind(rawPath, 'image') === 'image';
  }
  const orgMatch = t.match(/^\[\[([^\]]+)\]\]$/);
  if (orgMatch) {
    const rawInner = orgMatch[1].trim();
    const hasFileScheme = /^file:(?!\/\/)/i.test(rawInner);
    const { rawPath } = parseWikilinkMediaTarget(rawInner);
    return (
      classifyAssetKind(rawPath, null) === 'image' &&
      (hasFileScheme || /[\\/]/.test(rawPath) || /^assets\b/i.test(rawPath))
    );
  }
  if (/^<img\b[^>]*>$/i.test(t)) return true;
  return false;
}

export function countStandaloneImageBlockItems(content: string): number {
  const trimmed = content.trim();
  if (!trimmed) return 0;
  const lines = trimmed
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return 0;
  return lines.every(isStandaloneImageLine) ? lines.length : 0;
}

function mapOutsideFences(text: string, fn: (line: string) => string): string {
  let inFence = false;
  return text
    .split(/\r?\n/)
    .map((line) => {
      if (/^\s*```/.test(line)) {
        inFence = !inFence;
        return line;
      }
      return inFence ? line : fn(line);
    })
    .join('\n');
}

function someLineOutsideFences(text: string, predicate: (line: string) => boolean): boolean {
  let inFence = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (!inFence && predicate(line)) return true;
  }
  return false;
}

export function stripBlockProperties(content: string): {
  clean: string;
  properties: Record<string, string>;
} {
  const properties: Record<string, string> = {};
  const kept: string[] = [];
  let inFence = false;
  let inLogbook = false;

  for (const line of content.split(/\r?\n/)) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      if (!inLogbook) kept.push(line);
      continue;
    }
    if (!inFence) {
      if (!inLogbook && /^\s*:LOGBOOK:\s*$/i.test(line)) {
        inLogbook = true;
        continue;
      }
      if (inLogbook) {
        if (/^\s*:END:\s*$/i.test(line)) {
          inLogbook = false;
        }
        continue;
      }
    }
    const match = !inFence ? line.match(PROP_LINE_RE) : null;
    if (match) {
      properties[match[1].toLowerCase()] = (match[2] ?? '').trim();
    } else {
      kept.push(line);
    }
  }

  return {
    clean: kept.join('\n').trim(),
    properties,
  };
}

function getRawProp(
  rawProps: Record<string, unknown> | undefined,
  kebab: string,
  camel: string
): unknown {
  if (!rawProps) return undefined;
  return rawProps[kebab] !== undefined ? rawProps[kebab] : rawProps[camel];
}

function parseLayout(
  parsedProps: Record<string, string>,
  rawProps?: Record<string, unknown>
): SlideLayout | undefined {
  const rawProp = getRawProp(rawProps, 'slide-layout', 'slideLayout');
  const raw = (typeof rawProp === 'string' && rawProp) || parsedProps['slide-layout'];
  const val = raw?.trim().toLowerCase();
  if (val === 'cover' || val === 'two-column' || val === 'default') return val;
  return undefined;
}

function isNoAutoSplit(
  parsedProps: Record<string, string>,
  rawProps?: Record<string, unknown>
): boolean {
  const raw = getRawProp(rawProps, 'slide-no-split', 'slideNoSplit') ?? parsedProps['slide-no-split'];
  return raw === true || String(raw ?? '').trim().toLowerCase() === 'true';
}

function getSlideNotesProp(
  parsedProps: Record<string, string>,
  rawProps?: Record<string, unknown>
): string | undefined {
  const raw = getRawProp(rawProps, 'slide-notes', 'slideNotes');
  if (typeof raw === 'string' && raw.trim()) return raw.trim();
  if (parsedProps['slide-notes']) return parsedProps['slide-notes'];
  return undefined;
}

export const DEFAULT_SLIDE_BUDGET = 14;

function computeImageGridWeight(count: number): number {
  if (count <= 0) return 0;
  let total = 0;
  let remaining = count;
  while (remaining > 0) {
    const inRow = Math.min(3, remaining);
    total += 5.5 + (inRow - 1) * 1.5;
    remaining -= inRow;
  }
  return total;
}

export function estimateBlockWeight(block: SlideBlockItem, depth = 0): number {
  const text = block.content.trim();
  let weight = 0;

  if (text) {
    const standaloneImages = countStandaloneImageBlockItems(text);
    if (/^```/.test(text)) {
      const lines = text.split('\n').length;
      weight += Math.min(12, lines * 0.85 + 2);
    } else if (hasMarkdownTable(text)) {
      const rows = text.split('\n').filter((l) => l.trim().includes('|')).length;
      weight += Math.min(12, rows * 1.1 + 1.5);
    } else if (standaloneImages > 0) {
      weight += computeImageGridWeight(standaloneImages);
    } else if (/^\{\{(?:video|youtube|pdf)\s+/i.test(text)) {
      weight += 6.5;
    } else if (/^\$\$[\s\S]+\$\$$/.test(text)) {
      weight += 3.0;
    } else if (/^#{2,6}\s+/.test(text)) {
      weight += 1.6;
    } else {
      const mediaRefs = extractMediaReferencesFromText(text);
      const nonImageText = text
        .split('\n')
        .filter((l) => !isStandaloneImageLine(l))
        .join('\n');
      if (nonImageText.trim()) {
        const lines = nonImageText
          .split('\n')
          .reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length / 78)), 0);
        weight += lines * 1.0 + (depth === 0 ? 0.5 : 0.35);
      }
      if (mediaRefs.length > 0) {
        const imgCount = mediaRefs.filter((r) => r.kind === 'image').length;
        const otherMedia = mediaRefs.length - imgCount;
        weight += computeImageGridWeight(imgCount) + otherMedia * 5.0;
      }
    }
  }

  weight += estimateBlocksListWeight(block.children, depth + 1);

  return weight;
}

export function estimateBlocksListWeight(blocks: SlideBlockItem[], depth = 0): number {
  let total = 0;
  let consecutiveImages = 0;

  const flushImages = () => {
    if (consecutiveImages > 0) {
      total += computeImageGridWeight(consecutiveImages);
      consecutiveImages = 0;
    }
  };

  for (const b of blocks) {
    const standaloneImgs = b.children.length === 0 ? countStandaloneImageBlockItems(b.content) : 0;
    if (standaloneImgs > 0) {
      consecutiveImages += standaloneImgs;
    } else {
      flushImages();
      total += estimateBlockWeight(b, depth);
    }
  }
  flushImages();
  return total;
}

function splitBodyBlocks(blocks: SlideBlockItem[], budget: number): SlideBlockItem[][] {
  if (blocks.length === 0) return [[]];
  const safeBudget = Math.max(1, budget);

  const chunks: SlideBlockItem[][] = [];
  let current: SlideBlockItem[] = [];
  let currentWeight = 0;
  let consecutiveImagesInCurrent = 0;

  const flush = () => {
    if (current.length > 0) {
      chunks.push(current);
      current = [];
      currentWeight = 0;
      consecutiveImagesInCurrent = 0;
    }
  };

  for (const block of blocks) {
    const standaloneImgs =
      block.children.length === 0 ? countStandaloneImageBlockItems(block.content) : 0;

    if (standaloneImgs > 0) {
      const prevGridWeight = computeImageGridWeight(consecutiveImagesInCurrent);
      const nextGridWeight = computeImageGridWeight(consecutiveImagesInCurrent + standaloneImgs);
      const delta = nextGridWeight - prevGridWeight;
      if (current.length > 0 && currentWeight + delta > safeBudget) {
        flush();
        current.push(block);
        consecutiveImagesInCurrent = standaloneImgs;
        currentWeight = computeImageGridWeight(standaloneImgs);
      } else {
        current.push(block);
        consecutiveImagesInCurrent += standaloneImgs;
        currentWeight += delta;
      }
      continue;
    }

    consecutiveImagesInCurrent = 0;
    const w = estimateBlockWeight(block, 0);

    // If a single block overflows and has children, recursively split its children across slides
    if (w > safeBudget && block.children.length >= 1) {
      const ownWeight = estimateBlockWeight({ ...block, children: [] }, 0);
      const childBudget = Math.max(4, safeBudget - ownWeight);
      const childChunks = splitBodyBlocks(block.children, childBudget);

      for (const childChunk of childChunks) {
        const piece: SlideBlockItem = {
          ...block,
          // Mark split wrapper synthetic when broken into multiple slides so unpacking won't re-pull all children
          uuid: childChunks.length > 1 ? undefined : block.uuid,
          children: childChunk,
        };
        const pieceWeight = estimateBlockWeight(piece, 0);
        if (current.length > 0 && currentWeight + pieceWeight > safeBudget) {
          flush();
        }
        current.push(piece);
        currentWeight += pieceWeight;
        if (currentWeight >= safeBudget) {
          flush();
        }
      }
      continue;
    }

    if (current.length > 0 && currentWeight + w > safeBudget) {
      flush();
    }
    current.push(block);
    currentWeight += w;
  }

  flush();
  return chunks.length > 0 ? chunks : [[]];
}

export function autoSplitLongSlides(
  slides: SlideNode[],
  budget = DEFAULT_SLIDE_BUDGET
): SlideNode[] {
  const result: SlideNode[] = [];

  for (const slide of slides) {
    if (slide.noAutoSplit || slide.layout === 'cover' || slide.bodyBlocks.length === 0) {
      result.push(slide);
      continue;
    }

    const effectiveBudget = slide.layout === 'two-column' ? Math.round(budget * 1.6) : budget;
    const totalWeight = estimateBlocksListWeight(slide.bodyBlocks, 0);
    if (totalWeight <= effectiveBudget) {
      result.push(slide);
      continue;
    }

    const chunks = splitBodyBlocks(slide.bodyBlocks, effectiveBudget);
    if (chunks.length <= 1) {
      result.push(slide);
      continue;
    }

    chunks.forEach((chunk, idx) => {
      result.push({
        ...slide,
        id: idx === 0 ? slide.id : `${slide.id}-part-${idx + 1}`,
        title: slide.title,
        bodyBlocks: chunk,
      });
    });
  }

  return result;
}

export function isDividerBlock(content: string): boolean {
  const { clean } = stripBlockProperties(content);
  return DIVIDER_RE.test(clean.trim());
}

export function hasSlideTag(
  block: LogseqBlockNode,
  parsedProps?: Record<string, string>
): boolean {
  if (someLineOutsideFences(block.content || '', (line) => SLIDE_TAG_RE.test(line))) return true;
  if (block.properties && (block.properties.slide === true || String(block.properties.slide).trim().toLowerCase() === 'true')) {
    return true;
  }
  const props = parsedProps ?? stripBlockProperties(block.content || '').properties;
  return props.slide?.trim().toLowerCase() === 'true';
}

export function cleanSlideTag(text: string): string {
  return mapOutsideFences(text, (line) =>
    line.replace(/(?:^|\s)#slide\b/gi, '').replace(/\[\[slide\]\]/gi, '')
  ).trim();
}

interface NormalizedFilters {
  stripRendererMacros: boolean;
  hiddenSet: ReadonlySet<string> | null;
  skipSet: ReadonlySet<string> | null;
}

function toTagSet(tags: string[] | undefined): ReadonlySet<string> | null {
  if (!tags?.length) return null;
  const set = new Set(tags.map(normalizeTagName).filter(Boolean));
  return set.size > 0 ? set : null;
}

function normalizeFilters(filters?: SlideFilterConfig): NormalizedFilters | undefined {
  if (!filters) return undefined;
  return {
    stripRendererMacros: filters.stripRendererMacros,
    hiddenSet: toTagSet(filters.hiddenTags),
    skipSet: toTagSet(filters.skipBlockTags),
  };
}

function transformLineOutsideInlineCode(line: string, fn: (masked: string) => string): string {
  const inlineCodes: string[] = [];
  let masked = line.replace(/(`+)(?!`)(?:(?!\1)[^\n])+?(?<!`)\1(?!`)/g, (m) => {
    const idx = inlineCodes.length;
    inlineCodes.push(m);
    return `\u0000IC${idx}\u0000`;
  });
  masked = fn(masked);
  inlineCodes.forEach((code, idx) => {
    masked = masked.replace(`\u0000IC${idx}\u0000`, () => code);
  });
  return masked.replace(/[ \t]{2,}/g, ' ').trimEnd();
}

function stripTagsFromMaskedLine(masked: string, tagSet: ReadonlySet<string>): string {
  return masked
    .replace(/(^|\s)#\[\[([^\]]+)\]\]/g, (full, pre: string, tag: string) =>
      tagSet.has(normalizeTagName(tag)) ? pre : full
    )
    .replace(/(^|\s)#([a-zA-Z0-9_/-]+)/g, (full, pre: string, tag: string) =>
      tagSet.has(tag.toLowerCase()) ? pre : full
    );
}

export function hasMatchingTag(text: string, tagSet: ReadonlySet<string>): boolean {
  if (tagSet.size === 0 || !text) return false;
  return someLineOutsideFences(text, (line) => {
    const cleanLine = line.replace(/(`+)(?!`)(?:(?!\1)[^\n])+?(?<!`)\1(?!`)/g, ' ');
    for (const m of cleanLine.matchAll(/(?:^|\s)#\[\[([^\]]+)\]\]/g)) {
      if (tagSet.has(normalizeTagName(m[1]))) return true;
    }
    for (const m of cleanLine.matchAll(/(?:^|\s)#([a-zA-Z0-9_/-]+)/g)) {
      if (tagSet.has(m[1].toLowerCase())) return true;
    }
    return false;
  });
}

export function stripSpecificTags(text: string, tagSet: ReadonlySet<string>): string {
  if (tagSet.size === 0 || !text) return text;
  return mapOutsideFences(text, (line) =>
    transformLineOutsideInlineCode(line, (masked) => stripTagsFromMaskedLine(masked, tagSet))
  ).trim();
}

function applyNormalizedFilters(text: string, filters?: NormalizedFilters): string {
  if (!filters || !text) return text;
  const { stripRendererMacros, hiddenSet } = filters;
  if (!stripRendererMacros && !hiddenSet) return text;
  return mapOutsideFences(text, (line) =>
    transformLineOutsideInlineCode(line, (masked) => {
      let out = stripRendererMacros ? masked.replace(/\{\{renderer\b[^}]*\}\}/gi, '') : masked;
      if (hiddenSet) out = stripTagsFromMaskedLine(out, hiddenSet);
      return out;
    })
  ).trim();
}

export function applySlideContentFilters(text: string, filters?: SlideFilterConfig): string {
  if (!filters || !text) return text;
  return applyNormalizedFilters(text, normalizeFilters(filters));
}

export function isNoteText(clean: string): boolean {
  return /^notes?:\s*/i.test(clean) || /(?:^|\s)#notes?\b/i.test(clean);
}

export function extractNoteText(clean: string): string {
  return clean.replace(/^notes?:\s*/i, '').replace(/#notes?\b/gi, '').trim();
}

function collectNoteChildren(children: LogseqBlockNode[] | undefined, notesOut: string[]): void {
  if (!children?.length) return;
  for (const child of children) {
    const { clean, properties } = stripBlockProperties(child.content || '');
    const propNote = getSlideNotesProp(properties, child.properties);
    if (propNote) notesOut.push(propNote);
    const text = extractNoteText(cleanSlideTag(clean));
    if (text) notesOut.push(text);
    collectNoteChildren(child.children, notesOut);
  }
}

function toSlideBlockItemsNormalized(
  block: LogseqBlockNode,
  notesOut: string[],
  filters?: NormalizedFilters
): SlideBlockItem[] {
  const { clean, properties } = stripBlockProperties(block.content || '');
  if (filters?.skipSet && hasMatchingTag(clean, filters.skipSet)) {
    return [];
  }

  const propNote = getSlideNotesProp(properties, block.properties);
  if (propNote) {
    notesOut.push(propNote);
  }

  const cleanedText = applyNormalizedFilters(cleanSlideTag(clean), filters);
  if (isNoteText(cleanedText)) {
    const note = extractNoteText(cleanedText);
    if (note) notesOut.push(note);
    collectNoteChildren(block.children, notesOut);
    return [];
  }

  const children = (block.children ?? []).flatMap((c) =>
    toSlideBlockItemsNormalized(c, notesOut, filters)
  );

  // If stripping {{renderer ...}}, tags, or invisible whitespace emptied the parent block, lift its children cleanly
  if (isBlankSlideText(cleanedText) && children.length > 0) {
    return children;
  }
  if (isBlankSlideText(cleanedText) && children.length === 0) return [];

  return [
    {
      uuid: block.uuid,
      content: cleanedText,
      children,
      properties: { ...(block.properties ?? {}), ...properties },
    },
  ];
}

export function toSlideBlockItems(
  block: LogseqBlockNode,
  notesOut: string[],
  filters?: SlideFilterConfig
): SlideBlockItem[] {
  return toSlideBlockItemsNormalized(block, notesOut, normalizeFilters(filters));
}

function appendNotes(slide: SlideNode, notes: string[]): void {
  if (notes.length === 0) return;
  slide.notes = slide.notes ? `${slide.notes}\n${notes.join('\n')}` : notes.join('\n');
}

function processBlockList(
  blocks: LogseqBlockNode[],
  slides: SlideNode[],
  pageName?: string,
  filters?: NormalizedFilters
): boolean {
  let currentSlide: SlideNode | null = slides.length > 0 ? slides[slides.length - 1] : null;
  let forceNewSlide = false;
  const skipSet = filters?.skipSet ?? null;

  const startSlide = (title: string, uuid?: string): SlideNode => {
    const slide: SlideNode = {
      id: uuid || `slide-${slides.length}`,
      title: title || pageName || `Slide ${slides.length + 1}`,
      bodyBlocks: [],
      sourcePage: pageName,
      sourceUuid: uuid,
    };
    slides.push(slide);
    currentSlide = slide;
    forceNewSlide = false;
    return slide;
  };

  for (const block of blocks) {
    if (isDividerBlock(block.content || '')) {
      forceNewSlide = true;
      continue;
    }

    const { clean, properties } = stripBlockProperties(block.content || '');
    if (skipSet && hasMatchingTag(clean, skipSet)) {
      continue;
    }
    const cleanedText = applyNormalizedFilters(cleanSlideTag(clean), filters);

    // Skip empty property-only page header blocks
    if (!cleanedText && (!block.children || block.children.length === 0)) {
      continue;
    }

    const lines = cleanedText.split('\n');
    const firstLine = lines[0]?.trim() ?? '';
    const restLines = lines.slice(1).join('\n').trim();
    const h1Match = firstLine.match(H1_RE);
    const taggedSlide = hasSlideTag(block, properties);

    // Case 1: H1 (`# Title`) or explicit `#slide` / `slide:: true` starts a new slide
    if (h1Match || taggedSlide) {
      const title = h1Match ? h1Match[1].trim() : firstLine.replace(/^#{1,6}\s+/, '').trim();
      const slide = startSlide(title, block.uuid);
      if (title) slide.explicitTitle = true;
      const layout = parseLayout(properties, block.properties);
      if (layout) slide.layout = layout;
      if (isNoAutoSplit(properties, block.properties)) slide.noAutoSplit = true;
      const notes: string[] = [];

      const propNote = getSlideNotesProp(properties, block.properties);
      if (propNote) {
        notes.push(propNote);
      }

      if (restLines) {
        slide.bodyBlocks.push({
          content: restLines,
          children: [],
        });
      }

      // Process children: a child that is `# ` or `---` or `#slide` splits from that point onward
      const children = block.children ?? [];
      for (let i = 0; i < children.length; i++) {
        const child = children[i];
        const { clean: childClean, properties: childProps } = stripBlockProperties(child.content || '');
        if (skipSet && hasMatchingTag(childClean, skipSet)) {
          continue;
        }
        const childFirst = applyNormalizedFilters(cleanSlideTag(childClean), filters)
          .split('\n')[0]
          ?.trim() ?? '';
        if (isDividerBlock(child.content || '') || H1_RE.test(childFirst) || hasSlideTag(child, childProps)) {
          appendNotes(slide, notes);
          forceNewSlide = processBlockList(children.slice(i), slides, pageName, filters);
          currentSlide = slides[slides.length - 1] ?? null;
          notes.length = 0;
          break;
        }
        const items = toSlideBlockItemsNormalized(child, notes, filters);
        if (items.length > 0) slide.bodyBlocks.push(...items);
      }

      appendNotes(slide, notes);
      continue;
    }

    // Case 2: Regular block (including `## Subtitle`, paragraphs, tables, images, etc.)
    const notes: string[] = [];
    const items = toSlideBlockItemsNormalized(block, notes, filters);
    if (items.length === 0 && notes.length === 0) {
      continue;
    }
    if (items.length === 0 && currentSlide && !forceNewSlide) {
      appendNotes(currentSlide, notes);
      continue;
    }
    if (!currentSlide || forceNewSlide) {
      startSlide(pageName || `Slide ${slides.length + 1}`, block.uuid);
    }
    const layout = parseLayout(properties, block.properties);
    if (layout && currentSlide && !currentSlide.layout) {
      currentSlide.layout = layout;
    }
    if (isNoAutoSplit(properties, block.properties) && currentSlide) {
      currentSlide.noAutoSplit = true;
    }
    if (items.length > 0 && currentSlide) {
      currentSlide.bodyBlocks.push(...items);
    }
    if (currentSlide) {
      appendNotes(currentSlide, notes);
    }
  }

  return forceNewSlide;
}

export function parseBlocksToSlides(
  blocks: LogseqBlockNode[],
  pageName?: string,
  options?: { autoSplit?: boolean; maxWeight?: number; filters?: SlideFilterConfig }
): SlideNode[] {
  const slides: SlideNode[] = [];
  processBlockList(blocks, slides, pageName, normalizeFilters(options?.filters));

  if (slides.length === 0 && pageName) {
    slides.push({
      id: `empty-${pageName}`,
      title: pageName,
      bodyBlocks: [],
      sourcePage: pageName,
    });
  }

  if (options?.autoSplit === false) {
    return slides;
  }
  return autoSplitLongSlides(slides, options?.maxWeight ?? DEFAULT_SLIDE_BUDGET);
}

export interface GraphBlockSpec {
  content: string;
  children?: GraphBlockSpec[];
}

export function collectDeckSourcePages(deck: PresentationDeck): string[] {
  const seen = new Set<string>();
  const pages: string[] = [];
  for (const slide of deck.slides) {
    for (const part of slide.parts) {
      const name = part.pageName?.trim();
      if (name && !seen.has(name)) {
        seen.add(name);
        pages.push(name);
      }
    }
  }
  return pages;
}

export function getDeckGraphPageName(deckTitle: string): string {
  const clean = deckTitle.trim() || 'Untitled Presentation';
  return /^presentations\//i.test(clean) ? clean : `Presentations/${clean}`;
}

export function buildDeckGraphBlocks(deck: PresentationDeck): GraphBlockSpec[] {
  const sourcePages = collectDeckSourcePages(deck);
  const headerLines = [
    'type:: presentation',
    `presentation-theme:: ${deck.theme}`,
    `presentation-ratio:: ${deck.aspectRatio ?? '16:9'}`,
    `presentation-deck-id:: ${deck.id}`,
  ];
  if (sourcePages.length > 0) {
    headerLines.push(`sources:: ${sourcePages.map((p) => `[[${p}]]`).join(', ')}`);
  }

  const blocks: GraphBlockSpec[] = [{ content: headerLines.join('\n') }];

  for (const slide of deck.slides) {
    const slidePages: string[] = [];
    const seenSlidePages = new Set<string>();
    const children: GraphBlockSpec[] = [];

    for (const part of slide.parts) {
      if (part.pageName?.trim() && !seenSlidePages.has(part.pageName.trim())) {
        seenSlidePages.add(part.pageName.trim());
        slidePages.push(part.pageName.trim());
      }

      if (part.kind === 'page' && part.pageName) {
        children.push({ content: `{{embed [[${part.pageName}]]}}` });
      } else if (part.kind === 'block' && part.blockUuid) {
        children.push({ content: `{{embed ((${part.blockUuid}))}}` });
      } else if (part.kind === 'custom' && part.customMarkdown?.trim()) {
        children.push({ content: part.customMarkdown.trim() });
      }
    }

    const safeTitle = (slide.title || 'Untitled Slide').replace(/\r?\n+/g, ' ').trim() || 'Untitled Slide';
    const slideLines = [`# ${safeTitle}`];
    if (slide.layout && slide.layout !== 'default') {
      slideLines.push(`slide-layout:: ${slide.layout}`);
    }
    if (slide.notes?.trim()) {
      slideLines.push(`slide-notes:: ${slide.notes.trim().replace(/\r?\n+/g, ' ')}`);
    }
    if (slide.excludedSlideKeys?.length) {
      slideLines.push(`slide-excluded:: ${slide.excludedSlideKeys.join(', ')}`);
    }
    if (slidePages.length > 0) {
      slideLines.push(`source:: ${slidePages.map((p) => `[[${p}]]`).join(', ')}`);
    }

    blocks.push({
      content: slideLines.join('\n'),
      children,
    });
  }

  return blocks;
}

function flattenNestedCustomChildren(children: LogseqBlockNode[] | undefined, depth = 0): string[] {
  if (!children?.length) return [];
  const lines: string[] = [];
  const indent = '  '.repeat(depth);
  for (const child of children) {
    const { clean } = stripBlockProperties(child.content || '');
    if (clean) {
      const [first, ...rest] = clean.split('\n');
      lines.push(`${indent}- ${first}`);
      for (const line of rest) {
        lines.push(`${indent}  ${line}`);
      }
    }
    lines.push(...flattenNestedCustomChildren(child.children, depth + 1));
  }
  return lines;
}

export function parseGraphPageToDeck(
  pageName: string,
  blocks: LogseqBlockNode[]
): Omit<PresentationDeck, 'id' | 'updatedAt'> {
  let theme: ThemeId = 'logseq';
  let aspectRatio: AspectRatio = '16:9';
  const slides: DeckSlideEntry[] = [];
  let idSeq = 0;
  const nextId = () => `g-${++idSeq}`;

  for (const blk of blocks) {
    if (isDividerBlock(blk.content || '')) continue;
    const { clean, properties } = stripBlockProperties(blk.content || '');

    const rawTheme =
      properties['presentation-theme'] ||
      String(getRawProp(blk.properties, 'presentation-theme', 'presentationTheme') ?? '').trim();
    if (isValidTheme(rawTheme)) {
      theme = rawTheme;
    }

    const rawRatio =
      properties['presentation-ratio'] ||
      String(getRawProp(blk.properties, 'presentation-ratio', 'presentationRatio') ?? '').trim();
    if (isValidAspectRatio(rawRatio)) {
      aspectRatio = rawRatio;
    }

    // Header property-only block
    if (!clean && (!blk.children || blk.children.length === 0)) {
      continue;
    }

    const cleanLines = clean.split('\n');
    const title = cleanLines[0]?.replace(/^#\s+/, '').trim() || `Slide ${slides.length + 1}`;
    const extraSlideLines = cleanLines.slice(1).join('\n').trim();
    const layout = parseLayout(properties, blk.properties);
    const notes = getSlideNotesProp(properties, blk.properties);
    const sourceMatch = properties.source?.match(/\[\[([^\]]+)\]\]/);
    const defaultSourcePage = sourceMatch?.[1];
    const parts: DeckContentPart[] = [];

    if (extraSlideLines) {
      parts.push({
        id: nextId(),
        kind: 'custom',
        label: extraSlideLines.split('\n')[0].slice(0, 60),
        customMarkdown: extraSlideLines,
      });
    }

    for (const child of blk.children ?? []) {
      const childClean = stripBlockProperties(child.content || '').clean;
      if (!childClean && (!child.children || child.children.length === 0)) continue;
      const embedPage = childClean.match(/^\{\{embed\s+\[\[([^\]]+)\]\]\}\}$/i);
      if (embedPage) {
        parts.push({
          id: nextId(),
          kind: 'page',
          pageName: embedPage[1],
          label: embedPage[1],
        });
        continue;
      }
      const embedBlock = childClean.match(/^\{\{embed\s+\(\(([0-9a-f-]+)\)\)\}\}$/i);
      if (embedBlock) {
        parts.push({
          id: nextId(),
          kind: 'block',
          pageName: defaultSourcePage,
          blockUuid: embedBlock[1],
          label: `Block ${embedBlock[1].slice(0, 8)}`,
        });
        continue;
      }
      const nestedLines = flattenNestedCustomChildren(child.children, 0);
      const fullMarkdown = [childClean, ...nestedLines].filter(Boolean).join('\n');
      if (!fullMarkdown) continue;
      parts.push({
        id: nextId(),
        kind: 'custom',
        label: fullMarkdown.split('\n')[0].slice(0, 60),
        customMarkdown: fullMarkdown,
      });
    }

    const excludedRaw =
      properties['slide-excluded'] ||
      String(getRawProp(blk.properties, 'slide-excluded', 'slideExcluded') ?? '').trim();
    const excludedSlideKeys = excludedRaw
      ? excludedRaw
          .split(',')
          .map((k) => k.trim())
          .filter(Boolean)
      : undefined;

    slides.push({
      id: nextId(),
      title,
      layout,
      notes,
      parts,
      ...(excludedSlideKeys && excludedSlideKeys.length > 0 ? { excludedSlideKeys } : {}),
    });
  }

  return {
    title: pageName.replace(/^presentations\//i, '').trim() || pageName,
    theme,
    aspectRatio,
    slides,
  };
}

function encodeFilePathSegments(pathStr: string): string {
  return pathStr
    .split('/')
    .map((seg, idx) => {
      // Preserve Windows drive letter segment like "C:"
      if (idx === 0 && /^[a-zA-Z]:$/.test(seg)) return seg;
      if (idx === 1 && seg === '' && pathStr.startsWith('/')) return seg;
      try {
        // Avoid double-encoding already percent-encoded sequences
        return encodeURIComponent(decodeURIComponent(seg));
      } catch {
        return encodeURIComponent(seg);
      }
    })
    .join('/');
}

function toFileUrl(graphPath: string, relativeAssetPath: string): string {
  const normalizedGraph = graphPath.replace(/\\/g, '/').replace(/\/+$/, '');
  const normalizedAsset = relativeAssetPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const fullPath = `${normalizedGraph}/${normalizedAsset}`;
  const encoded = encodeFilePathSegments(fullPath);
  return encoded.startsWith('/') ? `file://${encoded}` : `file:///${encoded}`;
}

function toAbsoluteFileUrl(absPath: string): string {
  const normalized = absPath.replace(/\\/g, '/');
  const encoded = encodeFilePathSegments(normalized);
  return encoded.startsWith('/') ? `file://${encoded}` : `file:///${encoded}`;
}

export function normalizeGraphRelativeAssetPath(url: string, isWikilink = false): string | null {
  const { url: extracted } = parseMarkdownMediaTarget(url);
  const clean = extracted.trim().replace(/^file:(?!\/\/)/i, '').replace(/\\/g, '/');
  if (!clean) return null;
  if (/^(?:https?:|data:|blob:|file:\/\/|assets:|lsp:)/i.test(clean)) return null;
  if (/^[a-zA-Z]:\//.test(clean)) return null;

  if (clean.startsWith('../assets/')) return `assets/${clean.slice('../assets/'.length)}`;
  if (clean.startsWith('./assets/')) return `assets/${clean.slice('./assets/'.length)}`;
  if (clean.startsWith('assets/')) return clean;
  if (clean.startsWith('/assets/')) return clean.slice(1);
  if (clean.startsWith('../pages/')) return `pages/${clean.slice('../pages/'.length)}`;
  if (clean.startsWith('./pages/')) return `pages/${clean.slice('./pages/'.length)}`;
  if (clean.startsWith('pages/')) return clean;
  if (clean.startsWith('../')) return clean.slice(3);
  if (clean.startsWith('./')) return clean.slice(2);
  if (isWikilink && !clean.startsWith('/')) {
    return clean.includes('/') ? clean : `assets/${clean}`;
  }
  return null;
}

export function resolveFallbackFileUrl(
  url: string,
  graphPath?: string,
  isWikilink = false
): string | undefined {
  const { url: extracted } = parseMarkdownMediaTarget(url);
  const clean = extracted.trim().replace(/^file:(?!\/\/)/i, '');
  if (!clean || /^(?:https?:|data:|blob:|assets:|lsp:)/i.test(clean)) return undefined;
  if (/^file:\/\//i.test(clean)) return clean;

  const rel = normalizeGraphRelativeAssetPath(clean, isWikilink);
  if (rel && graphPath) {
    return toFileUrl(graphPath, rel);
  }
  const normalized = clean.replace(/\\/g, '/');
  if (/^[a-zA-Z]:\//.test(normalized) || (normalized.startsWith('/') && !normalized.startsWith('/assets/'))) {
    return toAbsoluteFileUrl(normalized);
  }
  return undefined;
}

export function resolveAssetPath(
  url: string,
  graphPath?: string,
  assetUrlMap?: ReadonlyMap<string, string>,
  isWikilink = false
): string {
  const { url: extracted } = parseMarkdownMediaTarget(url);
  const trimmed = extracted.trim().replace(/^file:(?!\/\/)/i, '');
  if (!trimmed) return trimmed;

  if (assetUrlMap) {
    const direct = assetUrlMap.get(trimmed);
    if (direct) return direct;
    const relKey = normalizeGraphRelativeAssetPath(trimmed, isWikilink);
    if (relKey) {
      const mapped = assetUrlMap.get(relKey);
      if (mapped) return mapped;
    }
  }

  if (/^(?:https?:|data:|blob:|file:\/\/|assets:|lsp:)/i.test(trimmed)) return trimmed;

  const rel = normalizeGraphRelativeAssetPath(trimmed, isWikilink);
  if (rel && graphPath) {
    return toFileUrl(graphPath, rel);
  }

  const normalizedUrl = trimmed.replace(/\\/g, '/');
  if (/^[a-zA-Z]:\//.test(normalizedUrl) || (normalizedUrl.startsWith('/') && !normalizedUrl.startsWith('/assets/'))) {
    return toAbsoluteFileUrl(normalizedUrl);
  }

  return trimmed;
}

export function collectSlidesLocalAssetPaths(slides: SlideNode[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];

  const scanText = (text: string) => {
    for (const ref of extractMediaReferencesFromText(text)) {
      const rel = normalizeGraphRelativeAssetPath(ref.rawPath, Boolean(ref.isWikilink));
      if (rel && !seen.has(rel)) {
        seen.add(rel);
        out.push(rel);
      }
    }
  };

  const walkBlocks = (blocks: SlideBlockItem[]) => {
    for (const b of blocks) {
      if (b.content) scanText(b.content);
      if (b.children.length) walkBlocks(b.children);
    }
  };

  for (const slide of slides) {
    if (slide.title) scanText(slide.title);
    walkBlocks(slide.bodyBlocks);
  }

  return out;
}

export function extractSlideImageUrls(
  slide: SlideNode,
  graphPath?: string,
  assetUrlMap?: ReadonlyMap<string, string>
): string[] {
  const urls: string[] = [];
  const seen = new Set<string>();

  const scan = (text: string) => {
    for (const ref of extractMediaReferencesFromText(text)) {
      if (ref.kind !== 'image') continue;
      const resolved = resolveAssetPath(ref.rawPath, graphPath, assetUrlMap, Boolean(ref.isWikilink));
      if (resolved && !seen.has(resolved)) {
        seen.add(resolved);
        urls.push(resolved);
      }
    }
  };

  const walk = (blocks: SlideBlockItem[]) => {
    for (const b of blocks) {
      if (b.content) scan(b.content);
      if (b.children.length) walk(b.children);
    }
  };

  if (slide.title) scan(slide.title);
  walk(slide.bodyBlocks);
  return urls;
}

function serializeSlideBlockTreeToMarkdown(block: SlideBlockItem, depth = 0): string {
  const lines: string[] = [];
  const indent = '  '.repeat(depth);
  const content = block.content.trim();
  if (content) {
    if (depth === 0) {
      lines.push(content);
    } else {
      const [first, ...rest] = content.split('\n');
      lines.push(`${indent}- ${first}`);
      for (const line of rest) {
        lines.push(`${indent}  ${line}`);
      }
    }
  }
  const nextDepth = depth === 0 && !content ? 0 : depth + 1;
  for (const child of block.children) {
    const sub = serializeSlideBlockTreeToMarkdown(child, nextDepth);
    if (sub) lines.push(sub);
  }
  return lines.join('\n');
}

function makePartLabelFromContent(content: string): string {
  const media = extractMediaReferencesFromText(content);
  if (media.length > 0 && countStandaloneImageBlockItems(content) > 0) {
    const file = media[0].rawPath.split(/[\\/]/).pop() || 'image';
    return `Image: ${media[0].label || file}`.slice(0, 60);
  }
  const first = content.trim().split('\n')[0]?.trim() || 'Slide content';
  return first.length > 60 ? `${first.slice(0, 57)}...` : first;
}

export function slideBlocksToDeckParts(
  blocks: SlideBlockItem[],
  defaultPageName?: string
): Omit<DeckContentPart, 'id'>[] {
  const parts: Omit<DeckContentPart, 'id'>[] = [];
  const seenUuids = new Set<string>();

  const visit = (items: SlideBlockItem[]) => {
    for (const item of items) {
      if (item.uuid) {
        if (seenUuids.has(item.uuid)) continue;
        seenUuids.add(item.uuid);
        parts.push({
          kind: 'block',
          pageName: defaultPageName,
          blockUuid: item.uuid,
          label: makePartLabelFromContent(item.content),
        });
        continue;
      }

      // Synthetic split heading wrapper (e.g. `## Section` whose children were auto-split):
      // emit the heading as custom markdown and preserve live block links for its intact children
      if (/^#{2,6}\s+/.test(item.content.trim()) && item.children.length > 0) {
        parts.push({
          kind: 'custom',
          label: makePartLabelFromContent(item.content),
          customMarkdown: item.content.trim(),
        });
        visit(item.children);
        continue;
      }

      const md = serializeSlideBlockTreeToMarkdown(item, 0).trim();
      if (md) {
        parts.push({
          kind: 'custom',
          label: makePartLabelFromContent(md),
          customMarkdown: md,
        });
      }
    }
  };

  visit(blocks);
  return parts;
}

/**
 * Replaces a Logseq block's visible body while preserving any existing property lines
 * (`key:: val`) and `:LOGBOOK:` drawers so block IDs (`id::`) and metadata stay intact.
 */
export function mergeBlockContentPreservingProps(existingRaw: string, newBody: string): string {
  const preserved: string[] = [];
  let inFence = false;
  let inLogbook = false;

  for (const line of existingRaw.split(/\r?\n/)) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (!inFence) {
      if (!inLogbook && /^\s*:LOGBOOK:\s*$/i.test(line)) {
        inLogbook = true;
        preserved.push(line);
        continue;
      }
      if (inLogbook) {
        preserved.push(line);
        if (/^\s*:END:\s*$/i.test(line)) inLogbook = false;
        continue;
      }
      if (PROP_LINE_RE.test(line)) {
        preserved.push(line);
      }
    }
  }

  const trimmedBody = newBody.trim();
  if (preserved.length === 0) return trimmedBody;
  if (!trimmedBody) return preserved.join('\n');
  return `${trimmedBody}\n${preserved.join('\n')}`;
}

/**
 * Updates, inserts, or removes a single Logseq block property (`key:: value`) without
 * altering the rest of the block's text or other properties.
 */
export function replaceBlockProperty(
  existingRaw: string,
  propKey: string,
  value: string | undefined
): string {
  const keyLower = propKey.toLowerCase();
  const cleanVal = value?.trim();
  const lines = existingRaw.split(/\r?\n/);
  const out: string[] = [];
  let inFence = false;
  let inLogbook = false;
  let replaced = false;

  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      out.push(line);
      continue;
    }
    if (!inFence) {
      if (!inLogbook && /^\s*:LOGBOOK:\s*$/i.test(line)) {
        inLogbook = true;
        out.push(line);
        continue;
      }
      if (inLogbook) {
        out.push(line);
        if (/^\s*:END:\s*$/i.test(line)) inLogbook = false;
        continue;
      }
    }
    const m = !inFence ? line.match(PROP_LINE_RE) : null;
    if (m && m[1].toLowerCase() === keyLower) {
      if (cleanVal && !replaced) {
        out.push(`${propKey}:: ${cleanVal}`);
        replaced = true;
      }
      continue;
    }
    out.push(line);
  }

  if (cleanVal && !replaced) {
    out.push(`${propKey}:: ${cleanVal}`);
  }
  return out.join('\n').trim();
}

/**
 * Updates the title line of a Logseq slide header block while preserving heading prefix (`# `),
 * `#slide` / `[[slide]]` markers, subsequent lines, and block properties.
 */
export function replaceSlideTitleInBlock(existingRaw: string, newTitle: string): string {
  const cleanTitle = newTitle.replace(/\r?\n+/g, ' ').trim();
  if (!cleanTitle) return existingRaw;
  const lines = existingRaw.split(/\r?\n/);
  let inFence = false;
  let inLogbook = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (!inFence) {
      if (!inLogbook && /^\s*:LOGBOOK:\s*$/i.test(line)) {
        inLogbook = true;
        continue;
      }
      if (inLogbook) {
        if (/^\s*:END:\s*$/i.test(line)) inLogbook = false;
        continue;
      }
      if (PROP_LINE_RE.test(line)) continue;
    }
    if (!line.trim()) continue;

    const headingPrefix = line.match(/^(\s*#{1,6}\s+)/)?.[1] ?? '';
    const hasHashSlide = /(?:^|\s)#slide\b/i.test(line);
    const hasWikiSlide = /\[\[slide\]\]/i.test(line);
    const suffix = hasHashSlide ? ' #slide' : hasWikiSlide ? ' [[slide]]' : '';
    lines[i] = `${headingPrefix}${cleanTitle}${suffix}`;
    return lines.join('\n');
  }

  return `# ${cleanTitle}${existingRaw ? `\n${existingRaw}` : ''}`;
}
