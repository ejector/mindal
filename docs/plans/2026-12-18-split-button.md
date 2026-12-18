# Split Session button in the title bar

## Specification

### Goal
Split the selected session with one click from the title bar, without knowing the shortcut or the menu.

### Requirements
- The right part of the title bar shows a "Split Session" icon button (icon only, no text; like VS Code's split-terminal icon: a rectangle divided in two), on every OS. Off macOS it sits left of the window buttons.
- A click does what Cmd+\ / Ctrl+Shift+5 / View → Split Session do: a new shell session in the same folder opens to the right of the selected session (in a split: the focused pane) and gets the focus.
- Hovering the button shows a tooltip with the name and the OS's shortcut: "Split Session (⌘\)" on macOS, "Split Session (Ctrl+Shift+5)" elsewhere.
- The button does not take the keyboard focus from the terminal and does not drag the window. It is highlighted on hover like the menu's top-level items (the same highlight on every OS).
- With no selected session (the window shows no terminal: no session is left) the button is shown disabled (dimmed, no action).
- A long title is cut before the button and never runs under it.

### Out of scope
Other buttons (unsplit, close, new session); a choice of split direction (panes stay left to right); settings to hide the button.

### Acceptance criteria
- E2E: clicking the button in a window with one session shows a split of 2 panes; the new pane is selected and the terminal has the keyboard focus.
- E2E: the tooltip shows the shortcut of the current OS; on Windows/Linux the button does not overlap the window buttons (screenshot).
- E2E/unit: with no selected session the button is disabled and a click does nothing.
- Typecheck, unit and E2E pass; ARCHITECTURE.md and README.md mention the button.

## Architecture

### Overview
The title bar's empty right part (`.titlebar-right`) gets one icon button. Its click runs the
existing `actions.splitSession()` (the same path as Cmd+\ / Ctrl+Shift+5 / View → Split Session);
its enabled state follows the selection; its tooltip is built from the `session.split` shortcut
in `SHORTCUTS`. No main, preload-IPC or core change.

### Components

**Tooltip text (`src/renderer/title.ts`, no DOM)**
- `shortcutText(accelerator: string, platform: string): string`: the accelerator as the OS shows
  it. On macOS the modifiers become symbols in macOS's order (⌃ ⌥ ⇧ ⌘) followed by the key, no
  separators (`Cmd+\` → `⌘\`, `Alt+Cmd+Right` → `⌥⌘→`); elsewhere the accelerator is unchanged
  (`Ctrl+Shift+5`).
- `splitButtonTooltip(platform: string): string`: `Split Session (<shortcutText of session.split's
  accelerator>)`, taking the label and the accelerator from `SHORTCUTS` (`acceleratorFor`), so it
  follows any change of the shortcut.

**Button (`src/renderer/title-bar.ts`)**
- `TitleBar`'s constructor creates a `<button class="titlebar-button titlebar-split">` in
  `.titlebar-right`: `type="button"`, `tabIndex = -1`, `aria-label="Split Session"`,
  `title = splitButtonTooltip(platform)`, an inline SVG icon (16×16, `currentColor` stroke: a
  rounded rectangle outline with one vertical line in the middle), drawn in the project, not
  copied from codicons (CC BY 4.0 would need an attribution notice).
- `mousedown` → `preventDefault()` on the button itself (the terminal keeps its focus and
  selection on every OS: macOS has no `MenuView` and its handler).
- `setSplitHandler(run: () => void)`: the click calls it unless the button is disabled.
- `setSplitEnabled(enabled: boolean)`: sets `disabled` (only when it changes).

**Styles (`src/renderer/styles.css`)**
- The grid's right column becomes `minmax(auto, 1fr)` like the left one, so a long title is cut
  before the button and never runs under it; the title stays centred while it fits.
- `.titlebar-right`: flex, content at the right end (`justify-content: flex-end`), right padding
  as the left part's; off macOS the content area already ends at `env(titlebar-area-width)`, so
  the button sits left of Electron's window buttons.
- `.titlebar-button`: `-webkit-app-region: no-drag`, 26×22 px, border-radius 4px, colour
  `var(--text)`, no border or background; `:hover:not(:disabled)` has the menu tops' highlight
  (`rgba(255, 255, 255, 0.1)`), the same on every OS (macOS included, where no page menu is drawn);
  `:disabled` dimmed (opacity 0.4), no highlight.

**Wiring (`src/renderer/main.ts`)**
- `titleBar.setSplitHandler(() => void actions.splitSession())`: creates the session right of the
  selected one, selects it and focuses the terminal (as the shortcut does).
- The existing `state.onChange` callback (where the title is set) and the initial setup call
  `titleBar.setSplitEnabled(state.selected !== null)`. `state.selected` is null only while the
  window shows no terminal: no session is left in any workspace (or `app.state` has not arrived
  yet). Picking a workspace row keeps the selected session, so the button stays enabled whenever a
  terminal is shown.
- The split goes right of the selected session, which in a split is the focused pane (as Cmd+\).

### Data flow
click → `TitleBar` (enabled?) → `actions.splitSession()` → `app.splitSession` (main, unchanged) →
`state.upsertSession` + `state.select` → `state.onChange` → panes shown, button state updated →
`terminals.focus()`.

### Tests
- Unit (`tests/unit/title.test.ts`): `shortcutText` on macOS and elsewhere (`Cmd+\`,
  `Alt+Cmd+Right`, `Ctrl+Shift+5`), `splitButtonTooltip` per OS.
- E2E (`tests/e2e/title-bar.spec.ts`):
  - a click with one session shows 2 panes (`shownPanes`), the new pane is selected
    (`selectedSession`), the keyboard focus is in its terminal (a typed word reaches it), the
    button's `title` and `aria-label` are the current OS's, its `appRegion` is `no-drag`;
    screenshot of the bar;
  - the button's right edge ≤ `contentAreaRight(window)` (off macOS: left of the window buttons);
    in the narrow-window tests (600 px) a long title ends before the button's left edge;
  - after `mindal session close` of the only session the button is disabled and a click opens no
    session.
- Existing title bar tests (the press on the bar's empty part, the centred title) re-run as they
  are.

### Docs
- ARCHITECTURE.md: the Title bar row (line ~100) and "Window frame and title bar" section name
  the split button.
- AGENTS.md: the plan's link in the plan list; `title-bar.ts`/`title.ts` descriptions in the
  source layout.
- README.md: the splits paragraph names the title bar's Split Session button.

### Project's user
- PROJECT_USER: a developer who runs Mindal, the desktop terminal, to work with coding agents
  (Claude Code) in sessions on macOS, Windows or Linux.
- USER_FACING: yes

## Tasks

### Task 1: Tooltip text from the shortcut table
- [x] `src/renderer/title.ts`: add `shortcutText(accelerator, platform)` (macOS: modifiers as ⌃ ⌥ ⇧ ⌘ in that order, then the key, no separators, arrow keys as ← → ↑ ↓; elsewhere the accelerator unchanged) and `splitButtonTooltip(platform)` (`Split Session (<shortcutText of session.split's accelerator>)`, label and accelerator from `SHORTCUTS` / `acceleratorFor`)
- [x] `tests/unit/title.test.ts`: `shortcutText` for `Cmd+\` → `⌘\`, `Alt+Cmd+Right` → `⌥⌘→`, `Ctrl+Shift+5` unchanged off macOS; `splitButtonTooltip('darwin')` = `Split Session (⌘\)`, `splitButtonTooltip('linux')` / `('win32')` = `Split Session (Ctrl+Shift+5)`
- [x] `npm run typecheck` and `npm run test:unit` pass

### Task 2: The Split Session button in the title bar (user-facing)
- [x] `src/renderer/title-bar.ts`: the constructor creates `<button type="button" class="titlebar-button titlebar-split">` in `.titlebar-right` with `tabIndex = -1`, `aria-label="Split Session"`, `title = splitButtonTooltip(platform)`, an inline SVG (16×16, `currentColor` stroke, a rounded rectangle outline with one vertical line in the middle, drawn in the project); `mousedown` → `preventDefault()`; `setSplitHandler(run)` (a click calls it unless disabled) and `setSplitEnabled(enabled)` (sets `disabled` only on a change); the file's header comment names the button
- [x] `src/renderer/styles.css`: the grid's right column `minmax(auto, 1fr)` (comment updated: right = the split button); `.titlebar-right` flex, `justify-content: flex-end`, right padding; `.titlebar-button` no-drag, 26×22, radius 4px, colour `var(--text)`, no border/background, `:hover:not(:disabled)` background `rgba(255, 255, 255, 0.1)`, `:disabled` opacity 0.4 and no highlight
- [x] `src/renderer/main.ts`: `titleBar.setSplitHandler(() => void actions.splitSession())`; `titleBar.setSplitEnabled(state.selected !== null)` at setup and in the `state.onChange` callback that sets the title
- [x] `tests/e2e/title-bar.spec.ts`: a click with one session shows 2 panes (`shownPanes`), the new pane is selected (`selectedSession`), a word typed with the keyboard reaches the new pane's terminal; the button's `title` is the current OS's tooltip and `aria-label` is `Split Session`; its `appRegion` is `no-drag`; its right edge ≤ `contentAreaRight(window)`; screenshot of the bar with the button (and one hovered)
- [x] `tests/e2e/title-bar.spec.ts`: in the existing narrow-window (600 px) tests a long title ends before the button's left edge
- [x] `tests/e2e/title-bar.spec.ts`: after `mindal session close` of the only session the button is disabled and a click on it (`force: true`) opens no session (`mindal session list` stays empty)
- [x] `npm run typecheck`, `npm test`, `npm run test:e2e` pass (the existing title bar tests unchanged); look at the screenshots in `test-results/screenshots/`

### Task 3: Docs
- [x] README.md: the splits paragraph lists the title bar's Split Session button among the ways to split
- [x] ARCHITECTURE.md: the Title bar row (component table) and the "Window frame and title bar" section name the split button (its click runs `actions.splitSession`, its tooltip from `SHORTCUTS`, disabled with no selected session, the grid's right column)
- [x] AGENTS.md: the plan's link in the plan list; the source layout's `title-bar.ts` description names the split button and `title.ts`'s names the shortcut text

## Decisions

- The button runs the window's existing Split Session (`actions.splitSession`); main, preload and core are unchanged. Why: the same result as Cmd+\ / Ctrl+Shift+5 and the View menu, as VS Code's Split Terminal button runs its split command.
- The icon is drawn in the project (a rounded rectangle with one vertical line in the middle), not copied from VS Code's codicons. Why: codicons are CC BY 4.0, which would need an attribution notice in this MIT project; the drawn icon looks the same.
- The tooltip is the button's native `title`, built from the `session.split` entry of `SHORTCUTS`. Why: the sidebar rows and the session bar already use `title` tooltips, and the text follows any change of the shortcut.
- The button is disabled exactly when `state.selected` is null, which happens only while the window shows no terminal (no session left). Why: picking a workspace row keeps the selected session, so a shown terminal can always be split.
- The title bar grid's right column is `minmax(auto, 1fr)` like the left one. Why: a long title is cut with an ellipsis before the button instead of running under it.
- The hover highlight is the menu tops' `rgba(255, 255, 255, 0.1)` on every OS, macOS included. Why: one look for the bar's controls; macOS has no page menu to differ from.
- The hover E2E check is the button's computed background; the hover screenshot is saved for a person to look at and not compared with the plain one. Why: a window the OS does not repaint (covered by another one) gives the last painted frame, which made an image comparison fail while the hover was applied.
- Not done: the Windows/Linux part of "the button does not overlap the window buttons" is checked only by the E2E run in CI (`contentAreaRight` and the screenshot). Why: the window buttons exist only off macOS, and only macOS was at hand.
