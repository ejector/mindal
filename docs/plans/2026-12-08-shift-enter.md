# Shift+Enter for a new line in Claude Code

## Specification

### Goal
Shift+Enter in a session inserts a new line in Claude Code's prompt instead of sending the message.

### Requirements
- Shift+Enter (Shift only, no Ctrl/Alt/Meta) in a session's terminal sends `ESC CR` (`\x1b\r`) to
  the program instead of `\r`, on every OS: the bytes Claude Code's `/terminal-setup` binds to
  Shift+Enter in VS Code (`workbench.action.terminal.sendSequence` with `"\u001b\r"`).
- Enter, Ctrl+Enter, Alt+Enter, Cmd+Enter and Enter with several modifiers are unchanged
  (xterm.js handles them as before).
- In a session locked by an agent, only Enter unlocks: Shift+Enter does not unlock the session,
  is not sent, and flashes the lock line, like any other key.

### Out of scope
- The kitty keyboard protocol / CSI u (xterm.js 6.0.0 does not support it).
- A setting to turn the mapping off or to choose other bytes.
- Option-as-Meta on macOS.

### Acceptance criteria
- Unit test: the key mapping turns Shift+Enter (keydown and keypress) into `\x1b\r`, and leaves
  Enter alone and Enter with Ctrl, Alt, Meta or Shift plus another modifier to xterm.js.
- E2E: Shift+Enter in a session delivers `\x1b\r` to the program (a raw-mode `cat -v` shows
  `^[^M`), Enter still delivers `\r` (`^M`).
- E2E: in a locked session Shift+Enter keeps it locked, flashes the lock line and reaches no
  program; Enter still unlocks it.
- In a real Claude Code session in Mindal, Shift+Enter adds a line to the prompt: a manual check
  for the user (it needs their Claude Code login, which tests never touch).

## Architecture

### Components and data flow
Today: a key → xterm.js custom key handler (`attachCustomKeyEventHandler` in
`src/renderer/terminal-view.ts`, which only lets the app's shortcuts through) → xterm.js turns
Shift+Enter into `\r` → `onData` → `TerminalView.input()` → IPC `session.input` → main's
`Bridge.input()` (drops input to a locked session; `\r` = `UNLOCK_KEY` unlocks it) → PTY.

Change, in the renderer only:
1. `src/renderer/shortcuts.ts` (DOM-free, unit-tested) gets
   `export const SHIFT_ENTER_INPUT = '\x1b\r'` and
   `export function keyInput(event: KeyLike & { type: string; isComposing?: boolean; keyCode?: number }): string | null`:
   returns `SHIFT_ENTER_INPUT` for a `keydown` or `keypress` with `key === 'Enter'`, `shiftKey`
   and no `ctrlKey`/`altKey`/`metaKey`, while no IME is composing (`isComposing` false and
   `keyCode !== 229`); null otherwise (keyup included: xterm.js sends nothing on keyup). Its doc comment says why: Claude Code reads ESC CR as "new line", the bytes its
   `/terminal-setup` makes VS Code send for Shift+Enter; xterm.js 6 has no kitty keyboard protocol.
   (NumpadEnter also has `key === 'Enter'` and counts.)
2. `terminal-view.ts`'s custom key handler: first the app-shortcut check as now; then
   `const data = keyInput(event)`; when not null: on `keydown` call
   `event.preventDefault()` (no keypress, no line break in xterm.js's hidden textarea) and
   `this.terminal.input(data, true)` (xterm.js's public API: fires
   `onData` as user input, so it scrolls to the bottom and clears the selection like a typed
   key, and reaches `TerminalView.input()` and the lock-line flash unchanged); on keydown and keypress
   return false, so xterm.js sends no `\r` on keydown or on a keypress (from `charCode` 13).
   One `attachCustomKeyEventHandler` call holds both checks (a second call replaces the first).
3. Main is unchanged: `\x1b\r` is not `UNLOCK_KEY`, so a locked session drops it and stays
   locked, and `flashesLockLine('\x1b\r')` is true, so the line flashes.

### Files
- `src/renderer/shortcuts.ts`: `SHIFT_ENTER_INPUT`, `keyInput()`.
- `src/renderer/terminal-view.ts`: the handler.
- `tests/unit/shortcuts.test.ts`: `keyInput` cases; `flashesLockLine(SHIFT_ENTER_INPUT)` is true.
- `tests/e2e/app.spec.ts` (or a fitting spec): Shift+Enter / Enter bytes through
  `stty raw -echo; cat -v`.
- `tests/e2e/lock-status.spec.ts`: Shift+Enter in a locked session.
- `ARCHITECTURE.md`: the Shortcuts paragraph (Shift+Enter → ESC CR), the renderer row
  (`shortcuts.ts` key input), the E2E test list; `README.md`: a Shift+Enter line in the keyboard shortcuts section; `AGENTS.md` only if its layout text changes.
- `docs/plans/2026-12-07-mindal-v1.md` is not touched; the decisions live in this plan's file
  (`docs/plans/2026-12-08-shift-enter.md`), linked from `AGENTS.md`'s plan list.

### Project's user
- PROJECT_USER: a person using the Mindal desktop app (Electron terminal) to run Claude Code and other programs in sessions, on macOS, Linux or Windows
- USER_FACING: yes

## Tasks

### Task 1: Shift+Enter sends ESC CR (user-facing)
- [x] Add `SHIFT_ENTER_INPUT` and `keyInput()` to `src/renderer/shortcuts.ts` with a doc comment saying why ESC CR
- [x] Use it in `terminal-view.ts`'s one custom key handler (after the app-shortcut check): on keydown `preventDefault()` and `terminal.input(data, true)`; return false on keydown and keypress of Shift+Enter
- [x] Unit tests in `tests/unit/shortcuts.test.ts`: Shift+Enter keydown and keypress → `\x1b\r`, keyup → null; NumpadEnter with Shift (`key` `Enter`) → `\x1b\r`; Enter, Ctrl+Enter, Alt+Enter, Meta+Enter, Ctrl+Shift+Enter, Alt+Shift+Enter, Meta+Shift+Enter, composing Shift+Enter (`isComposing`, `keyCode` 229), Shift+A → null; `flashesLockLine(SHIFT_ENTER_INPUT)` is true
- [x] E2E: in a session run `stty raw -echo; cat -v`, press Shift+Enter → the terminal shows `^[^M`; press Enter → `^M` follows (and no extra `^M` from Shift+Enter); skip on Windows (no `stty`/`cat`)
- [x] E2E in `tests/e2e/lock-status.spec.ts`: an agent-created (locked) session where the agent started `stty raw -echo; cat -v` through the CLI (`mindal session write`), so leaked bytes would show; with the lock line not flashing (wait for `not.toHaveClass(/flash/)` or use a fresh session) press Shift+Enter → still locked and the line gets `flash`; Enter unlocks; type a marker `x` → the screen shows `x` and no `^[` or `^M` (skip on Windows where `stty`/`cat` are missing, as the E2E rules say)
- [x] Add a link to `docs/plans/2026-12-08-shift-enter.md` in `AGENTS.md`'s plan list
- [x] Update `ARCHITECTURE.md` (Shortcuts paragraph, renderer row, E2E list) and add a line to README's keyboard shortcuts section: Shift+Enter sends `ESC CR` (a new line in Claude Code's prompt; in a shell it no longer runs the command)
- [x] `npm run typecheck`, `npm test`, `npm run test:e2e` pass; look at the screenshots

## Decisions

- Shift+Enter sends `ESC CR` (`\x1b\r`), not `\n`. Proposed by: user. Why: these are the bytes Claude Code's `/terminal-setup` binds to Shift+Enter in VS Code (checked in Claude Code 2.1.339), and Claude Code reads them as a new line; xterm.js 6.0.0 has no kitty keyboard protocol, through which Ghostty, Kitty and iTerm2 report Shift+Enter.
- Only Enter unlocks a locked session; Shift+Enter there is dropped and flashes the lock line. Proposed by: user. Why: the lock line says "Press Enter to unlock".
- In a shell Shift+Enter no longer runs the command: zsh inserts a line break, macOS bash 3.2 beeps, GNU readline binds `M-C-m` to vi editing mode; vim leaves insert mode. Proposed by: architect. Why: a known consequence of the task's "on every OS" requirement, as in VS Code after Claude Code's `/terminal-setup` (Mindal's Alt+Enter off macOS already sends these bytes); the README says so.
- The mapping leaves Shift+Enter to xterm.js while an IME composes (`isComposing` or `keyCode` 229), sends on keydown only through `terminal.input(data, true)`, and cancels keydown and keypress. Proposed by: architect. Why: an IME commits with Shift+Enter; a keypress let through would send `\r` too; the `onData` path scrolls to the bottom and keeps the lock rule.
- The locked-session E2E runs `stty raw -echo; cat -v` in the locked session and waits for the lock line to stop flashing before Shift+Enter. Proposed by: architect. Why: bash prints nothing for `ESC CR`, and a flash left from an earlier key would hide a missing one.
- README's keyboard shortcuts section gets a Shift+Enter line. Proposed by: user agent. Why: the user would not know why Shift+Enter acts differently in a shell.
- The work runs in a separate worktree on branch `shift-enter` from `origin/mindal-v1` (the PR base), not on `fix/output-latency`. Proposed by: main session. Why: another session was merging `origin/mindal-v1` into `fix/output-latency` in the main checkout, with a conflict in `ARCHITECTURE.md`.
- The check with a real Claude Code session in Mindal was done by the user on 2026-12-08 (this branch's build, a separate data folder): Shift+Enter adds a line to the prompt. Proposed by: user. Why: it needs the user's Claude Code login, which tests never touch.
