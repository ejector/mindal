# Claude sessions menu: Loading… instead of a timeout, faster listing

## Specification

### Goal
The right-click menu of a workspace or session opens at once and always gets its Claude sessions, and the list arrives fast even while agents are working.

### Requirements
**Menu**
- The sidebar's context menu is drawn by the page on every OS, macOS included. The app menu on macOS stays native.
- The menu opens right away, without waiting for main. Until the listing arrives, the `Claude Sessions` submenu holds `New`, a separator and a disabled `Loading…` row.
- When the listing arrives, `Loading…` is replaced by the rows, also while the menu or the submenu is open. With no rows, or on a failure, the submenu holds only `New`.
- There is no time limit on the listing: `withTimeout` and the 1.5 s constant are removed.
- Kept as is: Ctrl+click on macOS, the row's outline, keys and hover, a newer right-click replaces the menu, and a row closed while its menu is open acts on nothing.
- The native context menu path (`app.contextMenu`, `popupMenu` in main) is removed.

**Faster listing in main**
- A session file that has only grown since it was last read is read from where the last read stopped, not from the start: its title, first and last prompt and activity time come out the same as from a full read.
- A file that shrank or was replaced is read in full, as now.
- The limits (200 rows, 500 files) and the rows' order and titles stay as they are.

**Docs**
- `ARCHITECTURE.md`, `AGENTS.md` and the comments are updated: no 1.5 s, the menu is page-drawn on macOS, the cache reads only the new lines.

### Out of scope
- A cache on disk, which would speed up the first open after a restart. It stays in memory, and the first open shows `Loading…` longer.
- Showing a previous list in the menu.
- The look of the page-drawn menu and the app menu.

### Acceptance criteria
- E2E: with a slow listing, the menu is visible with `Loading…` in the submenu, and the rows replace it once the listing arrives, while the submenu is open.
- E2E on macOS without `MINDAL_TEST_PAGE_MENU`: right-click shows the page-drawn menu.
- Unit: a failed listing gives a submenu with only `New`; rows arriving after the menu has closed change nothing.
- Unit: a file appended to after a listing is read only from the old end (checked by bytes read), and the result equals a full read, including a line that was half written at the first read. A file that shrank is read in full.
- On this machine's real history: a second listing while a 10 MB session file grows takes far less than the first (the numbers go into `## Decisions`).
- No `withTimeout`, `CLAUDE_ROWS_TIMEOUT_MS` or native context-menu popup is left in `src/`. `npm run typecheck`, `npm test` and `npm run test:e2e` pass, and the menu screenshots look right.

## Architecture

### Overview

Two independent parts: (A) the sidebar's context menu becomes page-drawn on every OS and opens at
once with a `Loading…` row that the listing later replaces; (B) main's Claude session cache reads
only the appended bytes of a grown session file.

### A. The context menu

**Renderer, `src/renderer/context-menu.ts` (no DOM)**
- `claudeSubmenu(rows, now)` takes `rows: readonly {id, title, mtime}[] | null`; `null` means
  loading: the submenu holds `New`, a separator and a disabled item `Loading…`
  (`{kind: 'item', id: CONTEXT_ITEM.claudeLoading ('claude.loading'), label: 'Loading…',
  enabled: false}`). `[]` (no rows or a failure) gives `New` alone, as now.
- `PopupModel` gets `setSubmenuItems(parent: number, items: readonly PageMenuLeaf/PageMenuItem[])`:
  replaces the items of the submenu at row `parent` (`items` becomes a mutable copy owned by the
  model; the constructor copies the submenus it is given). When that submenu is open, its active
  row index is kept if it still names a runnable item in the new list (`New` stays at 0), else it
  becomes null. Nothing else changes (the main list's rows and active item).
- `fillClaudeSubmenu(listing: Promise<rows>, menu: { readonly open: boolean;
  setSubmenuItems(parent, items): void }, parent: number, now: () => number): Promise<void>`
  (DOM-free, unit-tested with a fake menu): waits for the listing, turns a rejection into `[]`,
  and once it settles does nothing when `!menu.open`; otherwise sets the submenu at `parent` to
  `claudeSubmenu(rows, now())`'s items.
- `withTimeout` is removed (and its unit tests); `claudePick` stays.

**Renderer, `src/renderer/popup-menu.ts` (DOM)**
- `showPopupMenu(items, x, y, handlers)` returns a handle `ReplaceableMenu { readonly open: boolean;
  setSubmenuItems(parent, items): void }`. On a closed popup `setSubmenuItems` does nothing. On an open one it calls the model's
  `setSubmenuItems` and, when that submenu is shown, redraws its rows (`drawMenuRows` over the
  new items) in the same list element and marks the active row; hover and keys keep working on
  the new rows, and the pending hover timers are left alone. The redrawn submenu keeps the side it
  opened on and its top: on the right its left edge stays where it was; on the left its right edge
  stays next to the parent (left = parent's left − new width + overlap). It is only clamped when
  it would leave the window, so it grows away from the parent and stays under the pointer.

**Renderer, `src/renderer/main.ts`**
- `contextMenu(items, x, y)` always uses `showPopupMenu` (no `pageMenuAnswer` check, no
  `app.contextMenu`). It returns `{ picked: Promise<string | null>, setSubmenuItems }` (type
  `ContextMenu` in `sidebar.ts`'s actions interface). `pageMenuAnswer` stays for the title bar.

**Renderer, `src/renderer/sidebar.ts`**
- `openContextMenu`: no `await` before the menu. It checks `editing`/`exists()` as before, shows
  `[...base, ...claudeSubmenu(null, now)]` at once, then calls
  `fillClaudeSubmenu(actions.claudeSessions(target), menu, claudeIndex, Date.now)` where
  `claudeIndex` is the submenu row's index (`base.length + 1`). The `contextOpens` counter and `context-target` outline keep their rules (a newer
  menu owns the outline; the old popup is dismissed by `showPopupMenu`, so its `picked` resolves
  null). After the pick, `exists()` is checked as now.
- `CLAUDE_ROWS_TIMEOUT_MS` is removed; the header comment drops "1.5 s".

**Main: removing the native path**
- `src/main/bridge.ts`: `app.contextMenu`, `contextMenu()`, `menuItems()`, `coordinate()`,
  `MAX_MENU_ITEMS`, `MAX_SUBMENU_ITEMS` and the `popupMenu` option are removed (and the
  `CLAUDE_SESSION_LIMIT` import if unused).
- `src/main/ipc.ts`: the `popupMenu` option. `src/main/index.ts`: `popupMenu()` and its wiring;
  `nativeTemplate` in `src/main/menu.ts` and its unit tests are removed (no other user).
- `src/preload/api.d.ts`: `app.contextMenu` dropped from the method list.
- `tests/unit/bridge.test.ts`: the `app.contextMenu` tests are removed.

**Test hook for a slow listing (a gate, not a delay)**
- `MINDAL_TEST_CLAUDE_SESSIONS_GATE=<path>` (read in `index.ts` only when `!app.isPackaged`, passed
  to the bridge as an option `claudeSessionsGate?: () => Promise<void>`): `app.claudeSessions`
  waits until the file `<path>` exists (checked every 50 ms) before it answers. E2E creates the
  file to release the listing, so the `Loading…` state is seen deterministically.

**E2E**
- `tests/e2e/claude-resume.spec.ts`: a test with the gate: right-click → the menu is visible at
  once, the submenu (opened) shows `New` and a disabled `Loading…`; the test creates the gate file
  and, with the submenu still open, the rows replace `Loading…`; a row picked then resumes as
  before. Screenshots of both states.
  A second case: the window is narrowed (or the row picked) so the submenu opens on the left of
  the parent; the pointer rests on `Loading…` while the rows arrive; the submenu stays open, on
  the same side, and the row under the pointer is inside it.
- `tests/e2e/close-confirm.spec.ts`: the test "on macOS the context menu is a native menu" becomes
  "on macOS the context menu is drawn by the page" (launched without `MINDAL_TEST_PAGE_MENU`,
  macOS only): right-click and Ctrl+click show `.context-menu`, an item runs; the
  `Menu.prototype.popup` replacement is removed.

### B. Faster listing in main (`src/core/claude-sessions.ts`)

- `CacheEntry` keeps, besides `mtimeMs`, `size`, `title`, `time`: `ino` (the file's inode from
  `stat`), `offset` (bytes of complete lines consumed: everything up to and including the last
  `\n`) and `scan` (a snapshot of `SessionScanner`'s fields after those lines).
- A file is read from `offset` when its entry has a scan state (a failed read stores none), `ino`
  is the same, `size > entry.size` (it only grew) and the last up to 64 bytes before `offset`
  (kept in the entry as `tail`, ending with `\n`) are unchanged in the file (or `offset` is 0). Otherwise (no entry, no state, other `ino`, size below `offset` or `size`, same
  size with another mtime, the tail bytes differ) it is read in full, as now.
- Reading (full or from `offset`) goes over raw bytes (`fs.open` + `read` in chunks, or
  `createReadStream({start, end: size - 1})` as Buffers), stops at the size `stat` gave, splits at
  `\n` (byte 0x0A, safe in UTF-8), decodes each complete line as UTF-8 on its own (a chunk boundary
  never cuts a character), strips a trailing `\r` as `readline` does, and feeds it to a scanner
  restored from the snapshot. The bytes after the
  last `\n` (a half-written line) are not consumed: the stored `offset`/`scan` stop before them,
  and the entry's result feeds them to a copy of the scanner, so the result equals what the full
  read gives today (readline feeds a last line without `\n` too).
- `SessionScanner` gets `snapshot()`/`restore()` (or a copy constructor) over its six fields.
- A failed read keeps today's rule: cached as no title, not retried until the file changes.
- A test hook counts the bytes read (`claudeSessionBytesRead()` / reset), next to
  `clearClaudeSessionCache()`.
- Unit tests (`tests/unit/claude-sessions.test.ts`): append to a listed file → only the new bytes
  are read and the rows equal a fresh (cache-cleared) listing; a half-written last line, completed
  later, gives the same result as a full read at each step; a multi-byte character split across
  reads; a shrunk file and a replaced file (other inode) are read in full.
- Measurement: a script in the scratchpad (not committed) copies the whole real project folder
  `~/.claude/projects/-Users-denis-projects-mindal` (read only; all its `.jsonl` files, it holds
  ~43 with several of 7–10 MB) into a temp folder, lists it (cold), appends a line to the copy of
  a 10 MB file, lists again, and records both times, the bytes read and the file count in
  `## Decisions`. The real files are never written.

### Docs
- The plan file of this task (`docs/plans/2026-12-17-claude-menu-loading.md`) holds the decisions
  and is linked from `AGENTS.md` like the other plans.
- `ARCHITECTURE.md`: the sidebar context menu is page-drawn on every OS; the Claude submenu's
  `Loading…`; no 1.5 s; `app.contextMenu`, the `popupMenu` option and `nativeTemplate` gone; the
  cache's incremental read; the test env var.
- `AGENTS.md`: the source layout's `menu.ts` line drops `nativeTemplate()`; the `bridge.ts` /
  context-menu mentions of the native popup go; the close-confirm E2E note (native context menu on macOS, `Menu.prototype.popup`)
  and the claude-resume note (the gate hook); `MINDAL_TEST_PAGE_MENU` now matters for the app
  menu only.
- Comments in `popup-menu.ts`, `sidebar.ts`, `context-menu.ts`, `bridge.ts`, `main.ts`.

### Project's user
- PROJECT_USER: the person using the Mindal desktop app (macOS, Windows, Linux) who right-clicks a workspace or session in the sidebar to start or resume a Claude Code session
- USER_FACING: yes

## Tasks

### Task 1: Read only the appended bytes of a grown Claude session file (user-facing)
- [x] `src/core/claude-sessions.ts`: `SessionScanner` gets a snapshot/restore (or copy) over its six fields
- [x] A byte line reader (chunks as Buffers, from a start offset to the size `stat` gave): splits at `\n`, decodes each complete line as UTF-8 on its own, strips a trailing `\r`, reports the offset after the last `\n` and the bytes after it (the half-written tail)
- [x] `CacheEntry` keeps `ino`, `offset`, `tail` (the last up to 64 bytes before `offset`) and the scanner snapshot (none after a failed read); the entry's title/time come from the snapshot plus the half-written tail fed to a copy
- [x] Incremental read when the entry has a snapshot, `ino` is the same, `size > entry.size` and the file's bytes before `offset` equal `tail`; otherwise a full read, as now; a failed read keeps today's rule (cached as no title until the file changes)
- [x] Test hooks next to `clearClaudeSessionCache()`: the bytes read since the last reset
- [x] Unit tests (`tests/unit/claude-sessions.test.ts`): append after a listing → only the new bytes are read and the rows equal a cache-cleared listing; a half-written last line completed later equals a full read at each step; a multi-byte character across a chunk boundary; `\r\n` lines; a shrunk file, a file replaced by a larger one (other inode) and one rewritten in place with the same inode (tail differs) are read in full; the limits and order unchanged (existing tests pass)
- [x] Measurement script in the scratchpad (not committed): copy all `.jsonl` of `~/.claude/projects/-Users-denis-projects-mindal` into a temp folder (never write the real files), list cold, append a line to the copy of a ~10 MB file, list again; record both times, the bytes read and the file count as a decision in the plan file
- [x] `ARCHITECTURE.md`: the cache's incremental read; comments in `claude-sessions.ts` (the header and `CacheEntry`): a grown file is read from where the last read stopped
- [x] `AGENTS.md`: link this task's plan file (`docs/plans/2026-12-17-claude-menu-loading.md`, already created with its `## Decisions`) in the list of plans

### Task 2: Popup menu that can replace a submenu's items while open
- [x] `src/renderer/context-menu.ts`: `CONTEXT_ITEM.claudeLoading`; `claudeSubmenu(rows | null, now)` (`null`: `New`, separator, disabled `Loading…`)
- [x] `PopupModel.setSubmenuItems(parent, items)`: replaces that submenu's items (the model owns a copy of its items); an open submenu keeps its active index only when it still names a runnable item, else null; the main list is unchanged
- [x] `fillClaudeSubmenu(listing, menu, parent, now)`: a rejection gives `[]`; once settled, nothing when `!menu.open`; otherwise `menu.setSubmenuItems(parent, claudeSubmenu(rows, now()) submenu items)`
- [x] Remove `withTimeout` and its tests
- [x] `src/renderer/popup-menu.ts`: `showPopupMenu` returns `{ open, setSubmenuItems }`; on an open popup with that submenu shown it redraws the submenu's rows in the same list, keeps its side and top (left side: right edge stays next to the parent), clamps only to the window, marks the active row, leaves hover timers alone; on a closed popup it does nothing
- [x] Unit tests (`tests/unit/context-menu.test.ts`): `claudeSubmenu(null)`; `setSubmenuItems` with the submenu closed and open (active kept on `New`, reset when gone), keys and pointer on the new rows; `fillClaudeSubmenu` with rows, an empty list, a rejection (only `New`), and settling after the menu closed (no call)
- [x] Comments in `context-menu.ts` and `popup-menu.ts`

### Task 3: The sidebar menu drawn by the page on every OS, opening at once (user-facing)
- [x] `src/renderer/main.ts`: `contextMenu` always uses `showPopupMenu` and returns `{ picked, open, setSubmenuItems }`; `pageMenuAnswer` stays for the title bar only
- [x] `src/renderer/sidebar.ts`: the actions' `contextMenu` type; `openContextMenu` shows `[...base, ...claudeSubmenu(null, now)]` at once and calls `fillClaudeSubmenu(actions.claudeSessions(target), menu, base.length + 1, Date.now)`; `contextOpens`, the outline, the `editing`/`exists()` checks and the pick handling keep their rules; `CLAUDE_ROWS_TIMEOUT_MS`, the temporary `claudeRowsInTime` (Task 2 moved `withTimeout` there until this task) and "1.5 s" removed
- [x] Remove the native path: `app.contextMenu`, `contextMenu()`, `menuItems()`, `coordinate()`, `MAX_MENU_ITEMS`, `MAX_SUBMENU_ITEMS` and the `popupMenu` option in `src/main/bridge.ts`; `popupMenu` in `src/main/ipc.ts` and `src/main/index.ts`; `nativeTemplate` in `src/main/menu.ts`; the method in `src/preload/api.d.ts`; their unit tests (`bridge.test.ts`, `menu.test.ts`)
- [x] Test gate: `MINDAL_TEST_CLAUDE_SESSIONS_GATE=<path>` read in `src/main/index.ts` only when `!app.isPackaged`, passed to the bridge as `claudeSessionsGate`; `app.claudeSessions` waits until the file exists (every 50 ms); a bridge unit test for the gate
- [x] E2E `tests/e2e/claude-resume.spec.ts`: with the gate, the menu is visible at once, the open submenu shows `New` and a disabled `Loading…`; creating the gate file replaces it with the rows while the submenu stays open; a row picked resumes; a case with the submenu opened on the left of the parent and the pointer resting on `Loading…`: it stays open on the same side with the rows; screenshots of both states
- [x] E2E `tests/e2e/close-confirm.spec.ts`: "on macOS the context menu is a native menu" becomes "on macOS the context menu is drawn by the page" (no `MINDAL_TEST_PAGE_MENU`, macOS only): right-click and Ctrl+click show `.context-menu`, an item runs; the `Menu.prototype.popup` stub removed
- [x] `ARCHITECTURE.md` and `AGENTS.md`: the sidebar menu is page-drawn on every OS, `Loading…`, no 1.5 s, `app.contextMenu` / `popupMenu` / `nativeTemplate` gone (the source layout's `menu.ts` line), the gate variable, the close-confirm and claude-resume E2E notes, `MINDAL_TEST_PAGE_MENU` matters for the app menu only; comments in `bridge.ts`, `main.ts`, `sidebar.ts`
- [x] `npm run typecheck`, `npm test`, `npm run test:e2e`; look at the menu screenshots in `test-results/screenshots/`; `grep` shows no `withTimeout`, `CLAUDE_ROWS_TIMEOUT_MS`, `app.contextMenu` or `Menu.prototype.popup` in `src/`

## Decisions

- The E2E slow listing is a gate file (`MINDAL_TEST_CLAUDE_SESSIONS_GATE`), honoured only when the app is not packaged, not a fixed delay. Proposed by: architect. Why: the test must see `Loading…` and then release the listing deterministically.
- A grown file is read from the stored offset only when its inode is the same, its size is larger, its last up to 64 bytes before the offset are unchanged (see the 64-byte decision below) and its earlier read succeeded; otherwise it is read in full. Proposed by: architect. Why: size alone does not catch a file replaced by a larger one.
- Lines are read as bytes, split at `\n`, decoded one by one, a trailing `\r` stripped; a half-written last line is not stored but fed to a copy of the scanner for the result. Proposed by: architect. Why: `readline` gives no byte offsets, and the result must equal a full read.
- `fillClaudeSubmenu` in `context-menu.ts` (DOM-free) turns a failed listing into `[]` and ignores a listing that settles after the menu closed. Proposed by: architect. Why: unit tests may import only DOM-free renderer modules.
- The measurement copies the whole real Claude project folder of this repository into a temp folder and grows the copy of a 10 MB file; the real files are never written. Proposed by: architect. Why: the criterion is about the real history, and the user's Claude history must not be touched.
- `nativeTemplate` (`src/main/menu.ts`) is removed with the native popup, and AGENTS.md / ARCHITECTURE.md drop it. Proposed by: architect. Why: it has no other user; docs follow the structure.
- When the rows replace `Loading…`, the open submenu keeps its side and top and is only clamped to the window. Proposed by: user agent. Why: a wider list must not slide out from under the pointer and close by the hover rule.
- A grown file is checked by its last up to 64 bytes before the stored offset, not one byte. Proposed by: user agent. Why: a rewrite in place that keeps the inode and grows must be read in full.
- Not done: highlighting the row under a still pointer when the rows replace `Loading…`. Proposed by: user agent. Why: beyond the task.
- Not done: a README note that the Claude Sessions submenu may show `Loading…` on the first open. Proposed by: user agent. Why: beyond the task.
- The plan file is created with the plan (Step 6) and linked from AGENTS.md in Task 1; Task 1 is user-facing (a grown file lists within the old 1.5 s). Proposed by: architect. Why: the decisions need a home; the user sees rows sooner after Task 1.
- Measured on a copy of this repository's real Claude history (43 `.jsonl` files, 85.4 MB, the largest 10.4 MB; 41 rows) on an Apple Silicon Mac: the cold listing reads all 85.4 MB in about 200 ms (301 ms with the earlier `readline` reading); after a 2131-byte line is appended to the 10.4 MB file, the next listing reads 2195 bytes (the line and the 64-byte check) in 0.4 ms, against 24 ms and 10.4 MB when that file is read in full (37 ms with `readline`). Proposed by: coder. Why: the acceptance criterion asks for the numbers on the real history; a grown file now costs its new bytes only.
- The E2E listing gate is a `claudeSessionsGate` option of the bridge, built by `fileGate(path)` in `bridge.ts` (no Electron, unit-tested) from `MINDAL_TEST_CLAUDE_SESSIONS_GATE`; `index.ts` passes it only when the app is not packaged. Proposed by: coder. Why: the polling stays testable without Electron, and a packaged app ignores the variable.
- `openByHover()` in `claude-resume.spec.ts` waits until `Loading…` is gone, and the keyboard path of the scroll test waits for the rows before `End`. Proposed by: coder. Why: the menu now opens before the rows arrive, so tests that read rows must wait for them.
