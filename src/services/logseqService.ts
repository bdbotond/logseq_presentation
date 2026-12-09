import type {} from '@logseq/libs';
import type {
  DeckSlideEntry,
  LogseqBlockNode,
  PageBlockOutlineItem,
  PresentationDeck,
  SlideBlockItem,
  SlideNode,
} from '../types';
import {
  applySlideContentFilters,
  autoSplitLongSlides,
  buildDeckGraphBlocks,
  cleanSlideTag,
  collectSlidesLocalAssetPaths,
  extractMediaReferencesFromText,
  getDeckGraphPageName,
  hasMarkdownTable,
  hasSlideTag,
  isDividerBlock,
  mergeBlockContentPreservingProps,
  parseBlocksToSlides,
  parseGraphPageToDeck,
  replaceBlockProperty,
  replaceSlideTitleInBlock,
  stripBlockProperties,
  toSlideBlockItems,
  type GraphBlockSpec,
} from './slideParser';
import { getSlideFilterConfig, type SlideFilterConfig } from './settings';

const EMBED_BLOCK_RE = /\{\{embed\s+\(\(([0-9a-f-]+)\)\)\}\}|\(\(([0-9a-f-]+)\)\)/gi;
const EMBED_PAGE_RE = /\{\{embed\s+\[\[([^\]]+)\]\]\}\}/gi;
const EMBED_ANY_RE = /\{\{embed\s+(?:\(\([0-9a-f-]+\)\)|\[\[[^\]]+\]\])\}\}/i;

function extractPageName(page: any): string | null {
  if (!page || typeof page !== 'object') return null;
  const raw = page.originalName || page['original-name'] || page.name;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
}

function detectBlockKind(clean: string): {
  kind: PageBlockOutlineItem['kind'];
  mediaCount?: number;
} {
  const first = clean.split('\n')[0]?.trim() ?? '';
  const media = extractMediaReferencesFromText(clean);
  const mediaCount = media.length > 0 ? media.length : undefined;

  if (/^#\s+/.test(first)) return { kind: 'h1', mediaCount };
  if (/^#{2,6}\s+/.test(first)) return { kind: 'h2', mediaCount };
  if (hasMarkdownTable(clean)) return { kind: 'table', mediaCount };
  if (/^```/.test(first)) return { kind: 'code' };
  if (EMBED_ANY_RE.test(clean)) return { kind: 'embed', mediaCount };
  if (media.length > 0) return { kind: media[0].kind, mediaCount };
  return { kind: 'block' };
}

function makePreview(clean: string, kind: PageBlockOutlineItem['kind']): string {
  if (kind === 'table') {
    const header = clean.split('\n')[0]?.trim() || 'Table';
    return `Table: ${header.slice(0, 60)}`;
  }
  if (kind === 'image' || kind === 'video' || kind === 'audio' || kind === 'pdf') {
    const media = extractMediaReferencesFromText(clean);
    const firstRef = media[0];
    const fileLabel =
      firstRef?.label || firstRef?.rawPath.split(/[\\/]/).pop() || kind.toUpperCase();
    const firstLine = clean.split('\n')[0]?.trim() || '';
    const prefix = kind === 'pdf' ? 'PDF' : kind.charAt(0).toUpperCase() + kind.slice(1);
    const nonMediaFirst =
      firstLine && extractMediaReferencesFromText(firstLine).length === 0 ? firstLine : '';
    const extra = media.length > 1 ? ` (+${media.length - 1})` : '';
    const text = nonMediaFirst
      ? `${nonMediaFirst} — ${prefix}: ${fileLabel}${extra}`
      : `${prefix}: ${fileLabel}${extra}`;
    return text.length > 80 ? `${text.slice(0, 77)}...` : text;
  }
  if (kind === 'embed') {
    const pageEmbed = clean.match(/\{\{embed\s+\[\[([^\]]+)\]\]\}\}/i);
    if (pageEmbed) return `Embed page: [[${pageEmbed[1]}]]`;
    const blkEmbed = clean.match(/\{\{embed\s+\(\(([0-9a-f-]+)\)\)\}\}/i);
    if (blkEmbed) return `Embed block: ((${blkEmbed[1].slice(0, 8)}))`;
  }
  if (kind === 'code') {
    const lang = clean.match(/^```([a-zA-Z0-9_-]*)/)?.[1] || 'code';
    return `Code block (${lang})`;
  }
  const first = clean.split('\n')[0]?.trim() || '';
  return first.length > 80 ? `${first.slice(0, 77)}...` : first;
}

function demoteH1Recursive(item: SlideBlockItem): SlideBlockItem {
  return {
    ...item,
    content: item.content.replace(/^#\s+/, '## '),
    children: item.children.map(demoteH1Recursive),
  };
}

function blockNodeToSlideItems(
  node: LogseqBlockNode,
  notesOut: string[],
  filters?: SlideFilterConfig
): SlideBlockItem[] {
  return toSlideBlockItems(node, notesOut, filters).map(demoteH1Recursive);
}

export interface ExpandedDeckEntryGroup {
  entry: DeckSlideEntry;
  entryIndex: number;
  startIndex: number;
  slides: SlideNode[];
  excludedSlides: Array<{ slideKey: string; title: string }>;
}

export class LogseqService {
  private static instance: LogseqService;
  private assetUrlCache = new Map<string, string>();

  static getInstance(): LogseqService {
    if (!LogseqService.instance) {
      LogseqService.instance = new LogseqService();
    }
    return LogseqService.instance;
  }

  async getGraphPath(): Promise<string | undefined> {
    try {
      const graph = await logseq.App.getCurrentGraph();
      return graph?.path;
    } catch {
      return undefined;
    }
  }

  async resolveAssetUrlMap(
    slides: SlideNode[],
    graphPath?: string
  ): Promise<Map<string, string>> {
    const relPaths = collectSlidesLocalAssetPaths(slides);
    const result = new Map<string, string>();
    if (relPaths.length === 0) return result;

    const makeUrlFn = (logseq as any)?.Assets?.makeUrl;
    if (typeof makeUrlFn !== 'function') return result;

    await Promise.all(
      relPaths.map(async (relPath) => {
        const cacheKey = `${graphPath ?? ''}::${relPath}`;
        const cached = this.assetUrlCache.get(cacheKey);
        if (cached) {
          result.set(relPath, cached);
          return;
        }
        const candidates = relPath.startsWith('assets/')
          ? [relPath, `../${relPath}`]
          : [relPath];
        for (const candidate of candidates) {
          try {
            const url = await makeUrlFn.call((logseq as any).Assets, candidate);
            if (typeof url === 'string' && url.trim() && /^(?:assets:|file:|https?:|lsp:|blob:|data:)/i.test(url.trim())) {
              const cleanUrl = url.trim();
              this.assetUrlCache.set(cacheKey, cleanUrl);
              result.set(relPath, cleanUrl);
              return;
            }
          } catch {
            // Fall through to next candidate or file:// fallback
          }
        }
      })
    );

    return result;
  }

  async getCurrentPageName(): Promise<string | null> {
    try {
      const page = await logseq.Editor.getCurrentPage();
      return extractPageName(page);
    } catch {
      return null;
    }
  }

  async listPages(): Promise<string[]> {
    try {
      const pages = await logseq.Editor.getAllPages();
      if (!pages) return [];
      const byLower = new Map<string, string>();
      for (const p of pages) {
        const name = extractPageName(p);
        if (!name) continue;
        const key = name.toLowerCase();
        const existing = byLower.get(key);
        // Prefer mixed-case originalName over lowercase internal name
        if (!existing || (existing === existing.toLowerCase() && name !== name.toLowerCase())) {
          byLower.set(key, name);
        }
      }
      return Array.from(byLower.values()).sort((a, b) => a.localeCompare(b));
    } catch {
      return [];
    }
  }

  private async hydrateBlockTree(
    rawNodes: unknown[] | null | undefined,
    seenUuids = new Set<string>()
  ): Promise<LogseqBlockNode[]> {
    if (!Array.isArray(rawNodes) || rawNodes.length === 0) return [];
    const out: LogseqBlockNode[] = [];

    for (const entry of rawNodes) {
      if (!entry) continue;
      if (Array.isArray(entry)) {
        // Handle Logseq BlockUUIDTuple: ['uuid', '<uuid>']
        if (entry[0] === 'uuid' && typeof entry[1] === 'string' && !seenUuids.has(entry[1])) {
          const uuid = entry[1];
          seenUuids.add(uuid);
          try {
            const fetched = (await logseq.Editor.getBlock(uuid, {
              includeChildren: true,
            })) as any;
            if (fetched && typeof fetched === 'object') {
              const children = await this.hydrateBlockTree(fetched.children, seenUuids);
              out.push({
                uuid: fetched.uuid || uuid,
                content: typeof fetched.content === 'string' ? fetched.content : '',
                properties: fetched.properties,
                children,
              });
            }
          } catch {
            // Skip unreadable tuple block
          }
        }
        continue;
      }

      if (typeof entry === 'object') {
        const obj = entry as any;
        const uuid = typeof obj.uuid === 'string' ? obj.uuid : '';
        if (uuid) seenUuids.add(uuid);
        const children = await this.hydrateBlockTree(obj.children, seenUuids);
        out.push({
          uuid,
          content: typeof obj.content === 'string' ? obj.content : '',
          properties: obj.properties,
          children,
        });
      }
    }

    return out;
  }

  async getPageOutlineBlocks(pageName: string): Promise<PageBlockOutlineItem[]> {
    const rawTree = await logseq.Editor.getPageBlocksTree(pageName);
    const tree = await this.hydrateBlockTree(rawTree as unknown[] | null);
    if (tree.length === 0) return [];

    const items: PageBlockOutlineItem[] = [];
    const walk = (nodes: LogseqBlockNode[], depth: number) => {
      for (const node of nodes) {
        const { clean } = stripBlockProperties(node.content || '');
        if (clean) {
          const { kind, mediaCount } = detectBlockKind(clean);
          items.push({
            uuid: node.uuid,
            pageName,
            depth,
            preview: makePreview(clean, kind),
            kind,
            childCount: node.children?.length ?? 0,
            mediaCount,
          });
        }
        if (node.children?.length) {
          walk(node.children, depth + 1);
        }
      }
    };

    walk(tree, 0);
    return items;
  }

  private async resolveEmbedsInBlocks(
    blocks: LogseqBlockNode[],
    visited: Set<string>,
    embedDepth = 0
  ): Promise<LogseqBlockNode[]> {
    if (embedDepth > 3) return blocks;
    const resolved: LogseqBlockNode[] = [];

    for (const block of blocks) {
      let content = block.content || '';
      const extraChildren: LogseqBlockNode[] = [];

      const pageMatches = [...content.matchAll(EMBED_PAGE_RE)];
      for (const m of pageMatches) {
        const refPage = m[1];
        const key = `page:${refPage.toLowerCase()}`;
        if (!visited.has(key)) {
          const branchVisited = new Set(visited);
          branchVisited.add(key);
          try {
            const rawTree = await logseq.Editor.getPageBlocksTree(refPage);
            const tree = await this.hydrateBlockTree(rawTree as unknown[] | null);
            if (tree.length > 0) {
              const sub = await this.resolveEmbedsInBlocks(tree, branchVisited, embedDepth + 1);
              extraChildren.push(...sub);
            }
            content = content.replace(m[0], () => `**${refPage}**`);
          } catch {
            // Leave unresolved page embed as-is
          }
        }
      }

      const blockMatches = [...content.matchAll(EMBED_BLOCK_RE)];
      for (const m of blockMatches) {
        const uuid = m[1] || m[2];
        const key = `block:${uuid}`;
        if (uuid && !visited.has(key)) {
          const branchVisited = new Set(visited);
          branchVisited.add(key);
          try {
            const rawTarget = await logseq.Editor.getBlock(uuid, {
              includeChildren: true,
            });
            const [target] = rawTarget ? await this.hydrateBlockTree([rawTarget]) : [];
            if (target) {
              const [resolvedTarget] = await this.resolveEmbedsInBlocks(
                [target],
                branchVisited,
                embedDepth + 1
              );
              const { clean: targetClean } = stripBlockProperties(resolvedTarget?.content || '');
              if (m[0].toLowerCase().startsWith('{{embed')) {
                content = content.replace(m[0], () => targetClean);
                if (resolvedTarget?.children?.length) {
                  extraChildren.push(...resolvedTarget.children);
                }
              } else {
                const snippet = targetClean.split('\n')[0]?.trim() || uuid;
                content = content.replace(m[0], () => snippet);
              }
            }
          } catch {
            // Leave unresolved reference as-is
          }
        }
      }

      // Walking existing block children does NOT increase embed recursion depth
      const resolvedChildren = block.children
        ? await this.resolveEmbedsInBlocks(block.children, visited, embedDepth)
        : [];

      resolved.push({
        ...block,
        content,
        children: [...resolvedChildren, ...extraChildren],
      });
    }

    return resolved;
  }

  async fetchPageSlides(
    pageName: string,
    options?: { autoSplit?: boolean }
  ): Promise<SlideNode[]> {
    const rawTree = await logseq.Editor.getPageBlocksTree(pageName);
    const hydratedTree = await this.hydrateBlockTree(rawTree as unknown[] | null);
    if (hydratedTree.length === 0) {
      return [
        {
          id: `empty-${pageName}`,
          title: pageName,
          bodyBlocks: [],
          sourcePage: pageName,
        },
      ];
    }

    const visited = new Set<string>([`page:${pageName.toLowerCase()}`]);
    const resolvedTree = await this.resolveEmbedsInBlocks(hydratedTree, visited, 0);
    return parseBlocksToSlides(resolvedTree, pageName, {
      ...options,
      filters: getSlideFilterConfig(),
    });
  }

  async resolveDeckSlideEntryDetailed(entry: DeckSlideEntry): Promise<{
    slides: SlideNode[];
    excludedSlides: Array<{ slideKey: string; title: string }>;
  }> {
    // Pure whole-page entry (one or more whole-page parts): expand all slides of every referenced page live
    if (
      entry.parts.length >= 1 &&
      entry.parts.every((p) => p.kind === 'page' && Boolean(p.pageName))
    ) {
      const allPageSlides: SlideNode[] = [];
      for (const part of entry.parts) {
        const pageName = part.pageName!;
        const sub = await this.fetchPageSlides(pageName);
        for (const s of sub) {
          s.slideKey = `${pageName}::${s.id}`;
          allPageSlides.push(s);
        }
      }

      const excludedSet = new Set(entry.excludedSlideKeys ?? []);
      const excludedSlides: Array<{ slideKey: string; title: string }> = [];
      const visibleSlides: SlideNode[] = [];
      for (const s of allPageSlides) {
        if (s.slideKey && excludedSet.has(s.slideKey)) {
          excludedSlides.push({ slideKey: s.slideKey, title: s.title });
        } else {
          visibleSlides.push(s);
        }
      }

      if (visibleSlides.length === 0) {
        return { slides: [], excludedSlides };
      }

      if (entry.parts.length === 1 && visibleSlides.length === 1 && excludedSlides.length === 0) {
        const single = visibleSlides[0];
        const partPageName = entry.parts[0].pageName!.trim();
        const entryTitle = entry.title.trim();
        const hasCustomTitle =
          Boolean(entryTitle) && entryTitle.toLowerCase() !== partPageName.toLowerCase();
        const resolvedTitle = hasCustomTitle
          ? entryTitle
          : single.explicitTitle && single.title
            ? single.title
            : entryTitle || single.title;
        const mergedNotes = [entry.notes?.trim(), single.notes?.trim()]
          .filter(Boolean)
          .join('\n') || undefined;
        return {
          slides: [
            {
              ...single,
              id: entry.id,
              title: resolvedTitle,
              notes: mergedNotes,
              layout: entry.layout ?? single.layout,
            },
          ],
          excludedSlides,
        };
      }

      for (let i = 0; i < visibleSlides.length; i++) {
        const s = visibleSlides[i];
        s.id = i === 0 ? entry.id : `${entry.id}-${i}`;
        if (entry.layout && !s.layout) {
          s.layout = entry.layout;
        }
      }
      if (entry.parts.length === 1 && visibleSlides[0]) {
        const partPageName = entry.parts[0].pageName!.trim();
        const entryTitle = entry.title.trim();
        if (
          entryTitle &&
          entryTitle.toLowerCase() !== partPageName.toLowerCase() &&
          !visibleSlides[0].explicitTitle
        ) {
          visibleSlides[0].title = entryTitle;
        }
      }
      if (entry.notes?.trim() && visibleSlides[0]) {
        visibleSlides[0].notes = visibleSlides[0].notes
          ? `${entry.notes.trim()}\n${visibleSlides[0].notes}`
          : entry.notes.trim();
      }
      return { slides: visibleSlides, excludedSlides };
    }

    // Composite slide built from selected blocks, page parts, and/or custom markdown
    const bodyBlocks: SlideBlockItem[] = [];
    const extractedNotes: string[] = [];
    if (entry.notes?.trim()) {
      extractedNotes.push(entry.notes.trim());
    }
    let sourceUuid: string | undefined;
    let sourcePage: string | undefined;
    let liveHeaderTitle: string | undefined;

    for (let partIdx = 0; partIdx < entry.parts.length; partIdx++) {
      const part = entry.parts[partIdx];
      if (part.kind === 'custom' && part.customMarkdown?.trim()) {
        bodyBlocks.push({
          content: part.customMarkdown.trim(),
          children: [],
        });
      } else if (part.kind === 'block' && part.blockUuid) {
        if (!sourceUuid) {
          sourceUuid = part.blockUuid;
          sourcePage = part.pageName;
        }
        try {
          const rawFetched = await logseq.Editor.getBlock(part.blockUuid, {
            includeChildren: true,
          });
          const [raw] = rawFetched ? await this.hydrateBlockTree([rawFetched]) : [];
          if (!raw) {
            bodyBlocks.push({
              content: `> ⚠️ Missing block: **${part.label}** (\`${part.blockUuid.slice(0, 8)}\`)`,
              children: [],
            });
            continue;
          }
          const blockVisited = new Set<string>([`block:${part.blockUuid}`]);
          const [resolved] = await this.resolveEmbedsInBlocks([raw], blockVisited, 0);
          if (resolved) {
            const filters = getSlideFilterConfig();
            const { clean, properties } = stripBlockProperties(resolved.content || '');
            const cleanedText = applySlideContentFilters(cleanSlideTag(clean), filters);
            const lines = cleanedText.split('\n');
            const firstLine = lines[0]?.trim() ?? '';
            const restLines = lines.slice(1).join('\n').trim();
            const isSlideHeader = /^#\s+/.test(firstLine) || hasSlideTag(resolved, properties);
            const headerTitle = firstLine.replace(/^#{1,6}\s+/, '').trim();
            // Lift children of a slide header (# H1 or #slide / slide:: true) when it's the slide's sole/first header or matches title
            if (
              isSlideHeader &&
              (headerTitle.toLowerCase() === entry.title.trim().toLowerCase() ||
                (partIdx === 0 && entry.parts.length === 1))
            ) {
              if (partIdx === 0 && entry.parts.length === 1 && headerTitle) {
                liveHeaderTitle = headerTitle;
              }
              const propNote =
                (typeof resolved.properties?.slideNotes === 'string' && resolved.properties.slideNotes.trim()) ||
                (typeof resolved.properties?.['slide-notes'] === 'string' &&
                  String(resolved.properties['slide-notes']).trim()) ||
                properties['slide-notes'];
              if (propNote) extractedNotes.push(propNote);

              if (restLines) {
                bodyBlocks.push({ content: restLines, children: [] });
              }
              for (const c of resolved.children ?? []) {
                const { clean: childClean, properties: childProps } = stripBlockProperties(c.content || '');
                const childFirst = applySlideContentFilters(cleanSlideTag(childClean), filters)
                  .split('\n')[0]
                  ?.trim() ?? '';
                if (isDividerBlock(c.content || '') || /^#\s+/.test(childFirst) || hasSlideTag(c, childProps)) {
                  break;
                }
                const childItems = blockNodeToSlideItems(c, extractedNotes, filters);
                if (childItems.length > 0) bodyBlocks.push(...childItems);
              }
            } else {
              const items = blockNodeToSlideItems(resolved, extractedNotes, filters);
              if (items.length > 0) bodyBlocks.push(...items);
            }
          }
        } catch {
          bodyBlocks.push({
            content: `> ⚠️ Could not load block: **${part.label}**`,
            children: [],
          });
        }
      } else if (part.kind === 'page' && part.pageName) {
        if (!sourcePage) sourcePage = part.pageName;
        const subSlides = await this.fetchPageSlides(part.pageName, { autoSplit: false });
        for (const s of subSlides) {
          if (s.notes?.trim()) {
            extractedNotes.push(s.notes.trim());
          }
          if (s.title && s.title !== entry.title) {
            bodyBlocks.push({
              content: `## ${s.title}`,
              children: s.bodyBlocks,
            });
          } else {
            bodyBlocks.push(...s.bodyBlocks);
          }
        }
      }
    }

    return {
      slides: autoSplitLongSlides([
        {
          id: entry.id,
          title: liveHeaderTitle || entry.title || 'Untitled Slide',
          bodyBlocks,
          notes: extractedNotes.length > 0 ? extractedNotes.join('\n') : undefined,
          layout: entry.layout,
          sourcePage,
          sourceUuid,
        },
      ]),
      excludedSlides: [],
    };
  }

  async resolveDeckSlideEntry(entry: DeckSlideEntry): Promise<SlideNode[]> {
    const { slides } = await this.resolveDeckSlideEntryDetailed(entry);
    return slides;
  }

  async resolveExpandedDeckOutline(deck: PresentationDeck): Promise<{
    slides: SlideNode[];
    slideStartIndices: number[];
    groups: ExpandedDeckEntryGroup[];
  }> {
    const slides: SlideNode[] = [];
    const slideStartIndices: number[] = [];
    const groups: ExpandedDeckEntryGroup[] = [];

    for (let entryIndex = 0; entryIndex < deck.slides.length; entryIndex++) {
      const entry = deck.slides[entryIndex];
      const startIndex = slides.length;
      slideStartIndices.push(startIndex);
      const { slides: resolved, excludedSlides } = await this.resolveDeckSlideEntryDetailed(entry);
      slides.push(...resolved);
      groups.push({
        entry,
        entryIndex,
        startIndex,
        slides: resolved,
        excludedSlides,
      });
    }

    return { slides, slideStartIndices, groups };
  }

  async openPage(pageName: string): Promise<void> {
    await logseq.App.pushState('page', { name: pageName });
  }

  async openBlock(uuid: string, pageName?: string): Promise<void> {
    try {
      let targetPage = pageName;
      if (!targetPage) {
        const block = (await logseq.Editor.getBlock(uuid)) as any;
        if (block?.page?.id) {
          const page = (await logseq.Editor.getPage(block.page.id)) as any;
          targetPage = extractPageName(page) ?? undefined;
        }
      }
      if (targetPage) {
        await logseq.Editor.scrollToBlockInPage(targetPage, uuid);
        return;
      }
      await logseq.Editor.scrollToBlockInPage(uuid, uuid);
    } catch {
      await logseq.App.pushState('page', { name: uuid });
    }
  }

  async getBlockEditableContent(
    uuid: string
  ): Promise<{ body: string; raw: string; pageName?: string } | null> {
    try {
      const blk = (await logseq.Editor.getBlock(uuid)) as any;
      if (!blk || typeof blk.content !== 'string') return null;
      const { clean } = stripBlockProperties(blk.content);
      let pageName: string | undefined;
      if (blk.page?.id) {
        const page = (await logseq.Editor.getPage(blk.page.id)) as any;
        pageName = extractPageName(page) ?? undefined;
      }
      return { body: clean, raw: blk.content, pageName };
    } catch {
      return null;
    }
  }

  private async transformBlockContent(
    uuid: string,
    transform: (raw: string) => string
  ): Promise<boolean> {
    try {
      const blk = (await logseq.Editor.getBlock(uuid)) as any;
      if (!blk) return false;
      const existingRaw = typeof blk.content === 'string' ? blk.content : '';
      const updated = transform(existingRaw);
      if (updated === existingRaw) return true;
      await logseq.Editor.updateBlock(uuid, updated);
      return true;
    } catch {
      return false;
    }
  }

  async updateBlockBody(uuid: string, newBody: string): Promise<boolean> {
    return this.transformBlockContent(uuid, (raw) =>
      mergeBlockContentPreservingProps(raw, newBody)
    );
  }

  async updateBlockProperty(
    uuid: string,
    propKey: string,
    value: string | undefined
  ): Promise<boolean> {
    return this.transformBlockContent(uuid, (raw) =>
      replaceBlockProperty(raw, propKey, value)
    );
  }

  async updateSlideTitleOnPage(sourceUuid: string, newTitle: string): Promise<boolean> {
    return this.transformBlockContent(sourceUuid, (raw) =>
      replaceSlideTitleInBlock(raw, newTitle)
    );
  }

  async appendBlockToSource(opts: {
    sourcePage?: string;
    parentUuid?: string;
    content: string;
  }): Promise<{ uuid: string; pageName?: string } | null> {
    const text = opts.content.trim();
    if (!text) return null;
    try {
      if (opts.parentUuid) {
        const inserted = (await logseq.Editor.insertBlock(opts.parentUuid, text, {
          sibling: false,
        })) as { uuid?: string } | null;
        if (inserted?.uuid) {
          return { uuid: inserted.uuid, pageName: opts.sourcePage };
        }
      }
      if (opts.sourcePage) {
        const appended = (await logseq.Editor.appendBlockInPage(opts.sourcePage, text)) as {
          uuid?: string;
        } | null;
        if (appended?.uuid) {
          return { uuid: appended.uuid, pageName: opts.sourcePage };
        }
      }
      return null;
    } catch {
      return null;
    }
  }

  async deleteBlockFromPage(uuid: string): Promise<boolean> {
    try {
      await logseq.Editor.removeBlock(uuid);
      return true;
    } catch {
      return false;
    }
  }

  async saveDeckToGraph(deck: PresentationDeck): Promise<string> {
    const pageName = getDeckGraphPageName(deck.title);
    const existing = await logseq.Editor.getPage(pageName);
    let oldUuids: string[] = [];

    if (!existing) {
      await logseq.Editor.createPage(pageName, {}, { redirect: false, createFirstBlock: false });
    } else {
      const existingTree = (await logseq.Editor.getPageBlocksTree(pageName)) as
        | LogseqBlockNode[]
        | null;
      oldUuids = (existingTree ?? [])
        .map((blk) => blk.uuid)
        .filter((uuid): uuid is string => Boolean(uuid));
    }

    const specs = buildDeckGraphBlocks(deck);
    const insertChildren = async (parentUuid: string, children?: GraphBlockSpec[]) => {
      if (!children?.length) return;
      let prevUuid: string | null = null;
      for (const child of children) {
        const inserted: { uuid?: string } | null = prevUuid
          ? await logseq.Editor.insertBlock(prevUuid, child.content, {
              sibling: true,
              before: false,
            })
          : await logseq.Editor.insertBlock(parentUuid, child.content, {
              sibling: false,
            });
        if (inserted?.uuid) {
          prevUuid = inserted.uuid;
          if (child.children?.length) {
            await insertChildren(inserted.uuid, child.children);
          }
        }
      }
    };

    const createdTopUuids: string[] = [];
    try {
      for (const spec of specs) {
        const top = await logseq.Editor.appendBlockInPage(pageName, spec.content);
        if (top?.uuid) {
          createdTopUuids.push(top.uuid);
          if (spec.children?.length) {
            await insertChildren(top.uuid, spec.children);
          }
        }
      }
    } catch (err) {
      // Roll back partially written blocks so the previous graph page remains intact
      for (const uuid of createdTopUuids) {
        try {
          await logseq.Editor.removeBlock(uuid);
        } catch {
          // Best-effort rollback
        }
      }
      throw err;
    }

    // Remove previous blocks only after all new blocks were written successfully
    for (const uuid of oldUuids) {
      try {
        await logseq.Editor.removeBlock(uuid);
      } catch {
        // Ignore already-removed block
      }
    }

    return pageName;
  }

  async loadDeckFromGraphPage(
    pageName: string
  ): Promise<Omit<PresentationDeck, 'id' | 'updatedAt'> | null> {
    let tree: LogseqBlockNode[] = [];
    try {
      const rawTree = await logseq.Editor.getPageBlocksTree(pageName);
      tree = await this.hydrateBlockTree(rawTree as unknown[] | null);
    } catch {
      return null;
    }
    if (tree.length === 0) return null;
    const deck = parseGraphPageToDeck(pageName, tree);
    // Resolve readable labels and actual source page names for embedded block parts
    for (const slide of deck.slides) {
      for (const part of slide.parts) {
        if (part.kind === 'block' && part.blockUuid) {
          try {
            const blk = (await logseq.Editor.getBlock(part.blockUuid)) as any;
            if (blk?.content) {
              const { clean } = stripBlockProperties(blk.content);
              if (clean) part.label = makePreview(clean, detectBlockKind(clean).kind);
            }
            if (blk?.page?.id) {
              const page = (await logseq.Editor.getPage(blk.page.id)) as any;
              const resolvedName = extractPageName(page);
              if (resolvedName) part.pageName = resolvedName;
            }
          } catch {
            // Keep default label/pageName
          }
        }
      }
    }
    return deck;
  }
}
