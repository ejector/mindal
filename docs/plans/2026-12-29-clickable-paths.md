# Clickable paths and links in the terminal

## Specification

### Goal
Cmd+click (Ctrl+click on Windows and Linux) on a URL or a file path printed in a terminal opens it: the page in the browser, the file in Mindal's viewer.

### Requirements
- While the modifier (Cmd on macOS, Ctrl elsewhere) is held and the pointer is over a link in a terminal, the link is underlined and the pointer is a hand; pressing or releasing the modifier over it changes this at once. While the keyboard is outside the app's page (a viewer's frame in another pane, another window), the underline follows at the next mouse movement, and a click with the modifier still opens the link, by the mouse event's own modifier state; the underline never sticks. It stays while the program goes on printing. Without the modifier nothing looks or behaves differently, and a plain click selects text as before.
- An `http://` or `https://` URL in plain text opens in the default browser through the same check as OSC 8 links. Trailing punctuation and an unbalanced closing bracket are not part of it.
- A path is text that names an existing file or folder. Main checks it; a missing one is no link (not underlined), as in VS Code.
  - Forms: absolute, `~/…`, relative (`src/a.ts`, `./a`, `../a`), a bare name (`README.md`, `Makefile`) when it is an existing regular file. A folder needs a separator in the text (so the word `src` alone is no link, `src/` and `docs/plans` are). A text of only separators and dots (`/`, `//`, `..`) is no link.
  - Positions: `path:42`, `path:42:7`, `path:42-50` (line 42), `path(42)`, `path(42,7)`, and Python's `"path", line 42`. The whole text with its position is the link, and a position ends it whatever follows: `src/a.ts:42:import x` (`grep -n`, `rg`) links `src/a.ts:42`, `src/a.ts:42:7:text` links `src/a.ts:42:7`. `src/a.ts:text` (`grep -r`) links `src/a.ts`.
  - Surroundings that are not part of a path: quotes, brackets (`Read(src/a.ts)`), a leading `@`, `key=`, trailing punctuation, box-drawing characters. A path that itself contains brackets (`app/[id]/page.tsx`) works. A path with spaces works in quotes, in parentheses, or with `\ ` escapes (not on Windows).
  - The `a/` and `b/` prefixes of `git diff` header lines are dropped when the path with them does not exist.
- A relative path is looked up in the session's current folder, then in the root of the git work tree that holds that folder (git prints paths from there), then in the workspace's folder; the first that exists wins.
- A URL or path that the terminal soft-wrapped over several rows is one link, underlined on all its rows. Lines a program broke itself are separate, since nothing marks them (as in VS Code): a URL broken that way opens only as far as its row goes.
- Clicking a file:
  - The viewer opens over that session with it: markdown and HTML as `mindal view open` shows them (HTML scripts off), and text (code, logs, config), pictures, sound and video as the viewer already shows linked ones.
  - The clicked line and column are kept on the session's viewer (`line`, `column`; null without a position), whose kind is `file` for anything but markdown and HTML, and shown in the strip's name (`main.ts:42`). Nothing scrolls to the line yet.
  - A file the viewer cannot show (another binary format, a font, markdown over 8 MB, or text over 10 MB) is shown in its folder in the OS's file manager. It is never opened or run.
- Clicking a folder shows it in the file manager, selected in its parent folder, and never opens it (a macOS app is a folder).
- An OSC 8 hyperlink with a `file:` URL of this machine opens the way a path does (today it does nothing); every other OSC 8 link stays as it is.
- In a program that tracks the mouse (Claude Code's fullscreen mode, vim, htop) a click with the modifier on a link opens it, and the program does not get that click; every other click goes to the program as before. A selection never starts from such a click.
- Windows: `C:\…`, `C:/…`, and Git Bash's `/c/…`, WSL's `/mnt/c/…` and Cygwin's `/cygdrive/c/…` name files of that drive. Other absolute POSIX paths, and `~/` in a WSL session, name files Mindal cannot reach: no link. A network path in any spelling (`\\server\…`, `//server/…`, `\\?\UNC\server\…`), also one a relative path resolves to, is looked up only when the workspace's folder is on the same server: looking it up sends the user's credentials to that server, and a program's output can name any server, also as the session's current folder.
- The page sends texts and gets back only which of them are links; it never reads files. Main checks the path again at the click; when the file has gone meanwhile, the window shows its usual error message.
- Works in every pane of a split, over the scrollback, in the alternate screen, in a locked session and in an exited one.
- README, ARCHITECTURE.md, AGENTS.md and `src/cli/skill.md` say so.

### Out of scope
- Line numbers, highlighting, scrolling to the line, following logs, search in the viewer, opening code from `mindal view open` (the next feature). `mindal view open` keeps refusing what it refuses today.
- Any other program for a clicked file; any mention of an editor.
- Paths that a program itself broke over lines; Linux files of a WSL distribution; paths on a remote machine (ssh).
- The viewer's keyboard focus rules.

### Acceptance criteria
- E2E: `printf` of a URL, Cmd/Ctrl+click calls `shell.openExternal` with it; without the modifier nothing opens and nothing is underlined; with the modifier the link is underlined.
- E2E: Cmd/Ctrl+click on relative `src/main.ts:42:7` opens the viewer over that session with the file's text, and the session's viewer in `mindal session list --json` has the absolute target, `line` 42 and `column` 7. A markdown file shows rendered.
- E2E: a missing path is not a link; a path wrapped over two rows is one link; a binary file and a folder call `shell.showItemInFolder` with their absolute path and open no viewer; `shell.openPath` is never called.
- E2E: while a program tracks the mouse, a modifier click on a link opens it and the program receives no mouse report for it; a plain click still reaches the program.
- Unit tests cover link detection (each form above, wide characters, wrapping), path resolution per OS (Git Bash, WSL, network paths, git root, workspace folder), the bridge's methods and the refused cases.
- `npm run typecheck`, `npm test` and `npm run test:e2e` pass.

## Architecture

### Project's user
A developer who works with coding agents (mostly Claude Code) in Mindal's terminal window. User-facing: yes.

### Data flow
1. The pointer moves over a row of a terminal. xterm.js asks the view's link provider for the row's links. The provider joins the row with the rows it is soft-wrapped with, finds candidates in the text (`findLinkCandidates`) and sends the path candidates to main in one `app.findPaths`.
2. Main (bridge → core) looks each path up (`findTerminalPath`: `stat` only) and answers `file`, `folder` or null for each. The provider keeps the candidates that are links (`pickLinks`) and gives them to xterm.js with cell ranges.
3. xterm.js reports the hovered link; the underline and the hand follow the modifier.
4. A click with the modifier: a URL → `app.openLink` (as now); a path → `app.openPath {session, path, line?, column?}`. Main resolves the path again and opens the viewer over the session, or shows the file or folder in the file manager.

### Files
**`src/core/terminal-links.ts`** (new; no Node APIs, no DOM: the renderer imports it)
- `findLinkCandidates(text, {windows}): LinkCandidate[]`. A candidate: `{start, end, kind: 'url', url}` or `{start, end, kind: 'path', path, line, column}`; `start`/`end` are offsets into `text` and cover the position suffix.
- URLs first: `https?://` up to whitespace, a quote, `<`, `>`, a backtick, `|` or a box-drawing character; trailing punctuation and unbalanced closing brackets cut; it must parse with `new URL`. No path is searched inside a URL.
- Paths: for each stretch of text, several readings from the widest to the narrowest (the content of quotes or parentheses with spaces; the token without wrapping punctuation, `@`, `key=`; the pieces between brackets and commas), each with and without a position suffix (`:L`, `:L:C`, `:L-M`, `(L)`, `(L,C)`, `", line L`; what follows a position is not read, and a reading that ends at a colon covers `path:text`). `file:` URLs are read as paths. On `diff --git`, `---` and `+++` lines also the reading without `a/` / `b/`. Linear scanning, no backtracking regexes; at most `MAX_LINK_TEXT` characters and `MAX_PATH_CANDIDATES` candidates.
- `pickLinks(candidates, found: (PathKind | null)[]): Link[]`: URLs and the found paths that are links (a folder only when its text has a separator); overlapping ones: the longer wins (then the one with the position).

**`src/core/terminal-paths.ts`** (new; plain Node)
- `terminalPathCandidates(text, context): string[]`: the absolute paths a printed path may name, in order, pure. `context`: `platform`, `home`, `hostname`, `folders` (current folder, git root, workspace folder), `networkHost` (the workspace folder's server, or null), `wsl`. Handles `~/`, `file:` URLs of this machine, the drive mapping of Git Bash, WSL and Cygwin (shared with `parseOsc7`: a `windowsDrivePath` helper taken out of it), drive-relative and device paths refused, network paths in every spelling, also resolved ones and the folders themselves, only on the workspace folder's server.
- The network rule is applied to the current folder first: one on another server is dropped before `gitRoot` or anything else reads the disk.
- `gitRoot(folder)`: the nearest folder upwards holding `.git` (a file or a folder), or null.
- `findTerminalPath(text, context): Promise<{path, kind: 'file' | 'folder'} | null>`: the first candidate that exists as a regular file or a folder (links followed).

**`src/core/types.ts`, `src/core/model.ts`**: `VIEWER_KINDS` gains `file` (another file shown as the viewer shows a linked one: text, a picture, sound, video). `Viewer` gains `line: number | null`, `column: number | null` (1-based, from a clicked `path:line:column`; null otherwise). `Model.openViewer` takes them (positive integers, `column` only with `line`; null for a URL). The same target keeps the viewer with `revision + 1` and takes the new position. The API's `view.open` (`viewerKind`) still opens only markdown, HTML and URLs and passes no position.

**`src/core/viewer.ts`**: `clickedFileKind(path): Promise<'markdown' | 'html' | 'file' | null>`: what the viewer opens a clicked file as; null when it cannot show it: not a regular file, markdown over `MAX_MARKDOWN_BYTES` (8 MB), text other than HTML over `MAX_CLICKED_TEXT_BYTES` (10 MB: the frame lays out the whole text and loads it again at every change of the file; measured, see Decisions), or a content type (`viewerContentType` over its first bytes) that a frame does not draw (fonts, wasm, unknown binaries).

**`src/core/core.ts`**: `findPaths(session, texts): Promise<(PathKind | null)[]>` and `openPath(session, text, position): Promise<{shown: 'viewer' | 'folder', path}>` (resolves again; opens the viewer when `clickedFileKind` allows it, else tells the caller to show it in its folder; error when nothing is there). WSL sessions are told by the hosted session's shell (`wsl.exe`, `isWslBash`).

**`src/main/bridge.ts`**: `app.findPaths {session, paths}` → `{found}` (at most `MAX_PATH_CANDIDATES` strings of at most 4096 characters), `app.openPath {session, path, line?, column?}` → `{ok}`; `shown: 'folder'` → `showItemInFolder` (never `openPath`/`openExternal`). `app.openViewer` (Open in Browser) refuses a `file` viewer: opening it by its address could run it.

**`src/renderer/link-text.ts`** (new, no DOM): the soft-wrapped rows around a buffer row joined into one text (bounded), and text offsets turned into cell positions (wide characters, combining characters, the blank cell before a wrapped wide character), over a small interface that xterm.js's buffer satisfies.

**`src/renderer/terminal-links.ts`** (new, DOM): `TerminalLinks`, one per `TerminalView`.
- Registers the provider. It answers at once from `PathAnswers` (`path-answers.ts`), which keeps main's answers per path (a bounded number): a row redrawn by busy output gets its links from them, so the underline does not blink and no click is lost. An answer older than 2 s is given as well and refreshed from main in the background.
- `askAgain` makes xterm.js's linkifier ask for the links at the pointer anew: when an answer of main changes what is known (a late first answer, a file that was created, another folder), when the modifier is pressed over a still pointer, when the pointer comes back, when rows were drawn without a link under the pointer, and when the text at the pointer is not the one its links were found in (xterm.js itself asks again only when all rows of the link were drawn). See Decisions for why the `provideLinks` callback is not called a second time.
- The modifier: one `LinkModifier` for the page (window `keydown`/`keyup`/`mousemove` in the capture phase, `blur` and an opened viewer clear it) that tells the views; the hovered plain link's `decorations` follow it. OSC 8 links keep xterm.js's own look.
- Click: activates on the primary button with the modifier only. A `mousedown` with the modifier over a link (plain or OSC 8) is stopped at xterm.js's screen element, after its linkifier has seen it and before its mouse reporting and selection do; the terminal still takes the focus.
- OSC 8 `linkHandler`: `file:` URLs → `app.openPath`, others → `app.openLink` as now.
- Errors go to the window's error message.

**`src/renderer/viewer.ts`, `styles.css`, `main.ts`**: `viewerLabel` adds the position (`main.ts:42`), redrawn at every change of the viewer (the same file clicked at another line, or opened again without one); a `file` viewer has no Open in Browser. Its frame has the terminal's background and the `color-scheme` (light or dark) of the terminal theme: Chromium draws a plain-text page in the colour scheme of its frame, so the text is readable in every theme. Light or dark is decided by markdown's rule (`isLightTheme`), moved from `markdown.ts` to `terminal-theme.ts` so that the window does not import the markdown renderer; `mindalDebug.link(session)`: the hovered link's text and whether it is underlined (E2E).

### Not changed
The CLI's commands, `mindal-view:` serving, scopes, frame rules and focus rules.

### The viewer's keyboard focus (PR #44)
The PR is part of `main` (848a75a), on which this branch is based. A viewer opened by a click takes the keyboard from the terminal as any viewer does, so `KeyboardHold` covers it; nothing here changes the focus rules.

### Unverified
Only macOS is tried. On Linux and Windows these stay unverified until CI or a person runs them: Ctrl+click, showing a file in Explorer or the Linux file manager, links in ConPTY's wrapped rows, and Git Bash, WSL, Cygwin and network paths (unit tests with an injected platform only).

## Tasks

### Task 1: Find links in text and look paths up
- [x] `src/core/terminal-links.ts`: `findLinkCandidates` and `pickLinks` as the Architecture says, linear and bounded
- [x] `src/core/terminal-paths.ts`: `terminalPathCandidates`, `gitRoot`, `findTerminalPath`; the drive mapping taken out of `parseOsc7` and shared with it, its behaviour unchanged
- [x] `src/renderer/link-text.ts`: soft-wrapped rows joined into one text, offsets turned into cells
- [x] Unit tests: every form, surrounding and position of the Specification, the text that Claude Code, `tsc`, `git diff`, `grep -n`, Python and `ls` print, wide characters and wrapping, URLs with brackets and trailing punctuation, a long line without separators in linear time; paths per OS (Git Bash, WSL, Cygwin, network, device paths, `file:` URLs with a host), git root, workspace folder, order, missing files, a FIFO; a current folder on another server causes no file system call
- [x] `ARCHITECTURE.md` and `AGENTS.md` (source layout, renderer modules tested without DOM, the link to this plan)

### Task 2: Open a path through main
- [x] Viewer kind `file`, `line` and `column` in `types.ts` and `Model.openViewer`; every place that switches on a viewer's kind checked (`bridge.ts`, `viewer-protocol.ts`, `cli/main.ts`, `renderer/viewer.ts`); `mindal view open` refuses the same targets as before
- [x] `clickedFileKind` in `viewer.ts`; the 50 MB limit for text measured with a generated log (time to show, whether the window stays responsive, also while the file grows) and lowered if needed, the numbers in the plan's Decisions
- [x] `Core.findPaths` and `Core.openPath`
- [x] Bridge: `app.findPaths`, `app.openPath`; Open in Browser refused for a `file` viewer
- [x] Unit tests for the Model, `clickedFileKind` (binary, oversized, fonts, JSON, pictures, `.md`, `.html`), the core over temp folders (`cwd`, git root, workspace folder, a file gone before the click) and the bridge (limits, wrong parameters, `showItemInFolder` with the absolute path, `openPath`/`openExternal` never called, a locked session, an exited one)
- [x] `ARCHITECTURE.md`: the methods, the viewer's fields and kind

### Task 3: Cmd+click in the terminal (user-facing)
- [x] `src/renderer/terminal-links.ts`: provider, modifier, click, OSC 8 `file:` links; used by `TerminalView`; the modifier tracked once per page
- [x] The `mousedown` with the modifier over a link kept from the program and the selection, focus and pane activation kept
- [x] `viewerLabel` with the position, kept right when the same file is opened again with another position or none; the frame's background and `color-scheme` for `file` viewers after the terminal theme; no Open in Browser; `mindalDebug.link`
- [x] E2E `tests/e2e/terminal-links.spec.ts` for every E2E acceptance criterion, plus: pressing and releasing the modifier over a still pointer, a missing name that becomes a link after its file is created (hovered, over 2 s, created, another row and back once), an OSC 8 `file:` link, a click in the unfocused pane of a split; `shell` functions replaced in main; screenshots of an underlined link and of an opened source file (dark and light theme, the frame's computed `color-scheme` checked)
- [x] README (a section on links in the terminal, the shortcuts table, Showing pages), `src/cli/skill.md` (paths and URLs an agent prints are clickable, absolute paths are safest; the viewer's `kind` `file`, `line` and `column`), `ARCHITECTURE.md`, `AGENTS.md` (E2E notes, source layout)
- [x] README's "Not verified yet" list and this plan name what stays unverified on Linux and Windows (Architecture, Unverified)
- [x] `npm run typecheck`, `npm test`, `npm run test:e2e`

## Decisions

- Relative paths are looked up in the session's current folder, then the git root that holds it, then the workspace's folder; the first that exists wins. Why: git prints paths from the root also in a subfolder; VS Code tries the command's folder and the workspace the same way.
- Only existing files and folders are links; missing ones are not underlined. Why: like VS Code; a link that does nothing misleads.
- A bare name is a link when it is a regular file, a folder only with a separator in the text; a text of only separators and dots is none. Why: `ls` and `git status` print bare file names, while words such as `src` or `test` are mostly prose.
- A position ends the link whatever follows it. Why: `grep -n` and `rg` print the matched line right after it.
- Soft-wrapped rows are joined; lines that a program broke itself are not. Why: like VS Code; nothing marks such breaks, and a joined URL could be a wrong address.
- A folder is shown in the file manager, selected in its parent, never opened. Why: a macOS app is a folder and opening it runs it.
- A new viewer kind `file` holds every clicked file that is neither markdown nor HTML; `mindal view open` keeps refusing those. Why: the viewer's scheme already serves them for linked files; the command for them belongs to the feature that shows code and logs.
- Files the viewer cannot show: unknown binaries, fonts, wasm, markdown over 8 MB (the renderer's limit), text over 10 MB. Why: a frame would download them or show an error page; the frame lays out the whole text and loads it again at every change, and logs of tens of MB are common.
- The limit for text is 10 MB, not the 50 MB planned first. Why: measured on macOS with generated logs (and one-line JSON), opened by `app.openPath`; "growing" is a line appended five times a second, so a reload every 0.5 s. 10 MB: shown whole in 0.6 to 0.9 s, 0.3 to 0.9 GB in the frame's process, growing 1 to 2 GB (4.3 GB in one run), and 0.3 GB again 10 s after the last line. 20 MB: 1.3 s, 0.6 to 1.3 GB, growing up to 3 GB. 50 MB: 2.2 s (JSON 6 s), 1.7 GB (JSON 3.4 GB), growing 7 GB, and the page never finishes loading while the file grows. The window stays responsive at every size (the frame has a process of its own; the window's page never stopped for more than 15 ms, main for 150 ms).
- The scroll position of a clicked text of 5 MB or more can be lost while its file changes several times a second (on a busy machine from 5 MB, always at 20 MB). Why: a reload then starts before the last one has ended; following logs is the next feature.
- An open `file` viewer of a text stops following its file while the file is over the limit: the page keeps what it shows, and follows again once the file is under it (a truncated or rotated log). Pictures, sound and video have no limit. Why: every reload lays out the whole text again, so a log that grows past the limit would reach the sizes measured above; an error page would replace text that is still readable.
- A session that never started a shell in this run (an exited one restored at the start) counts as a WSL session by the shell it would start now: its own, else `terminal.shell`. Why: the shell it ran in is not saved, and `~/` of a WSL session must not be looked up in the Windows home folder.
- HTML has no limit of its own for a click. Why: `mindal view open` shows it at any size, and reports with pictures inside are large.
- The clicked position is kept on the viewer (`line`, `column`) and shown in the strip's name; nothing scrolls yet. Why: the feature that shows code and logs uses it.
- A `file` viewer's frame has the terminal's background and the theme's light or dark `color-scheme`. Why: Chromium draws a plain-text page in its frame's colour scheme; on a white page in the app's dark scheme the text would be white on white.
- Open in Browser is refused in main for a `file` viewer. Why: opening a script by its `file:` address could run it.
- With the modifier over a link the press is not sent to a program that tracks the mouse, nor does it start a selection; Shift is not needed. Why: the mouse protocol carries no Cmd, so the program would take it for a plain click and could open the link a second time; VS Code needs no Shift either (agterm does).
- OSC 8 links with a `file:` URL of this machine open like paths. Why: they lie over the text of the path, which would otherwise stay dead under them; `ls --hyperlink` and `rg` print them.
- Links are looked up on hover with or without the modifier, with main's answers kept and refreshed in the background. Why: like VS Code; the underline then follows the modifier at once and does not blink under busy output.
- On Windows a network path in any spelling is looked up only when the workspace's folder is on the same server; the session's current folder is held to the same rule. Why: looking it up sends the user's credentials to a server that printed text (also OSC 7) can name.
- Git Bash's, WSL's and Cygwin's drive paths are mapped as OSC 7 folders are; other Linux paths of WSL are no links. Why: the distribution's name is not known, and the current-folder rule already ignores them.
- The branch is rebased on `main` with PR #44 (848a75a). Why: this work changes code beside the viewer's keyboard focus, and one history without conflicts is easier to merge.
- Not done: scrolling to the line, line numbers, highlighting and following logs. Why: the next feature.
- Not done: Linux and Windows are not tried (see Architecture, Unverified). Why: only macOS is at hand.
- Not done: the text colours of a text file linked from an HTML page in the viewer (probably white on white in the app's dark scheme). Why: beyond the task.
- `findLinkCandidates` takes an optional `within` (a part of the text) and gives only the candidates that touch it. Why: a long wrapped line has more words than `MAX_PATH_CANDIDATES`, and only the hovered row's are asked for.
- `terminalPathContext` builds the context of `terminalPathCandidates`. Why: the rule that a current folder on another server is dropped before `gitRoot` reads the disk is then in one tested place.
- `path#L42` and `path#L42-50` are positions too. Why: file mentions (`@src/a.ts#L42-50`) and links to code on the web are written so, and without it the whole text would be no link.
- A backslash ends a URL. Why: it is no URL character, and JSON printed in a string has `\"` or `\n` right after the URL.
- A separator right after a closing `>`, bracket or quote starts no path (`<dir>/bin`, `${HOME}/bin`, `"$DIR"/bin`), nor does the text before an opening bracket or `<` end one at a separator (`src/{a,b}.ts`). Why: it is a part of a path whose rest is unknown, and `/bin` would be a wrong link.
- A link that touches the edge of a cut text (a line over `MAX_LINK_TEXT`, or one whose start left the scrollback) is dropped. Why: it may be half of another path or URL.
- On Windows names of devices (`NUL`, `COM1`) and of file streams (`a.ts:x`) are no paths. Why: they name no regular file, and opening a device can have effects.
- When main's answer changes a row's links, xterm.js's linkifier is made to ask again through its internals (as the wheel uses its mouse internals; xterm.js is pinned), instead of calling the `provideLinks` callback a second time. Why: a second call checks the pointer's place at the first one and leaves a link that is shown already, so a pointer that moved on while main answered, or a link that has gone, stayed wrong.
- The same is done when the modifier is pressed over a still pointer, when the pointer comes back to the terminal, and when a row without a link under the pointer was drawn anew. Why: xterm.js keeps a row's links while the pointer stays on it, so text printed there later would be no link until the pointer has been on another row.
- A click opens a link only when the modifier was already held at the press. Why: otherwise the program has got the press, or a selection has started.
- Not done: a message in the window that says why the file manager came up for a text over 10 MB; the README states the limit. Why: beyond the task; the feature that shows code and logs opens large logs.
- Not done: text files in other encodings than UTF-8 show replacement characters. Why: beyond the task; linked text files behave the same way.
- Whether a hovered link is still right is told by comparing the text it was found in (the whole soft-wrapped line, its rows and its cut) with the text at the pointer, at every drawing and right before a press, not by which rows were drawn. Why: a link depends on every row its line is wrapped over, also on one that holds none of it yet, and rows below the viewport change without being drawn.
- A path may also end before a dash of prose (`src/a.ts—which`), a possessive `'s` and a `#heading`, and start after such a dash; an existing longer name that holds them wins. Why: agents' prose and markdown put them right after a path.
