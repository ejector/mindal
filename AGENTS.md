# AGENTS.md

Instructions for agents (and humans) working on this repository.

## What Mindal is

Mindal is an open, cross-platform terminal (macOS, Linux, Windows) for working with agents,
built on Electron + node-pty + xterm.js. A sidebar on the left lists workspaces and their
sessions; the terminal of the selected session is on the right. Agents running in sessions
(primarily Claude Code) use the `mindal` CLI to create workspaces and sessions, write to them,
read them and wait for their statuses, which the sidebar shows, and to show the user a page
(a markdown or HTML file, code, a web page) over a session's terminal.

- Design: [`docs/plans/2026-12-07-mindal-design.md`](docs/plans/2026-12-07-mindal-design.md)
- Implementation plan and decisions: [`docs/plans/2026-12-07-mindal-v1.md`](docs/plans/2026-12-07-mindal-v1.md)
- Title bar (page-drawn bar and menu) plan and decisions: [`docs/plans/2026-12-07-custom-title-bar.md`](docs/plans/2026-12-07-custom-title-bar.md)
- Release builds (packaging, release workflow) plan and decisions: [`docs/plans/2026-12-08-release-builds.md`](docs/plans/2026-12-08-release-builds.md)
- Shift+Enter (ESC CR for a new line in Claude Code) plan and decisions: [`docs/plans/2026-12-08-shift-enter.md`](docs/plans/2026-12-08-shift-enter.md)
- Close confirmation and sidebar context menu plan and decisions: [`docs/plans/2026-12-08-close-confirm.md`](docs/plans/2026-12-08-close-confirm.md)
- Session bar (per-session Claude plan, limits and cost under the terminal) plan and decisions: [`docs/plans/2026-12-08-session-bar.md`](docs/plans/2026-12-08-session-bar.md)
- Session bar polish (clock times, minutes, reset estimates, meter settings) and app settings (`settings.yaml`) plan and decisions: [`docs/plans/2026-12-09-session-bar-polish.md`](docs/plans/2026-12-09-session-bar-polish.md)
- Session bar effort and spacers (`{effort}`, `{spacer}`, the default line at the right) plan and decisions: [`docs/plans/2026-12-09-bar-effort-spacers.md`](docs/plans/2026-12-09-bar-effort-spacers.md)
- Status of background Claude sessions (reports routed to `claude attach` sessions, `MINDAL_RUN_ID`, the real-claude test) plan and decisions: [`docs/plans/2026-12-10-background-claude-status.md`](docs/plans/2026-12-10-background-claude-status.md)
- 0.2.0 features (restore of Claude sessions after a restart, notifications and the badge,
  terminal font, size, theme and zoom, the session tree, `session select`) plan and decisions:
  [`docs/plans/2026-12-11-v0-2-features.md`](docs/plans/2026-12-11-v0-2-features.md)
- Splits (several sessions side by side: `session new --split-of`, `session unsplit`, Split
  Session, the pane focus keys, dividers, the sidebar's split marks) plan and decisions:
  [`docs/plans/2026-12-12-splits.md`](docs/plans/2026-12-12-splits.md)
- Session bar graphic meters (a meter's `style`, the template's `meter style: graphic`, meters drawn as rounded bars) plan and decisions: [`docs/plans/2026-12-11-graphic-meters.md`](docs/plans/2026-12-11-graphic-meters.md)
- Claude sessions menu loading (`Loading…` in the submenu, grown session files read from where the last read stopped) plan and decisions: [`docs/plans/2026-12-17-claude-menu-loading.md`](docs/plans/2026-12-17-claude-menu-loading.md)
- Activity line (a session's status message as a dim line under its name in the sidebar; hooks keep the message) plan and decisions: [`docs/plans/2026-12-19-activity-line.md`](docs/plans/2026-12-19-activity-line.md)
- Close with helpers (closing a session with its child sessions: the window's three-button question, `session close --with-helpers`) plan and decisions: [`docs/plans/2026-12-19-close-with-helpers.md`](docs/plans/2026-12-19-close-with-helpers.md)
- Reopen a closed session (Reopen Closed Session, ⌘⇧T / Ctrl+Alt+Shift+T, `mindal session reopen`: the list of closes, histories kept at a close, the Claude resume) plan and decisions: [`docs/plans/2026-12-19-reopen-session.md`](docs/plans/2026-12-19-reopen-session.md)
- Join open sessions into a split (`mindal session join <s> --split-of <t>`, the sidebar's Split
  With submenu) plan and decisions: [`docs/plans/2026-12-19-join-split.md`](docs/plans/2026-12-19-join-split.md)
- Codex statuses (`mindal setup codex`: Codex hooks in `$CODEX_HOME/hooks.json`, the event mapping,
  the trust step, the nested-agent guard counting Codex) plan and decisions:
  [`docs/plans/2026-12-19-codex-status.md`](docs/plans/2026-12-19-codex-status.md)
- Choose the shell (`terminal.shell`, `session new --shell`, a session's own shell, the Windows
  choices `pwsh`/`powershell`/`cmd`/`git-bash`/`wsl`, the not-found fallback, shells without the
  integration, Git Bash and WSL paths) plan and decisions:
  [`docs/plans/2026-12-19-shell-choice.md`](docs/plans/2026-12-19-shell-choice.md)
- HTML and markdown viewer (`mindal view open|close`: a markdown file, an HTML file or a web page
  over a session's terminal in a sandboxed frame, the `mindal-view:` scheme with its tokens and
  scopes, the frame rules in main, the keys and focus, following the file's changes) plan and
  decisions: [`docs/plans/2026-12-19-viewer.md`](docs/plans/2026-12-19-viewer.md)
- Split-of placement (a session an agent opens with `--split-of` lands and is owned as the window's Split Session places it) plan and decisions: [`docs/plans/2026-12-17-split-of-placement.md`](docs/plans/2026-12-17-split-of-placement.md)
- Split Session button (the title bar's icon button) plan and decisions: [`docs/plans/2026-12-18-split-button.md`](docs/plans/2026-12-18-split-button.md)
- Settings window (Settings…, Cmd/Ctrl+,) plan and decisions: [`docs/plans/2026-12-18-settings-window.md`](docs/plans/2026-12-18-settings-window.md)
- Clickable paths and links (Cmd/Ctrl+click on a URL or a file path in a terminal: finding them in
  the text, which paths exist, network paths on Windows) plan and decisions:
  [`docs/plans/2026-12-29-clickable-paths.md`](docs/plans/2026-12-29-clickable-paths.md)
- Move a session to another workspace (`mindal session move --to-workspace`, the sidebar's Move to
  Workspace submenu, drops on another workspace, what `MINDAL_WORKSPACE_ID` means after a move) plan
  and decisions: [`docs/plans/2026-12-29-move-to-workspace.md`](docs/plans/2026-12-29-move-to-workspace.md)
- Search in Claude conversations (Search Claude Conversations…, Cmd/Ctrl+Shift+F: the text of every
  project's conversations read into memory, opening a found one in its folder's workspace) plan and
  decisions: [`docs/plans/2026-12-29-claude-search.md`](docs/plans/2026-12-29-claude-search.md)
- Accurate statuses (statuses that Claude Code and Codex state themselves: the Program Status
  Protocol, OSC 7501) plan and decisions:
  [`docs/plans/2026-12-29-accurate-statuses.md`](docs/plans/2026-12-29-accurate-statuses.md)
- Code and logs in the viewer (a text file as a page of Mindal's own: line numbers, highlighting,
  following a log, search, wrapping) plan and decisions:
  [`docs/plans/2026-12-30-viewer-code.md`](docs/plans/2026-12-30-viewer-code.md)
- Diff view (a git diff that an agent passes in shown as a page over its session: the module
  `src/diff-view/` over `@pierre/diffs`; `mindal view diff`; the skill's "Showing changes") plan and decisions:
  [`docs/plans/2026-12-31-diff-view.md`](docs/plans/2026-12-31-diff-view.md)
- Keep the reader's place (a viewer's page stays where the reader left it over a session switch: a
  hidden page stays laid out, the keyboard taken back from it) plan and decisions:
  [`docs/plans/2027-01-02-viewer-keep-place.md`](docs/plans/2027-01-02-viewer-keep-place.md)
- Kiro statuses (Kiro CLI 3.14 and later states its status by the same protocol, with nothing to
  set up) plan and decisions: [`docs/plans/2027-01-01-kiro-status.md`](docs/plans/2027-01-01-kiro-status.md)
- Quiet E2E (E2E and perf windows invisible and without the focus on a developer's Mac) plan and
  decisions: [`docs/plans/2027-01-02-quiet-e2e.md`](docs/plans/2027-01-02-quiet-e2e.md)
- How it is built: [`ARCHITECTURE.md`](ARCHITECTURE.md)

## Conventions

- **English only**: code, comments, docs, UI text, CLI messages and commit messages.
- TypeScript in strict mode (`noUncheckedIndexedAccess` on). Renderer UI is plain TypeScript +
  DOM, no framework.
- `src/core/` is host-free: plain Node, never imports `electron`. Only
  `src/core/pty-backend.ts` imports `node-pty` (the node-pty smoke test is the one exception).
- The Model in main is the single source of truth; the window and the CLI call the same
  operations.
- Open questions that the design doc does not answer: decide them the way agterm
  (`~/.claude/skills/agterm/` describes its behaviour) or the VS Code integrated terminal does,
  and record the decision in the plan's `## Decisions` section.
- Keep `AGENTS.md` and `ARCHITECTURE.md` current: a change to the structure, components, data
  flow, protocol, CLI commands or conventions updates them in the same commit.

## Test isolation rules

Tests must never touch the real user setup:

- Never the real `~/.claude`: set `CLAUDE_CONFIG_DIR` to a temp folder.
- Never the real `~/.codex`: set `CODEX_HOME` to a temp folder. `sanitizedEnv()` drops an
  inherited `CODEX_HOME` and every other `CODEX_*` variable; `claudeEnv()`, the E2E
  `launchApp()` and the E2E `mindal()` set `CODEX_HOME` to a temp folder (anything else that runs
  `mindal setup codex` must set it too: without it the CLI writes `~/.codex/hooks.json`).
- Never the developer's repositories or git settings: `sanitizedEnv()` drops every inherited `GIT_*`
  variable (with `GIT_DIR` set, as in a git hook, a test's `git commit` would go into that repository)
  and `XDG_CONFIG_HOME` (git's global ignore file, fish's config). A test that runs git sets
  `GIT_CONFIG_GLOBAL` and `GIT_CONFIG_NOSYSTEM` itself.
- Never the real app data folder: set `MINDAL_DATA_DIR` to a temp folder. A core started there
  writes its own `settings.yaml` (the defaults), so tests never read the user's settings.
- Never the real home folder or the user's shell startup files: anything that starts Mindal
  (run-core, the app in E2E and perf) gets a temp `HOME`, `SHELL=/bin/bash` and no
  `ZDOTDIR`/`BASH_ENV`/`ENV` (`startRunCore()`, `isolatedEnv()`).
- Never a running Mindal: remove inherited `MINDAL_*` variables (e.g. `MINDAL_SOCKET`) from the
  environment of anything a test starts.
- Remove `ELECTRON_RUN_AS_NODE`, `ELECTRON_RENDERER_URL`, `CLAUDECODE`, `CLAUDE_CODE_*` and `CLAUDE_JOB_DIR` from
  the environment of launched apps and child processes: use `sanitizedEnv()` from
  `tests/test-env.ts` (`tests/e2e/helpers.ts` uses it).
- Never the real Claude setup in what a Claude Code hook or status line runs (`mindal bar report`,
  `status set --hook`), or in what a Codex hook runs: run them with
  `claudeEnv(tempRoot, extra, claudeJson?)` from `tests/test-env.ts` (a temp `CLAUDE_CONFIG_DIR`
  holding the test's `.claude.json`, a temp `CODEX_HOME`, temp `HOME`/`USERPROFILE`,
  `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN` empty, no `CLAUDE_CODE_USE_*`, `MINDAL_APP_PID` =
  the test's PID); a test about the API key sets it in `extra`.
- The one exception: `tests/real-claude/` (`npm run test:real-claude`, opt-in with
  `MINDAL_REAL_CLAUDE=1`, never part of `npm test`) runs the real `claude` with the real login,
  config and `HOME` (`startRunCore({home, unset})`; no login exists in a temp
  `CLAUDE_CONFIG_DIR`). It still removes inherited `MINDAL_*`, `CLAUDECODE`, `CLAUDE_CODE_*`,
  `CLAUDE_JOB_DIR` and the developer's `CLAUDE_CONFIG_DIR`, passes its hooks and status line with
  `--settings <temp json>` (never edits `settings.json`), skips while a Claude supervisor runs,
  and stops only what it started (its sessions; the supervisor only when no other background
  session is listed). It leaves a trust entry in `~/.claude.json` and transcripts in
  `~/.claude/projects`. When working from a Claude session inside your own Mindal, any command
  that starts `claude`, run-core or the CLI must drop these variables too, or a supervisor it
  starts reports into the running Mindal.
- Use a clean shell where the test does not need the user's own: `/bin/bash --noprofile --norc`
  or zsh with a temp `ZDOTDIR`.
- On a Mac outside CI the app's windows in E2E and perf are invisible and never take the focus, so a
  run does not disturb the user: `tests/e2e/background-windows.cjs`, loaded before the app, makes them
  transparent and only records the focus and minimizing (`isFocused()`, `isMinimized()`, the
  `focus`/`blur` events). `launchApp()` loads it; a test that starts Electron itself passes `APP_ARGS`
  (`helpers.ts`), never the bare repository path. `launchApp()` also emulates the window's focus in the
  viewers' frames, so keys and copying work there; that a viewer gets the keyboard while it loads is
  proven in full only with real windows (CI). Only a test of the system's own focus (another
  window taking it, focus emulation off) or of full screen starts with
  `test.skip(hiddenWindows, NEEDS_REAL_WINDOWS)`: it runs in CI and with `MINDAL_TEST_SHOW_WINDOWS=1`,
  which shows the windows and takes the focus (ask the user first). In any other test make a second
  window with `show: false`, then `show()` it: one created shown is visible. The packaged smoke test
  shows its window.
- E2E runs with `MINDAL_TEST_AUTO_CONFIRM=1` (skips the quit and close confirmations) and
  `MINDAL_TEST_NOTIFICATIONS=1` (main records notifications instead of showing them), and writes
  screenshots to `test-results/screenshots/`.

## Commands

| Command | What it does |
| --- | --- |
| `npm install` | install dependencies (postinstall makes node-pty's `spawn-helper` executable) |
| `npm start` | build everything and launch the app |
| `npm run dev` | `electron-vite dev`: main and preload built, renderer from the Vite dev server (`ELECTRON_RENDERER_URL`, honoured only when not packaged) |
| `npm run build` | `electron-vite build` (main, preload, renderer → `out/`) + esbuild bundles `out/cli/mindal.js` and `out/core/run-core.js` |
| `npm run typecheck` | `tsc` for Node code (`tsconfig.json`), for the renderer (`src/renderer/tsconfig.json`), for the viewer's text page (`src/viewer-page/tsconfig.json`) and for its diff page (`src/diff-view/tsconfig.json`) |
| `npm test` | vitest: unit + integration projects (named with `--project`, so `real-claude` never runs here) |
| `npm run test:unit` / `npm run test:integration` | one vitest project |
| `MINDAL_REAL_CLAUDE=1 npm run test:real-claude` | opt-in: the background routing and the stated statuses against the real `claude` (`tests/real-claude/`, real login, five Haiku turns; skipped without the variable, off macOS/Linux, or while a Claude supervisor runs) |
| `npm run test:e2e` | build, then Playwright E2E against the Electron app (on a Mac outside CI with invisible windows; `MINDAL_TEST_SHOW_WINDOWS=1` shows them and also runs the tests that need the system's focus or full screen) |
| `npm run dist` | build, then electron-builder (`electron-builder.yml`) packages the installer of this OS into `release/` (macOS: arm64 `.dmg`, ad-hoc signed; Windows: x64 NSIS `.exe`; Linux: x64 `.AppImage` and `.deb`) |
| `npm run test:packaged` | Playwright smoke test of the packaged app in `release/` (`tests/packaged/`; `MINDAL_PACKAGED_APP` names another executable) |
| `npm run perf` | build, then the performance check (`tests/perf/perf.spec.ts`): 20 sessions, 10 printing, one shown; prints main's event-loop delay, memory and CPU, writes `test-results/perf/report.{txt,json}` (`MINDAL_PERF_SECONDS`, `MINDAL_PERF_IDLE_SECONDS`, `MINDAL_PERF_COMMAND` change the run) |

## Source layout

```
src/
  core/                 host-free: plain Node, no `electron` imports
    ids.ts              short prefixed IDs, never reused
    model.ts            workspaces, sessions, splits, operations, events, name resolution
    protocol.ts         NDJSON framing, request/response/event types; re-exports types.ts
    types.ts            wire shapes, event names, error codes (no Node APIs: the
                        renderer imports its types from here)
    pty-backend.ts      PtyBackend interface + NodePtyBackend (the only node-pty import)
    shell.ts            default shell per OS, login args, the shell choices of
                        `terminal.shell` / `--shell` (resolveShellChoice, gitBashPath),
                        integration injection (KEEPS_INTEGRATION)
    shell-env.ts        login-shell environment capture, env sanitizing
    shell-integration/  zsh, bash, fish, pwsh scripts (OSC 133, OSC 633 E with the command
                        line and the session's nonce, OSC 7), bundled as text; index.ts
                        installs them into a folder
    session-host.ts     PTY + headless terminal per session
    restore.ts          the command lines a restart types again: keptLine (restore.commands,
                        chained lines, `claude -p`, `--cloud`, redirections, subcommands), the
                        Claude id a `claude` line names, claudeResumeLine (prompt out,
                        `--resume <id>` in), isClaudeAttachLine; no Node APIs (the core types
                        the saved lines at startup: `typeSavedLines`, `Core.typeLine`)
    keys.ts             key names → byte sequences
    bar.ts              a session's bar items: parseBarItems (checks, normalizes), the text
                        of a meter, a countdown and the line (no Node APIs: the renderer
                        and the CLI import it)
    bar-template.ts     renderBarTemplate(): bar items from a template's line for the plan
                        (`{blocks}` from the status line JSON, `|colour`, empty parts
                        dropped, `{spacer}` segments, mistakes as red items; no Node APIs)
    program-status.ts   the Program Status Protocol (OSC 7501): parseProgramStatus, the answer to
                        the support query, ProgramStatus (what Claude Code, Codex and Kiro CLI
                        stated in a session and what that means for its status; no Node
                        APIs, no I/O)
    terminal-queries.ts replies to terminal queries (DA, DSR, colours) from main's headless
                        terminal, colours from the active theme; the window's xterm.js
                        swallows them (no Node APIs: the renderer imports it)
    terminal-theme.ts   the terminal themes: `dark`, `light`, theme files' JSON
                        (`parseThemeFile`), light or dark (`isLightTheme`); `settings.ts` reads `<dataDir>/themes/<name>.json`
                        (no Node APIs: the renderer imports it)
    claude-sessions.ts  the recent Claude Code sessions of a folder for the sidebar's resume
                        submenu: reads `<claude config dir>/projects/<folder>/*.jsonl`, never
                        writes (plain Node; `startCore`'s `claudeConfigDir`, `Core.claudeSessions`);
                        the running background Claude sessions from `<config>/sessions/*.json`
                        (`backgroundClaudeJobs`, `Core.backgroundClaudeJobs`)
    claude-search-query.ts  the words of a search in Claude conversations: `parseSearch`,
                        `matchConversation` with the piece of text a result shows (no Node
                        APIs: the renderer imports it)
    claude-search.ts    the search in the conversations of every project: what counts as said
                        (`saidIn`), `ClaudeSearch` (reads through claude-sessions.ts, keeps the
                        text in memory for 5 minutes, never writes; `Core.searchClaude`,
                        `Core.claudeFolder`)
    claude-id.ts        isClaudeSessionId: a Claude session id is a UUID (no Node APIs)
    viewer-target.ts    what the viewer shows: a target's kind (`viewerKind`: markdown, HTML,
                        http(s) URL) and its error (no Node APIs; the CLI imports it)
    viewer.ts           the viewer's content (`mindal view open`): a file page's scope
                        (`viewerScope`, `scopedPath`), the `mindal-view:` scheme's responses
                        (`viewerResponse`: types, streamed files and ranges, helper pages, CSP),
                        what a file opens as (`openedFileKind`)
    viewer-text.ts      what the scheme serves for a `text` viewer: the text page with its CSP
                        and nonce, the look, the file's info and bytes, counting its lines
                        (`textAnswer`, `stopCounting`)
    markdown.ts         renderMarkdown: a markdown file as an HTML page in the terminal theme's
                        colours (markdown-it, raw HTML as text, `diff` fences coloured)
    terminal-links.ts   URLs and possible file paths in a terminal's text (`findLinkCandidates`),
                        the links among them once main has looked the paths up (`pickLinks`; no
                        Node APIs: the renderer imports it)
    terminal-paths.ts   the files a printed path may name (`terminalPathCandidates`, pure), the
                        first that exists (`findTerminalPath`), `gitRoot`, the drives of Git
                        Bash, WSL and Cygwin (`windowsDrivePath`, also for OSC 7), the network
                        rule on Windows
    claude-attach.ts    `claude attach <ref>` clients in the process table: which sessions show
                        a background Claude session (`session.route`), which run an agent
                        (Claude Code, Codex, Kiro CLI); no I/O
    process-table.ts    pid, ppid and command line of every process (`ps`, Windows PowerShell),
                        parsers and a 1 s cached reader with one shared read (`session.route`);
                        hook-guard reuses the `ps` arguments and parser
    api-server.ts       unix socket / named pipe server: dispatch, events.subscribe, session.wait
    cli-shim.ts         writes the `mindal` shims into `<dataDir>/bin`
    persistence.ts      state.json, history snapshots
    atomic-write.ts     atomicWrite() / atomicWriteAsync(): temp file, fsync, mode, rename,
                        folder fsync (state, shims, setup claude; history snapshots async)
    local-time.ts       local date/time parts for the restart separator and file names
    settings-table.ts   the SETTINGS table (key, default, check, comment),
                        defaultSettings() and the messages about the whole file or a
                        section, built and recognised (no Node APIs, no YAML: the Model
                        and the settings window import it)
    settings.ts         app settings in `<dataDir>/settings.yaml` (the `yaml` package):
                        parseSettings, the default file, setSettingInText,
                        writeSetting (the CLI's and the settings window's one writer),
                        settingsProblems (problems by setting), themeNames
    core.ts             startCore(): wires the pieces together, restore, dispatch, shutdown
    run-core.ts         runs the core and the API without Electron (`--data-dir`, `--shell`)
    page-script.d.ts    types `?page-script` imports (a page's bundled script as a string)
  main/                 Electron main: index.ts, window.ts, ipc.ts (Electron IPC wiring),
                        app-page.ts (the app's pages, the main window's and the settings
                        window's, and the web permissions they are granted, no Electron),
                        bridge.ts (the window's side of the core, no Electron imports),
                        claude-workspace.ts (the workspace a found Claude conversation opens
                        in, folders' real paths without waiting for a dead share, no Electron),
                        tray.ts, lifecycle.ts (close/tray/quit/crash rules, no Electron
                        values), attention.ts (when a notification shows, its text, the
                        badge's number; `AttentionWatch`, no Electron values),
                        menu.ts (app menu template, the page menu's description,
                        item lookup, role actions, no Electron values), title-bar.ts
                        (window frame per OS, whether the page draws the menu, no Electron
                        values), cli-shim.ts (the app's shim: Electron as Node),
                        resources.ts (paths of the icons in `resources/`),
                        settings-window.ts (the settings window: one BrowserWindow
                        showing settings.html),
                        viewer-protocol.ts (the viewer scheme's privileges, the viewer
                        frames' navigation/redirect/popup rules, `ExternalOpens`,
                        where a press moved the focus (`FrameFocusWatch`),
                        shortcutForInput, each viewer frame's session
                        (`ViewerFrameSessions`), which frames show a session's viewer
                        (`viewerFramesOf`), whose viewer a failed load belongs to
                        (`failedViewerSessions`); no Electron values), viewer-scroll.ts
                        (a file viewer's scroll position kept over its reload: read and set
                        through `webContents.debugger` in an isolated world of the frame's
                        target, `FrameScroll`, `reloadKeepingScroll`; no Electron values)
  preload/              contextBridge API (`window.mindal`); api.d.ts holds its type,
                        messages.ts the IPC channels and payloads (`VIEWER_CHANNEL`,
                        `viewerMessage`, a viewer frame's name `viewerFrameName` and
                        `sessionOfFrameName`), the title
                        bar's constants and the `PageMenu` types, commands.ts the menu commands, the
                        per-OS shortcut table and the key matcher `commandFor` (shared
                        with main and renderer)
  renderer/             index.html, main.ts, state.ts (state + selection, no DOM),
                        settings.html, settings-page.ts (the settings window's page, its
                        DOM), settings-form.ts (its groups and fields, a field's text and
                        the value it sends, problems by key, theme choices; no DOM),
                        settings.css (its styles),
                        output-gate.ts (output order around snapshots, no DOM),
                        navigation.ts (shortcut targets, seen rule, no DOM),
                        shortcuts.ts (key matching, Shift+Enter's bytes, no DOM),
                        drop.ts (dropped files' paths quoted for the shell, no DOM),
                        link-text.ts (a terminal row joined with its soft-wrapped rows for
                        finding links, text offsets as cells, no DOM),
                        path-answers.ts (main's answers about printed paths, kept and
                        refreshed, no DOM), terminal-links.ts (a terminal's links: the link
                        provider, the modifier, the click, OSC 8 links),
                        badge-image.ts (the Windows taskbar badge drawn on a canvas),
                        wheel.ts (wheel movement into rows for programs that track the
                        mouse, no DOM), title.ts (bar and OS window titles, the Split
                        Session button's tooltip: a shortcut as the OS shows it, no DOM),
                        activity.ts (the sidebar's activity line: a session's status
                        message on one line, no DOM),
                        menu-model.ts (the page menu's state, no DOM),
                        app-settings.ts (the app settings' CSS variables and message, the
                        terminal zoom `TerminalZoom`, no DOM),
                        context-menu.ts (the sidebar's context menu items, the Split With,
                        Move to Workspace and Claude sessions submenus and the popup's state, no DOM),
                        popup-menu.ts (the page-drawn context menu's DOM),
                        claude-search-model.ts (the search in Claude conversations: query
                        numbers, rows, the active row, the status text; no DOM),
                        claude-search-view.ts (its panel's DOM, keys and focus),
                        drag-order.ts (where a dragged sidebar row lands: the final position
                        among siblings, or a place in another workspace, no DOM),
                        tree.ts (the session tree's rows: depth, fold, hidden, a folded
                        row's status, ancestors, descendants; no DOM),
                        split-layout.ts (the panes a selection shows, next/previous pane, the
                        pane after a close, widths after a divider drag, the sidebar's split
                        numbers, Split With's candidates and which session joins; no DOM),
                        menu-list.ts (a menu list's DOM: rows, keys, focus; shared by
                        title-bar.ts and popup-menu.ts),
                        sidebar-width.ts (the sidebar's width limits and saved value,
                        no DOM), sidebar-sash.ts (the sidebar's drag handle, its width
                        kept in localStorage), column-pacer.ts (the terminals' column
                        changes paced during a sidebar or divider drag, no DOM), title-bar.ts (the
                        title bar, its Split Session button and the page menu's DOM), sidebar.ts,
                        terminal-view.ts, lock-line.ts, session-bar.ts (a pane's session bar under its
                        terminal), split-sash.ts (the divider between two panes),
                        viewer.ts (a viewer's strip name, Open in Browser, the frame's
                        sandbox, what a viewer change does to the frame; no DOM),
                        viewer-view.ts (a viewer over a pane's terminal: the strip and the
                        sandboxed frame), keyboard-hold.ts (keeps the keyboard in a viewer's
                        frame while its page loads, no DOM), styles.css (own tsconfig with DOM types)
  viewer-page/          the script of the viewer's text page (own tsconfig with DOM types; bundled
                        with highlight.js into one string by `?page-script`): text-page.ts (the
                        entry), page-data.ts (types of the data main writes into it),
                        text-names.ts (log names, a file's language), text-rows.ts
                        (`TextRows`: the held UTF-8 bytes and the index of their rows, wrapping,
                        copying), text-file.ts (`TextFile`: which part of a file is held, following
                        it), text-search.ts (`TextSearch`: the matches), text-finder.ts
                        (`TextFinder`: the current match, steps, the count), text-highlight.ts
                        (highlight.js's markup
                        as runs, `PacedWork`), bottom-line.ts (what the page's bottom line says),
                        row-geometry.ts (rows by scroll position),
                        row-view.ts (`RowView`: the rows in view, the marked place and matches,
                        selection, copying, the width lines wrap at), find-bar.ts (`findControls`,
                        `findKey`: the search field and its keys, for the diff page too;
                        `FindBar`); all but text-page.ts, row-view.ts and find-bar.ts without
                        DOM; controls-css.ts (the buttons' and the field's CSS, for both pages;
                        Node)
  diff-view/            the viewer's diff page, a module of its own that knows nothing of git, agents
                        or sessions (own tsconfig with DOM types; bundled with `@pierre/diffs` into
                        one string by `?page-script`): diff-text.ts (a diff's lines, git's colouring
                        taken out, why a text is refused; no library, for the CLI and the core),
                        diff-files.ts (the files: names, kinds, counts, parsed hunks), languages.ts
                        (the languages in the bundle, a file's language), changes.ts (the runs of
                        changed lines, `ChangeSteps`: the reader's way through them), diff-copy.ts
                        (the text between two places, a word, the whole diff); with DOM:
                        diff-page.ts (the entry), library-rows.ts (the library's rows of a long file made
                        as drawn and dropped again), diff-selection.ts (the selection as places in the
                        diff, by the mouse and Select All, shown on the drawn rows, copied from the diff),
                        diff-bar.ts (the bar at the top), file-list.ts (the list of files),
                        file-line.ts (a file in one line, for its header and the list); and page.ts (Node,
                        for the core: the page's HTML and CSP, its `?info` and `?diff`), page-data.ts
                        (types of what main tells the page)
  cli/                  main.ts (parser, commands), client.ts, skill.md (`mindal skill show`),
                        setup-claude.ts (`mindal setup claude`: skill, hooks, status line),
                        setup-codex.ts (`mindal setup codex`: Codex's status hooks in
                        `<codex home>/hooks.json`), hook-guard.ts
                        (`status set --hook`: the nested-agent check (claude, codex or kiro-cli) over `ps`), report-target.ts (which
                        sessions a hook or status line report goes to: background routing,
                        stale run ids), claude-plan.ts
                        (the session bar's Claude plan from the env, `.claude.json`, `settings.json`
                        and the status line JSON), bar-default.txt (the built-in bar template,
                        bundled with `?raw`), bar-template-file.ts (`<dataDir>/bar.txt` or the
                        default; `bar customize` copies the default there)
resources/              tray and app icons (drawn by scripts/make-icons.mjs; the PNGs are committed)
scripts/                build-cli.mjs (esbuild), page-script.mjs (`?page-script` for esbuild and Vite),
                        postinstall.mjs, make-icons.mjs
.github/workflows/      ci.yml: typecheck, unit, integration, E2E on macOS, Ubuntu
                        (xvfb-run + openbox), Windows (E2E in PowerShell 7; only macOS
                        verified by hand); release.yml: installers per OS, packaged smoke
                        test, draft GitHub Release on a tag
electron-builder.yml    packaging: targets per OS, node-pty unpacked from app.asar, no publishing
tests/
  unit/                 vitest, no processes or sockets
  integration/          vitest, real node-pty, sockets, the bundled CLI and run-core
                        (global-setup.ts bundles them with scripts/build-cli.mjs first)
  scenario/             vitest, a fake agent drives Mindal through the CLI
  real-claude/          vitest project `real-claude`, opt-in (`MINDAL_REAL_CLAUDE=1`): the real
                        `claude` in the background, its reports routed to `claude attach`, and the
                        statuses it states itself
  e2e/                  Playwright `_electron` (`*.spec.ts`); helpers.ts; background-windows.cjs
                        (loaded into Electron before the app: invisible windows on a
                        developer's Mac)
  perf/                 performance check: perf.spec.ts (Playwright `_electron`, reuses
                        e2e/helpers.ts), its own playwright.config.ts, report.ts (numbers
                        and table, unit-tested)
  packaged/             smoke test of the packaged app (`smoke.spec.ts`, reuses e2e/helpers.ts),
                        its own playwright.config.ts
  fixtures/             files tests copy: probe.ttf (a tiny font for the viewer E2E)
  test-env.ts           `sanitizedEnv()`: the environment for anything a test starts;
                        `claudeEnv()`: the same for Claude Code's hook and status line commands
                        (temp Claude config and home, no API key)
  run-core-process.ts   `startRunCore(root)`: the bundled run-core as a child process, and the
                        bundled CLI against it
  stating-agent.ts      a bash script that states its status (OSC 7501) as Claude Code, Codex and
                        Kiro CLI do, and `StatingAgent`: that script in a run-core session
```

The plan says which task implements each module; `ARCHITECTURE.md` marks what is implemented.

## Notes on tooling

- No `"type": "module"` in `package.json`: electron-vite emits CommonJS for main and preload,
  and Playwright loads E2E files as CommonJS (use `__dirname` there). Vitest tests run as ESM
  (use `import.meta.dirname`).
- xterm packages are pinned to exact matching versions; upgrade them together.
- node-pty 1.x is N-API: the same binary loads in Node (vitest, `run-core`) and in Electron. It is
  pinned to an exact 1.2.0 beta: 1.1.0 crashes on Windows when terminals close at the same time (its
  threads change one list without a lock). Move to 1.2.0 once it is released.
- `@xterm/headless` and `@xterm/addon-serialize` are CommonJS bundles: under vitest (Node ESM)
  only their `default` export exists, so `session-host.ts` imports them as namespaces and picks
  `default` when present. Keep that pattern for any other xterm import in `src/core/`.
- The shell-integration scripts are imported with `?raw` (Vite, vitest, and a plugin in
  `scripts/build-cli.mjs`); `src/core/shell-integration/raw.d.ts` types them. Check script
  syntax with `bash -n` / `zsh -n` after editing; the bash script must keep working with
  macOS's bash 3.2.
- `import script from '….ts?page-script'` gives a page's entry bundled by esbuild into one string,
  escaped to stand inside an inline `<script>`, with the licences of the bundled packages at its top
  (`scripts/page-script.mjs`: the plugins for `build-cli.mjs`, electron-vite's main and every
  vitest project). highlight.js is a dev dependency for that reason: nothing loads it at run time.
  The CLI must not import a page (`cli.test.ts` checks the bundle). The page's modules without
  DOM are type-checked for Node through their unit tests (`tests/unit/text-*.test.ts`), so a DOM type
  in them fails `npm run typecheck`; `text-file.test.ts` runs `TextFile` against a fake file that
  answers as main does, with small limits passed in.
- `@pierre/diffs` and `@shikijs/langs` (its grammars) are dev dependencies at exact versions, as the
  diff page's bundle replaces modules that the library imports (`REPLACED` in
  `scripts/page-script.mjs`: WebAssembly, bundled themes, Shiki's list of languages); the build fails
  when one of them is no longer imported. On an upgrade keep `@shikijs/langs` at the version `shiki`
  has, and check the page and the script's size (`page-script.test.ts`: under 5 MB). A new language
  is an entry of `bundledLanguages` in `src/diff-view/languages.ts`. The page also uses private parts
  of the library: of `DiffHunksRenderer` the methods `renderDiffWithHighlighter` and `layoutResult` and
  the fields `layout` and `rowSource` (`library-rows.ts`: few rows held in memory; E2E "lets go of the
  rows of …" (two tests) and "shows a diff of over 100,000 lines in one file …"), of `CodeView`'s
  `search` `closeInPlace`, `revealCurrentMatch` and `state.pendingNavigation` (`diff-page.ts`; E2E
  "leaves the view at the match …" and "finds text over the whole diff …"). `tsc` sees none of them:
  the page throws at its start when one is missing, so every diff E2E fails then; when one is there
  but works in another way, only the E2E named here see it. The texts in
  `diff-files.test.ts` are written as git writes them: take new ones from a real `git diff` in a
  scratch repository.
- Core-level tests call `startCore()` with a temp data folder, a temp `home`, the shell override
  `/bin/bash --noprofile --norc` and `loginEnv: sanitizedEnv()`; tests that need a separate
  process run `out/core/run-core.js` with `MINDAL_DATA_DIR` and `MINDAL_TEST_SHELL` (it refuses
  to start without a data folder). Tests of the agent API pass `api: true` and talk to
  `core.socketPath`; keep temp data folders short (a socket path over 100 bytes moves to `/tmp`).
- The test shell override (`startCore({shellOverride})`, `MINDAL_TEST_SHELL`) stands for the shell
  choice `default` only: another `terminal.shell` or a `session new --shell` wins over it. A test
  of another shell writes `settings.yaml` (`terminal:\n  shell: '<path>'`) into the temp data
  folder before `startCore()` (or rewrites it while the core runs and waits until
  `core.settings()`, in E2E main's `app.state`, shows the value: the core reads the file after a
  debounce), or passes `shell` to `session.create`. Run real shells clean: zsh with a temp `HOME` and `ZDOTDIR` and
  `skip_global_compinit=1` (Ubuntu's `/etc/zsh/zshrc`), bash `--noprofile --norc`, and no
  `BASH_ENV`, `ENV` or `XDG_CONFIG_HOME` (fish's config) in `shellEnv`/`loginEnv`
  (`tests/integration/shell-choice.test.ts`); a bare name is looked up on `loginEnv`'s PATH, then
  `shellEnv`'s. Over a fake PTY the shells are empty executable files in a temp folder
  (`tests/unit/core-shell.test.ts`). Tests that need fish (or zsh) skip when it is not installed
  (`it.runIf`, `test.skip`).
- CLI commands are entries of `COMMANDS` in `src/cli/main.ts` (arguments, options, help text,
  `run`); a new command or option there also goes into the CLI table in `ARCHITECTURE.md`. The
  CLI checks its arguments before it connects. CLI integration tests run `out/cli/mindal.js`
  with `sanitizedEnv()` plus `MINDAL_DATA_DIR` of a temp folder served by the bundled run-core
  (`tests/integration/cli.test.ts`).
- `setup claude` tests always set `CLAUDE_CONFIG_DIR` to a temp folder (`runCli` and
  `setupClaude` read it from the env they are given). Hook and status line commands are tested
  as Claude Code runs them (`sh -c <command>`, JSON on stdin) with `claudeEnv()`, whose
  `MINDAL_APP_PID` is the test's PID so the nested-agent walk stops there
  (`tests/integration/claude-hooks.test.ts`, `tests/integration/bar-report.test.ts`;
  `tests/integration/background-report.test.ts` for stale run ids and background reports routed
  to fake `claude attach` clients;
  `tests/integration/session-route.test.ts` for `session.route` itself). A fake `claude` is a symlink to `/bin/bash` named `claude` (`ps` shows that
  name); keep a shell between two fake `claude` processes, or they count as one. Fake attach
  clients are a Node script named `claude`, run as `claude attach <id>` (ps shows
  `<node> …/claude attach <id>`).
- `setup codex` tests always set `CODEX_HOME` to a temp folder (`setupCodex` and `runCli` read it
  from the env they are given; `core.cli` of `startRunCore()` gets it as an extra variable). Codex
  hook commands are tested as Codex runs them (`tests/integration/codex-hooks.test.ts`): read back
  from the `hooks.json` that `setupCodex` wrote, run by `/bin/sh -c` with Codex's hook JSON on
  stdin as a child of a fake `codex` (a symlink to `/bin/bash` named `codex` running a script, so
  the shell is not exec'd away), with `claudeEnv()`. An agent directly under a native `codex`
  starts a new run: put a fake `codex` directly over another agent only where the test means two
  runs.
- Tests that need a Mindal process without Electron use `startRunCore()` from
  `tests/run-core-process.ts` (the scenario test, the hook tests).
- Session-level tests use `SessionHost` with a fake `PtyBackend` (unit) or `NodePtyBackend`
  with `/bin/bash --noprofile --norc` (integration); login-env tests use a temp `HOME`.
- Window logic is tested without Electron: `src/main/bridge.ts` over `startCore` with a fake
  `PtyBackend` (`tests/unit/bridge.test.ts`), and the renderer's DOM-free modules (`state.ts`,
  `output-gate.ts`, `navigation.ts`, `shortcuts.ts`, `title.ts`, `menu-model.ts`,
  `context-menu.ts`, `wheel.ts`, `sidebar-width.ts`, `column-pacer.ts`, `app-settings.ts`, `drag-order.ts`, `tree.ts`, `activity.ts`,
  `split-layout.ts`, `viewer.ts`, `keyboard-hold.ts`, `link-text.ts`, `path-answers.ts`, `settings-form.ts`, `claude-search-model.ts`); the notification and badge rules (`src/main/attention.ts`), the menu
  template and the page menu's description (`src/main/menu.ts`, `pageMenu()` over plain
  `MenuLike` data with Electron's role labels filled in) without Electron, the window options
  per OS (`src/main/title-bar.ts`), and the lifecycle rules (`src/main/lifecycle.ts`). Renderer modules
  imported by tests must not use DOM types; the renderer imports model types from
  `src/core/types.ts`, never from `protocol.ts` (Node's `Buffer`).
- E2E tests use `tests/e2e/helpers.ts`: `launchApp()` (temp `MINDAL_DATA_DIR`, `CLAUDE_CONFIG_DIR` = `<dataDir>/claude`, `CODEX_HOME` = `<dataDir>/codex`, `HOME` =
  `<dataDir>/home` with `SHELL=/bin/bash` and no `ZDOTDIR`/`BASH_ENV`/`ENV`, so the login-env
  capture and the default workspace never use the user's home or startup files,
  `MINDAL_TEST_SHELL='/bin/bash --noprofile'` with `PS1='$ '` set in the temp home's `.bashrc`
  (not `--norc`: injected bash still reads Debian/Ubuntu's `/etc/bash.bashrc`, which sets its own
  prompt), extra env such as `MINDAL_TEST_PICK_FOLDER`, or
  `MINDAL_TEST_MAX_PENDING_CHARS`/`MINDAL_TEST_MAX_UNACKED_CHARS` to lower the output flow-control limits and force a resync), `mindal()`/`mindalJson()` run
  the app's own shim `<dataDir>/bin/mindal` with `CODEX_HOME` = `<dataDir>/codex` (an optional `input` is its stdin, empty when not given,
  e.g. the status line JSON for `bar report`, run with `claudeEnv()`), and `terminalText()` reads
  what a session's xterm.js shows through `window.mindalDebug` (the WebGL renderer draws no DOM
  text; `attaches(session)` counts a view's snapshots, `cols(session)` gives its column count,
  `terminalSize(session)` (`terminalSize(window, session)`) its cols and rows, `bar(session?)` a session bar's text (the selected
  session's by default; `barText(window, session?)`), `terminalLook(window, session)`
  (`look(session)`) its font, text size and background, `panes()` / `shownPanes(window)` the
  sessions shown side by side and `paneWidths()` their widths in CSS px); `sessionBar(window,
  session?)` locates a pane's bar (`.pane[data-session] .session-bar`, by default the focused
  pane's). `NEW_SESSION_KEY` and `SPLIT_KEY` are New Session and Split Session as Playwright
  presses them on this OS, and `pressShortcut(window, macKeys, otherKeys)` presses an app
  shortcut per OS.
- Split E2E (`tests/e2e/split.spec.ts`): splits made by `session new --split-of` (the window
  changes only for the shown split), divider drags with Playwright's mouse on `.split-sash`, the
  relaunch on the same data folder (`launchApp({ dataDir })`); the focused pane is the one whose
  `.pane` holds `document.activeElement`. The focused pane's outline is a pseudo-element: read it
  with `getComputedStyle(pane, '::after')`; the sidebar's marks are `.split-mark` in a row and
  the shown split's rows carry `.in-shown-split`. Split With is opened by a click on its submenu
  row (`.menu-entry.menu-submenu` with that text) and picked in `#context-submenu-list` by the
  item's `data-id` (`splitWith:<session id>`); a disabled row (`aria-disabled`) needs
  `click({ force: true })`. Where a test picks the Claude Sessions row of a session's menu, it
  filters the submenu rows by text (a session's menu has three). Joins from the CLI are `mindal
  session join`.
- Move to another workspace E2E (`tests/e2e/move-workspace.spec.ts`): drags held open with
  Playwright's mouse (`dragOver()`, `pointAt()`: a few small moves inside the target row, each one
  a dragover) and dropped by `mouse.up()`; the markers are `.drop-before` / `.drop-after` on a
  session row and `.drop-into` on a workspace's group; the places are read back with `mindal session
  list`. That the moved session was not attached again is `mindalDebug.attaches(session)` unchanged.
- Terminal look E2E (`tests/e2e/terminal-look.spec.ts`): settings changed with `mindal settings
  set`, a theme file written into `<dataDir>/themes/`, the zoom keys pressed with Playwright
  (`Meta`/`Control` + `Equal`, `Minus`, `Digit0`); the OSC 11 reply is read by bash's `read`
  (skipped on Windows).
- Settings window E2E (`tests/e2e/settings-window.spec.ts`): the window is found by its page's URL
  (`/settings.html`) and in main by its title `Settings`; `app.openSettings` is invoked from the
  main page, or Cmd+, / Ctrl+, pressed in it (the pages catch the key themselves: Playwright's keys
  never reach menu accelerators), Settings… is clicked from main through
  `Menu.getApplicationMenu().getMenuItemById('settings.open')`. The page follows a file written by
  hand through the watcher's `settings.changed` (window focus re-reads the Model, which only the
  watcher updates), so tests poll for it. Cmd+W (macOS only) closes
  the window before the key is released, so the press throws "Target page… has been closed":
  catch it and check the window count. Paste: on macOS the paste role is run from main on the
  focused window (`webContents.paste()`; `MenuItem.click()` runs no role there), off macOS Ctrl+V
  is pressed in the page (the settings window has no menu); the clipboard is saved and restored.
  `shell.openPath` / `shell.showItemInFolder` are replaced in main through `app.evaluate`, so
  nothing opens (Linux CI would run xdg-open).
- E2E on Windows (CI only): `testShell()` is `pwsh -NoLogo -NoProfile` (PowerShell 7, the shell
  Mindal picks there), `USERPROFILE` is the temp home as well (`os.homedir()` reads it), and
  `mindal()` runs what `mindal.cmd` runs (Node starts a `.cmd` only through cmd.exe). Match the
  prompt with `PROMPT` / `PROMPT_AT_END` / `PROMPT_READ` (`$ ` or `PS <folder>> `), never a
  literal `$ `; write a command per shell where bash's differs (`windows ? … : …`; exec sessions
  run in cmd.exe there); escape paths with `literal()`; allow ConPTY's wrapped rows and trailing
  spaces. Tests that need POSIX tools or signals are skipped on Windows (`test.skip(windows, …)`).
- Shell choice E2E (`tests/e2e/shell-choice.spec.ts`): `mindal settings set terminal.shell <zsh
  path>` through the app's shim, waited for by reading main's settings (`app.state` through the
  page), then New Session; zsh reads the temp home's `.zshrc` (`PS1='zsh%# '`; `launchApp()` sets
  no `ZDOTDIR`) and runs with `skip_global_compinit=1`; skipped on Windows and without zsh. Its
  Windows cases (`terminal.shell: cmd`, a `--shell git-bash` session, skipped when Mindal's own
  `gitBashPath` finds no Git Bash) run only in CI: they were written without a Windows machine.
- Lifecycle E2E (`tests/e2e/lifecycle.spec.ts`): native dialogs are replaced in main through
  `app.evaluate` (e.g. `dialog.showMessageBox`) to test the quit question without
  `MINDAL_TEST_AUTO_CONFIRM`; after `forcefullyCrashRenderer()` Playwright's page stays
  "Target crashed", so the reloaded window is driven from main (`executeJavaScript`,
  `sendInputEvent`, `capturePage`).
- Title bar E2E (`tests/e2e/title-bar.spec.ts`): `MINDAL_TEST_PAGE_MENU=1` makes the page draw
  the app menu on macOS too (off macOS it changes nothing), so the page menu's tests and
  screenshots run on every OS. Window options have no getters: check them through what they
  produce (`navigator.windowControlsOverlay`, `getWindowButtonPosition()`). Copy/paste tests
  save the clipboard's text in main and restore it. The native menu's accelerators are checked
  off macOS only, with keys sent from main by `webContents.sendInputEvent` (Playwright's CDP
  keys never reach accelerators; on macOS synthesized keys do not reach the app menu's key
  equivalents either); those tests and the window-buttons checks run only in CI.
- Claude resume submenu E2E (`tests/e2e/claude-resume.spec.ts`): `MINDAL_TEST_PAGE_MENU=1` (the
  sidebar's menu is page-drawn everywhere anyway; the switch keeps the page menu the same), a temp
  `CLAUDE_CONFIG_DIR` with prepared `.jsonl` session files (ages inside their buckets, so labels do
  not depend on timing) and a fake `claude`, a shell script first on `PATH` that echoes
  `FAKE-CLAUDE resumed <id>`; the tests wait for that marker. Tests that run the script skip
  themselves on Windows (a Windows fake `claude` is not done: PowerShell's Esc line clearing is
  covered by unit tests over a fake PTY); the menu's own tests (keys, hover, scrolling) run
  everywhere. An already open Claude session is made by `mindal bar report` fed a status line
  JSON with `session_id` under `claudeEnv()` while a program runs in that session. The menu's
  `Loading…` is seen with `MINDAL_TEST_CLAUDE_SESSIONS_GATE=<file>` (honoured only when the app is
  not packaged): `app.claudeSessions` answers once the test creates that file (`app.openClaude`, the
  opening of a found conversation, waits for it too). `openByHover()`
  waits until `Loading…` is gone, so tests that read the rows do not race the listing. Unit tests:
  `tests/unit/claude-sessions.test.ts` (the files), `tests/unit/bridge-claude.test.ts`
  (`app.claudeSessions` with its gate / `app.resumeClaude` over a fake PTY), and the submenu cases
  of `context-menu.test.ts` (`Loading…`, `setSubmenuItems`, `fillClaudeSubmenu`) and
  `menu-model.test.ts`.
- Claude search E2E (`tests/e2e/claude-search.spec.ts`): conversations with invented texts written
  into a temp `CLAUDE_CONFIG_DIR` before the launch (never a real conversation), their files hashed
  and compared after every test (a test that changes one updates its hash), and a fake `claude` first
  on `PATH` that prints `FAKE-CLAUDE <args> in <folder>`, then `READ <line>` for what is typed into
  it (tests that run it skip on Windows). The rows and the status belong to the older query until
  `mindalDebug.claudeSearch().stale` is false: wait for that (`settled()`, `search()`) before reading
  them. That the keyboard is in the field is checked by typing: the text is in the field and in no
  terminal. Rows arriving at a chosen moment are updates sent from main on `CLAUDE_SEARCH_CHANNEL`
  (`webContents.send` through `app.evaluate`) with the number of the window's last search, which
  `recordUpdates()` / `latestUpdate()` read; other numbers are ignored. An opening is held back with
  `MINDAL_TEST_CLAUDE_SESSIONS_GATE`. Playwright's presses reach the page on a drag region too, the
  user's do not: check `-webkit-app-region` (`titleDrags()`). The window losing the focus is a second
  `BrowserWindow` with the focus emulation off, as in the viewer E2E. Unit tests:
  `tests/unit/claude-search-query.test.ts`, `claude-search.test.ts` (generated files in a temp
  folder), `claude-search-model.test.ts`, `claude-workspace.test.ts`, and `app.searchClaude` /
  `app.openClaude` in `bridge-claude.test.ts`.
- Codex E2E (`tests/e2e/codex-status.spec.ts`, skipped on Windows): a data folder of the test's
  own with `settings.yaml` (`notifications.statuses: [blocked, done]`) written before
  `launchApp({ dataDir })`; `mindal setup codex` through the app's shim writes
  `<dataDir>/codex/hooks.json` (the temp `CODEX_HOME` of `launchApp()` and `mindal()`). The test
  reads the PermissionRequest and Stop commands back from that file into a folder of its own, and
  a fake `codex` (a symlink to `/bin/bash` named `codex`, so `ps` shows that name and the hook
  guard counts one Codex run, started by its full path through `session new --exec "<codex>
  <script>"`, so no real Codex can run) runs each as Codex does (`/bin/sh -c` as a child of the
  fake's own bash, not of a `$(…)` or pipeline copy of it, which would count as a second run; the
  hook JSON on stdin) once the test creates that event's `<event>.go` file. The session
  is not selected, so its `blocked` and `done` raise notifications.
- Stated statuses E2E (`tests/e2e/program-status.spec.ts`): a Node script (the same on every OS,
  started by the session's shell) states what the test writes into its folder (`<n>.say`) and prints
  `said <n>` after it, so the test knows when Mindal has read the report; hook reports go through the
  app's shim with `claudeEnv()` and the event's JSON on stdin, and the status is read with `session
  list` once each has returned. That no other notification came is checked behind another session's
  `done`. In unit and integration tests such a program is the bash script of
  `tests/stating-agent.ts`.
- Activity line E2E (`tests/e2e/activity-line.spec.ts`): messages set with `mindal status set …
  --msg` on sessions that are not selected (the window marks its selected session seen); the hook
  reports run the app's shim with `claudeEnv()` as its env (`MINDAL_APP_PID` = the test's PID, so
  the nested-agent walk stops there); a title is set by `printf '\033]0;…\007'` typed into the
  session (skipped on Windows); "opening" a session is a click on its row.
- Session tree E2E (`tests/e2e/session-tree.spec.ts`): children are made as an agent makes them,
  `mindal session new` with `MINDAL_SESSION_ID` of the parent in the env (`--top` as an extra
  option; `--parent` is covered by `tests/integration/cli.test.ts`); read the visible rows with `.session:visible`. `session select` E2E
  (`tests/e2e/session-select.spec.ts`): hide or minimize the window through `app.evaluate`, and
  check that main shows it without the focus by wrapping the window's `show`, `showInactive` and
  `focus` in main and recording the calls (whether the test app had the focus before depends on
  how it is run, so `isFocused()` alone proves nothing).
- Restore E2E (`tests/e2e/restore.spec.ts`, skipped on Windows): a data folder of the test's own
  (`launchApp({dataDir})`, so it outlives each launch) with `settings.yaml` written before the
  first launch, fake `claude` and `worker` scripts first on `PATH` that print `FAKE-CLAUDE <args>`
  and run until they read `quit`, Claude's conversation file in `<dataDir>/claude/projects/…`
  and the id reported by `mindal bar report` under `claudeEnv()`. Wait for `state.json` to hold the
  line (saves are debounced) before quitting or killing (`app.process().kill('SIGKILL')`), and
  match what the terminal shows below the last `── restarted` separator (the snapshot above it
  holds the first run). Unit tests over a fake PTY: `tests/unit/core-restore.test.ts` (the saved
  line) and `tests/unit/restore-typing.test.ts` (what a restart types).
- Reopen E2E (`tests/e2e/reopen.spec.ts`): closes by the window's shortcut (`MINDAL_TEST_AUTO_CONFIRM=1`
  answers the helpers question with Close All), reopens by ⌘⇧T / Ctrl+Alt+Shift+T (the page's own
  key handler) or the page menu's File item (`MINDAL_TEST_PAGE_MENU=1`); an agent's close is
  `mindal session close`. The reopened terminal is matched for the old output, then the
  `── reopened ·` separator, then a prompt. Model, core and CLI cases are unit and integration
  tests (`model-reopen.test.ts`, `core-reopen.test.ts`, `cli.test.ts`).
- Notifications E2E (`tests/e2e/notifications.spec.ts`): `launchApp()` sets
  `MINDAL_TEST_NOTIFICATIONS=1`, so no test shows a real notification; read
  `globalThis.mindalTestNotifications` and `globalThis.mindalTestBadge` and click with
  `globalThis.mindalTestClicks[i]()` through `app.evaluate`. A settings change applies when the
  core sees the file change: wait for its effect (the badge) before the next step. Playwright keeps
  the page focused (`document.hasFocus()`) even in a hidden window, so the window marks its selected
  session seen there; use an unselected session where a status must stay.
- Close confirmation and context menu E2E (`tests/e2e/close-confirm.spec.ts`): launched with
  `MINDAL_TEST_AUTO_CONFIRM: ''` and `dialog.showMessageBox` replaced through `app.evaluate`
  (it records the questions with their buttons and answers with a button's index: 0 Close or
  Close All, the last one Cancel). A session's helpers are made as an agent makes them (`mindal
  session new` with `MINDAL_SESSION_ID` of the parent). The page draws the sidebar's context menu on every OS;
  `MINDAL_TEST_PAGE_MENU=1` matters only for the app menu (some menu tests use its list). One test
  runs on macOS without that switch and checks the page-drawn menu there (right-click, and
  Ctrl+click as macOS's secondary click).

- Viewer E2E (`tests/e2e/viewer.spec.ts`): pages written into a temp folder of the test's own and
  opened with `mindal view open` through the app's shim (`mindal()`'s `cwd` for a relative path);
  `viewerState(window, session)` reads `mindalDebug.viewer` (shown, the strip's name, the frame's
  `src` and `sandbox`, the error panel's text as `failure`, whether the keyboard focus is in it as
  `focused`), `knownViewer(window, session)` reads `mindalDebug.knownViewer` (the
  viewer in the window's state, also for a session it has not opened: wait for it before checking
  what a `session.viewer` event did), `viewerFrame(window, session)` is a frame locator for the
  page; probes run in the frame through Playwright's `Frame.evaluate` (also in a frame without
  scripts). A web font is `tests/fixtures/probe.ttf` (a box for every ASCII letter) copied beside
  the page; a URL page comes from a Node HTTP server on `127.0.0.1:0`. A link outside the page's
  folder is a plain `../…` (the viewer URL's path is the file's absolute path) or `..%2F…` (the
  scope check decodes it); a same-named file inside the folder proves the link never lands
  there. On macOS the file system ignores case: never put `readme.md` and `README.md` in one
  folder. The app's shortcuts inside a viewer's frame are keys sent from main
  (`webContents.sendInputEvent` through `app.evaluate`), which reach `before-input-event` as the
  OS's keys do; whether main sees a viewer frame focused is `webContents.focusedFrame` read through
  `app.evaluate`. Web links and Open in Browser are checked with `shell.openExternal` replaced in
  main through `app.evaluate` (it records the URLs). A link opens in the browser only within
  `EXTERNAL_OPEN_WINDOW_MS` (1 s) of the user's input, so a test that needs an input to have
  expired waits 1.5 s first; a check that a page's own navigation opened nothing counts its tries
  with a `will-frame-navigate` listener added in main (`countNavigations`) and waits for several
  more after the last input, never a fixed wait. A check that a file page's scripts did not run
  waits for `document.readyState` `complete` and reads markers that an inline script and a module
  script's first line would have set. The window's own focus (a second `BrowserWindow` made and
  focused through `app.evaluate`, then destroyed) is seen by the page only with Playwright's focus
  emulation off (`Emulation.setFocusEmulationEnabled` through `newCDPSession`), and needs real windows
  (`NEEDS_REAL_WINDOWS`). A check that
  typed keys never reached the covered terminal types a command into the terminal afterwards
  and waits for its echo before reading (keys reach the PTY in order), never a fixed wait; a check that a change reloads nothing counts the viewer's revision
  (`knownViewer`) after a later change of the opened file has shown. The scroll position is read
  with `Frame.evaluate` (`window.scrollY`) after a mouse wheel over the frame; file names with
  spaces and non-ASCII characters check the viewer URL's encoding. A test of the place kept over a
  session switch starts the app with `launchWithScrollbars()` (`launchApp({ args })`, extra arguments
  of the app: `-AppleShowScrollBars Always` on macOS only): over overlay scrollbars Chromium brings
  the position back itself, and the test would pass without the fix. A page without scripts runs no
  `requestAnimationFrame` callback, not even Playwright's: `scrollAfterFrames()` counts the frames of
  the app's page. That a hidden page asked for the focus is seen by its own `blur`: it had the
  keyboard and lost it.
- Text page E2E (`tests/e2e/viewer-text.spec.ts`): the page draws only the rows in view, so look for
  a line that should be there (`.row.marked .code`, `.number[data-number="200"]`; the number is an
  attribute, not text). Keys and the mouse go to the frame through Playwright; a copy is read from the
  clipboard in main: `clipboard.readText()` answers a promise, so await it, and put the person's own
  text back in a `finally`. macOS's scrollbars take no room: a check of those that do styles
  `::-webkit-scrollbar` through `document.adoptedStyleSheets` in an init script of the context.
  `bottom(window, session)` reads the bottom line with its button, `lastLine(window, session)` the
  last line above it. The 300 MB log is generated once, in the test's temp folder, and renamed for
  the case of a file that is no log. The frame's memory is measured (macOS only, with `ps`) in a
  second Mindal started without Playwright, whose inspector keeps the bodies of a page's requests in
  the frame's process (hundreds of MB more). `search(window, session)` reads the search: the field,
  its count, the marks (`CSS.highlights`; the ranges are static, so make a `Range` of one for its text
  and place). Type a query in one go only if its first letters may move the view: each letter
  searches. `clickText()` clicks into the text without scrolling it; `Locator.click()` on `.rows`
  scrolls to the middle of the file first. A key of another layout is a `KeyboardEvent` dispatched in
  the frame. With real windows (`MINDAL_TEST_SHOW_WINDOWS=1`) Playwright's keys reach a viewer's frame
  only while Mindal's window is the active one of the OS: a click into another app during a run sends
  them to the app's page, and the test fails.
  `still()` waits for the end of a key's smooth scroll before the next key or click.
- Diff page E2E (`tests/e2e/view-diff.spec.ts`): the diffs are made in the test (`changedFile(path,
  lines)`: a hunk around each changed line) and piped to `mindal view diff` through `mindal()`'s
  `input`. The library draws each file in a shadow root and only what is near the view, in elements it
  uses again: their order in the document is not the order on the page. `view(frame)` gives what is in
  view from top to bottom (files, lines, the bar's `3 of 41`, columns, wrapping); find a file's header
  by its path (`header(frame, path)`). A step moves the view a frame after the bar's number: poll for
  the lines. A selection is checked by what Copy gives (`copied(app)` in the helpers, which puts the
  user's clipboard back) against `codeOf(diff)`, and by `highlighted(frame)`, the drawn part alone.
  Its `open()` waits until a focused pane's page has the keyboard: a key pressed before is lost.
  Playwright's mouse reaches a frame only while it is over it, whatever the frame has captured: a drag
  beyond the text's edge goes up to the page's bar, never out of the frame. The tests of a diff of over
  100,000 lines measure on the running computer: 2 s from the command to the first line and, on macOS
  only, 500 MB of the page's process, for one file also 420 MB while PageDown is held for 12 s. That the
  page lets go of the rows scrolled away does not depend on time: the script's live heap, read through
  a CDP session of the frame after a collection, grows by less than 10 MB over 20,000 rows, of one
  long file and of 900 small ones.
- The command for showing changes stands in `skill.md`, in `view diff --help` and in the README, word
  for word: change all three. `tests/integration/skill-diff.test.ts` takes it from there and runs it in
  bash and zsh over a scratch repository with git settings of its own (`GIT_CONFIG_GLOBAL`,
  `GIT_CONFIG_NOSYSTEM`), never the user's.
- Terminal links E2E (`tests/e2e/terminal-links.spec.ts`): `start()` replaces
  `shell.openExternal`, `openPath` and `showItemInFolder` in main before anything is clicked (a
  real call opens a browser tab or a file manager window on the desktop) and puts the session into
  a folder of the test's own. The pointer goes to a cell computed from `.xterm-screen`'s box and
  `terminalSize`: `cellAt` takes a viewport row, `rowOf` and `point` find a row by its text only
  while the scrollback is empty; the modifier is held with `keyboard.down('Meta')`
  (`'Control'` off macOS), so keys and mouse events both carry it. `link(window, session)` reads
  `mindalDebug.link`: the link under the pointer and whether it is underlined;
  `selection(window, session)` the terminal's selected text. Links come after
  main's answer: poll for one; for "no link", first wait for a link that main answers later.
  A clicked text file is the text page: its colours are read from the frame's `html`.
- Packaging: `electron-builder.yml` keeps node-pty out of `app.asar` (`asarUnpack`) and does not
  rebuild it (`npmRebuild: false`, N-API). The `mindal` shim of a packaged app runs
  `<app.asar>/out/cli/mindal.js` with the app's executable as Node, so the RunAsNode fuse must
  stay enabled. Do not add a top-level `productName` to `package.json`: the app name `mindal`
  keys the data folder, which the CLI computes too (`productName` lives in
  `electron-builder.yml`; the smoke test checks `app.getName()`).
- A change to the packaging is checked by the Release workflow on its pull request: it builds
  and smoke-tests on every OS without publishing (see `## Releasing`).

## Releasing

Versions follow SemVer. Until 1.0.0: a new feature or a breaking change of the public API (the
`mindal` commands, their options and `--json` output, the hooks `setup claude` writes) raises the
minor version (0.1.0 → 0.2.0), a fix alone raises the patch (0.1.0 → 0.1.1). 1.0.0 comes when
the owner decides the CLI is stable.

Pushing a tag and publishing a release are the owner's decisions: an agent does them only when
the owner asks for that release.

1. Everything for the release is merged into `main` (pull requests go there), and its CI is
   green.
2. Set the version on that branch: `npm version <x.y.z> --no-git-tag-version`, commit
   `Release v<x.y.z>` and push.
3. Tag that commit and push the tag: `git tag v<x.y.z> && git push origin v<x.y.z>`.
4. The `Release` workflow (`.github/workflows/release.yml`) checks that the tag equals
   `v` + the `package.json` version, packages the app on macOS, Windows and Ubuntu, runs
   `npm run test:packaged` on each and creates a draft release `v<x.y.z>` with
   `Mindal-<x.y.z>-arm64.dmg`, `Mindal-Setup-<x.y.z>.exe`, `Mindal-<x.y.z>.AppImage` and
   `mindal_<x.y.z>_amd64.deb`. If it fails, fix on the branch, delete the tag
   (`git push origin :refs/tags/v<x.y.z>`, `git tag -d v<x.y.z>`) and tag the fixed commit.
5. Check the installers by hand: the smoke test runs the unpacked builds, not the installers.
   At least download the `.dmg`, install it and open it the way the README says (the build is
   unsigned); the `.exe`, `.deb` and AppImage where a machine is at hand.
6. Edit the draft's notes (generated from the merged pull requests) and publish it.

First release: `package.json` already says `0.1.0`, so step 2 is skipped and the tag is
`v0.1.0`, put on `main` once `mindal-v1` (the branch the first version was built on) is merged
into it.

## How to verify a change

1. `npm run typecheck`
2. `npm test`
3. For anything the window shows or main does: `npm run test:e2e`, and look at the screenshots
   in `test-results/screenshots/`.
4. For a change to the packaging or to what a packaged app does differently (`app.isPackaged`,
   paths from `app.getAppPath()`): `npm run dist && npm run test:packaged`.
5. Update `ARCHITECTURE.md` / `AGENTS.md` if the change touched what they describe.
