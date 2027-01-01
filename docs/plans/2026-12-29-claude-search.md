# Search in Claude conversations

## Specification

### Goal
A person who remembers what was said, not what the session was called, types a few words in Mindal and opens the Claude Code conversation where they were said, whatever project it belongs to.

### Requirements
**What is searched**
- The conversations of every project: `<Claude config folder>/projects/<folder>/<uuid>.jsonl`. Files deeper than that (subagent transcripts, which `claude --resume` cannot open) are left out.
- What the user wrote: prompts, prompts typed while Claude was working (`queued_command` attachments of the user), the arguments of slash commands, `!` commands. What Claude wrote: its text answers.
- Not searched: titles, tool input and output, thinking, texts nobody in the conversation wrote (meta entries, task notifications, messages of other agents, command output, system reminders, API error messages) and compaction summaries (they repeat the conversation).

**Words**
- Several words: a conversation matches when all of them occur in what was said in it, in any order. A word matches inside a longer word too (a word's stem finds its forms). `"…"` finds an exact phrase; spaces in it match any whitespace, line breaks included.
- Upper and lower case are the same, in Cyrillic too; `е` and `ё` are the same. Special characters are plain text.

**Results**
- One row per conversation: its title (as in the `Claude Sessions` submenu; without one, the beginning of the first searched text in it), project folder, age, and a piece of the text around the match with the found words marked, and who said it (You or Claude). The piece comes from the message with the most of the words, the newest of those.
- Conversations with all the words in one message come first, then those with the words in different messages; each group newest first. At most 200 rows are shown; the status line gives the full count.
- The newest conversations are read first and rows appear as they are found. Once the user has moved to a row, the active row stays on that conversation wherever it moves in the list; until then the first row is active. While files are still being read, the status line says so. Typing on replaces the search under way: the old rows are dimmed at once and cannot be opened; the new query's rows (or none yet) replace them about 100 ms after its search starts at the latest, and it starts 80 ms after the last key. Late results of an older query are ignored.
- A message added to a running conversation is found by the next search.
- With no words typed, a short hint that says what is searched (what you and Claude wrote, in every project); with nothing found, `No conversations found`.

**The window**
- `Search Claude Conversations…` in the Edit menu, Cmd+Shift+F on macOS, Ctrl+Shift+F on Windows and Linux (VS Code's Find in Files), from a terminal, the sidebar and a viewer.
- A field at the top centre of the window with the list below it. Up/Down (wrapping), Page Up/Down move the active row, Enter or a click opens it, Escape or a press outside closes. Closed without opening anything, the keyboard goes back to where it was. While it is open nothing typed reaches a terminal, also when an agent selects or creates a session. Close Session (Cmd+W / Ctrl+Shift+W) closes the search and no session.
- Opened again, it holds the last words, selected, and their results are searched anew.
- Reloading the window ends the search.

**Opening a conversation**
- Opening closes the search, selects the session and gives its terminal the keyboard.
- Already open in a Mindal session that still runs it: Mindal switches there (the submenu's rule, background conversations included). As for the submenu, Mindal knows this only for a session whose Claude reports to it (`mindal setup claude`) or was started by a line naming the conversation; the documentation says so.
- Otherwise a new session in the conversation's own folder runs `claude --resume <id>` (`claude attach <job>` for a running background conversation). It opens in the workspace whose folder is the conversation's folder or its closest parent; without one, in the selected workspace; with no workspace at all, in a new one named after the folder.
- The conversation's own folder is the one its file is kept under, not the last folder Claude moved to. When it no longer exists (a removed git worktree), the row says `folder deleted` and the session starts in the workspace's folder: Claude Code finds a conversation by its id from any folder.
- When the conversation is gone, an error message shows and the search stays open.

**Limits**
- Claude's files are only read. Nothing is written to disk (no index) or sent anywhere; queries and texts are never logged.
- Main stays responsive while searching: terminals keep printing and taking keys.

### Out of scope
- A CLI command: the `Claude Sessions` submenu has none either, and an agent can search the files itself.
- Conversations inside WSL when Claude's config folder is there, as in the submenu.
- Reading a conversation inside Mindal; search in session names or terminal output.

### Acceptance criteria
1. Unit: over generated files in two project folders, words said by the user or Claude are found, and words that occur only in a tool result, thinking, a meta entry, a task notification, a compaction summary, a title or a subagent file are not. A queued prompt and slash command arguments are found; a conversation started with a slash command has a title.
2. Unit: several words, a phrase over a line break, letter case and `е`/`ё` in Cyrillic, characters special in a regular expression, the order of the two groups, the marks and the text piece, the 200-row limit; the active row stays on its conversation while rows arrive above it.
3. Unit: an appended message is found by the next search, reading only the new bytes; a newer search stops the older one and the older one reports nothing more.
4. Unit: the conversation's folder is the one its file is kept under when Claude changed folders; the workspace choice (same folder, closest parent, selected, none).
5. E2E: the shortcut opens the search from a terminal; typing finds conversations of two projects with title, folder, age and marked text; Down and Enter resume one with `claude --resume <id>` (a fake `claude`) in its folder; the new session is selected and its terminal has the keyboard; the old terminal got none of the typed text; Escape gives the keyboard back to the terminal.
6. E2E: a conversation already open in a session is switched to, with no second `claude` started. Unit: a background conversation opens with `claude attach`.
7. E2E: a conversation whose folder was removed says `folder deleted` and is resumed in the workspace's folder.
8. Measured on generated data (240 files, about 0.9 GB): the first rows (within a second), the whole first search and a later one, and main's longest event-loop delay meanwhile, which stays under 50 ms. The numbers are in the plan's Decisions.
9. After the E2E runs, Claude's files in the temp config folder are byte for byte the same.
10. `npm run typecheck`, `npm test` and `npm run test:e2e` pass; the screenshots of the search look right; the documentation describes it.

## Architecture

### Project's user
A person who runs Claude Code agents in the Mindal desktop app (macOS, Linux, Windows), works in many project folders, and remembers what was said in a conversation rather than what the session was called. User-facing: yes.

### Overview
The search runs in main, over async reads in short slices, with the conversations' text kept in memory while the search is in use. The page asks with one request per query and gets the growing result list as messages. New logic lives in new modules; the shared files get small hooks.

```
page: claude-search-view.ts ── app.searchClaude {search, query} ──▶ bridge.ts ──▶ core.searchClaude ──▶ claude-search.ts (files, text)
      claude-search-model.ts ◀── CLAUDE_SEARCH_CHANNEL {search, …} ◀──                                  └▶ claude-search-query.ts (words, piece)
      Enter ── app.openClaude {claude, workspace} ──▶ bridge.ts (openClaudes, workspace choice, new session, typeCommand)
```

### Core (host-free)
**`src/core/claude-sessions.ts`** (local refactor, behaviour unchanged): the read of a file that only grew (`readEntry`: inode, size, tail check, `readLines`, scanner snapshot) becomes reusable for another scanner, e.g. `readSessionFile(file, old, makeScanner)` over a small `LineScanner<State>` interface (`feed`, `snapshot`). `SessionScanner`, `FileInfo`, the title rule (`sessionTitle`: `title ?? lastPrompt ?? firstPrompt`; `sessionTime`: the activity time capped by mtime) and the rule of a project folder's name (`isClaudeProjectName`) are exported. The submenu's listing keeps its cache, limits and tests.

**`src/core/claude-search-query.ts`** (no Node APIs, pure)
- `parseSearch(text): SearchTerm[]`: words split at whitespace, a `"…"` that starts a word is one phrase (an unclosed quote runs to the end; a quote inside a word is plain text), NFC, duplicates dropped; each a `RegExp` with flags `giu`: characters escaped, `е`/`ё` as `[её]`, whitespace in a phrase as `\s+`. Empty text gives no terms; the first 1000 characters and 30 terms count.
- `matchConversation(messages, terms): {together: boolean, message, snippet: {text, marks: [start, end][]}} | null`: null unless every term occurs in some message; `together` when one message has all of them. The message shown is the newest one with all the terms, else the newest one with the most terms. The piece is about 200 characters around the closest group of matches, whitespace collapsed, cut at word boundaries with `…`, never inside a surrogate pair; `marks` are offsets into it.

**`src/core/claude-search.ts`** (plain Node)
- `saidIn(entry): {who: 'user' | 'claude', text} | null`, pure, the rules of what counts:
  - `type: "user"`, not `isMeta`, `isSidechain`, `isCompactSummary`, no `origin` or `origin.kind === "human"`, content a string or text blocks (none when a block is a `tool_result`; blocks starting with `<system-reminder>` dropped). A text starting with `<command-name>`/`<command-message>` gives its name and `<command-args>`; `<bash-input>` its inner text; other Claude Code wrappers (`<local-command-…>`, `<bash-stdout>`, `<bash-stderr>`, `<task-notification>`, `<system-reminder>`) nothing. Blocks at its start that an IDE, a teammate or a hook put there (`<ide_opened_file>`, `<ide_selection>`, `<ide_diagnostics>`, `<teammate-message …>`, `<user-prompt-submit-hook>`) are dropped, the text after them kept. Any other `<…>` text (a user's own HTML) counts as typed; `<pasted_content …>` tags are dropped, their text kept.
  - `type: "attachment"` with `attachment.type "queued_command"`, `commandMode "prompt"`, not `isMeta`, `origin` absent or human: `prompt` (a string or text blocks).
  - A text that is only `[Request interrupted by user]` (or `… for tool use`) gives nothing: Claude Code writes it.
  - `type: "assistant"`, not `isSidechain`, not `isApiErrorMessage`, its model not `<synthetic>`: its text blocks.
- `ConversationScanner` (a `LineScanner`): wraps `SessionScanner` (title, activity), collects the messages (NFC), a title from the first of them when `SessionScanner` gives none, and the folder: the last `cwd` that encodes to the name of the folder holding the file (by prefix for names over 200 characters, where the shortest such `cwd` counts), else the first `cwd`, else null. A cheap text check before `JSON.parse`, as `SessionScanner.feed` does: tool results and service entries are not parsed.
- `class ClaudeSearch { constructor(configDir: () => Promise<string>, options) }`
  - `search(query, onUpdate, signal): Promise<void>`: lists `projects/*/<uuid>.jsonl` (stat), newest mtime first; for each file takes its text from memory or reads it (a grown file from its old end; one shared read per file), matches it, and calls `onUpdate({rows, found, read, total, done})`: at once for the first rows, 100 ms after the start at the latest (with no rows when none are found yet), then at most every 100 ms, and at the end. Checks `signal` between files (a file whose read has begun is read to its end), and gives the event loop a turn (`setImmediate`) after 8 ms of matching. An aborted search calls `onUpdate` no more. Unreadable files and folders are skipped. The rows' folders are checked at most two at a time, without holding a row back; the last update waits for them at most 100 ms.
  - Rows: together first, then newest activity first (ties by id), 200 kept; `found` counts all. A conversation is counted once per id (the newest file wins).
  - `folderOf(id): Promise<{cwd: string | null} | null>`: the conversation's folder, from memory or its file (`cwd` null when the file names none or cannot be read); null when there is no such file.
  - `dispose()`: ends the searches and drops the text.
  - The text is dropped `releaseMs` (5 minutes) after the last search or `folderOf` (an unref'ed timer) and when a file is gone.
- No text or query in an error or a log line.

**`src/core/types.ts`**: `ClaudeSearchRow {id, title, folder: string | null, deleted: boolean, mtime, who, snippet, marks}` (`folder` as shown: `~` for the home folder; `deleted`: the folder does not exist, checked for the rows sent; false until that check is done) and `ClaudeSearchUpdate {rows, found, read, total, done}`.

**`src/core/core.ts`**: `searchClaude(query, onUpdate, signal)` and `claudeFolder(id)` next to `claudeSessions`, over one `ClaudeSearch(resolveClaudeConfigDir, {home})`, which reads nothing before the first search; shutdown disposes it. Not in `dispatch`: the agent API does not change.

### Main
**`src/main/claude-workspace.ts`** (no Electron): `workspaceFor(folder, workspaces, selected): WorkspaceId | null`: the workspace whose folder equals or is the closest parent of `folder` (the selected one, then the first, on a tie), else `selected`, else null. Compared by path parts with the OS's rules (Windows ignores case); the caller passes each workspace under its real path and the one it was given. `FolderPaths.resolve(folders)`: their real paths, null for a missing one, looked up one at a time for all calls together; those without an answer within a second in all are left out.

**`src/main/bridge.ts`**
- `app.searchClaude {search: number, query: string}`: aborts the window's search under way and starts this one; its updates go out through the option `sendClaudeSearch({search, ...update})`; answers at once. An empty query only aborts. `reset()` and `dispose()` abort. A failure is sent as `{search, failed: true}`.
- `app.openClaude {claude, workspace: id | null}` → `{session}`: checks the id (UUID); `openClaudes([id])` → the open session; else `core.claudeFolder(id)` (`not_found`: `This conversation no longer exists`); the workspace by `workspaceFor` over the paths `FolderPaths` gives, else the first one (none at all: `createWorkspace`, named after the folder, `default` when no folder is known); a new session there with the conversation's folder as `cwd`, or the workspace's own when that folder is missing or unknown; then `typeCommand` with `claude --resume <id>` or `claude attach <job>`. The command text is shared with `resumeClaude` by a small private method (`typeResume`). `claudeSessionsGate` (tests) holds this method back too.

**`src/preload/messages.ts`, `index.ts`, `api.d.ts`**: `CLAUDE_SEARCH_CHANNEL`, `ClaudeSearchMessage`, `onClaudeSearch`. **`src/main/ipc.ts`**: `sendClaudeSearch` to the window's contents.

**`src/preload/commands.ts`**: `claude.search`, `Search Claude Conversations…`, `Cmd+Shift+F` / `Ctrl+Shift+F` (works in a viewer's frame through the shared matcher). **`src/main/menu.ts`**: the item at the end of Edit, after a separator.

### Renderer
**`src/renderer/claude-search-model.ts`** (no DOM): the query, the search number, the rows, the active row and the status text. `type(query)` gives the next search number, `stop()` the one that ends the search when the panel closes; `receive(message)` ignores any other number. The old rows stay, marked stale (dimmed, not openable), until the first update of the new query, so the list does not flicker. The active row follows its conversation's id while rows arrive; until the user moves it, it stays on the first row. Status: hint, `Searching…` until the files are listed, `Searching… 120 of 240`, `1 conversation`, `3 conversations`, `Showing 200 of 345 conversations`, `No conversations found`, `No Claude conversations on this computer`, `Searching failed`.

**`src/renderer/claude-search-view.ts`** (DOM): `ClaudeSearchView` with `open()`, `close()`, `isOpen`, `receive()`, `debug()`. A panel fixed under the title bar, centred, about 640 px wide and no wider than the window, `role="dialog"`; an input (`role="combobox"`, `aria-activedescendant`) that keeps the focus, a `listbox` of two-line rows (title, folder and age; `You:`/`Claude:` and the piece with `<mark>`s, set with `textContent` only) and a status line. The query is sent 80 ms after the last key. Keys handled in the field: Up, Down, Page Up, Page Down, Enter, Escape (not during IME composition); Tab does nothing. Mouse: hover does not change the active row, a click opens the pressed row. Escape gives the focus back to the element that had it; when that was in the terminal area, or does not take it, the selected session's pane gets it. A press outside closes and leaves the focus where the press put it; when the press gave it to nothing (the title bar), it goes back as after Escape (as `popup-menu.ts` does), and the title bar does not drag the window while the panel is open (`claude-search-open` on the body); the focus going elsewhere in the page closes the panel; the window losing the focus does not. Opening is refused while another open request is under way (a second Enter).
- `ago()` from `context-menu.ts` for the age.

**`src/renderer/main.ts`**: makes the view; `claude.search` opens it (or selects its text when open); `session.close` closes it first; `state.onChange`'s `terminals.focus()` is skipped while it is open; a row's opening calls `app.openClaude` and waits for the session (`whenKnown`); then the panel closes and the session is unfolded to (`reveal`) and selected (`selectSession`); an error shows its message and leaves the panel open; when the panel was closed meanwhile, nothing is selected; `mindalDebug.claudeSearch` for the tests. **`src/renderer/styles.css`**: a block of its own at the end.

### Tests
- Unit: `claude-search-query.test.ts`, `claude-search.test.ts` (generated files in a temp folder; bytes read through the existing counter), `claude-workspace.test.ts`, `claude-search-model.test.ts`, cases in `bridge-claude.test.ts` (search messages and numbers, abort, open/resume/attach/deleted folder/no workspace), `menu.test.ts`, `shortcuts.test.ts`.
- E2E: `tests/e2e/claude-search.spec.ts` with a temp `CLAUDE_CONFIG_DIR`, generated conversations and a fake `claude` that prints its arguments and folder (skipped on Windows where it needs POSIX). Hashes of the prepared files before and after.
- Measurement: `scripts` are not added; the generator and the measurement run from the scratchpad against the built core module, the numbers go to `## Decisions`.

### Likely conflicts with the other branches and `main`
`src/renderer/main.ts` (focus and `runCommand`), `src/main/bridge.ts` (method switch, header comment), `src/preload/{commands,messages,index}.ts`, `src/main/menu.ts`, `styles.css`, and the lists in `AGENTS.md`, `ARCHITECTURE.md`, `README.md`. The viewer's keyboard fix (848a75a, `KeyboardHold`) takes the keyboard only while the viewer's frame is the page's active element; an open search field is that element instead, at once when it opens, so the two do not fight (checked in `claude-search.spec.ts` right after a viewer's page has loaded).

## Tasks

### Task 1: Find words in conversations' text
- [x] `src/core/claude-search-query.ts`: `parseSearch` and `matchConversation` as the architecture describes
- [x] `tests/unit/claude-search-query.test.ts`: several words, order, a word's stem, a phrase over a line break, an unclosed quote, letter case and `е`/`ё` in Cyrillic, decomposed characters (NFD), characters special in a regular expression, `together`, the newest message chosen, marks' offsets, the piece's length, word cuts and surrogate pairs

### Task 2: Read the conversations of all projects
- [x] `src/core/claude-sessions.ts`: the grown-file read reusable with another line scanner; its own tests pass unchanged
- [x] `src/core/claude-search.ts`: `saidIn`, `ConversationScanner`, `ClaudeSearch` (`search`, `folderOf`, the release of the text); the row types in `src/core/types.ts`
- [x] `src/core/core.ts`: `searchClaude`, `claudeFolder`, the release at shutdown
- [x] `tests/unit/claude-search.test.ts` over generated files: acceptance criteria 1, 2 (groups, 200 rows), 3 and the folder part of 4; a deleted folder; a missing config folder; an unreadable or half-written file; an update without rows after 100 ms when nothing is found yet; the text released and read again; a file is read once for two searches at the same time; no query or text in anything logged
- [x] Measure on generated data (the scratchpad's generator `/private/tmp/claude-501/s/238599488602/scratchpad/gen.mjs`, folder `gen` beside it): the first rows for a word of recent conversations (within a second), the whole first search and a later one, the longest event-loop delay, heap; a run takes about a minute at most. Record the numbers in `## Decisions`; the longest delay stays under 50 ms

### Task 3: Main's side: search messages and opening
- [x] `src/main/claude-workspace.ts` with `tests/unit/claude-workspace.test.ts` (same folder, closest parent, a sibling with the same prefix, ties, selected, none, Windows paths)
- [x] `src/main/bridge.ts`: `app.searchClaude`, `app.openClaude`, aborts on reset and dispose; `src/main/ipc.ts`; `CLAUDE_SEARCH_CHANNEL`, `ClaudeSearchMessage`, `onClaudeSearch` in `src/preload/`
- [x] Cases in `tests/unit/bridge-claude.test.ts`: updates carry their search number, a new search ends the old one, an empty query, a failure, open already, resumed in the conversation's folder and the right workspace, attached when in the background, deleted folder, conversation gone, no workspace

### Task 4: The search window (user-facing)
- [x] `claude.search` in `src/preload/commands.ts` and the Edit menu, with cases in `shortcuts.test.ts` and `menu.test.ts`
- [x] `src/renderer/claude-search-model.ts` with `tests/unit/claude-search-model.test.ts`: numbers, the active row kept by id, stale rows of an older query not opened and gone with the first update of the new one, also when it has no rows, wrapping and pages, every status text
- [x] `src/renderer/claude-search-view.ts`, its styles and its wiring in `src/renderer/main.ts` (focus rules, Close Session, `mindalDebug.claudeSearch`)
- [x] `tests/e2e/claude-search.spec.ts`: acceptance criteria 5, 6, 7 and 9; opened from a viewer's frame and from the sidebar; an agent's `session new` and `session select` while it is open leave the keyboard in the field; Close Session closes only the search; the keyboard after a press on the title bar and after Escape when an agent selected another session meanwhile; the last words on opening again; screenshots of the results, the empty state and nothing found
- [x] Look at the screenshots and fix what looks wrong

### Task 5: Documentation
- [x] `README.md`: the search (what it covers and what not, `mindal setup claude` for knowing an open conversation, a deleted folder) and the shortcut in the table
- [x] `ARCHITECTURE.md`: the components, `app.searchClaude`, `app.openClaude`, the channel, the memory and slices, focus rules, tests
- [x] `AGENTS.md`: the plan in the list, the new files in the source layout, the notes on the new tests
- [x] The design doc's shortcut table (`docs/plans/2026-12-07-mindal-design.md`), if it lists later shortcuts too (it does not: it holds the initial set, so it stays as it is)
- [x] `npm run typecheck`, `npm test` and `npm run test:e2e` pass

## Decisions
- No index on disk and no separate thread: main reads the files in async slices and keeps the extracted text in memory while the search is in use. Why: measured on generated data (240 files, 907 MB, warm file cache, Node 25), a full read takes 0.2 s with a byte filter and 0.7–0.8 s over whole lines as strings, with an event-loop delay of 6 ms at most; a query over the extracted text takes 2–6 ms, so reading the files again for every typed letter would be a hundred times slower. A real history of the same size (counts only) gave 0.8 s and 43 MB of heap for 21 million characters. An index on disk would be a second copy of private conversations, and a thread needs a bundle of its own that loads from `app.asar` on every OS.
- Subagent transcripts are left out. Why: `claude --resume` cannot open them; they are about 1,680 of 1,920 files and 60 % of the bytes.
- Tool input and output, thinking, meta entries, notifications, messages of other agents and compaction summaries are left out. Why: nobody in the conversation wrote them, and they would bury what was said.
- Prompts queued while Claude worked and slash command arguments are searched. Why: the user typed them, and most queued prompts are stored nowhere else.
- All words must occur in the conversation, not necessarily in one message; conversations with all of them in one message come first, each group newest first. Why: remembered scraps may come from different messages, while a long conversation holds almost any two common words.
- Words match inside longer words. Why: Russian and other inflected words are remembered in another form.
- Cmd+Shift+F / Ctrl+Shift+F and an item in Edit. Why: like VS Code's Find in Files; Cmd+F / Ctrl+F stays free for the viewer's search.
- A resumed conversation opens in the workspace of its folder or the closest parent folder, else the selected one. Why: a git worktree under a project belongs to that project's workspace.
- A conversation whose folder is gone is resumed in the workspace's folder. Why: Claude Code 2.1.358 finds a conversation by its id from any folder, in `-p` and interactive mode (checked with a temp config); about a fifth of the conversations of a history with many worktrees are of this kind.
- Not done: a CLI command for the search. Why: the `Claude Sessions` submenu has none either, and the agent API stays unchanged.
- Not done: conversations kept inside WSL. Why: Mindal reads the Claude config folder of its own system only, as for the submenu.
- Not done: saying in the row of a deleted folder where the session will start. Why: beyond the task.
- At most about 50 characters of a piece stand before the found words, the rest after them; near the end of a message the piece is shorter instead. Why: a row's line is narrower than the piece, so words in its middle would be cut off.
- When the words of a message are too far apart for one piece, it is taken where the most of them stand together, the closest such place. Why: one piece keeps a row to two lines.
- A quote starts a phrase only at the start of a word; inside a word it is plain text. Why: `size="12"` is found as it is typed.
- The search's cost, measured with the built core module on the generated data (240 files, 907 MB, warm file cache, Node 25, a busy machine): the first rows of a first search after 10 ms, the whole first search in 1.2–1.8 s, a later search in 3–9 ms, the longest event-loop delay 6 ms, 15 MB of heap with the text of all conversations. In the app, on the same data and seen from the page: the first rows 96 ms after typing (80 ms of it the typing pause), the whole first search in 1.6 s, main's longest event-loop delay 5.6 ms. Why: acceptance criterion 8 asks for the numbers; a cold file cache was not measured.
- A file whose read has begun is read to its end, also when its search is aborted; the search ends after it. Why: its text is what the next search needs, so typing on does not start a big file over with every letter.
- `[Request interrupted by user]` (and `… for tool use`) and messages with the model `<synthetic>` are not searched. Why: Claude Code writes them itself, and they would match common words in many conversations.
- Only the first 30 terms and the first 1000 characters of a query are searched; the rest is ignored. Why: with a long text pasted into the field every word is a term, and matching one long conversation against 1000 words held main for 283–459 ms (the limit is 50 ms); 30 words take about 10 ms in 1,000,000 characters, given the limit on their matches (below).
- No row waits for the check whether its folder exists: it is sent with `deleted: false` and corrected in a later update; the last update waits for the checks at most 100 ms. A check without an answer is not started again, by a later search either, and at most two run at once. Why: a folder on a dead network share answers after seconds or minutes, and each such check holds one of the four threads that Node reads files with. While two folders do not answer, the other deleted ones are not marked.
- For a project folder whose name Claude Code cut (over 200 characters) the conversation's folder is the shortest of those that match it. Why: every folder inside the project matches the cut name too.
- Opening a conversation waits at most a second in all for its folder and the workspaces' folders. A conversation's folder without an answer counts as unknown: the session starts in the selected workspace, not in the one the folder belongs to. Why: a folder on a dead network share answers after minutes, its workspace is most likely on the same share, and starting a session there would hold main. The selected workspace's own folder is not checked: when it is on that share too, the session holds main as New Session there does.
- One folder lookup runs at a time, for all openings together: while one has no answer, a later opening waits for it within its own second and then goes on without its folders. Why: each lookup holds one of the four threads Node reads files with, two of which the search's own folder checks may hold already. Until the old lookup ends, the folders of other conversations count as unknown too.
- A workspace is matched by its folder's path as given as well as by its real path. Why: a deleted folder has no real path, and behind a link or a mapped Windows drive the workspace's real path looks different.
- When the selected workspace was closed meanwhile and no other holds the folder, the conversation opens in the first workspace. Why: a new workspace is made only when there is none at all.
- With no workspace at all, a conversation whose folder is gone opens in a new workspace named after that folder, in the home folder; so does one whose folder does not answer. The new workspace is named `default` only when the conversation's file names no folder. Why: a workspace needs a folder that exists, the folder's name says more than `default`, and Mindal's own first workspace is `default` in the home folder.
- A failed search is not logged, the window only gets `failed`. Why: an error's text may hold the query.
- A folder too long for its row is cut at its start; every other text ends with an ellipsis. Why: the end of the path names the project, and the starts of most project paths are the same.
- Closed from the terminal area, the search gives the keyboard to the selected session's pane, not to the very element that had it. Why: focusing a pane selects its session, so an older pane of a split would undo a selection an agent made meanwhile; a viewer's page needs more than the focus on its frame.
- The status text of the older query stays with its dimmed rows until the first update of the new one, and the keys move nothing over them. Why: a status that changes twice with every typed letter flickers.
- Words without anything to search (a lone quote) show the hint. Why: a quote begins a phrase, and `No conversations found` would show before its first word.
- A conversation whose opening is still under way when the search is closed is not selected; its session waits in the sidebar. Why: the terminal in use must not change under the user's typing.
- A click opens the row that was pressed, also when rows found meanwhile have moved it before the release. Why: rows arrive every 100 ms, and the click would go to nothing or to another conversation.
- Tab stays in the field; Page Up and Page Down stop at the ends of the list. Why: a dialog keeps the keyboard, and lists in VS Code page this way.
- The session of an opened conversation shows in the sidebar: folded sessions above it unfold. Why: as Next Blocked or Done Session does.
- Not done: an Enter pressed while the rows are still the older query's is not remembered until the new rows arrive. Why: beyond the task; a second Enter opens the row.
- The wider the stretch from the first to the last found word, the less text stands before it in the piece: both fit in about 70 characters, and at least 10 are allowed before the first word. Why: a row shows 90 to 100 characters of the piece on macOS and fewer in the wider fonts of Linux, and the last word was cut off while up to 50 characters stood before the first one.
- While the search is open the title bar does not drag the window. Why: a drag region swallows the press, which has to close the search, as for an open menu.
- While rows arrive the list follows the active row only when the whole of it was in sight. Why: else each update pulls the list back from under the wheel.
- `MINDAL_TEST_CLAUDE_SESSIONS_GATE` holds back the opening of a found conversation too. Why: a test must close the search while the opening is under way, and one gate is enough.
- When one conversation id has files in two project folders, only the newest file is searched. Why: Claude Code 2.1.358 makes no second file: `claude --resume <id>` from another folder, after the conversation's own folder was removed, appends the new prompts to the same file under the old project folder (checked with a temp config, interactive).
- The closest place of the words in a message is looked for among a limited number of their matches: the first 10,000 and, when they are not all of them, up to 10,000 more from just before the first place where all the words have occurred. Why: 26 single letters in one message of 1,000,000 characters held main for about 380 ms and 30 common words for about 136 ms; both take about 10 ms now. A rare word that comes late in such a message still shows, a closer place further on may be missed.
- Blocks that an IDE, a teammate or a hook put before a prompt are not searched, the prompt after them is; other tags count as the user's own text. Why: the user did not type them, and a selection or an opened file's name would match in many conversations.
