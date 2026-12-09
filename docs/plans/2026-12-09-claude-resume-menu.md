# Resume recent Claude sessions from the sidebar's context menu

## Specification

### Goal
Right-clicking a workspace or a session in the sidebar shows the recent Claude Code sessions of that folder in a submenu, and clicking one opens it.

### Requirements
- In the workspace's and the session's context menu, after a separator: a submenu `Claude Sessions ▸` (later: up to 200 rows, a first item `New`, always shown; see `2026-12-09-claude-menu-new.md`) with up to 30 rows `Name · 2h ago`, newest first. Name = the Claude session's custom title (`/rename`), then Claude's own `agent-name`, then `ai-title`, else the first user message, truncated. No sessions: no submenu (superseded by `2026-12-09-claude-menu-new.md`: the submenu is always shown, holding at least `New`).
- Sessions are read from `<CLAUDE_CONFIG_DIR or ~/.claude>/projects/<encoded folder>/*.jsonl`, where the folder is the workspace's cwd (the session's cwd for a session's menu).
- Long list: the native menu (macOS) scrolls by itself; the page-drawn menu limits the submenu's height (about 10 rows) and scrolls by wheel and arrow keys.
- Click from a workspace's menu: a new session opens in the workspace and `claude --resume <id>` is typed into it and run.
- Click from a session's menu: check what runs in it, as the close confirmation does. Something runs: open a new session in the same workspace (with the clicked session's cwd) and run `claude --resume <id>` in it. Idle shell: run it in that same shell.
- Already open: if that Claude session already runs in some Mindal session, the click switches to it. The Claude session id is remembered per Mindal session from the status line JSON that `mindal bar report` receives; it lives as long as the Mindal session and is not saved to disk.
- The agent API and CLI do not change.

### Out of scope
Search in the list; sessions of other projects; a setting for the row count; previewing a session; remembering the id where `bar report` is not set up; submenus for other agents (they come later, beside this one).

### Acceptance criteria
- Unit tests for parsing the session files: title, first message, truncation, order, limit 30, broken and empty files.
- Unit tests for remembering the id from `bar report`.
- E2E: right-click on a workspace with prepared Claude files, open the submenu: the rows show; a click opens a new session with `claude --resume <id>` running.
- E2E: from a session's menu with an idle shell the command runs in it; with a running program a new session opens.
- E2E: for an already open Claude session the click switches to it.
- A screenshot of the open submenu in `test-results/screenshots/`.
- Tests never touch the real `~/.claude` (`CLAUDE_CONFIG_DIR` in a temp folder).

## Architecture

### Overview
Three parts that meet in the sidebar's context menu:

1. **Reading Claude's session files** (`src/core/claude-sessions.ts`, host-free, plain Node): the
   recent Claude Code sessions of a folder.
2. **Remembering which Claude session runs where** (Model): `bar report` hands the Claude session
   id from the status line JSON to the Model, which keeps it per Mindal session.
3. **Menu and resume** (bridge, renderer): the menu gets a dynamic block; a click runs
   `app.resumeClaude` in main.

### Reading the files (`src/core/claude-sessions.ts`)
- `claudeProjectDir(configDir, cwd)`: `<configDir>/projects/<cwd with every non-alphanumeric
  character replaced by "-">` (Claude Code's own rule: `.`, `_`, spaces, Windows `:` and `\`
  too). The cwd is `fs.realpath`-ed first (macOS `/tmp` → `/private/tmp`); when that fails the
  plain cwd is used. `configDir` = `CLAUDE_CONFIG_DIR` of the login-shell environment, or `<home>/.claude`; `startCore` takes it
  as the option `claudeConfigDir` (tests pass a temp folder).
- `listClaudeSessions(dir)`: async, at most 30 rows (`CLAUDE_SESSION_LIMIT`). Lists `*.jsonl` (name must be a UUID:
  `/^[0-9a-f]{8}-…-[0-9a-f]{12}$/i`; other names are ignored), sorts by file mtime, newest first,
  and reads files newest first until 30 rows with a usable title are found, and at most 100 files (a folder can hold hundreds; files without a title or first message are skipped before the cap). Each file is streamed line by line,
  async (the last `custom-title` line wins, so the head is not enough), and cached by
  `path + mtimeMs + size`. A missing or unreadable folder or file gives no rows, never an error.
- `parseClaudeSession(text)` (pure, unit-tested) → `{ title, firstPrompt }`. Title priority:
  last `custom-title` (`customTitle`), then last `agent-name` (`agentName`), then last
  `ai-title` (`aiTitle`), then the first real user message. Real = `type: "user"`, not `isMeta`,
  not `isSidechain`, content a string or the first text block of an array, not starting with `<`
  (command wrappers, `<local-command-caveat>`, tool results are arrays of `tool_result`).
  The title is trimmed, whitespace collapsed, cut to 60 characters with `…`. Broken JSON lines
  are skipped; a file without a title and without a first message gives no row.
- Update (matches `claude --resume`): the title falls back to the last `last-prompt` entry before the first user message, and rows are sorted and aged by the file's last in-file `timestamp` (capped at the file's mtime), not by the mtime. Files are still read by mtime, newest first; reading stops once 200 rows are found and the next file's mtime is not after the 200th row's time (limits: see `2026-12-09-claude-menu-new.md`). `parseClaudeSession` returns `{ title, firstPrompt, lastPrompt, activity }`.
- Rows: `{ id, title, mtime }` (`ClaudeSessionRow` in `src/core/types.ts`).
- `Core.claudeSessions(cwd)` wraps it with the core's `claudeConfigDir`.

### Remembering the id (Model)
- `Model.claudeSessions: Map<SessionId, string>`, like `barMemos`: not saved, not in the wire
  shape or events, removed when the session closes or its process exits. It has no relation to
  `memo`, so `bar clear` / `bar set` / an empty render never drop it.
- `session.setBar` gets one more optional, internal param, `claudeSession` (a UUID string: sets;
  absent: leaves as is; anything else is ignored; it is not in `skill.md` or the CLI help). `mindal bar report` sends `statusLine.session_id` with it on every report, also when
  the template renders no items. CLI options and `--json` output do not change.
- `Model.findClaudeSessions(claudeId)`: every Mindal session that
  holds this Claude id, the most recently reported last; the bridge counts as open the most recent one that still runs a program.
- Stale ids: a Claude session counts as open in a Mindal session only while something runs
  there (`core.runningPrograms` has the session). After the user quits Claude the shell is idle,
  so the click resumes it instead of switching to a plain shell. No hook changes. Known gap: after
  Claude quits and another program starts in that session, the click switches to it (rare, not done).

### Menu and resume (main + renderer)
- Wire: `app.claudeSessions {workspace?|session?}` → `{ rows: [{ id, title, mtime, open: SessionId | null }] }`
  (`open` = the Mindal session that runs it now). It reads the cwd from the workspace, or from the session (the workspace's when the session's is empty). Window-only (handled in `bridge.ts`, not in `core.dispatch`).
- `app.resumeClaude {claude, workspace?|session?}` → `{ session: SessionId }`. Order of checks:
  1. the Claude id must be a UUID (it is typed into a shell);
  2. already open (`findClaudeSessions` and still running there) → `{ session }` of that one,
     nothing typed;
  3. target is a workspace → `createSession({workspace})`, then type;
  4. target is a session: `runningPrograms([session])`: nothing runs → type into it; something
     runs → `createSession({workspace, cwd: that session's cwd})`, then type.
  The call returns `{ session }` as soon as the target is chosen or created (the window selects it); the typing runs in the background (errors are logged): wait until the session is ready, clear the line, then write and press Enter. On Windows PowerShell the clearing Esc goes alone and the text follows after 50 ms.
  Typing = `session.write` of `claude --resume <uuid>` + Enter through the core, with the same
  wait-for-prompt behaviour the CLI's `session write` has. A new session is created by the user
  (owner `user`, input unlocked).
- Menus get submenus. `PageMenuItem` (`src/preload/messages.ts`) gets a third kind,
  `{ kind: 'submenu', label, enabled, items: PageMenuItem[] }` (one level: a submenu's items are
  items and separators). `menuItems()` in `bridge.ts` checks it (items per submenu at most 64, no
  nested submenu). Native (macOS): `popupMenu` in main builds an Electron `submenu` from it, and
  the OS scrolls and positions it. Page-drawn (Windows, Linux, `MINDAL_TEST_PAGE_MENU=1`):
  `menu-list.ts` draws a submenu row with a `▸`; the submenu opens beside it on pointer hover (short
  delay), Enter or Right arrow, closes on Left arrow, Escape (closes the submenu first, then the
  menu) or leaving it; it flips to the left edge of the parent when it does not fit on the right,
  and has the max height of about 10 rows with wheel scroll and the active item scrolled into
  view. `PopupModel` (`context-menu.ts`) holds the open submenu and its active item; its key logic
  skips disabled items and separators in both lists. Item ids stay flat strings, so
  `PopupModel.activate` and the native click return `claude:<uuid>` as before.
- Renderer (`context-menu.ts`): `claudeSubmenu(rows, now)` → a separator and one submenu item
  `Claude Sessions` whose items are one per row (`id: "claude:<uuid>"`, label
  `title · 2h ago` with a pure `ago(now, mtime)`). Empty rows → no submenu. Other agents will get
  their own submenu beside it later (their own reader and item prefix); nothing generic is built
  for that now. `sidebar.ts` asks `app.claudeSessions` before it shows the menu (an error or no
  answer within about 1.5 s shows the menu without the submenu) and, on a `claude:` item, calls
  `actions.resumeClaude(target, id)`; the result selects the session and focuses the terminal,
  like `newSession`.
- A menu opened before an agent closed its target: the existing "item gone" guard in
  `openContextMenu` stays; `resumeClaude` rejects with a MindalError, which the renderer ignores.

### Files
New: `src/core/claude-sessions.ts`, `tests/unit/claude-sessions.test.ts`,
`tests/e2e/claude-resume.spec.ts`, the plan. Changed: `src/core/types.ts`, `src/core/model.ts`,
`src/core/core.ts`, `src/cli/main.ts` (`bar report`), `src/main/bridge.ts`,
`src/renderer/context-menu.ts`, `sidebar.ts`, `main.ts`, `popup-menu.ts`, `styles.css`,
`src/preload/api.d.ts` (the method names), `ARCHITECTURE.md`, `AGENTS.md`, their tests.

### Project's user
A person using the Mindal desktop app, mostly running Claude Code in it. User-facing: yes.

## Tasks

### Task 1: Read Claude's session files
- [x] `src/core/types.ts`: `ClaudeSessionRow { id, title, mtime }`, `ClaudeSessionOffer extends ClaudeSessionRow { open: SessionId | null }`
- [x] `src/core/claude-sessions.ts`: `claudeProjectDir`, `parseClaudeSession` (title priority custom-title, agent-name, ai-title, first real user message; 60-char cut), `listClaudeSessions` (UUID names only, newest first by mtime, until 30 rows with a title, at most 100 files, cache by path+mtime+size, errors give no rows)
- [x] `startCore` option `claudeConfigDir` (default `CLAUDE_CONFIG_DIR` of the login-shell environment, or `<home>/.claude`) and `Core.claudeSessions(cwd)`
- [x] Unit tests (temp `CLAUDE_CONFIG_DIR`, folders with `.`/`_`, a realpath-resolved temp folder): title priority, first-message rules (meta, wrappers, tool results, array content), truncation, order, limit 30, skipping untitled files before the cap, broken/empty files, non-UUID names, missing folder, cache

### Task 2: Remember the Claude session id
- [x] `Model`: `claudeSessions` map (not saved, not in events); `session.setBar` takes optional `claudeSession` (UUID only, else ignored); kept when `memo` or items are cleared; removed on close and exit; `findClaudeSessions(claudeId)`
- [x] `mindal bar report` sends `statusLine.session_id` with every report (also when the template renders no items)
- [x] Unit and integration tests (`bar report` through the bundled CLI with `claudeEnv()`): id stored, survives `bar clear`/`bar set`, dropped on close/exit, invalid id ignored; the CLI help and `skill.md` do not mention the param

### Task 3: Resume in main
- [x] `bridge.ts`: `app.claudeSessions {workspace?|session?}` → rows with `open` (Mindal session that runs it now: id remembered and `runningPrograms` has it); cwd from the session, else its workspace
- [x] `bridge.ts`: `app.resumeClaude {claude, workspace?|session?}` → `{ session }`; order: UUID check, already open (switch, type nothing), workspace target (new session, type), session target (idle: clear its line first (see Decisions), then type into it; running: new session with that session's cwd, type); typing = `claude --resume <uuid>` + Enter through the core's `session.write`, which waits for the shell to be ready (check how the CLI's `session write` does it; a new session's first command must not be lost or mangled)
- [x] Unit tests over `startCore` with a fake `PtyBackend` (`tests/unit/bridge.test.ts` style): every branch of the order above, invalid id rejected, target closed meanwhile rejected

### Task 4: Submenus in the context menus
- [x] `src/preload/messages.ts`: `PageMenuItem` gets `{ kind: 'submenu', label, enabled, items }`; `menuItems()` in `bridge.ts` checks it (one level, at most 64 items each); `popupMenu` in main builds a native `submenu`; unit tests (the check, the native template over plain data)
- [x] `menu-model.ts`: a `navigable(item)` rule (an enabled item or an enabled submenu) used by `stepItem`; `runnable()` stays for items only. Left and Right are handled only in `PopupModel`, never in `menu-model.ts` (there they switch the title bar's top-level menus). Unit tests that the title bar's `MenuModel` keys and `pageMenu()` output are unchanged, and `npm run typecheck` stays clean with the new union member
- [x] `menu-list.ts` / `popup-menu.ts` / `context-menu.ts` / `styles.css`: the page-drawn menu draws a submenu row (`▸`); Enter or Right on it opens the submenu (`PopupModel.activate` returns "open submenu", never `run`) with the first row active; hovering the row opens it after a short delay with no row active; the pointer inside the submenu counts as inside the parent row; it closes on Left arrow or Escape (submenu first), or after the short delay when the pointer is on another enabled parent row or outside both; while it is open the arrow keys move within it and Left returns to the parent row. The submenu flips to the parent's left side when it does not fit, its top is clamped to stay inside the window (so is the parent's), and it has a max height of about 10 rows with wheel scroll and the active item scrolled into view. `PopupModel` holds the open submenu and its active item, skipping disabled items and separators (unit tests of its keys and state, including these rules)

### Task 5: The Claude sessions submenu (user-facing)
- [x] `context-menu.ts`: pure `ago(now, mtime)` (`just now`, `5m ago`, `2h ago`, `3d ago`, then a date) and `claudeSubmenu(rows, now)` (separator, then a submenu `Claude Sessions` with items `claude:<uuid>` labelled `title · 2h ago`; no rows: nothing; superseded by `2026-12-09-claude-menu-new.md`: the submenu always exists with `New`); unit tests
- [x] `sidebar.ts` / `main.ts`: ask `app.claudeSessions` before showing the menu (a failure or no answer within about 1.5 s: menu without the submenu), run `claude:` items through `app.resumeClaude`, select the returned session and focus the terminal

### Task 6: E2E and screenshot
- [x] `tests/e2e/claude-resume.spec.ts` (`MINDAL_TEST_PAGE_MENU=1`, temp `CLAUDE_CONFIG_DIR` with prepared `.jsonl` files, `claude` replaced by a harmless shell function or a fake script on PATH): the submenu opens by keys (Right opens, Left closes) and by hover with a wait, a diagonal pointer move from the row into the submenu keeps it open, and it shows the rows; a workspace click opens a new session and the command runs (the fake `claude` prints a marker that the test waits for); a session click with an idle shell types into it; with a running program (`sleep`) a new session opens; an already-open Claude session (id reported through `mindal bar report` with `claudeEnv()` and a running program) is switched to; no history: no block
- [x] A screenshot of the open submenu in `test-results/screenshots/`

### Task 7: Documentation
- [x] `README.md` (the context-menu line; it says plainly that switching to an open session works for the id Claude is running under now, and that a resumed conversation may get a new id) and `src/cli/skill.md` (a line only if it describes the sidebar menu), `ARCHITECTURE.md` (module, data flow, wire methods, the id memory) and `AGENTS.md` (source layout, tests) updated
- [x] Run `npm run typecheck`, `npm test`, `npm run test:e2e` and look at the screenshots

## Decisions

- The Claude sessions go into a submenu `Claude Sessions ▸`, not inline in the menu: other agents will get their own submenus beside it later. Proposed by: user. Why: keeps the menu short and leaves room for other agents.
- Row titles: custom-title, then agent-name, then ai-title, then the last prompt, then the first user message (the spec said custom title, else first message; the last prompt was added because `claude --resume` shows it for untitled sessions, and rows are ordered by the last in-file timestamp, as `--resume` does). Proposed by: main session, confirmed by the user. Why: real session files nearly always carry an `ai-title`, which is what Claude's own `--resume` list shows.
- The id of a Claude session is kept in its own Model map and passed by `bar report` as an internal optional `session.setBar` param (`claudeSession`, UUID-validated, undocumented in the CLI help and `skill.md`). Proposed by: architect. Why: `memo` is wiped by `bar clear` / empty renders; the agent API stays as documented.
- A Claude session counts as open only while a program runs in the Mindal session that reported it. Proposed by: architect. Why: no stale matches after the user quits Claude, with no hook changes.
- Work happens in the worktree `.claude/worktrees/claude-resume-menu` on branch `worktree-claude-resume-menu`, based on `mindal-v1`. Proposed by: user. Why: keeps the main checkout untouched.
- Not done: clearing the remembered id when Claude quits and another program starts in that session (the click then switches to that session). Proposed by: architect. Why: rare.
- An idle shell gets its line cleared before `claude --resume <uuid>` is typed (Ctrl+E then Ctrl+U for bash, zsh and fish in their default emacs mode: both are single control bytes, unlike the End key's `ESC [ F`, which a vi-mode shell would run as commands; a shell in vi mode is not handled; Esc for PowerShell on Windows only (PSReadLine's Windows edit mode), Ctrl+E then Ctrl+U for PowerShell elsewhere (its Emacs mode treats Esc as a meta prefix that would swallow the next character); a shell where neither is known gets nothing sent first). Text already typed on that line is lost. Proposed by: user agent, chosen by the user. Why: unsent text cannot be detected, and appending to it would run garbage; recreating the session would lose its history and variables.
- Not done: detecting unsent text on the shell line (it is cleared instead, see above). Proposed by: user agent. Why: not detectable.
- Not done: remembering the id where `mindal setup claude` is not installed (a duplicate resume is possible there). Proposed by: spec. Why: out of scope; the README says so.
- Not done: an automated test of the native macOS submenu with real Electron menus. Proposed by: architect. Why: cannot be automated on macOS; checked on plain data and with `Menu.prototype.popup` replaced.
- `AGENTS.md` and `ARCHITECTURE.md` are updated once, in Task 7, not per task. Proposed by: main session (declining a review finding). Why: the plan keeps all documentation in one task; the branch is merged as a whole.
- Long project folder names: Claude Code is assumed to cut an encoded name over 200 characters to 200 plus a hash suffix (unverified); the folder is found by that 200-character prefix (the first match in sorted order).
- Not done: an incremental cache of a growing session file (byte offset and parse state); the running session is re-read on each menu open. Proposed by: review. Why: reading is bounded to 500 files (raised from 100 in `2026-12-09-claude-menu-new.md`) and streamed, and the complexity is still not worth it for v1.
- Not done: choosing between several project folders that share the 200-character prefix by their `cwd` field. Proposed by: review. Why: needs paths over 200 characters, and the truncation rule itself is unverified.
- A session whose input is locked (owned by an agent) counts as busy for the resume click: a new session opens beside it, the lock is never overridden. Proposed by: review, decided by the main session. Why: the user must be able to type into the Claude they resume, and the agent's lock is not ours to lift.
- Not done: guarding against resuming the same Claude session twice in quick succession (the id is known to Mindal only after Claude's first status line report, so a second click before it can start a duplicate or type into the new Claude). Proposed by: review. Why: rare, and a short-lived map of typed ids is more state than the case is worth.
- Not done: a fake `claude` for Windows, so the resume E2E tests (and PowerShell's Esc line clear with its pause) run end to end on Windows CI. Proposed by: review. Why: the menu tests that need no fake claude run on every OS; the Windows-only typing path stays covered by unit tests over a fake PTY, and only macOS is verified by hand.
