# Logseq Presentation Plugin

<p align="center">
  <img src="icon.png" width="96" alt="Logseq Presentation Icon" />
</p>

Convert any Logseq page into a native fullscreen slide presentation, compose multi-page decks in **Presentation Studio**, save decks back into your Logseq graph with `[[Page]]` links, and export to standalone HTML or PDF.

![Presentation Studio Screenshot](demo.png)

## Features

- **One-Click Page Presentation**: Click the presentation icon next to any page title, use the toolbar button, run `/Present Page`, or press `Mod+Shift+P` to convert the current page and launch directly into native OS fullscreen **Presentation Mode**.
- **Smart Slide Splitting**:
  - `# H1` headings, `#slide`, or `slide:: true` start a new slide.
  - `##`–`######` headings render as clean subtitles (not bullets).
  - `---` or `***` blocks force a slide break (works on top-level and nested blocks).
  - **Auto-Split Long Slides**: Overflowing slides automatically break into continuation slides. Add `slide-no-split:: true` to opt out on a specific slide.
- **Rich Logseq Content**:
  - Markdown and Org-mode tables (`|---+---|`, indented tables, outer-pipe-less tables, inline `$$math$$` in cells), blockquotes, highlights (`==text==`, `^^text^^`), task markers (`TODO`, `DOING`, `DONE`, etc.), tags, and clickable `[[Page]]` links. Empty bullet points (e.g., after hiding tags) are automatically omitted.
  - Images (`![alt](path)`, `![[wikilink]]`, Org `[[../assets/...]]`, safe `<img>`, `{:height N, :width N}` sizing) with automatic 2–3 column side-by-side grids, `logseq.Assets.makeUrl` + `file://` fallback, and Base64 inlining in HTML/PDF export.
  - Video, audio, and PDF embeds (`{{video url}}`, `{{youtube url}}`, `{{pdf path}}`, or dragged `.mp4`/`.mp3`/`.pdf` assets).
  - Live block and page embeds (`{{embed ((uuid))}}`, `{{embed [[Page]]}}`, `((uuid))`).
  - Offline syntax-highlighted code blocks (`highlight.js`), KaTeX math (`$...$`, `$$...$$`), and Mermaid diagrams (auto-matched to light/dark themes).
- **Macro & Tag Filtering**:
  - Configurable in **Plugin Settings**: strip `{{renderer ...}}` macros (like `{{renderer :better-mermaid}}`) while keeping child diagrams, strip specific `#tags` (default: `reference, card`), skip entire blocks with `#skip` / `#no-slide`, or toggle **Hide #tags** live from the Studio and Player toolbars.
- **Presentation Studio**:
  - Open from **Presentations** in the left sidebar, the toolbar button, `/Presentation Studio`, or Command Palette.
  - Assemble slides from live-synced whole Logseq pages (`+ Whole Page` expands all sub-slides in the Slides list with source `[[Page]]` badges and image thumbnails, plus one-click **Unpack** into independent slides), individual blocks, and editable multiline custom markdown.
  - **Full Two-Way Sync**: Edits made on Logseq pages update Studio and Player automatically; clicking any block in the live preview or Parts list lets you edit and save directly back to the original Logseq block (and title, notes, layout, new blocks, and block-part deletions sync back to the source page).
  - **Flexible Slide Management**: `+ Blank` inserts a new slide right after the current slide (`+ Blank at Bottom` appends at the end), delete individual sub-slides from a whole-page entry in the left filmstrip (and restore them anytime from the inspector), drag-and-drop reorder slides and content parts, move blocks/parts **between slides** (click up/down arrows at the top/bottom of a slide's parts list to move to the previous/next slide, or drag any part onto a slide card in the left filmstrip), set per-slide layouts (`Default`, `Cover`, `2 Columns`), preview 1:1 WYSIWYG typography with overflow warnings, and edit speaker notes live.
- **Save & Load in Your Logseq Graph**:
  - Click **Save to Graph** to write your deck to `Presentations/<Deck Title>` with `type:: presentation`, theme/ratio metadata, live `{{embed ...}}` blocks, and `sources:: [[Page A]], [[Page B]]` links so every source page links back in Graph View.
  - Saved `Presentations/*` pages automatically appear under **Saved in Graph** in the deck picker so you can reload them into Studio anytime.
  - Also supports `.deck.json` backup export and import.
- **Themes & Aspect Ratios**:
  - **7 Themes**: `Logseq` (syncs live with your active Logseq theme CSS variables), `Light`, `Dark`, `Minimal`, `Midnight`, `Academic`, and `Warm Paper`.
  - **3 Aspect Ratios**: `16:9` (default), `4:3`, and `Fluid`.
- **Standalone Export**:
  - **HTML**: Self-contained interactive deck with keyboard navigation, progress bar, theme styling, and pre-rendered Mermaid SVGs.
  - **PDF**: Landscape print-optimized export with preserved theme colors and clean page breaks.

## Writing Slides in Logseq

Any normal Logseq page works out of the box. Use headings and block properties to control structure:

```markdown
- # Q4 Product Review
  slide-layout:: cover
  - Roadmap, metrics, and next milestones
- # Key Highlights
  slide-layout:: two-column
  slide-notes:: Mention customer retention jump in Q4.
  - ## Wins
    - Shipped v1.0 ahead of schedule
    - Reduced load time by 40%
  - ![Chart](../assets/q4-chart.png)
  - Notes: Keep this section under 2 minutes
- ---
- # Architecture
  - ```mermaid
    flowchart LR
      Logseq --> Studio --> Player
    ```
```

### Supported Block Properties

| Property | Values | Effect |
| --- | --- | --- |
| `slide::` | `true` | Forces a block to start a new slide (same as `#slide` tag) |
| `slide-layout::` | `default`, `cover`, `two-column` | Sets slide layout (`cover` hides slide footer) |
| `slide-notes::` | any text | Adds speaker notes (also supports `Notes:` / `#notes` child blocks) |
| `slide-no-split::` | `true` | Disables automatic splitting for long slides |

## Tutorial Examples

Ready-to-present Logseq markdown pages are included in [`examples/`](examples/):

- [`examples/01-Quick-Start-Tutorial.md`](examples/01-Quick-Start-Tutorial.md) — Slide splitting (`#`, `---`, `#slide`), layouts (`cover`, `two-column`), and speaker notes.
- [`examples/02-Rich-Media-and-Diagrams.md`](examples/02-Rich-Media-and-Diagrams.md) — Image grids, Mermaid diagrams with `{{renderer :better-mermaid}}` stripping, math, code, and tables.
- [`examples/03-Studio-and-Tag-Filtering.md`](examples/03-Studio-and-Tag-Filtering.md) — Presentation Studio live-synced whole pages, `Unpack`, tag filtering (`#reference`, `#skip`), and HTML/PDF export.

Copy any file into your Logseq graph's `pages/` folder and click the presentation icon next to its title.

## Controls & Shortcuts

### Logseq Commands

| Action | Trigger |
| --- | --- |
| Present Current Page | Page title icon, toolbar icon, `/Present Page`, or `Mod+Shift+P` |
| Open Presentation Studio | Left sidebar **Presentations**, toolbar icon, `/Presentation Studio`, or Command Palette |

### Presenter Mode Shortcuts

| Key / Action | Effect |
| --- | --- |
| `→`, `Space`, `PageDown`, click right 75% (Presentation Mode) | Next slide |
| `←`, `PageUp`, click left 25% (Presentation Mode) | Previous slide |
| `Home` / `End` | Jump to first / last slide |
| `P` | Toggle Presentation Mode (native fullscreen + auto-hiding controls) |
| `F` | Toggle fullscreen |
| `G` | Open slide overview grid |
| `S` | Toggle speaker notes drawer |
| `B` | Toggle screen blackout |
| Click `00:00` timer | Reset elapsed presentation timer |
| `Esc` | Exit blackout / grid / close presentation |

## Installation

1. **Marketplace**: In Logseq, open **Plugins → Marketplace**, search for **Presentation**, and click **Install**.
2. **GitHub Release**: Download `logseq-presentation.zip` from [GitHub Releases](https://github.com/bdbotond/logseq_presentation/releases), unzip it, enable **Developer mode** in Logseq **Settings → Advanced**, then click **Plugins → Load unpacked plugin** and select the extracted folder.

## Development

Requirements: Node.js `>= 20`.

```bash
npm install
npm run typecheck
npm test
npm run build
```

Load locally in Logseq via **Plugins → Load unpacked plugin** and select the project root directory.

## License

MIT — see [LICENSE](LICENSE).
