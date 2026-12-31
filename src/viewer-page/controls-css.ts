// How the controls of the viewer's pages look: a line of buttons (`.controls`: the text page's bottom
// line, the diff page's bar) and the search field (`.find`, `findControls` in `find-bar.ts`). Each
// page places them itself.

export const CONTROLS_CSS = `
.controls { display: flex; align-items: center; gap: min(2ch, 3vw); box-sizing: border-box; height: 2em; padding: 0 min(2ch, 3vw); background: var(--background); color: var(--muted); font-size: 0.85em; line-height: normal; white-space: nowrap; user-select: none; cursor: default; }
.controls button { flex: 0 1 auto; min-width: 0; overflow: hidden; padding: 0 1ch; border: 1px solid var(--border); border-radius: 3px; background: none; color: var(--foreground); font: inherit; }
.controls button[aria-pressed="true"] { background: var(--foreground); color: var(--background); }
.find { display: flex; align-items: center; gap: 0.5ch; color: var(--muted); }
.find input { flex: 0 1000 auto; box-sizing: border-box; width: 26ch; min-width: 6ch; padding: 0.15em 0.7ch; border: 1px solid var(--border); border-radius: 3px; outline: none; background: none; color: var(--foreground); font: inherit; }
.find input:focus { border-color: var(--blue); }
.find .count { flex: 0 1 auto; min-width: 0; padding: 0 0.5ch; overflow: hidden; text-overflow: ellipsis; }
.find button { flex: none; width: 2.2em; height: 1.7em; padding: 0; border: 0; border-radius: 3px; background: none; color: var(--foreground); font: inherit; }
:is(.controls, .find) button:not([aria-pressed="true"], :disabled):hover { background: color-mix(in srgb, var(--background), var(--foreground) 10%); }
:is(.find, .controls button)[hidden] { display: none; }
`;
