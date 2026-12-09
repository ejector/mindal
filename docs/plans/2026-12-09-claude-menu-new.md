# Claude Sessions submenu: New, limit 200, rename

## Specification

Note: the title, order and age parts (the `last-prompt` fallback, the activity time) are already done in the first commit of this branch; this plan covers the rest.

### Goal
The Claude Sessions submenu of the sidebar's context menu shows the sessions with the same titles, in the same order and with the same age as `claude --resume`. All of a folder's sessions (up to 200) can be reached by scrolling, and a new Claude session can be started from the submenu.

### Requirements
- Session title: the last `custom-title`, else the last `agent-name`, else the last `ai-title`, else the **last `last-prompt` entry** (`lastPrompt`), else the first real user message. Cut to 60 characters as now.
- Rows are sorted by the session's activity time: the last `timestamp` in the file, but not later than the file's mtime; with no `timestamp`, the mtime. The age label ("2h ago") uses the same time.
- Row limit 200 (was 30); file limit 500 (was 100). Files are read newest-mtime first; reading stops when 200 rows are found and the next file's mtime is not after the 200th row's time (activity time never exceeds mtime). The menu already scrolls.
- The submenu is called "Claude Sessions" (was "Recent Claude sessions"), renamed everywhere (context-menu.ts, sidebar.ts, README, ARCHITECTURE, the plan, unit and e2e tests).
- The submenu is always shown (after the separator that follows the workspace's/session's own items). Its first item is "New", then a separator, then the session rows. With no rows (empty folder, unreadable folder, or main answering later than 1.5 s) the submenu holds only "New" (no separator after it).
- "New" opens a new Mindal session and runs plain `claude` in it (no arguments). Where it runs follows the existing resume rule: from a workspace's menu a new session in that workspace; from a session's menu an idle shell runs it in that same shell (line cleared first), a session with a running program or a locked session gets a new session in the same workspace with the clicked session's folder.
- Everything else is unchanged: cache by path/mtime/size, UUID-named files only, empty files skipped, read errors never thrown.
- Update ARCHITECTURE.md, README.md and docs/plans/2026-12-09-claude-resume-menu.md (Decisions) to match.

### Out of scope
- The public agent API and CLI; the shape of `ClaudeSessionRow` (id, title, mtime); sessions of other projects (`ctrl+a` in `claude --resume`); renaming any code identifiers or settings; a configurable command for "New".

### Acceptance criteria
- A session with none of custom-title, agent-name, ai-title but with `last-prompt` shows its last `last-prompt`; without `last-prompt` it shows the first message.
- Two files whose mtime order differs from their last-timestamp order are listed in last-timestamp order, and the age is computed from the timestamp; a file without a timestamp is ordered and aged by its mtime.
- A folder with 250 sessions shows the 200 most recently active, and the list scrolls.
- The submenu is "Claude Sessions", its first item "New", a separator, then the rows. Clicking "New" opens a new session with `claude` running.
- A folder with no sessions still shows the submenu, holding only "New".
- Names and order of the first rows match a live `claude --resume` run in the project folder.
- `npm run typecheck` and the tests pass; tests cover the `last-prompt` fallback, the activity time, the order, the 200 limit and "New". The three existing tests that compare the parser's exact result are updated.

## Architecture

### Project's user
A person using the Mindal desktop app (the sidebar's context menu). USER_FACING: yes.

### Design
- `src/core/claude-sessions.ts`: `CLAUDE_SESSION_LIMIT` 30 → 200, `CLAUDE_FILE_LIMIT` 100 → 500. The early stop (`file.mtimeMs <= worst.mtime`) stays.
- `src/renderer/context-menu.ts`: `CONTEXT_ITEM.claudeNew = 'claude.new'` (a dot, not the `claude:` prefix that `claudePick` parses). `claudeSubmenu(rows, now)` always returns `[separator, submenu 'Claude Sessions']`; the submenu items are `New`, then (only with rows) a separator, then the rows.
- `src/renderer/sidebar.ts` / `main.ts` / `src/preload/api.d.ts` and the IPC whitelist: a `newClaude(target)` action calling `app.newClaude {workspace?|session?}`; `openContextMenu` runs it for `CONTEXT_ITEM.claudeNew`.
- `src/main/bridge.ts`: `app.newClaude` shares the target logic with `resumeClaude` (extracted into one helper that returns the target session and whether to clear the line: workspace menu → new session; session menu → idle unlocked shell is cleared and reused, otherwise a new session with the clicked session's folder). `typeResume` becomes `typeCommand(session, text, clear)`; `app.newClaude` types `claude`. No "already open" switch, no id check.
- Rename `Recent Claude sessions` → `Claude Sessions` in src, tests, README, ARCHITECTURE and the plan of the resume menu.
- Cold cache: reading up to 500 files may exceed the 1.5 s renderer timeout; the menu then shows only "New" and the in-flight read warms the cache for the next open. The timeout stays a fallback, not an error.

## Tasks

### Task 1: Limits and the core
- [x] `claude-sessions.ts`: limits 200 and 500; the comments say so
- [x] `tests/unit/claude-sessions.test.ts`: 250 files give the 200 most recently active; file times stay below 2^31 seconds (Windows truncates larger ones)

### Task 2: `app.newClaude` in main
- [x] `bridge.ts`: extract the target logic shared with `resumeClaude`, generalize `typeResume` to a command, add `app.newClaude` (workspace → new session; idle unlocked shell → cleared and reused; running program or locked → new session with the session's folder); register the channel wherever `app.resumeClaude` is registered (preload/api.d.ts, ipc whitelist)
- [x] `tests/unit/bridge-claude.test.ts` over a fake PTY: the three placements type `claude`, a closed target is rejected, no "already open" switch

### Task 3: The menu (user-facing)
- [x] `context-menu.ts`: `claudeNew` item id, `claudeSubmenu` always returns the submenu with `New` first, a separator after it only with rows, label `Claude Sessions`; update the file's comments
- [x] `sidebar.ts` / `main.ts`: the `newClaude` action wired to `CONTEXT_ITEM.claudeNew`
- [x] `tests/unit/context-menu.test.ts`, `menu-model.test.ts`, `menu.test.ts`, `bridge.test.ts`: new label, New item, empty-rows case

### Task 4: E2E, documentation, verification
- [x] `tests/e2e/claude-resume.spec.ts`: new label; an empty folder shows only `New`; clicking `New` opens a session running the fake `claude` (marker `FAKE-CLAUDE` without `resumed`); a screenshot
- [x] README, ARCHITECTURE, AGENTS.md (if it names the label) and the resume-menu plan's Decisions say `Claude Sessions`, `New`, limits 200/500
- [x] `npm run typecheck`, `npm test`, `npm run test:e2e` and the screenshots are done and fine; the first 12 rows of the real project's list were compared by hand with a live `claude --resume` (the main session ran both read-only): same titles and order

## Decisions

- Work happens in the worktree `../mindal-claude-menu` on branch `claude-sessions-menu`, based on `mindal-v1`. Proposed by: user. Why: the main folder is shared and other sessions switch its branch.
- "New" runs plain `claude`; no setting for its command. Proposed by: user. Why: simplest; a setting can follow.
- The submenu is always shown, with a separator after "New" only when there are rows. Proposed by: user. Why: a folder without sessions can still start one.
- Row limit 200 and file limit 500. Proposed by: user (200), main session (500). Why: skipped empty and untitled files must not use up the rows.
- Not done: comparing names and order with `claude --resume` in an automated test. Proposed by: architect. Why: needs the real Claude; compared by hand once.
- Not done: measuring the cost of reading 500 files on a large history. Proposed by: architect. Why: beyond the task; the cache keeps later opens cheap.
- Not done: a native-menu E2E case with more than 64 submenu rows through the stubbed `Menu.prototype.popup`. Proposed by: review. Why: the bridge's limit is pinned by unit tests (202 items accepted, 203 and a 65-item top level refused); an E2E would only repeat that.
- The submenu cap is `CLAUDE_SESSION_LIMIT + 2` (New, separator, rows); the top level keeps 64. Proposed by: review. Why: the native menu path rejected the full Claude Sessions submenu.
- The activity time is the timestamp right after the last `"uuid":"<36 chars>",` in a line, else the first `"timestamp":"` (real lines: `message` comes before the entry's own `uuid`/`timestamp`, so a nested payload's timestamp can come first; checked on this project's session files: the last uuid/timestamp pair equals the parsed `timestamp` on all 7144 lines that have the pair). Proposed by: review. Why: a nested payload's timestamp must not win.
- A `last-prompt` starting with `<` is skipped like the first prompt; no real file here has one, but the rule is cheap. Proposed by: review. Why: a wrapped command must not become a title.
- The rows are kept sorted and capped at 200 by binary-search insert. Proposed by: review. Why: no sorting 500 times.
- Cold listing measured on the real history of this project (34 session files, 277 MB): 200 ms cold, 0 ms warm, so the 1.5 s timeout is not a problem there; larger histories are not measured. Proposed by: main session. Why: answers the review's cost concern for the size at hand.
- Not done: a cold listing reads up to 500 files fully in main (the 1.5 s renderer timeout may then show only `New`); the cost is not measured. Proposed by: review. Why: limits are fixed by the specification; the cache makes later opens cheap; measuring and tail-reading or background warming are beyond this task.
- Not done: a `Loading…` item when the read timed out. Proposed by: review. Why: beyond the task; the specification fixes the menu's content.
- `ClaudeSessionRow.mtime` is documented as the activity time, not renamed. Proposed by: review. Why: the shape stays.
