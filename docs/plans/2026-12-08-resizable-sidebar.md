# Resizable workspaces sidebar

## Specification

### Goal
The user can make the workspaces sidebar wider or narrower by dragging its right edge, to see long
workspace and session names or to give the terminal more room.

### Requirements
- The sidebar's right edge has a drag handle: a strip about 4 px wide made of the sidebar's 1 px
  border and about 3 px to the right of it, over the terminal area's empty left inset (the terminal
  view starts 8 px right of the border), from below the title bar to the bottom of the window. Over it the mouse cursor becomes a
  horizontal resize cursor (`ew-resize`), and after a short hover (VS Code's sash: about 300 ms) or
  while dragging the strip shows a thin accent-coloured line (`--accent`).
- Pressing the primary mouse button on the handle and moving the mouse resizes the sidebar live,
  following the pointer, until the button is released, also when the pointer goes over the
  terminal, the title bar or outside the window (pointer capture). While dragging, the resize
  cursor stays on the whole page, no text gets selected, and no mouse event reaches the terminal
  or the program in it.
- The width is `#sidebar`'s CSS `width` (240 px by default, as today; the 1 px border comes on
  top of it). It stays between a minimum of 160 px and a maximum of the window's width − 300 − 1,
  which leaves `#terminal-area` at least 300 px (the window's minimum width is 600 px). When the window becomes narrower than the
  sidebar allows, the sidebar shrinks to keep the terminal's 300 px, never below 160 px; when the
  window grows again, the sidebar returns to the width the user chose.
- Double-clicking the handle resets the width to the default, 240 px.
- The terminal of the shown session refits to the new space while dragging (its columns change
  and the program in it gets the new size), through the existing refit path.
- The chosen width is kept across a window reload and an app restart (in the renderer's
  `localStorage`, which lives in the app's data folder); a missing, invalid or out-of-range saved
  value falls back to the default or is clamped.
- At first launch, and when nothing was saved, the sidebar is 240 px wide, as today: nothing else
  in the sidebar, the title bar or the terminal changes.
- The handle does not cover the sidebar's scrollbar or the buttons at the end of its rows, and
  does not drag the window (no `-webkit-app-region`).

### Out of scope
- Hiding or collapsing the sidebar (by a shortcut, a menu item or dragging below the minimum).
- Moving the sidebar to the right side.
- Resizing with the keyboard.
- Keeping the window's own size and position across restarts.

### Acceptance criteria
- Unit tests of a DOM-free renderer module: clamping (minimum, maximum from the window width,
  minimum winning over maximum in a tiny window), reading a saved value (missing, not a number,
  out of range), and the width a drag gives from the pointer's movement.
- E2E: hovering the handle gives `cursor: ew-resize`; dragging it 100 px to the right makes
  `#sidebar` 100 px wider and lowers the shown terminal's column count; dragging far left stops at
  a computed `width` of 160 px; dragging far right leaves `#terminal-area` at least (and about)
  300 px wide; double-clicking the handle gives a computed `width` of 240 px; a press on the
  sidebar list's scrollbar does not start a resize; a width set by dragging is still there after the app is relaunched with the same
  data folder; a screenshot of the resized window is written to `test-results/screenshots/`.
- E2E: the default width at first launch is 240 px (existing tests keep passing unchanged).
- `npm run typecheck`, `npm test` and `npm run test:e2e` pass.
- `ARCHITECTURE.md` and `AGENTS.md` describe the new module and the behaviour.

## Architecture

### Components
- `src/renderer/sidebar-width.ts` (new, DOM-free, unit-tested): the width rules.
  - Constants: `DEFAULT_SIDEBAR_WIDTH = 240`, `MIN_SIDEBAR_WIDTH = 160`, `MIN_TERMINAL_WIDTH = 300`,
    `SIDEBAR_BORDER = 1`, `SIDEBAR_WIDTH_KEY = 'mindal.sidebarWidth'` (the `localStorage` key).
  - `clampSidebarWidth(width, windowWidth)`: `min(width, windowWidth − 300 − 1)`, then
    `max(…, 160)` (the minimum wins in a window too narrow for both), rounded to whole pixels.
  - `parseSavedWidth(saved: string | null)`: the saved preference; `null`, empty, not a finite
    number → 240; below 160 → 160 (no upper bound here: the window width clamps it when shown).
  - `dragWidth(startWidth, startX, x, windowWidth)`: `clampSidebarWidth(startWidth + x − startX,
    windowWidth)`.
- `src/renderer/sidebar-sash.ts` (new, DOM): the drag handle.
  - `index.html` gets `<div id="sidebar-sash" role="separator" aria-orientation="vertical"
    aria-label="Resize the sidebar"></div>` in `#app` between `#sidebar` and `#terminal-area`: a
    zero-width flex item (`flex: none; width: 0; position: relative; z-index: 5`). Its
    `::before` is `content: ''; position: absolute; top: 0; bottom: 0; left: -1px; width: 4px`:
    events on a pseudo-element go to its element, so the hit area is the sidebar's 1 px border
    plus 3 px of the terminal area's empty 8 px inset, never the sidebar's scrollbar or xterm.js.
    No `-webkit-app-region`. Its `z-index: 5` is below every overlay that opens over the
    sidebar or the terminal: the page menu's lists (`.titlebar-dropdown`, 1000, inside `#titlebar`,
    which makes no stacking context of its own) and the error bar (10); a new overlay keeps a
    higher z-index than the sash.
  - CSS: `cursor: ew-resize`; on `:hover` the `::before` background becomes `var(--accent)` with a
    `transition-delay` of 300 ms (no JS timer); while dragging (`.dragging` on the sash) the
    accent shows at once. `body.sidebar-resizing` sets `cursor: ew-resize !important` and
    `user-select: none` on the whole page.
  - `class SidebarSash` (constructed in `main.ts` with the sash, the sidebar element and
    `window.localStorage`): reads the preference with `parseSavedWidth`, applies
    `clampSidebarWidth(preference, window.innerWidth)` as `#sidebar`'s inline `style.width`.
    - `mousedown` on the sash: `preventDefault()` always (the focus stays where it was, e.g. in
      the terminal; `title-bar.ts` does the same for the bar).
    - `pointerdown` (primary button only): `preventDefault()` (no text selection), `setPointerCapture`, remember start x and the shown width, add the classes.
    - `pointermove` while captured: the shown width and the preference become `dragWidth(...)`.
    - `pointerup` / `lostpointercapture`: end the drag, remove the classes, save the preference
      to `localStorage` (once per drag, not per move).
    - `dblclick`: preference = 240, apply, save.
    - `window` `resize`: re-apply `clampSidebarWidth(preference, innerWidth)`; the preference is
      kept, so the sidebar returns to it when the window grows.
    - `localStorage` failures (throwing `getItem`/`setItem`) are caught: the width still works
      for the session.
- `src/renderer/styles.css`: `#sidebar` keeps `width: 240px` as the CSS default (the inline width
  overrides it), the sash's rules, `body.sidebar-resizing`.
- `src/renderer/main.ts`: constructs `SidebarSash` next to the `Sidebar`; its header comment says
  the window stores only the sidebar's width (in `localStorage`).

### Data flow
Pointer on the sash → `SidebarSash` → `#sidebar` `style.width` → flex layout narrows
`#terminal-area` → the existing `ResizeObserver` in `TerminalArea` refits the shown terminal once per
animation frame → `session.resize` to main → PTY. Nothing new crosses IPC; core, protocol and
`state.json` are unchanged. With pointer capture all pointer and compatibility mouse events go to
the sash during the drag, so xterm.js (and a program tracking the mouse) gets none of them.

### Storage
`localStorage` lives in Electron's `userData` (= the data folder, `MINDAL_DATA_DIR` in tests), so
tests stay isolated and a relaunch with the same data folder keeps the width.

### Tests
- `tests/unit/sidebar-width.test.ts`: clamping, parsing, drag math.
- `tests/e2e/sidebar-resize.spec.ts`: hover cursor (`getComputedStyle(sash).cursor`), drag +100 px
  (sidebar computed `width` +100, the shown terminal's `cols` lower, read through a new
  `window.mindalDebug.cols(session)` in `main.ts`, next to `terminalText`), far left → 160, far right →
  `#terminal-area` width ≥ 300 and about 300, double-click → 240, a press 3 px inside the sidebar's
  right edge of an overflowing list (enough workspaces to scroll) leaves the width unchanged,
  relaunch with the same `dataDir` keeps a dragged width, with `MINDAL_TEST_PAGE_MENU=1` an
  open page menu list that crosses the sidebar's border gets the click at the border's x (its
  item runs, e.g. an item with a visible effect, or `elementFromPoint` there is the list) and the
  width stays the same, default 240 at first launch, a
  screenshot `sidebar-resized`.
- Docs: `ARCHITECTURE.md` (renderer modules, the sash, the stored width, the test lists) and
  `AGENTS.md` (source layout, DOM-free module list).

### Project's user
- `PROJECT_USER`: a person using the Mindal desktop app (macOS, Linux, Windows) to run shells and
  Claude Code agents, with the workspaces sidebar on the left and the selected session's terminal
  on the right.
- `USER_FACING`: yes

## Tasks

### Task 1: Width rules module
- [x] Add `src/renderer/sidebar-width.ts` (DOM-free): the constants, `clampSidebarWidth`, `parseSavedWidth`, `dragWidth` as the architecture says
- [x] Add `tests/unit/sidebar-width.test.ts`: minimum, maximum from the window width (window − 300 − 1), the minimum winning in a too-narrow window, rounding, parsing (null, empty, not a number, below the minimum, a large value kept), drag math (+/− movement, clamped at both ends)
- [x] `npm run typecheck` and `npm run test:unit` pass

### Task 2: Drag handle in the window (user-facing)
- [x] Add `#sidebar-sash` to `src/renderer/index.html` between `#sidebar` and `#terminal-area`, and its CSS in `src/renderer/styles.css` (zero-width flex item, `::before` hit area `left: -1px; width: 4px`, `cursor: ew-resize`, accent on hover after 300 ms and at once while dragging, `body.sidebar-resizing` with `cursor: ew-resize !important` and `user-select: none`)
- [x] Add `src/renderer/sidebar-sash.ts` (`SidebarSash`): apply the saved width, pointer-capture drag (primary button only, `preventDefault` on `pointerdown` and on every `mousedown` on the sash so the keyboard focus stays in the terminal), save on drag end, double-click resets to 240, window `resize` re-clamps from the kept preference, `localStorage` errors caught
- [x] Construct it in `src/renderer/main.ts`; update its header comment (the window stores only the sidebar's width, in `localStorage`); add `cols(session)` to `window.mindalDebug`
- [x] `npm run typecheck` passes; `npm run build` works

### Task 3: E2E test and docs
- [x] Add `tests/e2e/sidebar-resize.spec.ts`: default 240 at first launch; hover gives `cursor: ew-resize` on the sash; drag +100 px makes the sidebar's computed `width` 100 px larger and lowers the shown terminal's `cols`, and typing a command right after the drag reaches the shown terminal (its echo appears); drag far left → 160; drag far right → `#terminal-area` ≥ 300 and < 310 px; double-click → 240; with enough workspaces to make the list scroll, a press-and-drag 3 px inside the sidebar's right edge leaves the width unchanged; with `MINDAL_TEST_PAGE_MENU=1` and the File list open, the point on the sidebar's border inside the list belongs to the list (`elementFromPoint`) and a click there does not change the width; a dragged width survives a relaunch with the same `dataDir`; screenshot `sidebar-resized`
- [x] Run `npm run test:e2e` (all specs) and look at the new screenshot
- [x] Update `ARCHITECTURE.md` (renderer modules, the sash and the stored width, the test lists) and `AGENTS.md` (source layout, the list of DOM-free renderer modules)
- [x] `npm run typecheck` and `npm test` pass

## Decisions
- The chosen width is kept across reloads and restarts in the renderer's `localStorage` (Electron keeps it in `userData`, the data folder), not in main or `state.json`: VS Code keeps its sidebar width too, and nothing in core, the protocol or IPC has to change. Proposed by: architect. Why: a width lost on every relaunch looks broken; tests stay isolated through `MINDAL_DATA_DIR`.
- Limits: minimum 160 px (VS Code's sidebar minimum is about 170), the terminal area keeps at least 300 px; the stored preference is clamped only when shown, so the sidebar returns to it when the window grows. Proposed by: architect. Why: the window can be 600 px wide; a saved wide value must not squeeze the terminal.
- The handle is the sidebar's 1 px border plus 3 px over the terminal area's empty 8 px inset, not centred on the border. Proposed by: architect. Why: a centred strip would cover the sidebar list's scrollbar.
- The width rules apply to `#sidebar`'s CSS `width` (240 by default); the maximum is window width − 300 − 1 (the border). Proposed by: architect. Why: the 300 px terminal guarantee must hold on screen.
- Double-clicking the handle resets the width to 240 px, and the handle shows an accent line after a 300 ms hover, as VS Code's sash does. Proposed by: main session. Why: a way back to the default; the user sees where the handle is.
- The sash's z-index stays below the page menu's lists and the error bar. Proposed by: user agent. Why: an open File list crossing the border must keep its clicks.
- `mousedown` on the sash is always prevented, so pressing it keeps the keyboard focus in the terminal (as `title-bar.ts` does). Proposed by: architect. Why: typing after a resize must still reach the session.
- During a sash drag the shown terminal's column changes are paced to at most one per 100 ms (`ColumnPacer` in `column-pacer.ts`: the first at once, later ones held with one refit scheduled), rows change at once, and the final size is applied at once when the drag ends; outside a drag nothing changes. Proposed by: review. Why: every column change reflows 10,000 lines of scrollback in the window and in main's headless terminal and sends SIGWINCH, which full-screen programs answer with a redraw; VS Code's `TerminalResizeDebouncer` likewise holds back only column changes (about 100 ms), and a throttle rather than a debounce keeps the columns following the drag as the specification asks.
- The handle's line is light grey (`--sash-hover`, `#9d9d9d`) instead of `--accent` (`#3794ff`). Proposed by: user. Why: the accent was too bright and too blue for a terminal.
