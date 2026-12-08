- # Logseq Presentation Plugin
  slide-layout:: cover
  slide-notes:: Welcome! Press S anytime to toggle these speaker notes, or P for Presentation Mode.
  - Turn any Logseq page into a fullscreen slide deck in one click
  - Press `→` or `Space` to advance, `G` for slide overview, `B` for blackout
- # How Slides Split Automatically
  - `# H1` headings, `#slide`, or `slide:: true` start a new slide
  - `##`–`######` headings stay on the current slide as clean subtitles
  - `---` or `***` blocks force a slide break (even inside nested blocks)
  - Long slides auto-split into continuation slides unless `slide-no-split:: true` is set
- # Two-Column Layout
  slide-layout:: two-column
  - ## Left Column
    - Text bullets stay on the left side automatically
    - Rich blocks (tables, code, diagrams, images) flow to the right column
  - | Shortcut | Action |
    | --- | --- |
    | `→` / `Space` | Next slide |
    | `←` | Previous slide |
    | `P` | Presentation Mode |
    | `S` | Speaker Notes |
    | `G` | Slide Grid |
  - Notes:
    - Speaker notes can also be written in a nested `Notes:` block.
    - They are hidden from the slide canvas and shown in the notes drawer.
- ---
- # Thank You!
  slide-layout:: cover
  - Next tutorial: [[02-Rich-Media-and-Diagrams]]
