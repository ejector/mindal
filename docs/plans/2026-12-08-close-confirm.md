# Close confirmation and sidebar context menu

## Specification

### Goal
Make it hard to close a session or workspace with a running program by accident, and add a
right-click menu to sidebar items.

### Requirements
- Right-clicking a session row opens a context menu: `Rename…`, `Close Session`.
- Right-clicking a workspace row opens a context menu: `New Session`, `Rename…`, `Close Workspace`.
- The menu is drawn by the page on Windows and Linux (like the page-drawn app menu there, as
  VS Code does) and is the native OS menu on macOS.
- The × buttons stay.
- Closing from the window (× button, context menu, Close Session shortcut / app menu item)
  asks for confirmation only when something would be lost:
  - a session: a program other than its shell is running in it (e.g. `claude`, a build, `ssh`),
    or it is an exec session whose program is still running;
  - a workspace: at least one of its sessions qualifies.
  An idle shell or an exited session closes at once, as today.
- The question names the session or workspace and what runs, e.g.
  `Close session "shell"? "claude" is still running.` — [Close] [Cancel].
- Closing through the CLI / agent API never asks (agents must not get stuck on a dialog).

### Out of scope
- A setting to turn the confirmation off, "don't ask again".
- Other context menu items (copy, split, etc.), context menu in the terminal area.

### Acceptance criteria
- E2E: right-click on a session row shows the menu; `Rename…` starts the inline rename,
  `Close Session` closes an idle shell session without a question.
- E2E: closing a session that runs a program (e.g. `sleep 100`) by ×, by the context menu and
  by the shortcut asks; Cancel keeps it, Close closes it.
- E2E: closing a workspace with a running program in one session asks; one with idle shells does not.
- E2E: `mindal session close` / `workspace close` on a session with a running program close it
  without a question.
- Screenshots of the context menu (page-drawn) in `test-results/screenshots/`.

## Architecture

### Overview

Two independent parts that meet in the sidebar:

1. **Close confirmation** — every close from the window goes through two new window-only bridge
   methods (`app.closeSession`, `app.closeWorkspace`). They ask the core what runs in the
   session(s); when something runs, main shows a native question (like the quit question) and
   closes only on `Close`. The agent API (`session.close`, `workspace.close` through
   `core.dispatch` and the socket) is unchanged and never asks.
2. **Sidebar context menu** — `contextmenu` on a session or workspace row shows a menu of
   items described once in the renderer. Where the page draws the app menu (Windows, Linux, or
   `MINDAL_TEST_PAGE_MENU=1`) the page draws the popup; on macOS main pops up a native `Menu`.
   Either way the picked item's id comes back to the renderer, which runs it.

### What runs in a session (core, host-free)

`src/core/pty-backend.ts`
- `PtyProcess` gets an optional `foreground?(): Promise<string | null | undefined>`: the name of
  the program in the PTY's foreground other than the shell itself; `null` when the shell is in the
  foreground; `undefined` when this OS cannot tell.
- `NodePtyProcess.foreground()` on macOS/Linux runs one async `ps -A -o pid=,pgid=,tpgid=,comm=`
  (`execFile`, 2 s timeout, like `readProcessTable`): the shell's row gives `tpgid` (the
  terminal's foreground group); `tpgid <= 0` or `tpgid === pgid of the shell` → `null`; otherwise
  the name is the basename of `comm` of the group's leader (`pid === tpgid`), else of any row with
  `pgid === tpgid`, else `null`. A pure `foregroundOf(rows, shellPid)` parses/decides (unit-tested).
  `ps` failing → `undefined`. On Windows it returns `undefined` (ConPTY: no foreground group).
- Foreground, not "any child": shell helpers like powerlevel10k's `gitstatusd` stay children of
  zsh forever, and background jobs (`npm run dev &`) are not what a close would interrupt by
  surprise (as Terminal.app / iTerm2 decide).

`src/core/session-host.ts`
- The OSC 133 handler also tracks commands: `C` sets `commandRunning = true`; `D` and `A` clear
  it. Works for zsh, bash, fish and (after the change below) pwsh.
- `HostedSession.runningProgram(): Promise<string | null>` — `null` when nothing would be lost:
  - exited or not yet spawned → `null`;
  - otherwise `pty.foreground?.()`: a string → that name; `null` → `null`;
    `undefined` (Windows, `ps` failed, fake PTY without it) → `commandRunning ? '' : null`
    (`''` = a program runs, name unknown).
- Exec sessions are decided by the core (below), not here.

`src/core/shell-integration/pwsh/mindal.ps1`
- Adds `133;C` when a command line is accepted, as VS Code does: when PSReadLine is loaded, wrap
  `PSConsoleHostReadLine` so that it writes `ESC]133;C BEL` after the line is read and before it
  runs. Without PSReadLine no `C` is sent (then Windows never asks — recorded as a decision).

`src/core/core.ts`
- `core.runningPrograms(sessionIds): Promise<Map<SessionId, string>>` (not in `dispatch`, so not in
  the agent API): for each live session — exec mode with `state === 'running'` → `programName(exec)`
  (existing helper in `model.ts`); shell mode → `host.runningProgram(id)`; sessions with nothing
  running are left out. Runs the checks in parallel.

### Close flow (main, window-only)

`src/main/lifecycle.ts` (no Electron values) — pure texts, unit-tested:
- `closeSessionQuestion(session, program)` →
  `{ message: 'Close session "shell"?', detail: '"claude" is still running.' }`;
  unknown name → `detail: 'A program is still running.'`.
- `closeWorkspaceQuestion(workspace, running: {session, program}[])` →
  `message: 'Close workspace "main"?'`; one session → `detail: '"claude" is still running in
  session "agent".'`; several → `'Programs are still running in 2 sessions: "agent" (claude),
  "build" (npm).'` (unknown name → just the session name).

`src/main/bridge.ts`
- New option `confirmClose?: (question: {message, detail}, signal: AbortSignal) => Promise<boolean>` (absent → closes
  without asking, as tests of other features expect).
- New `invoke` cases:
  - `app.closeSession {session}`: resolve the session (not found → `not_found`, as today);
    `core.runningPrograms([id])`; if a program runs → `confirmClose(...)`; cancelled →
    `{closed: false}`; then `core.dispatch('session.close', {session})`, where a `not_found`
    (the session was closed or vanished while the question was open) counts as closed;
    → `{closed: true}`.
  - `app.closeWorkspace {workspace}`: same over the workspace's sessions, then
    `workspace.close`.
  - While a question is open for this window, a further `app.close*` request returns
    `{closed: false}` at once (no stacked dialogs; like `confirmingQuit`).
- The bridge stays Electron-free.

`src/main/ipc.ts` / `src/main/index.ts`
- `confirmClose` is Electron's `dialog.showMessageBox(window, {type: 'question', buttons:
  ['Close', 'Cancel'], defaultId: 0, cancelId: 1, message, detail})` → `response === 0`
  (a sheet on macOS).
- Enter picks `Close` (the default button, as VS Code's "terminate the running process?"
  makes Terminate the default); Esc and `Cancel` keep the session.
- While the question is open, a close of the same session/workspace by an agent aborts the
  dialog (`showMessageBox`'s `signal`, works for
  dialogs with a parent window): the bridge passes an `AbortSignal` to `confirmClose`, aborted on
  the model's `session.closed`/`workspace.closed` for a target of the question; the request then
  returns `{closed: true}` without dispatching.
- `MINDAL_TEST_AUTO_CONFIRM=1` answers `Close` without a dialog, as it skips the quit question
  (E2E default); the close-confirmation E2E launches with `MINDAL_TEST_AUTO_CONFIRM: ''` and
  replaces `dialog.showMessageBox` through `app.evaluate`, as `lifecycle.spec.ts` does.

`src/renderer/main.ts`
- `actions.closeSession(id)` / `actions.closeWorkspace(id)` call `app.closeSession` /
  `app.closeWorkspace` instead of `session.close` / `workspace.close`. The ×, the context menu,
  the shortcut, the app menu item and the page menu item all end here, so all of them ask.
  After a cancel the focus goes back where it was (the terminal for the shortcut).

### Context menu

Item ids and labels (renderer, `src/renderer/context-menu.ts`, no DOM):
- session: `session.rename` `Rename…`, `session.close` `Close Session`;
- workspace: `workspace.newSession` `New Session`, `workspace.rename` `Rename…`,
  `workspace.close` `Close Workspace`.
- Described as `PageMenuItem[]` (existing type in `src/preload/messages.ts`, accelerator `null`).
- `PopupModel` (no DOM, unit-tested): one list; `point(i)`, `activate(i)`, `key(key)` with
  ArrowUp/ArrowDown (skip separators/disabled, wrap), Home/End, Enter (run the active item),
  Escape (close) → `MenuAction` as `menu-model.ts` returns it.

Page-drawn popup: `src/renderer/popup-menu.ts` (DOM)
- `showPopupMenu(items, x, y, handlers: {run(id), closed()})`: a `div.context-menu[role=menu]`
  appended to `document.body`, rows styled like the page menu's (`.titlebar-menu-entry` styles
  shared through a common class), `position: fixed` at the mouse, clamped to the viewport on both
  axes. Focuses itself; closes on Escape, a press outside, window blur/resize, or a second
  right-click (which opens the new one). The title bar's `MenuView` is left as it is.
- Closing removes the popup and restores the focus to the element that had it **before** `run`
  is called, so an action that moves the focus (rename) keeps it.

Native popup (macOS): new bridge method `app.contextMenu {items, x, y}` → option
`popupMenu?(items, x, y): Promise<string | null>` implemented in `ipc.ts` with
`Menu.buildFromTemplate(items → {label, enabled, click: () => picked = id}).popup({window, x, y,
callback})`, resolving with the picked id (or `null`) in `callback`, i.e. after the menu has
closed. Refused (`invalid_params`) when the page draws menus, like `app.runMenuItem`.

How the renderer chooses: it already asks `app.menu` at start; `null` (main draws the menu)
→ native popups, a menu → page popups. So `MINDAL_TEST_PAGE_MENU=1` switches both.

`src/renderer/sidebar.ts`
- `contextmenu` on a workspace row and on a session row (not on the `+`/`×` buttons'
  own clicks): `preventDefault`, mark the row `.context-target` while the menu is open (outline,
  no change of selection), and call a new `SidebarActions.contextMenu(items, x, y): Promise<string | null>`.
- On the result: `session.rename`/`workspace.rename` → `startRename(kind, id)`;
  `session.close` → `actions.closeSession(id)`; `workspace.close` → `actions.closeWorkspace(id)`;
  `workspace.newSession` → `actions.newSession(id)`.
- Right-click does not select, does not start a rename, and a rename field being edited is left
  alone (no menu while `editing`).

`src/renderer/styles.css` — `.context-menu` (same look as `.titlebar-dropdown`) and
`.context-target`.

### Tests
- Unit: `foregroundOf` (ps rows), `HostedSession.runningProgram` with a fake PTY (foreground
  name / null / undefined + OSC 133 C/D), `core.runningPrograms` (exec running/exited, shell),
  `lifecycle.ts` question texts, bridge `app.closeSession`/`app.closeWorkspace` (no question when
  idle, cancel keeps, confirm closes, `not_found` while asking counts as closed, no stacked
  questions, CLI dispatch path unchanged), `PopupModel`, context-menu item lists.
- E2E (`tests/e2e/close-confirm.spec.ts`, new):
  - with `MINDAL_TEST_PAGE_MENU=1`: right-click session row → menu (screenshot) → `Rename…` starts
    the rename with focus in the field; `Close Session` on an idle shell closes without a question;
    right-click workspace row → menu (screenshot) → `New Session` adds one.
  - `sleep 100` (Windows: `Start-Sleep 100`) running: × / context menu / shortcut each ask
    (stubbed `dialog.showMessageBox` records `message`+`detail`); Cancel keeps, Close closes.
  - workspace with one running session asks; with idle shells it does not.
  - `mindal session close` / `workspace close` on a running session close without a question.
  - macOS without the page menu: the native path with `Menu.prototype.popup` stubbed in main
    (records labels, clicks an item).
- Existing E2E closes (`app.spec.ts` ×, `lock-status.spec.ts` Cmd+W) close idle shells: unchanged.

### Docs
`ARCHITECTURE.md` (close flow, context menu, foreground detection, pwsh `C` mark),
`AGENTS.md` (new modules in the layout, the plan link), `README.md` (a line next to the quit
question: when closing asks, and the right-click menu), the plan's `## Decisions`.

### Files
- Change: `src/core/pty-backend.ts`, `src/core/session-host.ts`, `src/core/core.ts`,
  `src/core/shell-integration/pwsh/mindal.ps1`, `src/main/bridge.ts`, `src/main/ipc.ts`,
  `src/main/index.ts`, `src/main/lifecycle.ts`, `src/renderer/main.ts`,
  `src/renderer/sidebar.ts`, `src/renderer/styles.css`, `ARCHITECTURE.md`, `AGENTS.md`,
  `README.md`.
- New: `src/renderer/context-menu.ts`, `src/renderer/popup-menu.ts`,
  `tests/e2e/close-confirm.spec.ts`, unit tests.

### Project's user
- PROJECT_USER: a developer using the Mindal desktop app (macOS, Windows, Linux) to run shells and
  Claude Code agents in sidebar sessions; agents driving Mindal through the `mindal` CLI are users
  too, and for them nothing changes.
- USER_FACING: yes

## Tasks

### Task 1: Tell what runs in a session (core)
- [x] `src/core/pty-backend.ts`: pure `foregroundOf(rows, shellPid)` over `ps -A -o pid=,pgid=,tpgid=,comm=` rows (name = basename of `comm` of the foreground group's leader, else of any member; `null` when the shell's group is in the foreground or `tpgid <= 0`); optional `PtyProcess.foreground?(): Promise<string | null | undefined>`; `NodePtyProcess.foreground()` runs `ps` asynchronously (`execFile`, 2 s timeout) on macOS/Linux, returns `undefined` on Windows and when `ps` fails
- [x] `src/core/session-host.ts`: the OSC 133 handler tracks `C` (command running) until the next `D` or `A`; `HostedSession.runningProgram(): Promise<string | null>` as the architecture says (exited/not spawned → `null`; `foreground()` string/null; `undefined` → `commandRunning ? '' : null`)
- [x] `src/core/core.ts`: `core.runningPrograms(ids): Promise<Map<SessionId, string>>`, not reachable through `dispatch` (exec running → `programName(exec)`; shell → `host.runningProgram`), checks in parallel
- [x] `src/core/shell-integration/pwsh/mindal.ps1`: `133;C` after a command line is read, by wrapping `PSConsoleHostReadLine` when PSReadLine is loaded (as VS Code does); unchanged behaviour without PSReadLine
- [x] Unit tests: `foregroundOf` (shell in front, program in front, leader gone, `tpgid` 0/-1, `comm` with a path and spaces), `runningProgram` with a fake PTY (string / null / undefined with and without `C`, `D` and `A` clearing it, exited), `runningPrograms` (exec running, exec exited, idle shell, busy shell)
- [x] Integration test with `NodePtyBackend` and `/bin/bash --noprofile --norc`: idle → `null`; `sleep 100` running → `'sleep'`
- [x] `ARCHITECTURE.md`: foreground detection, the `C` tracking, the pwsh `C` mark

### Task 2: Ask before closing a session or workspace with a running program (user-facing)
- [x] `src/main/lifecycle.ts`: `closeSessionQuestion` and `closeWorkspaceQuestion` (texts as in the architecture, unknown name variants), unit-tested
- [x] `src/main/bridge.ts`: option `confirmClose(question, signal)`; invoke cases `app.closeSession {session}` and `app.closeWorkspace {workspace}` → `{closed}`; no question when nothing runs; cancel keeps; `not_found` from the close counts as closed; the model's `session.closed`/`workspace.closed` for a target aborts the open question and the request returns `{closed: true}`; a second `app.close*` while a question is open returns `{closed: false}`; `session.close`/`workspace.close` through `dispatch` unchanged
- [x] `src/main/ipc.ts` / `src/main/index.ts`: `confirmClose` = `dialog.showMessageBox(window, {type: 'question', buttons: ['Close', 'Cancel'], defaultId: 0, cancelId: 1, message, detail, signal})` → `response === 0`; `MINDAL_TEST_AUTO_CONFIRM=1` answers Close without a dialog
- [x] `src/renderer/main.ts`: `actions.closeSession` / `actions.closeWorkspace` call `app.closeSession` / `app.closeWorkspace`; after a cancel the focus goes back where it was
- [x] Unit tests in `tests/unit/bridge.test.ts` for every case above (fake `confirmClose`, fake PTY with `foreground`)
- [x] E2E `tests/e2e/close-confirm.spec.ts` (launched with `MINDAL_TEST_AUTO_CONFIRM: ''`, `dialog.showMessageBox` stubbed through `app.evaluate`, recording `message` + `detail`): `sleep 100` (Windows: `Start-Sleep 100`) running → the × asks and the shortcut asks (Cancel keeps the session and its program; Close closes); an idle shell closes by × and by the shortcut without a question; a workspace with one running session asks, one with idle shells does not; `mindal session close` / `mindal workspace close` on a running session close without a question; an agent's `mindal session close` while the question is open (stub left pending) aborts it and the session is gone without an error bar
- [x] Existing E2E closes (`app.spec.ts`, `lock-status.spec.ts`) still pass unchanged
- [x] `ARCHITECTURE.md` (close flow), `README.md` (a line next to the quit question: when closing asks)

### Task 3: Right-click menu on sidebar rows (user-facing)
- [x] `src/renderer/context-menu.ts` (no DOM): the item lists (session: `Rename…`, `Close Session`; workspace: `New Session`, `Rename…`, `Close Workspace`) as `PageMenuItem[]`, and `PopupModel` (point, activate, ArrowUp/ArrowDown wrap and skip separators/disabled, Home/End, Enter, Escape → `MenuAction`), unit-tested
- [x] `src/renderer/popup-menu.ts` (DOM): `showPopupMenu(items, x, y, {run, closed})` — `div.context-menu[role=menu]` on `document.body`, fixed at the mouse and clamped to the viewport on both axes, rows like the page menu's, keyboard through `PopupModel`; closes on Escape, a press outside, window blur/resize, or a new right-click; restores the focus before calling `run`
- [x] Native popup: bridge method `app.contextMenu {items, x, y}` → option `popupMenu(items, x, y): Promise<string | null>` in `ipc.ts` (`Menu.buildFromTemplate(...).popup({window, x, y, callback})`, resolving with the picked id in `callback`); refused with `invalid_params` when the page draws menus; params validated
- [x] Renderer chooses page vs native from its `app.menu` answer (a menu → page, `null` → native), so `MINDAL_TEST_PAGE_MENU=1` switches both
- [x] `src/renderer/sidebar.ts`: `contextmenu` on workspace and session rows → `preventDefault`, `.context-target` outline while the menu is open, no selection change, no menu while a rename field is open; `SidebarActions.contextMenu(items, x, y)`; results run `startRename`, `closeSession`, `closeWorkspace`, `newSession`
- [x] `src/renderer/styles.css`: `.context-menu` (same look as `.titlebar-dropdown`), `.context-target`
- [x] Unit tests: bridge `app.contextMenu` (refused when the page draws menus, invalid params, picked id passed through)
- [x] E2E in `tests/e2e/close-confirm.spec.ts` with `MINDAL_TEST_PAGE_MENU=1`: right-click a session row → menu with `Rename…`/`Close Session`, screenshot `context-menu-session.png`; `Rename…` starts the inline rename with the focus in the field, Enter saves; `Close Session` on an idle shell closes without a question; `Close Session` on a session running `sleep 100` asks (Cancel keeps, Close closes); right-click a workspace row → menu (screenshot `context-menu-workspace.png`) → `New Session` adds a session, `Close Workspace` closes; Escape and a press outside close the menu; right-click leaves the selection unchanged
- [x] E2E on macOS without the page menu: `Menu.prototype.popup` stubbed in main records the labels and clicks `Close Session`; the session closes
- [x] `ARCHITECTURE.md` (context menu), `AGENTS.md` (new modules in the source layout, the plan link in the plan list), `README.md` (the right-click menu)

### Task 4: Verify everything
- [x] `npm run typecheck`, `npm test`, `npm run test:e2e` pass; look at the screenshots in `test-results/screenshots/` (context menus, the sidebar unchanged otherwise)
- [x] `bash -n` on the bash script unchanged; the pwsh script parses (`pwsh -NoProfile -Command` parse check if `pwsh` is installed, else record that it is checked by the Windows CI job)

## Decisions

- A shell runs a program when the PTY's foreground process group is not the shell's (macOS/Linux, one async `ps`); not "any child process" (powerlevel10k's `gitstatusd` lives under zsh) and background jobs do not count, as Terminal.app/iTerm2 decide. Proposed by: architect. Why: an idle zsh with helpers would always ask.
- The shown name comes from `ps`'s `comm` (argv[0] or a process title on macOS, the kernel's 15-character name on Linux): the first word's basename unless it is an existing path. Proposed by: review. Why: titles such as `npm start` or `node ./server/index.js` would otherwise show wrongly.
- Windows: pwsh's integration gets an OSC 133 `C` mark through a `PSConsoleHostReadLine` wrapper (as VS Code does); a shell runs a program between `C` and the next `D`/`A`; the name is unknown there (`A program is still running.`). Without PSReadLine, or in cmd.exe, Windows never asks. Proposed by: architect. Why: ConPTY has no foreground group and node-pty reports only the shell's name.
- The name shown is the foreground process's name (`comm` basename; an npm-installed tool may show as `node`); an exec session shows its program's name (`programName`). Proposed by: user agent. Why: the spec said "what runs" without a source.
- The question is a native message box from main (like the quit question): buttons Close/Cancel, Close is the default (as VS Code's terminate question), Esc cancels; a sheet on macOS. Proposed by: main session. Why: same look as the quit question; stubbable in E2E through `app.evaluate`.
- `MINDAL_TEST_AUTO_CONFIRM=1` also answers the close question with Close; the close-confirmation E2E unsets it and stubs `dialog.showMessageBox`. Proposed by: main session. Why: the variable means "skip confirmations" for E2E; existing tests keep working.
- Right-click does not select a row; it outlines it while the menu is open. Proposed by: user agent. Why: as VS Code's explorer; the shown terminal must not switch.
- An agent closing the target while the question is open aborts the question (`showMessageBox`'s `signal`); a `not_found` from a close counts as closed. Proposed by: user agent. Why: a question about a gone session makes no sense, and an error would confuse.
- `MINDAL_TEST_PAGE_MENU=1` makes the page draw the context menu on macOS too. Proposed by: architect. Why: Playwright cannot drive native menus; the page-drawn screenshots and the menu E2E must run on macOS.
- Declined: deciding "idle" from OSC 133 marks without `ps` (to keep closes of idle shells instant). Proposed by: user agent. Why: `ps -A` takes ~20 ms here (measured), and the marks are not reliable for "idle": bash sends no `C`/`D` for a compound-only line such as `( sleep 100 )`, and a remote shell over `ssh` with its own integration sends `A` marks that would clear the flag while `ssh` runs.
- While a close question is open, only another close that would ask is refused (`{closed: false}`); an idle session still closes at once. A target closed by an agent while its programs are being checked closes without a question. After a cancel the renderer refocuses the element that had the focus, else the terminal. Proposed by: implementer. Why: no stacked dialogs without blocking closes that need no question.
- A close question for a hidden or minimized window first shows the window, then asks as a sheet on it. Proposed by: review. Why: on macOS ⌘W reaches the app menu while the window is hidden; a sheet on a hidden window would hang unseen.
- After Close is confirmed for a workspace, its running programs are checked again; a program the question did not name asks again with the new list. Proposed by: review. Why: an agent may add a session or start a program while the question is open.
- A right-click on a sidebar row does not move the keyboard focus (the right button's `mousedown` is cancelled): the terminal keeps it while the menu is open and gets it back when the menu closes. The page popup and the title bar's list share their look through common classes (`.menu-list`, `.menu-entry`, `.menu-label`, `.menu-separator`). Proposed by: implementer. Why: a Cancel or an Escape must leave the user typing where they were, as after the Close Session shortcut.
- Not done: a keyboard way to open the sidebar context menu (Shift+F10 / the Menu key). Proposed by: user agent. Why: beyond the task.
- Not done: a shell replaced by `exec claude` / `exec ssh host` is the foreground group leader itself, so it looks idle and closes without asking. Proposed by: user agent, architect. Why: beyond the task.
- Not done: the PowerShell script change was not parsed locally (no pwsh on the dev Mac); the Windows CI job runs it. Proposed by: coder. Why: no pwsh here.
- Superseded by `2026-12-10-confirm-workspace-close.md`: closing a workspace from the window now always asks, also when it is empty or nothing runs in it (`closeWorkspaceQuestion` then says `The workspace has no sessions.`, `Its session will be closed.` or `Its N sessions will be closed.`); a session still asks only while a program runs, and the CLI never asks. Proposed by: user. Why: a mis-click on a workspace's `×` must not remove it.
