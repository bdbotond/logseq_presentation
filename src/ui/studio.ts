import '@logseq/libs';
import { DeckStore } from '../services/deckStore';
import { LogseqService } from '../services/logseqService';
import { getSlideFilterConfig, setHideAllTagsSetting } from '../services/settings';
import { extractSlideImageUrls, slideBlocksToDeckParts } from '../services/slideParser';
import type {
  AspectRatio,
  DeckContentPart,
  DeckSlideEntry,
  PageBlockOutlineItem,
  PresentationDeck,
  SlideLayout,
  SlideNode,
  ThemeId,
} from '../types';
import { ICONS } from './icons';
import { PresentationPlayer } from './player';
import {
  attachAssetFallbackHandler,
  escapeHtml,
  hydrateMermaidDiagrams,
  isSafeUrl,
  renderSlideHtml,
} from './renderer';
import {
  applyLogseqThemeVars,
  getAspectRatioClass,
  getThemeClasses,
  getThemePolarity,
  renderAspectRatioOptionsHtml,
  renderThemeOptionsHtml,
} from './themes';

const PAGE_BATCH_SIZE = 80;

interface EditingBlockState {
  uuid: string;
  pageName?: string;
  body: string;
  partId?: string;
}

export class PresentationStudio {
  private static instance: PresentationStudio;
  private container: HTMLElement | null = null;
  private isOpen = false;
  private logseqMode: 'light' | 'dark' = 'dark';
  private graphPath?: string;

  private selectedDeckId: string | null = null;
  private selectedSlideId: string | null = null;
  private selectedSubSlideIndex = 0;
  private editingPartId: string | null = null;
  private editingBlock: EditingBlockState | null = null;
  private confirmDeleteDeckId: string | null = null;
  private confirmDeleteTimer: number | null = null;
  private scrollActiveSlideIntoView = false;
  private renderSeq = 0;

  private allPages: string[] = [];
  private pageSearch = '';
  private pageRenderLimit = PAGE_BATCH_SIZE;
  private inspectedPage: string | null = null;
  private inspectedBlocks: PageBlockOutlineItem[] = [];
  private checkedBlockUuids = new Set<string>();
  private loadingBlocks = false;

  // Two-way live sync state
  private dbChangeUnsub: (() => void) | null = null;
  private dbRefreshTimer: number | null = null;
  private titleSyncTimer: number | null = null;
  private notesSyncTimer: number | null = null;
  private suppressDbSyncUntil = 0;
  private pendingDbRefresh = false;

  private keyHandler: (e: KeyboardEvent) => void;

  private constructor() {
    this.keyHandler = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && this.isOpen) {
        if (PresentationPlayer.getInstance().isOpen()) return;
        const tag = (document.activeElement?.tagName || '').toLowerCase();
        if (tag === 'input' || tag === 'textarea' || tag === 'select') {
          (document.activeElement as HTMLElement).blur();
          return;
        }
        this.close();
      }
    };
  }

  static getInstance(): PresentationStudio {
    if (!PresentationStudio.instance) {
      PresentationStudio.instance = new PresentationStudio();
    }
    return PresentationStudio.instance;
  }

  isStudioOpen(): boolean {
    return this.isOpen;
  }

  restoreBounds(): void {
    if (this.isOpen) {
      this.applyFullWindowStyle();
    }
  }

  refreshFromSettings(): void {
    if (this.isOpen) {
      void this.render();
    }
  }

  private clearEditingState(): void {
    this.editingPartId = null;
    this.editingBlock = null;
  }

  private clearDeleteConfirm(): void {
    this.confirmDeleteDeckId = null;
    if (this.confirmDeleteTimer !== null) {
      window.clearTimeout(this.confirmDeleteTimer);
      this.confirmDeleteTimer = null;
    }
  }

  private markSelfWrite(ms = 1200): void {
    this.suppressDbSyncUntil = Math.max(this.suppressDbSyncUntil, Date.now() + ms);
  }

  private subscribeDbChanges(): void {
    this.unsubscribeDbChanges();
    try {
      const unsub = logseq.DB?.onChanged?.(() => {
        if (!this.isOpen) return;
        if (Date.now() < this.suppressDbSyncUntil) return;
        const activeTag = (document.activeElement?.tagName || '').toLowerCase();
        if (
          this.container?.contains(document.activeElement) &&
          (activeTag === 'input' || activeTag === 'textarea' || activeTag === 'select')
        ) {
          this.pendingDbRefresh = true;
          return;
        }
        if (this.dbRefreshTimer !== null) window.clearTimeout(this.dbRefreshTimer);
        this.dbRefreshTimer = window.setTimeout(async () => {
          this.dbRefreshTimer = null;
          if (!this.isOpen) return;
          if (this.inspectedPage) {
            await this.inspectPage(this.inspectedPage, false);
          }
          await this.render();
        }, 450);
      });
      if (typeof unsub === 'function') {
        this.dbChangeUnsub = unsub;
      }
    } catch {
      // Ignore if DB.onChanged is unavailable
    }
  }

  private unsubscribeDbChanges(): void {
    if (this.dbRefreshTimer !== null) {
      window.clearTimeout(this.dbRefreshTimer);
      this.dbRefreshTimer = null;
    }
    if (this.titleSyncTimer !== null) {
      window.clearTimeout(this.titleSyncTimer);
      this.titleSyncTimer = null;
    }
    if (this.notesSyncTimer !== null) {
      window.clearTimeout(this.notesSyncTimer);
      this.notesSyncTimer = null;
    }
    if (this.dbChangeUnsub) {
      try {
        this.dbChangeUnsub();
      } catch {
        // Ignore unsubscribe error
      }
      this.dbChangeUnsub = null;
    }
  }

  async toggle(): Promise<void> {
    if (this.isOpen) this.close();
    else await this.open();
  }

  async open(): Promise<void> {
    this.isOpen = true;
    const store = DeckStore.getInstance();
    const svc = LogseqService.getInstance();

    try {
      const cfg = await logseq.App.getUserConfigs();
      this.logseqMode = cfg.preferredThemeMode === 'light' ? 'light' : 'dark';
    } catch {
      this.logseqMode = 'dark';
    }

    this.graphPath = await svc.getGraphPath();
    let decks = await store.load();
    if (decks.length === 0) {
      const created = await store.createDeck('My Presentation', 'logseq');
      decks = [created];
    }

    if (!this.selectedDeckId || !store.getDeck(this.selectedDeckId)) {
      this.selectedDeckId = decks[0].id;
    }

    const activeDeck = store.getDeck(this.selectedDeckId)!;
    if (!this.selectedSlideId || !activeDeck.slides.some((s) => s.id === this.selectedSlideId)) {
      this.selectedSlideId = activeDeck.slides[0]?.id ?? null;
      this.selectedSubSlideIndex = 0;
    }

    // Always refresh pages & inspected page blocks so edits made in Logseq appear immediately
    this.allPages = await svc.listPages();
    const currentPage = await svc.getCurrentPageName();
    const validInspected =
      this.inspectedPage &&
      this.allPages.find((p) => p.toLowerCase() === this.inspectedPage!.toLowerCase());
    const targetInspect = validInspected || currentPage || this.allPages[0] || null;
    if (targetInspect) {
      await this.inspectPage(targetInspect, false);
    }

    if (!this.isOpen) return;
    this.applyFullWindowStyle();
    logseq.showMainUI({ autoFocus: true });
    window.addEventListener('keydown', this.keyHandler);
    this.subscribeDbChanges();
    await this.render();
  }

  close(): void {
    this.isOpen = false;
    this.clearDeleteConfirm();
    this.unsubscribeDbChanges();
    this.editingBlock = null;
    this.editingPartId = null;
    window.removeEventListener('keydown', this.keyHandler);
    this.container?.remove();
    this.container = null;
    logseq.hideMainUI();
  }

  private applyFullWindowStyle(): void {
    logseq.setMainUIInlineStyle({
      position: 'fixed',
      zIndex: 9999,
      top: '48px',
      left: '0',
      right: '0',
      bottom: '0',
      width: '100vw',
      height: 'calc(100vh - 48px)',
      border: 'none',
      background: 'transparent',
    });
  }

  private async inspectPage(pageName: string, rerender = true): Promise<void> {
    const keepChecked = this.inspectedPage === pageName;
    this.inspectedPage = pageName;
    if (!keepChecked) {
      this.checkedBlockUuids.clear();
    }
    this.loadingBlocks = true;
    if (rerender) await this.render();

    let blocks: PageBlockOutlineItem[] = [];
    try {
      blocks = await LogseqService.getInstance().getPageOutlineBlocks(pageName);
    } catch {
      blocks = [];
    }
    if (this.inspectedPage !== pageName) return;
    this.inspectedBlocks = blocks;
    if (keepChecked) {
      const validUuids = new Set(blocks.map((b) => b.uuid));
      for (const id of [...this.checkedBlockUuids]) {
        if (!validUuids.has(id)) this.checkedBlockUuids.delete(id);
      }
    }
    this.loadingBlocks = false;
    if (rerender && this.isOpen) await this.render();
  }

  private getEffectivePolarity(deck?: PresentationDeck): 'light' | 'dark' {
    return getThemePolarity(deck?.theme ?? 'logseq', this.logseqMode);
  }

  private getFilteredPages(): string[] {
    const q = this.pageSearch.trim().toLowerCase();
    if (!q) return this.allPages;
    return this.allPages.filter((p) => p.toLowerCase().includes(q));
  }

  private renderPagesListHtml(filteredPages: string[]): string {
    if (filteredPages.length === 0) {
      return `<div class="lsp-empty-hint-sm">No matching pages found.</div>`;
    }
    const visible = filteredPages.slice(0, this.pageRenderLimit);
    const remaining = filteredPages.length - visible.length;
    const rowsHtml = visible
      .map(
        (p) => `
        <button type="button" class="lsp-page-row ${p === this.inspectedPage ? 'active' : ''}" data-action="inspect-page" data-page="${this.esc(p)}" title="${this.esc(p)}">
          <span class="lsp-page-name">${this.esc(p)}</span>
        </button>`
      )
      .join('');
    const moreHtml =
      remaining > 0
        ? `<button type="button" class="lsp-show-more-btn" data-action="show-more-pages">Show more (${remaining} more of ${filteredPages.length})</button>`
        : '';
    return `${rowsHtml}${moreHtml}`;
  }

  private renderOutlineBadge(b: PageBlockOutlineItem): string {
    const badges: Partial<Record<PageBlockOutlineItem['kind'], [string, string]>> = {
      h1: ['h1', 'H1'],
      h2: ['h2', 'H2'],
      table: ['table', 'TBL'],
      image: ['img', `IMG${b.mediaCount && b.mediaCount > 1 ? ` ${b.mediaCount}` : ''}`],
      video: ['video', 'VID'],
      audio: ['audio', 'AUD'],
      pdf: ['pdf', 'PDF'],
      embed: ['embed', 'EMB'],
      code: ['code', 'CODE'],
    };
    const entry = badges[b.kind];
    return entry ? `<span class="lsp-kind lsp-kind-${entry[0]}">${entry[1]}</span>` : '';
  }

  private async render(): Promise<void> {
    if (!this.isOpen) return;
    const seq = ++this.renderSeq;
    const store = DeckStore.getInstance();
    const svc = LogseqService.getInstance();
    const decks = store.getDecks();
    const activeDeck = decks.find((d) => d.id === this.selectedDeckId) ?? decks[0];
    if (activeDeck) this.selectedDeckId = activeDeck.id;

    const activeSlide: DeckSlideEntry | undefined =
      activeDeck?.slides.find((s) => s.id === this.selectedSlideId) ?? activeDeck?.slides[0];
    if (activeSlide) this.selectedSlideId = activeSlide.id;
    else {
      this.selectedSlideId = null;
      this.selectedSubSlideIndex = 0;
    }

    const { slides: allExpandedSlides, groups } = activeDeck
      ? await svc.resolveExpandedDeckOutline(activeDeck)
      : { slides: [] as SlideNode[], groups: [] };
    const assetUrlMap = await svc.resolveAssetUrlMap(allExpandedSlides, this.graphPath);

    if (seq !== this.renderSeq || !this.isOpen) return;

    const activeGroup = activeSlide
      ? groups.find((g) => g.entry.id === activeSlide.id)
      : undefined;
    const clampedSubIdx = activeGroup
      ? Math.max(0, Math.min(this.selectedSubSlideIndex, Math.max(0, activeGroup.slides.length - 1)))
      : 0;
    this.selectedSubSlideIndex = clampedSubIdx;
    const activeSlideNode = activeGroup?.slides[clampedSubIdx];
    const activeGlobalIndex = (activeGroup?.startIndex ?? 0) + clampedSubIdx;

    const activeTheme: ThemeId = activeDeck?.theme ?? 'logseq';
    const effectivePolarity = this.getEffectivePolarity(activeDeck);

    // Save scroll positions before re-rendering
    const scrollSlides =
      this.container?.querySelector('.lsp-col-slides .lsp-col-scroll')?.scrollTop ?? 0;
    const scrollPages = this.container?.querySelector('.lsp-pages-list')?.scrollTop ?? 0;
    const scrollOutline = this.container?.querySelector('.lsp-outline-list')?.scrollTop ?? 0;

    this.container?.remove();
    const root = document.createElement('div');
    root.className = `lsp-studio-backdrop ${getThemeClasses(activeTheme, this.logseqMode)}`;
    applyLogseqThemeVars(root, activeTheme);
    attachAssetFallbackHandler(root);

    const graphPresPages = this.allPages.filter((p) => /^presentations\//i.test(p));
    const localDeckOptions = decks
      .map(
        (d) =>
          `<option value="${this.esc(d.id)}" ${d.id === activeDeck?.id ? 'selected' : ''}>${this.esc(d.title)} (${d.slides.length})</option>`
      )
      .join('');
    const deckOptions = graphPresPages.length
      ? `<optgroup label="Decks">${localDeckOptions}</optgroup><optgroup label="Saved in Graph">${graphPresPages
          .map(
            (p) =>
              `<option value="graph:${this.esc(p)}">↗ ${this.esc(p.replace(/^presentations\//i, ''))}</option>`
          )
          .join('')}</optgroup>`
      : localDeckOptions;

    const filteredPages = this.getFilteredPages();
    const pagesHtml = this.renderPagesListHtml(filteredPages);

    const outlineHtml = this.loadingBlocks
      ? `<div class="lsp-empty-hint">Loading page blocks...</div>`
      : this.inspectedBlocks.length === 0
        ? `<div class="lsp-empty-hint">No blocks found on this page.</div>`
        : this.inspectedBlocks
            .map((b) => {
              const checked = this.checkedBlockUuids.has(b.uuid) ? 'checked' : '';
              const pad = Math.min(b.depth, 4) * 14;
              const badge = this.renderOutlineBadge(b);
              const extraImgBadge =
                (b.kind === 'h1' || b.kind === 'h2' || b.kind === 'table') && b.mediaCount
                  ? `<span class="lsp-kind lsp-kind-img">IMG ${b.mediaCount}</span>`
                  : '';
              const childHint =
                b.childCount > 0 ? `<span class="lsp-child-count">+${b.childCount}</span>` : '';
              return `
                <div class="lsp-block-row" style="padding-left:${8 + pad}px">
                  <label class="lsp-block-check-label">
                    <input type="checkbox" class="lsp-block-checkbox" data-uuid="${this.esc(b.uuid)}" ${checked} />
                    ${badge}${extraImgBadge}
                    <span class="lsp-block-preview">${this.esc(b.preview)}</span>
                    ${childHint}
                  </label>
                  <button type="button" class="lsp-mini-btn" data-action="quick-add-block" data-uuid="${this.esc(b.uuid)}" title="Add this block to current slide">${ICONS.plus}</button>
                </div>`;
            })
            .join('');

    const slideStripHtml = groups.length
      ? groups
          .map((group) => {
            const { entry, entryIndex, startIndex, slides } = group;
            const subTotal = slides.length;
            return slides
              .map((sNode, subIdx) => {
                const globalNum = startIndex + subIdx + 1;
                const isCardActive = entry.id === activeSlide?.id && subIdx === clampedSubIdx;
                const imgs = extractSlideImageUrls(sNode, this.graphPath, assetUrlMap).filter(
                  isSafeUrl
                );
                const fallbackImgs = extractSlideImageUrls(sNode, this.graphPath).filter(isSafeUrl);
                const thumbSrc = imgs[0];
                const thumbFallback =
                  fallbackImgs[0] && fallbackImgs[0] !== thumbSrc ? fallbackImgs[0] : '';

                const sourceRowHtml =
                  sNode.sourcePage || subTotal > 1
                    ? `<div class="lsp-slide-source-row">
                        ${
                          sNode.sourcePage
                            ? `<span class="lsp-slide-source-pill" title="Source page: ${this.esc(sNode.sourcePage)}">[[${this.esc(sNode.sourcePage)}]]</span>`
                            : ''
                        }
                        ${
                          subTotal > 1
                            ? `<span class="lsp-slide-subpill">Slide ${subIdx + 1}/${subTotal}</span>`
                            : ''
                        }
                      </div>`
                    : '';

                const thumbHtml = thumbSrc
                  ? `<div class="lsp-slide-card-preview">
                      <div class="lsp-slide-thumb-wrap">
                        <img class="lsp-slide-thumb" src="${this.esc(thumbSrc)}"${
                          thumbFallback ? ` data-fallback-src="${this.esc(thumbFallback)}"` : ''
                        } alt="" loading="lazy" />
                        ${
                          imgs.length > 1
                            ? `<span class="lsp-slide-img-badge">+${imgs.length - 1}</span>`
                            : ''
                        }
                      </div>
                      <span>${imgs.length} image${imgs.length === 1 ? '' : 's'}</span>
                    </div>`
                  : '';

                const hasLivePagePart = entry.parts.some((p) => p.kind === 'page');
                const leftMetaHtml =
                  subTotal > 1 || hasLivePagePart
                    ? `<button type="button" class="lsp-unpack-btn" data-action="unpack-slide" data-slide-id="${this.esc(entry.id)}" data-sub-index="${subIdx}" title="Convert live page into independent editable slide blocks">${subTotal > 1 ? `Unpack (${subTotal})` : 'Unpack'}</button>`
                    : `<span>${entry.parts.length} part${entry.parts.length === 1 ? '' : 's'}</span>`;

                const deleteBtnHtml =
                  subTotal > 1 && sNode.slideKey
                    ? `<button type="button" class="lsp-mini-btn lsp-danger" data-action="delete-sub-slide" data-slide-id="${this.esc(entry.id)}" data-slide-key="${this.esc(sNode.slideKey)}" title="Remove this slide from presentation (keeps page synced)">${ICONS.trash}</button>`
                    : `<button type="button" class="lsp-mini-btn lsp-danger" data-action="delete-slide" data-slide-id="${this.esc(entry.id)}" title="Delete slide">${ICONS.trash}</button>`;

                return `
                  <div class="lsp-slide-card ${isCardActive ? 'active' : ''}" draggable="true" data-drag-slide="${entryIndex}" data-action="select-slide" data-slide-id="${this.esc(entry.id)}" data-sub-index="${subIdx}">
                    <div class="lsp-slide-card-top">
                      <span class="lsp-slide-num">${globalNum}</span>
                      <span class="lsp-slide-card-title">${this.esc(sNode.title)}</span>
                    </div>
                    ${sourceRowHtml}
                    ${thumbHtml}
                    <div class="lsp-slide-card-meta">
                      ${leftMetaHtml}
                      <div class="lsp-slide-card-btns">
                        <button type="button" class="lsp-mini-btn" data-action="move-slide-up" data-index="${entryIndex}" title="Move up">${ICONS.up}</button>
                        <button type="button" class="lsp-mini-btn" data-action="move-slide-down" data-index="${entryIndex}" title="Move down">${ICONS.down}</button>
                        ${deleteBtnHtml}
                      </div>
                    </div>
                  </div>`;
              })
              .join('');
          })
          .join('')
      : `<div class="lsp-empty-hint">No slides yet. Pick a page or blocks on the right, or click "+ Blank".</div>`;

    const editingPart = activeSlide?.parts.find(
      (p) => p.id === this.editingPartId && p.kind === 'custom'
    );
    if (this.editingPartId && !editingPart) this.editingPartId = null;

    const activeSlideIndex =
      activeDeck && activeSlide ? activeDeck.slides.findIndex((s) => s.id === activeSlide.id) : -1;

    const partsListHtml = activeSlide?.parts.length
      ? activeSlide.parts
          .map((p, idx) => {
            const isEditingThis =
              p.id === this.editingPartId ||
              (p.kind === 'block' && Boolean(p.blockUuid) && this.editingBlock?.uuid === p.blockUuid);
            const editAttrs =
              p.kind === 'custom'
                ? `data-action="edit-custom-part" data-part-id="${this.esc(p.id)}" style="cursor:pointer"`
                : p.kind === 'block' && p.blockUuid
                  ? `data-action="edit-block-part" data-part-id="${this.esc(p.id)}" data-block-uuid="${this.esc(p.blockUuid)}" style="cursor:pointer"`
                  : '';
            const removeTitle =
              p.kind === 'block'
                ? 'Delete block from presentation and original Logseq page'
                : 'Remove';
            const upTitle =
              idx === 0 && activeSlideIndex > 0 ? 'Move to previous slide' : 'Move up';
            const downTitle =
              idx === activeSlide.parts.length - 1 &&
              activeSlideIndex >= 0 &&
              activeSlideIndex < (activeDeck?.slides.length ?? 0) - 1
                ? 'Move to next slide'
                : 'Move down';
            return `
            <div class="lsp-part-chip ${isEditingThis ? 'editing' : ''}" draggable="true" data-drag-part="${idx}">
              <span class="lsp-kind lsp-kind-${p.kind === 'page' ? 'h1' : p.kind === 'custom' ? 'code' : 'h2'}">${p.kind.toUpperCase()}</span>
              <span class="lsp-part-label" ${editAttrs} title="${this.esc(p.pageName ? `${p.pageName}: ${p.label}` : p.label)}">
                ${p.pageName ? `<strong>${this.esc(p.pageName)}</strong>: ` : ''}${this.esc(p.label)}
              </span>
              <div class="lsp-part-actions">
                <button type="button" class="lsp-mini-btn" data-action="move-part-up" data-index="${idx}" title="${upTitle}">${ICONS.up}</button>
                <button type="button" class="lsp-mini-btn" data-action="move-part-down" data-index="${idx}" title="${downTitle}">${ICONS.down}</button>
                <button type="button" class="lsp-mini-btn lsp-danger" data-action="remove-part" data-part-id="${this.esc(p.id)}" title="${removeTitle}">${ICONS.trash}</button>
              </div>
            </div>`;
          })
          .join('')
      : `<div class="lsp-empty-hint-sm">Empty slide — select blocks from the right panel or add markdown below.</div>`;

    const excludedSlides = activeGroup?.excludedSlides ?? [];
    const hiddenSlidesBarHtml =
      activeSlide && excludedSlides.length > 0
        ? `<div class="lsp-hidden-slides-bar">
            <span class="lsp-hidden-slides-label">${excludedSlides.length} hidden slide${excludedSlides.length === 1 ? '' : 's'}:</span>
            <div class="lsp-hidden-slides-chips">
              ${excludedSlides
                .map(
                  (ex) =>
                    `<button type="button" class="lsp-hidden-slide-chip" data-action="restore-sub-slide" data-slide-id="${this.esc(activeSlide.id)}" data-slide-key="${this.esc(ex.slideKey)}" title="Restore '${this.esc(ex.title)}'">+ ${this.esc(ex.title)}</button>`
                )
                .join('')}
            </div>
            <button type="button" class="lsp-btn lsp-btn-sm" data-action="restore-all-sub-slides" data-slide-id="${this.esc(activeSlide.id)}">Restore all</button>
          </div>`
        : '';

    const activeSubTotal = activeGroup?.slides.length ?? 1;
    const activeHasPagePart = Boolean(activeSlide?.parts.some((p) => p.kind === 'page'));
    const canEditTitle = activeSubTotal <= 1 || Boolean(activeSlideNode?.sourceUuid);
    const syncedTargetPage = activeSlideNode?.sourcePage;
    const editorValue = this.editingBlock
      ? this.editingBlock.body
      : editingPart?.customMarkdown || '';
    const editorPlaceholder = this.editingBlock
      ? `Editing Logseq block${this.editingBlock.pageName ? ` on [[${this.editingBlock.pageName}]]` : ''} (Ctrl+Enter to save)...`
      : syncedTargetPage
        ? `Add markdown to [[${syncedTargetPage}]] (Ctrl+Enter to append to page)...`
        : 'Add ## Subtitle, bullets, or markdown (Ctrl+Enter to save)...';
    const editorBannerHtml = this.editingBlock
      ? `<div class="lsp-sync-edit-banner">
          <span>Editing synced block${this.editingBlock.pageName ? ` on <strong>[[${this.esc(this.editingBlock.pageName)}]]</strong>` : ''}</span>
          <button type="button" class="lsp-mini-btn lsp-danger" data-action="delete-editing-block" title="Delete block from original Logseq page">${ICONS.trash} Delete Block</button>
        </div>`
      : '';
    const hideAllTags = getSlideFilterConfig().hideAllTags;

    root.innerHTML = `
      <div class="lsp-studio-shell">
        <header class="lsp-studio-topbar">
          <div class="lsp-studio-brand">
            ${ICONS.presentation}
            <span>Presentation Studio</span>
          </div>

          <div class="lsp-studio-deck-controls">
            <select class="lsp-select" id="lsp-deck-select">${deckOptions}</select>
            <input type="text" class="lsp-input" id="lsp-deck-title" value="${this.esc(activeDeck?.title || '')}" placeholder="Deck title" />
            <select class="lsp-select lsp-select-sm" id="lsp-deck-theme" title="Theme">
              ${renderThemeOptionsHtml(activeTheme, this.logseqMode)}
            </select>
            <select class="lsp-select lsp-select-xs" id="lsp-deck-ratio" title="Aspect Ratio">
              ${renderAspectRatioOptionsHtml(activeDeck?.aspectRatio)}
            </select>
            <label class="lsp-inline-toggle" title="Hide all #tags on slides (synced with Plugin Settings)">
              <input type="checkbox" id="lsp-hide-tags-toggle" ${hideAllTags ? 'checked' : ''} />
              <span>Hide #tags</span>
            </label>
            <button type="button" class="lsp-btn" data-action="new-deck" title="New Deck">${ICONS.plus} New</button>
            <button type="button" class="lsp-btn" data-action="export-json" title="Backup Deck JSON">JSON</button>
            <button type="button" class="lsp-btn" data-action="import-json" title="Import Deck JSON">Import</button>
            <button type="button" class="lsp-btn lsp-danger ${this.confirmDeleteDeckId === activeDeck?.id ? 'lsp-btn-danger-active' : ''}" data-action="delete-deck" title="Delete Deck">
              ${ICONS.trash}${this.confirmDeleteDeckId === activeDeck?.id ? ' Confirm?' : ''}
            </button>
          </div>

          <div class="lsp-studio-actions">
            <button type="button" class="lsp-btn" data-action="save-to-graph" ${!allExpandedSlides.length ? 'disabled' : ''} title="Save presentation as a Logseq page with [[Page]] links">
              Save to Graph
            </button>
            <button type="button" class="lsp-btn lsp-btn-primary" data-action="present-deck" ${!allExpandedSlides.length ? 'disabled' : ''}>
              ${ICONS.play} Present
            </button>
            <button type="button" class="lsp-btn" data-action="export-html" ${!allExpandedSlides.length ? 'disabled' : ''}>${ICONS.download} HTML</button>
            <button type="button" class="lsp-btn" data-action="export-pdf" ${!allExpandedSlides.length ? 'disabled' : ''}>${ICONS.download} PDF</button>
            <button type="button" class="lsp-btn-icon" data-action="close" title="Close (Esc)">${ICONS.close}</button>
          </div>
        </header>

        <div class="lsp-studio-workspace">
          <!-- Left: Slide Filmstrip -->
          <aside class="lsp-studio-col lsp-col-slides">
            <div class="lsp-col-header">
              <span>Slides (${allExpandedSlides.length})</span>
              <button type="button" class="lsp-btn lsp-btn-sm" data-action="new-blank-slide" title="Insert blank slide after current slide">${ICONS.plus} Blank</button>
            </div>
            <div class="lsp-col-scroll">${slideStripHtml}</div>
            <div class="lsp-outline-footer">
              <button type="button" class="lsp-btn lsp-btn-sm lsp-grow" data-action="new-blank-slide-end" title="Add blank slide at bottom of deck">${ICONS.plus} Blank at Bottom</button>
            </div>
          </aside>

          <!-- Center: Live Slide Preview & Content Parts -->
          <section class="lsp-studio-col lsp-col-canvas">
            ${
              activeSlide
                ? `
              <div class="lsp-canvas-toolbar">
                <input type="text" class="lsp-input lsp-slide-title-input" id="lsp-slide-title" value="${this.esc(activeSubTotal > 1 && activeSlideNode ? activeSlideNode.title : activeSlide.title)}" ${canEditTitle ? '' : 'readonly title="Unpack slides to rename individual sub-slides"'} placeholder="Slide Title" />
                ${
                  activeSubTotal > 1 || activeHasPagePart
                    ? `<button type="button" class="lsp-btn lsp-btn-sm" data-action="unpack-slide" data-slide-id="${this.esc(activeSlide.id)}" data-sub-index="${clampedSubIdx}" title="Convert into editable block slides">${activeSubTotal > 1 ? `Unpack (${clampedSubIdx + 1}/${activeSubTotal})` : 'Unpack'}</button>`
                    : ''
                }
                <select class="lsp-select lsp-select-sm" id="lsp-slide-layout" title="Slide Layout">
                  <option value="default" ${!(activeSlideNode?.layout || activeSlide.layout) || (activeSlideNode?.layout || activeSlide.layout) === 'default' ? 'selected' : ''}>Default</option>
                  <option value="cover" ${(activeSlideNode?.layout || activeSlide.layout) === 'cover' ? 'selected' : ''}>Cover</option>
                  <option value="two-column" ${(activeSlideNode?.layout || activeSlide.layout) === 'two-column' ? 'selected' : ''}>2 Columns</option>
                </select>
                <button type="button" class="lsp-btn lsp-btn-sm" data-action="present-from-here">${ICONS.play} From here</button>
              </div>
              <div class="lsp-canvas-preview-wrap">
                <div class="lsp-slide-frame lsp-preview-frame ${getAspectRatioClass(activeDeck?.aspectRatio)}" id="lsp-live-preview">
                  <div class="lsp-empty-hint">Rendering preview...</div>
                </div>
              </div>
              <div class="lsp-canvas-inspector">
                ${hiddenSlidesBarHtml}
                <div class="lsp-inspector-block">
                  <div class="lsp-sp-label">Slide Content Parts (click any block in preview or list to edit on original page)</div>
                  <div class="lsp-parts-list">${partsListHtml}</div>
                  ${editorBannerHtml}
                  <div class="lsp-custom-add-row">
                    <textarea class="lsp-textarea lsp-custom-textarea" id="lsp-custom-md" rows="2" placeholder="${this.esc(editorPlaceholder)}">${this.esc(editorValue)}</textarea>
                    <div class="lsp-custom-btns">
                      <button type="button" class="lsp-btn lsp-btn-primary" data-action="add-custom-part">${this.editingBlock ? 'Save to Page' : editingPart ? 'Save' : syncedTargetPage ? 'Add to Page' : 'Add'}</button>
                      ${this.editingBlock || editingPart ? `<button type="button" class="lsp-btn lsp-btn-sm" data-action="cancel-edit-part">Cancel</button>` : ''}
                    </div>
                  </div>
                </div>
                <div class="lsp-inspector-block lsp-notes-box">
                  <div class="lsp-sp-label">Speaker Notes${activeSlideNode?.sourceUuid ? ' (synced with page)' : ''}</div>
                  <textarea class="lsp-textarea" id="lsp-slide-notes" rows="2" placeholder="Notes visible with 'S' while presenting...">${this.esc(activeSlideNode?.notes || activeSlide.notes || '')}</textarea>
                </div>
              </div>
            `
                : `<div class="lsp-canvas-empty">Select or create a slide to preview and assemble content from your Logseq pages.</div>`
            }
          </section>

          <!-- Right: Logseq Page & Block Picker -->
          <aside class="lsp-studio-col lsp-col-picker">
            <div class="lsp-col-header">
              <span>Pages & Content (${this.allPages.length})</span>
              <div class="lsp-slide-card-btns">
                <button type="button" class="lsp-btn lsp-btn-sm" data-action="refresh-pages" title="Refresh pages and blocks">${ICONS.refresh}</button>
                <button type="button" class="lsp-btn lsp-btn-sm" data-action="inspect-current-page">Current Page</button>
              </div>
            </div>
            <div class="lsp-picker-search">
              <input type="text" class="lsp-input" id="lsp-page-search" value="${this.esc(this.pageSearch)}" placeholder="Search Logseq pages..." />
            </div>
            <div class="lsp-pages-list">${pagesHtml}</div>
            <div class="lsp-outline-header">
              <span class="lsp-outline-title" title="${this.esc(this.inspectedPage || '')}">${this.esc(this.inspectedPage || 'Select a page')}</span>
              ${
                this.inspectedPage
                  ? `<button type="button" class="lsp-btn lsp-btn-sm lsp-btn-primary" data-action="add-whole-page" title="Add live-synced whole page and expand all its slides">+ Whole Page</button>`
                  : ''
              }
            </div>
            <div class="lsp-outline-list">${outlineHtml}</div>
            <div class="lsp-outline-footer">
              <button type="button" class="lsp-btn lsp-btn-primary lsp-grow" data-action="new-slide-from-checked" ${this.checkedBlockUuids.size === 0 ? 'disabled' : ''}>
                + New Slide (${this.checkedBlockUuids.size})
              </button>
              <button type="button" class="lsp-btn lsp-grow" data-action="append-checked" ${this.checkedBlockUuids.size === 0 || !activeSlide ? 'disabled' : ''}>
                + To Slide
              </button>
            </div>
          </aside>
        </div>
      </div>
    `;

    this.bindEvents(
      root,
      activeDeck,
      activeSlide,
      activeSlideNode,
      activeSubTotal,
      activeGlobalIndex,
      allExpandedSlides,
      assetUrlMap
    );
    document.body.appendChild(root);
    this.container = root;

    // Restore scroll positions (or scroll newly added slide card into view)
    const slidesEl = root.querySelector<HTMLElement>('.lsp-col-slides .lsp-col-scroll');
    const pagesEl = root.querySelector<HTMLElement>('.lsp-pages-list');
    const outlineEl = root.querySelector<HTMLElement>('.lsp-outline-list');
    if (slidesEl) {
      slidesEl.scrollTop = scrollSlides;
      if (this.scrollActiveSlideIntoView) {
        this.scrollActiveSlideIntoView = false;
        root
          .querySelector<HTMLElement>('.lsp-slide-card.active')
          ?.scrollIntoView({ block: 'nearest' });
      }
    }
    if (pagesEl) pagesEl.scrollTop = scrollPages;
    if (outlineEl) outlineEl.scrollTop = scrollOutline;

    if (activeSlideNode && activeDeck) {
      await this.renderLivePreview(root, activeSlideNode, effectivePolarity, {
        deckTitle: activeDeck.title,
        slideIndex: activeGlobalIndex,
        slideTotal: allExpandedSlides.length,
        aspectRatio: activeDeck.aspectRatio ?? '16:9',
        assetUrlMap,
        hideAllTags,
      });
    }
  }

  private async renderLivePreview(
    root: HTMLElement,
    slideNode: SlideNode,
    polarity: 'light' | 'dark' = 'light',
    meta: {
      deckTitle: string;
      slideIndex: number;
      slideTotal: number;
      aspectRatio: AspectRatio;
      assetUrlMap: ReadonlyMap<string, string>;
      hideAllTags: boolean;
    }
  ): Promise<void> {
    const previewEl = root.querySelector<HTMLElement>('#lsp-live-preview');
    if (!previewEl) return;

    try {
      previewEl.innerHTML = renderSlideHtml(slideNode, this.graphPath, meta);
      await hydrateMermaidDiagrams(previewEl, polarity);
      if (this.container !== root) return;
      if (meta.aspectRatio !== 'fluid' && previewEl.scrollHeight > previewEl.clientHeight + 8) {
        const warn = document.createElement('div');
        warn.className = 'lsp-overflow-badge';
        warn.textContent = 'Content overflows frame — consider splitting or switching to Fluid';
        previewEl.prepend(warn);
      }
    } catch {
      if (this.container === root) {
        previewEl.innerHTML = `<div class="lsp-empty-hint">Could not render preview.</div>`;
      }
    }
  }

  private getSelectedPartsFromOutline(): Omit<DeckContentPart, 'id'>[] {
    return this.inspectedBlocks
      .filter((b) => this.checkedBlockUuids.has(b.uuid))
      .map((b) => ({
        kind: 'block' as const,
        pageName: b.pageName,
        blockUuid: b.uuid,
        label: b.preview,
      }));
  }

  private bindEvents(
    root: HTMLElement,
    activeDeck: PresentationDeck | undefined,
    activeSlide: DeckSlideEntry | undefined,
    activeSlideNode: SlideNode | undefined,
    activeSubTotal: number,
    activeGlobalIndex: number,
    allExpandedSlides: SlideNode[],
    assetUrlMap: ReadonlyMap<string, string>
  ): void {
    const store = DeckStore.getInstance();
    const svc = LogseqService.getInstance();

    root.querySelector('#lsp-deck-select')?.addEventListener('change', async (e) => {
      const val = (e.target as HTMLSelectElement).value;
      this.clearDeleteConfirm();
      if (val.startsWith('graph:')) {
        const pageName = val.slice('graph:'.length);
        const loaded = await svc.loadDeckFromGraphPage(pageName);
        if (loaded) {
          const deck = await store.loadOrReplaceGraphDeck(loaded);
          this.selectedDeckId = deck.id;
          this.selectedSlideId = deck.slides[0]?.id ?? null;
          this.selectedSubSlideIndex = 0;
          this.clearEditingState();
          logseq.UI.showMsg(`Loaded from graph: [[${pageName}]]`, 'success');
        } else {
          logseq.UI.showMsg(`Could not load [[${pageName}]].`, 'warning');
        }
        await this.render();
        return;
      }
      this.selectedDeckId = val;
      const d = store.getDeck(this.selectedDeckId);
      this.selectedSlideId = d?.slides[0]?.id ?? null;
      this.selectedSubSlideIndex = 0;
      this.clearEditingState();
      await this.render();
    });

    root.querySelector('#lsp-deck-title')?.addEventListener('input', async (e) => {
      if (!activeDeck) return;
      const val = (e.target as HTMLInputElement).value;
      await store.renameDeck(activeDeck.id, val);
      const opt = Array.from(
        root.querySelectorAll<HTMLOptionElement>('#lsp-deck-select option')
      ).find((o) => o.value === activeDeck.id);
      if (opt) opt.textContent = `${activeDeck.title} (${activeDeck.slides.length})`;
      const footerTitle = root.querySelector<HTMLElement>('.lsp-slide-footer-title');
      if (footerTitle) footerTitle.textContent = activeDeck.title;
    });

    root.querySelector('#lsp-deck-theme')?.addEventListener('change', async (e) => {
      if (!activeDeck) return;
      await store.updateTheme(activeDeck.id, (e.target as HTMLSelectElement).value as ThemeId);
      await this.render();
    });

    root.querySelector('#lsp-deck-ratio')?.addEventListener('change', async (e) => {
      if (!activeDeck) return;
      await store.updateAspectRatio(
        activeDeck.id,
        (e.target as HTMLSelectElement).value as AspectRatio
      );
      await this.render();
    });

    root.querySelector('#lsp-hide-tags-toggle')?.addEventListener('change', async (e) => {
      const checked = (e.target as HTMLInputElement).checked;
      setHideAllTagsSetting(checked);
      await this.render();
    });

    root.querySelector('#lsp-slide-title')?.addEventListener('input', async (e) => {
      const inputEl = e.target as HTMLInputElement;
      if (!activeDeck || !activeSlide || inputEl.readOnly) return;
      const val = inputEl.value;
      if (activeSubTotal <= 1) {
        await store.updateSlide(activeDeck.id, activeSlide.id, { title: val });
      }
      const activeCard = root.querySelector<HTMLElement>('.lsp-slide-card.active');
      const cardTitle = activeCard?.querySelector<HTMLElement>('.lsp-slide-card-title');
      if (cardTitle) cardTitle.textContent = val;
      const previewTitle = root.querySelector<HTMLElement>('#lsp-live-preview .lsp-slide-title');
      if (previewTitle) previewTitle.textContent = val || 'Untitled Slide';

      const sourceUuid = activeSlideNode?.sourceUuid;
      if (sourceUuid && val.trim()) {
        if (this.titleSyncTimer !== null) window.clearTimeout(this.titleSyncTimer);
        this.titleSyncTimer = window.setTimeout(async () => {
          this.titleSyncTimer = null;
          this.markSelfWrite();
          await svc.updateSlideTitleOnPage(sourceUuid, val);
        }, 400);
      }
    });

    root.querySelector('#lsp-slide-layout')?.addEventListener('change', async (e) => {
      if (!activeDeck || !activeSlide) return;
      const val = (e.target as HTMLSelectElement).value as SlideLayout;
      if (activeSubTotal <= 1) {
        await store.updateSlide(activeDeck.id, activeSlide.id, { layout: val });
      }
      if (activeSlideNode?.sourceUuid) {
        this.markSelfWrite();
        await svc.updateBlockProperty(
          activeSlideNode.sourceUuid,
          'slide-layout',
          val === 'default' ? undefined : val
        );
      }
      await this.render();
    });

    root.addEventListener(
      'focusout',
      () => {
        if (this.pendingDbRefresh) {
          this.pendingDbRefresh = false;
          window.setTimeout(() => {
            if (this.isOpen) void this.render();
          }, 80);
        }
      },
      true
    );

    root.querySelector('#lsp-custom-md')?.addEventListener('keydown', (e) => {
      const ke = e as KeyboardEvent;
      if ((ke.ctrlKey || ke.metaKey) && ke.key === 'Enter') {
        ke.preventDefault();
        root.querySelector<HTMLButtonElement>('[data-action="add-custom-part"]')?.click();
      }
    });

    // Drag and drop for slides and parts
    let dragSlideIdx: number | null = null;
    let dragPartIdx: number | null = null;
    const toEl = (target: EventTarget | null): Element | null =>
      target instanceof Element ? target : (target as Node | null)?.parentElement ?? null;

    root.addEventListener('dragstart', (e) => {
      const el = toEl(e.target);
      const slideCard = el?.closest<HTMLElement>('[data-drag-slide]');
      if (slideCard) {
        dragSlideIdx = Number(slideCard.dataset.dragSlide);
        dragPartIdx = null;
        if (e.dataTransfer) {
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData('text/plain', String(dragSlideIdx));
        }
        return;
      }
      const partChip = el?.closest<HTMLElement>('[data-drag-part]');
      if (partChip) {
        dragPartIdx = Number(partChip.dataset.dragPart);
        dragSlideIdx = null;
        if (e.dataTransfer) {
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData('text/plain', String(dragPartIdx));
        }
      }
    });

    root.addEventListener('dragend', () => {
      dragSlideIdx = null;
      dragPartIdx = null;
    });

    root.addEventListener('dragover', (e) => {
      const el = toEl(e.target);
      if (dragSlideIdx !== null && el?.closest('[data-drag-slide]')) {
        e.preventDefault();
      } else if (dragPartIdx !== null && (el?.closest('[data-drag-part]') || el?.closest('[data-drag-slide]'))) {
        e.preventDefault();
      }
    });

    root.addEventListener('drop', async (e) => {
      const el = toEl(e.target);
      if (dragSlideIdx !== null && activeDeck) {
        const target = el?.closest<HTMLElement>('[data-drag-slide]');
        const fromIdx = dragSlideIdx;
        dragSlideIdx = null;
        if (target) {
          e.preventDefault();
          const toIdx = Number(target.dataset.dragSlide);
          if (!Number.isNaN(fromIdx) && !Number.isNaN(toIdx) && fromIdx !== toIdx) {
            await store.moveSlide(activeDeck.id, fromIdx, toIdx);
            await this.render();
          }
        }
      } else if (dragPartIdx !== null && activeDeck && activeSlide) {
        const partTarget = el?.closest<HTMLElement>('[data-drag-part]');
        const fromIdx = dragPartIdx;
        dragPartIdx = null;
        if (partTarget) {
          e.preventDefault();
          const toIdx = Number(partTarget.dataset.dragPart);
          if (!Number.isNaN(fromIdx) && !Number.isNaN(toIdx) && fromIdx !== toIdx) {
            await store.movePartInSlide(activeDeck.id, activeSlide.id, fromIdx, toIdx);
            await this.render();
          }
          return;
        }
        const slideTarget = el?.closest<HTMLElement>('[data-drag-slide]');
        const toSlideId = slideTarget?.dataset.slideId;
        const part = activeSlide.parts[fromIdx];
        if (part && toSlideId && toSlideId !== activeSlide.id) {
          e.preventDefault();
          if (await store.movePartToSlide(activeDeck.id, activeSlide.id, part.id, toSlideId)) {
            this.clearEditingState();
            await this.render();
          }
        }
      }
    });

    root.querySelector('#lsp-slide-notes')?.addEventListener('input', async (e) => {
      if (!activeDeck || !activeSlide) return;
      const val = (e.target as HTMLTextAreaElement).value;
      if (activeSubTotal <= 1) {
        await store.updateSlide(activeDeck.id, activeSlide.id, {
          notes: val,
        });
      }
      const sourceUuid = activeSlideNode?.sourceUuid;
      if (sourceUuid) {
        if (this.notesSyncTimer !== null) window.clearTimeout(this.notesSyncTimer);
        this.notesSyncTimer = window.setTimeout(async () => {
          this.notesSyncTimer = null;
          this.markSelfWrite();
          await svc.updateBlockProperty(
            sourceUuid,
            'slide-notes',
            val.trim() ? val.trim().replace(/\r?\n+/g, ' ') : undefined
          );
        }, 400);
      }
    });

    const pagesListEl = root.querySelector<HTMLElement>('.lsp-pages-list');
    const searchInput = root.querySelector<HTMLInputElement>('#lsp-page-search');
    searchInput?.addEventListener('input', (e) => {
      this.pageSearch = (e.target as HTMLInputElement).value;
      this.pageRenderLimit = PAGE_BATCH_SIZE;
      if (pagesListEl) {
        pagesListEl.scrollTop = 0;
        pagesListEl.innerHTML = this.renderPagesListHtml(this.getFilteredPages());
      }
    });

    // Incremental scroll pagination so large graphs render fast while exposing 100% of pages
    pagesListEl?.addEventListener('scroll', () => {
      if (pagesListEl.scrollTop + pagesListEl.clientHeight >= pagesListEl.scrollHeight - 36) {
        const filtered = this.getFilteredPages();
        if (this.pageRenderLimit < filtered.length) {
          const prevScroll = pagesListEl.scrollTop;
          this.pageRenderLimit += PAGE_BATCH_SIZE;
          pagesListEl.innerHTML = this.renderPagesListHtml(filtered);
          pagesListEl.scrollTop = prevScroll;
        }
      }
    });

    root.addEventListener('change', (e) => {
      const cb = (e.target as HTMLElement).closest<HTMLInputElement>('.lsp-block-checkbox');
      if (!cb || !cb.dataset.uuid) return;
      if (cb.checked) this.checkedBlockUuids.add(cb.dataset.uuid);
      else this.checkedBlockUuids.delete(cb.dataset.uuid);

      const newBtn = root.querySelector<HTMLButtonElement>('[data-action="new-slide-from-checked"]');
      const appBtn = root.querySelector<HTMLButtonElement>('[data-action="append-checked"]');
      if (newBtn) {
        newBtn.disabled = this.checkedBlockUuids.size === 0;
        newBtn.textContent = `+ New Slide (${this.checkedBlockUuids.size})`;
      }
      if (appBtn) {
        appBtn.disabled = this.checkedBlockUuids.size === 0 || !activeSlide;
      }
    });

    root.addEventListener('click', async (e) => {
      try {
        const targetEl = e.target as Element | null;
        if (!targetEl) return;
        const pageRef = targetEl.closest<HTMLElement>('[data-page-ref]');
        if (pageRef?.dataset.pageRef) {
          await this.inspectPage(pageRef.dataset.pageRef);
          return;
        }

        // Click any rendered block in the live slide preview to edit its source Logseq block
        const previewBlock = targetEl.closest<HTMLElement>('#lsp-live-preview [data-block-uuid]');
        if (
          previewBlock?.dataset.blockUuid &&
          !targetEl.closest('a, button, video, audio, iframe') &&
          !window.getSelection()?.toString()
        ) {
          const uuid = previewBlock.dataset.blockUuid;
          const loaded = await svc.getBlockEditableContent(uuid);
          if (loaded) {
            this.editingPartId = null;
            const matchingPart = activeSlide?.parts.find(
              (p) => p.kind === 'block' && p.blockUuid === uuid
            );
            this.editingBlock = {
              uuid,
              pageName: loaded.pageName ?? activeSlideNode?.sourcePage,
              body: loaded.body,
              partId: matchingPart?.id,
            };
            await this.render();
            const ta = this.container?.querySelector<HTMLTextAreaElement>('#lsp-custom-md');
            ta?.focus();
          }
          return;
        }

        const btn = targetEl.closest<HTMLElement>('[data-action]');
        if (!btn || (btn as HTMLButtonElement).disabled) return;
        const action = btn.dataset.action;

        if (action === 'close') {
          this.close();
        } else if (action === 'new-deck') {
          const deck = await store.createDeck(`Presentation ${store.getDecks().length + 1}`);
          this.selectedDeckId = deck.id;
          this.selectedSlideId = null;
          this.selectedSubSlideIndex = 0;
          this.clearEditingState();
          this.clearDeleteConfirm();
          await this.render();
        } else if (action === 'export-json' && activeDeck) {
          const json = JSON.stringify(activeDeck, null, 2);
          const blob = new Blob([json], { type: 'application/json;charset=utf-8' });
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          const safeName =
            activeDeck.title
              .toLowerCase()
              .replace(/[^a-z0-9-_]+/g, '-')
              .replace(/^-+|-+$/g, '') || 'deck';
          a.href = url;
          a.download = `${safeName}.deck.json`;
          document.body.appendChild(a);
          a.click();
          a.remove();
          setTimeout(() => URL.revokeObjectURL(url), 1000);
          logseq.UI.showMsg(`Exported "${safeName}.deck.json".`, 'success');
        } else if (action === 'import-json') {
          const input = document.createElement('input');
          input.type = 'file';
          input.accept = '.json,application/json';
          input.style.display = 'none';
          document.body.appendChild(input);
          const cleanup = () => input.remove();
          input.onchange = async () => {
            const file = input.files?.[0];
            cleanup();
            if (!file) return;
            try {
              const text = await file.text();
              const imported = await store.importDeckJson(text);
              this.selectedDeckId = imported.id;
              this.selectedSlideId = imported.slides[0]?.id ?? null;
              this.selectedSubSlideIndex = 0;
              this.clearEditingState();
              await this.render();
              logseq.UI.showMsg(`Imported "${imported.title}".`, 'success');
            } catch {
              logseq.UI.showMsg('Invalid deck JSON file.', 'error');
            }
          };
          input.addEventListener('cancel', cleanup);
          input.click();
        } else if (action === 'delete-deck' && activeDeck) {
          if (this.confirmDeleteDeckId !== activeDeck.id) {
            this.confirmDeleteDeckId = activeDeck.id;
            if (this.confirmDeleteTimer !== null) window.clearTimeout(this.confirmDeleteTimer);
            this.confirmDeleteTimer = window.setTimeout(() => {
              this.confirmDeleteDeckId = null;
              this.confirmDeleteTimer = null;
              if (this.isOpen) this.render();
            }, 3500);
            await this.render();
            return;
          }
          this.clearDeleteConfirm();
          await store.deleteDeck(activeDeck.id);
          let decks = store.getDecks();
          if (decks.length === 0) {
            decks = [await store.createDeck('My Presentation')];
          }
          this.selectedDeckId = decks[0].id;
          this.selectedSlideId = decks[0].slides[0]?.id ?? null;
          this.selectedSubSlideIndex = 0;
          this.clearEditingState();
          await this.render();
        } else if (action === 'save-to-graph' && activeDeck) {
          const pageName = await svc.saveDeckToGraph(activeDeck);
          this.allPages = await svc.listPages();
          logseq.UI.showMsg(`Saved presentation to graph: [[${pageName}]]`, 'success');
          await this.render();
        } else if (action === 'new-blank-slide' && activeDeck) {
          const currentIdx = activeSlide
            ? activeDeck.slides.findIndex((s) => s.id === activeSlide.id)
            : -1;
          const insertAt = currentIdx >= 0 ? currentIdx + 1 : undefined;
          const created = await store.addSlide(
            activeDeck.id,
            `Slide ${activeDeck.slides.length + 1}`,
            [],
            undefined,
            undefined,
            insertAt
          );
          if (created) {
            this.selectedSlideId = created.id;
            this.selectedSubSlideIndex = 0;
            this.scrollActiveSlideIntoView = true;
          }
          this.clearEditingState();
          await this.render();
        } else if (action === 'new-blank-slide-end' && activeDeck) {
          const created = await store.addSlide(
            activeDeck.id,
            `Slide ${activeDeck.slides.length + 1}`
          );
          if (created) {
            this.selectedSlideId = created.id;
            this.selectedSubSlideIndex = 0;
            this.scrollActiveSlideIntoView = true;
          }
          this.clearEditingState();
          await this.render();
        } else if (action === 'select-slide' && btn.dataset.slideId) {
          this.selectedSlideId = btn.dataset.slideId;
          this.selectedSubSlideIndex = Number(btn.dataset.subIndex ?? 0) || 0;
          this.clearEditingState();
          await this.render();
        } else if (action === 'delete-sub-slide' && activeDeck && btn.dataset.slideId && btn.dataset.slideKey) {
          e.stopPropagation();
          await store.excludeSubSlide(activeDeck.id, btn.dataset.slideId, btn.dataset.slideKey);
          if (this.selectedSlideId === btn.dataset.slideId) {
            this.selectedSubSlideIndex = Math.max(0, this.selectedSubSlideIndex - 1);
          }
          this.clearEditingState();
          await this.render();
        } else if (action === 'restore-sub-slide' && activeDeck && btn.dataset.slideId && btn.dataset.slideKey) {
          await store.restoreSubSlide(activeDeck.id, btn.dataset.slideId, btn.dataset.slideKey);
          await this.render();
        } else if (action === 'restore-all-sub-slides' && activeDeck && btn.dataset.slideId) {
          await store.restoreSubSlide(activeDeck.id, btn.dataset.slideId);
          await this.render();
        } else if (action === 'unpack-slide' && activeDeck && btn.dataset.slideId) {
          e.stopPropagation();
          const targetEntry = activeDeck.slides.find((s) => s.id === btn.dataset.slideId);
          if (!targetEntry) return;
          const targetSubIdx = Number(btn.dataset.subIndex ?? 0) || 0;
          const resolvedSlides = await svc.resolveDeckSlideEntry(targetEntry);
          if (resolvedSlides.length <= 1 && targetEntry.parts.every((p) => p.kind !== 'page')) {
            return;
          }
          const replacements = resolvedSlides.map((s) => ({
            title: s.title,
            parts: slideBlocksToDeckParts(s.bodyBlocks, s.sourcePage),
            notes: s.notes,
            layout: s.layout,
          }));
          const created = await store.replaceSlideWithSlides(
            activeDeck.id,
            targetEntry.id,
            replacements
          );
          if (created.length > 0) {
            this.selectedSlideId =
              created[Math.min(targetSubIdx, created.length - 1)]?.id ?? created[0].id;
            this.selectedSubSlideIndex = 0;
            this.clearEditingState();
            logseq.UI.showMsg(`Unpacked into ${created.length} editable slides.`, 'success');
          }
          await this.render();
        } else if (action === 'delete-slide' && activeDeck && btn.dataset.slideId) {
          e.stopPropagation();
          await store.removeSlide(activeDeck.id, btn.dataset.slideId);
          if (this.selectedSlideId === btn.dataset.slideId) {
            this.selectedSlideId = activeDeck.slides[0]?.id ?? null;
            this.selectedSubSlideIndex = 0;
          }
          await this.render();
        } else if (action === 'move-slide-up' && activeDeck) {
          e.stopPropagation();
          const idx = Number(btn.dataset.index);
          await store.moveSlide(activeDeck.id, idx, idx - 1);
          await this.render();
        } else if (action === 'move-slide-down' && activeDeck) {
          e.stopPropagation();
          const idx = Number(btn.dataset.index);
          await store.moveSlide(activeDeck.id, idx, idx + 1);
          await this.render();
        } else if (action === 'show-more-pages') {
          const filtered = this.getFilteredPages();
          this.pageRenderLimit = Math.min(filtered.length, this.pageRenderLimit + PAGE_BATCH_SIZE);
          if (pagesListEl) {
            const prevScroll = pagesListEl.scrollTop;
            pagesListEl.innerHTML = this.renderPagesListHtml(filtered);
            pagesListEl.scrollTop = prevScroll;
          }
        } else if (action === 'refresh-pages') {
          this.allPages = await svc.listPages();
          if (this.inspectedPage) {
            await this.inspectPage(this.inspectedPage, false);
          }
          await this.render();
        } else if (action === 'inspect-page' && btn.dataset.page) {
          await this.inspectPage(btn.dataset.page);
        } else if (action === 'inspect-current-page') {
          const cur = await svc.getCurrentPageName();
          if (cur) {
            this.allPages = await svc.listPages();
            await this.inspectPage(cur);
          } else {
            logseq.UI.showMsg('No active page in Logseq.', 'warning');
          }
        } else if (action === 'add-whole-page' && activeDeck && this.inspectedPage) {
          const targetPage = this.inspectedPage;
          const created = await store.addSlide(activeDeck.id, targetPage, [
            { kind: 'page', pageName: targetPage, label: targetPage },
          ]);
          if (created) {
            this.selectedSlideId = created.id;
            this.selectedSubSlideIndex = 0;
            this.clearEditingState();
            this.scrollActiveSlideIntoView = true;
          }
          await this.render();
        } else if (action === 'quick-add-block' && activeDeck && btn.dataset.uuid) {
          const block = this.inspectedBlocks.find((b) => b.uuid === btn.dataset.uuid);
          if (!block) return;
          const part: Omit<DeckContentPart, 'id'> = {
            kind: 'block',
            pageName: block.pageName,
            blockUuid: block.uuid,
            label: block.preview,
          };
          if (activeSlide) {
            await store.addPartsToSlide(activeDeck.id, activeSlide.id, [part]);
          } else {
            const title = block.preview.replace(/^#+\s*/, '') || block.pageName;
            const created = await store.addSlide(activeDeck.id, title, [part]);
            if (created) {
              this.selectedSlideId = created.id;
              this.selectedSubSlideIndex = 0;
              this.scrollActiveSlideIntoView = true;
            }
          }
          await this.render();
        } else if (action === 'new-slide-from-checked' && activeDeck) {
          const parts = this.getSelectedPartsFromOutline();
          if (parts.length === 0) return;
          const firstTitle =
            parts[0].label.replace(/^#+\s*/, '') || this.inspectedPage || 'New Slide';
          const created = await store.addSlide(activeDeck.id, firstTitle, parts);
          if (created) {
            this.selectedSlideId = created.id;
            this.selectedSubSlideIndex = 0;
            this.scrollActiveSlideIntoView = true;
          }
          this.checkedBlockUuids.clear();
          await this.render();
        } else if (action === 'append-checked' && activeDeck && activeSlide) {
          const parts = this.getSelectedPartsFromOutline();
          if (parts.length === 0) return;
          await store.addPartsToSlide(activeDeck.id, activeSlide.id, parts);
          this.checkedBlockUuids.clear();
          await this.render();
        } else if (action === 'edit-custom-part' && btn.dataset.partId) {
          this.editingBlock = null;
          this.editingPartId = btn.dataset.partId;
          await this.render();
        } else if (action === 'edit-block-part' && btn.dataset.blockUuid) {
          const uuid = btn.dataset.blockUuid;
          const loaded = await svc.getBlockEditableContent(uuid);
          if (loaded) {
            this.editingPartId = null;
            this.editingBlock = {
              uuid,
              pageName: loaded.pageName ?? activeSlideNode?.sourcePage,
              body: loaded.body,
              partId: btn.dataset.partId,
            };
            await this.render();
            const ta = this.container?.querySelector<HTMLTextAreaElement>('#lsp-custom-md');
            ta?.focus();
          } else {
            logseq.UI.showMsg('Could not load source block from Logseq.', 'warning');
          }
        } else if (action === 'delete-editing-block' && activeDeck && activeSlide && this.editingBlock) {
          const { uuid, partId } = this.editingBlock;
          this.markSelfWrite();
          const ok = await svc.deleteBlockFromPage(uuid);
          if (ok) {
            if (partId) {
              await store.removePartFromSlide(activeDeck.id, activeSlide.id, partId);
            }
            this.editingBlock = null;
            if (this.inspectedPage) await this.inspectPage(this.inspectedPage, false);
            logseq.UI.showMsg('Deleted block from original Logseq page.', 'success');
            await this.render();
          } else {
            logseq.UI.showMsg('Could not delete block in Logseq.', 'error');
          }
        } else if (action === 'cancel-edit-part') {
          this.clearEditingState();
          await this.render();
        } else if (action === 'add-custom-part' && activeDeck && activeSlide) {
          const input = root.querySelector<HTMLTextAreaElement>('#lsp-custom-md');
          const val = input?.value.trim();
          if (!val) return;
          if (this.editingBlock) {
            this.markSelfWrite();
            const ok = await svc.updateBlockBody(this.editingBlock.uuid, val);
            if (ok) {
              this.editingBlock = null;
              if (this.inspectedPage) await this.inspectPage(this.inspectedPage, false);
              logseq.UI.showMsg('Updated block on original Logseq page.', 'success');
            } else {
              logseq.UI.showMsg('Could not update block in Logseq.', 'error');
            }
          } else if (this.editingPartId) {
            await store.updatePartInSlide(activeDeck.id, activeSlide.id, this.editingPartId, val);
            this.editingPartId = null;
          } else if (activeSlideNode?.sourceUuid || activeSlideNode?.sourcePage) {
            this.markSelfWrite();
            const created = await svc.appendBlockToSource({
              sourcePage: activeSlideNode.sourcePage,
              parentUuid: activeSlideNode.sourceUuid,
              content: val,
            });
            if (created) {
              const isWholePageEntry =
                activeSlide.parts.length >= 1 &&
                activeSlide.parts.every((p) => p.kind === 'page' && Boolean(p.pageName));
              if (!isWholePageEntry) {
                await store.addPartsToSlide(activeDeck.id, activeSlide.id, [
                  {
                    kind: 'block',
                    pageName: created.pageName,
                    blockUuid: created.uuid,
                    label: val.split('\n')[0].slice(0, 60),
                  },
                ]);
              }
              if (this.inspectedPage) await this.inspectPage(this.inspectedPage, false);
              logseq.UI.showMsg(
                `Added block to ${created.pageName ? `[[${created.pageName}]]` : 'Logseq page'}.`,
                'success'
              );
            } else {
              await store.addPartsToSlide(activeDeck.id, activeSlide.id, [
                { kind: 'custom', label: val.split('\n')[0].slice(0, 60), customMarkdown: val },
              ]);
            }
          } else {
            await store.addPartsToSlide(activeDeck.id, activeSlide.id, [
              { kind: 'custom', label: val.split('\n')[0].slice(0, 60), customMarkdown: val },
            ]);
          }
          await this.render();
        } else if (action === 'remove-part' && activeDeck && activeSlide && btn.dataset.partId) {
          const partToRemove = activeSlide.parts.find((p) => p.id === btn.dataset.partId);
          if (this.editingPartId === btn.dataset.partId) this.editingPartId = null;
          if (partToRemove?.kind === 'block' && partToRemove.blockUuid) {
            if (this.editingBlock?.uuid === partToRemove.blockUuid) this.editingBlock = null;
            this.markSelfWrite();
            await svc.deleteBlockFromPage(partToRemove.blockUuid);
            if (this.inspectedPage) await this.inspectPage(this.inspectedPage, false);
          }
          await store.removePartFromSlide(activeDeck.id, activeSlide.id, btn.dataset.partId);
          await this.render();
        } else if ((action === 'move-part-up' || action === 'move-part-down') && activeDeck && activeSlide) {
          const idx = Number(btn.dataset.index);
          const isUp = action === 'move-part-up';
          const canMoveWithin = isUp ? idx > 0 : idx < activeSlide.parts.length - 1;
          if (canMoveWithin) {
            await store.movePartInSlide(activeDeck.id, activeSlide.id, idx, isUp ? idx - 1 : idx + 1);
            await this.render();
          } else {
            const slideIdx = activeDeck.slides.findIndex((s) => s.id === activeSlide.id);
            const targetSlide = isUp ? activeDeck.slides[slideIdx - 1] : activeDeck.slides[slideIdx + 1];
            const part = activeSlide.parts[idx];
            if (slideIdx >= 0 && targetSlide && part) {
              const moved = await store.movePartToSlide(
                activeDeck.id,
                activeSlide.id,
                part.id,
                targetSlide.id,
                isUp ? undefined : 0
              );
              if (moved) {
                this.selectedSlideId = targetSlide.id;
                this.selectedSubSlideIndex = 0;
                this.scrollActiveSlideIntoView = true;
                this.clearEditingState();
                await this.render();
              }
            }
          }
        } else if (action === 'present-deck' && activeDeck) {
          const fresh = await svc.resolveExpandedDeckOutline(activeDeck);
          const freshAssets = await svc.resolveAssetUrlMap(fresh.slides, this.graphPath);
          await this.launchPlayer(activeDeck, fresh.slides, freshAssets, 0);
        } else if (action === 'present-from-here' && activeDeck && activeSlide) {
          const fresh = await svc.resolveExpandedDeckOutline(activeDeck);
          const freshAssets = await svc.resolveAssetUrlMap(fresh.slides, this.graphPath);
          const freshGroup = fresh.groups.find((g) => g.entry.id === activeSlide.id);
          const freshIdx = freshGroup
            ? freshGroup.startIndex +
              Math.min(this.selectedSubSlideIndex, Math.max(0, freshGroup.slides.length - 1))
            : Math.min(activeGlobalIndex, Math.max(0, fresh.slides.length - 1));
          await this.launchPlayer(activeDeck, fresh.slides, freshAssets, freshIdx);
        } else if ((action === 'export-html' || action === 'export-pdf') && activeDeck) {
          const { exportDeckToHtml, printDeckToPdf } = await import('./exporter');
          const exportOpts = {
            logseqMode: this.logseqMode,
            aspectRatio: activeDeck.aspectRatio,
            assetUrlMap,
            hideAllTags: getSlideFilterConfig().hideAllTags,
          };
          if (action === 'export-html') {
            await exportDeckToHtml(
              activeDeck.title,
              allExpandedSlides,
              activeDeck.theme,
              this.graphPath,
              exportOpts
            );
          } else {
            await printDeckToPdf(
              activeDeck.title,
              allExpandedSlides,
              activeDeck.theme,
              this.graphPath,
              exportOpts
            );
          }
        }
      } catch (err) {
        console.error('[Presentation] Studio action error:', err);
        logseq.UI.showMsg('Action failed. Check console for details.', 'error');
      }
    });
  }

  private async launchPlayer(
    deck: PresentationDeck,
    slides: SlideNode[],
    assetUrlMap: ReadonlyMap<string, string>,
    startIndex: number
  ): Promise<void> {
    if (slides.length === 0) {
      logseq.UI.showMsg('Add at least one slide to present.', 'warning');
      return;
    }
    await PresentationPlayer.getInstance().open({
      title: deck.title,
      slides,
      theme: deck.theme,
      aspectRatio: deck.aspectRatio,
      graphPath: this.graphPath,
      assetUrlMap,
      startIndex,
      presentationMode: true,
      onClose: (reason) => {
        if (reason === 'navigate') {
          this.close();
        } else if (this.isOpen) {
          this.applyFullWindowStyle();
          void this.render();
        } else {
          logseq.hideMainUI();
        }
      },
    });
  }

  private esc = escapeHtml;
}
