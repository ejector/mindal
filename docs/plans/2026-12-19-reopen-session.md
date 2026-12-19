# Reopen a closed session

## Specification

### Goal
Let the user (and an agent) bring back a session closed by mistake, like reopening a closed tab
in a browser: in its workspace, at its place in the sidebar, with its name, folder, owner and
output history, followed by a separator and a new shell, with Claude Code resumed when it ran
in it.

### Requirements
- **What is remembered.** Every session close by the user or an agent (the window's close, Close
  All, Close Only This Session, `mindal session close`, with or without `--with-helpers`) records
  one entry in a list of recently closed sessions. One entry = one close: a session together with
  the helpers closed with it (`Close All`, `--with-helpers`). Each entry records where the close
  came from: `window` (its `×`, the shortcut, the menus, the context menu) or `agent` (the agent
  API / CLI). Closing a workspace records nothing and drops the entries of that workspace
  (reopening a workspace is out of scope). The list holds, all workspaces together, the newest 20
  `window` entries and the newest 20 `agent` entries (each kind capped on its own, so agents
  closing their helpers never push the user's closes out); an entry dropped past its cap loses its
  history.
- **Across a restart.** The list, with each session's history, survives quitting and restarting
  Mindal (saved in `state.json`, histories kept in `history/<id>.snap`). A `state.json` without the
  list (0.2.0 and earlier) loads with an empty list.
- **How it is invoked.**
  - Window: `Reopen Closed Session` in the File menu right after `Close Session`, shortcut `Cmd+Shift+T` on
    macOS and `Ctrl+Alt+Shift+T` on Windows and Linux (`Ctrl+Shift+T` stays New Session there). It
    reopens the newest `window` entry (never an agent's close) and selects (shows and focuses) the reopened session. With nothing to
    reopen it does nothing (no dialog). The page-drawn menu (Windows, Linux) shows the item too.
  - CLI: `mindal session reopen [<s>] [--json]` (agent API `session.reopen {session?}`): without
    `<s>` the newest entry of either kind, with a closed session's ID the entry holding it (of
    either kind). An entry with helpers reopens them all (reopening a helper that closed with its
    parent brings back the parent and its other helpers too). Prints the ID of the session named by
    `<s>`, or without `<s>` of the entry's top session (`--json`: that session as `session new
    --json` prints it). It does not change the
    window's selection. Errors: `No closed session to reopen` / `Closed session not found: <id>`
    (`not_found`, exit code as other not-found errors).
- **The session ID.** A reopened session comes back under its original ID (like agterm's reopen):
  an agent holding it reaches it again, and parent/owner links between sessions reopened together
  hold. IDs are still never given to a *different* session: a closed ID stays retired while it is
  in the list and after it falls off.
- **Where it comes back.** In its workspace; under its parent when that parent is open in that
  workspace, else at the top level; among its siblings after its former previous sibling when
  that one is still there with the same parent, else before its former next sibling, else as the
  last child (or last top-level session). Helpers that closed with it come back under it in their
  old tree and order. Helpers that moved up a level when it was closed alone (`Close Only This
  Session`, a plain `session close`) move back under it, in their old order, when they are still
  open and still under the parent they moved to. It does not come back into a split.
- **What it keeps.** Name (with the usual `-2` suffix when the name is taken now), folder (its last
  folder), owner and input lock, its fold state only when it has children after the reopen
  (otherwise unfolded, so a helper created later is not hidden). Status `idle`, empty bar.
- **What it shows and runs.** Its terminal shows the history it had when closed, then a separator
  line `── reopened · YYYY-MM-DD HH:MM ──` (local time, worded as the restart separator), then a new
  shell in its folder. Every reopened session is a shell session: an exec session or an exited one
  comes back as a new shell. When Claude Code was running in it at the close (a `claude` command
  line and a reported Claude session id) and Claude still has that conversation's file, the line
  `claude … --resume <id>` (as the 0.2.0 restore builds it) is typed at the new shell's first
  prompt, whatever `restore.enabled` and `restore.commands` say; a `claude attach` line is typed as
  it was. No other program is run again.
- **Docs.** README (the shortcut table, the close/reopen paragraph: what is remembered, how many,
  across a restart, helpers, the ID, workspace and split cases, Claude resumed regardless of
  `restore.enabled`), CLI help and the CLI table in README and `ARCHITECTURE.md`, the skill
  (`src/cli/skill.md`: `mindal session reopen` brings back a session closed by mistake under its
  ID), `ARCHITECTURE.md`, `AGENTS.md` (plan link).

### Out of scope
Reopening a closed workspace; bringing a session back into its split; a list of the closed
sessions (no `session closed`/`--list` command, no menu of recent closes); re-running programs
other than Claude Code; undoing a session's exit (a session whose program ended stays as today).

### Acceptance criteria
- Unit (Model): a close records an entry with the session's fields, place, restore line, Claude
  id and kind (`window` / `agent`); a with-helpers close records one entry with the whole subtree;
  a workspace close records nothing and drops its workspace's entries; each kind keeps its newest
  20 entries; an agent's close after a window close leaves the window's reopen on the window's
  entry; reopen puts the
  session back under the same ID at its place (parent open / closed; previous sibling present /
  gone), helpers of a with-helpers close in their tree, moved-up helpers of a plain close back under
  it, a taken name suffixed, an exec session as a shell, a folded session left without children
  unfolded; `session.created` for each reopened session in tree order (parents first), then
  `session.updated` for each helper moved back under it, then one `workspace.updated`; reopen with nothing to reopen and with an unknown ID gives `not_found`.
- Unit (persistence): `state.json` with the list round-trips; a file without it loads with an
  empty list; an invalid entry is dropped without making the file corrupt; startup pruning keeps
  the listed sessions' snapshots.
- Integration (CLI against run-core): `mindal session close` then `mindal session reopen` brings
  the session back with the same ID, name and folder, its terminal text holds the old output, the
  `── reopened ·` separator and a new prompt; `--json`; `reopen <helper id>` of a with-helpers
  close brings back the whole entry and prints the helper's ID; the errors; reopen after a run-core restart
  still works; a fake `claude` that reported a Claude id is resumed with `--resume <id>` when the
  conversation file exists in the temp `CLAUDE_CONFIG_DIR`, with `restore.enabled` false.
- E2E: closing a session and pressing the shortcut brings it back selected at its row with its
  history and separator; `Close All` on a parent with a child and a grandchild, then one reopen,
  brings the three back in their tree; close → reopen → close → reopen of the same session works
  (the window shows it each time); the File menu item reopens too; screenshots.
- Docs: README, CLI help, skill, `ARCHITECTURE.md` and `AGENTS.md` say the above.

## Architecture

### Overview
The Model (host-free) keeps the list of recently closed sessions and does the reopen as one
operation, `session.reopen`, which the window and the CLI both reach. The core keeps each listed
session's history in its `history/<id>.snap` (written at the close instead of deleted), gives a
reopened session its history and the `── reopened ·` separator as the prelude of its new shell,
and types the Claude resume line at its first prompt. The window adds a shortcut and a File menu
item that reopen the newest close made from the window.

### Model (`src/core/model.ts`)
- Types (exported, used by persistence):
  - `ClosedSession = SavedSession & { prev: SessionId | null; next: SessionId | null; movedChildren: SessionId[] }`:
    the session as it is saved (with its restore line and Claude id), plus, for the entry's top
    session, its former previous and next sibling (same parent, by ID) and the children that moved
    up a level when it closed alone (empty for a with-helpers close and for the entry's inner
    sessions).
  - `ClosedEntry = { by: 'window' | 'agent'; at: number; sessions: ClosedSession[] }`: one close;
    `sessions` in tree order (pre-order), the top session first; `at` in seconds.
  - `ModelState.closed?: ClosedEntry[]` (newest first; written only when non-empty).
- `closeSession(params, by = 'agent')`: a second argument, not a param, so the agent API's
  `session.close` always records `agent`; only the bridge passes `'window'`, calling
  `core.model.closeSession` directly. Before removing, it builds the
  entry from the live maps (fields, restore line, Claude id, prev/next siblings, for a plain close
  the IDs of its children; a restore line or Claude id still the one `load` read is left out: no
  program of this run is behind it) and puts it first in the list; then trims each kind to
  `MAX_CLOSED_PER_KIND = 20`. `closeWorkspace` records nothing and drops the entries of that
  workspace. Dropped entries (cap or workspace close) are reported through the new
  `ModelOptions.onClosedDropped(ids: SessionId[])` (the core deletes their snapshots). Closed IDs
  stay in `retired` while listed and after.
- `closedEntry(params): ClosedEntry` (read-only): `{session?, by?}` → the entry holding that
  closed session ID (`not_found`: `Closed session not found: <id>`), or the newest entry (of kind
  `by` when given; `not_found`: `No closed session to reopen`). Used by the core before the reopen.
- `reopenSession(params): Session` — `{session?, by?}`, the entry as `closedEntry` finds it.
  Fails with `not_found` when the entry's workspace is gone (never happens: a workspace close
  drops its entries). Steps:
  - The entry leaves the list; its IDs leave `retired`.
  - Top session: parent = its saved parent when that is a live session of the workspace, else
    null. Position among that parent's children: right after `prev`'s block when `prev` is live
    with that parent; else right before `next` when it is live with that parent; else after the
    parent's last descendant (or last in the workspace for a top-level one). When moved-up
    children are re-adopted (below), it goes right before the first of them instead.
  - Inner sessions (with-helpers close): inserted right after the top in their saved order, with
    their saved parents (all inside the entry).
  - Moved-up children: each still live, in the same workspace, and whose parent is still the top's
    saved parent, gets the top as parent again; their blocks move, in their saved order, right
    after the top (whole blocks, so the order stays a pre-order).
  - Each reopened session: name made unique with `uniqueName`; `mode: 'shell'`, `exec: null`,
    `state: 'running'`, `exitCode: null`, `title: ''`, status `idle`, empty bar, no split; folded
    only when it has children after the reopen; owner and input lock as saved. Restore line and
    Claude id are NOT put back into the live maps (the core types the resume line; the shell and
    Claude report them again, and the core sets the Claude id when it types the resume line).
  - Events: `session.created` for each reopened session in tree order (parents first), then
    `session.updated` for each moved-back child, then one `workspace.updated`. Returns the session
    named by `params.session`, or the top one.
- `load` / `exportState` carry `closed`.

### Persistence (`src/core/persistence.ts`)
- `parseSavedState` reads `closed` leniently: not an array → empty; an entry that is not valid
  (sessions not parseable as saved sessions, `by` not `window`/`agent`, an ID that is live or
  listed twice, a workspace that is not in the state, an empty `sessions`) is dropped, never making
  the file corrupt. A file without it (0.2.0) loads with an empty list; older Mindal ignores the
  key (closed IDs stay in `retiredIds`, so it never hands them out).
- Startup prune keeps the snapshots of live and listed closed sessions.

### Session host (`src/core/session-host.ts`)
- `close(id, options?: { history?: true }): Promise<string | null>` (today returns void): with
  `history`, before the terminal is disposed, it flushes the output already received and returns
  `serialize(SNAPSHOT_OPTIONS) + cursorBelowContent()` (the snapshot's exact form); output after the
  kill is not added. Without it, unchanged (resolves null).

### Core (`src/core/core.ts`)
- On `session.closed`: when the Model lists the session as closed (`model.isListedClosed(id)`),
  the host's history is written to `history/<id>.snap` through the snapshot round chain
  (`runRound`'s chain, so an older timer-round write cannot land after it), and the pending write
  is kept in a map by ID; the "closed while writing" delete in `saveSnapshot` skips listed
  sessions. Otherwise the snapshot is deleted as today. `onClosedDropped` deletes the dropped
  snapshots, also through the chain. Shutdown waits for the chain, as today.
- `session.reopen` handler (a closure in `startCoreWith`, passed to `createDispatch`; reopens run
  one at a time): `model.closedEntry(params)` → await the entry's pending history writes → read each
  snapshot → `preludes.set(id, snapshot + '\x1b[0m\r\n' + reopenSeparator(now()) + '\r\n')` →
  `model.reopenSession({ session: <the entry's top or the asked ID>, by })` (synchronous; its
  `session.created` handler starts each host with `preludes.get(id)` and deletes it) → for each
  session whose saved restore line runs `claude` (not `claude attach`) and has a Claude id: the
  resume text from `claudeRestoreText` (conversation file found) is typed with `typeLine(...,
  { prompt: true, timeoutMs: RESTORE_READY_TIMEOUT_MS, cancelled: the user ran a command or typed
  first })`, then `model.setClaudeSession(id, claudeId)`; a `claude attach` line is typed as it
  was; nothing else is typed; nothing when the host does not inject shells. Typing runs in the
  background: the reply does not wait for it. Independent of `restore.enabled` / `restore.commands`.
- `reopenSeparator(date)`: `── reopened · YYYY-MM-DD HH:MM ──` (local time, as `restartSeparator`).

### Agent API and CLI (`src/cli/main.ts`)
- `session.reopen {session?}` → the session (wire shape).
- `mindal session reopen [<s>] [--json]`: `<s>` must be ID-shaped (`s_…`; a name is refused before
  connecting, as a usage error: `session reopen takes a closed session's ID (s_…), not a name`; a
  closed session has no name lookup). Prints the ID; `--json` the session. Help text
  says what comes back (place, history, new shell, Claude resumed, same ID, helpers of a
  with-helpers close together), and that the window's shortcut reopens only the window's closes.

### Window
- `src/preload/commands.ts`: `session.reopen` command, label `Reopen Closed Session`, `Cmd+Shift+T` /
  `Ctrl+Alt+Shift+T`; `src/main/menu.ts`: File menu right after `Close Session` (the page menu
  follows from the template).
- `src/main/bridge.ts`: `app.closeSession` closes through `core.model.closeSession(params, 'window')`
  instead of `session.close` (Close, Close All, Close Only This Session). New `app.reopenSession` → `core.dispatch('session.reopen',
  { by: 'window' })`; a `not_found` (nothing to reopen) answers `null`.
- `src/renderer/main.ts`: the `session.reopen` command → `app.reopenSession`; on a session:
  `state.upsertSession`, `reveal` (unfold folded ancestors), `state.select`, focus the terminal;
  on `null` nothing. Renderer state keyed by session ID (views, output gate, seen, split layout)
  must take a session that comes back under an ID it removed (checked by E2E).

### Docs
README (shortcut table, the reopen paragraph, CLI table), CLI help, `src/cli/skill.md`,
`ARCHITECTURE.md` (Model's closed list, the core's history at close, reopen flow, CLI table,
state.json), `AGENTS.md` (plan link).

### Tests
- Unit: `tests/unit/model.test.ts` (or a new `model-reopen.test.ts`): recording, kinds and caps,
  workspace close, placement cases, moved-back helpers, events order, names, exec, fold,
  not_found, IDs out of `retired` and back in on the next close. Persistence: round-trip, missing
  key, invalid entries dropped, prune keeps listed snapshots. Core with a fake PTY (as
  `core-restore.test.ts`): history written at close, prelude with separator on reopen, Claude
  resume line typed with `restore.enabled` false, dropped entries' snapshots deleted. Bridge:
  closes recorded as `window`, `app.reopenSession` null when empty. Commands/menu: the new item and
  its keys.
- Integration (`tests/integration/cli.test.ts`): close → reopen, `--json`, helper ID of a
  with-helpers entry, errors, reopen after a run-core restart, fake `claude` resumed.
- E2E (`tests/e2e/reopen.spec.ts`): shortcut reopen with history and separator, selected at its
  row; Close All then one reopen brings the tree; close → reopen → close → reopen; File menu item;
  an agent's close in between does not change what the shortcut reopens; screenshots.

### Files
- Change: `src/core/model.ts`, `src/core/persistence.ts`, `src/core/session-host.ts`,
  `src/core/core.ts`, `src/cli/main.ts`, `src/cli/skill.md`, `src/preload/commands.ts`,
  `src/main/menu.ts`, `src/main/bridge.ts`, `src/renderer/main.ts`, `README.md`,
  `ARCHITECTURE.md`, `AGENTS.md`, tests above. New: `tests/e2e/reopen.spec.ts`, maybe
  `tests/unit/model-reopen.test.ts`.

### Project's user
- PROJECT_USER: a person using the Mindal window (a sidebar of workspaces and sessions, terminals
  on the right) to work with agents, and the agent or person running `mindal` commands in a
  session's terminal.
- USER_FACING: yes

## Tasks

### Task 1: Record closed sessions and reopen them in the Model
- [x] `src/core/model.ts`: exported types `ClosedSession` (saved session + `prev`, `next`, `movedChildren`) and `ClosedEntry` (`by`, `at`, `sessions` in tree order, top first); `ModelState.closed?` (newest first, written only when non-empty); `load` / `exportState` carry it
- [x] `closeSession` records one entry per close before removing (a with-helpers close: the whole subtree; a plain close: the top's children IDs as `movedChildren`; restore line and Claude id from the live maps, left out while still the ones `load` read; `by` = `'window'` only from `closeSession`'s second argument, which the API's `session.close` never passes, else `'agent'`); each kind trimmed to `MAX_CLOSED_PER_KIND = 20`; `closeWorkspace` records nothing and drops that workspace's entries; dropped entries reported through `ModelOptions.onClosedDropped(ids)`; closed IDs stay retired while listed; `isListedClosed(id)`
- [x] `closedEntry({session?, by?})` (the entry holding a closed ID, or the newest one, of kind `by` when given; `not_found` `Closed session not found: <id>` / `No closed session to reopen`) and `reopenSession({session?, by?})` as the architecture says: entry out of the list and its IDs out of `retired`; placement (parent open or not; after `prev`, else before `next`, else last); inner sessions in their tree after the top; moved-up children still under the top's saved parent moved back under it as whole blocks in their saved order, the top placed right before the first of them; shell mode, `exec` null, running, idle, empty bar, no split, unique name, owner and input lock kept, folded only with children; restore line and Claude id not put back; events `session.created` per session in tree order, `session.updated` per moved-back child, one `workspace.updated`; returns the named session or the top
- [x] `src/core/persistence.ts`: `parseSavedState` reads `closed` leniently (not an array → empty; an invalid entry, a `by` that is not `window`/`agent`, a live or twice-listed ID, an unknown workspace, an empty `sessions` → that entry dropped, the file not corrupt); a file without it loads with an empty list; `pruneSnapshots` callers keep live and listed closed IDs
- [x] Unit tests (`tests/unit/model-reopen.test.ts`, `tests/unit/persistence.test.ts`): recording (fields, place, line, Claude id, kind), with-helpers entry, workspace close drops, caps per kind, an agent's close after a window close leaves `closedEntry({by: 'window'})` on the window's entry, placement cases, inner tree, moved-back helpers (and one moved elsewhere left alone), events order, taken name suffixed, exec → shell, folded only with children, `not_found` cases, IDs out of `retired` and back in on the next close, `exportState`/`load` round-trip; persistence round-trip, missing key, invalid entries dropped

### Task 2: Keep the history at a close and reopen through the core and the CLI (user-facing)
- [x] `src/core/session-host.ts`: `close(id, {history: true})` resolves with `serialize(SNAPSHOT_OPTIONS) + cursorBelowContent()` of the output received before the kill, taken before the terminal is disposed (dispose waits for it); without the option unchanged
- [x] `src/core/core.ts`: on `session.closed` of a listed session, its history written to `history/<id>.snap` through the snapshot round chain (pending write kept by ID), otherwise deleted as today; `saveSnapshot`'s "closed while writing" delete skips listed sessions; `onClosedDropped` deletes dropped snapshots through the chain; startup prune keeps listed IDs; shutdown waits for the chain
- [x] `src/core/core.ts`: `session.reopen` handler (reopens one at a time): `closedEntry` → await pending writes → preludes `snapshot + '\x1b[0m\r\n' + reopenSeparator(now()) + '\r\n'` → `model.reopenSession` with the resolved ID → the `session.created` handler starts each host with its prelude; then in the background, for a saved `claude` line with a Claude id whose conversation file exists (`claudeRestoreText`), the resume line typed at the first prompt (`typeLine`, `prompt: true`, `RESTORE_READY_TIMEOUT_MS`, cancelled when the user ran a command or typed first) and `setClaudeSession` after typing; a `claude attach` line typed as it was; nothing else; independent of `restore.enabled` / `restore.commands`; `reopenSeparator(date)` exported (`── reopened · YYYY-MM-DD HH:MM ──`)
- [x] `src/cli/main.ts`: `mindal session reopen [<s>] [--json]` (API `session.reopen {session?}`); `<s>` must be `s_…`, a name refused before connecting with `session reopen takes a closed session's ID (s_…), not a name`; prints the ID (`--json` the session); help text: what comes back (place, history, separator, new shell, Claude resumed, same ID, a with-helpers entry together), the window's shortcut reopens only the window's closes, without `<s>` the newest close of either kind
- [x] Unit tests with a fake PTY (`tests/unit/core-reopen.test.ts`): history written at close and read back as the prelude with the separator; dropped entries' snapshots deleted; a Claude resume line typed with `restore.enabled` false when the conversation file exists in the temp `CLAUDE_CONFIG_DIR`, not typed without it; nothing typed for other lines; a session closed, the core restarted on the same data folder: `history/<id>.snap` still there and the reopen shows the old output
- [x] Integration (`tests/integration/cli.test.ts`): `session close` then `session reopen` → same ID, name, folder; `session read` shows the old output, `── reopened ·` and a new prompt; `--json`; `reopen <helper id>` of a `--with-helpers` close brings back the entry and prints the helper's ID; errors (empty list, unknown ID, a name); reopen after a run-core restart (`session read` shows the old output and the `── reopened ·` separator); `session reopen --help`; a fake `claude` (first on `PATH`, printing its arguments) running in a session whose Claude id was reported by `mindal bar report` under `claudeEnv()`, with the conversation file in the temp `CLAUDE_CONFIG_DIR` and `restore.enabled` false: after `session close` and `session reopen` `session read` shows the fake `claude` started with `--resume <id>` (skipped on Windows, like the other fake-`claude` tests)
- [x] Docs: README's CLI table and a reopen paragraph for agents, `src/cli/skill.md` (`mindal session reopen <id>` brings back a session closed by mistake under its ID; pass the ID you closed; a with-helpers close comes back whole), `ARCHITECTURE.md` (the Model's closed list, `state.json`'s `closed`, the history at close, the reopen flow, the CLI table); skill tests pass

### Task 3: Reopen from the window (user-facing)
- [x] `src/preload/commands.ts`: `session.reopen`, label `Reopen Closed Session`, `Cmd+Shift+T` / `Ctrl+Alt+Shift+T`; `src/main/menu.ts`: File menu item right after `Close Session`; shortcut and menu unit tests updated
- [x] `src/main/bridge.ts`: every close made by `app.closeSession` (Close, Close All, Close Only This Session) calls `core.model.closeSession(params, 'window')`; `app.reopenSession` → `session.reopen {by: 'window'}`, a `not_found` answers `null`; unit tests in `tests/unit/bridge.test.ts`
- [x] `src/renderer/main.ts`: the `session.reopen` command calls `app.reopenSession`; on a session: `state.upsertSession`, `reveal`, `state.select`, focus the terminal; `null` does nothing; renderer state keyed by session ID takes a session that comes back under a removed ID
- [x] E2E (`tests/e2e/reopen.spec.ts`): close by the shortcut, reopen by the shortcut → back at its row, selected, its history and `── reopened ·` shown, a new prompt; a parent with a child and a grandchild closed with `Close All`, one reopen → the three back in their tree; close → reopen → close → reopen of the same session; the File menu item (page menu with `MINDAL_TEST_PAGE_MENU=1`) reopens; an agent's `mindal session close` between a window close and the shortcut does not change what comes back; screenshots
- [x] Docs: README (the keyboard shortcuts table, the reopen paragraph: what is remembered, 20 per kind, across a restart, helpers, the ID, workspace and split cases, Claude resumed regardless of `restore.enabled`), `ARCHITECTURE.md` (the window's reopen), `AGENTS.md` (this plan's link)

### Task 4: Verify everything
- [x] `npm run typecheck`, `npm test`, `npm run test:e2e` pass; look at the screenshots in `test-results/screenshots/`

## Decisions

- Invoked three ways: the File menu item `Reopen Closed Session` right after `Close Session`, the shortcut `Cmd+Shift+T` on macOS and `Ctrl+Alt+Shift+T` on Windows and Linux, and `mindal session reopen [<s>]` (agent API `session.reopen`). Why: `Cmd+Shift+T` is the browsers' and VS Code's reopen key; off macOS `Ctrl+Shift+T` is already New Session, so the reopen adds Alt to Mindal's Ctrl+Shift mapping; the window and the CLI call the same Model operation (the project's rule).
- With nothing to reopen, the window's item and shortcut do nothing (no dialog, the item stays enabled). Why: a dialog for an empty list adds nothing, and the menu has no per-state items today.
- Every session close is recorded as one entry (a with-helpers close is one entry with the whole subtree), marked `window` or `agent` by where it came from; each kind keeps its newest 20 entries on its own; the window reopens only the newest `window` entry; `mindal session reopen` without an ID takes the newest of either kind. Why: agterm's Recent Closed holds 20; agents close their helpers all the time, and without the split their closes would come back on the user's shortcut and push the user's closes out of the list.
- The list survives a restart: saved in `state.json` (`closed`), histories kept in `history/<id>.snap`; an entry dropped past its cap or by a workspace close loses its snapshot. Why: agterm's Recent list and the browsers' closed tabs survive a restart, and the snapshots and state saving already exist.
- A workspace close records nothing and drops that workspace's entries. Why: reopening a workspace is out of scope, and a session cannot come back into a workspace that is gone.
- Helpers closed with a session (`Close All`, `--with-helpers`) come back with it in one reopen, in their old tree; helpers that moved up when it closed alone move back under it when they are still open and still under the parent they moved to. Why: agterm restores a parent's group with one undo; a reopen should undo the close, and a helper the user has moved since is left where the user put it.
- A reopened session keeps its original ID; the ID leaves the retired set while the session is open again and goes back on its next close; an ID is still never given to a different session. Why: agterm's reopen returns the session under its original id; an agent holding the ID reaches the same session again, and parent/owner links of a group reopened together hold.
- Placement: under its saved parent when that parent is open, else top level; after its former previous sibling, else before its former next sibling, else last; never back into a split. Why: like a browser's reopened tab at its old index; joining splits is feature 4.
- A reopened session is always a new shell, also an exec or exited one; its name gets the usual `-2` suffix when taken; owner and input lock are kept; it comes back folded only when it has children. Why: the task asks for a new shell (agterm brings a `--command` parent back as a plain shell); a session without children is never folded in Mindal, so a later helper is not hidden.
- Its terminal shows the history it had at the close, then `── reopened · YYYY-MM-DD HH:MM ──`, then the new shell. Why: worded like the restart separator users already know.
- Claude Code is resumed (`claudeResumeLine`, typed at the first prompt) when it was running at the close with a reported Claude id and its conversation file exists, whatever `restore.enabled` and `restore.commands` say; a `claude attach` line is typed as it was; no other program is run again. Why: the task asks for Claude to be resumed, and `restore.enabled` defaults to false; agterm's reopen does not re-run captured commands.
- `mindal session reopen <s>` takes only a closed session's ID and prints the session it names (a helper of a with-helpers entry brings back the whole entry); without `<s>` it prints the entry's top session; it does not select the session. Why: a script uses the printed ID like `session new`'s; closed sessions have no name lookup; `session new` from the CLI does not select either.
- The skill tells agents to pass the ID of the session they closed to `session reopen`. Why: a bare reopen may bring back a session the user closed on purpose.
- A `state.json` whose list holds more than 20 entries of a kind loads the first (newest) 20 of each, and a listed ID missing from `retiredIds` is added there. Why: the file may be edited by hand; the caps and the rule that a closed ID is never handed out hold from the load on.
- Not done: the `Reopen Closed Session` item is not greyed out when there is nothing to reopen. Why: beyond the task.
- Not done: `Ctrl+Alt+Shift+T` is AltGr+Shift+T on Windows layouts that map AltGr to Ctrl+Alt, where a few layouts type a character. Why: beyond the task; no free Ctrl+Shift letter fits the reopen better.
- Only the window marks a close `window`: the bridge calls `Model.closeSession(params, 'window')` directly; the agent API's `session.close` always records `agent`, whatever its params say. Why: an API client marking its closes `window` would put them on the user's reopen shortcut and into the user's 20 entries.
- The core keeps the `claude` line running in each session (a `claude attach` line included) in memory, whatever `restore.enabled` and `restore.commands` say, and a close records it in its entry (`ModelOptions.reopenLine`) as its resume line (`claudeResumeLine`: the prompt left out), only with a Claude id reported in this run; a `claude attach` line as it is; no other line. Why: the restore line is kept only while `restore.enabled` is on (off by default), but a reopen resumes Claude regardless; the prompt and other programs' lines never reach `state.json` while restore is off.
- A closed session's history is the output received before the kill: the exit line and anything printed after the SIGHUP are left out. Why: the reopened terminal shows what the session showed when it was closed, as a restart shows its snapshot.
- A reopen asked while Mindal shuts down fails with `Mindal is shutting down`. Why: the sessions it would start are killed by the shutdown at once.
- While `restore.enabled` is false, the line a close records loses its leading `VAR=value` words (`withoutAssignments`), the `claude attach` line included; the reopen types it without them. Why: they may hold secrets (an API key), and `state.json` holds no line as typed while restore is off; the resume works without them.
- A running `claude` line sets the session's Claude id to the one it names (none: cleared) whatever `restore.commands` says, not only when restore keeps it. Why: a close before the new Claude's first status line report would otherwise record the previous conversation's id, and the reopen would resume the wrong one.
- At a startup with restore turned off (`restore.enabled: false` in the file), the closed sessions' recorded lines lose their `VAR=value` words too; the lines stay. Why: a close made while restore was on kept them, and turning restore off leaves no line as typed in `state.json`; the reopen still resumes Claude.
- A running exec session whose program is `claude` (`session new --exec "claude …"`) records its resume line (`claudeResumeLine` of the exec line, `VAR=value` words dropped while restore is off) when its status line reported a Claude id in this run; the reopened shell types it. Why: the task asks for Claude to be resumed when it ran in the session, and such a session sends no OSC 633 E line.
- The running `claude` line kept for a reopen is cleared at every end of the line but a job stop's (and the job-control lines', the shutdown's), also when a signal from outside ended it (129/137/143). Why: a reopen happens within the run, so a killed Claude is not running at the close; the restart's keep rule exists because a logout signals Mindal and its programs at once.
- Not done: a report from the closed session's dying processes (e.g. Claude's SessionEnd hook `status set idle --hook`, a last `bar report`, a `nohup`'d child holding `MINDAL_SESSION_ID`) can reach the session reopened under the same ID within moments of the close, resetting its status or bar or clearing its Claude id. Why: tagging every report with a per-start nonce that the Model checks is a protocol change beyond the task; the resumed Claude reports its own state again.
- Turning restore off while Mindal runs (a settings reload whose file sets `restore.enabled: false`) removes the `VAR=value` words of the closed sessions' recorded lines too (`Model.rewriteClosedLines`), and schedules a save. Why: the same rule as at a startup with restore off: `state.json` holds no line as typed while restore is off.
- The `claude` line of the last job the job control stopped (Ctrl+Z) is kept, with its Claude id, across later commands until the end of an `fg`/`%…` that resumed a job; a close with no `claude` line running records it. Why: a Claude stopped, then another command, then `fg` (or a close while it is still stopped) is still running at the close, and the task asks for it to be resumed. The job an `fg` resumes is assumed to be that Claude: with several stopped jobs, an `fg` of another one that ends forgets the Claude's line.
- The entry of a close keeps as its Claude id the one its recorded `claude` line resumes (`ModelOptions.reopenLine` returns the line with that id): for a stopped Claude, its own id, not the session's current one. Why: a later `claude` that reported its id and ended leaves that id on the session, and the reopen would type the stopped Claude's line with the ended conversation's id.
- Not done: a stopped Claude ended other than by `fg` (`kill %1`, `kill -9 <pid>`) is still resumed by a reopen. Why: the shell reports no job's end to Mindal, and recognizing every way of ending a job is beyond the task.
- `ClosedEntry.at` (the time of the close) is kept although nothing reads it yet. Why: entries saved now carry the time of their close for a later list of recent closes, which entries written without it could not show.
- The cap counts closes (20 per kind), not sessions, so a with-helpers entry keeps every session's history; the worst case on disk is 20 entries per kind times their sessions' snapshots (each at most the 10,000-row scrollback). Why: a reopen must bring a with-helpers close back whole, and an entry losing some sessions' history would come back partly blank.
- Not done: a Claude stopped with Ctrl+Z whose shell then moved to another folder is resumed by a reopen in the session's current folder, where Claude may not find the conversation. Why: the restart restore has the same gap for a kept stopped line, and typing a `cd` first would change the folder the user left the session in.
- A `reopenLine` callback that throws at a close is reported (`console.error`) and the entry is recorded with no line. Why: a close must never fail on the line a reopen would type.
- Not done: `tests/unit/core-theme.test.ts` ("uses dark for a missing theme file and notices the file (and its folder) once made") failed once in two full `npm test` runs under load and passed when rerun; the final full run passed. Why: it tests the theme file watching, which this feature does not touch.
