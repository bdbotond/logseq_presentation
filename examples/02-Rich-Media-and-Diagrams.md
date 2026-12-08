- # Rich Media & Diagrams
  slide-layout:: cover
  - Code, Math, Mermaid, Tables, and Media in Logseq
- # Mermaid Diagrams & Macros
  - {{renderer :better-mermaid}}
    - ```mermaid
      flowchart LR
        LogseqPage["Logseq Page"] --> Studio["Presentation Studio"]
        Studio --> Player["Fullscreen Player"]
        Studio --> Export["HTML / PDF Export"]
      ```
  - `{{renderer :better-mermaid}}` is stripped automatically while keeping the rendered diagram!
- # Syntax-Highlighted Code & Math
  - Inline math like $E = mc^2$ and display equations:
  - $$\int_{0}^{\infty} e^{-x^2}\,dx = \frac{\sqrt{\pi}}{2}$$
  - ```typescript
    export function greet(name: string): string {
      return `Hello, ${name}!`;
    }
    ```
- # Highlights, Tasks & References
  - Highlight key takeaways with ==yellow highlights== or ^^accent highlights^^
  - Track progress: DONE Shipped v1.0, DOING Polish docs, TODO Record demo
  - Clickable page links like [[01-Quick-Start-Tutorial]] navigate directly in Logseq
  - > Blockquotes render as styled callout cards on slides.
- # Images & Side-by-Side Grids
  - Consecutive standalone images automatically arrange into 2- or 3-column grids
  - Supports `![alt](../assets/img.png)`, `![[img.png]]`, `[[../assets/img.png]]`, and `<img src="...">`
  - Dragged `.mp4`, `.mp3`, and `.pdf` assets render with native players and frames
  - Local images are inlined as Base64 data URLs when exporting to standalone HTML or PDF
