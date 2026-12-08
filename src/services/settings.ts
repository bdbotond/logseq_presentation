import type { SettingSchemaDesc } from '@logseq/libs/dist/LSPlugin';

export interface SlideFilterConfig {
  stripRendererMacros: boolean;
  hideAllTags: boolean;
  hiddenTags: string[];
  skipBlockTags: string[];
}

export const PLUGIN_SETTINGS_SCHEMA: SettingSchemaDesc[] = [
  {
    key: 'stripRendererMacros',
    type: 'boolean',
    default: true,
    title: 'Strip {{renderer ...}} macros',
    description:
      'Remove {{renderer ...}} text (e.g. {{renderer :better-mermaid}}) from slides while keeping child plots and diagrams.',
  },
  {
    key: 'hideAllTags',
    type: 'boolean',
    default: false,
    title: 'Hide all #tags on slides',
    description:
      'Hide every #tag and #[[tag]] marker on rendered slides while keeping the rest of the block text.',
  },
  {
    key: 'hiddenTags',
    type: 'string',
    default: 'reference, card',
    title: 'Hidden tags (strip tag text only)',
    description:
      'Comma-separated tag names whose #tag marker is stripped from slides while keeping the block content (e.g. reference, card).',
  },
  {
    key: 'skipBlockTags',
    type: 'string',
    default: 'skip, no-slide',
    title: 'Skip-block tags (hide entire block)',
    description:
      'Comma-separated tag names that exclude the entire block and its children from slides (e.g. skip, no-slide).',
  },
];

let hideAllTagsOverride: boolean | null = null;

export function parseTagList(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw
      .map((item) => normalizeTagName(String(item ?? '')))
      .filter(Boolean);
  }
  if (typeof raw !== 'string') return [];
  return raw
    .split(/[,\n]+/)
    .map(normalizeTagName)
    .filter(Boolean);
}

export function normalizeTagName(raw: string): string {
  return raw
    .trim()
    .replace(/^#/, '')
    .replace(/^\[\[|\]\]$/g, '')
    .trim()
    .toLowerCase();
}

export function getSlideFilterConfig(): SlideFilterConfig {
  const settings = ((globalThis as any).logseq?.settings ?? {}) as Record<string, unknown>;
  const stripRendererMacros =
    typeof settings.stripRendererMacros === 'boolean' ? settings.stripRendererMacros : true;
  const hideAllTags =
    hideAllTagsOverride !== null
      ? hideAllTagsOverride
      : typeof settings.hideAllTags === 'boolean'
        ? settings.hideAllTags
        : false;
  const hiddenTags =
    settings.hiddenTags !== undefined
      ? parseTagList(settings.hiddenTags)
      : ['reference', 'card'];
  const skipBlockTags =
    settings.skipBlockTags !== undefined
      ? parseTagList(settings.skipBlockTags)
      : ['skip', 'no-slide'];

  return {
    stripRendererMacros,
    hideAllTags,
    hiddenTags,
    skipBlockTags,
  };
}

export function setHideAllTagsSetting(enabled: boolean): void {
  hideAllTagsOverride = enabled;
  try {
    const ls = (globalThis as any).logseq;
    if (ls && typeof ls.updateSettings === 'function') {
      ls.updateSettings({ hideAllTags: enabled });
    }
  } catch {
    // Fallback to local override when outside Logseq host
  }
}

export function clearHideAllTagsOverride(): void {
  hideAllTagsOverride = null;
}
