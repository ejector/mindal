# AGENTS.md

Instructions for agents (and humans) working on this repository.

## What Mindal is

Mindal is an open, cross-platform terminal (macOS, Linux, Windows) for working with agents,
built on Electron + xterm.js; a Rust program, `mindal-host`, runs each session. A sidebar on the left lists workspaces and their
sessions; the terminal of the selected session is on the right. Agents running in sessions
(primarily Claude Code) use the `mindal` CLI to create workspaces and sessions, write to them,
read them and wait for their statuses, which the sidebar shows, and to show the user a page
(a markdown or HTML file, a web page) or run a program for them over a session's terminal.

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
- Live sessions (programs that outlive Mindal: one `mindal-host` process per session; in progress) plan and decisions: [`docs/plans/2026-12-30-live-sessions.md`](docs/plans/2026-12-30-live-sessions.md)
- Command overlays (a program over a session's terminal, `mindal overlay open|close`, the user's `commands` in `settings.yaml`) plan and decisions: [`docs/plans/2026-12-31-command-overlays.md`](docs/plans/2026-12-31-command-overlays.md)
- How it is built: [`ARCHITECTURE.md`](ARCHITECTURE.md)

## Conventions

- **English only**: code, comments, docs, UI text, CLI messages and commit messages.
- TypeScript in strict mode (`noUncheckedIndexedAccess` on). Renderer UI is plain TypeScript +
  DOM, no framework.
- `src/core/` is host-free: plain Node, never imports `electron`. A session's program runs in
  `mindal-host`, reached only through `SessionBackend` (`src/core/session-backend.ts`); no npm
  package with native code.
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
- Never the real app data folder: set `MINDAL_DATA_DIR` to a temp folder. A core started there
  writes its own `settings.yaml` (the defaults), so tests never read the user's settings.
- Never the real home folder or the user's shell startup files: anything that starts Mindal
  (run-core, the app in E2E and perf) gets a temp `HOME`, `SHELL=/bin/bash` and no
  `ZDOTDIR`/`BASH_ENV`/`ENV` (`startRunCore()`, `isolatedEnv()`).
- Never a running Mindal: remove inherited `MINDAL_*` variables (e.g. `MINDAL_SOCKET`) from the
  environment of anything a test starts.
- A PID that a test reads from a file or a program's output comes through `readPid()` / `parsePid()`
  (`tests/host-process.ts`), or from a pattern that ends behind the number: a file that is still empty reads as 0, and a signal to 0
  goes to the test's own process group; half a number is somebody else's process.
- No test leaves a process behind: a run of integration, E2E, perf or packaged tests has a temp
  folder of its own (`tests/leftovers.ts`, `TMPDIR`/`TEMP`), and at its end whatever still runs with
  that folder in its command line is ended, by PID, and the run fails. So everything a test starts
  gets its folders from `tmpdir()`.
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
- E2E runs with `MINDAL_TEST_AUTO_CONFIRM=1` (skips the quit and close confirmations) and
  `MINDAL_TEST_NOTIFICATIONS=1` (main records notifications instead of showing them), and writes
  screenshots to `test-results/screenshots/`.

## Commands

| Command | What it does |
| --- | --- |
| `npm install` | install dependencies |
| `npm start` | build everything and launch the app |
| `npm run dev` | `mindal-host` built, then `electron-vite dev`: main and preload built, renderer from the Vite dev server (`ELECTRON_RENDERER_URL`, honoured only when not packaged) |
| `npm run build` | `scripts/build-host.mjs` (`mindal-host` → `out/host/`; needs Rust, on Linux also its `x86_64-unknown-linux-musl` target and Zig 0.17) + `electron-vite build` (main, preload, renderer → `out/`) + esbuild bundles `out/cli/mindal.js` and `out/core/run-core.js` |
| `npm run typecheck` | `tsc` for Node code (`tsconfig.json`) and for the renderer (`src/renderer/tsconfig.json`) |
| `npm test` | vitest: unit + integration projects (named with `--project`, so `real-claude` never runs here) |
| `npm run test:unit` / `npm run test:integration` | one vitest project |
| `npm run test:host` | `cargo test` of `host/` through `scripts/build-host.mjs --test`, which finds cargo in `~/.cargo/bin` too and fetches libghostty-vt first |
| `MINDAL_REAL_CLAUDE=1 npm run test:real-claude` | opt-in: the background routing against the real `claude` (`tests/real-claude/`, real login, two Haiku turns; skipped without the variable, off macOS/Linux, or while a Claude supervisor runs) |
| `npm run test:e2e` | build, then Playwright E2E against the Electron app |
| `npm run dist` | build, then electron-builder (`electron-builder.yml`) packages the installer of this OS into `release/` (macOS: arm64 `.dmg`, ad-hoc signed; Windows: x64 NSIS `.exe`; Linux: x64 `.AppImage` and `.deb`) |
| `npm run dist:next` | the present sources packaged once more as the next patch version, with a `mindal-host` of its own, into `release/next/`: what the update tests install over `release/`; needs a build first, never released |
| `npm run test:packaged` | Playwright tests of the packaged app in `release/` (`tests/packaged/`; `MINDAL_PACKAGED_APP` names another executable for the smoke tests); the update test needs `npm run dist:next` too and is skipped without it, except in CI |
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
    shell.ts            default shell per OS, login args, the shell choices of
                        `terminal.shell` / `--shell` (resolveShellChoice, gitBashPath),
                        integration injection (KEEPS_INTEGRATION)
    shell-env.ts        login-shell environment capture, env sanitizing
    shell-integration/  zsh, bash, fish, pwsh scripts (OSC 133, OSC 633 E with the command
                        line and the session's nonce, OSC 7), bundled as text; index.ts
                        installs them into a folder
    process-tree.ts     a program and everything it started (macOS, Linux): signals to its process
                        groups, the program in the terminal's foreground, read from `ps`
    shell-jobs.ts       what would be lost with a shell at a quit: its jobs in the background and
                        stopped ones, from `ps`, on Windows from `mindal-host --programs`
    session-backend.ts  how a session's program runs apart from Mindal: the interface
                        (`SessionBackend`, `SessionProcess`) and `HostBackend` over `mindal-host`
                        (start, find, connect, end, kill)
    host-client.ts      one connection to a `mindal-host`: requests, events in order, answers
    host-protocol.ts    the frames of `host/PROTOCOL.md`, their content, the host file, the
                        request that starts a host
    host-files.ts       the copy of `mindal-host` in `<dataDir>/host/<hash>/`, the host files, and
                        when a host counts as gone
    session-host.ts     what Mindal knows of each session and does with its process: readiness,
                        agent input, the marks of the shell, kill and end
    overlays.ts         Overlays: the programs that run over a session's terminal (`overlay.open`,
                        `overlay.close`), each a process of its own with an `ov_…` ID, no session
    session-note.ts     what a session's process keeps for the next Mindal: parseNote (of any version),
                        encodeNote, shortNote
    kept-reports.ts     KeptReports: applies the status and bar reports that `mindal-host keep` kept while
                        Mindal was closed
    reports.ts          what `status set` and `bar report` do with a report (`reportStatus`,
                        `reportBar`): the CLI runs it, and KeptReports for the kept ones
    report-target.ts    which sessions a hook or status line report goes to: background routing,
                        stale run ids
    hook-guard.ts       `status set --hook`: the nested-agent check (claude or codex) over `ps`
    claude-plan.ts      the session bar's Claude plan from the env, `.claude.json`,
                        `settings.json` and the status line JSON
    bar-template-file.ts  `<dataDir>/bar.txt` or the built-in bar template, `bar-default.txt`
                        (bundled with `?raw`); `bar customize` copies it there
    config-dirs.ts      the folders that the environment names: the data folder (dataDirFrom) and
                        Claude's config folder (claudeConfigDir)
    command-marks.ts    a shell's command lines from its marks (OSC 133, OSC 633 E): followMark as they
                        come, catchUp for what is new in the ones a process kept (no I/O)
    plain-text.ts       plainText(): a text with escape sequences as plain lines (a session without
                        a process)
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
    terminal-queries.ts swallowQueries(): the window's xterm.js answers no terminal query (DA,
                        DSR, colours), `mindal-host` does (no Node APIs: the renderer imports it)
    char-width.ts       useCharWidths(): the columns of characters in an xterm.js, and which share
                        a cell (flags, keycaps, skin tones, families), as in libghostty-vt's
                        grapheme mode; char-width-table.ts (written by
                        scripts/make-char-width.mjs) (no Node APIs: the renderer imports it)
    terminal-theme.ts   the terminal themes: `dark`, `light`, theme files' JSON
                        (`parseThemeFile`); `settings.ts` reads `<dataDir>/themes/<name>.json`
                        (no Node APIs: the renderer imports it)
    claude-sessions.ts  the recent Claude Code sessions of a folder for the sidebar's resume
                        submenu: reads `<claude config dir>/projects/<folder>/*.jsonl`, never
                        writes (plain Node; `startCore`'s `claudeConfigDir`, `Core.claudeSessions`);
                        the running background Claude sessions from `<config>/sessions/*.json`
                        (`backgroundClaudeJobs`, `Core.backgroundClaudeJobs`)
    claude-id.ts        isClaudeSessionId: a Claude session id is a UUID (no Node APIs)
    viewer-target.ts    what the viewer shows: a target's kind (`viewerKind`: markdown, HTML,
                        http(s) URL) and its error (no Node APIs; the CLI imports it)
    viewer.ts           the viewer's content (`mindal view open`): a file page's scope
                        (`viewerScope`, `scopedPath`), the `mindal-view:` scheme's responses
                        (`viewerResponse`: types, streamed files and ranges, helper pages, CSP)
    markdown.ts         renderMarkdown: a markdown file as an HTML page in the terminal theme's
                        colours (markdown-it, raw HTML as text, `diff` fences coloured)
    claude-attach.ts    `claude attach <ref>` clients in the process table: which sessions show
                        a background Claude session (`session.route`; no I/O)
    process-table.ts    pid, ppid and command line of every process (`ps`, Windows PowerShell),
                        parsers and a 1 s cached reader with one shared read (`session.route`);
                        hook-guard reuses the `ps` arguments and parser
    api-server.ts       unix socket / named pipe server: dispatch, events.subscribe, session.wait
    cli-shim.ts         writes the `mindal` shims into `<dataDir>/bin` (a report goes to
                        `mindal-host keep`, which runs the CLI)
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
    user-commands.ts    the user's own commands (`commands` in the settings file): userCommands
                        checks the list for a platform, commands and problems (no Node APIs, no
                        YAML; imports the key table of `src/preload/commands.ts`)
    core.ts             startCore(): wires the pieces together, restore, dispatch, shutdown
    run-core.ts         runs the core and the API without Electron (`--data-dir`, `--shell`)
  main/                 Electron main: index.ts, window.ts, ipc.ts (Electron IPC wiring),
                        app-page.ts (the app's pages, the main window's and the settings
                        window's, and the web permissions they are granted, no Electron),
                        bridge.ts (the window's side of the core, no Electron imports),
                        tray.ts, lifecycle.ts (close/tray/quit/crash rules, no Electron
                        values), attention.ts (when a notification shows, its text, the
                        badge's number; `AttentionWatch`, no Electron values),
                        menu.ts (app menu template with the user's commands, the page menu's description,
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
                        per-OS shortcut table, the key matcher `commandFor`, a user's key in
                        its one form (`canonicalAccelerator`) and the keys no user's command may
                        have (`takenAccelerators`) (shared with main, renderer and core)
  renderer/             index.html, main.ts, state.ts (state + selection, no DOM),
                        settings.html, settings-page.ts (the settings window's page, its
                        DOM), settings-form.ts (its groups and fields, a field's text and
                        the value it sends, problems by key, theme choices; no DOM),
                        settings.css (its styles),
                        output-gate.ts (output order around snapshots, no DOM),
                        navigation.ts (shortcut targets, seen rule, no DOM),
                        shortcuts.ts (key matching, Shift+Enter's bytes, no DOM),
                        drop.ts (dropped files' paths quoted for the shell, no DOM),
                        badge-image.ts (the Windows taskbar badge drawn on a canvas),
                        wheel.ts (wheel movement into rows for programs that track the
                        mouse, no DOM), title.ts (bar and OS window titles, the Split
                        Session button's tooltip: a shortcut as the OS shows it, no DOM),
                        activity.ts (the sidebar's activity line: a session's status
                        message on one line, no DOM),
                        menu-model.ts (the page menu's state, no DOM),
                        app-settings.ts (the app settings' CSS variables and message, the
                        terminal zoom `TerminalZoom`, no DOM),
                        context-menu.ts (the sidebar's context menu items, the Split With and
                        Claude sessions submenus and the popup's state, no DOM),
                        popup-menu.ts (the page-drawn context menu's DOM),
                        drag-order.ts (where a dragged sidebar row lands: the final position
                        among siblings, no DOM),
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
                        overlay.ts (what a change of a session's overlay does to its terminal, when a key
                        closes it, what Close Session closes, which terminal takes dropped files; no DOM),
                        viewer.ts (a viewer's strip name, Open in Browser, the frame's
                        sandbox, what a viewer change does to the frame; no DOM),
                        viewer-view.ts (a viewer over a pane's terminal: the strip and the
                        sandboxed frame), keyboard-hold.ts (keeps the keyboard in a viewer's
                        frame while its page loads, no DOM), styles.css (own tsconfig with DOM types)
  cli/                  main.ts (parser, commands), client.ts, skill.md (`mindal skill show`),
                        setup-claude.ts (`mindal setup claude`: skill, hooks, status line),
                        setup-codex.ts (`mindal setup codex`: Codex's status hooks in
                        `<codex home>/hooks.json`)
resources/              tray and app icons (drawn by scripts/make-icons.mjs; the PNGs are committed)
scripts/                build-cli.mjs (esbuild), build-host.mjs (libghostty-vt by checksum, cargo),
                        host-notices.mjs (the licence notices of `mindal-host`), dist-next.mjs
                        (`npm run dist:next`),
                        make-icons.mjs, make-char-width.mjs (the character table, from
                        libghostty-vt)
host/                   `mindal-host` (Rust): one process per session with its program and screen
  build.rs              links the static libghostty-vt of vendor/ghostty-vt (git-ignored)
  .cargo/config.toml    linker and C runtime for Windows
  PROTOCOL.md           how Mindal starts a host and talks to it: the request, the host file, the
                        frames, their order, the limits
  src/                  main.rs (the program: start, signals), session.rs (the program, the screen
                        and the client of one session), client.rs (the frames that wait for a
                        client), protocol.rs (the frames), pty/ (the program in a pseudo terminal:
                        unix.rs, windows.rs with ConPTY, programs.rs: which processes are a
                        session's), socket/ (Unix socket, named pipe),
                        files.rs (atomic writes, private folders), win.rs,
                        keep.rs (`mindal-host keep`: runs the CLI for a report, or keeps it),
                        screen.rs (a session's screen and history over
                        libghostty-vt: what the window, the history file and `session read` get),
                        parser.rs (splits output into text and sequences by xterm.js's rules),
                        window.rs (the window's modes, the replies to queries), colors.rs (the
                        theme and the colours a program set), osc.rs (the reported OSC and the
                        kept facts), ffi.rs (the library's C functions),
                        bin/screen_check.rs (`screen-check`: drives a screen for the tests,
                        measures characters)
  licenses/             notices that cargo does not know: libghostty-vt-<version>/ (it and what is
                        built into it), rust.txt (Rust's standard library), musl.txt (Linux)
  tests/                `cargo test`
  check/                recordings/ (small synthetic recordings of programs' output) and
                        record.mjs, which makes them; protocol-1.json (a recorded conversation with
                        a host of protocol 1, never changed) and record-protocol.mjs
.github/actions/        host-toolchain/: the Rust target, the pinned Zig and the caches that
                        scripts/build-host.mjs needs in CI
.github/workflows/      ci.yml: cargo test, the host build, typecheck, unit, integration, E2E on macOS, Ubuntu
                        (xvfb-run + openbox), Windows (E2E in PowerShell 7; only macOS
                        verified by hand); release.yml: installers per OS, the packaged
                        app's tests, an update with the installers to a second version made
                        for that; draft GitHub Release on a tag only
electron-builder.yml    packaging: targets per OS, `mindal-host` in the resources folder, no publishing
tests/
  unit/                 vitest, no processes or sockets
  integration/          vitest, real mindal-host, sockets, the bundled CLI and run-core
                        (global-setup.ts bundles them with scripts/build-cli.mjs and builds
                        mindal-host and screen-check with scripts/build-host.mjs first)
  scenario/             vitest, a fake agent drives Mindal through the CLI
  real-claude/          vitest project `real-claude`, opt-in (`MINDAL_REAL_CLAUDE=1`): the real
                        `claude` in the background, its reports routed to `claude attach`
  e2e/                  Playwright `_electron` (`*.spec.ts`)
  perf/                 performance check: perf.spec.ts (Playwright `_electron`, reuses
                        e2e/helpers.ts), its own playwright.config.ts, report.ts (numbers
                        and table, unit-tested)
  packaged/             smoke tests of the packaged app (`smoke.spec.ts`, reuses e2e/helpers.ts),
                        an update to the next version while programs run (`update.spec.ts`), the
                        Windows installer over an installed app while a host runs
                        (`installer.spec.ts`, only in CI), helpers.ts, its own playwright.config.ts
  fixtures/             files tests copy: probe.ttf (a tiny font for the viewer E2E); session-note.json
                        (a recorded note of a session: later versions must read it, never change it)
  leftovers.ts          global setup of every runner that starts processes: a temp folder per run,
                        and a failure when something still runs at the end; `checkHostsEnded()`,
                        `endHosts()` (ends the programs that a killed Mindal left)
  test-env.ts           `sanitizedEnv()`: the environment for anything a test starts;
                        `claudeEnv()`: the same for Claude Code's hook and status line commands
                        (temp Claude config and home, no API key)
  run-core-process.ts   `startRunCore(root)`: the bundled run-core as a child process, and the
                        bundled CLI against it; `leave(signal)` lets the programs go on, `stop()` ends them
  host-process.ts       `startHost()` / `startHostFrom()`: the real `mindal-host` as a process;
                        `HostClient`: a client that keeps every frame and sends anything; `readPid()`,
                        `parsePid()`, `isAlive()`
  fake-backend.ts       `FakeBackend`, a `SessionBackend` without processes: a test says what a
                        session's program does (`FakeProcess`)
  machine.ts            `Machine`: a data folder with a `FakeBackend`, on which one core after the other runs
  screen-check.ts       `HostScreen` (the host's screen in a `screen-check` process), `XtermScreen`
                        (an xterm.js as the window has it) and `differences()` between two;
                        xterm-colors.ts: the colour replies of such an xterm.js
```

The plan says which task implements each module; `ARCHITECTURE.md` marks what is implemented.

## Notes on tooling

- No `"type": "module"` in `package.json`: electron-vite emits CommonJS for main and preload,
  and Playwright loads E2E files as CommonJS (use `__dirname` there). Vitest tests run as ESM
  (use `import.meta.dirname`).
- xterm packages are pinned to exact matching versions; upgrade them together. `terminal-view.ts`
  and `char-width.ts` use internals of xterm.js; the tests of widths fail when those change.
- Character widths: after a change of libghostty-vt's version run
  `node scripts/make-char-width.mjs`; `tests/integration/char-width.test.ts` compares
  `char-width.ts` with the library over all characters and over emoji sequences at every column (a
  new kind of sequence goes into its `SEQUENCES`). Every xterm.js that stands for a session's screen
  calls `useCharWidths()`, in tests too.
- `@xterm/headless` and `@xterm/addon-serialize` are only for tests (`tests/screen-check.ts`), as
  what the screen of `mindal-host` is compared with. They are CommonJS bundles: under vitest (Node
  ESM) only their `default` export exists.
- The shell-integration scripts are imported with `?raw` (Vite, vitest, and a plugin in
  `scripts/build-cli.mjs`); `src/core/shell-integration/raw.d.ts` types them. Check script
  syntax with `bash -n` / `zsh -n` after editing; the bash script must keep working with
  macOS's bash 3.2.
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
  `shellEnv`'s. Over a `FakeBackend` the shells are empty executable files in a temp folder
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
- The screen of `mindal-host` must show what xterm.js shows and answer what it answers:
  `tests/integration/host-screen.test.ts` compares the two over a list of queries (a new query goes
  into `ANSWERED` or `NOT_ANSWERED`), over `host/check/recordings/`, cut at many places, and over a
  list of single outputs (a sequence that `Screen::pass` rewrites goes there). A
  recording is made by `node host/check/record.mjs <name>` from files made up there, never from
  real folders or programs that show user names, machine names or conversations: the repository is
  public.
- `mindal-host` outlives what starts it: a test that starts one notes its PID and its program's and
  ends both, also when it fails, and removes the socket that a killed host leaves
  (`tests/integration/host-process.test.ts`). `HostClient.printed()` waits for output, `ask()` for
  an answer, `await send()` until a frame is written; wait a fixed time only for something that must
  not happen. `MINDAL_TEST_HOST_SAVE_MS` shortens the 30 seconds between two writes of the history
  without a client, `MINDAL_TEST_HOST_HELLO_MS` the 5 for a HELLO and
  `MINDAL_TEST_HOST_FIRST_CLIENT_MS` the 10 for the first client; an hour in
  `MINDAL_TEST_HOST_PAUSE_MS` makes output that keeps coming wait until something sends it, so its
  order is tested without exact times. A change of the
  protocol goes into `host/PROTOCOL.md` in the same commit.
- Mindal's side of it: `tests/integration/session-backend.test.ts` runs `HostBackend` with real hosts,
  and one list of tests (`BACKENDS`) against the real backend and `FakeBackend`: a rule of
  `SessionProcess` that both must keep goes there. `tests/integration/host-client.test.ts` plays hosts
  that are not the present one: `host/check/protocol-1.json` replayed, and made-up ones
  (`MadeUpHost`, a server in the test's process: never `end` or `kill` such a session, its PID is
  the tests' own). `MINDAL_TEST_HOST_*` variables reach a host through `HostBackend`'s `env`.
- `FakeBackend` (`tests/fake-backend.ts`) for unit tests: `backend.last()` is the `FakeProcess` of the last start (there before
  the start's promise resolves), with `output()`, `exit()`, `die()`, `loseConnection()`,
  `dropOutput()`, a shell's marks (`prompt()`, `run()`) and what it got (`written`, `sizes`, `signals`, `note`, `printed`). They report
  before they return; `await` them right after an answer or before somebody listens. The same
  backend given to a second core has the processes that the first one left.
- Tests that need a Mindal process without Electron use `startRunCore()` from
  `tests/run-core-process.ts` (the scenario test, the hook tests).
- Session-level tests use `SessionHost` with `FakeBackend` (unit) or `hostBackend(dataDir)` of
  `tests/host-process.ts` with `/bin/bash --noprofile --norc` (integration); login-env tests use a temp `HOME`.
- Window logic is tested without Electron: `src/main/bridge.ts` over `startCore` with
  `FakeBackend` (`tests/unit/bridge.test.ts`), and the renderer's DOM-free modules (`state.ts`,
  `output-gate.ts`, `navigation.ts`, `shortcuts.ts`, `title.ts`, `menu-model.ts`,
  `context-menu.ts`, `wheel.ts`, `sidebar-width.ts`, `column-pacer.ts`, `app-settings.ts`, `drag-order.ts`, `tree.ts`, `activity.ts`,
  `split-layout.ts`, `overlay.ts`, `viewer.ts`, `keyboard-hold.ts`, `settings-form.ts`); the notification and badge rules (`src/main/attention.ts`), the menu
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
  filters the submenu rows by text (a session's menu has two). Joins from the CLI are `mindal
  session join`.
- Terminal look E2E (`tests/e2e/terminal-look.spec.ts`): settings changed with `mindal settings
  set`, a theme file written into `<dataDir>/themes/`, the zoom keys pressed with Playwright
  (`Meta`/`Control` + `Equal`, `Minus`, `Digit0`); the OSC 11 reply is read by bash's `read`
  (skipped on Windows).
- Emoji E2E (`tests/e2e/emoji.spec.ts`): a file of emoji with a bar after each, printed by the
  shell; `mindalDebug.columns(session, character)` gives the columns in which the window's terminal
  has a character, row by row; the page is reloaded to see what a snapshot gives. A second test
  prints emoji the way vim does (skipped on Windows). What it looks like:
  `test-results/screenshots/emoji-widths.png`, `emoji-one-column.png`.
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
- Quit E2E (`tests/e2e/quit.spec.ts`): launched with `MINDAL_TEST_AUTO_CONFIRM: ''` on a data folder of
  the test's own. `stubMessageBox(app, response)` replaces `dialog.showMessageBox` in main and records
  the questions (`askedQuestions(app)`); with null the question stands until `answerQuestion(app,
  button)`: 0 Leave Running, 1 Stop, 2 Cancel. A test that quits while a program runs and does not
  replace the message box waits for ever. What stays or goes is checked by PID; `endHosts()` ends
  what a test left running. What counts as running, with real shells on every OS:
  `tests/integration/quit.test.ts`.
- Overlay tests: `tests/unit/overlays.test.ts` over a `Machine` (the overlay's program is
  `backend.processOf(<ov_… ID>)`), `tests/integration/overlays.test.ts` with real programs on every OS (Node
  scripts, so a command line is the same for sh and cmd.exe), over the agent API and through the bundled CLI
  ("mindal overlay"). An overlay is no session: read its
  terminal with `core.host.get(<ov_… ID>)!.readText()`, not with `session.read`. The bridge's side is in
  `tests/unit/bridge.test.ts` ("an overlay"), the window's rules in `tests/unit/renderer-overlay.test.ts`,
  the skill's section in `tests/unit/skill-overlay.test.ts`.
- The user's commands: `tests/unit/user-commands.test.ts` (reading per platform: `parseSettings(text,
  platform)`; the problems; edits of other settings that keep every byte), the keys in
  `tests/unit/shortcuts.test.ts`. A key that is added to the app menu must be one of
  `takenAccelerators`: a test there compares the two, with the keys of Electron's roles as
  `MAC_ROLE_KEYS` (a new role needs its key there, from `MenuItem.getDefaultRoleAccelerator()`).
  A text of `settings.yaml` in a test that runs on every OS uses keys with `Ctrl`.
- Overlay E2E (`tests/e2e/overlay.spec.ts`): overlays are opened with `mindal overlay open` through the app's shim,
  with Node scripts that say their PID, their size and each line that they get.
  Type into one only after it has said both (`pidOf`): the echo would stand in the middle of its first lines.
  `overlayState(window, session)` reads `mindalDebug.overlay` (its `id`, state, whether it is shown and has
  the focus), `knownOverlay(window, session)` the overlay in the window's state, also for a session it does not
  show (wait for it before checking that a hidden pane shows none); with that `id`, `terminalText()` and `terminalSize()` read the overlay's terminal. While a viewer's
  frame has the keyboard, Playwright's keys do not reach the window: `sendKey(app, CLOSE_SESSION)` does,
  once `frameFocused(app)`.
- Commands E2E (`tests/e2e/commands.spec.ts`): `settings.yaml` with `commands` is written into a data folder of the test's own; the
  programs are Node scripts that note each start with its folder in a file, so "once per press" is counted. That no second run was
  tried is seen by the message bar being hidden at that moment (`isVisible()`, never a waiting `toBeHidden()`, which outlasts the
  5 s message). A held key is a repeated `keyboard.down`, in a viewer's frame `sendKey` with the modifier `isautorepeat`. The native menu is
  read and its items are clicked in main (`getMenuItemById('commands.run:<name>')`); no test covers a real key press on
  macOS, which could reach the native menu's accelerator too.
- Lifecycle E2E (`tests/e2e/lifecycle.spec.ts`): after `forcefullyCrashRenderer()` Playwright's page stays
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
  covered by unit tests over a `FakeBackend`); the menu's own tests (keys, hover, scrolling) run
  everywhere. An already open Claude session is made by `mindal bar report` fed a status line
  JSON with `session_id` under `claudeEnv()` while a program runs in that session. The menu's
  `Loading…` is seen with `MINDAL_TEST_CLAUDE_SESSIONS_GATE=<file>` (honoured only when the app is
  not packaged): `app.claudeSessions` answers once the test creates that file. `openByHover()`
  waits until `Loading…` is gone, so tests that read the rows do not race the listing. Unit tests:
  `tests/unit/claude-sessions.test.ts` (the files), `tests/unit/bridge-claude.test.ts`
  (`app.claudeSessions` with its gate / `app.resumeClaude` over a `FakeBackend`), and the submenu cases
  of `context-menu.test.ts` (`Loading…`, `setSubmenuItems`, `fillClaudeSubmenu`) and
  `menu-model.test.ts`.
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
  line (saves are debounced) before quitting or killing (`killApp()`, then `endHosts()`: the programs
  would go on otherwise), and
  match what the terminal shows below the last `── restarted` separator (the snapshot above it
  holds the first run). Unit tests over a `FakeBackend`: `tests/unit/core-restore.test.ts` (the saved
  line) and `tests/unit/restore-typing.test.ts` (what a restart types).
- Sessions that go on without Mindal: `tests/unit/core-adopt.test.ts` runs one core after the other
  on the same `FakeBackend` (`killMindal()`: what the dead core still does reaches no process; wait
  a moment before it, notes are written after the current turn), `slow` and `silent` hold a
  process's answer back. `tests/integration/live-sessions.test.ts` kills a run-core, and
  `tests/e2e/live-sessions.spec.ts` the app (`killApp()`; `app.process()` is cmd.exe on Windows), and starts it again on the same data
  folder. `launchApp().close()` ends the programs of an app that was killed; a test that sets
  `launched = null` after a kill calls `endHosts(dataDir)` itself.
- Reports while Mindal is closed: `tests/unit/core-kept-reports.test.ts` writes the files as `mindal-host keep` does and
  looks at what the start makes of them (one that is to be from before the start needs an `at` before it: from then on it counts as live); `tests/integration/kept-reports.test.ts` goes the whole way with
  the installed hook commands under fake `claude` / `codex` programs, on Windows through `mindal.cmd` and, where Git Bash is, the sh
  shim; the E2E test's programs call `mindal` from their session's PATH. A test that ends the programs of a closed
  Mindal may leave `hosts/*.reports` folders: `checkHostsEnded()` does not count them.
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
  emulation off (`Emulation.setFocusEmulationEnabled` through `newCDPSession`). A check that
  typed keys never reached the covered terminal types a command into the terminal afterwards
  and waits for its echo before reading (keys reach the program in order), never a fixed wait; a check that a change reloads nothing counts the viewer's revision
  (`knownViewer`) after a later change of the opened file has shown. The scroll position is read
  with `Frame.evaluate` (`window.scrollY`) after a mouse wheel over the frame; file names with
  spaces and non-ASCII characters check the viewer URL's encoding.
- Packaging: `electron-builder.yml` puts `mindal-host` beside `app.asar` (`extraResources`), where
  `hostProgram()` (`src/main/resources.ts`) finds it; on macOS it is signed with the app. The
  `mindal` shim of a packaged app runs
  `<app.asar>/out/cli/mindal.js` with the app's executable as Node, so the RunAsNode fuse must
  stay enabled. Do not add a top-level `productName` to `package.json`: the app name `mindal`
  keys the data folder, which the CLI computes too (`productName` lives in
  `electron-builder.yml`; the smoke test checks `app.getName()`).
- Packaged tests (`tests/packaged/helpers.ts`): `launchPackaged()` starts the app with a PATH without
  the folders that hold Rust or Zig, and with its questions on; `leave()` and `stop()` answer the quit
  question. `Agent` is a program in a session that prints `tick N` and, when told to, calls `mindal
  status set` without a pause, every second time as a hook with its JSON on stdin, and notes the exit code and output of every call: a change to the shims,
  to `keep` or to the start must leave each of them at 0 and silent. The update test installs into a
  temp folder (the `.dmg` copied out, the AppImage file replaced, the Windows installer with `/D=`);
  the `.deb` and the Windows installer change the machine and run only in CI. On a developer's Mac only
  the app's resources get the quarantine mark: starting a marked app may bring up a question of macOS.
- Licence notices: `scripts/build-host.mjs` writes `out/host/mindal-host-licenses.txt` from what
  `cargo metadata` says is built in for the target and from `host/licenses/`. A crate without a licence
  file, or another version of libghostty-vt without a `host/licenses/libghostty-vt-<version>/`, fails
  the build. After a change of the Rust version compare `rust.txt` with that version's notices
  (`tests/integration/host-build.test.ts` names a crate of the standard library that it lacks).
- A change to the packaging is checked by the Release workflow on its pull request: it builds
  and tests on every OS without publishing (see `## Releasing`). It also runs for the sources that an update
  depends on (`src/core/cli-shim.ts`, `host-files.ts`, `session-backend.ts`, `kept-reports.ts`, `src/main/`): another
  file that the update tests check goes into `pull_request.paths` of `release.yml`.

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
5. Check the installers by hand: the tests run them without anybody at the screen, so not the
   installer's own windows, nor what the system asks about an unsigned download.
   At least download the `.dmg`, install it and open it the way the README says (the build is
   unsigned); the `.exe`, `.deb` and AppImage where a machine is at hand.
6. Edit the draft's notes (generated from the merged pull requests) and publish it.

First release: `package.json` already says `0.1.0`, so step 2 is skipped and the tag is
`v0.1.0`, put on `main` once `mindal-v1` (the branch the first version was built on) is merged
into it.

## How to verify a change

1. `npm run typecheck`
2. `npm test`
3. For a change in `host/` or `scripts/build-host.mjs`: `npm run test:host` (`npm test` builds
   `mindal-host` but does not run its tests).
4. For anything the window shows or main does: `npm run test:e2e`, and look at the screenshots
   in `test-results/screenshots/`.
5. For a change to the packaging or to what a packaged app does differently (`app.isPackaged`,
   paths from `app.getAppPath()`): `npm run dist && npm run test:packaged`.
6. Update `ARCHITECTURE.md` / `AGENTS.md` if the change touched what they describe.
