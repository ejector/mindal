# Code and logs in the viewer

## Specification

### Goal
A source, config, text or log file opens in Mindal's viewer over a session, by a click on its path or by `mindal view open`, readable at once and at the right line, without leaving the agent.

### Requirements
- **What opens as text.** Any regular file that is text and is neither markdown nor HTML opens as a *text page*: source code, config, logs, diffs, JSON, plain text. From a Cmd/Ctrl+click on its path and from `mindal view open <s> <file>`. Text is told by the rule the viewer already has: a known text extension, or UTF-8 without NUL characters at its start, or a UTF-16 byte order mark. The viewer's new kind for it is `text`; `file` stays for a clicked picture, sound or video.
- `mindal view open` refuses (exit code 2) a file that is not text (binary), naming why; pictures, sound and video stay refused there as today. A click on a binary shows it in its folder as today.
- **A given line.** `mindal view open <s> <file> --line <n>[:<column>]`; a clicked `path:line:column` passes the same. The line is scrolled to the middle and marked; the column, when given, is marked in it. A line past the end goes to the last line, with nothing marked. A column out of view is scrolled into view sideways too. The same file opened again goes to the newly given line; opened again without a line it keeps its place, its search and following; a change of the file never jumps back to the line. `--line` goes with text files only (exit code 2 with markdown, HTML, a URL or `--js`). The target is taken literally; when `src/a.ts:42` names no file but `src/a.ts` does, the error names `--line 42` (for a markdown or HTML file: open it without the position).
- Markdown and HTML open as today, also from a clicked `plan.md:42` (rendered; the position is only in the strip's name). Markdown over 8 MB, which cannot be rendered, opens as a text page too (today: refused, or only shown in its folder).
- **The page.** Read-only; line numbers at the left that stay while scrolling sideways and are never copied; text in the terminal's font family, font size and theme colours, dark or light, following a change of these settings without losing the place. Selecting and copying work over any range, also over more than a screen, and Select All copies all the shown text.
- **Highlighting** by highlight.js in the terminal theme's ANSI colours, the language told by the file's name or its `#!` line, never guessed from the content. Files up to 1 MB are highlighted; larger ones are plain. The text shows at once, the colours may come a moment later. Bundled: highlight.js's common languages plus Dockerfile, PowerShell, Windows batch, nginx, Protocol Buffers, Dart, Scala, Groovy (Gradle), Elixir, Haskell, CMake, LaTeX. Logs and unknown names are plain.
- **Long lines** run off the right edge and scroll sideways, as in agterm; a Wrap button and the `w` key wrap them at the pane's width and back. A page opens unwrapped. A wrapped line has one number. A very long line (minified code, one-line JSON) does not freeze the page.
- **Logs.** A file counts as a log by its name: extension `.log`, `.out`, `.output` or `.err`, also with a rotation or date suffix (`app.log.1`, `app.log.2026-12-29`), or a base name `syslog`, `*_log` or `*-log`. A log without a given line opens at its end and follows the file: new lines show within about a second and the view stays at the end. Scrolling up (or going to a search match) pauses; the text stays still while the file grows. A line at the bottom of the page says whether it is following, or paused with the number of new lines (only "more" when a log at the size limit is paused) and a button to resume; the End key and scrolling to the end resume too. A log opened at a line starts paused.
- Any other text file opens at its top (or line). Every open text page follows its file as the viewer does today (within about a second, keeping its place), also after a rename over it, a truncation or a rotation; when it is scrolled to its end by hand, it stays at the end as a log does. A deleted file: the text stays with a "file not found" note until the file is back. The search, the selection and the place survive appended lines and, but for a selection in changed text, a rewrite. A page opened over a session that is not shown is at its end or line when it is first shown; one that is hidden and shown again is at its end when it was following, else where it was. Only the user's own scrolling (and a step of the search) pauses or starts following, never a change of the pane's size.
- **Size.** A file of any size opens. Up to 50 MB and 500,000 lines it is shown whole; of a larger one the page holds a part of that size: a log's last part, another file's first part, or the part around a given line, with true line numbers and a note saying which part it is. The end of a part that is not the file's end is no end to follow: scrolling there jumps nowhere and starts no following (except in a page that was following and is paused at the limit: scrolling to its end resumes, as the button does), the note says that the file goes on, and a "Go to end" button and the End key go to the file's real end, for any file, and follow it from there. While a log grows past the limit its oldest lines leave the page. The page's process stays bounded in memory, and the window stays responsive. The 10 MB limit of a clicked text goes away.
- **Search.** Cmd+F on macOS, Ctrl+F elsewhere, while the keyboard is in the viewer, opens a search field at the page's top right (also a Find button at the page's bottom): plain text, upper and lower case the same, every match marked, the current one stronger, "3 of 120", next and previous by Enter / Shift+Enter, buttons, Cmd+G / Shift+Cmd+G (F3 / Shift+F3 elsewhere); it wraps around. Typing moves the view to the current match: the first one at or below the top of the view, or, while the page is at its end, the last one, so that Shift+Enter goes to older ones; a match out of view sideways is scrolled into view. Esc closes it and gives the keyboard back to the text. The field starts from the selected text when it is on one line. The count follows a growing file. In a file shown in part the search covers the shown part, and the count says so. It works on any keyboard layout and also while the viewer's strip has the focus. Rendered markdown, HTML and web pages have no search: Mindal runs nothing in them, and the key stays theirs; the README says so.
- The search field is a part of the page inside the frame, so the viewer's focus rules stay as they are; the app's shortcuts work while the field has the keyboard, and keys never reach the terminal underneath. Cmd+F / Ctrl+F in a terminal goes to its program as today.
- **Isolation.** The text page is Mindal's own page in the sandboxed frame with an origin of its own. Its CSP lets only Mindal's script (a nonce) run and lets it load only from its own viewer's address; the file's content is only ever data. It can read the opened file alone, nothing else of the folder. `window.mindal`, Node and the app's page stay out of reach. Every other page and file of the viewer keeps its rules: a markdown page runs no scripts at all.
- No Open in Browser for a text page, as for clicked files today.
- README, ARCHITECTURE.md, AGENTS.md and `src/cli/skill.md` (agents learn: show code or a log with `view open`, `--line`) say so. No mention of an editor.

### Out of scope
- Editing, file tree, tabs, links inside a text page, a gutter of changes, folding, a view of JSON Lines records.
- CLI commands that control an open page (follow, wrap, search); a CLI option that makes any file a log.
- Text encodings other than UTF-8 and UTF-16 with a byte order mark (legacy code pages).
- Terminal colour codes in a log: they show as the characters they are, as today.
- Text files reached by a link from a markdown or HTML page: they show as before, as a browser tab shows them.
- Search in rendered markdown, HTML pages and web pages; scrolling rendered markdown to a line.
- `mindal view open` for pictures, sound and video.

### Acceptance criteria
- E2E: `mindal view open <s> src/main.ts --line 42` shows the file with line numbers, line 42 in view and marked, keywords coloured with the terminal theme's colour (dark and light screenshots); `session list --json` has `kind: text`, the absolute target and `line: 42`.
- E2E: Cmd/Ctrl+click on `src/main.ts:42:7` opens the same page at the line; on `docs/plan.md:5` the rendered page, as before.
- E2E: a log opens at its end; appended lines show and the view stays at the end; after a scroll up appended lines do not move the text and the button counts them; End resumes. A truncated and a renamed-over log show their new content.
- E2E: Cmd/Ctrl+F opens the field, typing marks matches with a count, Enter and Shift+Enter move, Esc closes the field and not the viewer; typed keys never reach the terminal underneath; Close Session's key closes the viewer while the field has the keyboard.
- E2E: a selection over more than a screen, and Select All, copy the right text without line numbers.
- E2E: a generated log over the limit (e.g. 300 MB) shows its last lines within 2 seconds of the command, with true line numbers once counted and the note; the frame's process stays under 400 MB also while the log grows (measured, numbers in the plan).
- E2E: inside the text page's frame `window.mindal` and `require` are undefined, `parent.document` throws, a fetch of a neighbour file fails, and a file whose content is `</script><script>…` or HTML shows as text and runs nothing.
- E2E: a following log is at its end and still following after another session was selected, lines were appended and its session was selected again; the same after a scroll up keeps the row and stays paused.
- E2E: a search at the end of a log starts at the last match; a match beyond the right edge is scrolled into view.
- E2E: clicking another line of the shown file goes there; `view open` of it again without a line keeps the place; rewriting the file after that keeps the scroll position, the open search and its query. A log opened over a session that is not shown is at its end when the session is selected.
- E2E: a change of the terminal theme recolours the page and keeps the place.
- CLI: `view open` with a binary, a picture, `--line` with a URL or a markdown file, `--line 0` or `--line x` exits with 2; `src/a.ts:42` for an existing `src/a.ts` exits with 2 and names `--line`; a `.txt` file opens.
- Unit tests cover the rows and line index (long lines, CRLF, multi-byte characters over chunk borders, dropping the oldest lines), search, languages by name, the log names, colour codes, the page's responses (ranges, info, line counting), UTF-16 with a byte order mark and the CSP.
- `npm run typecheck`, `npm test` and `npm run test:e2e` pass.

## Architecture

### Project's user
A developer who works with coding agents (mostly Claude Code) in Mindal's terminal window; also the agent that shows them files with `mindal view open`. User-facing: yes.

### Overview
A text file is shown by a page of Mindal's own (the *text page*) that main serves for the opened file's viewer URL. The page's script runs in the viewer's sandboxed, opaque-origin frame (a process of its own), asks its own viewer URL for the file's bytes in ranges, and does everything heavy there: the line index, the highlighting, the search, the drawing of the rows in view. Main only reads ranges and counts newlines. The page follows the file and the terminal's look by asking for a small `info` answer every 500 ms, so a growing log causes no revision, no `session.viewer` event and no reload.

Checked with a prototype (Electron 45, macOS): in a frame `sandbox="allow-scripts"` under `default-src 'none'; script-src 'nonce-…'; style-src 'nonce-…'; connect-src mindal-view://<token>`, a fetch of the page's own URL works, other tokens and the web are blocked, an inline script without the nonce does not run, `CSS.highlights` and `style.setProperty` work; 50 MB arrive in 40 to 85 ms in pieces of 1 to 16 MB, their newlines are indexed in 37 ms and searched in 13 ms.

### Data flow
1. `view.open {target, line?, column?}` or a click (`openPath`) → `openedFileKind(path)` → `Model.openViewer({kind: 'text', target, line, column})` → `session.viewer`. The core gives the viewer a token as today, a scope of the file alone and no file watcher.
2. The window makes the frame (`sandbox="allow-scripts"`) and loads `mindal-view://<token>/<path>` → `core.viewerResponse` → the text page: HTML with the script and style inline under a nonce, and the page's start data as JSON (`<` escaped): the file's name, the position from the Model, the look. Never the file's text.
3. The page asks `?info` → `{size, mtimeMs, ino, encoding, look}`, decides which part of the file to hold, reads it with `?from=<byte>&to=<byte>` in pieces of 4 MB, indexes the rows and draws those in view. For a part that does not start at byte 0 it asks `?lineAt=<byte>` (the number of newlines before it); for a line outside the part `?offsetOf=<line>`.
4. Every 500 ms: `?info` again. Grown, same file, and the bytes before the old end unchanged (the page reads from a little before it and compares) → the new bytes are appended. A file of up to 1 MB is read again whole on any change. Anything else (smaller, another inode, other bytes) → the part is read again, the place kept by row. Missing → the note. Another look → CSS variables. 404 for a closed viewer → the page stops.
5. The same target opened again → a new revision → the window loads the frame's URL again (`load()`, not `app.reloadViewer`), so the page starts afresh at the Model's position; when it has no line, the window leaves the page as it is (it follows its file anyway), unless its load failed. File changes bump nothing, so the two never mix.

### Files
**Build.** `scripts/page-script.mjs` (new): bundles `src/viewer-page/text-page.ts` with esbuild (browser, IIFE, minified, `highlight.js` inside) to a string, as an esbuild plugin and a Vite plugin for imports ending in `?page-script`. Used by `scripts/build-cli.mjs` (run-core), `electron.vite.config.ts` (main) and `vitest.config.mts` (all projects). Nothing is read from disk at run time, so packaging is unchanged. `highlight.js` is a dev dependency (bundled). The CLI bundle must not contain it. Types in a `.d.ts` beside the import, as `raw.d.ts`.

**`src/viewer-page/`** (new; its own tsconfig with DOM types, added to `npm run typecheck`; the modules marked *no DOM* are unit-tested):
- `text-names.ts` (no DOM): `isLogName(name)`; `languageOf(name, firstLine)`: highlight.js language by extension, by whole name (`Dockerfile`, `Makefile`, `CMakeLists.txt`, `.bashrc`, `.env`, …) or by `#!`; null for logs and unknown names.
- `text-rows.ts` (no DOM): `TextRows`, the held text: UTF-8 bytes in one growable buffer and the index of its rows (start byte, line). A line longer than 4096 bytes, or than the wrap width, takes several rows, cut between characters; only a line's first row has a number. `append(bytes)`, `dropLines(n)`, `text(row)`, `lineOf(row)`, `rowOf(line, column)`, `slice(from, to)` (copying: rows of one line joined, lines joined with `\n`, `\r` at a line's end dropped), `setWrap(columns | null)` (cells: tabs to the next stop of 8, wide characters 2). A character cut at the end of a piece waits for its rest.
- `text-file.ts` (no DOM; requests passed in): what part of the file to hold and how to follow it. `MAX_TEXT_BYTES` 50 MB, `MAX_TEXT_LINES` 500,000. UTF-16 bytes (by the byte order mark) are turned into UTF-8 as they arrive. A followed log over a limit drops its oldest lines; while paused at the limit nothing more is read, new lines are only counted by bytes ("more"), and resuming reads the last part again; "Go to end" of any file shown in part does the same. The page knows whether the held part ends at the file's end, and tells "paused at the limit" from "a part that ends before the file's end". One request chain at a time; a slow answer never piles up polls.
- `text-search.ts` (no DOM): `search(rows, query)`: case-insensitive plain text (regular expression escaped, flags `giu`), line by line text decoded in slices of 1 MB with a pause between slices, cancelled by the next query; matches as arrays of line, column, length; at most 1,000,000 (`1,000,000+`). Appended lines are searched alone; dropped lines take their matches along.
- `text-highlight.ts` (no DOM): highlight.js core with the bundled languages; the result's markup turned into runs (start, length, class), never inserted as HTML. Files up to 1 MB (the number is measured and lowered if highlighting takes over about 1 s), again after a change at most as often as it takes.
- `row-view.ts` (DOM): only the rows in view (and a few around) are in the document, each placed absolutely in a tall element; the document itself scrolls, so arrows, Page keys, Home and End are Chromium's own (End does what "Go to end" does when the held part ends before the file's end; in the search field it is the field's). Past Chromium's largest element height the scroll position is scaled. The number is a sticky element drawn by CSS from an attribute (not selectable). The rows that hold the selection's ends stay in the document while they are out of view, so a selection goes on over any distance; `copy` takes the text from `TextRows` by those ends; Select All (the key and the menu's role) marks all. Search matches, the current one and the marked column are drawn with the CSS Custom Highlight API; the marked line is a class. A page without a size yet (its pane is not shown) goes to its end or line at its first size. A zero size is ignored (no new wrapping, no scroll handling); at the next real size, and after any change of size, the end or the kept row is set again. Scroll events count as the user's own only when nothing the page did itself (a size, new rows, a position it set) explains them.
- `text-finder.ts` (no DOM): the current match, where typing and a step take it, the count's text.
- `find-bar.ts` (DOM), `text-page.ts` (the entry): the field, its keys, the bottom line (the part shown, following or paused with new lines, Wrap, Find), the poll. Keys are matched with `matchesAccelerator` of `src/preload/commands.ts` (any keyboard layout). Following: the view is at the end because the file is a log opened without a line, or because a scroll by hand ended there; a scroll up, or a step to a match, pauses.

**`src/core/viewer-text.ts`** (new, plain Node): `textPage(start, nonce)`, `textPageCsp(token, nonce)` (`default-src 'none'`, the nonce for script and style, `connect-src` the viewer's own host, `base-uri` and `form-action` `'none'`, `sandbox allow-scripts`), `textLook(theme, font)`; the answers `?info`, `?from&to` (at most 8 MB per request, a Buffer, the file closed after each read so that a program can rotate it on Windows), `?lineAt`, `?offsetOf` (1 MB at a time, never blocking main for longer than one piece; stopped when the viewer closes or asks again). Highlight classes are mapped to ANSI colours in one table: the bright ones on a dark background, the normal ones on a light one, as rendered markdown does.

**`src/core/viewer.ts`**: `viewerResponse` hands every request of a `text` entry to `viewer-text.ts`: only the opened file is ever served (scope null), 403 for any other path. `clickedFileKind` becomes `openedFileKind`: `markdown` (up to 8 MB), `html`, `text`, `file` (picture, sound, video) or null; used by the click and by `view.open`. `MAX_CLICKED_TEXT_BYTES` and `followedFileLimit` go away. `ViewerEntry` gains `kind`. Linked text files are served as before.
**`src/core/viewer-target.ts`**: the kinds' text for messages and help; `viewerKind` stays the extension rule. **`types.ts`**: `VIEWER_KINDS` gains `text`. **`core.ts`**: `openViewer` takes `line`, `column` (text only) and tells the kind by `openedFileKind` (`file` and null refused with their reasons); `syncViewer` starts no watcher for `text`; the answer's position and look come from the Model.

**`src/cli/main.ts`**: `view open … --line <n>[:<column>]`, checked before connecting (positive whole numbers, not with a URL, `.md`, `.html`, `--js`; the hint for `path:42`); whether a file is text is checked by the core (`invalid_params`, exit 2).

**`src/main/bridge.ts`**: Open in Browser refused for `text`; `reloadForTheme` leaves `text` viewers alone. **`src/renderer/viewer.ts`, `viewer-view.ts`, `styles.css`**: the sandbox (`allow-scripts` for `text`), a new revision of a `text` viewer with a line loads the frame's URL again, without a line the frame is left alone unless its load failed; Cmd+F / Ctrl+F on the strip gives the frame the keyboard and sends the page one message (`postMessage`; the page takes it only from its parent; it carries nothing); the frame's background as for `file`.

### Not changed
Frame navigation rules, `KeyboardHold`, the shortcut table and the menu (search is no app shortcut: in a terminal the key belongs to the program), markdown, HTML and URL viewers, `viewer-scroll.ts`.

### Likely conflicts
Small, local edits in `core.ts` (`openViewer`, `openPath`, `syncViewer`), `bridge.ts`, `src/cli/main.ts` (one command), README, AGENTS.md and ARCHITECTURE.md (the viewer's paragraphs).

### Unverified
Only macOS is tried. On Linux and Windows these stay unverified until CI or a person runs them: Ctrl+F and F3, a log rotated or replaced while it is followed, UTF-16 logs written by PowerShell, the fonts' look, and copying with Ctrl+Shift+C.

## Tasks

### Task 1: The text page's logic and its build
- [x] `scripts/page-script.mjs` with the esbuild and Vite plugins; `highlight.js` as a dev dependency (exact version); wired into `build-cli.mjs`, `electron.vite.config.ts` and `vitest.config.mts`; a test that the CLI bundle has no highlight.js and that the script imports as a JavaScript string
- [x] `src/viewer-page/` with its tsconfig, in `npm run typecheck`
- [x] `text-names.ts`, `text-rows.ts`, `text-file.ts`, `text-search.ts`, `text-highlight.ts` as the Architecture says
- [x] A minimal `text-page.ts` entry that imports them (filled in by Task 3), so that the script builds
- [x] Unit tests: log names and languages; rows (long lines, CRLF, no newline at the end, empty file, multi-byte characters over piece borders, wrap with tabs and wide characters, dropping lines, copying); the part held (whole, end, start, around a line, one giant line), append, rewrite, truncation, another inode, deletion and return, paused at the limit, a part that is not the file's end and "Go to end", a page paused at the limit resumed at its end while a first part is not, UTF-16 both ways, a slow answer; search (case, Cyrillic, special characters, the cap, appended and dropped lines, a cancelled query, a match across rows of one line); highlight runs give back the text exactly
- [x] `ARCHITECTURE.md`, `AGENTS.md` (source layout, tooling note, plan link)

### Task 2: Serve the text page
- [x] `src/core/viewer-text.ts`: the page, its CSP, the look, `?info`, `?from&to`, `?lineAt`, `?offsetOf`
- [x] Viewer kind `text` in `types.ts` and the Model (position kept), `ViewerEntry.kind`, `viewerResponse` for `text` entries; nothing opens as `text` yet
- [x] Unit tests: the CSP, the nonce new for each page, names and start data with `</script>` in them, only the opened file served (a neighbour, `..`, a symbolic link), ranges past the end and over the limit, counting with a small piece size (UTF-8, UTF-16), a missing file, a closed viewer, the look for dark and light themes
- [x] `ARCHITECTURE.md`

### Task 3: Open code by a click and from the CLI (user-facing)
- [x] `openedFileKind` for the click and `view.open`; the old limits removed; no watcher for `text`; the reasons for refused files
- [x] CLI: `--line`, its checks and the hint, the help of `view open`; `src/cli/skill.md` (show code and logs, `--line`, what is refused); the kind `text` where it says `file`; their tests
- [x] `row-view.ts` and `text-page.ts`: rows, numbers, the marked line and column, highlighting after the first drawing, selection, copying, Select All, the look and its changes, the poll with rewritten and deleted files, the first size of a hidden pane, the place kept over hiding, showing and resizing
- [x] Renderer and bridge: sandbox, loading again on a new revision with a line (without one the frame is left alone unless its load failed), no Open in Browser, `reloadForTheme`
- [x] E2E `tests/e2e/viewer-text.spec.ts`: the criteria on opening, clicking, the line again, a rewrite, isolation, selection and copying, the theme; `terminal-links.spec.ts` and `viewer.spec.ts` changed where the behaviour changed on purpose; screenshots in dark and light looked at
- [x] README (Showing pages, Links in the terminal, CLI table), `ARCHITECTURE.md`, `AGENTS.md`

### Task 4: Logs and large files (user-facing)
- [x] Logs open at their end and follow; paused and resumed; the bottom line; the part shown of a large file with true line numbers, its note and "Go to end" (also for files that are not logs)
- [x] Truncation, rotation, a file far over the limit, a line outside the held part
- [x] Measured on generated files (a 300 MB log, a 50 MB log with 500,000 lines, a 30 MB one-line JSON, a 1 MB source file): time to show, the frame's process memory, also while growing fast, main's longest stop; the limits lowered if needed, the numbers in Decisions
- [x] E2E in `viewer-text.spec.ts`: every log criterion, the large log, a log over a session that is not shown, a following and a paused log hidden and shown again, a log over the limit paused, grown and scrolled back to its end
- [x] README (which files are logs, following, limits), `skill.md`, `ARCHITECTURE.md`, `AGENTS.md`

### Task 5: Search and wrapping (user-facing)
- [x] `find-bar.ts` and its keys, also from the viewer's strip; marks; the count, also for a part and a growing file; a step pauses following; the first match by the place of the view (the last one at the end); a match brought into view sideways
- [x] Wrap: the button, `w` (not while a field has the keyboard), a change of the pane's width, the place kept
- [x] E2E: the search criteria (the app's shortcuts and Close Session's key while the field has the keyboard, nothing typed reaches the terminal, a Cyrillic layout's key event, a rewrite with the search open), wrapping in a split
- [x] README (Keyboard shortcuts, where search works and where not, wrapping, "Not verified yet"), `skill.md`, `ARCHITECTURE.md`, `AGENTS.md`; the README's note on running `mindal setup claude` again after an upgrade covers code and logs; the help of `view open` says that a log opens at its end and follows, and which names are logs

## Decisions

- The text page is Mindal's own page with a script in the sandboxed frame, not text drawn by the window or by main. Why: the content stays in a process and an origin of its own; following, search and paused state need a script; main keeps pumping the terminals.
- Only the text page's frame may run scripts, and only Mindal's own by a nonce; it can load only the opened file. Why: the viewer's isolation stays: a file's text is only ever data.
- The page asks for changes itself every 500 ms; a changed text file bumps no revision. Why: a log that grows would reload the frame and send an event twice a second, and a change of the file could not be told from the file opened again at another line.
- A new viewer kind `text`; `file` stays for clicked pictures, sound and video. Why: their frames have different rules, and the kind tells scripts of agents what is shown.
- `--line <n>[:<column>]`, the target taken literally. Why: like agterm; a file name may end in `:42`. A mistaken `path:42` gets an error that names the option.
- Markdown and HTML with a clicked position stay rendered; `--line` refuses them. Why: rendered pages have no lines, and `README.md:42` shows the rendered page today.
- Logs are told by their name (`.log`, `.out`, `.output`, `.err`, rotated ones, `syslog`, `*_log`, `*-log`); any other text stays at its end once it is scrolled there. Why: agterm follows `.log` and `.out`; Claude Code writes the output of its background tasks to `.output` files; following from the end gives other growing files the same without an option.
- Up to 50 MB and 500,000 lines are held, a larger file in part, with a note. Why: agterm refuses text over 4 MB and shows a log's last 5,000 lines; drawing only the rows in view makes far more cheap (50 MB is read and indexed in about 0.1 s), and a file that is refused is of no use.
- Long lines are not wrapped at first; a button and `w` wrap them. Why: like agterm and code editors; log lines are often read by their start.
- The search field is inside the page. Why: the frame keeps the keyboard, so the viewer's focus rules and the terminal's keys stay as they are.
- Cmd+F / Ctrl+F is no app shortcut. Why: in a terminal the key belongs to the program (readline, vim).
- While the page is at its end a search starts at the last match, else at the first one in view. Why: in a log the latest error is the one looked for.
- The same text file opened again without a line keeps its place. Why: other viewers keep their scroll position too.
- Highlighting is by the file's name or `#!` line only. Why: guessing from the content is slow and often wrong.
- UTF-16 files with a byte order mark are shown. Why: Windows PowerShell writes such logs, and a clicked one shows today.
- Files up to 1 MB are highlighted. Why: highlighting 1 MB takes 0.04 to 0.2 s (TypeScript, CSS, JSON, XML, bash, YAML, markdown; Node 25 on an Apple silicon Mac), well under the 1 s allowed.
- A file up to 1 MB stays plain when its long words (runs of letters, digits, `_`, `$`, `.` and `-`) are too much for highlight.js: when the squares of the lengths of its words add up to more than 2^27, e.g. one word of 11,585 characters. Why: several of its grammars take the square of a word's length (64 KB of one character: ini 16 s, java 13 s, typescript 10 s), and the page stands still meanwhile; at the limit ini takes 0.6 s and java 0.8 to 1.4 s, C and C++ up to 2 s for eight words of 4,096 characters with only spaces between them. Minified scripts and base64, whose `+` and `/` part the words, stay coloured; a long hexadecimal string leaves its file plain.
- Not done: C and C++ files that are hundreds of KB of words of 100 characters and more with nothing but spaces between them still take seconds to highlight (1 MB: 14 s). Why: no such source file is known; ordinary words take 0.13 s for 256 KB.
- "Paused at the limit" is a page whose held text ended at the file's end until the file outgrew the limits, also a page that never followed. Why: scrolling to that end started following before the file grew, and goes on doing so.
- A held part that starts or ends inside the file starts and ends at a whole line, unless one line is all it holds. Why: a cut line looks like a line of the file.
- When a file changed while the part around a line was read, the line is looked up again; when it starts elsewhere now, the part is dropped and read anew at the next poll. Why: the part's line numbers would come from the old text; a log that only grew keeps its lines' places and opens at once.
- The start of a line that was the file's end is taken off the page when the rest of that line does not fit. Why: it is a cut line then.
- The line a page is opened at stays, cut, when it alone is longer than the room left for it. Why: it is the line asked for.
- A lone `\r` breaks no line, and a line break at the file's end starts no empty line. Why: line numbers match compilers and `wc -l`; an empty last line under a followed log says nothing.
- The page's script carries highlight.js's licence text. Why: the licence asks for it in every copy, and the script is a copy.
- A range over 8 MB is refused, not cut. Why: fewer bytes than asked tell the page that the file got shorter.
- A viewer counts the lines of its file once at a time; a count that was stopped answers `null`, and the page asks again at its next poll. Why: a page loaded again leaves its old count behind, and reading a large file twice helps nobody.
- The page is served also while its file is missing. Why: it shows the note and then the file once it is back, also after the window was loaded again.
- Comments are drawn in the muted text colour of rendered markdown, not in bright black. Why: bright black is hard to read on many dark themes.
- The font list reaches the page as data, and its script sets it; the colours stand in the style. Why: a font list is free text and could break the style, while colours are checked hex values.
- A file that cannot be read is refused with "Cannot read", and a picture, sound or video with a reason of its own. Why: "not a text file" would send the reader the wrong way.
- The marked column is one character, drawn like a block cursor; columns are counted in UTF-16 units. Why: one character shows the exact place without hiding the text; compilers for JavaScript and TypeScript count this way, and for plain ASCII every way is the same.
- A line past the file's end shows the last line, with nothing marked. Why: the file got shorter since the position was printed; a mark would name the wrong line.
- All rows have one height, a whole number of pixels (1.4 text sizes), and a tab is 8 cells wide. Why: a row's place is then a product, also in a file of 500,000 lines; the terminal's tabs are 8 wide.
- The page's height ends at 16,000,000 px; more rows scale the scroll position. Why: Chromium cannot lay out much taller elements, and a large text size reaches that with the 500,000 lines held.
- With a scaled scroll position the page keeps the exact place it went to, and draws there, until the user scrolls. Why: the scale changes with every appended row, and a place read back from the rounded position would creep by rows within minutes while a paused log grows.
- A click on the strip's name goes back to the line the page was opened at; without a line it does nothing. Why: a text page has no links to come back from.
- Colours that arrive while a mouse button is down are drawn after it is released. Why: they replace the text, and setting the selection again ends the drag's selecting in Chromium.
- A new terminal theme or font does not reach a page while its file is missing. Why: the look comes with the file's info; it is applied once the file is back.
- The limits stay at 50 MB and 500,000 lines. Why: measured (Apple silicon Mac, the built app, from the start of `mindal view open`): a 300 MB log shows its last lines after 0.25 to 0.4 s and their numbers after 0.6 s, the part around line 1,500,000 after 0.9 s, a 50 MB log of 500,000 lines after 0.35 s, a 30 MB one-line JSON after 0.4 to 0.9 s, a 1 MB source file with its colours after 0.4 s. The frame's process takes 185 to 200 MB with 50 MB held (96 MB with an empty page); while the log grows by 3 MB/s and by 21 MB/s at most 252 MB, by 85 MB/s 279 MB. Main's longest stop was 14 ms.
- The frame's memory is measured in an app that Playwright does not drive. Why: Playwright's inspector keeps the bodies of the page's requests in the frame's process (up to 550 MB were seen with it, 279 MB without).
- A scroll position is taken as the user's when the page's height is the one it was last drawn at and the page itself did not set the position. Why: a new size, new rows or a new font move the position too, and must not pause or resume.
- The bottom line always shows, with the Wrap and Find buttons at its right. What it says about the file stands at its left only when there is something to say: always for a log; for other text while it is followed, when lines came, or when a part is shown. Why: the buttons must be found on every page; "Paused" under source code that was read to its end says nothing.
- The bottom line is one row, cut at its end when it does not fit (the whole text is its tooltip). Why: its height must not change while the text is read.
- In a narrow pane the count of matches is cut (the whole text is its tooltip), and the bottom line's space and then its buttons get smaller. Why: every button stays in reach with four sessions side by side.
- The part's note names the part and the file's size, not the part's own size. Why: the line numbers show what is held; a part may end at the limit of lines as well as of bytes.
- Cmd+Down on macOS does what End does. Why: it is the End of keyboards without that key.
- While a page goes to the end of a large file, its text stays until the last part is read. Why: a jump to the end of the held part first would show a place nobody asked for.
- Only a scroll up stops a page on its way to the end of a large file, and the held text then stays. Why: a scroll down, or the rest of its movement when End is pressed, is no wish to stay.
- Up to 1,000,000 matches are kept, not 100,000. Why: with fewer, a search at the end of a large log would often find none of its last lines ("INFO" stands in every one of 500,000); a million take 12 MB, and searching 50 MB takes 0.15 s in slices of at most 5 ms.
- When there are more matches than are kept and none of the kept ones lies where the search looks, typing moves nothing; only a step goes to a kept one. Why: the first letter of a word would throw a reader at a log's end into its middle.
- More letters look from where the search began, not from the match found meanwhile; a step or a scroll sets a new start. Why: "er" typed at a log's end must still find the last one, which may stand before the last "e".
- Opening the field marks the last search's matches and moves nothing. Why: a glance at the field must not pause a followed log; the first step or letter goes to a match.
- Esc selects the current match in the text. Why: the place stays visible once the marks are gone, and can be copied; browsers do the same.
- The field opened again after Esc takes up the match it was closed at as the current one, without moving the view; once the reader went elsewhere, the matches are only marked. Why: the selection that Esc made is not one made by hand, and must not lead back to an old match or pause a log that is followed again.
- The keys for the next and the previous match also work while the field is closed: they open it and step, from the match it was closed at, a selection or the view. Why: a first press that only opens the field looks like a key that did not work.
- A search starts at the first row that shows, also one whose corner lies under the field. Why: the reader sees that row; at a file's top it is line 1.
- When another part of a large file takes the held one's place, no match is the current one, and the next step starts from the view. Why: the same index is an unrelated line there; the part's line numbers may still be being counted.
- The field covers the page's top right corner, and its height is left free above the text. Why: the first lines can be scrolled out from under it, and nothing moves when it opens.
- After a rewrite the current match is the one at the same place, or the next one, without moving the view. Why: the text must stay where it is read.
- Of a row with more than 400 characters only the matches near the page's width are marked. Why: a one-line JSON has rows of 4,096 characters, and 112,000 marks stopped the page for 2.6 s at each scroll; with this at most 0.07 s.
- Wrapping a text again for a new size is done at once up to 2 MB, and once the size has stayed for 150 ms over that; no slices. Why: measured in the page with 50 MB held: 0.06 to 0.08 s for ASCII, 0.25 s for Cyrillic, while a divider moves nothing but the one wrap at its end.
- The place kept over changes of the size and of wrapping is the one before the first of them. Why: a row of a wrapped line starts elsewhere at each width, and a place taken anew each time would creep up the line.
- The window tells a text page when its pane is hidden and shown (`postMessage`), and the page goes back to its place itself; what changes meanwhile is drawn in the first frame after it. Why: a hidden page keeps its `clientHeight` while its scroll position is 0, without an event, and Chromium brings that position back on some machines only (not on the CI's three systems). The page took it for the user's scroll to the top: a log was no longer followed, and any text lost its place.
- Lines wrap at the page's width by the cells of the terminal's grid, between any two characters, at least 20 cells wide. Why: a row's place stays a product; terminals wrap the same way.
- Page Down, Page Up and Space move by a page of text also when the text is higher than an element may be; the wheel moves up to 3 times as far there. Why: Chromium's own page would skip lines (a 50 MB log wrapped in a narrow pane is 1.5 times as high as the largest element); the wheel shows every line it passes.
- The search's keys are matched in the page and are no app shortcuts; pressed in the strip, Cmd+F / Ctrl+F reaches the page as an empty message. Why: the message can do nothing but open the field, so any page may get it.
- Not done: stepping past the first 1,000,000 matches, whose rows are not marked either. Why: beyond the task; a longer query has fewer.
- Not done: a paused page at the end part of a large file that is rewritten keeps its place by its distance from the part's start, not by its line number, which is not known yet. Why: a large log is appended or rotated, hardly ever rewritten.
- Not done: search in rendered markdown, HTML and web pages. Why: Mindal runs no script in them; the README says so.
- Not done: rendered markdown is not scrolled to a clicked line. Why: beyond the task.
- Not done: terminal colour codes in logs are shown as characters. Why: beyond the task.
- Not done: `mindal view open` for pictures, sound and video. Why: beyond the task.
- Not done: a CLI option to follow a file whose name is not a log's. Why: scrolling it to its end, or "Go to end" for a large one, follows it.
- Not done: CLI commands to follow, wrap or search an open page, and a view of JSON Lines records, as agterm has. Why: beyond the task.
- Not done: the zoom keys do not change the viewer's text, only the terminals'. Why: as with rendered markdown today.
- Not done: legacy text encodings show replacement characters. Why: beyond the task.
- Not done: Linux and Windows are not tried (see Architecture, Unverified). Why: only macOS is at hand.
- Not done: `mindal view open src/a.ts#L42` (also `:42-50`, `(42,7)`) answers "File not found" without naming `--line`, though a click opens these forms. Why: beyond the task; the form agents print most, `path:42`, gets the hint.
- Not done: `--line` with a markdown file over 8 MB, which opens as text, is refused as for any markdown. Why: beyond the task; the option is checked by the name, before connecting.
- Not done: nothing on a large log's page leads to the file's start; `--line 1` does. Why: beyond the task.
- Not done: a log may stay paused when Resume is clicked while the smooth scroll of a Page Up is still running; a second click follows it. Why: seen in tests only, a fraction of a second after the key.
- Not done: a permanent test of the search field and the bottom line in panes narrower than half of a split. Why: looked at once at 250, 200 and 160 px, where every button is in reach.
