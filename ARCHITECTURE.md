# Mindal architecture

How Mindal is built today. Why it is so is in the plans, each with its decisions: `AGENTS.md` lists them.
The first design is [`docs/plans/2026-12-07-mindal-design.md`](docs/plans/2026-12-07-mindal-design.md); since then
[live sessions](docs/plans/2026-12-30-live-sessions.md) changed how programs run: each session has a process of its
own, `mindal-host`, which outlives Mindal.

## Processes

```text
┌──────────────── renderer (window) ──────────────┐
│  TitleBar       title, page menu (Win/Linux)    │
│  Sidebar        workspaces, sessions, statuses  │
│  TerminalView   one xterm.js per session,       │
│                 created when first opened       │
│  SessionBar     the selected session's bar      │
└──────────────┬──────────────────────────────────┘
               │ IPC (preload + contextBridge)
┌──────────────┴──────── main ────────────────────┐
│  Model          workspaces and sessions,        │
│                 operations and events           │
│  SessionHost    what Mindal knows of each       │
│                 session, and its connection     │
│  ApiServer      unix socket / named pipe        │
│  Persistence    state and history on disk       │
│  Lifecycle      tray, menu, quit                │
└─────────────────────────────────────────────────┘
        ▲                          │ socket (frames, host/PROTOCOL.md)
        │ socket (NDJSON)          ▼
        │                     mindal-host   one process per session: its program
        │                                   in a pseudo terminal, and its screen
   mindal CLI  ← called by agents and Claude Code hooks
```

- **main** (Electron main process) owns everything that matters: the Model, the
  sessions' processes, the API server and persistence. It runs the core from
  `src/core/` in-process; the core never uses Electron.
- **mindal-host** (`host/`, Rust) holds one session, or one overlay (which always ends with Mindal): it runs the program, keeps the screen with its
  history and answers the program's terminal queries. It outlives main when that crashes, is killed
  or gets a signal, and a quit that is answered Leave Running; the next main takes the sessions on (see
  "Sessions that go on"). Any other quit ends it.
- **renderer** is a thin client. It stores nothing but the sidebar's width (in `localStorage`);
  after a crash or reload it re-reads the state and re-attaches to sessions with snapshots.
- **CLI** (`out/cli/mindal.js`) is a short-lived Node process (Electron as Node through the
  `<dataDir>/bin/mindal` shim) that talks to main over the socket.
- **run-core** (`out/core/run-core.js`) runs the same core and API server under plain Node,
  without Electron, for integration tests and the scenario test.

## Components

| Component | File(s) | Responsibility |
| --- | --- | --- |
| IDs | `src/core/ids.ts` | short prefixed IDs (`ws_…`, `s_…`, `sp_…` for splits, `ov_…` for overlays), never reused within a state |
| Model | `src/core/model.ts` | workspaces and sessions, operations, events, name resolution, defaults, status rules, session bars (state only; processes follow its events) |
| Bar items | `src/core/bar.ts` | checking and normalizing a session's bar items (`parseBarItems`), the text of a meter, a countdown, a time and the line (`meterText`, `formatRemaining`, `timeText`, `barItemText`, `barText`, `joinBarParts`), which items are shown when (`itemVisible`, `countdownTarget`, `timeTarget`) and the line's next change (`nextBarChange`); no Node APIs: the renderer and the CLI import it |
| Claude sessions | `src/core/claude-sessions.ts`, `src/core/claude-id.ts` | `isClaudeSessionId` (a UUID; `claude-id.ts`, no Node APIs: the Model, persistence, restore lines and the bridge check ids with it); the recent Claude Code sessions of a folder for the sidebar's resume submenu: `claudeProjectDir`, `parseClaudeSession`, `listClaudeSessions` (async, reads Claude's own `.jsonl` files, never writes); the Claude sessions running under Claude's background supervisor: `backgroundClaudeJobs` (entries of `<config>/sessions/*.json` with `kind: "bg"`, a live pid, `sessionId`, `jobId`; at most the 500 newest files by mtime; read-only), `claudeProcessCheck` (a pid counts as live only when the process table shows Claude Code there) |
| Claude attach clients | `src/core/claude-attach.ts` | `parseClaudeAttach` (the ref of a `claude attach <ref>` command line: `claude`, `.exe`, `…/claude/versions/<v>`, `node`/`bun` with Claude Code's script, Windows quoting; exactly one word after `attach` that is no option or known option value, more is a prompt as `ps` prints it unquoted; `claude "attach <ref>"` is indistinguishable on macOS/Linux), `refMatches` (job id, or a UUID prefix of 8+ characters), `attachedSessions` (the Mindal sessions whose program is an ancestor of a matching client); no I/O |
| Process table | `src/core/process-table.ts` | pid, parent pid and full command line of every process: `ps -A -ww -o pid=,ppid=,args=` on macOS/Linux, PowerShell's `Get-CimInstance Win32_Process` on Windows (`processTableCommand`, the parsers `parsePsOutput`, `parseWindowsOutput`); `createProcessTableReader` reads asynchronously with a 1 s cache (counted from the read's end, failures cached too) and one shared read in flight, `readFresh()` gives a table read at most 200 ms before or after the call (concurrent ones share one read), `clear()` forgets it; `hook-guard.ts` uses its `ps` arguments and parser |
| Settings | `src/core/settings-table.ts`, `src/core/settings.ts`, `src/renderer/app-settings.ts` | the app settings in `<dataDir>/settings.yaml` (the `yaml` package): the table of settings (`SETTINGS`: key, default, check, comment; whole numbers, hex colours, booleans, strings and lists of words; `bar.*`, `restore.*`, `notifications.*`, `terminal.*`), their defaults (`defaultSettings`, built from the table), how a value is shown (`showValue`: a list as `[a, b]`) and compared (`sameValue`: a list by its items) and the messages about the whole file or a section (`fileDefaultsProblem`, `sectionDefaultsProblem`, the refusals `unparsedRefusal`, `rootRefusal`, `sectionRefusal`; recognised by `isFileRefusal` and `problemRefusesWrites` for the settings window) in `settings-table.ts` (no Node APIs, no YAML: the Model's defaults come from there), parsing with errors (`parseSettings`; a YAML sequence reaches a check as an array; a file without newer keys gives them their defaults), the default file (`DEFAULT_SETTINGS_TEXT`, with an example of `commands` commented out whose key is free on this system: `defaultSettingsText(platform)`), reading and creating it (`readSettingsChoice`, `ensureSettingsFile`), the terminal theme `terminal.theme` names (`parseSettings` gives a built-in one, else `dark`; `withTerminalTheme` reads `<dataDir>/themes/<name>.json`, `dark` and a problem when it is missing or no JSON object; `readSettingsChoice` and the CLI's `settings`/`settings set` use it; `themeFileName`), the file a write goes to through a symbolic link (`linkTarget`), editing one value in place (`setSettingInText`: only the value's own text is replaced, or a line is added for a missing key or section, so every other byte stays; a list is written as a flow sequence `[a, b]`; a layout for which that does not work is written anew from the document, or refused when the file has `commands`; an edit that would change another setting or a command through a YAML anchor is refused), writing one setting into the file (`writeSetting`: the default text when there is none, atomically through a link with the file's mode; `mindal settings set` and the settings window use it), the problems with the setting each is about (`settingsProblems`: a wrong value its key, a theme file's problem `terminal.theme`, the rest none), the theme files `terminal.theme` can name (`themeNames`) and the whole-number settings' limits (`SettingSpec.min`/`max`); the window's CSS variables, message and terminal zoom (`TerminalZoom`: a step added to `terminal.font-size`, kept within 6–48, ended by a new `terminal.font-size`) from them (`app-settings.ts`, no DOM) |
| User commands | `src/core/user-commands.ts`, `src/preload/commands.ts` | the user's own commands, the list `commands` in `settings.yaml` (`SettingsState.commands`: `{name, key, run, wait}` in the order of the file): `userCommands(entries, platform)` checks the entries that `parseSettings` reads as plain values (an alias one level deep) and gives the commands that can be used and the problems, each naming the command, or `commands[N]`, counted from 1, without a name. A key is compared in one form (`canonicalAccelerator`: `Cmd+Ctrl+Alt+Shift+<key>`, strict about names, an Electron accelerator) with the keys Mindal takes itself (`takenAccelerators(platform)`: `appAccelerators` with the pane keys, and the menu roles' default keys, off macOS F11 and the sidebar's Rename key F2) and with those of the earlier commands; a refused key leaves the command without one. The problems are in `SettingsState.errors`, so the message bar, `mindal settings` and the settings window (at the top) show them. No Node APIs and no YAML |
| Terminal theme | `src/core/terminal-theme.ts` | `TerminalTheme` (background, foreground, cursor, selection, optional `cursorAccent`, `selectionForeground` and 16 ANSI colours), the built-in `DARK_THEME` (Mindal's colours before themes were a setting) and `LIGHT_THEME` (VS Code's Light+ terminal colours and palette), `builtInTheme`, `themeColor`, `relativeLuminance` and `parseThemeFile` (xterm.js theme keys; `#rgb`/`#rrggbb`; unknown keys and wrong colours as problems, the rest kept; the keys left out and the wrong ones come from the file's base: `"base": "dark"`/`"light"`, else `light` for a background with a relative luminance above 0.5 and `dark` otherwise, which the problem names; no JSON object: no theme). No Node APIs: the renderer imports it |
| Viewer content | `src/core/viewer-target.ts`, `src/core/viewer.ts`, `src/core/markdown.ts` | what `mindal view open` shows: a target's kind (`viewerKind`: `.md`/`.markdown`, `.html`/`.htm`, an absolute `http(s)` URL; `viewer-target.ts`, no Node APIs, for the CLI's check before it connects); a file page's scope (`viewerScope`: the file's folder, null for the root, a drive's root or the home folder; `scopedPath`: a request path, the file's absolute path (`requestedFile`), refused out of the scope before and after `realpath`, the opened file itself always served (also as a symbolic link out of its folder), only that file when the scope resolves to a root or the home folder); the responses of the `mindal-view://<token>/<absolute path>` scheme (`viewerFileUrl`: each part URL-encoded, Windows paths as `/C:/…`, UNC paths as `/UNC/<server>/<share>/…`, so a page's `../` link names the real file; `viewerResponse`: an open viewer's token only, 403/404/415 helper pages in the theme's colours, markdown rendered up to 8 MB, other files streamed by the type of the name asked for with `Range` support, HTML and CSS UTF-8 unless they name their encoding, `Cache-Control: no-store`, `Access-Control-Allow-Origin: *`, `Referrer-Policy: no-referrer`, a CSP that runs scripts only with `--js`); `renderMarkdown` (`markdown.ts`: markdown-it CommonMark with tables and strikethrough, raw HTML as text, `diff` fences coloured, the page in the terminal theme's colours) |
| Protocol | `src/core/protocol.ts`, `src/core/types.ts` | NDJSON framing (16 MiB line cap), request/response/event types; `types.ts` (no Node APIs, also used by the renderer): the wire shapes of workspaces and sessions, method and event names, error codes, `MindalError` |
| Process tree | `src/core/process-tree.ts` | `ProcessTree`: a program and everything it started, on macOS and Linux from `ps`: signals to all its process groups, never to a reused PID (`liveTreeGroups`; the program of a host is known by its start time once a table has shown it as the host's child, a host as a process that was there at a time when the PID was certainly its own; nothing is signalled before), and the program in the terminal's foreground (`foregroundOf`, a 1 s cache) |
| Shell jobs | `src/core/shell-jobs.ts` | what would be lost with a shell, for the quit question: `jobOf`, for an exec session `execProgramOf` (macOS, Linux: a `ps` table), `readWindowsJob` (`mindal-host --programs`) |
| mindal-host | `host/` (Rust) | one process per session with its program and screen (see "Build"; the contract is `host/PROTOCOL.md`). In `host/src/`: `main.rs` (start, signals), `session.rs` (the program, the screen and the client of one session), `client.rs` (the frames that wait for a client), `protocol.rs` (the frames), `pty/` (the program in a pseudo terminal: `unix.rs`, `windows.rs` with ConPTY, `programs.rs`: which processes are a session's), `socket/` (Unix socket, named pipe), `files.rs` (atomic writes, private folders), `win.rs`, `keep.rs` (`mindal-host keep`), `screen.rs` (screen and history over libghostty-vt), `parser.rs` (output split into text and sequences by xterm.js's rules), `window.rs` (the window's modes, the replies to queries), `colors.rs`, `osc.rs` (the reported OSC and the kept facts), `ffi.rs` (the library's C functions), `bin/screen_check.rs` (`screen-check`: drives a screen for the tests). `build.rs` links the library of `vendor/ghostty-vt` (git-ignored); `licenses/` holds the notices that cargo does not know; `check/` recordings of made-up programs and of a conversation with a host of protocol 1, and the scripts that made them |
| Session backend | `src/core/session-backend.ts`, `src/core/host-client.ts`, `src/core/host-protocol.ts`, `src/core/host-files.ts` | Mindal's side of `mindal-host` (see "Mindal's side of `mindal-host`" under Build): the only way to a session's program: the interface `SessionBackend` / `SessionProcess` and `HostBackend`, its real implementation; one connection (`HostClient`); the frames and what is in them; the copy of the program and the host files |
| Shell | `src/core/shell.ts`, `src/core/shell-env.ts`, `src/core/shell-integration/` | default shell per OS, shell override, the shell choices of `terminal.shell` and `session new --shell` (`resolveShellChoice`), exec command plan, login-shell environment capture, env sanitizing (also what the start of an AppImage adds), OSC 133/633 E/7 integration scripts and their injection |
| Terminal queries | `src/core/terminal-queries.ts` | `swallowQueries()`: the window's xterm.js answers no terminal query (DA, DSR, colours), because `mindal-host` answers them; no Node APIs |
| Character widths | `src/core/char-width.ts`, `src/core/char-width-table.ts` | `useCharWidths(terminal)`: the columns of every character in an xterm.js and which characters share a cell, as in libghostty-vt's grapheme mode; used by the window's terminals, and in tests by the ones without a window |
| SessionHost | `src/core/session-host.ts`, `src/core/command-marks.ts`, `src/core/session-note.ts`, `src/core/keys.ts`, `src/core/plain-text.ts` | per session: its process, readiness, write/press/read, OSC 0/2/7/133/633 E, exit, close |
| Overlays | `src/core/overlays.ts` | `Overlays`: the programs that run over a session's terminal, one per session: open, `block`, the end of the program, close, the end with the session and with Mindal (see "Overlays" under Core) |
| Restore lines | `src/core/restore.ts` | which command lines a restart types again and how (no Node APIs): each takes the line's `LineSyntax` (`posix`: zsh, bash, fish quoting; `pwsh`: PowerShell's backtick escapes, `''`/`""` inside quotes, `\` a plain character, no `VAR=value` prefixes); a substitution (`$(…)`, `` `…` ``, PowerShell's `(…)`/`@(…)`) is part of its word, quotes and nesting followed; `programOf` (the first word after `VAR=value` words, its last path part), `isChained` (an unquoted `;`, `&`, `|`, `&&`, `||`, newline), `keptLine(line, commands)` (null: not in `restore.commands`, chained, `claude -p`/`--print`, `claude --cloud`, `claude -w`/`--worktree`, a `claude` line with an unquoted redirection, a `claude` subcommand other than `attach`), `claudeLineId` (the UUID of `--session-id`, else of `--resume`/`-r` without `--fork-session`), `claudeResumeLine(line, id)` (the prompt and other operands, `-c`/`--continue`, `-r`/`--resume [id]`, `--fork-session`, `--session-id <id>`, `--from-pr [value]`, `--teleport [session]` dropped, `--resume <id>` added; `claude attach …` unchanged; line continuations removed), parsed as Claude's commander parser does from a table of its options (`claude --help`: value-taking, optional-value and variadic options, short flags, subcommands) ; `isClaudeAttachLine` (a `claude attach …` line, typed again as it is); `withoutAssignments` (the line from its program word on: a closed session's line saved while restore is off) |
| Persistence | `src/core/persistence.ts`, `src/core/atomic-write.ts`, `src/core/local-time.ts` | `state.json` (atomic, debounced), validation, corrupt-file handling, history snapshots; `atomicWrite` (temp file, fsync, mode, rename, folder fsync) is shared with the CLI shim, `setup claude` and `setup codex`, and its non-blocking twin `atomicWriteAsync` writes the history snapshots; `local-time.ts`: local date/time parts for the restart separator and file names |
| Core | `src/core/core.ts`, `src/core/run-core.ts` | `startCore()` wires Model + SessionHost + Persistence (+ ApiServer with `api: true`), first launch and restore, periodic snapshots, `shutdown()`; the dispatch shared by IPC and the API server; the sessions that go on without Mindal (`adopt`, `noteOf`), the routing of Claude Code reports (`session.route`) and the reset of routed sessions on detach; `run-core` runs it with the API without Electron |
| ApiServer | `src/core/api-server.ts` | socket / named pipe, stale socket removal, method dispatch, event subscriptions, waits |
| CLI shim | `src/core/cli-shim.ts`, `src/main/cli-shim.ts` | writes `<dataDir>/bin/mindal` and `mindal.cmd` (plain `node` for run-core, Electron as Node for the app); for a status or bar report they run `mindal-host keep` in place of the CLI, which starts the CLI itself while Mindal is open (see "Reports while Mindal is closed"); without the app's program they end with 4 |
| Reports | `src/core/reports.ts`, `src/core/report-target.ts`, `src/core/hook-guard.ts`, `src/core/claude-plan.ts`, `src/core/bar-template-file.ts`, `src/core/config-dirs.ts` | what `status set` and `bar report` do with a report (`reportStatus`, `reportBar`), for the CLI and for kept reports: where a hook or status line report goes (`report-target.ts`: background routing, stale run ids); the nested-agent guard of `status set --hook` (`hook-guard.ts`: a `claude` or `codex` run by another agent); `bar report`'s plan detection (`claude-plan.ts`) and template file (`bar-template-file.ts`: `<dataDir>/bar.txt` or the built-in `bar-default.txt`, which `bar customize` copies there); the data folder and Claude's config folder as the environment names them (`config-dirs.ts`) |
| Kept reports | `host/src/keep.rs`, `src/core/kept-reports.ts` | the reports of agents while Mindal is closed: `mindal-host keep` writes them (and runs the CLI while Mindal is open), `KeptReports` applies them at the next start (see "Reports while Mindal is closed") |
| Main | `src/main/index.ts`, `src/main/window.ts`, `src/main/settings-window.ts`, `src/main/app-page.ts`, `src/main/viewer-protocol.ts`, `src/main/viewer-scroll.ts` | the viewer scheme `mindal-view:` (registered as privileged before `ready`, answered from `core.viewerResponse`) and the viewer frames' navigation and popup rules (`viewer-protocol.ts`, no Electron values), a file viewer's scroll position kept over its reload (`viewer-scroll.ts`, no Electron values), data folder (`MINDAL_DATA_DIR`), single-instance lock, `startCore` with the API and the shim, the window (close hides it, a crash reloads it, it never leaves the app's page), the settings window (one at a time, closing destroys it), the quit confirmation, the close confirmation's message box and shutdown on quit |
| IPC bridge | `src/main/bridge.ts`, `src/main/ipc.ts`, `src/preload/index.ts`, `src/preload/messages.ts`, `src/preload/api.d.ts` | renderer ⇄ core: the core's dispatch plus the window's methods (session closes that ask while a program runs, workspace closes that always ask, the Claude sessions of a folder), Model events, attach snapshots with sequence numbers, output batching, flow control and resync, the input lock; the same terminal requests for an overlay by its ID |
| Menu and shortcuts | `src/main/menu.ts`, `src/preload/commands.ts` | the app menu with per-OS accelerators and an `id` on every item (Settings…, ⌘, / Ctrl+,, in the macOS app menu and in File elsewhere, opens the settings window from main; the window's page runs the key as `app.openSettings`); its description for the page menu (`pageMenu`), the lookup of a page item (`findMenuItem`) and how a role item runs (`roleAction`, `applyRoleAction`); the Commands menu (see "Commands" under Main); the shortcut table and its key matcher (`commandFor`) shared by main and the window, and by the core for the keys of the user's commands (see "User commands") |
| Title bar | `src/main/title-bar.ts`, `src/renderer/title-bar.ts`, `src/renderer/menu-model.ts`, `src/renderer/title.ts`, `src/preload/messages.ts` | the window frame per OS (no Electron values: `titleBarOptions`, `pageDrawsMenu`); the bar the page draws (icon or traffic-light gap, page menu, title, the Split Session button); the page menu's state (`MenuModel`, no DOM); the bar's and the OS window's title and the Split Session button's tooltip (no DOM); the shared constants (`TITLE_BAR_HEIGHT`, `TITLE_BAR_COLOR`, `TRAFFIC_LIGHT_X`, `TRAFFIC_LIGHT_GAP`) and the `PageMenu` types |
| Attention | `src/main/attention.ts`, `src/main/index.ts`, `src/renderer/badge-image.ts` | system notifications when a session not looked at becomes a status `notifications.statuses` lists, their click (show, focus, select), the badge with the number of blocked and done sessions; the rules and `AttentionWatch` without Electron values |
| Lifecycle | `src/main/tray.ts`, `src/main/lifecycle.ts`, `src/main/resources.ts`, `resources/` | the tray icon and its menu; `resourcePath()` gives the icon paths; the rules (no Electron values): close → hide/minimize per OS, tray icon file and menu, the quit question, the close questions' texts and buttons, crash-reload limit, the corrupted-state notice; icons drawn by `scripts/make-icons.mjs` |
| Renderer | `src/renderer/*` | title bar, its Split Session button, page menu and title (`title-bar.ts`, `menu-model.ts`, `menu-list.ts`, `title.ts`), state and selection (`state.ts`), navigation rules (`navigation.ts`), sidebar with statuses, keyboard and context menus (`sidebar.ts`, `context-menu.ts`, `popup-menu.ts`), the sidebar's activity line (`activity.ts`), the session tree's rows (`tree.ts`), dragging rows to reorder (`drag-order.ts`), the sidebar's drag handle and width (`sidebar-sash.ts`, `sidebar-width.ts`), the terminal's column changes paced during a drag (`column-pacer.ts`), terminal views (`terminal-view.ts`, `output-gate.ts`), file drops (`drop.ts`), lock line (`lock-line.ts`), session bar (`session-bar.ts`), shortcut matching and Shift+Enter's bytes (`shortcuts.ts`), wheel rows for programs that track the mouse (`wheel.ts`), the panes a selection shows, the widths a divider drag gives and Split With's choices (`split-layout.ts`), the dividers between panes (`split-sash.ts`), the settings window's page (`settings.html`, `settings-page.ts`, `settings.css`; its fields from `settings-form.ts`, no DOM), a session's viewer over its pane's terminal (`viewer.ts`: the strip's name, Open in Browser, the frame's sandbox, what a viewer change does; `viewer-view.ts`: the strip and the frame at `app.viewerFrame`'s URL, a new frame for another target, the reload through `app.reloadViewer`, the error panel, the keyboard focus in its frame), an overlay's terminal over both (`terminal-view.ts`; its rules in `overlay.ts`, no DOM) |
| CLI | `src/cli/*` | parser, commands, client, exit codes (`main.ts`, `client.ts`); the skill text (`skill.md`); `setup claude` (`setup-claude.ts`); `setup codex` (`setup-codex.ts`: Codex's status hooks in `hooks.json`); what a report does is in the core (see Reports) and the bar template in `src/core/bar-template.ts` (no Node APIs) |

## Model

- Workspace: `{id, name, cwd, sessions: SessionId[], splits: Split[]}`; `sessions` is the display order, a
  pre-order of the session tree (each session followed by its descendants), so a flat workspace
  is a plain list and `position` (CLI `--json`) is the place in it.
- Split: `{id: SplitId /* sp_… */, sessions: SessionId[], sizes: number[]}`: 2 or more sessions
  of the workspace shown side by side, left to right, and their widths as fractions (each > 0,
  summing to 1). A session is in at most one split. The pane order is the split's own: moving
  sidebar rows never reorders panes.
- Session: `{id, workspace, name, cwd, mode: 'shell'|'exec', exec, shell, owner: 'user'|SessionId,
  parent: SessionId|null, folded, userInput: 'locked'|'unlocked', state: 'running'|'exited', exitCode, title, status: {state, msg, at},
  bar: BarItem[], split: SplitId|null, splitPlace: number|null, viewer: Viewer|null, overlay: Overlay|null}`; `split` and `splitPlace` (1-based, left to right)
  are derived from the workspace's `splits`, never saved. `viewer` (`{kind: 'markdown'|'html'|'url',
  target, js, revision}`, the page shown over the terminal by `mindal view open`) is live only:
  never saved, null for created, loaded and reopened sessions, left out of the reopen record and
  cleared when the session closes (`session.closed` carries `viewer: null`). `openViewer {session,
  workspace?, kind, target, js?}` (an exited session too; `kind` one of `VIEWER_KINDS`, `target`
  not empty, `js` a boolean, true only for `html`, else `invalid_params`; the core checks the
  target itself first) sets a new viewer at `revision: 1`, or for the same kind, target and `js`
  keeps it with `revision + 1`; `closeViewer {session, workspace?}` clears it (no viewer: the
  session unchanged, no event); `bumpViewer(id, target)` (internal: the core's file
  watcher) adds 1 to the revision of a viewer still showing `target`. Each change emits
  `session.viewer` with the session; `session.wait` ignores it. `overlay` (`{id /* ov_… */, command,
  name: string|null, wait, state: 'running'|'exited', exitCode}`, the program that runs over the
  terminal; `exited`: it waits for a key) is live only in the same way; `setOverlay(id, overlay|null)`
  (internal: `overlays.ts`) changes it and emits `session.overlay` with the session.
- Own shell: `shell` is the session's own shell choice (a value as `terminal.shell` takes it,
  trimmed), or null when it follows `terminal.shell` (and for exec sessions). `createSession`'s
  `shell` (a non-empty string; with an `exec` → `invalid_params` `Give either exec or shell, not
  both`) sets it; without it a shell session made with `splitOf` (the window's Split Session
  too) copies the own `shell` of that session (null stays null), any other gets null. The Model
  does not check that the shell exists (the core does, before it calls `createSession`). There
  is no workspace shell. Saved in `state.json` and in the closed sessions, so a restart and a
  reopen keep it; a saved session without the field loads with null.
- Splits: `createSession`'s `splitOf` (a session of the workspace by ID or name) puts the new
  session right after that session in its split, or makes a new split `[splitOf, new]`; the
  widths become equal. `after` (a session of the workspace; excludes `parent` and `top`) gives
  the new session that session's parent and puts it right after its block (it and its
  descendants), keeping the pre-order (the window's split). `splitOf` alone (none of `parent`,
  `top`, `after`: an agent's `session new --split-of`, or any API call) places the session as
  `after = splitOf` does, and its owner is that session's parent, or `user` when that session is
  top-level (input unlocked), whatever `owner` is sent; `splitOf` with `parent`/`top` places and
  owns as those and `owner` say, and `after` + `splitOf` (the window's Split Session, no owner)
  is the user's. A session of another workspace given to either is `invalid_params`.
  `unsplitSession` (`session.unsplit {session, workspace?}`) takes a session out of its split
  (nothing when it is in none); closing a session does the same: the other panes share its width
  in proportion, and a split left with one session ends (its ID retired). `joinSession`
  (`session.join {session, splitOf, workspace?}`) joins an open session into the split of
  `splitOf` (a session of the same workspace, by ID or name; another workspace's or the session
  itself is `invalid_params`), right after it, or into a new split `[splitOf, session]`; the
  widths of that split become equal. A session in another split leaves it first (as
  `unsplitSession`: only the session moves, two splits are never merged); one already in that
  split changes nothing and sends nothing. Only splits change: order, tree, owners and locks
  stay. `resizeSplit`
  (`split.resize {split, sizes}`) sets the widths (one number above 0 per pane, normalised; else
  `invalid_params`) and returns the split. Every split change emits `session.updated` for each
  session whose `split`/`splitPlace` changed (a member that left, one whose place shifted, the
  members of an ended split; with `session.created` first for a new session), then
  `workspace.updated` with the splits; a closing workspace takes its splits with it.
- Session tree: `parent` is the session it was started under (a live session of the same
  workspace) or null; separate from `owner` (the input lock). `createSession`'s `parent` (an ID)
  that is not a live session of the workspace gives a top-level session (a caller in another
  workspace), a `parent` that is not ID-shaped is a name looked up in the workspace (`not_found`
  otherwise); `top: true` excludes `parent` (`invalid_params`). A child goes after its parent's
  last descendant, a top-level session at the end. `moveSession` moves the session's block (it
  and its descendants) among its siblings (`to` counts siblings, `before`/`after` must name a
  sibling, else `invalid_params`) and returns its display `position`. Closing a session moves its
  children up to its parent in place (`session.updated` each, before `workspace.updated`); a
  closing workspace closes them with the parent they had. `session.close {session, workspace?,
  withHelpers: true}` (`withHelpers` a boolean when given, else `invalid_params`) closes the
  session's whole block instead (it and its descendants, its helpers): in reverse order, the
  deepest and last rows first and the session itself last, each leaving its split and getting
  `session.closed`; nothing moves up; then the folded parent left without children is unfolded,
  surviving sessions whose split fields changed get `session.updated`, and one `workspace.updated`
  follows (`finishClose`, shared with the plain close). The window moves its selection at each
  `session.closed`, so this order leaves it on a session outside the block in the end; on the way
  it can pass through sessions of the block that close next (a closed row's parent, its neighbour
  pane), each shown for a moment. `descendants(id)` gives a session's helpers in tree order. `foldSession` (`session.fold {session, folded}`, the
  window's fold arrow) sets `folded` (`session.updated` on a change, saved); a session without
  children stays unfolded (folding it changes nothing), and one that loses its last child is
  unfolded (`session.updated`), so a child created later is never hidden. `session.select
  {session, workspace?}` (`mindal session select`) is the core's, not the Model's: it resolves
  the session and hands its ID to `CoreOptions.onSelect` (the window selects it, unfolding its
  ancestors); without `onSelect` (run-core) it fails with `no_window` `Mindal has no window` (exit 1).
  `treeOrder(ids,
  parentOf)` puts a list in pre-order (also used when loading `state.json`).
- Closed sessions (`Model.closed`, newest first): every `closeSession(params, by)` records one
  `ClosedEntry {by, at, sessions}` before it removes anything: `sessions` in tree order, the top
  first, each a `ClosedSession` (the session as it is saved, with its recorded line and Claude id,
  plus for the top `prev`/`next`, its siblings before and after it, and `movedChildren`, the
  children that moved up a level on a plain close). A with-helpers close is one entry with the
  whole block. `by` is a second argument, never a param: the agent API's `session.close` always
  records `agent`; only the bridge passes `'window'` (it calls the Model directly). The line
  recorded is `ModelOptions.reopenLine(id)` when given (the core's: the running `claude` line as
  its resume line, a `claude attach` line as it is, else none; with the Claude id the line
  resumes, which the entry keeps as its Claude id), otherwise the restore line; a
  restore line or Claude id still the one `load` read stays out. Each kind keeps its newest
  `MAX_CLOSED_PER_KIND` = 20 entries; `closeWorkspace` records nothing and drops that workspace's
  entries; dropped entries go to `ModelOptions.onClosedDropped(ids)`. Closed IDs stay in
  `retired` while listed. `isListedClosed(id)`; `closedEntry({session?, by?})` (a copy: the entry
  holding a closed ID, `not_found` `Closed session not found: <id>`, or the newest, of kind `by`
  when given, `not_found` `No closed session to reopen`); `reopenSession({session?, by?})` takes
  that entry out of the list and its IDs out of `retired` and brings its sessions back under
  their IDs: the top under its saved parent when that is live in the workspace (else top level),
  after `prev`'s block when `prev` is still a sibling, else before `next`, else last; the inner
  sessions after it in their saved tree; moved-up children still under the parent they moved to
  back under it as whole blocks (the top then where the first of them was). Each comes back a
  running shell (`mode: 'shell'`, no `exec`, no title; its own `shell` kept, null for one that ran
  a program), `idle`, an empty bar, in no split, its name made unique, owner and input lock kept, folded only with children; no restore line or
  Claude id. Events: `session.created` per session in tree order, `session.updated` per child
  moved back, one `workspace.updated`; it returns the named session or the top.
- Statuses: `working`, `blocked`, `done`, `error`, `idle`. `blocked`/`done` reset to `idle` when
  the user opens the session (`markSeen`) and when an agent writes or presses a key. A
  server-side `reported` value (the last `setStatus` since the agent's last `write`/`press`)
  backs `session wait --status`.
- Status message (`status.msg`, the sidebar's activity line): `session.setStatus {state, msg?,
  keepMsg?}` follows `nextStatusMsg` in `model.ts`. A given `msg` wins (`''` included). Without
  one, a plain report clears it; a report with the internal boolean `keepMsg` (anything else is
  `invalid_params`; `status set --hook` sends it) gives `null` for `idle`, keeps the message on
  `done` only from `done`, and for `working`/`blocked`/`error` keeps the current message, none
  from `done` (a `done` message tells what ended), or from `idle` brings back the kept-aside one
  (a message stored with `idle` is not kept). `status set
  --hook` sends no `keepMsg` for the UserPromptSubmit hook's `working` (its JSON's
  `hook_event_name`): a new prompt starts a new turn, so the message and the kept-aside one go
  (also after a turn stopped with Esc or a denied prompt, which send no Stop hook). Kept aside: the reset of a `blocked` session (by
  `markSeen` or an agent's write/press) moves its message into a private `keptMsg` map; every
  `setStatus`, the shell's own end of the session's command line (`Model.dropKeptMsg`, from the
  core's `lineEnded`: a `claude` killed without its `idle` hook leaves nothing to a later one, also
  when the later one's UserPromptSubmit hook could not read its JSON on stdin and so sent
  `keepMsg`; not
  when the restore line is kept for a live job: a job-control stop, Ctrl+Z, after which `fg`
  resumes the same program, the end of a `jobs`/`bg` line, or `fg %9` for no such job) and
  the session's close drop the entry, so one exists only while the session is `idle` after a
  `blocked` reset. When the hooks report one permission prompt twice, the second `blocked` report
  brings the kept message back and its reset puts it aside again. The kept message is never on the
  wire (`session.status`, `session.list`, `--json`) nor saved.
- Operations: `workspace.list|create|rename|move|close`,
  `session.list|get|create|rename|move|close|fold|unsplit|join|write|press|read|setStatus|setUserInput|markSeen|setBar|getBar|wait`,
  `split.resize`, `events.subscribe`, `app.ping`.
- Events: `workspace.created|updated|closed`, `session.created|updated|exited|closed`,
  `session.status`, `session.bar`, `session.viewer`, `session.overlay`, `workspaces.reordered` (`{order: WorkspaceId[]}`, the full
  list, after a workspace move); each (but that one) carries the full object after the change (`*.closed`: the object as it
  was). `settings.changed` carries the app settings (`SettingsState`: `{values, errors, commands, terminalTheme}`: the user's own commands, and the resolved colours of `terminal.theme`). Creating, closing or moving a session also emits `workspace.updated` (its `sessions` list
  changed); closing a workspace emits `session.closed` for each of its sessions first.
- App settings: `getSettings()` gives the settings in use (`ModelOptions.settings` at the
  start, default every setting's default); `setSettings(state)` keeps a new reading of
  `settings.yaml` and emits `settings.changed`, also when nothing changed (every save of a file
  with errors shows them again). Not saved in `state.json`.
- Events go out synchronously, after the change is made. A listener must not throw to fail an
  operation: a thrown error is reported (`onListenerError`, default `console.error`) and
  skipped, so the operation's caller and the other listeners are not affected. A failure in a
  listener has its own way back, e.g. the SessionHost reports a failed spawn with `setExited`.
  An event raised while an event is being sent (a listener's change, e.g. the SessionHost
  reporting a missing cwd or a failed spawn while it starts a session on `session.created`) is
  queued and sent once the current event has reached every listener, so all listeners see the
  events in the order they happened (`session.created`, then the `session.updated` with the home
  folder, then `workspace.updated`).
- The Model holds state only. It never starts or kills processes: the core follows its events
  (`session.created`, `session.closed`) to drive the SessionHost, and the SessionHost reports
  back through `setCwd`, `setTitle`, `setExited`. `agentInput(id)` is what `session.write` /
  `session.press` call to clear `reported` and reset `blocked`/`done`.
- `exportState()` / `load(state)`: the persistent state (workspaces with their splits and
  sessions in sidebar order, sessions without `status`, `bar`, `split` and `splitPlace`,
  `retiredIds`, `retiredSplitIds` when a split has ended, and `closed` when the list of closed
  sessions holds any); `load` fills an empty model without events,
  every session `idle` with an empty bar and its split fields from its workspace's splits.
- Defaults: workspace cwd = the given `cwd` (the CLI passes its own cwd) or the home folder;
  session cwd = the workspace's; name = `--name` (rejected with `invalid_params` when taken in
  the workspace, like a rename), else `shell` or the exec program's basename, with `-2`, `-3` …
  when taken in the workspace; owner = the given `owner` session if it exists, else `user` (for
  `splitOf` alone: that session's parent, or `user`; see Splits); `userInput` = `locked` iff owner
  ≠ `user`. `cwd` values must be absolute. Renaming a session to a name taken in its workspace is
  rejected. A blank name counts as not given (a workspace needs one); names that look like IDs
  (`s_…`, `ws_…`) are rejected. `status.at` is Unix time in seconds.
- Bar: the items of the line the window draws under the selected session's terminal, `[]` when
  it has none. `BarItem` (`src/core/types.ts`) is `{type: 'text', text}`,
  `{type: 'meter', value /* 0–1 */, width? /* 1–20 cells, default 6 */,
  style? /* 'text' (default) | 'graphic' */}`,
  `{type: 'countdown', to /* Unix seconds */, done? /* default '—' */, repeat? /* seconds */}`,
  `{type: 'time', at /* Unix seconds */, day? /* 'auto' (default) | 'never' */, repeat?}` or
  `{type: 'separator'}` or `{type: 'spacer'}`; every item but a separator or a spacer may have `color?` (`default|dim|green|yellow|red|blue`
  or a hex colour `#rgb`/`#rrggbb`, stored lower-case), `title?` (the tooltip) and `from?`/`until?`
  (Unix seconds: shown while `from ≤ now < until`). Items are drawn back to back: text with its
  spaces, a meter as `▰▱` (with `style: 'graphic'` the window draws a rounded bar of the same
  length instead; its text, as `mindal bar show` prints it, is `▰▱` for both styles; a `style`
  other than `text`/`graphic` is dropped, so the meter is text), a countdown as the time left in
  whole minutes (`formatRemaining`: `1d 4h`, `2h 15m`, `15m`, `0m` under a minute), a time as
  `HH:MM` in local time, 24-hour, with the weekday (`Fri 18:40`) when `day` is `auto` and it is not
  today (`timeText`), a separator as `│`, a spacer as empty space that takes the line's free width
  (several share it equally; they shrink to nothing first when the line is too narrow; no other
  fields, as for a separator; `isLayoutItem` names both). With `repeat` a countdown or time rolls
  on past its time to the next `to + k·repeat` (`countdownTarget`, `timeTarget`): a countdown then
  starts again from `repeat` and never shows `done`. `barText` gives only the items shown at the
  time (`itemVisible`), each run of spacers between two of them as two spaces and a run at the
  start or the end as nothing; `nextBarChange` the next time the line's text changes without new
  items (a countdown's minute or target, a repeating time's target, the next local midnight under
  an `auto` time, a `from`/`until`).
  `session.setBar {session, workspace?, items, memo?, claudeSession?}` (`claudeSession` is internal,
  see "Claude session id") checks and normalizes the items
  (`parseBarItems` in `src/core/bar.ts`: at most 64; C0/C1 control characters removed from
  strings; text and `done` at most 200 characters, `title` 500; `value` clamped to 0–1, `width`
  rounded and clamped to 1–20; `repeat` rounded and clamped to 60–31 536 000; `day` one of the
  two names; unknown keys dropped; anything else `invalid_params` naming the
  item, `items[2]: …`), stores them and emits `session.bar` only when they changed (Claude Code
  reports after every message, mostly the same line); `items: []` clears. The session exiting
  (`setExited`) clears a non-empty bar, `session.bar` going out before `session.exited`. Bars
  are not saved: a restored session starts with `[]`. `session.wait` ignores `session.bar`.
  `setBar`'s optional `memo` (any JSON value of at most 4 KB serialized, `MAX_BAR_MEMO_BYTES`,
  else `invalid_params`) is what the bar's drawer keeps between its runs: the Model holds it
  beside the session, never in the `Session` wire shape, events or `state.json`; every `setBar`
  replaces it (or removes it when absent or null), and it goes with the bar (`items: []`, exit).
  `session.getBar {session, workspace?}` → `{items, memo}` (`memo` null when none).
- Claude session id: `Model.claudeSessions: Map<SessionId, string>`, kept beside `barMemos` for
  the sidebar's resume submenu. `session.setBar` takes one more optional, internal param,
  `claudeSession` (a UUID string: sets; absent leaves it as is; anything else is ignored); it is
  in neither `skill.md` nor the CLI help. `mindal bar report` sends `statusLine.session_id` with
  it on every report, also when the template renders no items. It is separate from `memo`, so
  `bar clear`, `bar set` and an empty render never drop it; it is not in the wire shape or
  events, and goes when the session closes or its process exits. It is saved in `state.json`
  (`SavedSession.claudeSession`, see "Restore lines") and loaded back; a kept `claude` line that
  starts sets it to the id the line names (`claudeLineId`; none: cleared until Claude reports
  one) through `Model.setClaudeSession`, and `claudeSessionOf(id)` reads it.
  `findClaudeSessions(claudeId)` (every Mindal session holding that
  Claude id, the most recently reported last) is what the bridge asks. A Claude session counts
  as open in a Mindal session only while a program runs there (`core.runningPrograms`), so a
  quit Claude leaves no stale match. Known gap: after Claude quits and another program starts in
  that session, a click switches to it.
- Name resolution: a session is its ID, or a name plus a workspace (ID or name); a name without
  a workspace is `invalid_params`, nothing found is `not_found`, several matches `ambiguous`; an
  ID given with a workspace it is not in is `not_found` (the workspace may be given by ID or by
  its name, even a name shared by several workspaces).
- IDs: 4 random base-36 characters after the prefix (longer when collisions pile up), never one
  that a live or closed workspace/session/split of the state used (`retiredIds`,
  `retiredSplitIds`).

## Sessions and processes

- **Shell:** a shell session starts its own `shell`, else `terminal.shell` of the moment it starts
  (the core's `shellFor`, asked by the SessionHost at each start: a new session, a restart, a
  reopen). `resolveShellChoice(value, lookup)` (`shell.ts`) turns a choice into a program and
  arguments, or null when it cannot be found here:
  - `default`: the user's login shell (`$SHELL`, else the account's shell, else `/bin/sh`) with
    `-l` on macOS/Linux; on Windows `pwsh` from PATH, else Windows PowerShell, with `-NoLogo`
    (`defaultShell`). A shell override (tests: `MINDAL_TEST_SHELL`, `startCore({shellOverride})`)
    is a command line used as is, without login args, and stands for `default` only.
  - `pwsh` (`-NoLogo`; macOS/Linux `-l -NoLogo`, a login shell) from the PATH; on Windows only `powershell` (System32's Windows PowerShell,
    `-NoLogo`), `cmd` (`%ComSpec%` when it exists, else System32's `cmd.exe`), `git-bash`
    (`gitBashPath`, as VS Code: `Git\bin\bash.exe` under `%ProgramW6432%`, `%ProgramFiles%`,
    `%ProgramFiles(x86)%`, `%LocalAppData%\Programs`, then next to `git.exe` on the PATH; never a
    bare `bash`; `--login -i`), `wsl` (System32's `wsl.exe`). These are `SHELL_CHOICES`.
  - Any other value is a command line: the whole value when it is an existing file's absolute
    path (a path with spaces given alone), else `splitCommandLine` (quotes). A program with a path
    separator must be an existing absolute path (executable on macOS/Linux); a bare name is looked
    up on the PATH of the captured login environment (macOS/Linux), then of the app's
    environment (`shellEnv`). Without arguments: `-l` on macOS/Linux, `-NoLogo` for a PowerShell
    on Windows, else none; given arguments are used as given.

  The core resolves a choice whose program is looked up on a PATH (`choiceSearchesPath`: `pwsh`
  and a bare name; macOS/Linux) only once the login environment is captured (`shellFor` then
  returns a promise); any other at once. A choice not found starts the default shell
  (`defaultShellChoice`) with the notice `mindal: shell not found: <value>; started the default
  shell` written into the terminal before the spawn. `session.create` with a `shell` (and no
  `exec`) resolves it first (after the login environment when it needs it) and answers
  `invalid_params` `Shell not found: <value>` without making a session. A resolution (a walk over
  the PATH's folders with synchronous file checks) is kept per trimmed value for `SHELL_CACHE_MS`
  (5 s; `CoreOptions.shellCacheMs` in tests), dropped once older at the next lookup that misses,
  and all dropped when the login environment is captured and at each read of `settings.yaml`;
  `session.create`'s check looks a choice cached as missing up again. A bare name is looked up
  only in a PATH's absolute folders (`findExecutable(…, absoluteOnly)`): a relative entry would
  name a different program per session folder.
- **Exec:** `/bin/sh -c` runs a script that first checks the program (`command -v`; missing →
  `mindal: command not found: <program>` and exit 127), then `exec <command>` for a simple
  command (plain `<command>` for compound commands, leading `VAR=value` and commands of sh itself
  such as `exit`, `eval` and `exec`: `SH_ONLY`). Windows:
  `cmd.exe /d /s /c "<command>"`, exit 9009 reported as 127 with the same message, and so is any
  code but 0 of a line that names one program which is certainly not there (`isMissingOnWindows`: `/c`
  may report it with 1; a file that cannot be looked at, a name with a `/`, and any name with a PATH
  entry that cannot be told, count as there).
- **Environment:** shell sessions start from the process environment, exec sessions from the
  login environment captured once (`<shell> -l -i -c 'env -0'` between random markers, accepted
  as soon as the closing marker arrives, 10 s timeout, any failure → the process environment). Both are sanitized (no `CLAUDECODE`,
  `CLAUDE_CODE_*`, `CLAUDE_JOB_DIR`, `MINDAL_*`, `ELECTRON_RUN_AS_NODE`, `ELECTRON_RENDERER_URL`), then get
  `MINDAL_SOCKET`, `MINDAL_SESSION_ID`, `MINDAL_WORKSPACE_ID`, `MINDAL_BIN` (the shim folder),
  `MINDAL_APP_PID` (set by `mindal-host` to its own PID: the process that starts the program, where
  `status set --hook` stops walking up the process tree), `MINDAL_RUN_ID` (`HostedSession.runId`: 16 random hex digits per start of a program, kept by its
  host, so a Claude Code hook or status line report of an earlier program of the session is told
  apart; see `session.route`),
  `TERM=xterm-256color`, `COLORTERM=truecolor` and the shim folder first on PATH.
- **SessionHost** (`SessionHost` → one `HostedSession` per session): the screen is in the session's
  process (`SessionProcess`: 120×30 until the window resizes it, 10 000 lines of history), which gets
  Mindal's own lines too (`print`) and reports the OSC below; Mindal keeps no copy of it. A session
  is there at once and its process follows (`Phase`): `preparing` (the login environment, the
  shell; what it shows is `text`), `starting` (what is sent waits in `unsent`), `connected`, `lost`
  (the connection broke: `connectionLost` connects again and reports what was missed, and only that:
  `catchUp` in `command-marks.ts` compares the marks that the process kept with the
  `CommandState` known until then; or, when the process is gone, ends what is left of the program and shows the saved history), `none` (no
  process: exited, `text` with the reason is what it shows, `plain-text.ts` makes `readText` of it).
  A host that cannot be started (the program is missing, the data folder cannot be written) gives
  the saved history and the line `mindal: failed to start …`. Output is reported only while a
  readiness timer or a listener needs it (`updateWatch`); the window's bridge listens to a session from
  its first snapshot until the session closes or the window reloads, also while the window hides it; `onUnsaved` says that there is something
  new to save. OSC 0/2 →
  `onTitle`, OSC 7 (`file://host/path`) → `onCwd`, exit → `onExit`, OSC 133 C while no command line runs (a command line starts; a C while one runs was printed by a program and starts nothing, unless it follows an E with the nonce and the running command has no line yet: the user's own shell integration, e.g. iTerm2's or Powerlevel10k's preexec hook, sent its C before Mindal's, and the shell's line is reported then; Mindal's zsh preexec hook is put first, like its precmd) → `onCommandStart(id, line)` with the line of the OSC 633 E right before it (VS Code's `E;<line>;<nonce>`, unescaped by `parseOsc633Line` in `command-marks.ts`, whose `followMark` holds these rules: `\\` → `\`, `\xNN` → that character; taken only when its nonce is the session's `HostedSession.nonce`, a random UUID the injected shell gets in `MINDAL_NONCE` (PowerShell in its `-Command` text), so a program cannot forge a line; null without one; an E is forgotten at the next A), OSC 133 D or A after a C (a command line ended) → `onCommandEnd(id, exitCode)` (D's code; null for an A or a D without one), and every OSC 133 D whose nonce (`D;<code>;<nonce>`, `commandEndNonce`) is the session's → `onLineEnd(id, exitCode)`, the shell's own end of the line, which no program can print (after `onCommandEnd` for the same D, or alone when a D or A a program printed, e.g. through `ssh` or `tmux`, ended the command first; the core
  forwards them to the Model). `readText(lines?)` asks the process for the text: wrapped rows
  joined, trailing blanks trimmed. `rootPids()` gives the PID of the program of every running
  session (`HostedSession.pid`) and
  `commandActivity()` whether a session runs a command now (an exec session while it runs; a shell
  session by the terminal's foreground, read with a 1 s cache that any session's OSC 133 C or D/A
  clears, else the OSC 133 marks), or null where the session cannot tell (no known foreground, no
  pending OSC 133 C: cmd.exe, PowerShell without PSReadLine, a session that is unknown); `session.route` uses `rootPids()` and
  `commandActivity()`. `runningProgram()` (the close confirmation) always reads the foreground anew.
  A session is unknown (`isUnknown`) while its process is still looked for or its connection is being made
  again: nobody can tell then what runs in it, and `whenKnown()` waits for the end of that. One that was closed and
  reopened meanwhile is not: it is a new shell, which starts when the old process is gone.
- **A session's shell:** the SessionHost has no shell of its own: `SessionHostOptions.shellFor(spec)`
  (`SessionSpec` carries the session's `shell`) gives `ShellStart = {shell, notice}` at once or
  as a promise; the spawn waits for a promise with the same checks as an exec session waiting for
  the login environment (closed or replaced meanwhile → given up), writes the `notice` before the
  spawn, and a `shellFor` that throws or rejects ends the session with `mindal: failed to start
  the shell: <message>` and exit code 1. Each `HostedSession` keeps what it started: `shell` (the
  program and arguments; null for exec sessions and before the spawn), `shellKind` from it
  (`runningShellKind`: zsh, bash, fish, pwsh, or null for an unknown shell and WSL's `bash.exe`)
  and `integrated` (its `shellIntegration` was injected); `whenSpawned()` resolves once the
  process started or its start was given up (at once for a session restored as exited). The
  core's line quoting (`syntaxOf`), the restart's and reopen's typed lines (after `whenSpawned`,
  only when `integrated`) and the bridge's line clearing read them per session, so a running
  session keeps the shell it started with whatever `terminal.shell` becomes. Where the shell does
  not run yet (a reopen's exec Claude line on Windows, the closed sessions' lines without their
  `VAR=value` words) the core's `choiceSyntax(choice)` takes the kind of the shell that choice
  would start now.
- **OSC 7 on Windows** (`parseOsc7`): `/C:/…` → `C:/…`; Git Bash's `/c/…`, WSL's `/mnt/c/…` and
  Cygwin's `/cygdrive/c/…` → `C:/…`; a UNC path (`//server/share/…`) stays; any other path (WSL's
  `/home/u`) is no Windows folder and is ignored (the cwd stays).
- **Character widths** (`src/core/char-width.ts`): the window's terminals take their
  widths from `useCharWidths`, a width provider of xterm.js with the rules of libghostty-vt's
  grapheme mode: an emoji takes 2 columns, and so does one made of several characters (a flag, a
  keycap, a skin tone, a family), all in one cell. The table of the characters (kind, width,
  whether a variation selector changes it) is measured from the library by
  `scripts/make-char-width.mjs`. What xterm.js cannot learn from a provider is done on its
  internals: after an escape sequence a character still joins the cell before the cursor; U+FE0E
  takes a column back from a wide emoji; a character without a width at the start of a row (a byte
  order mark) takes no column; and cells of several characters stay as they are when lines wrap
  again after a resize (`copyCellsFrom` of xterm.js 6 mixes them up). With the cursor in the middle
  of a wide character, what joins it does so. An emoji that is wide only because of U+FE0F stays,
  without the U+FE0F and in one column, when a program writes or erases at its second one (vim takes
  it for one column), except after steps back (backspace, `CSI D`), which lead to the emoji itself;
  `mindal-host` does the same (`keep_half` in `screen.rs`). Without the wrap (`CSI ? 7 l`) a
  character without room at the edge is left out and nothing joins its neighbour. `CSI ? 2027 l`
  keeps the next character out of the cell before it: `mindal-host` puts it between two neighbours
  that were written one by one (`format_line`). A history saved with the
  earlier widths keeps its text; a row that was full with emoji wraps into the next.
- **Terminal queries:** `mindal-host` answers the program's queries, whether or not the session is
  shown or locked, with xterm.js's bytes (`host/src/window.rs`): DA1/DA2 (`CSI c`, `CSI > c`), DSR
  and cursor position (`CSI 5n`, `CSI 6n`, `CSI ? 6n`), DECRQM (`CSI $ p`), DECRQSS (`DCS $ q`) and
  the colour queries OSC 4/10/11/12 (`colors.rs`) from the active theme (`terminal.theme`;
  `SessionHostOptions.theme`, which the core keeps up to date with each settings read and
  `themeChanged()` passes on; its ANSI colours, xterm.js's palette where it sets none) as changed by
  the program's own OSC 4/10/11/12 sets and OSC 104/110/111/112 restores. The window's xterm.js
  answers none (`swallowQueries` in `src/core/terminal-queries.ts`: its parser handlers drop those
  queries; a colour sequence that also sets a colour is dropped whole), so each query gets exactly
  one reply. The colours the program set reach the window with its snapshot; history snapshots do
  not get them.
- **Shell integration** (`src/core/shell-integration/`, injected by `shellIntegration()` in
  `shell.ts`): the scripts are bundled as text (`?raw` imports) and written to a folder by
  `installShellIntegration(dir)`; the SessionHost injects them into shell sessions when it is
  given that folder (`shellIntegrationDir`). zsh: `ZDOTDIR` → `<dir>/zsh`, whose `.zshenv`,
  `.zprofile` and `.zshrc` load the user's files from their ZDOTDIR (`MINDAL_USER_ZDOTDIR`,
  empty: HOME) and put ZDOTDIR back in `.zshrc` (so the user's `.zlogin` and child shells are
  normal). bash: `--rcfile <dir>/bash/mindal.bash` instead of `-l` (on Windows the path with
  forward slashes, which Git Bash reads); the script loads
  `/etc/profile` + the first of `~/.bash_profile`, `~/.bash_login`, `~/.profile` for a login
  shell (`MINDAL_SHELL_LOGIN`), else `~/.bashrc`, honouring `--noprofile` / `--norc`. fish:
  `<dir>/fish` first on `XDG_DATA_DIRS` (a vendor conf file that restores the variable).
  PowerShell: `-NoExit -Command` that runs the script's text as a script block (not subject to
  the execution policy). Only plain interactive starts are injected: a shell started with
  arguments other than those `KEEPS_INTEGRATION` lists for its kind (zsh and fish `-l`,
  `--login`, `-i`, `--interactive`; bash `-l`, `--login`, `-i`, `--noprofile`, `--norc`;
  PowerShell `-NoLogo`, `-NoProfile`, `-Login`, `-l`, any case), e.g. `-c` or a script, is left
  alone, and so are other shells (`cmd.exe`, `wsl.exe`, `sh`, …) and WSL's System32 `bash.exe`
  (`isWslBash`). Every script emits OSC 133 `A` (prompt start), `B`
  (prompt end; not fish), `C` (command output start), `D;<exit>;<nonce>` (command end, with the session's nonce) and OSC 7
  (percent-encoded `file://host/path`), and puts `MINDAL_BIN` first on PATH again after the
  user's startup files and at every prompt (bash under MSYS or Cygwin, i.e. Git Bash, when
  `cygpath` exists and `MINDAL_BIN` is a Windows path: `cygpath -u` of it, converted once per
  value, while the exported `MINDAL_BIN` stays the Windows path for the Windows programs that read
  it). Right before `C` each sends OSC 633
  `E;<line>;<nonce>`, the command line and the session's nonce, which each script reads from
  `MINDAL_NONCE` and unsets before the user's startup files run (bash at the top of
  `mindal.bash`, zsh in `.zshenv`, fish in its vendor conf file); PowerShell runs its profiles
  before any command of its own, so it gets the nonce in the `-Command` text that loads the
  script (`$global:__MindalNonce`), never in the environment. So the user's commands and the
  programs they run never get it; the shell's own startup files that come first do (`/etc/zshenv`,
  Debian's `/etc/bash.bashrc`, fish `conf.d` snippets that sort before `mindal.fish`), and
  PowerShell's command line shows in the process table to the user's own processes; the command line is escaped as VS Code does (`\` → `\\`, `;` → `\x3b`, bytes below 0x20 → `\xNN`):
  zsh preexec's `$1` (the line as typed, also with `hist_ignore_space`); bash, in the DEBUG
  trap, the history's last entry (`history 1`, number and `*` stripped, `HISTTIMEFORMAT` empty)
  when its number changed since the prompt (the line added an entry), else `$BASH_COMMAND` (only
  the simple command that runs, aliases expanded: a line kept out of the history by
  `ignorespace`/`ignoreboth`/`ignoredups` or with history off; `history 1` would give the line
  before), as VS Code's bash integration does; fish `fish_preexec`'s `$argv[1]`; PowerShell the
  line PSReadLine returned. PowerShell sends `E` and `C` only when PSReadLine is loaded:
  as VS Code does, it wraps `PSConsoleHostReadLine` to write them after the line is read and
  before it runs. A bash whose own DEBUG trap stays (e.g. bash-preexec) sends neither `E` nor
  `C`. fish and PowerShell are unverified.
- **Readiness** (what `write` waits for): the first OSC 133 `A` since the process started (from
  any shell, injected or not) followed by 150 ms without output (zsh turns bracketed paste on
  after drawing the prompt, so `write` must not pick the paste mode right at `A`); otherwise a
  quiet period without program output — 1 s after the first output for shells without
  integration, 5 s for shells with injected integration (rc files that break the integration),
  and for exec sessions counted from the spawn as well, so a program that prints nothing is ready
  after 1 s. An exec session is ready at the latest 3 s after its first output, so a program that
  never stops printing (a TUI with a spinner, `htop`, a dev server log) still takes writes. Once
  ready, a session stays ready.
- **Agent input:** `write(text, {timeoutMs = 10 000})` waits for readiness (`timeout` /
  `exited` errors), never adds Enter, and wraps text with a line break in `ESC[200~ … ESC[201~`
  (line breaks as CR, paste markers inside the text removed) only when the program enabled
  bracketed-paste mode (raw otherwise). `press(key)` sends `keys.ts` sequences (`enter`, `tab`,
  `esc`, `backspace`, `delete`, arrows, `home`, `end`, `pgup`, `pgdn`, `space`, `ctrl+<letter>`;
  arrows and Home/End as `ESC O x` in application cursor mode; unknown → `invalid_params`) without
  waiting for readiness. Agent input runs in order per session: a `press` never overtakes a
  `write` still waiting, except `ctrl+c`, which is sent at once. Both reject `exited` for an
  exited session. User keystrokes (`input`)
  bypass all of this.
- **What runs in a session** (`HostedSession.runningProgram()`, for the window's close
  question): `null` when nothing would be lost (the shell is idle, the session has exited or its
  process has not started), else the program's name (`''` when unknown). The process tells the
  terminal's foreground (`SessionProcess.foreground()`, `ProcessTree`): on macOS/Linux one async `ps -A -o
  pid=,pgid=,tpgid=,comm=` (2 s timeout; concurrent checks share one run), and `foregroundOf()`
  decides: the shell's row gives its terminal's foreground group (`tpgid`); `tpgid <= 0` or the
  shell's own group → `null`; else the basename of `comm` of the group's leader, or of any
  process left in the group. Foreground, not "any child": shell helpers (powerlevel10k's
  `gitstatusd`) and background jobs do not count, as Terminal.app and iTerm2 decide. Where the
  process cannot tell (Windows: ConPTY has no foreground group; `ps` failed), the OSC 133 marks decide: a command runs from `C` until the next `D` or `A`
  (`''`, the name is unknown).
- **What a quit would lose** (`HostedSession.programToLose()`, for the quit question): `null` for nothing,
  the program's name, `''` when it is unknown, `undefined` when nobody can tell. The process answers
  (`SessionProcess.job(shell)`, `shell-jobs.ts`), without its host:
  - macOS and Linux (`jobOf` over one fresh `ps`): the program in the foreground, else the first
    child of the shell, in the background or stopped. Not counted: a process that has ended
    (`Z`), a prompt's helper (`gitstatusd`, `starship`, `oh-my-posh`) and a shell that has only such
    children, and an idle copy of the shell on a terminal of its own (zsh's `zpty`). A job whose
    parent has ended (`(cmd &)`) belongs to nobody: it is not found, and Stop does not end it.
  - Windows (`mindal-host --programs <pid>`): the other processes in the shell's console, and what
    these started in a console without a window (PowerShell's `Start-Job`). A program with a window or
    without a console goes on by itself and does not count. Git's `bin\bash.exe` starts the real
    bash: the two are one shell. A shell of WSL cannot tell. A process belongs to the console's
    or to its parent only when it was made after that one: Windows keeps a dead parent's PID, which
    another process may have by now. The times are read from handles that stay open while the
    system is asked, and one whose time cannot be read is left out (`belonging`, `programs.rs`). A program
    made less than half a second ago that is in no console yet is asked about again until it is, or that
    time is over; while the shell itself is in none, the answer is that nobody can tell, which counts as running.
  - An exec session (`job(null, true)`), when its command line does not begin with the program
    (`namesItsProgram`: `cd x && node y`, `trap …; make`): what its shell runs, through the shells
    between (`execProgramOf`), on Windows as beside `cmd.exe`; `''` when only the shell works.
  - Where that finds nothing, a command line that runs by its marks counts too (a loop that only the
    shell works on). A session whose process is being looked for cannot tell.
- **Missing cwd:** the session starts in the home folder after the line
  `Folder <cwd> no longer exists; started in <home>.` and reports the home folder as its cwd.
- **Exit:** `[Session exited (code N)]` is written to the terminal and the output stream; a
  process killed by a signal exits with 128 + the signal number; a failed spawn writes
  `mindal: failed to start …` and exits with 1.
- **Close:** SIGHUP to the program's process group and to the process groups of all its
  descendants (found by parent PID with `ps`; with job control each job has its own group), then
  a SIGKILL round after 2 s, even if the shell has exited by then (Windows: HANGUP, with which the
  host closes the console and ends what stays), then `end`, after which the host is gone. A session
  that starts again with the same ID (a reopen) waits for that. Each
  `ProcessTree` remembers the processes it saw in its tree with their group and start time (`ps` `lstart`;
  the shell with its own group, start time taken when `ps` first shows it). Every round reads
  `ps` again (its times in UTC, in English): a remembered process counts while `ps` shows its PID with the same group and start
  time, the descendants of the ones that count are remembered too, and only their groups are
  signalled, so a group emptied meanwhile, or a PID or group ID reused by an unrelated process,
  is never hit. Once the shell has exited it is forgotten and never signalled itself (its PID may
  be reused). When `ps` fails, nothing is signalled from here: the host closes the terminal, and in the
  SIGKILL round it kills its program itself (below). The exit, title and
  cwd of a closed session are not reported; a closed session counts as closing until its SIGKILL
  round is out. `dispose()` (shutdown)
  sends SIGHUP to every session, waits until their processes have exited (at most the grace
  period + 0.5 s), then sends the SIGKILL round at once to every session's groups (and to
  sessions closed just before whose round is pending) and resolves when it is signalled: the app
  exits right after, so jobs that ignore SIGHUP (`nohup`) would otherwise outlive it. An exec session closed
  while it waits for the login environment never starts and counts as exited. Errors thrown by
  the `SessionHostEvents` callbacks are caught and logged.
- **Overlays** (`SessionSpec.covers`): started like an exec session, with the covered session's ID in
  `MINDAL_SESSION_ID`, the first size and the `events` that `Overlays` gives (the host's own events
  get nothing of it), and without the line `[Session exited …]`. `HostedSession.hasRun` tells whether its
  program ever ran: not when it could not be started, or ended with 126 or 127 before the user typed
  anything (`input` with `typed`). `HostedSession.isLost`: its process ended unexpectedly while the
  program ran, so the exit code 1 that is reported is not the program's.

## Core

`startCore({dataDir, shellOverride?, socketPath?, api?, beforeStart?, home?, shellEnv?, loginEnv?, onSelect?, snapshotIntervalMs?, …})`
(`src/core/core.ts`) first takes the API socket when `api` is set (so a second core on the same
data folder fails before it reads or writes the state), waits for `beforeStart` (the app and run-core
write their shim there, with the path of the copied `mindal-host`), installs the shell-integration scripts
into `<dataDir>/shell-integration`, writes `<dataDir>/settings.yaml` with the defaults and comments
when there is none (`ensureSettingsFile`; a failure is logged), creates the Model (default
settings), the Persistence and the SessionHost
(`shellFor`: a shell session starts its own shell or `terminal.shell` of that moment, the shell
override standing for `default`, a name looked up on the PATH after the login environment is
captured, the default shell with a notice when not found; exec sessions use the login environment
captured once; `MINDAL_SOCKET` = `socketPath`, default `socketPathFor(dataDir)`), loads the saved state,
then starts watching `settings.yaml` (below; after the steps that may throw, before the first
read, so a change saved during the start is not missed) and gives the Model the settings read
from it (`readSettingsChoice`), wires them, and at the end starts serving the API (`core.api`):

- Model events drive the SessionHost: `session.created` → `host.start` (with the reopen's
  prelude, below), `session.closed` → `host.close` + the snapshot file deleted; for a session the
  Model lists as closed (`isListedClosed`) instead `host.close(id, {history: true})`, whose
  snapshot of the output before the kill is written to `history/<id>.snap` once it is there, in the
  snapshot chain (after the snapshot writes before it; the pending write kept by ID, skipped when the
  session left the list or was closed again meanwhile). The chain holds only work on files: nothing
  in it waits for a session's process. `onClosedDropped` deletes the dropped entries' snapshots in the same
  chain; a snapshot round's "closed while writing" delete skips listed and reopened sessions.
- `session.reopen {session?, by?}` (a closure of `startCore` handed to the dispatch; reopens run
  one at a time): `model.closedEntry(params)`, then it waits for the entry's history writes (at most
  `HISTORY_WAIT_MS`, 1 s: a process may not answer; the history saved last is taken then),
  finds the entry again by the asked ID (or its top's), sets each session's prelude =
  `history/<id>.snap` + `\x1b[0m\r\n` + `reopenSeparator(now)` (`── reopened · YYYY-MM-DD HH:MM
  ──`, local time) + `\r\n` and calls `model.reopenSession`, whose `session.created` starts each
  host with its prelude. In the background (`typeReopenLines`, `whenReopened()` for tests),
  whatever `restore.enabled` and `restore.commands` say: a recorded `claude` line with a Claude id
  whose conversation file Claude still has (`claudeRestoreText`) is typed as its resume line at
  the new shell's first prompt mark (`RESTORE_READY_TIMEOUT_MS`), then `setClaudeSession`; a
  `claude attach` line as it is; nothing else; nothing when the user ran a command or typed at the
  prompt first, nor into a shell Mindal does not inject. The core keeps the `claude` line running
  in each session in memory (`claudeLines`, for any `restore.*`: set as the restore line, cleared
  at every end of the line but a job stop's, a killed `claude` included; the line of the last
  `claude` job stopped by Ctrl+Z, with its Claude id, in `stoppedClaude` until the end of an
  `fg`/`%…` that resumed a job, used when no `claude` line runs) for
  `ModelOptions.reopenLine`, which records it as its resume line (no prompt reaches `state.json`;
  while `restore.enabled` is false its leading `VAR=value` words are dropped too,
  `withoutAssignments`), only with a Claude id of this run; for a running exec session whose
  program is `claude` (`execClaudeLine`) it records the exec line's resume line the same way, and
  the reopened shell types it. A startup with restore turned off (`restoreTurnedOff`) removes the
  `VAR=value` words of the closed sessions' lines too (`closedWithoutAssignments`), and so does a
  settings reload that turns it off (`Model.rewriteClosedLines`, which schedules a save), each line
  read with the quoting of the shell its session would start (`dropClosedAssignments`; a line whose
  shell is a name looked up on the login PATH waits until the login environment is captured, then
  the closed lines are rewritten again while restore is still off). Caveat: a
  report from the closed session's dying processes (e.g. Claude's SessionEnd hook) can reach the
  session reopened under the same ID moments after the close (not filtered; see the reopen plan's
  Decisions). Every event except `session.status`, `session.bar`, `session.viewer`, `session.overlay`, `settings.changed` and a
  `session.updated` that only changes the title (programs animate their titles) schedules a
  state save (debounced 200 ms); a new title is written with the next other change, the exit or
  the shutdown. Making, closing and moving workspaces and sessions saves at the end of the same turn
  of the event loop (`Persistence.saveSoon`, one write for all of them): a Mindal killed right
  after it does not bring back what was closed. `Core.dispatch` answers only when that save is written, or has
  failed (`Persistence.whenSaved`): who has the answer to a close can rely on it.
- SessionHost reports go to the Model: `onCwd` → `setCwd`, `onTitle` → `setTitle`, `onExit` →
  `setExited`; `onCommandStart` with a line `keptLine` keeps for `restore.commands` (split with
  the quoting of the session's shell) → while `restore.enabled` is true
  `setRestoreLine(id, {line, cwd})` (the session's cwd then: the folder it runs in; any other
  start with a line clears it, except a job-control line, `jobControlLine`: `fg`, `%…`, `bg`,
  `jobs`; a start without a line, a C a program printed, changes neither) and,
  for a `claude` line, `setClaudeSession(id, claudeLineId(line))`; `onLineEnd` (never
  `onCommandEnd`: a D or A a program prints ends no line) →
  `setRestoreLine(id, null)`, unless its exit code says a signal from outside ended it
  (`KILLED_EXIT_CODES`: 129, 137, 143; not 130, Ctrl+C) or the job control stopped it
  (`JOB_STOP_EXIT_CODES`: 128 + SIGTSTP, SIGTTIN, SIGTTOU of the platform, e.g. Ctrl+Z), or the
  line was `bg`/`jobs`, or `fg`/`%…` ending with 1 (the shell's "no such job": the stopped job
  is still alive; otherwise the end of `fg`/`%…` is the end of the job it resumed); once a `shutdown()` that ends the programs starts
  (`endingPrograms`), neither changes restore lines (see "Restore lines"). The Model's
  `onSavedChange` (a restore line or Claude session id changed; neither sends an event) schedules
  the state save. `onCommandStart` and `onCommandEnd` of every session clear the process table's
  cache (a `claude attach` started or ended there shows in the next read); `onCommandEnd` takes
  the session out of the core's `routes` map (below), and for a
  session a routed background report was applied to (the core's `routed` map) sets it `idle`
  with an empty bar and takes it out of the set (R9: a detached
  `claude attach` never leaves `working`). A command can
  end without OSC 133 marks (no shell integration; `session.route` let it in by the terminal's
  foreground or the cached process table), so every 2 s (`routedCheckMs`) the routed sessions'
  `commandActivity()` is checked too, and one whose command no longer runs is reset the same way;
  where it cannot tell, or a program runs in a session that never sent an OSC 133 C (it may be
  another program, `vim` after a detach), one fresh process-table read (`readFresh`) per check
  decides: a session
  with no `claude attach` client of its routed job (the job of the latest applied report) under its
  root is reset (a client of another job does not keep it), an unreadable table keeps it, and so does an unknown session. A check
  skips a session routed again or with a command end while it awaited.
- Settings: the data folder is watched (`fs.watch` on the folder, not the file: an editor's save
  and `atomicWrite` replace it by a rename) for changes to `settings.yaml`, and so is the linked
  file's folder when `settings.yaml` is a symbolic link; 100 ms after the last
  one (`settingsDebounceMs`) the link is followed again (a link made or moved while Mindal runs
  gets its folder watched, the old one's watch closes), the file is read again (with the theme
  file `terminal.theme` names) and `model.setSettings` sends `settings.changed`. The active theme
  file is watched the same way (250 ms after a watch was made the files are compared once with what
  they were then: macOS begins to watch a little later and tells nothing about a change until then), through `<dataDir>/themes/` (`watchTheme` after each read: a new
  `terminal.theme` moves the watch; a `themes/` folder made later is seen in the data folder's
  watch, which also reacts to `themes`; a folder removed and made again, another folder's
  identity (`dev:ino`) or a `themes` change in the data folder makes the watch again on the new
  folder), and through the linked file's folder when the theme file is a symbolic link (followed
  again after each read, like `settings.yaml`'s); a change to it re-reads the settings. `core.settings()` gives the settings in use. A
  watch that fails is logged and closed alone (the other goes on) and the settings stay; the
  watchers close at shutdown or when the start fails.
- Startup: restore the saved state (below), or on a missing or corrupted `state.json` create
  workspace `default` in the home folder with one shell session; the state is saved at once
  (after the saved restore lines are taken, see "Typing the saved lines").
  `core.corruptStateCopy` is the kept copy of a corrupted file (else null). Snapshot files of
  sessions not in the state are pruned (on a restore or a first launch; a corrupted state's
  history was moved aside with it). If startup fails after sessions started, they are ended
  before `startCore` rejects; those that ran before go on.
- Sessions that go on: before the restore, `backend.find()` says which sessions still have a
  process. Those of the saved state are prepared (`host.prepare`: input and sizes wait, nothing is
  shown) and connected in parallel (`host.lookUp`); the start waits for all of them, but at most
  `ADOPT_WAIT_MS` (1 s), and one that answers later (a silent one takes 5 s) is decided then.
  Until then `session.read`, `write`, `press`, `setStatus`, `setUserInput`, `markSeen`, `setBar`
  and `getBar` of that session wait. `decide`:
  - a process that can be used takes its session on (`adopt`): `Model.adoptSession` gets what the
    note says (below) and sends `session.updated`, `session.status` and `session.bar`, in this order, so no
    notification sees a new status; `HostedSession.adopt` takes size, run id, nonce, title, folder
    and command marks from the facts of the HELLO and reports what happened since the note
    (`catchUp`), an exit of the program with its line. Nothing is started or printed otherwise: no
    separator. Whoever shows the session asks for its screen; the core asks for none. Only a line
    that waited to be typed when the last Mindal went (`restoreLineWaits`, `reopenLine`) is typed
    now, as after a restart ("Typing the saved lines"), when the shell has not run a line since
    (`hasRunLine`) and nothing else is in the terminal's foreground; otherwise it is dropped.
  - no process (it is certainly gone): the restore as below, for this session alone.
  - a note with `closing`: Mindal was killed while it ended the process, which is ended now. With
    `closed` its session was closed and is closed now too (it can be reopened); without, a quit was
    ending it, or its session was reopened meanwhile, and the session is restored, with the Claude
    line of the note (`reopenLine`). A reopen therefore writes the note of the process that is still
    being ended again, without `closed` (`SessionHost.noteEnding`), before the state is saved.
  - one that is there and cannot be used (`process: null`): it is let alone (`SessionHost.letAlone`).
    The session is shown as exited, without a code, with its saved history and the reason.
    `Model.setLetAlone` keeps what `state.json` says of it (state, exit code, restore line, Claude id) until a later
    start can use the process or knows that it is gone; turning restore off still removes the line. Only
    a close of the session ends the process, and it removes what was kept.
  - a process that is found when Mindal is already going: it goes on, or is ended, like the others; nothing is
    restored any more. One whose session the state does not know is ended only when the quit
    question named it (`askedUnknown`), else it goes on.
  - one whose session was closed (`endClosed`: it is not in the Model, or was reopened and starts anew): it is
    ended. While the session can be reopened, the history that the process has is kept first, for at most 1 s.
  A process that the state names as one of a closed session (`closedRuns`) goes the last way too, with or without
  the note; when its session is in the list, that was reopened, and starts anew. The session's ID alone (`closed`, `retiredIds`) says nothing: the session may have been reopened when
  nothing could be saved. `SessionBackend.runOf` names a process by a digest of the token in its host file, so it is
  known without an answer, also at the close, and no clock matters. The token comes with the start, so a process that has no
  file yet is named too; one whose Mindal is gone before it has read the request ends without a program. An entry stays in the state until that process is
  certainly gone: a file that cannot be read says nothing (`runOf` gives undefined). It is asked before the process is looked for
  and once more when it answers; when it cannot be told then either, the process counts as one that nobody closed, and
  once it is taken on it is no longer named. Every case is a row of the table in `tests/unit/left-processes.test.ts`.
  Any other process whose session is not in the state (the state was lost, or Mindal was killed before it
  was saved, or could not save) becomes a session at the end of the first workspace (`Model.addFoundSession`: name and
  kind from the note, owned by the user; it leaves its entry in the list of closed sessions, and those that were closed with it stay there); one that cannot be used is logged and left alone. A reopen of
  such a session waits for its process and gives the session that came back, or fails when the process cannot be used. When
  `find` rejects, every session of the list and of `closedRuns` is looked for, and the window says so (`core.leftoversError`).
  The process of an overlay (`ov_…`), which only a killed Mindal leaves, is ended; the start does not wait for that.
- Reports while Mindal is closed: the shims run `mindal-host keep` in place of the CLI for `status set` and `bar
  report` inside a session (`host/PROTOCOL.md`: exit codes, files, what is kept). While Mindal is open it runs the
  CLI, which takes 2–3 ms more than the CLI alone. The Windows installer ends
  the CLI together with the app (both are `Mindal.exe`), the mounted image of an AppImage goes with the app, and Mindal
  may quit just before the CLI connects. `mindal-host` in the data folder survives all that, so it reads stdin itself, passes it on to the CLI,
  holds the fields that a report uses, and keeps the report with them when the CLI could not make it. Nothing is written
  before that. The shim runs the CLI itself only when `keep` cannot run or says so. Until a new version has written its shims, those of the
  one before may name a program that is gone; `keep` sees that (`MINDAL_RUNTIME`), keeps the report and tells the open Mindal. A shim that cannot be replaced because Git Bash has it open stays until the next start, together with
  the copy that it names. `mindal.cmd` may be replaced while it runs, and cmd.exe goes on reading at its old place in the new
  file: everything from the first program on is one block, which is read before it runs, and what differs between
  versions stands behind it.
  `KeptReports` (`src/core/kept-reports.ts`) applies the files with the CLI's own functions (`reportStatus`,
  `reportBar` in `src/core/reports.ts`), given the environment, the time and the parent processes of then, and
  with the same operations (`createReportHandlers`, without the dispatch's wait):
  - `replay(id)`, a part of taking a session on: until it is done, live reports of that session wait like everything else
    (`SessionHost.whenFound`). Of the background reports it applies those that `session.route` gives to this session now.
    For a report from before the start (`KeptAt {at, isLive: false}`) `Model.setStatus` sends `session.updated` before
    `session.status`, so nothing notifies; the badge counts the result.
  - `replayAllLate()`, once every session is found and the API accepts calls, and `replayLate(name)` when `keep` says that it wrote one
    (`app.takeReports {name}`, internal): a hook that found Mindal closed may write after the first reading, and one whose CLI
    could not run writes while Mindal is open.
  - A kept report never undoes something newer: it is dropped where the status, or the bar, was changed after it was made, by a report,
    `session.write`, `session.press` or `session.markSeen`. The Model notes when (ms), in the one place that changes them
    (`changeStatus`, `setBar`; `Model.isOutdated`), so it holds for a new command too. Not noted: the reset
    of a session whose `claude attach` ended (`ChangeCause`).
  - One that was made since this Mindal is open (`KeptAt.isLive`) is as good as a live one: it notifies, it counts for sessions that this
    Mindal has started, and its own time is noted, so of several each is compared with the one before. For an earlier one any change since the
    start is newer, whatever the clock said, and so for one whose time is still to come (the clock was set back); those are applied in the order of their files.
  - A file is removed when the session's host has the note with the result (`HostedSession.keepNote`). Killed before that, the next start applies
    the rest again, with the same result.
  - The folder of a session that was closed, ended or restored without its process is removed; that of one whose process cannot
    be used stays for a later start.
- The note (`src/core/session-note.ts`) is JSON that a session's host keeps for the next Mindal (NOTE
  in `host/PROTOCOL.md`, at most 256 KiB; when the whole is longer, `shortNote` without messages,
  lines and names). A host may hold it for weeks, so a later version must read every earlier one: a
  field that is missing or makes no sense counts as not known, and fields of another version are
  kept when the note is written again. `tests/fixtures/session-note.json` is a recorded example,
  `session-note-2.json` one of the fields added later. Fields that say nothing are left out:

  | Field | Content |
  | --- | --- |
  | `session` | `{name, mode, exec, shell}`, for a state that does not know the session |
  | `status`, `reported`, `keptMsg` | the shown status `{state, msg, at}`; the last reported one (`session.wait`); the message kept for hooks |
  | `bar`, `memo` | the bar's items and what `bar report` keeps with them |
  | `userInput` | `locked` or `unlocked` |
  | `restoreLine`, `claudeSession` | as in `state.json` |
  | `claudeLine`, `stoppedClaude`, `job` | the core's `claudeLines`, `stoppedClaude` and `jobLines` |
  | `background` | `{jobId, claudeSession}` of the background Claude session it shows (`routed`) |
  | `commands` | the command line as far as it was reported (`CommandState`): `{running, hasLine, open, line}` |
  | `shell` | `{file, integrated}` of the shell that runs |
  | `exited` | `{code}`: the end of the program was shown |
  | `closing` | the process is to be ended |
  | `closed` | with `closing`: its session was closed, and not only ended by a quit |
  | `restoreLineWaits` | `restoreLine` does not run: it is the last run's and waits to be typed |
  | `reopenLine` | `{line, claudeId}`: the Claude line of a reopened session, which waits to be typed |

  A line waits until something is sent to the shell at its first prompt or a line runs there. The
  note that says so no more goes to the host before the line itself does (`writeLine`'s `claim`), and
  before the first other input: no Mindal types a line twice.
  It goes with the start request and is written again after a change (`Model`'s `onKeptChange`, a
  command's start and end; several changes at once make one note), at once with the exit line, and
  only when it differs. Folder and title are not in it: the host knows them.
- Two Mindals on one data folder: the app allows one instance and a core with the API takes the
  socket before it looks for sessions, so the second one does not start. Where that did not
  help, each connection to a host replaces the other; a session whose connection was made again
  `MAX_RECONNECTS` (5) times within 5 seconds and is lost once more (a host ends no connection of a
  client that reads, so another Mindal took it) is let
  alone like one that cannot be used: shown as exited, with the reason, and its program goes on in the other Mindal.
- History: every 30 s the sessions with output since their last snapshot are asked for their
  history, all at once, except those that have not answered since an earlier round; each history is
  written when it comes, one file after another. A session whose history could not be had is asked
  again in the next round. `saveSnapshots()` saves all on demand. Rounds
  without a list (on demand, shutdown) save only the sessions started in this run: a session
  restored without a process keeps its saved snapshot as it is.
- `dispatch(method, params)`: `app.ping` → `{pong: true}`; `workspace.list|create|rename|move|close`,
  `session.list|create|rename|close|setStatus|setUserInput|markSeen|setBar|getBar` → the Model
  (results are the objects); `session.get {session, workspace?}` → the session
  (`resolveSession`); `session.read {session, workspace?, lines?}` → `{text}` (lines joined with
  `\n`); `session.write {session, workspace?, text, timeoutMs?}` (`timeoutMs` at most
  2147483647) and `session.press {session,
  workspace?, key}` → `{ok: true}`, after `exited` / unknown-key checks and `agentInput` (clears
  `reported`, resets `blocked`/`done`). Anything else is `invalid_params` `Unknown method: <name>`
  (`session.wait` and `events.subscribe` belong to a connection: the API server serves them).
  `session.route {background: true, claudeSession?, jobId?}` →
  `{sessions}` (internal: only the CLI's `status set --hook` and `bar report` call it, for
  background reports only; not in `skill.md`; without `background: true`, or without both
  `claudeSession` and `jobId`, `invalid_params`): the sessions a background Claude session's hook
  or status line report applies to: the sessions whose
  program's PID is an ancestor of a `claude attach <ref>` process of that Claude session
  (`src/core/claude-attach.ts` over the cached process table, `CoreOptions.processTable`; any
  session's command start or end clears the cache, so a new `claude attach` shows in the next
  report's read, and an unattached job's reports keep using the cache; in a shell that sends no
  OSC 133 C, e.g. cmd.exe or PowerShell without PSReadLine, a new attach may be seen up to ~1 s
  late) and
  that run a command now (`HostedSession.commandActivity()`: the terminal's foreground, else the OSC 133
  marks, as `runningProgram()`; where neither tells, e.g. cmd.exe or PowerShell without PSReadLine
  on Windows, the client the same cached table shows under the session's root counts, with no
  fresh read: a detach it missed is reset by the 2 s routed check);
  none when the table cannot be read. The routed check's fresh reads (`readFresh`) take a read
  started at most 200 ms before, and ones that arrive while an older read runs share one read
  queued behind it, so concurrent checks never start a PowerShell each. A `clear()` (every
  session's command start and end) lets a read in flight finish without reusing it: the reads after
  it share one new read that starts when it finishes, so frequent clears never run several
  `ps`/PowerShell commands at once.
  A session whose command ends (`onCommandEnd`, counted per session) after the counts were taken,
  just before the table was read (a read in flight may give a table from before a detach and a
  new command), or while it is checked is left out, so it never joins the set after its end.
  `claudeAttachSessions` (the menu) takes the counts the same way.
  With a `jobId`, the sessions it returns join the `routes` map for that job (until their next
  command end); it marks nothing routed itself. `session.setStatus` / `session.setBar` with the
  internal `background: true` and `jobId` (CLI-only, like `session.route`; `background` without
  `jobId` is `invalid_params`) change nothing (they return the session) for a session not in
  `routes` for that job, so a report routed just before the client ended, or one of a job the
  session showed before it attached to another, is dropped; applied, they put the session in the
  `routed` map with the job, whose command end resets it. `session.setBar` with `background:
  true` ignores the report's `claudeSession` and clears the one the session recorded (the Model's
  `claudeSession: null`): the attach session does not hold the background conversation, nor an
  earlier interactive one while `claude attach` runs there.
  Other hook and status line reports skip `session.route` and pass `MINDAL_RUN_ID` as the internal `runId` of `session.setStatus`,
  `session.getBar` and `session.setBar`, which answer `{skipped: true}` (no error) when it is not the
  run id of the named session's program, and for a session that is gone.
  `app.takeReports {name}` → `{}` (internal: only `mindal-host keep` calls it): reads the kept reports of a session, or
  `background`, once more.
- Viewers: `view.open {session, workspace?, target, js?}` → the session with its viewer, after
  the session is resolved and the target checked again (`viewerKind`; a file an absolute path of
  a regular file, normalized with `resolve`; a URL kept as its `href`, refused when its origin is
  in `CoreOptions.refusedViewerOrigins`, which main fills with the dev server's origin under
  `npm run dev`; `js` only for an HTML file; all `invalid_params`), then `Model.openViewer`.
  `view.close {session, workspace?}` → the session (`Model.closeViewer`). Following
  `session.viewer` and `session.closed`, the core keeps for each file viewer a random token
  (`randomBytes(16)` hex, the host of its `mindal-view://<token>/<absolute path>` URLs; never in the
  Session, events or the CLI), its scope (`viewerScope(file, home)`) and an `fs.watchFile`
  watcher of its file (`viewerWatchIntervalMs`, default 500 ms, not persistent): a change of the
  file's mtime, ctime, size or inode (a write, a rename over it, a delete, a re-create) calls
  `bumpViewer`. The same file with the same `js` keeps its token and watcher; another target or
  `js` gets new ones and the old token's URLs answer 404; a URL viewer has neither. A terminal
  theme change (`settings.yaml` read again with other colours) bumps no viewer: rendered markdown
  and the helper pages are answered in the new colours, and the window's bridge reloads the file
  viewers' frames in place on the `settings.changed` event.
  `session.viewer` schedules no save. Exported for main: `viewerFrameUrl(session)` (a file
  viewer's `viewerFileUrl`, a URL viewer's target, null without a viewer),
  `viewerResponse(url, range?)` (`viewerResponse` with the token's entry, the active theme and
  the core's `home`), `viewerPath(url)` (the file a viewer URL names, null when unknown, out of
  scope or missing), `viewerSession(url)` (the session whose open file viewer a viewer URL's
  token belongs to, null otherwise: where a viewer's popup goes) and `openViewers()`
  (`{session, kind, target}` of each viewer, from the Model's `openViewers()`, which clones no
  session). The watchers stop at shutdown.
- Overlays (`Overlays`, `src/core/overlays.ts`): `overlay.open {session, workspace?, command, cwd?, wait?,
  name?}` → the session with its `overlay`, before the program runs. It runs in a `mindal-host` of its own
  under the overlay's ID, which is no session: it is in no list, no saved state, no history, neither in
  `runningPrograms` nor in `programsToLose`, and its title, folder and command marks go nowhere. Its folder is the
  session's present one, or `cwd` (`invalid_params` when that is no existing folder), its first size that of
  the session's terminal. Over one that runs: `busy`; one that waits for a key is replaced. When the program ends, the overlay closes; with `wait`, and
  whenever the program never ran (`hasRun`), it stays in the state `exited` with the line `[Program exited (code N). Press any
  key to close]` until `overlay.close {session, workspace?, overlay?}` (with an ID only that one; none there: the session
  unchanged). A close ends the program with everything it started, as that of a session does, and so do
  `session.closed` and the shutdown. One whose process is gone (`isLost`) or cannot be used any more counts as lost: closed,
  with `wait` shown first with the reason and `exitCode: null`.
  With `block: true` (not with `wait`) the answer comes at the end: `{exitCode, closed: false}`, or `{exitCode: null, closed: true}`
  when it was closed before; it never waits for a key then. The API server gives the connection's signal
  (`ApiTarget.openOverlayAndWait`): a client that leaves drops the wait, and the overlay goes on.
  The program's `MINDAL_RUN_ID` is not that of the session's program, so the hook and status line reports of
  an agent in it are skipped. `session.overlay` schedules no save.
- `runningPrograms(ids, timeoutMs = 3000)` → `Map<SessionId, string | null>` (not in `dispatch`, so not in the agent API):
  what closing those sessions would stop, checked in parallel: a running exec session's program
  (`programName(exec)`), a shell session's `runningProgram()`; sessions with nothing running,
  exited ones and IDs that do not exist are left out. Null: nobody can tell (the session is unknown for longer than
  `timeoutMs`, or does not answer); whoever asks takes it for a program that may run.
- `programsToLose(timeoutMs = 3000)` → `Map<SessionId, string | null>` (not in `dispatch` either): what
  a quit would end, of all sessions in the order of `session list`: an exec session's program (the first
  word of a simple command line, else `programToLose()`), a shell's `programToLose()`. It waits for the
  processes of sessions that the state does not know; those that have not answered in time come
  last, with null, and are not in the Model. Null: nobody can tell, also when the answer takes longer than `timeoutMs`. Sessions
  made during the check are checked too, those that ended meanwhile are left out. On Windows a name that is
  unknown is taken from the command line of the marks (`Start-Sleep`). Never rejects.
- `shutdown(programs = 'stop')`: with `stop` first tells every process that it is to end (the note
  `closing`, `HostedSession.announceEnd()`), so that the next start ends it should Mindal be killed
  before it does; a Claude line of a reopened session that still waits to be typed becomes the
  session's saved line where no process keeps it. Then it writes the state before it waits for anything (running sessions stay `running` on
  disk so they get a new shell after the restart, or go on), asks every session for its history, closes the
  API server (every request not answered yet is answered `internal` `Mindal is shutting down`, the
  socket and `socket-path` are removed), ends the overlays whatever becomes of the sessions, waits up to 1 s for the histories, writes the state again,
  then kills every session and writes the histories that still came; the sessions are killed even
  when saving fails, and the failure then rejects `shutdown()`. A process that does not react is
  killed 3 s after its session's grace period. `leave` (Leave Running, a termination signal) disconnects from the sessions whose
  program runs or is being started instead, once their hosts have the last note, and ends only the others (exited, closed);
  `leaveFound` (main could not start) leaves those that this start found and ends what it started itself.

`run-core` (`src/core/run-core.ts`, bundled to `out/core/run-core.js`): `node
out/core/run-core.js --data-dir <dir> [--shell "<command line>"]` (or `MINDAL_DATA_DIR`,
`MINDAL_TEST_SHELL`); the data folder is required (exit 2 without it) and must exist (the socket is bound before
anything is written). It starts the core with
the API and writes the `mindal` shim (plain `node` running `out/cli/mindal.js`, or `mindal-host keep` for a report) once the socket
is taken (`beforeStart`), so a core already serving the folder keeps its shim. It prints one
JSON line `{"ready": true, "pid", "dataDir", "socket", "corruptStateCopy"}` and on
SIGTERM/SIGINT/SIGHUP shuts the core down, leaves the programs running and exits 0.

## Data flow

- **Output:** program → `mindal-host` (always drained: its screen feeds `read` and snapshots, OSC
  0/2/7/133/633 go to the SessionHost as events) → output listeners of the SessionHost, for sessions
  whose readiness is awaited or that the window has shown (a hidden one's xterm.js goes on, so
  switching back is instant and keeps the scroll position and the selection) → IPC bridge batches per attached session (at most every
  ~16 ms; after a quiet period within ~2 ms) →
  the session's xterm.js.
- **User input:** xterm.js → IPC `session.input` → `mindal-host` → program. Main checks the lock: input to a locked
  session is dropped, except focus reports (`ESC[I`, `ESC[O`), and Enter (`\r`) unlocks it
  (`setUserInput unlocked`) and is not sent. xterm.js's `onBinary` (X10 mouse reports) goes with
  `binary: true` and is written as bytes (`Buffer.from(data, 'latin1')`, as VS Code does). Focus and
  mouse reports (`isReport`, `messages.ts`) go as not typed (`HostedSession.input`).
- **Wheel over a program that tracks the mouse** (a TUI such as Claude Code's fullscreen mode):
  the view sends one wheel report per two rows the movement adds up to (`wheel.ts`,
  `WHEEL_SCALE`; one per row ran ahead of the finger in Claude Code; the rest carried to the next
  event, dropped when the direction turns), through xterm.js's
  own report encoder (`coreMouseService.triggerMouseEvent`, an internal of the pinned xterm.js;
  without it the wheel stays xterm.js's). xterm.js alone sends at most one report per wheel event
  and scales a trackpad's movement to 30%, so such a program scrolled slowly. Without mouse
  tracking, and in X10 mode, xterm.js handles the wheel (scrollback, or arrow keys in the
  alternate screen).
- **Query replies:** in `mindal-host`, never through main, the window or the lock.
- **Agent input:** `mindal session write|press` → socket → the same Model/SessionHost
  operations. `write` waits for the shell's first prompt, never presses Enter, and uses
  bracketed paste for multi-line text only when the program enabled it.
- **Attach:** the renderer requests `session.snapshot` (the screen of `mindal-host` as output for an empty terminal), writes it
  into a fresh xterm.js, then applies live chunks by sequence number.
- **Flow control:** a session's pending output over 4 MiB is dropped and the renderer gets
  `resync` and fetches a new snapshot; so does output that `mindal-host` dropped because main did
  not read it in time. The program is never throttled.
- **Page menu (Windows, Linux):** the installed app menu (`Menu.getApplicationMenu()`) →
  `pageMenu()` in main → `app.menu` → the renderer's `MenuModel` → the bar's DOM. A picked item →
  the terminal focused → `app.runMenuItem {id}` → `findMenuItem()` in main → a role item through
  `roleAction()`/`applyRoleAction()` on the window's contents, window or `app`; any other item
  through `MenuItem.click()`, whose command goes back to the window on `mindal:command` as the
  native menu's does.
- **Title:** Model events → `AppState` → `barTitle()` / `windowTitle()` → the bar's text and
  `document.title` (Electron makes it the OS window title).
- **Session bar:** Claude Code in a session runs its status line command (`mindal bar report`,
  installed by `setup claude`) after each answer, with the status line JSON on stdin and the
  session's environment (`MINDAL_SESSION_ID`, `CLAUDE_CONFIG_DIR`, `ANTHROPIC_API_KEY`). The CLI
  process works out the plan (`readClaudePlan`: the env, `$CLAUDE_CONFIG_DIR/.claude.json` or
  `~/.claude.json`, `settings.json`, the JSON's `rate_limits`), fills in the template
  (`readBarTemplate`: `<dataDir>/bar.txt` or the built-in default, whose lines start with a
  `{spacer}` (the line at the right edge) and show `{plan} │ {model} {effort}` before the limits
  or the cost, e.g. `subscription: {spacer}{plan} │ {model} {effort} │ 5h {5h} │ Week {week}`;
  `renderBarTemplate`, template mistakes as red items, each followed by ` │ `; the template's
  settings `meters: used | left`, `meter width: <1–20>` and `meter style: text | graphic` (defaults
  `used`, 10, `text`; the built-in template writes all three) shape its meters and `{….percent}`
  blocks (with `graphic` every meter it draws gets `style: 'graphic'`, with `text` none gets a
  `style`), a meter's level colour follows the rounded part used, yellow at 75 %, red at 90 %; the
  limit windows come from `statusLineLimits(statusLine)` unless `BarTemplateData.limits` gives them
  (`bar report` gives them: `reportedLimits`, the status line's windows and, for a window it
  lacks, the session's previous report's, read back with `session.getBar` from `memo.limits` and
  through the same checks, `checkedLimits`, kept only with a reset time; the same value is drawn
  and stored as the new memo; the plan, and so the template line, comes from this report alone);
  a window with a reset time is drawn as pairs of items, the reported one `until` the reset and
  an estimate `from` it (nothing used, the clock time and the countdown at the reset plus the
  window's length, 5 h or 7 d, with `repeat` of that length, no level colour), only the estimate,
  anchored at the old reset, once it has passed, so the window switches the line at the reset
  without a new report; `{5h.at}` / `{week.at}` are `time` items, `day: 'never'` / `'auto'`;
  `{effort}` is the status line's `effort.level` as a symbol and the level (`◕ high`; an unknown
  level alone; nothing without one), its tooltip `Reasoning effort: <level>`; `{spacer}` is a
  `spacer` item and a part boundary: the line is split at spacers into segments, each drawn as
  a whole line is (split at `│` into parts, a part whose blocks all have no data dropped with one
  separator, the text at an edge a dropped part moved trimmed), and on a side next to a spacer
  the text always loses its spaces and a part left drawing nothing goes with its separator; the
  segments are joined with one `spacer` item per `{spacer}`, spacers never dropped or merged (a
  leading one pushes the line right); `{spacer|colour}` is a mistake; a block without data in a
  part that stays takes one space next to it where that space would double another or stand at
  the part's edge;
  neighbouring text items merge only with the same colour, tooltip, `from` and `until`), checks
  the result with `parseBarItems` (a
  failure becomes one red item) and sends
  `session.setBar {session, items, memo: {limits}, claudeSession: session_id}` (no `claudeSession`
  for a background report) to `$MINDAL_SESSION_ID` (with `runId`: dropped by the core for another run) or to each `claude attach` session `session.route` gives
  for a background Claude session; see "Background Claude reports") (internal, see "Claude session id") → Model (the memo kept
  for the next report) → `session.bar` event → the
  window (`AppState` stores the session, `SessionBar` draws the selected one's items). Claude's
  SessionEnd hook (`status set <s> idle --hook`) also sends `session.setBar []` unless the hook's
  JSON says `reason: "clear"`; the session's exit clears the bar in the Model.
  Both commands do nothing for a `claude` started by another `claude` in the session (the
  nested-agent guard). `bar.txt` is read from the data folder of the shim in `settings.json`,
  i.e. of the Mindal that ran `setup claude` last (the shim sets `MINDAL_DATA_DIR` to its own
  folder): with two Mindal instances (two data folders), `bar customize` in the other one writes
  a `bar.txt` the status line never reads. Nothing orders `bar report` runs against each other
  or against SessionEnd's clear: a slow run can land after a newer one, or after Claude ended.
- **Background Claude reports:** a Claude Code session under Claude's background supervisor
  (`claude --bg`, `/bg`, `←`) runs as `claude bg-spare` under `claude bg-pty-host` under
  `claude daemon run`, never under a Mindal session, and its hooks and status line run there with
  the environment of the shell that started the supervisor (maybe another Mindal session, maybe
  an earlier run: a stale `MINDAL_SESSION_ID`, `MINDAL_SOCKET`, `MINDAL_RUN_ID`), plus
  `CLAUDE_JOB_DIR=<config>/jobs/<jobId>`, `<jobId>` being the first 8 hex digits of the Claude
  session UUID. The flow: hook `mindal status set "$MINDAL_SESSION_ID" done --hook` → the CLI
  (`MINDAL_SOCKET` dead → `<dataDir>/socket-path`, `src/cli/client.ts`) → `report-target.ts`:
  `CLAUDE_JOB_DIR`'s last part equals the first 8 characters of the stdin `session_id` →
  `session.route {background: true, claudeSession, jobId}` → the core reads the process table
  (`process-table.ts`, cached 1 s), finds `claude attach 9cb27d19` (job id, full UUID or a UUID
  prefix of 8+ characters) under session B's program (`claude-attach.ts`, `SessionHost.rootPids()`)
  with a command running (`commandActivity()`, else the client in that table) → `[B]`, B joins the core's `routes` map for the job → the CLI
  sends `session.setStatus {session: B, state: done, background: true, jobId}`, which applies (B is
  in `routes` for the job) and puts B in the `routed` map. No attach client → `[]`,
  nothing changes. When B's command ends (OSC 133, or the 2 s check), B goes back to `idle` with
  an empty bar. A nested `claude` inside a background session inherits `CLAUDE_JOB_DIR` but has
  another session id, so it is not background; it runs under the supervisor, never in a Mindal
  session (session envs never carry `CLAUDE_JOB_DIR`), so its report is dropped without the
  nested-agent guard (which, on Windows, always lets a report through). The hook and
  status line commands start the CLI only with `MINDAL_SESSION_ID` set, so a supervisor started
  outside Mindal reports nothing (way out: `claude daemon stop`, start it again from a Mindal
  session). Measured on macOS with Claude Code 2.1.341; plan in
  [`docs/plans/2026-12-10-background-claude-status.md`](docs/plans/2026-12-10-background-claude-status.md).
- **Viewer:** `mindal view open <s> report.html` → the CLI checks the target (`viewTarget`: its
  kind, the file exists, `--js` with an HTML file only) → `view.open {session, target, js}` →
  the core checks again, `Model.openViewer` → `session.viewer` (the session with `{kind, target,
  js, revision}`); the core keeps the file viewer's token, scope and watcher → the bridge forwards
  the event → the renderer's state → `TerminalArea.setViewer` → the pane's `ViewerView` asks
  `app.viewerFrame` → `{url: 'mindal-view://<token>/<the file's absolute path>'}` (a URL viewer's
  target itself) → its sandboxed iframe loads it → main's `protocol.handle('mindal-view')` →
  `core.viewerResponse(url, Range)` (token, scope, type, CSP). The file changes → the watcher
  (`fs.watchFile`, 500 ms) → `bumpViewer` → `session.viewer` with a new revision → the window
  asks `app.reloadViewer`: main reloads the frame that shows the opened file, keeping its scroll
  position (`viewer-scroll.ts`), else the window sets the frame's `src` to the opened file's URL
  with `?r=<revision>`. `view close`, the strip's Close or Close Session on the focused pane →
  `view.close` → `Model.closeViewer` → `session.viewer` with `viewer: null`; the core forgets the
  token (its URLs answer 404) and stops the watcher; closing the session does the same.
- **Overlay:** `overlay.open` → `Overlays` starts the program and `Model.setOverlay` → `session.overlay` → the
  bridge → the renderer's state → `TerminalArea.setOverlay` → the pane's second `TerminalView`, whose
  `session.resize`, `session.snapshot`, output, acks and `session.input` name the overlay's ID. The program ends →
  `session.overlay` without it (the bridge detaches it, the pane drops the view), or with the state `exited`:
  then a key, as Close Session at any time, → `overlay.close {session, overlay}`.

## Window and IPC

- **Main** (`src/main/index.ts`): on Linux adds the Chromium switch
  `disable-accelerated-video-decode` (no VA-API probe at startup), applies `MINDAL_DATA_DIR` to `userData` before `ready` (the
  data folder is `userData`; the app keeps the name `mindal` without a `productName`, so the
  default matches the CLI's), takes Electron's single-instance lock (keyed on `userData`; a
  second launch focuses the first window and exits 0), creates the data folder (`0700`), starts
  the core with the API (`MINDAL_TEST_SHELL` as the shell override, like run-core) and writes
  the Electron shim in `beforeStart`, then registers the IPC handlers and opens the window. Its
  `onSelect` (`session.select`) shows a hidden or minimized window with `showInactive()` (no
  focus taken from another app; on Linux, where it leaves a minimized window minimized, after
  `restore()`) and sends `mindal:select`; while the page is not ready (loading at
  start, reloading after a crash or View → Reload, its renderer gone) the last selection waits and
  is sent at the page's `did-finish-load`. With no window (quitting) it fails with `no_window`
  `Mindal has no window`. A
  failed start (any of these steps) shows an error box, stops what already started and exits 1.
  `MINDAL_TEST_MAX_PENDING_CHARS` and `MINDAL_TEST_MAX_UNACKED_CHARS` lower the output
  flow-control limits (E2E tests force a resync with them). It installs the app menu
  (`menu.ts`) whose items send `mindal:command` to the main window (from the focused settings
  window they bring the main window forward first, and Close Session closes the settings window
  instead), and the tray icon. The
  app menu is installed on every OS, so its accelerators (copy/paste, reload, developer tools,
  full screen, quit, the window commands) keep working; on Windows and Linux its menu bar is
  hidden and the page draws the same menu in its title bar.
- **Commands** (the user's own `commands` of `settings.yaml`, checked in `user-commands.ts`): `menuTemplate` puts the
  Commands menu before Window, with an item for each command (id `commands.run:<name>`, its key as the accelerator, `&` in
  the name doubled, which `pageMenu()` undoes), or, without any, the item `Add Commands in settings.yaml…`. `installMenu`
  (`index.ts`) installs the app menu at the start and again when `settings.changed` brings other commands; off macOS Electron
  gives a new menu to every open window, so the main window's bar is hidden and the settings window's removed again. It then sends
  `mindal:menu`, and the page asks for `app.menu` again and draws that (`TitleBar.setMenu`: the earlier menu's open list closes and its
  listeners go). An item sends `{command: 'command.run', name}` (or `{command: 'commands.add'}`, which the page runs as
  `app.openSettingsFile`) on `mindal:command`, as the other items do. A key gives the same `AppCommand` by `commandFor`, which asks for
  the user's commands after its own table (`userCommandFor`, none while an input method composes): in the page's `keydown` listener with the
  commands of the last settings, in `before-input-event` for a viewer's frame. Both cancel the key, so neither a program nor the menu's
  accelerator acts on it, and `isAppShortcut` keeps it from xterm.js, also from closing an overlay that waits for a key. The repeats of a
  held key are cancelled and run nothing. The page runs the command over its selected session with `app.runCommand` (without one it does
  nothing) and gives the overlay the keyboard; an error (`busy`: a program runs over the session already) shows in the message bar.
- **Window frame and title bar** (`src/main/title-bar.ts`, `window.ts`,
  `src/renderer/title-bar.ts`, like VS Code's custom title bar): the system title bar is hidden
  on every OS (`titleBarStyle: 'hidden'`) and the page draws one dark bar,
  `TITLE_BAR_HEIGHT` (35 px) high with a 1 px line below it, in the sidebar's colour
  (`TITLE_BAR_COLOR`), above the sidebar and the terminal (`<header id="titlebar">` before
  `#app`; the notice bar sits below it). `titleBarOptions(platform)` gives the window options:
  on Windows and Linux `titleBarOverlay` (the bar's colour, a light symbol colour, the bar's
  height), so Electron draws minimize / maximize / close over the bar's right end; on macOS the
  traffic lights at `trafficLightPosition` (`TRAFFIC_LIGHT_X`, centred in the bar). Off macOS
  `window.ts` hides the native menu bar with `setMenuBarVisibility(false)` (never
  `autoHideMenuBar`, which a lone Alt would bring back). Left to right the bar holds the app
  icon and the page menu (Windows, Linux) or the traffic lights' gap (macOS,
  `TRAFFIC_LIGHT_GAP`; dropped in full screen, where macOS hides the lights), the title in the
  middle, the Split Session button at the right end of the content area, and on the right the
  space of the window buttons: the bar's content keeps to `env(titlebar-area-x/width)`, so off
  macOS the button sits left of them. A three-column grid (`minmax(auto, 1fr) minmax(0, auto)
  minmax(auto, 1fr)`) keeps the title centred while it fits and cuts it with an ellipsis after
  the left part and before the button. The bar, its empty parts and the title drag the window
  (`-webkit-app-region: drag`; a double-click maximizes it as the OS does); the icon, the menu,
  the button and the open list do not, and while a list is
  open the whole bar does not (`menu-open`), so a press on it reaches the page and closes the
  list. `main.ts` sets the CSS variables `--titlebar-height`, `--sidebar-bg` and
  `--traffic-light-gap` from the constants in `src/preload/messages.ts`, which the window
  options use too, so the page and the frame cannot drift. Full screen comes from
  `app.windowState` at start and `mindal:window-state` after (`enter-full-screen` /
  `leave-full-screen`); a message that arrives first wins.
- **Split Session button** (`src/renderer/title-bar.ts`, like VS Code's Split Terminal button):
  an icon-only `<button>` (an inline SVG drawn in the project: a rounded rectangle with one
  vertical line, `currentColor`) in `.titlebar-right`, on every OS. Its click runs
  `actions.splitSession()` (`main.ts`: `setSplitHandler`), the same path as Cmd+\ /
  Ctrl+Shift+5 and View → Split Session (`app.splitSession`; main, preload and core have no
  button code): a new shell right of the selected session (in a split, the focused pane), selected
  and focused. Its native `title` tooltip is `splitButtonTooltip(platform)` (`title.ts`): the
  `session.split` entry of `SHORTCUTS` with its accelerator as the OS shows it (`shortcutText`:
  on macOS modifier symbols in macOS's order, `Split Session (⌘\)`; elsewhere the accelerator,
  `Split Session (Ctrl+Shift+5)`). It is disabled (dimmed, no action) while `state.selected` is
  null, i.e. while no terminal is shown (`setSplitEnabled` at setup and on every state change).
  It never takes the keyboard focus (`tabIndex = -1`, `mousedown` prevented), and its hover
  highlight is the menu tops' on every OS.
- **Title** (`src/renderer/title.ts`): the middle of the bar shows `<session> — <workspace>`
  for the selected session (the sidebar's names, not the program's terminal title), or `Mindal`
  with none selected; the OS window title (taskbar, Alt+Tab, Mission Control) is the same text
  followed by ` — Mindal`, or `Mindal`. Both are set on every state change (selection, renames
  from the window or the CLI, closes); `document.title` is written only when it changes
  (programs animate their terminal titles).
- **Page menu** (Windows and Linux; on macOS only with `MINDAL_TEST_PAGE_MENU=1`, for tests;
  `pageDrawsMenu()`): exactly the installed app menu's top-level menus, items, separators,
  labels, accelerators (in Electron's text, right-aligned) and enabled state, in order, from
  `app.menu`; there is no second list of items. `pageMenu()` drops the macOS app menu (id
  `app`: the `appMenu` role's items written out, with Settings… after About) and invisible
  items and gives each item its own `id` (every template item has one, role items too:
  `edit.copy`, `view.reload`, `file.quit`…) or a path id `"<top>/<index>"` (Electron generates
  the macOS `windowMenu` items without ids). Toggle Full Screen carries an explicit
  `F11` off macOS (the role's default, which `MenuItem.accelerator` would not show), so the page
  menu shows it. `app.runMenuItem` runs only an enabled item `pageMenu()` describes
  (`findMenuItem()`): a role in the `roleAction()` table (copy, paste, cut, undo, redo,
  selectAll, reload, toggleDevTools on the contents; togglefullscreen, minimize, zoom on its
  window; quit through `app.quit()` and its confirmation, front through `app.focus`), because on
  macOS `MenuItem.click()` does not run most roles; any other item through
  `MenuItem.click(undefined, window, contents)`. `MenuModel` (no DOM) holds which list is open
  and which item is active: a click on a top-level item opens its list and a second click closes
  it; while a list is open, hovering another top-level item (a mouse only) opens that one; in a
  list Up/Down move over the items that can run (skipping separators and disabled items,
  wrapping; the first Down picks the first), Left/Right switch menus (wrapping), Enter runs the
  active item, Esc closes. The top-level items never take the focus (their `mousedown` is
  cancelled, so the terminal keeps its focus and selection); an open list (`role="menu"`, a dark
  dropdown below its item, kept inside the window) takes the focus and the keys. A press outside
  the list and the top-level items, the window losing the focus or a resize closes it; closed
  without running an item, the focus goes back to the terminal unless the press put it elsewhere
  (a sidebar row); a shortcut that moves the focus while a list is open closes it and leaves the
  focus there. A picked item closes the list, focuses the terminal (so Copy and Paste act on it)
  and runs; an error goes to the error bar. A disabled item is greyed out and does not run. No
  key opens the menu: a lone Alt, Alt+letter and F10 reach the program in the terminal, as
  before.
- **Lifecycle** (`src/main/index.ts`, `window.ts`, `tray.ts`, rules in `lifecycle.ts`):
  - Closing the window never quits: macOS and Windows hide it, Linux minimizes it (a tray icon
    is not available on every Linux desktop); a full-screen window on macOS leaves full screen
    first and hides on `leave-full-screen`. `window-all-closed` has an empty listener.
  - The tray icon (`resources/trayTemplate.png` on macOS, a template image the menu bar tints;
    `resources/tray.png` elsewhere; `@2x` variants) has the menu `Show Mindal` / `Quit Mindal`;
    a click on it shows the window on Windows and Linux (on macOS it opens the menu). Where no
    tray can be created the error is logged and the app goes on. The dock icon (`activate`) and
    a second launch (`second-instance`) show the window too. The window icon always comes from
    `resources/icon.png`; the dock icon is set from `resources/icon-mac.png` (Apple's icon grid:
    an 824 px rounded square on a 1024 px canvas, with a shadow) only in the unpackaged app. A tray icon
    file that gives an empty image is logged and no tray is created. `resources.ts`
    (`resourcePath(name)`) gives the paths of these files.
  - Quitting (tray, app menu, dock, `app.quit()`) goes through `before-quit`: it waits for the
    core's start, then asks the core what would be lost (`programsToLose()`). Nothing (idle shells,
    exited sessions): `shutdownAndExit('stop')` without a question. Else `quitQuestion()`
    (`lifecycle.ts`): `Quit Mindal?`, the programs with their sessions (three, then `and N more`;
    `may still be running` where nobody can tell; a session that the Model does not have is one
    `that is not in the sidebar yet`), what the answers do, that open overlays are closed when there is
    one (it raises no question by itself), and the buttons `Leave
    Running` (the default), `Stop`, `Cancel` (Esc). `quitAnswer()` makes `'leave'`, `'stop'` or null of
    the button; `shutdownAndExit(programs)` (runs once) removes the IPC handlers and stops the window
    bridges, runs `core.shutdown(programs)`, removes the tray and exits. It acts on what is there
    then, also what started while the question stood. The question is always a sheet on the
    window, which is shown first when hidden or minimized: on macOS a message box without a window
    stops main, with its sessions and API, until it is answered. A second quit while the question
    is open only shows the window again. `MINDAL_TEST_AUTO_CONFIRM=1`: no question, everything stops.
  - Quits nobody is there to confirm call `shutdownAndExit()` directly, without the question,
    even while it is open: `SIGTERM`, `SIGINT` and `SIGHUP` (listeners added after `ready`,
    which replace Electron's handlers that would go through `before-quit`; `'leave'`: the programs go
    on, as after a crash), and with `'stop'` `powerMonitor`'s
    `shutdown` (macOS and Linux logout, restart or shutdown; it calls `preventDefault()` so the
    system waits for the exit, and the question would cancel the system's termination) and the
    window's `session-end` (Windows logout or shutdown, where Electron emits no `before-quit`).
  - Closing a session or workspace from the window (its `×`, the Close Session shortcut and app
    menu item, the sidebar's context menu, which all end in the renderer's `actions.closeSession` / `closeWorkspace`) goes
    through the bridge's `app.closeSession` / `app.closeWorkspace`. The bridge asks the core's
    `runningPrograms()` about the session, or every session of the workspace. A session with
    helpers (the Model's `descendants(id)` is not empty) always asks, also when nothing runs (see
    below). Another session in which nothing runs (idle shell, exited session) closes at once; a
    session with a running program, and any workspace (also an empty or idle one), asks
    `confirmClose` (`ask()` in `index.ts`, as the quit question: it shows a message box with the question's
    `buttons`, here Close / Cancel, the first one the default as in VS Code's question before
    killing a terminal's process, the last one Cancel for Esc, `noLink` so Windows shows custom
    labels as buttons; it resolves with the chosen button's index; a sheet on the window on
    macOS, which is shown first when hidden or minimized: ⌘W reaches the app menu while the
    window is closed to the tray) with the texts from `lifecycle.ts`: `Close session "shell"?` / `"claude" is still
    running.` (`A program is still running.` when the name is unknown, `A program may still be running.` where
    nobody can tell; the other questions say it the same way), or `Close workspace
    "main"?` / `"claude" is still running in session "agent".` (nothing running: `The workspace has no
    sessions.`, `Its session will be closed.` or `Its 3 sessions will be closed.`; several programs: `Programs are still
    running in 2 sessions: "agent" (claude), "build" (npm).`). A session with helpers
    (`closeHelpersQuestion`): `Close session "lead"?` / `This session has 3 helper sessions. Close
    them too?` (`1 helper session` / `Close it too?`), then, when programs run in the session or
    its helpers (`runningPrograms()` over all of them), a blank line and the running programs
    worded as the workspace question words them; buttons `Close All` (the default),
    `Close Only This Session`, `Cancel`. `Close All` → a close `{session, withHelpers: true}`
    (the subtree as it is at answer time), `Close Only This Session` → a plain close (the helpers
    move up). Every session close of the window goes to the Model directly,
    `core.model.closeSession(params, 'window')`, so it is listed as a `window` close (the agent
    API's `session.close` records `agent`). Cancel → `{closed: false}`, and
    the renderer gives the focus back to the element that had it (the terminal after the
    shortcut). For a workspace, a confirmed Close checks its programs again: a program the
    question did not name (a session added or a program started meanwhile) asks again with the
    new list. Close → the Model's `closeSession` (see above) / the core's `workspace.close`; a `not_found` from it
    (closed meanwhile) counts as closed. One question at a time per window: another
    `app.close*` that would ask while one is open returns `{closed: false}` at once (an idle
    session still closes). The model's `session.closed` / `workspace.closed` for the question's
    target (an agent closed it) aborts the message box (`showMessageBox`'s `signal`) and the
    request returns `{closed: true}` without closing anything; a target already gone after the
    check closes without a question. `MINDAL_TEST_AUTO_CONFIRM=1`, and a bridge without
    `confirmClose` (unit tests), answer the default button (Close, Close All). The agent
    API's `session.close` / `workspace.close` (the CLI, agents) never ask.
  - The window's reopen: Reopen Closed Session (the File menu item, ⌘⇧T / Ctrl+Alt+Shift+T) runs
    the renderer's `actions.reopenSession`, which asks the bridge's `app.reopenSession`: the core's
    `session.reopen {by: 'window'}` brings back the newest `window` close (never an agent's),
    and a `not_found` (none listed) answers null, on which the window does nothing (no dialog).
    On a session the renderer adds it to its state (its `session.created` events come too),
    unfolds its folded ancestors (`reveal`), selects it and focuses its terminal. Renderer state
    keyed by session ID takes a session that comes back under an ID it removed: the close's
    `session.closed` dropped its row, view and the bridge's attachment, so the reopened session
    gets a new view that attaches with a snapshot (its history, the `── reopened ·` separator and
    the new shell).
  - A crashed renderer (`render-process-gone`) reloads the window: the IPC bridge forgets what
    it had attached, and the new renderer reads `app.state` and re-attaches the sessions it
    shows with snapshots; the sessions never stop. At most 3 reloads a minute
    (`CrashReloads`); after that the window stays blank until View → Reload.
  - Notifications and the badge (`AttentionWatch` in `attention.ts`, no Electron values; wired
    in `index.ts`): the renderer reports `app.viewState {selected, focused}` (on a selection
    change, window focus and blur; again after a reload, main forgets the old page's view when a
    page loads). Main follows every Model event: a `session.status` that changes a session's
    status into one `notifications.statuses` lists (the same status again does nothing) while the
    user does not look at it (`lookedAt`: the main window visible, not minimized, focused
    (`isFocused()` and the page's report) and showing that session) shows `new Notification({title:
    '<workspace> / <session>', body: 'Waiting for you' | 'Done', silent: !notifications.sound})`
    when `Notification.isSupported()`. Its `click` shows and focuses the window (`showWindow`) and
    sends `mindal:select {session, shown: true}` (waiting for a page that is loading, as `session
    select`). Each shown Notification stays referenced until its `click`, `close` or `failed`, or
    until its session's status changes or the session closes (Electron drops the click of a
    collected Notification). The badge is `badgeCount`: the sessions blocked or done while
    `notifications.statuses` is not empty, else 0, set when it changes: `app.setBadgeCount(n)`
    on macOS and Linux (Linux: only where the desktop shows counts); on Windows the taskbar
    button's overlay icon: main sends `mindal:badge {count, text}` (`9+` above 9) to the page,
    which draws a red disc (`badge-image.ts`) and answers `app.badgeImage {count, image}` (a PNG
    data URL), shown with `setOverlayIcon` if the count is still current (`null` for 0; a page
    that loads gets the badge again). Test seam `MINDAL_TEST_NOTIFICATIONS=1` (set by
    `launchApp()`): notifications are recorded in `globalThis.mindalTestNotifications`
    (`{session, title, body, silent}`) instead of shown, `globalThis.mindalTestClicks[i]()` runs
    the same click handler, and the badge's number is also kept in `globalThis.mindalTestBadge`.
  - A corrupted `state.json` (the core's `corruptStateCopy`) gives the windows the notice `The
    saved state was corrupted and has been reset. A copy was kept at <path>.` in `app.state`;
    the renderer shows it at the top with a Dismiss button (`app.dismissNotice`, which clears
    it in main, so a reload does not show it again).
- **IPC** (`src/main/ipc.ts`, channels in `src/preload/messages.ts`; `mindal:command` in
  `src/preload/commands.ts`, sent by `index.ts` to the main window; Close Session with the settings window focused closes that window instead): `mindal:invoke`
  `(method, params)` → `{result}` or `{error: {code, message}}` (errors travel as data so the
  code survives IPC; the preload turns them back into an `Error` with `code`); `mindal:event`
  (main → window: one Model event); `mindal:output` (main → window: `{kind: 'data', session,
  data, firstSeq, lastSeq}` or `{kind: 'resync', session}`); `mindal:ack` (window → main:
  `(session, chars)` parsed); `mindal:command` (main → window: an `AppCommand` from the menu,
  `src/preload/commands.ts`); `mindal:menu` (`MENU_CHANNEL`, main → window, without data: another
  app menu was installed; the preload's `onMenu`); `mindal:window-state` (`WINDOW_STATE_CHANNEL`, main → window:
  `{fullScreen, focused, viewerFocused}` (whether a viewer's frame has the keyboard:
  `webContents.focusedFrame`) when the window enters or leaves full screen or gains or loses the
  focus (`BrowserWindow` `focus` / `blur`); the preload's `onWindowState`);
  `mindal:select` (`SELECT_CHANNEL`, main → window: `{session, shown}` from `mindal session
  select`, `shown` when main has just shown the hidden or minimized window; the preload's
  `onSelect`: the renderer waits for the session to be known (only the latest request is
  applied), unfolds its folded ancestors (`session.fold false`) and selects it; the keyboard
  follows the usual rule (the sidebar keeps it), except that with `shown` the terminal takes it
  unless a text field has it (a window shown by `showInactive()` moves the page's focus to its
  first button); selected by an agent, its blocked/done counts as seen only while the window has
  the focus); `mindal:viewer` (`VIEWER_CHANNEL`, main → window: a `ViewerMessage`, `{session,
  url}` for a viewer page's popup to one of its own `mindal-view:` URLs, which the viewer shows,
  `{session, failed: {url, error}}` for its page that could not be loaded, or `{session, focused:
  true}` when a mouse press gave its frame the keyboard focus (`FrameFocusWatch`), which selects
  its pane; checked by `viewerMessage`; the preload's `onViewer`). A new terminal theme in
  `settings.changed` makes the bridge reload every file viewer's frame in place first, whatever
  page of the viewer it shows, its scroll position kept (`reloadForTheme`; no revision bump, so a
  frame showing a linked page keeps it).
  One `WindowBridge` per window contents; a reload (a main-frame
  `did-start-navigation` to that contents' own page) or a crashed renderer resets it, its destruction
  disposes it. The settings page's bridge sends only `settings.changed` (`IpcPage.events`,
  `BridgeOptions.events`); the main window's every Model event. Only the app's pages are answered: `mindal:invoke` and `mindal:ack` from a frame
  whose URL is neither the main window's page nor the settings window's (`app-page.ts`: the built
  `index.html` and `settings.html`, or the dev server's pages, origin and path, when unpackaged) get an error or
  are ignored.
- **The window's page** (`src/main/window.ts`, `src/main/app-page.ts`): the window shows only
  the app's page, which alone gets the preload's `window.mindal`. Navigation the main frame starts
  (`will-navigate`, `will-frame-navigate`: a link, a file dropped where the renderer does not
  take it) is cancelled unless it goes to the app's page itself, and `setWindowOpenHandler`
  denies new windows. Loads from main and reloads (View → Reload, the crash reload) are not
  affected. The page's CSP allows frames of `mindal-view:`, `http:` and `https:` only. Web
  permissions (camera, microphone, geolocation, storage access, …) are granted by the default
  session's permission request and check handlers (`index.ts`) only as `permissionGranted`
  (`app-page.ts`) allows: only to the app's page and only those in `APP_PAGE_PERMISSIONS` (none);
  a viewer's page and the frames nested in it get none (Electron grants every request without a
  handler).
- **The settings window** (`src/main/settings-window.ts`, `index.ts`'s `openSettings()`): its own
  BrowserWindow showing `settings.html` (a second renderer input in `electron.vite.config.ts`),
  with the system frame and title bar on every OS, titled "Settings", 640×720 (min 480×400), the
  main window's preload and webPreferences, no menu bar off macOS (`removeMenu()`), and kept
  to its own page (`keepToPage()` of `window.ts`: no navigation in any frame, no new windows).
  Main keeps one: a second open restores, shows and focuses it (one before the window has first
  shown does nothing: it shows itself, focused, once painted). Closing it destroys it (no hide to the tray); it never holds up a quit.
- **Viewer frames** (`src/main/viewer-protocol.ts`, no Electron values; `window.ts`, `index.ts`):
  the sub-frames of the window are the viewers' frames and the frames nested in their pages; a
  navigation of one (`will-frame-navigate`) and a server's redirect of one (`will-redirect`) never
  go to the app's page and are allowed by `viewerNavigationAllowed(target, {nested, current})`: a
  `mindal-view:` URL, `about:blank` / `about:srcdoc`, an `http(s)` URL whose origin is an open URL
  viewer's target origin (`core.openViewers()`) when the frame shows nothing yet (`about:blank`,
  its first load) or already shows that origin (`current`, the frame's `WebFrameMain.url`; for a
  redirect still the page before it), so a file page's frame never goes onto the web and a URL
  page's link or redirect to another origin is refused; and in a nested frame (its parent is not
  the main frame) any `http(s)`, `data:` or `blob:` URL. A refused navigation or redirect and every
  popup (`setWindowOpenHandler` denies all) to an `http(s)` URL open in the default browser
  (`shell.openExternal`) only when `ExternalOpens.take` allows it: within `EXTERNAL_OPEN_WINDOW_MS`
  (1 s, `opensExternally`) of the user's last input, which is the last `mouseDown`/`mouseUp` of
  the window seen by `before-mouse-event` (a viewer's frame runs out of process: `input-event`
  never sees its clicks), and the last `keyDown`/`rawKeyDown` of `before-input-event` while
  `contents.focusedFrame` is a sub-frame, and only when the input went to the very viewer frame
  the navigation or redirect comes from (`OpenSource`: the viewer frame holding
  `contents.focusedFrame` when it comes, as a press in a frame focuses it, equals the navigating
  frame's viewer frame, a frame nested in it included); a popup, whose opener Electron does not
  name, needs the focus in some viewer frame. A press in the sidebar, a terminal or the title bar
  thus never lets a page's own redirect through. An external open uses the input up, so one input
  opens at most one browser tab, and a page's own redirect opens nothing.
  A popup to a `mindal-view:` URL of an open file viewer (`core.viewerSession`: a local
  `target="_blank"` link or `window.open`) is denied too and sent to the window on
  `VIEWER_CHANNEL` as `{session, url}`, which shows it in that viewer. A viewer frame's
  `did-fail-load` (nothing listens at a URL, a server refuses to be framed; Electron leaves a
  sub-frame blank; a cancelled navigation, `ERR_ABORTED`, is none) goes to the window as
  `{session, failed: {url, error}}` for each session `failedViewerSessions` names, and so does a
  viewer frame's redirect that is refused and not opened outside (Chromium reports no failed load
  for it; `url` is the URL that redirected, kept per frame from `did-start-navigation` and each
  followed redirect, `error` is `Redirected to <url>, which the viewer does not follow.`): a file viewer's
  by the token in the URL, a URL viewer's when the failing frame belongs to its session and its
  target has the URL's origin. The session of each viewer frame (`ViewerFrameSessions`, by frame
  tree ID) is taken from the frame's `name`, which the window sets to `mindal-viewer:<session>`
  (`viewerFrameName`), once, at the frame's first navigation, before any page ran in it: a page
  that renames its frame later (even to another session's name) changes nothing. `viewerFramesOf`
  finds a URL viewer's frames by that session, a file viewer's by the token in their URL; main's
  bridge reads the sessions through `viewerFrameSession(contents, id)` (`ipc.ts`). The kept URLs
  and sessions of frames that are gone (closed or replaced, even mid-load) are dropped at the next
  viewer frame navigation, and a frame's kept URL also at its `did-fail-load`. Focus: after each
  `mouseDown`, `FrameFocusWatch` reads `contents.focusedFrame` every `FOCUS_POLL_MS` (25 ms) for at
  most `FOCUS_WATCH_MS` (1 s) until it moves, and a move into a viewer frame goes to the window as
  `{session, focused: true}`: a press from one viewer's frame straight into another's sends the
  app's page no event (`before-mouse-event` gives a press in a frame in that frame's own
  coordinates, so the point cannot tell the frame). Keys: while `contents.focusedFrame` is a sub-frame (a viewer's page has the keyboard
  focus, whose keys never reach the app page's key handler), `before-input-event` matches each key
  with `shortcutForInput(input, platform, splitShown, commands)` (Electron's `Input` → `KeyLike` →
  `commandFor` of `src/preload/commands.ts`; key downs only, never during an IME composition;
  copy, paste, reload, developer tools and quit are none, so the menu's roles act on the focused
  frame and copy copies the page's selection; `splitShown` from the window's `app.splitShown`, `commands` the user's own), and
  a match is cancelled (`preventDefault`, which also keeps the menu's accelerator from running it
  again) and sent on `mindal:command` as the menu sends it. The scheme `mindal-view` is registered as
  privileged before `ready` (`VIEWER_SCHEME_PRIVILEGES`: standard, secure, fetch, CORS, streams)
  and answered by `protocol.handle` from `core.viewerResponse(request.url, Range header)`; a
  streamed body goes out through `Readable.toWeb`, a failure answers 500. Under `npm run dev` main
  passes the dev server's origin to the core as `refusedViewerOrigins`.
- **Bridge** (`src/main/bridge.ts`, no Electron imports): `invoke` serves `app.state`
  (`{workspaces, sessions, notice}`), `app.dismissNotice` → `{ok}`, `app.openLink {url}` → `{ok}`
  (http, https and mailto only, through Electron's `shell.openExternal`), `app.menu` → the
  page menu's description (`PageMenu`) or null when the page draws none (macOS),
  `app.runMenuItem {id}` → `{ok}` (a missing or empty id → `invalid_params`, an id no enabled
  item has → `not_found`), `app.windowState` → `{fullScreen, focused, viewerFocused}` (the request's window; `ipc.ts`
  binds `runMenuItem` and `windowState` to the request's contents and its window through
  `windowOf`), `app.viewState {selected, focused}` → `{ok}` (passed to main with the request's
  window: what it shows, for the notifications), `app.badgeImage {count, image}` → `{ok}` (a
  count of at least 1 and a PNG data URL of at most 256 KiB, the Windows overlay icon), for the
  settings window `app.settings` → `{path, state, problems, themes}` (the file, the Model's
  settings, `settingsProblems(state)` and `themeNames(dataDir)`), `app.setSetting {key, value}` →
  `{ok}` (`writeSetting`, as `mindal settings set`; its `invalid_params` goes back as is, the file
  untouched; the core's watcher then sends `settings.changed`), `app.openSettingsFile` → `{ok}`
  (`ensureSettingsFile`, then Electron's `shell.openPath`; when that fails, `shell.showItemInFolder`
  and an `internal` error with its reason) and `app.openSettings` → `{ok}` (opens or focuses the
  settings window), `session.snapshot {session, workspace?}` → `{data, seq, cols, rows}`,
  `session.resize {session, workspace?, cols, rows}` → `{ok}` (`cols`/`rows` at least 1), `session.input {session, data, binary?}` → `{ok}` (a
  locked session drops the input, focus reports aside; Enter unlocks it, unsent; `binary` input is written byte for byte;
  these three take an overlay's ID as `session` too: its own terminal, without the lock, `not_found` once it has
  ended; its attachment ends with it, by `session.overlay` or `session.closed`), `workspace.new`
  (the folder picker, `MINDAL_TEST_PICK_FOLDER` in tests → a workspace named after the
  folder's basename with one shell session, `{workspace, session}`; null when cancelled),
  `app.closeSession {session, workspace?}` / `app.closeWorkspace {workspace}` → `{closed}` (the
  close confirmation, under Lifecycle), `app.reopenSession` → the reopened session or null (the
  window's reopen, under Lifecycle), `app.viewerFrame {session}` → `{url}` (the URL the session's
  viewer frame loads, `core.viewerFrameUrl`: a file viewer's `mindal-view://<token>/<the file's absolute path>`, a URL
  viewer's target; null without a viewer), `app.reloadViewer {session}` → `{reloaded}` (a file
  viewer's frames that show its opened file, `sameViewerPage` (token and decoded path, the
  window's `?r=` query ignored), reloaded through the `viewerFrames` option that `ipc.ts` fills
  from `contents.mainFrame.frames`, each reload keeping the page's scroll position
  (`reloadKeepingScroll` of `viewer-scroll.ts`: `scrollX`/`scrollY` read before `frame.reload()`
  and set again after the frame's next `did-frame-finish-load`, both through `webContents.debugger`
  in an isolated world of the frame's out-of-process target found by its URL, attached only for
  the step; a step that gets no answer within 3 s ends with nothing and detaches the debugger at
  once, so it never holds the steps after it; Chromium restores no scroll position for a page with an opaque origin, and a file page
  without `--js` runs no scripts); `{reloaded: false}` for a URL viewer, a frame on another page
  or none, and the window then loads the opened page itself), `app.openViewer {session}` →
  `{ok}` (Open in Browser: the page the viewer's frame shows now, found by `viewerFramesOf`; a
  viewer URL by `core.viewerPath` as a `file://` URL only when it is a regular HTML file
  (`viewerKind`, its resolved path, `stat().isFile()`; never a markdown file, which the system
  opens in an editor, nor a script, a program or an app bundle, which the system would run), a web URL as is, else the opened file (its `file://` URL)
  or URL; `file:`, `http:` and `https:` only, through `openExternal`), `app.splitShown {shown}` →
  `{ok}` (whether the window shows a split: `before-input-event`'s pane keys; kept per window
  contents in `index.ts`), `app.claudeSessions {workspace?|session?}` →
  `{rows: [{id, title, mtime, open}]}` (the recent Claude sessions of the workspace's folder, or of
  the session's, the workspace's when its own is empty; `open` = the Mindal session that runs it
  now, else null; for a Claude session running in the background, the newest Mindal session with
  a `claude attach` client of it; in tests `MINDAL_TEST_CLAUDE_SESSIONS_GATE=<path>`, read by
  `index.ts` only when the app is not packaged, holds the answer back until that file exists,
  checked every 50 ms: the bridge's `claudeSessionsGate` option, `fileGate()`), `app.resumeClaude {claude, workspace?|session?}` and `app.newClaude {workspace?|session?}` → `{session}` (under Sidebar
  context menu), `app.splitSession {session}` → the new session (a shell in that session's
  current folder, `after` it and `splitOf` it in `session.create`; the window selects it; under
  Shortcuts), `app.runCommand {name, session}` → the session with its `overlay` (`overlay.open` with the `run` and `wait` that the
  settings in use have under that name, in the session's folder; an unknown name → `not_found`), and passes everything else to the core's dispatch (the agent API's methods; `session.wait` and
  `events.subscribe` stay API-only). Every Model event is forwarded, `settings.changed` too.
  `app.state` carries the app settings in use (`settings`) besides the sidebar's state and the notice.
- **Attach and sequence numbers:** a session's output is sent once the window took a snapshot of
  it. From then on each output chunk gets the next number. The snapshot asks the session's process
  for its screen; what comes until the answer is counted and not sent (the screen contains it), and
  the bridge goes on right after the answer, before any later output is reported: `seq` is exactly
  the last chunk in the snapshot. A question that fails is followed by a `resync` a second later. Batches never straddle a
  snapshot, so the renderer's `OutputGate` holds batches back while a snapshot is on its way,
  then drops those with `lastSeq <= seq` and writes the rest in order. The renderer resets its
  xterm.js, takes the snapshot's size and writes the snapshot in order with xterm's write queue
  (in an empty write's callback, so batches of an earlier attach still queued are parsed first),
  and fits the window's size once the snapshot is parsed: a fit asked for meanwhile waits, since the
  snapshot's rows and its cursor fit only its own size. A snapshot still being taken when its
  session closes or the window reloads fails with `not_found`.
- **Batching and flow control:** a host already collects output that keeps coming (16 ms, see
  `mindal-host` under Build). In main chunks are collected per attached session and flushed at most
  every 16 ms as one batch; output that comes after a quiet period (no flush for 16 ms) is
  flushed after 2 ms, so an echo or a TUI's redraw (Claude Code's fullscreen mode scrolled with
  the wheel) is not held back by a random part of the period. Sending goes on only while the window's unacknowledged output is under 1 MiB; the
  renderer acknowledges each batch once xterm.js has parsed it, but not a batch written before
  its latest snapshot request (a snapshot restarts main's count at 0, and IPC delivers an ack
  sent before the request ahead of it). Output the window cannot keep
  up with piles up; past 4 MiB (counted in string characters) it is dropped and the window gets
  `resync`; later chunks are dropped too until the window takes a new snapshot. A closed session
  is detached.
- **Renderer** (`src/renderer/`): `AppState` (`state.ts`) holds the workspaces and sessions in
  sidebar order from `app.state` (events that arrive before it are applied on top), applies
  events, and keeps the selection: the first session at start; a closed selected session passes
  it to its neighbour pane when it was in a split that keeps other panes (right, else left; the
  split is still known then, as `session.closed` comes before the `workspace.updated` that drops
  the session from it), else to the session that takes its place in the sidebar order; a window
  without a selection selects the first session that appears; sessions created elsewhere do not
  take it. The selected workspace (where new sessions go) is the selected session's or the one
  clicked. Each workspace keeps its `splits` (from `app.state` and `workspace.updated`):
  `splitOf(session)` and `panes(session?)` give the split a session is in and the panes the
  terminal area shows for it. Split layout (`split-layout.ts`, DOM-free): `panesFor` (the
  selected session's split, its known sessions left to right with their widths scaled to sum
  to 1, or the session alone when it is in none or fewer than 2 of its panes are known),
  `stepPane` (next/previous pane, wrapping), `paneAfterClose` (right neighbour, else left) and
  `dragSizes` (a divider drag in CSS px from the sizes at the press: only the two panes beside it
  change, each kept at least `MIN_PANE_WIDTH` = 100 px, capped at half the width divided by the
  pane count so any number of panes can be dragged; a pane that starts narrower only cannot get
  narrower, so a press with no movement changes nothing) and `splitNumbers` (each split's sessions
  mapped to the split's 1-based place in its workspace's `splits`, for the sidebar's marks),
  `joinCandidates` (the sessions Split With lists for a row) and `menuJoin` (which of the two
  sessions joins the other's split).
  `Sidebar` (`sidebar.ts`) renders workspaces (name, `+` new session, `×` close) and sessions
  (name, title as secondary text, or the status message in its place (the activity line, see
  Statuses), `×` close; exited sessions dimmed); click selects, double-click
  renames inline (Enter or leaving the field saves, Esc cancels; renders wait while a name is
  edited); the header's `+` opens the folder picker. Its elements are kept per workspace and
  session ID across renders, which only change their text, classes and order, so a click is
  never lost to a row rebuilt by a title change. A session in a split carries a split mark
  (`.split-mark`, right of its status so the marks line up in one column: a small two-pane icon
  drawn in CSS and the split's number from `splitNumbers`, tooltip and `role="img"` label
  `Split <n>`), so the members of each split can be told apart wherever their rows are; while a
  session of the workspace is in a split, rows outside one keep an invisible mark
  (`.split-mark.reserved`) so the status badges line up too; the rows of the shown split
  (`state.panes()`, a split only) get `.in-shown-split`, a faint accent tint (`--split-shown`)
  under `:hover` and `.selected`, and a brighter mark.
  The session tree (`tree.ts`, DOM-free): from a workspace's sessions in display order,
  `treeRows()` gives each row's parent row (a session whose parent is not listed before it is
  top-level), depth, whether it has children, whether a folded ancestor hides
  it, and the status it shows (a folded row shows a hidden `blocked`/`done` descendant's,
  `blocked` before `done`, the first in display order on a tie); `visibleSessions`,
  `ancestors`, `descendants`, `foldedAncestors` and `shownAs` (the visible row a hidden session
  is under) serve the keyboard, the drag and the shortcuts, all over that same tree. A hidden
  selected session (closing the selected row passes the selection to the visible row the next
  session is under, but an API client may fold its parent) marks the visible row it is under as
  selected. A session row is indented 14 px a
  level (`--depth`), a session with children has a fold arrow (`.fold`, ▾ / ▸, absolutely
  placed in the indent so rows without one keep their layout, `aria-expanded` on the row); a
  hidden row gets the `hidden` attribute. The arrow calls `session.fold` (the Model saves it
  and sends `session.updated`); a fold that hides the selected session selects the folded one.
  The sidebar's right edge is a drag handle (`#sidebar-sash`, `SidebarSash` in
  `sidebar-sash.ts`, like VS Code's sash): a zero-width flex item between `#sidebar` and
  `#terminal-area` whose `::before` is the hit area, the sidebar's 1 px border plus 3 px of the
  terminal area's empty inset (never the list's scrollbar or xterm.js; no `-webkit-app-region`;
  its z-index 5 stays below the page menu's lists and the error bar). It shows `ew-resize`, a
  light grey line (`--sash-hover`, `#9d9d9d`) after a 300 ms hover or while dragging. A primary-button press captures the
  pointer (so no mouse event reaches the terminal) and sets `#sidebar`'s inline `width` live;
  `mousedown` is always prevented, so the keyboard focus stays in the terminal; a move without
  the primary button held ends a drag whose release was missed. A double-click resets it to
  240 px. The width rules are DOM-free (`sidebar-width.ts`): 240 px by default, at least 160 px,
  at most the window's width − 300 − 1 (the terminal area keeps 300 px; the minimum wins in a
  too-narrow window). The chosen width is the preference, saved to `localStorage`
  (`mindal.sidebarWidth`, in the data folder) at the end of a drag; it is clamped only when
  shown, so the sidebar returns to it when the window grows again; a missing or invalid saved
  value gives 240. The shown terminals refit through `TerminalArea`'s `ResizeObserver`; during
  a drag their column changes are paced (`ColumnPacer` in `column-pacer.ts`, DOM-free, like VS
  Code's `TerminalResizeDebouncer`): at most one per 100 ms (the shown terminals are fitted in
  one pass, and a pass's column changes count as one, so they all change together), the rows at once, and the final
  size at once when the drag ends, so the scrollback reflows (in the window and in
  `mindal-host`) and the program's SIGWINCH redraws do not run on every animation frame.
  The sash has `touch-action: none` (a touch or pen drag is not taken over by a pan gesture),
  and a press whose pointer cannot be captured starts no drag.
  `TerminalArea` (`terminal-view.ts`) keeps
  one pane per opened session (`.pane[data-session]`: a `TerminalView` over the session's own
  `SessionBar`), and an empty-state text without a session. `show(state.panes(), selected)`
  (from `state.onChange`) shows the selected session's split side by side, left to right, or the
  session alone: `#terminal-area` is a flex row, each shown pane's `flex-grow` its share of the
  width (×1000, so rounding never leaves space unused), the order CSS `order` (panes are never
  moved in the DOM: a moved WebGL canvas may lose its context and the terminal its focus), with a
  divider (`.split-sash`, `SplitSash` in `split-sash.ts`) between each two neighbours; other
  panes stay hidden and alive. The focused pane (`.pane.focused`) is the selected session's;
  while a split is shown (`#terminal-area.split-shown`) it is outlined by a 1 px `--accent`
  border (its `::after`, over the terminal's canvas inside the pane's own stacking context,
  `isolation: isolate`; as VS Code marks the focused split terminal), a session alone has none;
  `show` returns whether it changed, and then the terminal takes the keyboard unless the
  sidebar has it, so selecting another pane of the shown split moves the DOM focus there. A
  `mousedown` or `focusin` in a pane selects its session (`actions.selectSession(id, false)`:
  the focus stays where it went), so the title, ⌘W, the seen rule, ⌘J and `app.viewState` all
  act on the focused pane. Agent commands only change the Model: the panes follow the selected
  session's split, so `--split-of` on the selected session (or a pane of the shown split) shows
  the new pane at once, `session unsplit` of the selected session shows it alone, of another
  pane drops it from the shown split, and the selection and the focus stay. The user splits with
  Split Session (⌘\ / Ctrl+Shift+5, the View menu, the title bar's Split Session button, the
  sidebar's context menu: `app.splitSession`, the new pane selected and focused), moves between
  panes with Focus Next / Previous Pane and
  takes a session out with the context menu's Move Out of Split and joins an open session with
  its Split With (see Shortcuts and Sidebar context menu). A join (`session.join`, from the CLI or
  Split With) reaches the window as the `session.updated` / `workspace.updated` events of the
  changed split fields; the panes follow the selected session's split, so an agent's join shows
  only when the selected session's split changes, and Split With then selects the right-clicked
  session itself (its pane focused). A divider is a 1 px
  line (`--border`) with a 5 px grip that shows `--sash-hover` after a 300 ms hover or while
  dragging; a primary-button press captures the pointer (`mousedown` prevented: the focus stays
  in the terminal), the move sets the panes' widths live from `dragSizes` (the sizes at the press,
  the pointer's movement in CSS px, the width the panes share), with the column changes paced by
  the same `ColumnPacer` as the sidebar's drag; the release sends `split.resize` (nothing for a
  press without horizontal movement), and the drag's widths stay shown until it is answered (the
  Model's `workspace.updated` comes first). No drag starts while the window does not show every
  session of the split (`split.resize` takes a size for each). Panes clip their content
  (`overflow: hidden`). Each pane's terminal view (xterm.js with the fit addon and
  the WebGL renderer, falling back to the DOM renderer when WebGL fails or its context is lost) is
  fitted before its first snapshot (so the session's screen already has the pane's size), sends size
  changes (`session.resize`) and keystrokes (`session.input`), and re-attaches on `resync`. One
  `ResizeObserver` on every pane's `.terminal-view` refits the shown terminals once per frame:
  window resizes, the sidebar's and the dividers' drags, a bar coming or going. Files dropped on
  a pane (like VS Code's terminal; `dropTarget`: into an overlay while its program runs, not into a covered terminal: a viewer takes no drops) type their paths into its session as user input (`session.input`, so the agent lock applies): each path
  from `window.mindal.pathForFile` (Electron's `webUtils.getPathForFile`), quoted for the
  default shell by `drop.ts` (as is when plain, else single quotes; PowerShell's `''` on
  Windows), separated by spaces, no Enter. File drags are cancelled everywhere else in the
  window. A terminal hyperlink (OSC 8) opens with ⌘-click (Ctrl+click on Windows and Linux),
  like VS Code's terminal, through `app.openLink` (xterm.js's `linkHandler`; without it xterm.js
  would ask with `confirm()`). Failed actions show a message at the bottom of the window for 5 s.
- **Lock line** (`lock-line.ts`): a locked session's view shows `Session locked by an agent.
  Press Enter to unlock` below its terminal, which gives up the line's height while it is shown
  (fewer rows, the program told so; the full height comes back on unlock); input the terminal produces while
  locked (except Enter, focus reports and mouse reports) flashes it; it goes away when the session's
  `session.updated` event says `unlocked`. Main decides what is dropped; the line only shows it.
- **Session bar** (`session-bar.ts`): each pane's `<footer class="session-bar">` under its
  terminal draws its session's `bar` (`TerminalArea.show` → `SessionBar.show` from the session's
  items, before the terminal is shown, so a new view fits to the height the line leaves it; a
  pane that is hidden gets an empty bar, which stops its timer) in one inline line: a
  `span` per item, back to back (`data-color`, the tooltip as `title`; text keeps its spaces, a
  separator is a dim `│`, a meter `▰▱` in the terminal's font, a countdown `formatRemaining`'s
  text, a time `timeText`'s, a spacer an empty `inline-block` `span.bar-spacer`; a hex colour is
  the span's `style.color`). A meter span has `data-style` (`item.style ?? 'text'`); a graphic one keeps its `▰▱` text, invisible (`-webkit-text-fill-color: transparent`), so it is exactly as long as the text meter of that width, and is an `inline-block` 4 px high with rounded ends, centred on the digits' middle: its own background is the track (the meter's colour at 25 %, `color-mix`) and the fill, a `currentColor` gradient whose width leaves the inline CSS variable `--meter-empty` unfilled at the right (`(1 − value)·100 %`, at most `calc(100% - 2px)` above 0, so a value above 0 shows a 2 px sliver; `100%` for 0), clipped round at the left by the corners. It is painted with backgrounds alone (positioned pseudo elements or `opacity` would paint in their own layer past the `…`), so a line too narrow for it is cut at the `…` with the meter hidden whole.
  `SessionBar.layout()` gives the spacers their widths: each set to 0,
  the free width (the content width minus the drawn items' width, from the first and the last
  shown span's rectangles) shared equally and floored, never negative, so a too-long line is
  still cut at the right with `…` (`nowrap`, `text-overflow: ellipsis`; a flex line would lose
  it) and the spacers shrink to nothing first. It runs after a rebuild and after a redraw that
  changed a span's text or visibility (not on every `show`: it forces a layout), from a
  `ResizeObserver` on the line (window and sidebar resizes), once `document.fonts.ready`, and
  from `applySettings` (the text size changes the widths without resizing the line); nothing is
  measured while the line is hidden. `text()` (`mindalDebug.bar(session?)`) reads the shown spans and
  joins them with `barText`'s spacer rule (`joinBarParts` in `src/core/bar.ts`). It is rebuilt only when
  the items change; spans outside their `from`/`until` are `hidden`, and one timer, armed for
  `nextBarChange` (+10 ms, at most an hour ahead), rewrites the countdowns' and times' text and
  the spans' visibility, then arms the next. An empty bar hides the line (no height), and so
  does a bar with no item but separators and spacers shown at the moment (`barShown`), until one is;
  the terminal area's `ResizeObserver` refits the pane's terminal when it comes or goes. While a
  shown pane has its line `body.has-session-bar` lifts the error message above it (by
  `--session-bar-height`). A click on the line does not take the keyboard focus (it selects the
  pane's session; the terminal then takes the focus as for any newly focused pane).
- **Viewer** (`viewer-view.ts`, rules in `viewer.ts`, no DOM): a session's `viewer` (from
  `app.state`, so a reloaded or crashed window shows it again, and `session.viewer` events) is
  drawn by `TerminalArea.setViewer` → `Pane.setViewer` as a `ViewerView` (`.viewer`) in the
  pane's first grid cell, over its `.terminal-view` (the lock line too); the session bar in the
  second row stays. The terminal is never hidden or resized for it (the program keeps its size), but
  it is `inert` while covered, so Tab out of the page never lands in its text area. A pane made
  later takes the viewer then (`viewerOf`), so a viewer opened on a session that is not shown
  appears when it is; the selection never changes for it. The strip (`.viewer-strip`, in the
  title bar's colours): the name (`viewerLabel`: a file's base name, or the URL; never the frame's
  URL, whose host is the token), a button that loads the opened page again (after a link); Open in
  Browser (`opensInBrowser`: HTML files and URLs) → `app.openViewer`; Close (`×`) → `view.close`.
  The frame (`.viewer-frame`): `sandbox` by `frameSandbox` (a file page `allow-popups`, plus
  `allow-scripts` with `js`; a URL page `allow-scripts allow-same-origin allow-forms
  allow-popups`), `referrerpolicy="no-referrer"`, `name` `viewerFrameName(session)` (how main tells
  a viewer frame's session, read once at its first navigation), its `src` from `app.viewerFrame`; an HTML or URL page on a white
  background, a markdown page on the theme's. What a change does (`viewerChange`): another kind,
  target or `js` replaces the frame (main lets a frame onto a web origin only from `about:blank` or
  that origin, and a sandbox applies from a frame's next load); a new revision calls
  `app.reloadViewer` (main reloads the frame that shows the opened file, keeping its scroll
  position), and when that answers `{reloaded: false}` sets `src` to the opened file's URL with
  `?r=<revision>` (`revisionUrl`; a URL viewer loads its URL again). `VIEWER_CHANNEL` messages:
  `{session, url}` sets that viewer's `src` (a local `target="_blank"` link); `{session, failed}`
  shows Mindal's error panel (`.viewer-failure`, `failureText`: the URL and Chromium's error, in
  the strip's colours) over the frame, only when it belongs to the page loaded now
  (`failureBelongs`: a URL viewer's target origin, a file viewer's frame token), until the next
  load the window starts. The keyboard focus: `Pane.focus()` gives it to the viewer when the pane
  has one (its frame element and the frame's own `window.focus()`, as focusing the element alone
  leaves the keys with the app's page; the error panel while it is shown), and every path that
  focused a pane's terminal uses it (`TerminalArea.focus`, the pane's `mousedown` fallback, the
  selection's activation), while the sidebar keeps the focus during its own arrow-key navigation
  (`!sidebar.hasFocus()`); a viewer that appears while its terminal has the focus takes it, a
  frame focused in the page takes it again after a new page loaded (a new frame process drops it),
  and after a load and whenever the window gets the focus `KeyboardHold` (`keyboard-hold.ts`, no
  DOM) asks main for 0.75 s whether a viewer's frame has the keyboard (`app.windowState`'s
  `viewerFocused`; the page cannot tell) and gives it to the focused frame when it does not,
  and a viewer that goes while it has the focus gives it back to the terminal. A focus inside a
  frame (the window's `blur` with the frame as `document.activeElement`; a cross-origin frame
  sends no `mousedown`/`focusin`), or main's `{session, focused: true}` (a press from one viewer's
  frame straight into another's, where the page sees no `blur`; `TerminalArea.viewerFocused`),
  selects its pane's session. Close Session (`runCommand
  ('session.close')`) closes the focused pane's viewer (`closeTarget(terminals.focusedContent())`) instead of
  the session, and Close and Close Session then focus the terminal. A pane with a viewer takes
  no dropped files. The renderer tells main whether a split is shown (`app.splitShown`, sent when
  it changes) for the pane keys of a focused frame. `mindalDebug.viewer(session)` (shown, the
  strip's name, the frame's `src` and `sandbox`, the error panel's text, whether it has the focus)
  and `mindalDebug.knownViewer(session)` (the state's viewer) serve E2E.
- **Overlay** (`terminal-view.ts`, rules in `overlay.ts`, no DOM): a session's `overlay` (from `app.state`, so a
  reloaded or crashed window shows it again, and `session.overlay` events) is a second `TerminalView` in the pane,
  under the overlay's ID, in an element (`.overlay`) in the pane's first grid cell over the terminal and the
  viewer (`z-index` between the viewer's and the focused pane's outline); the session bar stays. What it covers is never
  hidden or resized for it and is `inert`. `TerminalArea` treats both views of a pane (`Pane.views`) alike: fits,
  looks, the `ResizeObserver`, showing and hiding; `view(id)` and `receive` find an overlay's by its ID. The view is made
  when its pane is shown (`overlayOf`), sized before its first snapshot. `overlayChange` tells by the ID
  whether a view opens, closes, is replaced or stays. The keyboard focus: `Pane.focus()` gives it to the overlay, else
  the viewer, else the terminal; an overlay takes it when it appears while the pane's terminal or viewer has
  it, and gives it back when it goes. In the state `exited` a key that types something closes it
  (`TerminalView.onTypingKey`: xterm.js's `onKey`, Shift+Enter, an input method's text; no shortcut, F11 of
  Toggle Full Screen off macOS (`isTypingKey`), bare modifier, scrolling, paste or report). Close Session closes it before the viewer and the session (`closeTarget`),
  always by its ID, so a late key never closes a newer one. `mindalDebug.overlay(session?)` (its ID, state,
  whether it is shown and has the focus) and `mindalDebug.knownOverlay(session)` (the state's overlay) serve E2E, as
  `terminalText(id)` and `terminalSize(id)` do with its ID.
- **App settings** (`main.ts`, `app-settings.ts`): the settings from `app.state` and each
  `settings.changed` (one that arrives before the `app.state` answer wins over it) set
  `--session-bar-height`, `--session-bar-font-size`, `--session-bar-color`, `--terminal-font`
  (`terminal.font-family`; the bar's meters use it) and `--terminal-bg` (the theme's background:
  the page and the terminal area's inset) on `:root`; the terminal area's `ResizeObserver` refits
  the shown terminal to the space the bar leaves. Every terminal view takes `terminal.font-family`,
  `terminal.font-size` plus the zoom, and the resolved theme at once (`TerminalArea.setLook`: the
  xterm.js options, the theme only when it changed, since that drops the window's program-set
  colours: the shown view then attaches again at once, a hidden one when shown, so the snapshot's
  colour sequences set them again on top of the new theme; the shown view refits at once and after
  the next frame, a hidden one when shown; new views start with the look). Main makes the window
  with the theme's background (`backgroundColor`, kept up to date with `setBackgroundColor` on
  each `settings.changed`) and hands it to the page as the renderer switch
  `--mindal-terminal-bg=#rrggbb` (`TERMINAL_BG_SWITCH`; the preload's `terminalBackground`), which
  sets `--terminal-bg` before `app.state` answers, so a light theme never shows dark first. View →
  Zoom In / Zoom Out / Actual Size (⌘= ⌘- ⌘0 / Ctrl+= Ctrl+- Ctrl+0; Zoom In also ⌘⇧= / Ctrl+Shift+=
  and the keypad's +, Zoom Out the keypad's -, as in VS Code: a shortcut's `alternates`) change the terminals' text size by 1 px within 6–48 (`TerminalZoom`, not saved); a new
  `terminal.font-size` ends the zoom. Text fields in the sidebar keep a dark background
  (`--input-bg`) under any theme. The
  file's problems show in the error message at the bottom of the window (one per line, hidden
  after 5 s); settings without problems hide a message about the file at once.
- **The settings page** (`settings.html`, `settings-page.ts`, `settings.css`, `settings-form.ts`):
  the settings window's page. At the top the file's path and "Open settings.yaml"
  (`app.openSettingsFile`; a failure shows its message), then the file's problems that are about
  no one setting (`problemsByKey`: those with `key: null`), then the groups of `SETTINGS_FORM`
  (no DOM; a field per `SETTINGS` key): Terminal (font family, font size, theme, shell), Session bar
  (height, text size, colour), Notifications (the statuses as a group of boxes, sound), Restore
  (on/off, programs). Controls per kind: whole numbers as text fields (`inputmode=numeric`) with
  their range beside them, text fields (a list as `a, b`), checkboxes, a theme `<select>`
  (`themeChoices`: Dark, Light, the theme files, a missing file as `<name> (missing)`), a colour
  picker with a hex field; each field has its description and an error line (`role=alert`). A
  change is written at once through `app.setSetting` (`valueText`: the CLI's text form): a
  checkbox, status or select on `change`, typed text on Enter or leaving the field, the picker
  when it closes with a choice. A refused choice goes back to the file's value, refused typed
  text stays with the reason; a field showing a problem also writes the value shown on Enter or
  when the focus moves to another field (confirming the default in use fixes the file). The page
  asks `app.settings` on load, on every `settings.changed` and on window focus (new theme files);
  a field takes the file's value (`fieldText`) only when that setting changed and the field is not
  being edited. A file that does not parse shows its problem at the top, the fields the defaults
  in use, and a change is refused (the file is never rewritten over it); the refusal goes once
  the file reads again (a section that is not a map: once that section is a map). Tab out of an
  edited field writes it once (its `change`; `confirmWrite` skips text being written). The
  terminal zoom is not a setting: the font size field shows the file's value, and a change of it ends the zoom. Keys: Cmd/Ctrl+, does nothing here (the window is open);
  on macOS the page closes its window on Cmd+W.
- **Statuses:** each session row has a status element (`data-state`): `working` a spinner,
  `blocked` a filled amber badge (and an amber row edge), `done` an outlined green badge,
  `error` a red badge, `idle` nothing; the status message is its tooltip (`state: msg`). The
  activity line: the session's own status message (`activityText` in `activity.ts`, DOM-free:
  nothing for `idle` or a null or blank message, each run of whitespace one space, trimmed) shows
  in `.session-activity`, a dim 11 px line under the name cut to the row's width with an ellipsis;
  while it shows, the row has `has-activity`, which hides the terminal-title line, so a row keeps
  two lines at most (the title stays in the row's tooltip). A folded row's line is its own
  session's, never a hidden descendant's (the badge carries that). The window calls
  `session.markSeen` for the shown session when it is `blocked`/`done` and the user opened it
  (click, shortcut, sidebar keyboard) or the window has the focus (a status arriving for the
  shown session, the window coming to the front); `navigation.ts` holds the rule. "The window has
  the focus" is `document.hasFocus()` or main's last `focused` (`mindal:window-state`), which also
  runs the check again (and `app.viewState`): while a viewer's frame has the keyboard focus, the
  page gets no `focus` event when the window comes back to the front. Next /
  previous and ⌘1…9 walk the visible rows (`AppState.visibleFlat()`, `visibleSessions()`; a
  hidden selected session steps from the row it shows under); ⌘J walks every session and
  unfolds the folded ancestors of the one it selects (`session.fold false`).
- **Shortcuts** (`src/preload/commands.ts`, the design doc's table): new session ⌘T /
  Ctrl+Shift+T, close session ⌘W / Ctrl+Shift+W, reopen closed session ⌘⇧T / Ctrl+Alt+Shift+T
  (File: Reopen Closed Session right after Close Session; off macOS Ctrl+Shift+T is New Session,
  so Alt is added; see the window's reopen under Lifecycle), new workspace ⌘⇧N / Ctrl+Shift+N, next /
  previous session ⌘⇧] ⌘⇧[ / Ctrl+Tab Ctrl+Shift+Tab (wrapping), session N of the selected
  workspace ⌘1…9 / Alt+1…9, next `blocked`/`done` session after the selected one ⌘J /
  Ctrl+Shift+J, copy/paste ⌘C ⌘V / Ctrl+Shift+C Ctrl+Shift+V (menu roles on xterm.js's
  selection and paste handling; off macOS they carry `registerAccelerator: true`, which Electron
  leaves off for these roles), reload and developer tools ⌘R ⌥⌘I / Ctrl+Shift+R
  Ctrl+Shift+I, quit ⌘Q / Ctrl+Shift+Q, settings window ⌘, / Ctrl+, (Settings…: the macOS app
  menu, File elsewhere; off macOS taken from the programs), the terminals' text size (View: Zoom In ⌘= / Ctrl+=,
  also ⌘⇧= / Ctrl+Shift+= and the keypad's +; Zoom Out ⌘- / Ctrl+-, also the keypad's -; Actual
  Size ⌘0 / Ctrl+0; off macOS they take these keys from the programs; the menu shows the first
  key, `commandFor` and `appAccelerators` take a shortcut's `alternates` too), splits (View:
  Split Session ⌘\ / Ctrl+Shift+5 (`app.splitSession` on the selected session, the new pane
  selected and focused), Focus Next Pane ⌥⌘→ / Alt+Right and Focus Previous Pane ⌥⌘← / Alt+Left
  (`stepPane`, wrapping; nothing without a shown split, which covers the menu's accelerator
  firing anyway, e.g. from the sidebar). The pane shortcuts are `splitOnly`: off macOS
  `commandFor`, `isAppShortcut` and `appAccelerators` take a `splitShown` flag
  (`state.panes().split !== null`, passed by `main.ts`'s keydown listener and the terminal's key
  handler through `TerminalOptions.splitShown`), and Alt+Left/Right are the app's only while a
  split is shown, otherwise the program's word jumps, as VS Code's split terminal context). The window's capture-phase `keydown` listener runs a command key itself and
  cancels it (Electron gives menu accelerators only the keys a page leaves unhandled, so the
  command runs once); the menu items carry the same accelerators and send the command when
  clicked. xterm.js's custom key handler lets the app's keys through (on macOS every ⌘ key)
  instead of sending them to the program. A letter key and `, . / ; '` and the backquote match by the character the
  keyboard layout gives (`KeyboardEvent.key`: AZERTY's ⌘Z is not ⌘W, its `,` is on `KeyM`;
  Dvorak's `Comma` key gives `w`, so ⌘ with it is only ⌘W), by the physical key (`code`) only
  when the layout gives a letter of another script (Cyrillic), with Alt on macOS, which types other
  characters (`©`; not off macOS, where Ctrl+Alt is AltGr), and for the punctuation with Shift or on
  a dead key. Of the keys of the user's commands `fittingAccelerator` gives the one that a press is:
  an exact match first, else without a Shift that the layout needs for that punctuation (German Shift+7
  types `/`, so Ctrl with it is `Ctrl+/`), and off macOS none for a press with Ctrl+Alt that types
  another character than the key's (`typesAnother`: German AltGr+7 types `{`). Digits, brackets and Tab match
  the physical key (`\`, the arrows, Enter and Space too). Shift+Enter (Shift alone, on every OS) sends `ESC CR` (`\x1b\r`, `keyInput()`
  in `shortcuts.ts`) instead of `\r`: Claude Code reads it as a new line in its prompt (the bytes
  its `/terminal-setup` makes VS Code send; xterm.js 6 has no kitty keyboard protocol). The same
  custom key handler sends it on keydown through `terminal.input(data, true)` (typed input: it
  scrolls to the bottom, a locked session drops it and flashes the lock line, it does not
  unlock) and cancels the keydown and keypress, so xterm.js sends no `\r`; while an IME composes
  the key is left to xterm.js. In a shell Shift+Enter no longer runs the command. While a
  viewer's page has the keyboard focus its keys never reach the window's listener: main matches
  them in `before-input-event` against the same table (`shortcutForInput`, see Viewer frames) and
  sends the command, and Close Session there closes the viewer.
- **Sidebar keyboard:** clicking a workspace row or the list's empty space focuses the sidebar
  list; Up/Down move a cursor over workspaces and the visible sessions (a session is selected as
  the cursor reaches it, the terminal keeps its place), Left folds a session with children or
  goes to its parent, Right unfolds a folded session or goes to its first child (as VS Code's
  trees), Enter on macOS / F2 on Windows and Linux renames
  the cursor's item, Esc (and Enter on Windows/Linux) goes back to the terminal. Clicking a
  session row focuses its terminal.
- **Sidebar drag and drop** (`sidebar.ts`, `drag-order.ts`): workspace rows and session rows are
  `draggable` (not while a name is edited); a workspace drags its whole group within the
  workspace list, a session only among its siblings (the sessions of its parent, or the
  top-level sessions of its workspace), its descendants with it (their rows dimmed too). HTML5 drag and drop with the mime type
  `application/x-mindal-row` and no `text/plain`, plus a document-level capture guard that
  refuses every drag that is not a file drag or a sidebar drag over the list, so a drop on the
  terminal inserts nothing. `planDrop()` (DOM-free) turns the dragged item, the hovered row and
  the pointer's half into the row it lands next to (a workspace, or a sibling session) and
  which side, for a workspace the final 1-based position `to` in the list, and the row the line goes on, or null (itself or its descendants, a session
  that is not a sibling, the same place); the line goes after a sibling's last visible
  descendant when the session lands after that sibling's block, and the lower half of that
  last row is a target too (after the sibling); the dragged item is dimmed (`.workspace.dragging` / `.session.dragging`; the sash has its own `.dragging`), a line shows the landing
  (`.drop-before` / `.drop-after`) and the cursor is "not allowed" where it cannot land. A drop
  calls `workspace.move` with `to` / `session.move` with `before` / `after` the hovered row
  (the Model refuses a row that is not a sibling); the window keeps no order of its own and
  re-renders on `workspaces.reordered` / `workspace.updated`. Esc or a drop outside the list
  fires `dragend` with no drop: nothing is called. Rows are never recreated during a drag.
- **Sidebar context menu** (`sidebar.ts`, `context-menu.ts`, `popup-menu.ts`), drawn by the page
  on every OS (on macOS too, where the app menu stays native): right-click on a session row shows
  `Rename…`, `Split Session` (`app.splitSession`, the new pane selected and focused), a submenu
  `Split With ▸` (the other sessions of the row's workspace in sidebar order, without the
  members of the row's session's split, folded and exited ones too, each named by the session:
  `joinCandidates` in `split-layout.ts`; items `splitWith:<id>`, `splitWithPick`; disabled with no
  session to list), for a session in a split `Move Out of Split` (`session.unsplit`: it is shown
  alone when it is the selected one, otherwise the shown split loses that pane), `Close Session`
  (`sessionMenu(inSplit, splitWith)`); on a workspace row
  `New Session`, `Rename…`, `Close Workspace` (the lists are `PageMenuItem[]` in
  `context-menu.ts`, no DOM). The right button's `mousedown` (on macOS a Ctrl+click's too) is
  cancelled, so the row is not selected and the focus stays where it was (the terminal); the row
  is outlined (`.context-target`) while the menu is open, and no menu opens while a name is being
  edited. An item picked after an agent closed its session or workspace does nothing.
  Both menus end, after a separator, with a submenu `Claude Sessions ▸` (see below), always shown
  (a folder without Claude sessions: only `New`).
  A Split With pick of B on row A runs `actions.joinFromMenu(A, B)`: `session.join` with
  `menuJoin(splits, A, B)` (A joins B's split right after B when A is in no split and B is in one,
  so a lone session's pick never breaks up a split; otherwise B joins A's split right after A, or
  a new split `[A, B]`), then A is selected and its pane focused. The sidebar's rows keep their
  order.
  The picked item runs as the row's own controls do: `startRename`, `actions.closeSession` /
  `closeWorkspace` (a session asks while a program runs, a workspace always),
  `actions.newSession`. The menu opens at once, without asking main first (`main.ts`'s
  `contextMenu` returns `{picked, open, setSubmenuItems}`).
  - Page popup (`showPopupMenu()`, like VS Code's custom context menus): a `div.context-menu`
    (`role="menu"`) on `document.body` at the mouse, moved left and up to stay inside the window,
    with the page menu's look (the shared `.menu-list`, `.menu-entry`, `.menu-label`,
    `.menu-separator` classes). `PopupModel` (no DOM) keeps the active item: the pointer,
    Up/Down (skipping separators and disabled items, wrapping), Home/End; Enter runs the active
    item, Esc closes. It takes the focus and closes on Esc, a press outside it, the window losing
    the focus or a resize, the focus moving elsewhere (no focus given back then), or another
    popup opening. Closing gives the focus back to the element that had it before it opened (the
    terminal when no element had it: a press that closed the page menu's list opened it),
    then runs the picked item, so an item that moves the focus (the rename field) keeps it; after
    a press outside the focus stays where the press put it, or goes back when the press landed on
    nothing focusable (a right-click on another row hands that focus to its new popup). Its list
    and rows come from `menu-list.ts`, shared with the page menu's open list (`title-bar.ts`).
    A row that a key brings under the resting pointer (the list scrolled) becomes active only once
    the pointer moves.
    A submenu row is drawn with a `▸` (`aria-haspopup`, `aria-expanded`); the main list gets
    `aria-owns` of the submenu's list and keeps focus, with `aria-activedescendant` following the
    submenu's active row. The
    submenu (`#context-submenu-list`) opens beside it on pointer hover after a short delay
    (`HOVER_DELAY_MS`, 250 ms; no row active), or by Enter or Right (first row active); it closes
    on Left, Esc (the submenu first, then the menu), or after the same delay when the pointer is
    on another enabled parent row or outside both lists (the pointer inside the submenu counts
    as on the parent row, so a diagonal move keeps it). It opens to the left of the parent when
    it does not fit on the right, is clamped inside the window, and is at most about ten rows
    high, scrolling by wheel and arrow keys (the active row scrolled into view). `PopupModel`
    keeps the open submenu and its active item; Up/Down, Home/End skip disabled items and
    separators in both lists; Left and Right are handled only there (in `menu-model.ts` they
    switch the title bar's menus). Item ids stay flat strings: a pick returns `claude:<uuid>`.
  - Submenus: `PageMenuItem` (`src/preload/messages.ts`) is an item, a separator or
    `{kind: 'submenu', label, enabled, items}`, one level deep.
  - Claude Sessions: the menu opens with `claudeSubmenu(null, now)`: `New`, a separator and a
    disabled `Loading…` (`id: "claude.loading"`). At the same time `sidebar.ts` asks
    `app.claudeSessions` for the row's folder, and `fillClaudeSubmenu()` (`context-menu.ts`, no
    DOM) puts the answer into the open menu through `setSubmenuItems` (`PopupModel` replaces the
    submenu's items; a shown submenu is redrawn in its list, on the side and at the top it opened
    at, so it stays under the pointer). There is no time limit; a failure gives `New` alone, and
    an answer after the menu closed changes nothing.
    `claudeSubmenu(rows, now)` always gives a separator and the submenu
    `Claude Sessions` whose first item is `New` (`id: "claude.new"`), then, only with rows, a separator and one item per row, `id: "claude:<uuid>"`, label `title · 2h ago` (`ago(now, mtime)`:
    `just now`, `5m ago`, `2h ago`, `3d ago`, then a date). A `claude:` pick calls
    `actions.resumeClaude(target, id)` → `app.resumeClaude`, whose answer selects the session and
    focuses its terminal, like `newSession`; a rejection (the target closed meanwhile) is ignored.
    A `claude.new` pick calls `actions.newClaude(target)` → `app.newClaude`, which shares the target rule below (no open-session switch, no id) and types plain `claude`.
    Main's `resumeClaude` checks, in order: the id is a UUID (it is typed into a shell; lower-cased);
    the Claude session is already open (`findClaudeSessions`, one that still runs a program; for
    a Claude session in `Core.backgroundClaudeJobs()` only the most recently started Mindal session that
    `Core.claudeAttachSessions(jobs)` gives for it, which shares `session.route`'s matching but marks
    nothing as routed and matches all jobs in the one (cached) table `backgroundClaudeJobs()` read; a bar naming it elsewhere does not count, and when the process table cannot
    be read it is open nowhere) → `{session}` of that one, nothing typed; a workspace target → a new session (owned by the
    user, input unlocked), then type; a session target → nothing runs there → type into it, else
    (a program runs, or the session exited, or an agent locked its input) → a new session in the
    same workspace with that session's folder, then type. It returns `{session}` as soon as the
    target is chosen; the typing goes on in the background (an error is logged): wait until the
    shell is ready, clear the line of an idle shell (Ctrl+E then Ctrl+U for bash, zsh, fish and
    PowerShell outside Windows; Esc alone, then the text after 50 ms, for PowerShell on Windows;
    nothing for a shell without Mindal's integration: an unknown shell, or a known one with other
    arguments; text typed there and not sent is lost), then `claude --resume
    <uuid>` (`claude attach <jobId>` for a Claude session running in the background, which
    `--resume` refuses) and Enter through `Core.typeLine` (the host's write and press, not
    `session.write`/`session.press`: the user's own typing, so a blocked/done status stays and no
    agent's `session.wait` is reset; the clearing keys go through the host's press too).
  - Reading Claude's files (`src/core/claude-sessions.ts`, `Core.claudeSessions(cwd)`):
    `<claudeConfigDir>/projects/<cwd with every non-alphanumeric character replaced by "-">/*.jsonl`;
    `claudeConfigDir` is the `startCore` option, default `CLAUDE_CONFIG_DIR` of the login-shell
    environment or `<home>/.claude`; the cwd is `realpath`-ed first (a name over 200 characters is
    found by its 200-character prefix, which is unverified against Claude Code). Only UUID-named
    files; newest first by the file's last in-file `timestamp` (what `claude --resume` sorts by; the
    file's mtime if none; the row's `mtime` is that time), files read by mtime until 200 rows are
    found and no later file can beat them, at most 500 files, each
    read as bytes in 64 KiB chunks, split at `\n` (each line decoded as UTF-8 on its own, a
    trailing `\r` dropped) and cached in memory by path, mtime and size. A file that has only grown
    since it was last read (same inode, larger, the last 64 bytes before where that read stopped,
    the end of its last complete line, unchanged) is read from there, with the scanner's state
    kept (a half-written last line counts but is read again next time); any other change reads it
    in full. A missing or
    unreadable folder or file gives no rows; a failed read is cached as no title until the file
    changes. Title: the last `custom-title`, else the last `agent-name`, else the last
    `ai-title`, else the last `last-prompt` entry (what `claude --resume` shows), else the first
    real user message (not meta, not a sidechain, not starting with `<`); whitespace collapsed, cut to 60 characters with `…`. The documented agent API and CLI (options, output, help, `skill.md`) do not change;
    `session.setBar` only gains the internal `claudeSession` param.
  `window.mindalDebug` (`terminalText(session)`, `selected()`, `attaches(session)`, `cols(session)`,
  `terminalSize(session)`, `bar(session?)` (the selected session's by default), `panes()` (the
  shown sessions left to right), `paneWidths()` (their widths in CSS px)) exposes what the window shows,
  for diagnostics and E2E tests.

## Agent API and protocol

- Transport (`ApiServer`, `src/core/api-server.ts`): `<dataDir>/mindal.sock`, chmodded to `0600`
  after the bind, with a umask of `0177` around the bind only when its folder is not private
  (owned by the user, no group/other bits; Electron's `userData` is created `0700`), because the
  umask is process-wide; `/tmp/mindal-<uid>-<sha256(dataDir)[:12]>.sock` if the path is over 100
  bytes; Windows named pipe `\\.\pipe\mindal-<random>` (its access rules are unverified). The
  path is written to `<dataDir>/socket-path` (`0600`) right after listening, and removed at
  shutdown if it still names this server's socket. On start an existing socket file nobody
  answers on (1 s) is removed; a live one fails the start (`Another Mindal is already
  running…`); a path that is not a socket or belongs to another user fails too. For a pipe the
  one named in `socket-path` is checked the same way. Requests that arrive before the core
  serves wait for it; if the server closes first (startup failed) they are answered `Mindal is
  shutting down`. Once listening, server errors (a failed accept: EMFILE, ENFILE) are logged (at
  most every 10 s) and the server keeps serving.
- Connections: requests run concurrently per connection; half-closed clients still get their
  answers. A client that exited also only ends its side, so while requests or a subscription
  are pending after the end, an empty line is written every second: a client that is gone makes
  the write fail, which closes the connection and cancels its waits. A malformed line is
  answered `invalid_params` (id `null`, or the request's id when it has one). A connection whose
  unread output already passes 16 MiB when the next message is written (a subscriber that
  stopped reading) is dropped; one large response alone does not drop it. A result whose line
  would pass the 16 MiB line cap is answered `internal` ("The result is too large to send …;
  read fewer lines with --lines") instead. At shutdown every
  request not answered yet is answered `Mindal is shutting down` and its late result dropped.
- `events.subscribe {workspace?}` → `{subscribed: true}`, then `{event, data}` lines for every
  model event (with `workspace`: only that workspace's events and its sessions' events;
  `settings.changed` belongs to no workspace and goes only to subscribers without one). The
  workspace is resolved at subscribe time; a second subscribe on the connection replaces the
  first.
- `session.wait {session, workspace?, statuses? | exit: true, timeoutMs?}` (exactly one of
  `statuses` (a list or one status) and `exit`): with `statuses`, `{status}` at once if the session's `reported` status
  is one of them, else at the next `setStatus` that makes it so; the session exiting first is an
  `exited` error. With `exit`, `{exitCode}` at once if it has exited, else at its exit. A session
  closed while waiting is `not_found`; `timeoutMs` (none if absent, at most 2147483647) gives
  `timeout`; the client closing the connection cancels the wait.
- `overlay.open` with `block: true` is a wait too (see "Overlays" under Core).
- NDJSON: request `{id, method, params}` → `{id, result}` or `{id, error: {code, message}}`;
  error codes `invalid_params`, `not_found`, `ambiguous`, `timeout`, `exited`, `busy` (an overlay
  runs over the session already), `no_window` (`session.select` without a window), `internal`.
  Lines are split on newline bytes (UTF-8 safe); blank lines are skipped, an invalid JSON line
  is reported and skipped, a line over 16 MiB stops the decoder (the connection is closed).
  `events.subscribe` streams `{event, data}` lines on the same connection. A result of
  `undefined` is sent as `null`.
- CLI: `mindal workspace …`, `session …`, `status set`, `bar set|show|clear|report|customize`, `view open|close`, `overlay open|close`, `events`, `settings`, `settings set`, `skill show`, `setup claude`, `setup codex`;
  `--json` everywhere; exit codes 0 ok, 1 error/timeout, 2 bad arguments, 3 not found/ambiguous,
  4 not running; `overlay open --block` exits with its program's code.

## CLI

`src/cli/main.ts` holds the command table (one entry per command: arguments, options, help, a
`run` that maps the arguments to one or two protocol requests) and a hand-written parser:
`mindal <noun> <verb> <arguments> [--option value | --option=value]` (a noun may be a command
itself, `events` and `settings`, and still take a verb, `settings set`); `--json` and
`--help`/`-h` go anywhere; `--` ends the options (a text starting with `--` can be written);
single-dash words are arguments. `runCli(argv, io)` checks the arguments first (key names
through `parseKey` from `src/core/keys.ts`, status names, `--timeout` up to the protocol's
`MAX_TIMEOUT_MS`) and connects only at the first request, so bad arguments exit 2 even when
Mindal is not running.

| Command | Request | Plain output |
| --- | --- | --- |
| `workspace list` | `workspace.list` | table `ID NAME SESSIONS CWD` (nothing when empty); `--json` adds a 1-based `position` to each workspace |
| `workspace new <name> [--cwd dir]` | `workspace.create` (cwd resolved against the CLI's folder, default the CLI's folder) | the ID |
| `workspace rename <W> <name>` / `close <W>` | `workspace.rename` / `workspace.close` | nothing |
| `workspace move <W> (--to N\|last \| --before X \| --after X)` | `workspace.move` (exactly one of the three, checked before connecting: none, several, `--to` 0, negative or not a number exit 2; `to` is the final 1-based position) | nothing; `--json` the moved workspace with its `position`, also when nothing moved |
| `session list [--workspace W]` | `session.list` (+ `workspace.list` for names in the plain table) | table `ID WORKSPACE NAME STATE STATUS TITLE` (nothing when empty); `--json` adds a 1-based `position` to each session (within its workspace) and carries `split` (`sp_…` or null), `splitPlace` (1-based, left to right, or null), `shell` (the session's own shell, null when it follows `terminal.shell`) and `viewer` (`{kind, target, js, revision}` of the page shown over it, or null) |
| `session new --workspace W [--name] [--cwd] [--exec \| --shell] [--parent s \| --top] [--split-of s]` | `session.create` with `owner = MINDAL_SESSION_ID` (cwd resolved against the CLI's folder) and `parent` = `--parent` resolved in `--workspace` (`session.get` first: unknown or another workspace's exit 3), else `MINDAL_SESSION_ID` (top-level when that session is in another workspace); `--top` sends `top: true`; `--parent` with `--top` exits 2 before connecting; `--split-of` sends `splitOf` as given (the Model resolves a name in `--workspace`; another workspace's ID exits 2 `--split-of names a session of another workspace`, an unknown one exit 3); with `--split-of` and neither `--parent` nor `--top` no `parent` is sent (not `MINDAL_SESSION_ID`), so the Model places it as the window's split of that session (its parent, right after its block) and owns it by that parent or the user; `--shell` sends `shell` as given (`--exec` with `--shell`, or an empty `--shell`, exits 2 before connecting; the core answers a shell it cannot find with `invalid_params` `Shell not found: <value>`, exit 2, and makes no session; without `--shell` a `--split-of` session gets the own `shell` of the session it splits) | the ID; `--json` the session with its `split`, `splitPlace` and `shell` (the own shell, null when it follows `terminal.shell`) |
| `session read <s> [--lines N]` | `session.read` | the text (nothing when empty) |
| `session write <s> <text> [--timeout sec]` | `session.write` (never presses Enter) | nothing |
| `session press <s> <key>` | `session.press` | nothing |
| `session wait <s> (--status a,b \| --exit) [--timeout sec]` | `session.wait` | the status reached, or the exit code (`unknown` when there is none) |
| `session rename <s> <name>` | `session.rename` | nothing |
| `session close <s> [--workspace W] [--with-helpers]` | `session.close` (`--with-helpers` sends `withHelpers: true`: the session and its descendants close; without it its children move up a level; never asks) | nothing; `--json` the closed session |
| `session reopen [<s>]` | `session.reopen` (`{session}` with `<s>`, `{}` without: the newest close of either kind); `<s>` must be ID-shaped (`s_…`), a name exits 2 before connecting (`session reopen takes a closed session's ID (s_…), not a name`); nothing listed or an unknown ID exits 3 (`No closed session to reopen` / `Closed session not found: <id>`); the window's selection does not change | the ID of `<s>`, or of the entry's top session; `--json` that session |
| `session unsplit <s> [--workspace W]` | `session.unsplit` (the session leaves its split, the other panes share its width, a split of one ends; nothing for a session in none) | nothing; `--json` the session |
| `session join <s> --split-of <s> [--workspace W]` | `session.join` (`{session, splitOf, workspace?}`: `<s>` goes right after the `--split-of` session in its split, or into a new split of the two, widths made equal; a session in another split leaves it, a split of one ends; nothing when already in that split; a `--split-of` name is looked up in the session's workspace). `--split-of` missing or empty exits 2 before connecting; the same session or one of another workspace exits 2 (`--split-of names a session of another workspace: <ref>`), an unknown one 3; the window's selection does not change | nothing; `--json` the joined session with its `split` and `splitPlace` |
| `session select <s> [--workspace W]` | `session.select` (the window selects it, unfolding its parents, and shows itself without the focus when hidden; exit 1 `Mindal has no window` under run-core) | nothing; `--json` the session |
| `session move <s> [--workspace W] (--to N\|last \| --before X \| --after X)` | `session.move` (as `workspace move`, among the session's siblings: `--to` is the place among them, not its `position`; `X` must be a sibling, else exit 2; the session moves with its descendants) | nothing; `--json` the moved session with its display `position` |
| `status set <s> <state> [--msg text] [--hook]` | `session.setStatus` (with `--hook`: for a background Claude session `session.route` first, then one call per session it gives; else the named session with the internal `runId: $MINDAL_RUN_ID`, which the core drops when stale; none for a nested agent (a `claude` or `codex` run by another agent) or, for any state, a hook JSON with `transcript_path: null` (a Codex run without a transcript: its internal threads, `--ephemeral`); the hooks of Claude Code (`setup claude`) and Codex (`setup codex`; its Interrupt hook is an `idle --hook` too); a background Claude session's report goes to its `claude attach` sessions with the internal `background: true` and the job's `jobId`; `idle --hook`, the SessionEnd hook, also `session.setBar []` unless the hook's JSON on stdin has `reason: "clear"`; `--hook` without `--msg` sends the internal `keepMsg: true`, so the hooks keep the agent's message, except a `working` whose stdin JSON has `hook_event_name: "UserPromptSubmit"` (a new turn: no `keepMsg`, the message goes), see "Status message") | nothing |
| `bar set <s> --items <json>` | `session.setBar` (`--items` must be a JSON array, checked before connecting; Mindal checks the items) | nothing |
| `bar show <s>` | `session.get` | `barText(items, now)`: the items shown now (`from ≤ now < until`), in the CLI's local time; a run of spacers between items as two spaces; or `(empty)` when no item but separators and spacers is shown (`barShown`); `--json` all the items |
| `bar clear <s>` | `session.setBar` with `items: []` | nothing |
| `bar report` | — without `MINDAL_SESSION_ID` and `CLAUDE_JOB_DIR`, for a nested `claude`, a stale `MINDAL_RUN_ID` or a background Claude session attached nowhere; else, per session (`$MINDAL_SESSION_ID` with the internal `runId: $MINDAL_RUN_ID`, dropped by the core when stale; or the `claude attach` sessions `session.route` gives for a background Claude session, with `background: true` and the job's `jobId`), `session.getBar` (the previous report's limit windows, `memo.limits`), then `session.setBar` with `memo: {limits}`, the status line's `session_id` as `claudeSession` (internal; not for a background report) and the items of the bar template filled in from the status line JSON on stdin (not JSON: exit 2) and the Claude plan | nothing |
| `bar customize` | — (copies the default template to `<dataDir>/bar.txt` unless it exists) | `Bar template: <path> (created from the default)` or `(already there, unchanged)` |
| `view open <s> <target> [--workspace W] [--js]` | `view.open` with `target` (a `<scheme>://…` target as given, else the path made absolute against the CLI's folder) and `js`; checked before connecting (`viewTarget`, with `viewer-target.ts`'s `viewerKind`): a kind other than markdown (`.md`, `.markdown`), HTML (`.html`, `.htm`) or an http(s) URL, a missing file or a folder, `--js` with anything but an HTML file exit 2; the core checks again (also a refused origin, exit 2); an unknown session exit 3 | `<kind> <target>` (a URL as the core normalized it); `--json` the viewer `{kind, target, js, revision}` (never its token; `js` is true only for an HTML file opened with `--js`; a URL page runs its scripts all the same) |
| `view close <s> [--workspace W]` | `view.close` (succeeds without a viewer) | nothing; `--json` the viewer after the close: `null` |
| `overlay open <s> <command> [--workspace W] [--cwd dir] [--wait \| --block]` | `overlay.open` with `command`, `cwd` (made absolute against the CLI's folder; left out without `--cwd`: the core takes the session's present folder), `wait`, `block`; an empty command, a `--cwd` that is no existing folder and `--wait` with `--block` exit 2 before connecting; over a running one `busy`, exit 1 | the overlay's ID; `--json` the session with its `overlay`. With `--block` nothing, at the end; `--json` `{exitCode, closed}`; the CLI exits with `exitCode`, or with 1 and a message on stderr when `closed`. A Mindal that quits or is lost meanwhile is `not_running`, exit 4 (for this command alone) |
| `overlay close <s> [--workspace W]` | `overlay.close` (succeeds without an overlay) | nothing; `--json` the overlay after the close: `null` |
| `events [--workspace W]` | `events.subscribe` | one `{event, data}` JSON line per event until interrupted (`workspaces.reordered` reaches `--workspace` subscribers too; a workspace's session order is `sessions` of `workspace.updated`) |
| `settings` | — (reads `<dataDir>/settings.yaml`; works without Mindal) | `Settings: <path>` (`(not there yet: the defaults)` without a file), each `key: value (default …, range)`, then `Commands:` with each `name: run (key K, wait)` when there are any, and `Problems:` and the file's errors; `--json` `{path, values, errors, commands}` |
| `settings set <key> <value>` | — (`<value>`: `true`/`false` for a boolean, comma-separated words or `[a, b]` for a list, `''` or `[]` for the empty list; edits `<dataDir>/settings.yaml`, or the default text when it is missing, with `setSettingInText` and `atomicWrite`, keeping the file's mode; a symbolic link stays and its file is written (`linkTarget`); a running Mindal picks the change up through its watcher) | `<key> set in <path>`, then the file's other problems; an unknown key, a wrong value, or a file that does not parse (named with its YAML problem and line, left as it is) is a usage error (exit 2) |
| `skill show` | — | `src/cli/skill.md` |
| `setup claude` | — | what was installed |
| `setup codex` | — (writes `<codex home>/hooks.json`; works without Mindal; a `hooks.json` it cannot merge: exit 1, nothing written) | what was installed and the trust step; `--json`: `{installed, changed, codexHome, shim, hooks: {path, changed, backup}, inlineHooks, message}` |

**Claude Code integration.** `skill show` prints `src/cli/skill.md` (bundled as text): the
explicit-session rule, creating workspaces and sessions, `write` + `press enter`, starting a
child `claude "<task>"`, waiting with `--status done,blocked --timeout 540` (on a timeout read
the session first: a question such as the folder trust prompt, or a shell prompt, means telling
the user instead of waiting again; after `blocked` tell the user and wait for `working,done`), follow-up messages, `read`, what exit code 4 or a
wait that breaks off means (Mindal is closed, helpers may still run: no replacements, the same IDs later) and how a
session that went on differs from a restored one,
a Codex child (`codex "<task>"`, waited on the same way; its statuses need `mindal setup codex`
and Mindal's hooks trusted in `/hooks`; after a timed-out wait "hooks need review", Codex's
folder-trust question or Codex back at its input box with its answer mean reading the result or
telling the user instead of waiting again; under Codex's auto review a short `blocked` can be
the reviewer, so `session read` the child first, and when it shows the reviewer wait for
`working,done`, then `done,blocked` again, without telling the user), `status set` (Claude Code and Codex report
through hooks: `mindal setup claude`, `mindal setup codex`; `tests/unit/skill-status.test.ts`
checks the setup commands and the Codex lines), the session bar (the `bar` commands, the item format, the bar template with its
kinds, blocks, colours, escapes and settings (`meter style: graphic` for drawn meters, `▰▱` in
`bar show`), a check of an edit by feeding `bar report` a JSON, example edits, the recipe for a status line of the user's own; the app settings (`settings.yaml`,
`mindal settings`, the keys, where each bar setting lives); `tests/unit/skill-bar.test.ts`
checks its default template, block examples, example edits, graphic meter item and recipe against the code),
splits (helpers in a split of the agent's own session with `--split-of "$MINDAL_SESSION_ID"` only
when the user wants to watch several agents side by side, a few panes at most, the place right
after the named session, the helper's sidebar place as the window's Split Session gives it (the
level of the session it splits) and its owner (the session it is shown under, `<s>`'s parent, so
the agent only when `<s>` is its child, or the user; the owner only decides the input lock),
`--parent`/`--top` bringing back the caller as owner, closing a finished helper by ID (no session
closes with the one that made it) or `unsplit`, `session join` to show an already open session beside another (only
when the user wants it, never rearranging the user's splits unasked; the place, leaving an old
split, the sidebar place, parent, owner and lock kept), the
`split`/`splitPlace` JSON fields, agent commands never moving the user's selection; the general
ownership and tree rules name the split helper as their exception; `tests/unit/skill-split.test.ts`
parses its commands and checks the options and fields it names, the placement, owner and
close-by-ID statements, the join statements (only when the user wants it, leaving an old split,
place, parent, owner and lock kept) and the exception),
showing a page to the user (`view open "$MINDAL_SESSION_ID" <file|url>` for a report, a plan, a
diff or a dev server's page, not every file; the kinds and refusals, a `diff` fence, one viewer
per session, the file scope and the root/home rule, `--js` for HTML files only and no
`localStorage` or cookies even then, the following of the file's changes, URL pages, the
selection never changing, telling the user how to close it, `view close` succeeding without a
viewer; `tests/unit/skill-viewer.test.ts` parses its commands and checks their targets' kinds,
the fields, exit codes, scope and Close Session keys it names),
running a program over a session (`overlay open "$MINDAL_SESSION_ID" <command> --cwd "$PWD"` for a
program that the user uses for a moment; when a session or a page is the right thing instead, whose
folder counts, that `--block` waits without a limit until the user comes to the session, and what its
exit codes mean; `tests/unit/skill-overlay.test.ts`),
`--json` and exit codes. `setup claude` (`src/cli/setup-claude.ts`, works without
a running Mindal) uses `CLAUDE_CONFIG_DIR` or `~/.claude`:

- `skills/mindal/SKILL.md` (frontmatter `name`, `description` (what the skill does, showing the
  user a markdown file, an HTML report, a plan, a diff or a dev server's page with `mindal view
  open` and running a program over the session with `mindal overlay open` among it, so Claude Code loads the skill for such requests; a plain YAML scalar of at most
  1024 characters), `allowed-tools`: `Bash(mindal
  skill show)`, `Bash('<shim>' skill show)`, `Bash(mindal status set:*)` and `Bash('<shim>'
  status set:*)`, so the status messages the skill asks for raise no permission prompt) tells
  the agent to run `mindal skill show`, or `'<shim>' skill show` outside a session.
- `settings.json` gets one synchronous command hook per event (timeout 10 s):
  `UserPromptSubmit`, `PostToolUse` → `working`; `Notification` (matcher `permission_prompt`),
  `PermissionRequest` → `blocked`; `Stop` → `done`; `SessionEnd` → `idle` (verified against
  Claude Code 2.1.337). The command is
  `{ [ -z "$MINDAL_SESSION_ID" ] || '<shim>' status set "$MINDAL_SESSION_ID" <state> --hook; } >/dev/null 2>&1; exit 0`:
  silent and exit 0 always. It passes no `--msg`, so `status set --hook` sends `keepMsg: true`
  with each `session.setStatus` (routed background reports too), except for the UserPromptSubmit
  hook (`working`, told apart by the `hook_event_name` of the JSON on stdin), which sends none:
  a new prompt clears the message and the kept-aside one. `working` (PostToolUse) and `blocked` keep
  the message an agent set with `--msg` (the PostToolUse hook of the Bash call that set it would
  otherwise wipe it at once) or bring back the one a `blocked` reset put aside, `done` from
  another state (Stop) and `idle` (SessionEnd) clear it (the rule: "Status message" above). The
  hooks never write a message of their own. The shim is `$MINDAL_BIN/mindal` in a session, else
  `<dataDir>/bin/mindal`. The merge keeps every other setting and hook, recognizes Mindal's
  handlers by the end of the command it writes (`…/mindal' status set "$MINDAL_SESSION_ID"
  <state> --hook; } >/dev/null 2>&1; exit 0`), so a second run changes nothing, a handler with
  another shim path is replaced and the user's own `status set` hooks are kept; it writes
  atomically (at a symlink's target, so the symlink stays, also when the target does not exist
  yet; keeping the file's mode, `0600` for a new file), copies the original once to
  `settings.json.mindal-backup` (never over an existing file or through a symlink there), and refuses (exit 1,
  nothing written) a file that is not a JSON object or whose `hooks` it cannot merge.
- `settings.json` also gets `statusLine: {type: 'command', command: "{ [ -z \"$MINDAL_SESSION_ID\" ] || '<shim>' bar report; } >/dev/null 2>&1; exit 0"}`:
  Claude Code runs it after each answer with the status line JSON, and it feeds the session bar
  (see the data flow). It prints nothing (the status line stays empty), always exits 0, and runs
  in every Claude Code session on the machine; outside Mindal (`MINDAL_SESSION_ID` empty) the
  guard starts no CLI, like the hooks'. Mindal's status line is recognized by its whole command,
  for any shim path: the current form, the older `'<shim>' bar report >/dev/null 2>&1; exit 0`
  without the guard and PR #1's `usage report` (both rewritten), so a second run changes nothing and another shim
  path is rewritten (other keys of the object are kept). A status line of the user's own is kept
  (Claude Code runs one command): the result says `statusLine: 'kept'`, and the message gives a
  command to use as its `command` that keeps its output and feeds the bar, JSON-encoded as
  `settings.json` holds it
  (`input=$(cat); { [ -z "$MINDAL_SESSION_ID" ] || printf '%s' "$input" | '<shim>' bar report; } >/dev/null 2>&1; printf '%s' "$input" | { <the user's command>⏎}`:
  `bar report` only inside Mindal, so elsewhere the user's line does not wait for the CLI; a
  newline before `}`, so a command ending in a `#` comment or `&` still parses), or says it
  already feeds the bar when it runs this shim's `bar report` (a recipe naming another shim is
  given again for this one); only then does the message say sessions
  report their session bar.
- The SessionEnd hook's `status set <s> idle --hook` (for Codex also its Interrupt hook, Esc in a
  turn) also clears the session bar after the same nested-agent check. Every `--hook` reads the hook's JSON from stdin only when stdin is not a terminal,
  for at most 500 ms (then it uses what came in by then); `reason: "clear"` (`/clear`) keeps the
  bar, anything else (also empty, cut or invalid input) clears it, so a hand-run
  `status set idle --hook` never hangs.
- What a report does is in `src/core/reports.ts` (`reportStatus`, `reportBar`), which the core runs too, for the
  reports that were kept while Mindal was closed. Where `status set --hook` and `bar report` go (`src/core/report-target.ts`): the hook's JSON
  (read for every `--hook` state, same 500 ms bound, parsed once; Claude Code and Codex close
  stdin after it, so the read waits for nothing; its `hook_event_name` tells UserPromptSubmit's
  new turn) or the status line JSON gives `session_id`. A hook JSON with
  `"transcript_path": null` (`isEphemeralHook`: a Codex run without a transcript, i.e. Codex's
  ephemeral internal threads, such as memory consolidation, which send prompt and tool events
  but never `Stop`, and a user's `codex --ephemeral` / `codex exec --ephemeral` run) reports
  nothing for any state (`{skipped: true}`, no connection), so such a run shows no status at all. A
  background report (`CLAUDE_JOB_DIR`'s last part, lower case, is a valid job id —
  `isClaudeJobId`, the rule `backgroundClaudeJobs` uses — and equals the first 8 characters of
  `session_id`, lower case) skips the nested-agent guard and goes to every session `session.route
  {background, claudeSession, jobId}` returns (with `background: true` and `jobId` on the setStatus/setBar
  calls; a routed session that exited or closed meanwhile, `exited`/`not_found`, is skipped and
  the others still get the report); any other report with `CLAUDE_JOB_DIR` (a nested `claude` in a
  background session) goes nowhere without the guard; the rest pass the guard and go to the named
  session without `session.route`, their calls carrying the internal `runId: $MINDAL_RUN_ID` (the
  core drops them, `{skipped: true}`, for another run). No session → nothing, exit 0 (`{skipped: true}` / `{reported: false}`).
  `bar report` without `MINDAL_SESSION_ID` and without `CLAUDE_JOB_DIR` does nothing as before.
  Known limit (stated in the `status set` / `bar report` help too): the installed hook and status
  line commands start the CLI only when `MINDAL_SESSION_ID` is set (R7 keeps them unchanged), so a
  background supervisor started outside Mindal reports nothing, though the CLI would route a
  background report without `MINDAL_SESSION_ID`. The way out: `claude daemon stop`, then start the
  supervisor (`claude --bg`, `/bg`, `←`) from a Mindal session.
- `status set --hook` (`src/core/hook-guard.ts`) reads `ps -A -ww -o pid=,ppid=,comm=` (`args=` on
  Linux; the arguments and parser of `src/core/process-table.ts`) and walks from its parent up to the session's root process (whose parent is
  `MINDAL_APP_PID`). It does nothing and exits 0 with two or more separate agent runs (Claude
  Code or Codex) on the way (`countAgentRuns`: every agent process starts a run, except a `claude`
  directly under a `claude`, as `claude rc` starts its sessions, and the native `codex` directly
  under Codex's npm launcher `node …/codex.js`; Codex execs its command shell and sandbox
  wrappers, so a `claude` or `codex` it starts is its direct child and still a separate run; so
  `codex exec` run by Claude's Bash tool, or a `claude` run by Codex, leaves the outer agent's
  status alone), and when the walk reaches pid 1 without meeting
  `MINDAL_APP_PID` (tmux, screen or nohup started in a session, Codex's shared background
  app-server: outside Mindal). A process is `claude` by its executable (`claude`, the native
  `…/claude/versions/<v>`) or, for `node`/`bun`, by its script (`…/claude`,
  `@anthropic-ai/claude-code/cli.js`); it is Codex (`isCodexProcess`) by its executable's name
  `codex` (the npm/Homebrew `…/vendor/<triple>/…/codex`, the desktop app's
  `…/CodexCLI.app/Contents/MacOS/codex`; not `codex-linux-sandbox`) or, for `node`/`bun`, by its
  script (`…/codex`, `@openai/codex/bin/codex.js`); on macOS `args=` is read for a script when the
  chain has a runtime. An unreadable chain reports; Windows always reports (unverified).

**Codex integration.** `setup codex` (`src/cli/setup-codex.ts`, works without a running Mindal)
installs Mindal's status hooks into Codex's user hooks file `<codex home>/hooks.json`, where
`<codex home>` is `CODEX_HOME` (resolved against the current folder) or `<home>/.codex` (the
home as `setup claude` finds it: `USERPROFILE` on Windows, `HOME` elsewhere). Codex's hooks
(stable and on by default; verified against codex-cli 0.177.4) have the shape of Claude Code's
settings hooks, run each command through a POSIX shell as a child of the `codex` process with
its environment (so `MINDAL_SESSION_ID` of the session) and the hook's JSON on stdin:

- One synchronous command handler per event, in a group without a matcher: `UserPromptSubmit`,
  `PreToolUse`, `PostToolUse` → `working` (`PreToolUse` takes a session out of `blocked` after a
  denied approval); `PermissionRequest` → `blocked`; `Stop` → `done`; `Interrupt` (Esc in a
  turn, which no `Stop` follows) → `idle`; `SessionEnd` → `idle`. Timeout 10 s, 3 s for
  `Interrupt` (Codex's maximum for it). No `SessionStart` (its `compact` source fires in the
  middle of a turn). The command is `setup claude`'s (`hookCommand`): silent, always exit 0,
  starts nothing outside a Mindal session; `status set --hook` does the rest (the nested-agent
  guard, the `transcript_path: null` skip, the message rules).
- The merge (`mergeCodexHooks`) keeps every other key and hook where it is: Codex keys a hook's
  trust by its file, event, group index and handler index, so every Mindal handler of an event
  (recognized by its command as in `setup claude`; duplicates too) is rewritten in place when its
  shim, state or timeout differs, nothing is removed, and a missing one is appended as a group at
  the end of the event's list. Events
  Mindal does not install are left alone. A second run changes nothing. The file is written as
  `setup claude` writes `settings.json` (`writeTarget`: a symlink's target; the mode kept, `0600`
  for a new file; `atomicWrite`), the original copied once to `hooks.json.mindal-backup`; a
  file that is not a JSON object, or whose `hooks` is not an object or has an event that is not a
  list, stops it (exit 1, nothing written).
- Trust: Codex runs a new or changed hook only after the user trusts it in `/hooks` ("N hooks
  need review before they can run"); Codex keeps the trust in `config.toml` (`[hooks.state]`).
  Mindal never writes it: the message gives the step, with the number of Mindal hooks that were
  added or rewritten (all seven the first time, again after the shim path changes); Codex's own
  count covers every untrusted hook, the user's too, so the message does not quote it.
- `config.toml` is never written (Codex rewrites it itself) and `notify` is not used (one
  program for the whole config, only at the end of a turn); `config.toml` is read only to note
  inline hooks (`inlineHooks`, `hasInlineHooks`: a line scan for `[[hooks.<Event>]]`, an event
  key of a `[hooks]` table, a top-level `hooks.<Event> = …` or `hooks = { <Event> = … }`, bare
  or quoted CamelCase event names; the trust's `state` and other lowercase keys do not count), which make Codex warn that it loads hooks from both files:
  harmless. A shim that does not exist yet is noted as in `setup claude`. On Windows (the
  platform `setupCodex` is given, by default the process's) the message adds that Codex hooks
  there are not verified and use POSIX shell syntax.
- Limits: hooks that Codex runs in its shared background app-server run outside Mindal's process
  tree and report nothing (way out: `codex --no-daemon`, or `codex features disable
  daemon_auto_start` then `codex app-server daemon stop`); a run without a transcript
  (`--ephemeral`) shows no status; Codex's auto review (`--approve-for-me`) fires
  `PermissionRequest` too, so an auto-reviewed approval shows a short `blocked`; Windows is
  unverified (no `commandWindows`). No Codex session bar, sessions submenu or restore.

Sessions take `<s>` = an ID or a name with `--workspace W`. With `--json` a success prints the
result object (the items for `bar show`, `{reported}` for `bar report`, `{path, created}` for
`bar customize`, `{path, values, errors}` for `settings` and `settings set`, `{text}` for `read` and `skill show`, `{ok: true}` for
`write`/`press`, `{status}` or `{exitCode}` for `wait`, `{skipped: true}` for a
`status set --hook` the nested-agent guard or the `transcript_path: null` check skipped), an error prints
`{"error": {"code", "message"}}` on stdout; without it errors go to stderr as
`mindal: <message>` (usage errors add a pointer to `--help`). Error codes are the protocol's plus
`not_running`; exit codes: `invalid_params` 2, `not_found` and `ambiguous` 3, `not_running` 4,
everything else (`timeout`, `exited`, `busy`, `no_window`, `internal`, a lost connection) 1. A command's
`run` may give an exit code and a message for stderr (only without `--json`) of its own (`Output`), as `overlay open --block` does. `src/cli/client.ts` finds the socket (`MINDAL_SOCKET`, else `<dataDir>/socket-path`
with the data folder rule below; when nothing listens on `MINDAL_SOCKET`, e.g. a background
Claude session's environment from an earlier run, `connectDiscovered` tries the path in
`socket-path` once if it differs; a missing file, socket or a refused connection is
`not_running`) and sends numbered NDJSON requests over one connection; an answer to a pending
request that it cannot read fails that request as `internal`.

## Data folder

`MINDAL_DATA_DIR` if set (resolved to an absolute path against the current folder; main applies
it to Electron's `userData` before `ready`, and the CLI uses the same rule), else
Electron's `userData` (the CLI computes the same default without Electron: `<appData>/mindal`,
with `appData` = `~/Library/Application Support` on macOS, `%APPDATA%` on Windows,
`$XDG_CONFIG_HOME` or `~/.config` on Linux). Contents: `state.json`, `history/<sessionId>.snap`,
`bin/mindal` + `bin/mindal.cmd` (the shims: they set `MINDAL_DATA_DIR` to this folder and run
`out/cli/mindal.js` with `node` or Electron as Node, or `mindal-host keep` for a report; rewritten at start when they differ),
`shell-integration/` (the scripts, rewritten at startup when
they differ), `host/<hash>/mindal-host` (the copy that runs the sessions) and `hosts/<sessionId>.json`
(one per running process of a session or an overlay), `hosts/<sessionId>.reports/` and `hosts/background.reports/` (reports made
while Mindal was closed, until its next start), `mindal.sock` (in `/tmp` when the path is over 100 bytes; a named pipe on
Windows), `socket-path`, `settings.yaml` (the app settings: written with the defaults and comments
at the first start, then only by the user and `mindal settings set`), `themes/<name>.json` (the
user's terminal theme files, read when `terminal.theme` names one; never written by Mindal),
`bar.txt` (the session
bar's template, written by `mindal bar customize` and never by Mindal itself), and after a corrupted state
`state.json.corrupt-<timestamp>` and `history.corrupt-<timestamp>`. In the app the folder is Electron's `userData`, so Electron keeps
its own files there too.

## Persistence and restore

- `state.json` = `{version: 1, workspaces (with `splits`), sessions (without status, bar and split fields; with `restoreLine` and `claudeSession` when set), retiredIds, retiredSplitIds (when a split has ended), closed (the list of closed sessions, newest first, when it holds any), closedRuns (the processes of closed sessions that are not gone yet, `{<session ID>: <SessionBackend.runOf>}`, when there are some)}`, written
  atomically (`state.json.<pid>.tmp`, fsync, rename, fsync of the folder; files `0600`, folders
  `0700`) after every change except
  statuses, bars, viewers, overlays and titles (titles are written with the next other change), debounced 200 ms, and at once at startup,
  at the shutdown and when a workspace or session was made, closed or moved. `retiredIds` keeps closed IDs
  from being reused after a restart. It is never pruned (an agent may still hold a closed ID):
  it grows by about 14 bytes per closed workspace or session, some 0.5 MB after 36,000 closes,
  and with the 200 ms debounce a burst of changes (a `cd` per OSC 7 cwd update) writes at most
  five times a second.
- Loading checks the shape, the Model's rules (`ws_…`/`s_…` ID shapes, also for `retiredIds`,
  owners and parents; names not blank, single line, no control characters, not ID-like; session names unique per workspace;
  absolute cwds) and the cross-references (every session listed by its workspace and vice
  versa); unknown keys are ignored (a `usage` key written by an earlier build loads and is
  dropped). `parent` and `folded` are optional (a 0.1.1 file has neither: top-level, unfolded,
  `version` stays 1); so is a session's `shell` (a file without it: null, the session follows
  `terminal.shell`; else null, or a non-empty string on a shell session, kept trimmed); a parent that is not a session listed before the child in the same
  workspace is dropped (the session becomes top-level) without making the file corrupt, and each
  workspace's list is then put in pre-order; a folded session without children is loaded unfolded.
  `splits` and `retiredSplitIds` are optional too (a 0.2.0 file has neither); ended split IDs
  are kept apart from `retiredIds` so that 0.2.0, which refuses `sp_…` IDs there, still reads a
  newer file. Splits are checked leniently, never making the file corrupt: one that is not an
  object, has no `sp_…` ID or repeats an earlier one is dropped, sessions not listed in its
  workspace or already in an earlier split (or earlier in the same one) are dropped from it, a
  split left with fewer than 2 is dropped, and widths that are not one number above 0 per
  session become equal (then normalised). `closed` is optional and read leniently too: not an
  array gives an empty list; an entry with no sessions, a `by` other than `window`/`agent`,
  sessions that do not check as saved sessions, an ID that is live or listed twice, or a workspace
  that is not in the state is dropped; past 20 entries of a kind only the newest 20 load, and a
  listed ID missing from `retiredIds` is added there (an older Mindal ignores the key and never
  hands the IDs out). Of `closedRuns` what is not a session ID with a text is dropped. Invalid JSON or any other failed check counts as corrupted: the file is copied to
  `state.json.corrupt-<YYYYMMDD-HHmmss>` (local time; `-2`, `-3` if taken), the `history`
  folder is moved to `history.corrupt-<same suffix>` and the core starts like a first launch. A
  state with no workspaces is restored as it is (empty).
- History: `history/<id>.snap` = the history of the session's process (`Screen::history`: the
  normal screen without modes, because a restored shell must not inherit the old program's modes or
  alternate screen, with the cursor on the last row with text: a full-screen program such as Claude
  Code leaves it mid-screen, and the separator must not overwrite the rows below it), written atomically without blocking
  the event loop (own temp file `<id>.snap.<pid>-<n>.tmp` per write, fsync, rename) on shutdown,
  on demand and every 30 s for sessions with new output; deleted when the session closes (also
  when it closes while its snapshot is being written), unless the close is listed for a reopen:
  then it is written once more at the close (`SessionHost.close(id, {history: true})`: asked for
  before the kill, which waits at most 1 s for it, so without the exit line) and kept until the entry is reopened (the live
  session's snapshots take over the file) or dropped (past its kind's cap, or its workspace
  closed). The startup prune keeps the snapshots of live and listed closed sessions.
- Restore lines: each running session may hold the command line a restart types again
  (`Model.restoreLines`, `SavedSession.restoreLine = {line, cwd}`), and its Claude session id
  (`SavedSession.claudeSession`); both are only in `state.json`, never in the wire shape or
  events, and saved when they change (`onSavedChange`). A line is kept from its OSC 133 C (with
  the OSC 633 E line, when `restore.enabled` is true and `keptLine` keeps it for
  `restore.commands`, split with the quoting of the session's shell: `LineSyntax` `pwsh` for
  PowerShell, else `posix`; the settings are read at each start) to its end (the shell's D with the session's nonce; a D or A
  a program prints ends nothing; a D with 129, 137 or 143 keeps it until the next start:
  a logout or system shutdown signals the programs and Mindal at once; a stopped job's D, e.g.
  after Ctrl+Z, keeps it too, and `fg`, `%…`, `bg`, `jobs` leave it as it is); `setExited` and a close
  drop both. A line started while `restore.enabled` is false is not kept (its prompt and
  `VAR=value` words never reach `state.json`); a running `claude` line sets the Claude id either
  way, whatever `restore.commands` says.
  `Model.setSettings` with `restoreOff` clears every session's restore line (Claude ids stay):
  the core passes `restoreTurnedOff(text)` (`settings.ts`, through `readSettingsChoice`), true
  only when the file parses as YAML and its `restore` map holds `enabled` set to the boolean
  `false`; anything else (no file, an unreadable or broken file, no `restore` map, no `enabled`
  key, a misspelt key such as `enable`, a wrong value) keeps the lines (a typo forgets no line). `Model.isLoaded(id,
  'line' | 'claudeId')` says whether a session's value is still the one `Model.load` read (any
  `setRestoreLine` / `setClaudeSession` for it ends that, also one with the same value).
  Exiting
  Mindal does not end them: from the start of a shutdown that ends the programs no command start or end changes them,
  the shutdown saves the state before it kills the shells, and a killed session reports nothing.
  Loading checks them (`restoreLine` an object with a non-empty `line` and an absolute `cwd`,
  `claudeSession` a UUID; else the file is corrupt; absent in a 0.1.1 file). `Model.load` keeps
  them; `restoreLineOf(id)` and `claudeSessionOf(id)` read them.
- Typing the saved lines (startup): once the restored sessions have started, when
  `restore.enabled` is true, the lines of the shells restored now are taken with their Claude ids
  (`takeSavedLines`) and stay in the Model until the decision below; every other session's restore
  line and Claude id (restore off, exec sessions, exited sessions, shells without a line) are
  dropped before the state is saved. When `restore.enabled` is false but the file does not set
  `enabled: false` (`restoreTurnedOff` false), the restored shells' lines and ids
  stay as they are, not typed, for a later launch. A saved line is used once: one not typed (no id, no
  conversation file, its program no longer in `restore.commands`) is dropped at the decision and
  never comes back at a later launch, and so is the Claude id of a session whose line is not a
  `claude` resume line, so a new shell does not count as holding that Claude session. A quit,
  crash or kill before the decision (the login environment, the shell's first prompt) saves the
  taken lines as they were. Each taken line is decided and typed in the background
  (`typeSavedLines`; `Core.whenRestored()` settles when they are done): a `claude` line (not
  `claude attach`) as `claudeResumeLine(line, id)` only when a Claude id was saved and
  `<id>.jsonl` exists in
  `<claudeConfigDir>/projects/<folder of the line's cwd, as claudeProjectDir computes it>/`, or
  else in any `<claudeConfigDir>/projects/*/` (ids are UUIDs; a session Claude got no message in
  cannot be resumed), else nothing; a `claude attach` line and other programs' lines as they were
  typed. A restored shell's line waits for its first prompt mark (`HostedSession.writeLine` with
  `prompt`: `whenReady(timeoutMs, true)` counts only a settled OSC 133 A, never the quiet
  fallback, so a startup file that waits for input gets nothing typed; 60 s:
  `RESTORE_READY_TIMEOUT_MS`), then the text and Enter go as one host input task (no
  `agentInput`), also into a session an agent locked. `Core.typeLine(session, text, timeoutMs?)`
  does the same after the usual readiness. Nothing is typed or dropped once the shutdown has
  started (also when it starts during the wait), nothing is typed into a session closed or exited
  meanwhile (no error logged), nothing once the user turned `restore.enabled` off, nothing into a
  shell Mindal does not inject (`HostedSession.integrated` false, read once the session's shell
  has started (`whenSpawned`): it shows no prompt mark; the line and Claude id are dropped), nothing into a session where a command started since startup
  (the user ran one first; per-session `commandStarts`: the taken line and Claude id are
  dropped), nothing, the same way, into a session the user typed into from the window after its
  shell's first prompt mark (`HostedSession.typedAtPrompt`, set by the bridge's input with
  `typed`; not focus or binary mouse reports, nor query replies), and another failure (no prompt mark in time) is logged and drops the line and its
  Claude id (one attempt). Each drop removes a value only while `Model.isLoaded` says it is still
  the loaded one, so a line the user started again, or an id Claude reported, stays. The wait for
  the prompt mark comes before the line joins the session's input queue, so agent writes and
  key presses do not wait behind it. A typed line is dropped at once
  (its Claude id kept for a `claude` resume line), so a line the shell never runs is not typed
  again at the next launch; the typed line reports itself (OSC 633 E) and so becomes the
  session's restore line again, a `claude` resume line with the id it names, so it comes back
  after a second restart with no Claude report in between.
- Restore per session: a new process gets as its first text the snapshot, `ESC[0m`, then
  `\r\n── restarted · <YYYY-MM-DD HH:mm> ──\r\n` (local time). Shell sessions that were running
  get a new shell in their last cwd (home fallback), title cleared: their own `shell`, else
  `terminal.shell` of now (`default` resolved again). On Windows a process started
  after text was written to its terminal (this prelude, the missing-folder notice) gets ConPTY's
  `PSEUDOCONSOLE_INHERIT_CURSOR`: ConPTY would clear the screen; it asks for the cursor position,
  which the host answers. Exec sessions that were
  running and sessions that had exited get no process: `state: exited` (a running exec session's
  `exitCode` is null; an exited one keeps its code) and the line
  `Session exited: the app was restarted`. Owner and `userInput` are kept; statuses start `idle`.
  A restored shell's terminal (with the separator) is snapshotted again, so the history of
  several restarts accumulates. A session restored without a process is never snapshotted
  again: its snapshot stays the one from before it was restored, so each restart shows it with
  one separator and one `Session exited: the app was restarted` line.

## Build

- `electron-vite` builds main (`out/main/index.js`), preload (`out/preload/index.js`) and
  renderer (`out/renderer/`), all CommonJS for Node targets; dependencies stay external.
- `scripts/build-cli.mjs` (esbuild) bundles `src/cli/main.ts` → `out/cli/mindal.js` and
  `src/core/run-core.ts` → `out/core/run-core.js`; only `electron` stays external.
  `?raw` imports (the shell-integration scripts) are text in all builds: natively in Vite and
  vitest, through a small plugin in `build-cli.mjs`.
- `scripts/build-host.mjs` builds `mindal-host` (`host/`, Rust; plan in
  `docs/plans/2026-12-30-live-sessions.md`) into `out/host/`. On its first run it puts the static
  libghostty-vt into `host/vendor/ghostty-vt/`, downloaded with a SHA-256 kept in the script: the
  prebuilt library on macOS (universal) and Windows, the sources and their Zig packages on Linux,
  built there with the Zig 0.17.x on PATH. `source.txt` beside the library names what it was made
  from (the files and their checksums; the library's place in them, or the Zig version and the
  build options); when the script or the Zig on PATH says otherwise, it is made again. cargo comes
  from PATH or `~/.cargo/bin`, and is always told the target (`CARGO_BUILD_TARGET` changes nothing). macOS builds for
  the system that `rustc -vV` names, Linux for `x86_64-unknown-linux-musl`, a static binary that needs no glibc, Windows for
  `x86_64-pc-windows-msvc` with `rust-lld` and the C runtime linked in (`host/.cargo/config.toml`),
  because MSVC's `link.exe` rejects the library's object files. `--test` runs `cargo test` the
  same way (`npm run test:host`); `--check` (the integration tests' setup) also builds
  `screen-check`, which only tests use, into `host/target/`.
- The screen of `mindal-host` (`host/src/screen.rs`, `Screen`) must match the window's xterm.js.
  `parser.rs` splits the program's output by xterm.js's rules. libghostty-vt gets only the text and
  the sequences that xterm.js knows, some rewritten so that they do the same (a scroll up drops
  rows, erasing keeps a pending wrap, a restored cursor has none, each screen has its own scrolling
  region), and of the strings (OSC, DCS, APC) only hyperlinks; its grapheme mode is always on.
  `Screen::resize` drops the rows below the cursor and cuts the line under it as xterm.js does,
  before the library wraps the lines again. The plan's decisions list what still differs. `window.rs` follows the modes
  with xterm.js's semantics and answers the queries that xterm.js answers, with the same bytes;
  `colors.rs` holds the theme and what a program set over it. `Screen::write` returns the replies,
  the changes of bracketed paste and application cursor keys and the reported OSC (0, 2, 7, 133,
  633), each with its place in the output. `osc.rs` keeps the last title and folder and the marks
  since the last prompt, with the ends of the command line before it (at most 64 and 1 MiB). `Screen::window` gives output that brings an empty
  xterm.js to the same state: the colours, the normal screen with up to 10,000 lines above it, the
  alternate one, cursor, modes and an unfinished sequence; `history` the normal screen without
  modes, as `history/<id>.snap` holds it; `text` the lines of the active screen.
- The process itself: one `mindal-host` per session, started detached with the data folder, the
  session ID and a JSON request on stdin, holds the program and the screen and outlives Mindal.
  `host/PROTOCOL.md` is the contract: the request, the host file `<dataDir>/hosts/<id>.json`, the
  frames, their order, the limits, what happens without a client. `main.rs` starts it (lets go of
  the starter's files, on Windows of every handle that it inherited: Electron's own output is one, blocks SIGTERM/SIGINT/SIGHUP and waits for them); `session.rs` holds the one
  `State` (screen, program, client, note) under a lock that every thread takes only for short work,
  and no panic in it ends the process; `client.rs` the frames that wait for a client (4 MiB of
  OUTPUT, then RESYNC; 16 MiB of OSC and MODES, then a RESYNC that says how things are now). `send_frames`
  sends them, as many as fit into 256 KiB at once; `Progress` notes since when a client has taken nothing, and one
  that is over the 16 MiB then and took nothing for 5 seconds is let go. `Outgoing::wait` says how long the next one waits:
  output that keeps coming is collected for 16 ms (`PAUSE`), except in the first 4 ms after a quiet
  moment (a redraw in several pieces must not be seen half done), for 100 ms after an INPUT or a new
  size, and when a full piece or another frame is behind it. It is a wait on the condition `to_send`, without the
  lock, and output that joins a waiting piece wakes nobody. Clients are served one after the other, as they connected: one that goes,
  stops reading or is replaced is let go (`Stream::finish`: nothing more is written, and what has
  arrived is still read), so a last NOTE or END is never lost. `protocol.rs` holds the frames;
  `files.rs` atomic writes and private folders.
  `pty/` runs the program: `unix.rs` over `openpty` with the usual terminal settings (while small
  pieces come close together the reading thread rests for 50 µs after each, so that a program that
  prints line by line does not wake it for every line; `Rests`), `windows.rs`
  over ConPTY, with the quoting of command lines (Ctrl+C turned back on before the start). At a
  hangup on Windows the programs that a second `mindal-host --programs` tells, those of the console and jobs
  in a hidden console of their own, get 2 seconds. It is asked again every 250 ms and once more after the last was
  ended, until there is no new one: a program may start others while it is closed. Each is held open, and
  ended only when its creation time on that handle is the one that was told; the handles keep the numbers
  of those that have ended, so their children are still known. The console is gone by then, so its
  programs are told by the number of the process that served it (`console_of`: `NtQueryInformationProcess`,
  `ProcessConsoleHostProcess`), which the host holds open too. Windows keeps that number after a close, so
  one that is older than this server may have it from an earlier console: it counts only when the console
  lists it (`in_console`). `programs.rs` chooses them from a process table. At its end the host waits for the
  process that serves the console, and ends it after half a second (`Killer::finish`).
  On macOS and Linux `Killer` ends the program for a HANGUP with `kill`: `targets` names the groups that
  are certainly its own (the one in the foreground when a living process of it is in the program's session:
  `sessions_in` asks `proc_listpids` or `/proc`; its leader may have ended, as in a pipeline), and the lock of `Held` keeps the program from being waited for between that
  choice and the signals. After a hangup, a program that ended while its former foreground group goes on stays a zombie, so
  that the session's number stays its own. `mindal-host --end <pid> <ms since 1970>` (Windows) ends a process only when it was there at
  that time, and exits with 1 when it cannot tell; `--created <pid>…` prints when each that runs was made (for tests). `socket/` listens: a Unix socket or a named pipe that only the user can open.
- Mindal's side of `mindal-host` (`src/core/session-backend.ts`; `SessionHost` is its only user):
  - `HostBackend.start` copies the program into the data folder once per run of Mindal
    (`copyHostProgram`: `<dataDir>/host/<hash of the content>/`, written beside its place and
    renamed, checked when it is there), refuses a session that has a process, without touching an
    open connection to it (`connections`), starts the copy detached (`spawnHost`: the request on stdin,
    the host file's content on stdout, the reason of a failure on stderr; the host's own environment
    is Mindal's without `MINDAL_*`, `CLAUDECODE` and the like) and connects.
  - `find` lists the sessions with a host file and tidies up: unfinished host files, copies from
    which no process runs (the process table on macOS and Linux; Windows refuses to delete a
    running program). The copy that the shims named before this start stays until the next one: a
    shim that is just running may still call it (`hostProgramsOfShims`). It rejects when `<dataDir>/hosts` is there and cannot be read: programs may be
    running then. `connect(id)` gives the session's process, or why it cannot be used, or null
    when it is gone. A host is accepted only by its HELLO after the token. It counts as gone only
    when nobody is at its socket and its PID is free or belongs to a process that is no
    `mindal-host` of the session by its command line (on Windows: when its pipe is gone); only then are its files removed. One
    that is stopped, has lost its socket, speaks a newer protocol or has a broken file is
    `process: null` with a `reason`, and can be killed when it is certain which process it is.
  - A host is killed only as the process that had its PID when that was certainly the host's: when
    it answered, when `spawnHost` returned, or when it wrote its host file (the file's time). macOS
    and Linux compare the start time of `ps` (`ProcessTree` with `thereAt`), Windows runs
    `mindal-host --end`. Otherwise it rejects with `Cannot tell which process holds session <id>`.
  - `HostClient` reports events in the order of the frames and holds the next frame back until
    everything that waited for an answer has run (`hold`), so code after `await screen()` sees
    exactly the output that is in it. Nothing is reported before `listen`. Output is decoded across
    frames, and from the end of the last `screen()` on. An answer that does not come in 15 seconds
    rejects, a frame that makes no sense ends the connection.
  - `end` sends END and kills the host when its connection stays open for 10 seconds; when the
    connection was lost before, it connects again for that. `leave` disconnects when the host has
    taken everything. `kill` signals the program's tree (`ProcessTree`): at the connection one
    process table, shared by all sessions that connect within a second, shows which process is the
    host's child, and its start time tells it from a later one with its PID, also when the host is
    gone. Without a process table, and always on Windows, it sends HANGUP instead, for SIGKILL with
    `kill`: the host is the program's parent and knows it without a table.

### Packaging and releases

- electron-builder (`electron-builder.yml`, `npm run dist`) packs `out/` (without
  `out/host/`), `resources/` and the production `node_modules` into `app.asar`; output in `release/`. Targets: macOS arm64 `.dmg`
  (ad-hoc signature, no notarization), Windows x64 NSIS `.exe` (unsigned), Linux x64 `.AppImage`
  and `.deb`. `productName` `Mindal` names the bundle and files; the app name stays `mindal`
  (`package.json` has no `productName`), so the data folder is the same as from source.
- `mindal-host` is in the resources folder beside `app.asar` (`extraResources`; `hostProgram()`), a
  real file that can be copied and started; on macOS it is signed with the app. Beside it are the
  licence notices of what is built into it, `mindal-host-licenses.txt`, made with it by
  `scripts/host-notices.mjs`: from the crates that `cargo metadata` names for the target (without
  macros and build dependencies) and from `host/licenses/`; a missing one fails the build. No dependency has
  native code. Everything else is read from `app.asar`: the page (`out/renderer`), the
  icons (`resourcePath()`, `app.getAppPath()` is the asar) and the CLI: the shim runs
  `<app.asar>/out/cli/mindal.js` with the app's executable and `ELECTRON_RUN_AS_NODE=1`, whose
  Node reads asar. Electron fuses keep their defaults (RunAsNode on).
- No auto-update and no publishing from electron-builder. `.github/workflows/release.yml`
  builds on macOS, Windows and Ubuntu, runs the tests of the packaged app (`tests/packaged/`) on each
  and, for a tag `v<version>` that matches `package.json`, uploads the files to a draft GitHub
  Release with `gh release`. For the update tests it first packages the same sources as the next
  patch version (`scripts/dist-next.mjs`, `release/next/`), which is not uploaded.
- An update replaces the app while programs run in their hosts, which run from the copy in the data
  folder. On macOS and Linux the user replaces the files. The Windows installer ends every process
  whose program is in the installation folder, at once and without a question of Mindal's; where it
  cannot use PowerShell it closes the windows of `Mindal.exe` (which hides them) and ends it a second
  later. `mindal-host.exe` is neither there nor of that name.

## Testing layers

| Layer | Tool | Location | Covers now |
| --- | --- | --- | --- |
| Unit | vitest project `unit` | `tests/unit/` | overlays over a core with `FakeBackend` (`overlays.test.ts`: what opens, keeps and closes one, what stays as it was in the session under it, `block`, every quit, the start after a kill), the window bridge over a core with `FakeBackend` (snapshots and sequence numbers, batching, flow control, resync, input and the agent lock, resize, `workspace.new`, an overlay's terminal by its ID), the window's rules of an overlay, the renderer's state and output gate, sidebar navigation (next/previous, session by number, the next `blocked`/`done` session, when to mark the shown session seen), the user's commands (`user-commands.test.ts`: keys per OS, every mistake, edits of other settings that keep the list byte for byte), shortcut matching (accelerator parsing, letters and punctuation by the layout's character and by the physical key only for another script, a letter with Alt by the physical key on macOS, a key's one form, the keys Mindal takes against the menu, the per-OS shortcut table, the split keys and Alt+Left/Right taken off macOS only while a split is shown, which keys xterm.js lets through, the rename key, Shift+Enter's bytes from `keyInput`), `isAppCommand`, the app menu template per OS (no Ctrl+<letter> accelerator on Windows and Linux, role defaults included; an id on every item, F11 off macOS only; the View menu's zoom items), the zoom keys (`=`, `-`, `0` by physical key, Shift+= and the keypad's + and - as alternates), the page menu's description of the installed menu for `win32` and `linux` (`pageMenu`: menus, items, separators, labels, accelerators and enabled state in order, the macOS app menu (id `app`) dropped, path ids; Settings… after About on macOS and in File elsewhere, Edit's items staying roles, the macOS app menu skipped by id), `findMenuItem` and the `roleAction` table, the window frame per OS and `pageDrawsMenu` (`src/main/title-bar.ts`), the page menu's state (`menu-model.ts`: clicks, hover, keys, disabled items), the sidebar's context menu items and the popup's state (`context-menu.ts`: pointer, Up/Down, Home/End, Enter, Escape, disabled items and separators; the Split With submenu after Split Session, its items in the given order, disabled and skipped with none, a pick run from it and `splitWithPick`), the bar's and the OS window's title (`title.ts`), the bridge's `app.splitSession` (folder, sidebar place and parent, place in the split), `app.menu`, `app.runMenuItem` and `app.windowState`, the lifecycle rules (close behaviour per OS, tray icon and menu, the quit question, the crash-reload limit, the corrupted-state notice) and the bridge's notice, the app's page (`app-page.ts`: which frame URLs count as the app, `permissionGranted`), path quoting for dropped files (`drop.ts`), wheel movement into rows (`wheel.ts`), the sidebar's width rules (`sidebar-width.ts`: clamping, the saved value, the drag's width), the drop position of a dragged sidebar row (`drag-order.ts`: down, up, same place, last position, whole-group targets, another workspace's session, siblings only in a tree with `to` counting siblings), the session tree's rows (`tree.ts`: depths, fold arrows, hidden rows, a folded row's status, ancestors, descendants, `shownAs`), the activity line's text (`activity.ts`: nothing for `idle` or a blank message, whitespace runs as one space), the column pacing during a sidebar drag (`column-pacer.ts`: the first change at once, later ones held to one per 100 ms with one refit scheduled, a refit at once at the drag's end), which input flashes the lock line, CLI parsing, help, exit codes, output formatting and socket discovery, socket paths, `session.wait` semantics, CLI shim content, IDs, Model (incl. export/load, the bar's memo and the session tree: children after their parent's block, `top`, sibling moves with the block, children moved up on close, a subtree closed with `withHelpers` (deepest and last rows first, the session last, a folded parent unfolded, a non-boolean refused), `descendants`, fold, `treeOrder`), splits (`split-model.test.ts`: `splitOf` making and growing a split with equal widths, `splitOf` alone placing the session as the window does (a top-level session's right after its block and owned by the user, a child's under that child's parent right after the child's block, owned by that parent and locked; the `owner` param ignored), `splitOf` with `parent` or `top` placed and owned as those say, `after`'s parent and place, foreign and unknown sessions refused, `unsplitSession` and closing with proportional widths and a split of one ended, a subtree close ending a split of its sessions and keeping a mixed split's other panes, `resizeSplit`, the events of each change, export and load, and over `startCore` the dispatch of `session.create {splitOf, after}`, `split.resize`, `session.unsplit` and splits kept across a restart), Protocol, persistence (atomic writes, debounce, validation, corrupt files, snapshots, a 0.1.1 file without `parent`/`folded`, bad parents dropped and the order re-sorted, a 0.2.0 file without splits, splits saved and read back, bad splits dropped and bad widths made equal), the window's splits (`split-layout.test.ts`: `splitOf` and `panesFor` (the selected session's split left to right with sizes summing to 1, a session in none alone, unknown panes left out and fewer than 2 known shown alone, bad sizes made equal), `stepPane` (next and previous, wrapping, nothing without a split), `paneAfterClose` (the right neighbour, else the left, panes already gone skipped), `dragSizes` (only the two panes beside the divider, the minimum width and its cap at half the width per pane, a pane below the minimum not pushed up, the pointer's total movement from the sizes at the press, a bad divider or width changing nothing), `splitNumbers` (each split's number in its workspace, a session named twice keeping its first), `joinCandidates` (the workspace's other sessions in sidebar order without the session's split, none when alone or all in its split) and `menuJoin` (the picked session joins the row's split or a new one; a lone row session joins the picked session's split); `renderer-state.test.ts`: splits from `app.state` and `workspace.updated`, a pane the window does not know yet left out, a closed selected pane's selection going to its neighbour pane (also under a folded session), an unselected closed pane keeping the selection, a closed workspace with a split leaving the selection in another workspace, the selection after a subtree close (a Model's events fed in) on a session outside the subtree), run-core arguments, shell selection and exec plans (`shell.test.ts`: `resolveShellChoice` per OS over fake lookups, every named choice, Git Bash's candidates in order, the `-l` rule, quoted and whole-value paths, the login PATH before the app's, the null cases, the override for `default`), shell-integration injection and install (Git Bash's forward-slash rcfile, WSL's `bash.exe` not injected), `parseOsc7`'s Windows drive mappings, the per-session shell over a `FakeBackend` (`core-shell.test.ts`: `terminal.shell` and the override for `default`, the not-found notice, a setting changed while a session runs keeping its kind and line syntax, `session.create`'s shell errors and split inheritance, a bare name waiting for the login environment, a restored session's Claude line typed after such a wait, the closed lines' quoting per closed session, restart and reopen of following and own shells; `session-host.test.ts`: `shellFor` per session, the notice, the async start, `whenSpawned`, kind and integration per session), keys, session environments, `setup claude` (merge, idempotence, backup, errors), `setup codex` (`setup-codex.test.ts`: `codexHome`; `mergeCodexHooks` keeping other keys and the user's handlers at their indexes, rewriting another shim's or state's handler and its duplicates in place with every index kept, the `review` count, idempotent, bad shapes; `hasInlineHooks` for each TOML form and the trust's `state` alone; `setupCodex` on a temp `CODEX_HOME`: the new file and its mode, the backup once, a symlink kept, invalid JSON writing nothing, `config.toml` unchanged and its inline-hooks note, the trust step) and the nested-agent guard over process tables (`isCodexProcess` for the native binary, the desktop app's CLI and the npm launcher, `codex-linux-sandbox` not; claude and codex runs counted together, the npm launcher with its binary as one run), SessionHost with a `FakeBackend` (incl. readiness, write, press, `writeLine` as one task and cancelled during its wait), terminal query replies (`terminal-queries.ts`: a terminal with `swallowQueries` answers none and still takes the colours that a program sets; the xterm.js that `mindal-host` is compared with, `tests/xterm-colors.ts`, answers each once, from the active theme also after it changed), terminal themes (`terminal-theme.test.ts`: the built-in themes, `themeColor`, `relativeLuminance`, `parseThemeFile` with the base its background picks or it names, unknown keys, wrong colours and a wrong base naming the base, and no JSON object; `core-theme.test.ts` over a `FakeBackend`: OSC 11 answered from the built-in and file themes, a theme file followed when it changes, made later (its folder too, waiting for the settings read the folder causes), in a `themes/` folder removed and made again, as a symbolic link into another folder (an edit of the target), or named anew, a broken file giving `dark` and the problem), session bars (`bar.test.ts`: items checked and normalized (a spacer's extra keys dropped, a meter's `style` kept, left out when absent or unknown), meter and countdown text, spacers in `barText` (between items, runs, the ends, next to hidden items), `barShown` and `nextBarChange` ignoring them; `bar-template.test.ts`: the default template per plan (a leading spacer, the model and its effort, the model alone without effort), every block (`{effort}`'s five levels, an unknown one, none), the settings `meters`, `meter width` and `meter style` (`text` the items of today without `style`, `graphic` on every meter incl. the estimates and the context, a wrong value and a second line red), level colours in both modes, the reset estimate (ahead, passed, without a reset time), the limits given, colours (names and hex), dropped parts, spacers (part boundaries, trimmed text next to them, leading, trailing and neighbouring spacers kept, `{spacer|red}` a mistake), the space a block without data takes, escapes, mistakes as red items, `withBarErrors` cutting past a spacer; `cli.test.ts`: `reportedBarItems` and `reportedLimits` with the previous report's windows (kept until the old reset, the estimate after, ignored by an API-key line and when malformed); `bar-template-file.test.ts`: `bar.txt` or the default (an error before the default's leading spacer without a `│`), `customizeBar`; `claude-plan.test.ts`: plan detection; `skill-bar.test.ts`: the skill's session bar section against the code; `skill-status.test.ts`: the skill's Statuses section (its commands parse, `session list`'s STATUS text, both setup commands) and its Codex lines (`codex "<task>"`, the wait, the trust step, when to stop waiting); `skill-split.test.ts`: the skill's Splits section (its commands parse, the options `--split-of` works with parse with it, the split fields, the placement, owner and close-by-ID statements, the join statements (only when the user wants it, leaving an old split, place, parent, owner and lock kept), the session commands it names; the ownership and tree rules' split-helper exception; `--with-helpers` in the ownership rule); `skill-shell.test.ts`: the skill's `--shell` paragraph (its command parses, every shell choice, the `shell` field, the error, not with `--exec`, the split rule, WSL); `cli.test.ts`: `session new --shell` sent as `shell`, with `--exec` or empty a usage error before connecting, the help listing the shell choices), app settings (`settings.test.ts`: the table and the default file, `parseSettings` with each kind of problem, reading and creating the file, `setSettingInText` keeping comments, the comment column and unknown keys and refusing bad keys, values, broken YAML and non-map sections, the Model's `settings.changed`, the terminal theme from `terminal.theme` and `themes/<name>.json` (missing, broken, unknown keys), the window's CSS variables and `TerminalZoom`, `writeSetting` (comments and unknown keys kept, through a symbolic link, no file, a wrong value or an unparsable file leaving the file), `settingsProblems` for each kind of problem, `themeNames`, the whole-number limits; `bridge.test.ts`: `app.state`'s settings and `settings.changed` after a write to `settings.yaml`, `app.settings`, `app.setSetting`'s writes and refusals, `app.openSettingsFile` and its fallback, `app.openSettings`); the settings page's form (`settings-form.test.ts`: every `SETTINGS` key has exactly one field, the text per kind (`#fff` → `#ffffff` for the picker, lists), the problems by key, the theme choices with a missing file, which refusals are about the file and when they go (`fileRefusal`, `refusalOutdated`: broken YAML, a root or a section that is not a map, not a value shared through a YAML anchor), what Enter or leaving a field writes (`confirmWrite`: nothing while its `change` is coming or its text is being written)); the resume menu (`claude-sessions.test.ts`: `claudeProjectDir`, `parseClaudeSession`'s title priority, first-message rules and 60-character cut, `listClaudeSessions` with order, the 200-row limit, the 500-file cap, broken, empty, unreadable and non-UUID files, a missing folder and the cache; a grown file read only from the old end (counted bytes) with the rows of a fresh read, a half-written last line, a multi-byte character across a chunk and across two reads, CRLF lines, a shrunk, a replaced (other inode) and a rewritten-in-place file read in full; `model.test.ts`: the Claude id kept, ignored when not a UUID, surviving `bar clear`/`bar set`, dropped on close and exit; `bridge-claude.test.ts`: `app.claudeSessions` (and its test gate, `fileGate`), `app.newClaude` and every branch of `app.resumeClaude` over a `FakeBackend` (open or not, workspace, idle session with the per-shell line clearing, running program, exited, locked, uppercase id, bad id, target closed meanwhile, typing errors logged); `context-menu.test.ts`: `ago`, `claudeSubmenu` (with `Loading…`), `PopupModel`'s submenu keys and state, `setSubmenuItems`, `fillClaudeSubmenu` (rows, none, a failure, a menu closed meanwhile); `menu-model.test.ts`: the title bar's keys unchanged with a submenu member; the background routing: `process-table.test.ts` (macOS/Linux `ps` and Windows PowerShell output, the cache, the shared read and shared fresh reads), `claude-attach.test.ts` (`parseClaudeAttach` for the native binary, the versions path, `node`/`bun` scripts, Windows quoting, options before `attach`, prompts with several words after `attach`; `refMatches`' prefix rules; `attachedSessions`), `report-target.test.ts` (the background check, the guard skipped for it, a nested claude with `CLAUDE_JOB_DIR` dropped without the guard, `MINDAL_RUN_ID` passed on as `runId` without `session.route`), `claude-sessions.test.ts` (`backgroundClaudeJobs`, the 500 newest files by mtime), `process-tree.test.ts` (`cachedReader`, the program in front of a shell, who gets a signal), `bridge-claude.test.ts` (a background session open where its attach client runs, else `claude attach <jobId>` typed), `cli.test.ts` (the `socket-path` fallback for a dead `MINDAL_SOCKET`), `session-select.test.ts` (`session.select` hands the resolved session to `onSelect`, by ID or name; `not_found` without calling it; `Mindal has no window` without it), `attention.test.ts` (`lookedAt`, `shouldNotify` per status change, listed status and view, `badgeCount`, `badgeText`, the notification's title, body and `silent`; `AttentionWatch`: one notification per change, none for a session looked at, notifications kept until released, outdated or closed, the badge set when its number changes and after a settings change), `bridge.test.ts` (`app.viewState` and `app.badgeImage` checked and passed on; `app.viewerFrame`: a file viewer's `mindal-view://<token>/<the file's absolute path>`, a URL viewer's target, null without one), `viewer-protocol.test.ts` (the scheme's privileges; `viewerNavigationAllowed`: the scheme, `about:blank`, an open URL viewer's origin and no other, nested frames; `opensExternally` with and without recent input, web URLs only; `ExternalOpens`: one open per input, only for the viewer frame the input went to; `FrameFocusWatch` over fake timers: a move into a viewer frame reported once, none to the app page, without a move or too late; `shortcutForInput` per OS, the pane keys with a split shown, copy, paste, reload, developer tools and quit not matched, key downs only; `ViewerFrameSessions`: the session of a frame's first name, a later rename ignored, gone frames forgotten; `viewerFramesOf` and `failedViewerSessions`: a frame by its token or its session, a failure only to its frame's session on that viewer's origin; `viewerMessage`), the viewer's content (`viewer.test.ts`: `viewerKind`; `viewerScope` and `scopedPath` on POSIX and Windows paths, symbolic links out of the scope, the root/home rule as given and resolved; `viewerFileUrl`, `viewerUrlToken`, `sameViewerPage`; `viewerResponse`: types, text by extension or content, helper pages and their statuses (403, 404, 415), encodings, streams and `Range`, the markdown size limit, the headers and the CSP with and without `js`; `markdown.test.ts`: raw HTML as text, tables, strikethrough, code and pictures, no linkify, `javascript:` links dropped, `diff` line classes, the theme's colours), the Model's viewer (`model-viewer.test.ts`: open, same-target bump, replace, exited sessions, `closeViewer` without a viewer, `bumpViewer`, gone with its session and its helpers, not saved, not in the reopen record), the core's (`core-viewer.test.ts`: `view.open`'s checks and normalized targets, `view.close`, tokens and frame URLs, the home-folder scope, unknown and closed tokens answering 404, a token kept for the same target, `viewerPath`, `viewerSession`, `openViewers`, the watcher's bumps after a write, a rename over, a delete and a re-create, none for another file, stopped with the viewer or its session, a theme change rendering markdown anew without a bump), the window's (`renderer-viewer.test.ts`: `viewerLabel`, `opensInBrowser`, `frameSandbox`, `viewerChange`, `revisionUrl`, `failureText`, `failureBelongs`), the scroll kept over a reload (`viewer-scroll.test.ts`: `FrameScroll` over a fake debugger, in an isolated world, attached only meanwhile, one step at a time, never throwing; `reloadKeepingScroll`), the bridge's `app.reloadViewer`, `app.openViewer` and `app.splitShown`, and its reload of the file viewers' frames on a new theme (`bridge.test.ts`), `view open`'s argument checks before connecting (`cli.test.ts`) and the skill's viewer section (`skill-viewer.test.ts`: its commands parse with targets the viewer shows, the kinds, fields, exit codes, scope and Close Session keys) and the installed skill's description naming the viewer (`setup-claude.test.ts`), `restore.test.ts` (`programOf`, `isChained`, `keptLine`, `claudeLineId`, `claudeResumeLine`, `isClaudeAttachLine`, command substitutions, PowerShell lines), `core-restore.test.ts` (the restore line and Claude id kept, saved and cleared over a `FakeBackend`; no line saved with restore off; a PowerShell session's quoting), `restore-typing.test.ts` (a restart over a `FakeBackend`: the resume line typed with a reported id that has a conversation file, again after a second restart from the line's own `--resume`, nothing without an id, without the file, after the user exited the program or with restore off (also once it is turned on later), `claude attach` and another listed program typed as they were, a locked session typed into, the taken line and Claude id kept in `state.json` until the decision, a quit before the restored shell's first prompt typing nothing and keeping them for the next launch, nothing typed or logged for a session closed before its prompt, a program removed from `restore.commands` not typed and dropped, nothing typed into a shell where the user started a command first, a failed typing keeping the line and dropping its Claude id, the lines of an exec session and an exited shell dropped and not typed; `Core.typeLine` leaving a blocked status); the list of closed sessions (`model-reopen.test.ts`: entries, kinds and caps, placement, moved-back helpers, events; `persistence.test.ts`: `closed` round-trip and lenient loading; `core-history.test.ts`: a process that does not answer holds up no other session's history, reopen or the shutdown's writes; `command-marks.test.ts`: what is new in the marks of a process after a lost connection; `core-reopen.test.ts` over a `FakeBackend`: the history written at the close without the exit line and shown on reopen above the `── reopened ·` separator, reopens one at a time, a with-helpers close back whole, dropped entries' snapshots deleted, the Claude resume line typed with `restore.enabled` false and no prompt saved, nothing typed without the conversation file, for other lines or after the user ran a command, `claude attach` typed as it was, a reopen after a restart; `session-host.test.ts`: `close(id, {history: true})`; `bridge.test.ts`: the window's closes recorded as `window` (Close, Close Only This Session, Close All), the agent method's as `agent`, `app.reopenSession` bringing back the newest window close or null; `shortcuts.test.ts` / `menu.test.ts`: Reopen Closed Session's keys and File menu place); `char-width.test.ts`: `useCharWidths` in a headless xterm.js (emoji sequences in one cell of 2 columns, a wrap at the last column, a byte order mark, a resize); `session-host.test.ts`: a history with emoji restored to the same rows, one saved with the earlier widths keeping its text; sessions that outlive Mindal: `core-adopt.test.ts` (one core after the other on the same `FakeBackend`: sessions taken on as they were or restored, lines that wait to be typed, a quit with Stop that was cut short, processes that the state does not know), `core-kept-reports.test.ts` (what the start makes of kept reports), `session-note.test.ts` (the recorded notes read by this version), `host-protocol.test.ts` (the frames as bytes), `shell-jobs.test.ts` (what a quit would lose), `running-programs.test.ts` (what a close would stop, run ids), `core-watch.test.ts` (a settings change that `fs.watch` does not tell), `fake-backend.test.ts` |
| Integration | vitest project `integration` (global setup bundles `out/cli/mindal.js` and `out/core/run-core.js` and builds `out/host/mindal-host` and `host/target/screen-check`) | `tests/integration/`, `tests/scenario/` | overlays with real programs on every OS (`overlays.test.ts`: codes, a missing program, folder and environment, `block` over the socket, an agent's reports from inside, quits, a killed run-core; the same through the bundled CLI: output, `--json` and exit codes of `overlay open` and `close`, also closed, quit, killed and interrupted during `--block`); SessionHost with the real `mindal-host` and a clean bash; shell integration, readiness, write and press with a clean and a login bash, zsh with a temp ZDOTDIR/HOME and the real login `$SHELL`; under a fake `cygpath` the bash script putting the MSYS form of a Windows `MINDAL_BIN` first on PATH; `terminal.shell` against real shells (`shell-choice.test.ts`: a zsh path with prompt marks and the OSC 7 folder, a clean bash with arguments that keep the integration, `/bin/sh` not injected (input after the quiet period, a normal exit), a missing path giving the default shell and the notice, fish only when installed); login-env capture with a temp HOME; the core (first launch, dispatch, restore after a restart, the separator below output a program left the cursor above, corrupt state, snapshots) and the bundled `run-core`; the API server over a real socket (requests, errors, events, waits, timeouts, mode `0600`, stale/live sockets, long-path fallback, requests before serving, half-closed and departed clients, subscription replacement, the 16 MiB drop, shutdown with requests in flight, `session.create {splitOf, owner}` placed as the window splits that session and owned by its parent or the user whatever `owner` says) and the shim; the bundled CLI against the bundled run-core (every command, a session tree from the calling session, `--parent`, `--top`, sibling moves and `session.fold`, `session close --with-helpers` closing a subtree (a session without helpers alone; without it the children move up), `session reopen` (same ID, name and folder, the old output, the `── reopened ·` separator and a new prompt, `--json`, a helper's ID bringing back a with-helpers close, the errors, after a run-core restart, a fake `claude` resumed with `--resume <id>` with `restore.enabled` false), `--split-of` (by ID and name, with `--exec`, `--cwd`, `--top`, `--parent`; another workspace's session exit 2; on a child: under the child's parent right after its block, owned by that parent and locked, the same from inside the child and from outside any session) and `session unsplit` down to a split's end, `session join` (a new split, by name into a split right after the target with equal widths, leaving an old split that ends, a no-op join, rows, parents, owners and locks unchanged; `--split-of` missing or empty exit 2 before connecting, the same session and another workspace's session exit 2, an unknown one 3), `session new --shell` (`/bin/sh` running as `$0` with `shell` in `--json` and `session list --json`, a `--split-of` session getting it, `--shell` winning over the split's, a missing path or name exit 2 `Shell not found` with no session made, `--exec` with `--shell` exit 2), `session select` failing with exit 1 without a window, plain and `--json` output (`bar set` with a spacer, `bar show` printing it as two spaces, a bar of spacers alone `(empty)`; a graphic meter printed as `▰▱` with its `style` kept in `--json`, `"style": "round"` dropped: a text meter), exit codes 1–4, `MINDAL_SOCKET` and data-folder discovery, `setup claude` into a temp config folder, `setup codex` into a temp `CODEX_HOME` (text, `--json`, exit 1 for invalid JSON); run-core writing the default `settings.yaml` and sending `settings.changed` to a subscriber after `settings set` and a hand edit; `settings` and `settings set` without Mindal: plain and `--json` output, refusals that write nothing, a file that does not parse left as it is, a missing or broken theme file named); the Claude Code hook commands (silent and exit 0 without a session ID, without Mindal and for a closed session; a fake nested `claude` leaves the status alone; after a plain `status set working --msg` the `working` and `blocked` hooks keep the message, the `done` and `idle` hooks clear it, and after `session.markSeen` of a blocked session a `working` hook brings it back; the `working` hook fed UserPromptSubmit's JSON clears the message and the kept-aside one, fed PostToolUse's keeps it); the status line command and the SessionEnd hook with `claudeEnv()` (`bar-report.test.ts`: a Max `.claude.json` with limits (the default line with the reset times in a fixed `TZ`, a leading spacer, `Opus ◕ high` from `effort.level`; without `effort` the model alone), a reset already passed drawn as the estimate, a report without `five_hour` keeping the previous report's 5h part (until a report has it again or the bar is cleared), `meters: left` and `meter width: 6` in `bar.txt` and a wrong setting as a red item, the default meters without `style` and `meter style: graphic` in `bar.txt` giving `style: 'graphic'` (still `▰▱` in `bar show`), an API key's cost, a changed-format `.claude.json`, no session ID (the guard starts no CLI, also in the note's command), silent and exit 0 without Mindal, for input that is not JSON and for a closed session, the note's command for a status line of the user's own, an edited `bar.txt` after `bar customize` with an unknown block, SessionEnd clearing with any input but `reason: "clear"` and without waiting for input that never ends, keeping the bar for `reason: "clear"` on a stdin left open, a fake nested `claude` changing nothing); the Codex hook commands (`codex-hooks.test.ts`: read back from the `hooks.json` `setupCodex` wrote under a temp `CODEX_HOME`, run as Codex runs them, `/bin/sh -c` under a fake `codex` with Codex's hook JSON: each event's status, silent and exit 0 also without a session ID and without Mindal, `transcript_path: null` changing nothing, a codex under a fake `claude` and a claude under a fake `codex` (through a shell) changing nothing); `status-hook.test.ts` (`status set --hook` in process, outside the background supervisor, with the real process table for the nested-agent guard: a `transcript_path: null` JSON reports nothing for any state, one with a transcript path or no JSON reports to the session named with its run id); the scenario (`tests/scenario/`): a fake agent in a session creates a workspace and a session, starts a fake agent script there, waits for its `done`, reads its output, and its next `write` clears the old `done`; a locked session no window shows answers cursor position, DA1 and OSC 11 queries; `bar-report.test.ts` also checks that `bar report` hands the status line's `session_id` to the Model and that neither the CLI help nor `skill.md` mentions it; `session-route.test.ts` (`session.route` over run-core: refused without `background: true`, background routing to a fake `claude attach` client by job id, UUID and prefix until it ends) and `background-report.test.ts` (`status set --hook` / `bar report` as Claude Code runs them: a stale run id changes nothing, background reports reach only the attached sessions, a nested claude in a background session is not routed, the reset to `idle` with an empty bar when the attach client ends and a late routed report dropped); `cli.test.ts`: `session list` with a dead `MINDAL_SOCKET` and the data folder's `socket-path`; `process-table.test.ts` (the real process table of this OS: this process, its parent and command line); `cli.test.ts`: `view open` / `view close` against run-core (markdown by a relative path, HTML, a URL, the same target again, `--json` without a token, `session list --json`'s `viewer`, exit 2 for a missing file, a `.txt` file, an `ftp://` URL and `--js` with markdown, exit 3 for an unknown session, `view close` without a viewer); `host-process.test.ts` (the real `mindal-host` over its socket, `tests/host-process.ts`: arguments, folder, environment, input, Ctrl+C, resize, OSC and modes in their place, colour queries, the exit code, a program that cannot start, a host without a program; a screen taken in the middle of the output and continued, a history over the output limit, a client that stops reading; reconnects with the kept facts, an exit without a client, the history written without one, SIGTERM; the token, the access rights, the long-path fallback, frames that make no sense; the starter killed, nothing left after END and HANGUP); `char-width.test.ts` (`char-width.ts` beside libghostty-vt through `screen-check`: every character alone, after and before one of each kind, the cursor after each in both terminals; flags, keycaps, skin tones, families, variation selectors and scripts at every column, cut anywhere, after a resize); `session-backend.test.ts` (`HostBackend` with real hosts, and one list of tests for it and `FakeBackend`), `host-client.test.ts` (hosts that are newer, older, silent or broken), `host-programs.test.ts` (Windows: which processes are a session's), `host-build.test.ts` (the build script, the licence notices), `live-sessions.test.ts` (a run-core killed or given a signal, and the next one that takes its sessions on), `kept-reports.test.ts` (the shims and installed hooks while Mindal is closed), `quit.test.ts` (what counts as running, Stop and Leave Running by PID) |
| Host | `cargo test` (`npm run test:host`) | `host/tests/`, in `host/src/` | the frames that wait for a client and their limits; the quoting of Windows command lines; a restored screen: the whole history in order, the normal screen kept under the alternate one, output cut at any byte (also inside an escape sequence or a UTF-8 character) and continued; emoji of several characters in two cells; the text and the history given; the program's colours; the changes of the input modes; the reported OSC in pieces of any size with each terminator, cancelled and too long ones; a sequence without an end; a resize in the middle of a character and one to nothing; the kept facts and their limits. The comparison with xterm.js is an integration test (`host-screen.test.ts`): the replies over a list of queries, states and themes, the recordings of `host/check/recordings/` cut at many places and resized, given back and continued, and a list of single outputs (erasing and scrolling with a wrap pending, saved cursors, protected characters, sequences that libghostty-vt takes otherwise) |
| Real Claude | vitest project `real-claude` (`npm run test:real-claude`; skipped unless `MINDAL_REAL_CLAUDE=1`, not in `npm test`, which names `--project unit --project integration`) | `tests/real-claude/` | `background.test.ts`, against the real `claude` with the real login, config and `HOME` (the one exception to the isolation rules; still no inherited `MINDAL_*`, `CLAUDECODE`, `CLAUDE_CODE_*`, `CLAUDE_JOB_DIR`, `CLAUDE_CONFIG_DIR`): run-core; session A trusts the temp folder (Claude's trust prompt in its terminal, written to `~/.claude.json`) and starts the supervisor with `claude --bg --model haiku --settings <temp json>` (its own hooks and status line naming this core's shim; `settings.json` is never edited); the core restarts on the same data folder; session B runs `claude attach <jobId>` and sends a prompt; B gets `working`, then `done` and a non-empty bar, A gets no `session.status` or `session.bar` event. Skipped off macOS/Linux and while a supervisor runs (`claude daemon status`). Cleanup: `claude stop` of its sessions; the supervisor it started exits by itself, else `claude daemon stop --any` only when `claude agents --json` lists no other background session. Passed on macOS with Claude Code 2.1.341 |
| E2E | Playwright `_electron` (`MINDAL_DATA_DIR` temp, `CODEX_HOME` = `<dataDir>/codex` for the app and the test's CLI runs, `HOME` = `<dataDir>/home` with `SHELL=/bin/bash`, `MINDAL_TEST_SHELL` = a clean bash; on Windows `USERPROFILE` = the temp home too and `pwsh -NoLogo -NoProfile`, prompts matched per shell) | `tests/e2e/` | the app launches with a temp data folder; overlays in the window (`overlay.spec.ts`: the keyboard, the size of what is covered, the end and the wait for a key, Close Session with a viewer under it, a split, a lock, a reload); the user's commands (`commands.spec.ts`: by key and by both menus, once per press, held, from a viewer's page and over an overlay, without a selected session, the menu and the keys after a change of the file, mistakes); first launch with the default workspace and its shell selected, typing `echo hi`; Shift+Enter delivers `ESC CR` and Enter `CR` to a raw-mode `cat -v`; heavy output reaches the window complete and in order; a session created by the CLI from inside a session appears in the sidebar; rename and close of sessions and workspaces; new session and new workspace (stubbed folder picker); a second launch on the same data folder exits; the wheel over a program that tracks the mouse sends one SGR wheel report per two rows scrolled (a large event several, small steps added up, up and down); a locked agent session shows the lock line below its terminal (not over it), drops a letter, Enter unlocks it without being sent, then typing works; Shift+Enter in a locked session flashes the lock line, keeps it locked and reaches no program; status indicators and the reset on opening; the jump, next/previous, number, new and close shortcuts; renaming from the focused sidebar; closing the window keeps the app and its sessions running (the CLI answers, the session runs commands) and the dock / a second launch shows it again; the quit question (`quit.spec.ts`, the native dialog replaced in main): its text, shown on the window also when that is closed, a second quit while it is open, Cancel, Leave Running (the programs go on with their output, idle shells too), Stop (no process left by PID, a background job included, the sessions restored), none with idle shells only, the menu's Quit, a page that hangs, a signal while it stands; a `SIGTERM` quits without the question and saves; closing a full-screen window (macOS) leaves full screen and hides it; quit and relaunch restores workspaces, sessions, output, the separator, a working new shell, an exec session exited by the restart and a kept lock; a crashed renderer reloads with the same running sessions and their output (driven from main: Playwright's page stays crashed); a corrupted state starts with the default workspace and the dismissable notice; a reloaded window shows its sessions' output again and new output after it; a file dropped on the terminal types its quoted path (a file input gives a disk-backed `File`), and a navigation the page starts is cancelled (the app page and its output stay); a Claude Code hook command (`status set --hook`) run inside an app session sets that session's status; a shown session gets exactly one reply per terminal query, locked or not; the title bar (`title-bar.spec.ts`): the window frame (off macOS `navigator.windowControlsOverlay` with the bar's height and no native menu bar after launch, a lone Alt and F10; on macOS the centred traffic lights), the title and the window title following the selection, a CLI rename and closing every session, drag and no-drag regions, the title centred and, at 600 px, cut with an ellipsis between the left part and the window buttons, full screen dropping the traffic lights' gap (macOS), the notice bar below the bar; the page menu (with `MINDAL_TEST_PAGE_MENU=1` on every OS) equal to `pageMenu()` of the installed menu, File → New Session, Go → Next Session, Edit → Copy / Paste on the terminal (the clipboard saved and restored), hover switching, keys, Esc and presses outside closing it with the focus back in the terminal, no key opening it (Alt, F10 and Alt+F reach `cat -v`); the sidebar's drag handle (`sidebar-resize.spec.ts`): 240 px at first launch, `ew-resize` on its border, a 100 px drag widening the sidebar by 100 px with fewer terminal columns and the keyboard still in the terminal, 160 px far left, the terminal area's 300 px far right, a double-click back to 240, a press on the scrolling list's right edge not resizing, the page menu's File list keeping its click over the border, the width kept across a relaunch, a drag going on over the title bar with no mouse report reaching a program tracking the mouse (`cat -v` under SGR any-motion tracking; not on Windows), the sidebar shrinking to 399 px in a 700 px window and back to its chosen 400 px when the window grows; off macOS only (CI, not run locally), the native menu's accelerators with its bar hidden through `webContents.sendInputEvent` (Ctrl+Shift+Q, F11 from a sidebar row, Ctrl+Shift+C/V); closing from the window (`close-confirm.spec.ts`, the native question replaced in main): a running program makes the ×, the shortcut and the context menu ask (Cancel keeps, Close closes), idle shells close at once, a workspace always asks (also with idle shells), the CLI never asks, an agent's close takes an open question away, a hidden window is shown first; the window's reopen (`reopen.spec.ts`): a session closed by the shortcut back by ⌘⇧T / Ctrl+Alt+Shift+T at its row, selected, with its history, the `── reopened ·` separator and a new prompt; `Close All` on a three-level tree, then one reopen, brings the three back in their tree; close → reopen twice of one session; the File menu item (page menu); an agent's close in between neither comes back on the shortcut nor changes what does; the sidebar's context menu (drawn by the page; `MINDAL_TEST_PAGE_MENU=1` for the page menu the tests use too): its items, the outlined row and the unchanged selection, Esc and a press outside closing it with the focus back in the terminal (also when the right-click closed the page menu's open list), Rename… and the keys, Close Session, New Session and Close Workspace; on macOS without `MINDAL_TEST_PAGE_MENU` the page-drawn menu all the same (right-click and Ctrl+click, an item runs; screenshot `context-menu-macos.png`); the session bar (`session-bar.spec.ts`): two sessions fed by `mindal bar report` (a Max `.claude.json` with limits, an API key with a cost) show their own lines and switching sessions switches the line, a shell session has none and keeps the full terminal height, the default line ending at the bar's right content edge (a leading spacer) with the model and its effort (`Opus ◕ high`, its tooltip) and 10-cell meters of the part used, the percentage and the local reset times, meters coloured yellow and red by the part used (the hidden estimate meters beside them), the line gone after the SessionEnd hook; `bar set` items switching at their `from`/`until` with a countdown in minutes and a hex colour; `bar set` spacers: `text, spacer, text` ending at the bar's right content edge (also after a window resize and back), two spacers around a middle text between equally wide texts centring it, a bar of spacers and separators alone drawing no line; the default line from `bar report` at the right edge, and in a 600 px window overflowing with its spacer at 0 px, the plan at the bar's left content edge, cut at the right (`text-overflow: ellipsis`) and back at the right edge when the window grows; graphic meters from `bar set` (as long as a `▰▱` meter of the same width (±1 px), the painted fill in the level colour 42 % of the track (±2 px: antialiased ends at a device pixel ratio of 1) for 0.42, none for 0, at least 2 px for 0.01 (1 px at a device pixel ratio of 1) and less than for 0.08, `▰▱` in `mindalDebug.bar()` and `bar show`) and the default lines with `meter style: graphic` in a window that ends in the middle of a meter (the `…` painted, no meter pixels on its middle row past it), with screenshots `session-bar-graphic-meters` and `session-bar-graphic-narrow`; a `bar.txt` line with `{plan|#ff8800}` and `{5h.reset}` (minutes), switching to the estimate (`0%`, the next clock time) when the 5-hour reset passes while shown, on the sidebar's background, 28px high; `mindal settings set bar.height 40`, `bar.font-size 16`, `bar.color '#ffffff'` changing the open window's bar (the terminal refits above it), a hand-written wrong value in `settings.yaml` showing the message and the fix hiding it, with screenshots; the terminal's look (`terminal-look.spec.ts`): `settings set terminal.font-size 16` giving fewer columns and rows at once, `terminal.font-family` (and `--terminal-font`), `terminal.theme light` (a white page and terminal, an OSC 11 query from bash answered `rgb:ffff/ffff/ffff`), a theme file applied and followed when it changes, a broken one giving `dark` and the message; a `light` theme in `settings.yaml` before the start giving the window's background and the page's `terminalBackground` `#ffffff`, and a change to `dark` moving the window's background and bringing the shown terminal a new snapshot; ⌘/Ctrl `=`, ⇧`=`, `-`, `0` zooming every terminal (one opened later too, not the sidebar, the typed `abc` on the shell's line left as it is) and a new `terminal.font-size` ending the zoom; screenshots `terminal-look-light.png`, `terminal-look-theme-error.png`, `terminal-look-zoomed.png`; the activity line (`activity-line.spec.ts`): the status message as a dim line under the name (screenshot `activity-line.png`), a long message on one line with an ellipsis and the row no taller, a shell-set title hidden while the message shows and back after a `status set` without `--msg`, no line for `idle --msg`, opening a `done` session clearing it, opening a `blocked` one hiding it until a `working --hook` report (under `claudeEnv()`) brings it back, a folded parent never showing a hidden child's message; the session tree (`session-tree.spec.ts`): children and a grandchild made by `session new` with `MINDAL_SESSION_ID` shown under their parent indented 14 px a level, fold arrows only on parents, folding hiding them with the parent showing a hidden blocked status, the fold kept across a relaunch, closing the parent moving its children up in place, `--top`; ⌘J selecting a session two folds deep and unfolding both parents, next/previous and ⌘N over the visible rows; Left/Right folding, unfolding and walking the tree, a fold moving the selection to the folded session; dragging among siblings only, a parent dragged with its children, with screenshots `session-tree.png`, `session-tree-folded.png`, `session-tree-parent-closed.png`; `mindal session select` (`session-select.spec.ts`): a session two folds deep selected with its parents unfolded (and saved), by name with `--json`, an unknown one exit 3; a hidden window shown unfocused with the keyboard in the selected terminal, a minimized one restored, screenshots `session-select.png`, `session-select-shown.png`; notifications (`notifications.spec.ts`, recorded through `MINDAL_TEST_NOTIFICATIONS=1`): none by default, `notifications.statuses blocked` giving one `default / agent` / `Waiting for you` silent notification per change into blocked (none for a session already blocked or blocked again), none for done, the badge counting the blocked and done sessions, a click showing the hidden window and selecting the session, `notifications.sound true` with `blocked,done` giving a `Done` notification with sound, an empty list clearing the badge, screenshots `notifications-badge.png`, `notifications-clicked.png`; Codex statuses (`codex-status.spec.ts`, a temp `CODEX_HOME`, `notifications.statuses: [blocked, done]` in `settings.yaml` before the launch, skipped on Windows): `mindal setup codex` through the app's shim, and a fake `codex` script in an unselected session running the written PermissionRequest and Stop commands as Codex does (`/bin/sh -c` as its child, the hook JSON on stdin) giving `blocked`, then `done` in the sidebar, a `Waiting for you` and a `Done` notification, the hooks silent with exit 0; screenshot `codex-status.png`; the resume submenu (`claude-resume.spec.ts`, page-drawn menus, a temp `CLAUDE_CONFIG_DIR` with prepared `.jsonl` files and a fake `claude` script first on `PATH` that prints a marker; skipped on Windows where it needs the script): with the listing held back (`MINDAL_TEST_CLAUDE_SESSIONS_GATE`) the menu opens at once with `New` and a disabled `Loading…`, and the rows replace it in the open submenu once the gate file is created, also with the submenu on the left of the menu and the pointer on `Loading…` (same side, still under the pointer); opened by hover (after a wait) and by Right, closed by Left, a diagonal move from the row into it keeping it, its rows and ages; a workspace click opening a new session that runs the command; a session click typing into an idle shell and opening a new session while `sleep` runs; an already open Claude session (id reported by `bar report` with `claudeEnv()`) switched to with nothing typed; a long title cut and a custom title preferred; a long list ten rows high scrolling by wheel and keys; without history the submenu holds only `New`, and clicking it opens a session running the fake `claude`; screenshots `claude-loading.png`, `claude-loading-rows.png`, `claude-loading-left.png`, `claude-resume-submenu.png`, `claude-resume-submenu-scroll.png` and `claude-new-only.png`); restore (`restore.spec.ts`, a fake `claude` and `worker` on `PATH`, a prepared conversation file, skipped on Windows): `claude --model opus "task"` coming back as `claude --model opus --resume <id>` after quit and relaunch and again after a second relaunch with no report in between, after a kill of the app and its hosts, nothing after the user exited claude, for an unlisted program or with restore off (also after turning it on), a listed `worker` line typed as it was; screenshot `restore-claude-resumed.png`; splits (`split.spec.ts`): `session new --split-of` on the selected session shows a second pane at its right with the selection and the keyboard unchanged, on a session not shown changes nothing; each pane with its own terminal, bar and sidebar status; typing reaching the focused pane only; a click in the other pane's terminal selecting it; selecting a pane in the sidebar showing its whole split; a file dropped on the unfocused pane typed into its session; a divider drag changing the two panes' widths and column counts (the third pane unchanged, the keyboard staying), the widths in `workspace list --json` and after a relaunch; a closed middle pane's width going to the others in proportion; `session unsplit` of the selected session showing it alone with the rest still a split, of an unselected pane dropping it from the shown split; `blocked` on an unfocused pane kept until a click focuses it; screenshots `split-two-panes.png`, `split-drop.png`, `split-dragged.png`, `split-pane-closed.png`, `split-unsplit-selected.png`, `split-unsplit-other.png`, `split-blocked-unfocused.png`; ⌘\ / Ctrl+Shift+5 opening a focused pane in the session's current folder (after a `cd`), right of it in the split and the sidebar, and the pane keys moving the focus with wrapping; Alt+Right reaching `cat -v` without a split (off macOS moving the pane focus with one, on macOS still the program's; not on Windows); the page-drawn context menu's Split Session and Move Out of Split (selected: shown alone, the rest still a split; unselected: dropped from the shown split); screenshots `split-shortcut.png`, `split-move-out.png`; the context menu's Split With (the other sessions in sidebar order; A → B giving `[A, B]` with equal widths, A selected and focused, the rows' order unchanged and both marked as one split; B no longer listed on A; a lone session → a session in a split joining that split right after it, typing reaching it; with every session in the row's split the submenu row disabled), screenshots `split-with-menu.png`, `split-with-joined.png`, `split-with-lone-joins.png`; `session join` from the CLI (two sessions not shown: marked in the sidebar, view, selection and focus unchanged; into the selected session's split: the pane shown at once, selection and focus kept; a session leaving its split, which ends), kept after a relaunch, screenshots `split-join-cli.png`, `split-join-relaunch.png`; an agent's `--split-of` (`MINDAL_SESSION_ID` set) landing at the sidebar place and depth of ⌘\ on the same session: on a top-level session after its block, top-level, the user's and without a lock line, shown beside it at once; on a child after the child's block (after a grandchild), under its parent, owned by the parent with the lock line, where ⌘\ gives the user's unlocked session; screenshot `split-agent-placement.png`; the sidebar's split marks (two splits in one workspace numbered 1 and 2, a child pane indented under its parent's fold arrow, a session in no split unmarked but keeping the mark's width so the badges line up, the marks beside blocked/done badges), the shown split's rows highlighted and following the selection to the other split, the focused pane outlined and a session shown alone not; screenshots `split-marks.png`, `split-marks-second.png`; the settings window (`settings-window.spec.ts`): Cmd/Ctrl+, in the main window and Settings… (clicked from main by id) open one window and bring it forward (a minimized one restored), the key in the settings window changes nothing, closed it is gone, Cmd+W closes it on macOS (no session closed); a menu command from it brings the hidden main window forward; font size 16 and theme light set in the window change the main window's terminal and `settings.yaml` holds them with every default comment; `mindal settings set bar.height 30` shows 30; a wrong `bar.color` and `bar.font-size` in the file show their errors under their fields, choosing a colour and Enter on the default shown fix them; `bar.height 99` typed is refused with its reason, the file left; text pasted (the paste role from main on macOS, Ctrl+V off it) lands in the field, not the terminal; a value refused because the file did not parse recovers once it is fixed; "Open settings.yaml" with `shell.openPath` / `shell.showItemInFolder` replaced in main (opened, and the failure shown with the file shown in its folder); screenshots `settings-window-*.png`; choosing the shell (`shell-choice.spec.ts`): `settings set terminal.shell <zsh>` through the app's shim (waited for in main's settings), then a session from New Session running zsh with its prompt and its folder after `cd`, Split Session opening there in zsh, the session started before still in bash, screenshots `shell-choice-zsh.png`, `shell-choice-split.png`; on Windows only (CI, not run locally) `terminal.shell: cmd` giving a cmd.exe session that runs a command and a `--shell git-bash` session (skipped without Git Bash) following `cd` as a Windows path and running `mindal session list` typed in it; the viewer (`viewer.spec.ts`): a markdown file by a relative path in the theme's colours with its table, code block and picture, the terminal's size unchanged, screenshot `viewer-markdown.png`; an HTML page with its CSS, picture and web font, a file outside its folder (`../`, `..%2F`) not loaded, its links (`details.html`, a `.txt` file, an outside page), screenshot `viewer-html.png`; isolation probes in the frame (`window.mindal`, `require`, `parent.document`) and inline scripts only with `--js`, a `--js` module script `fetch`ing a JSON file; a URL page from a local server with its same-origin module script, screenshot `viewer-url.png`; a split with a viewer over one pane (the other takes typed text), screenshot `viewer-split.png`; Close, `view close`, a second open replacing it, a closed session taking it along, a reloaded window showing it again; the keyboard (the frame focused where the terminal would be, Tab through a page and typing reaching nothing, Close Session and Next Session sent from main while the frame has the focus, sidebar arrow keys past it, the terminal focused and typed into after Close); web links, a `target="_blank"` link and Open in Browser recorded through a replaced `shell.openExternal`, a local `target="_blank"` link opening in the viewer, a page's own navigation or popup opening nothing (also while typing in another pane and right after a click in the other pane's terminal, the sidebar or, for a navigation, another viewer's page), one click on a web link right after the other pane's terminal opening it, screenshot `viewer-html-strip.png`; in a split of two viewers a click from one page straight into the other selecting that pane, and Close Session from there closing that viewer; a new terminal theme redrawing a linked markdown page where it is, no revision bump; a rewrite and a rename over the file updating it, after a link a change and a click on the strip's name bringing the opened file back; Mindal's error panel for a URL nothing listens on and one refusing to be framed, screenshot `viewer-url-failed.png`; copy of the page's selection; the scroll position kept over a file change (markdown, HTML renamed over, with and without `--js`), screenshot `viewer-scroll-kept.png`; emoji (`emoji.spec.ts`): a bar after each emoji in the same column, at once and in a new snapshot, screenshots `emoji-widths.png` and `emoji-widths-snapshot.png`; live sessions (`live-sessions.spec.ts`): the app killed and started again, a counter that goes on without a gap with its status, message, title and split, vim looking the same and taking input, an exit meanwhile shown once, reports of agents while the app is gone shown without a notification |
| Packaged | Playwright `_electron` with the packaged executable (`npm run test:packaged`, after `npm run dist`; the release workflow on every OS) | `tests/packaged/` | the packaged app's name is `mindal` and `isPackaged`; its window shows the default session; the `mindal` shim (`mindal.cmd` on Windows) lists it, types `echo mindal-smoke` and presses Enter; `session read` and the window show the output line; `mindal settings --json` reads the `settings.yaml` the app created (the `yaml` package loads); without Rust and Zig on PATH a session counts and reports through the shim, the app is left and started again, and no number and no report is missing; the copies of `mindal-host` carry no quarantine mark; the licence notices are there; an update to a second version with the `.dmg`, the AppImage, the `.deb` or the Windows installer while a program calls `mindal status set` without a pause: every call ends with 0, old sessions stay on the old copy, new ones use the new one, the old copy goes at the start after its last session |
| Perf | Playwright `_electron` (`npm run perf`, `tests/perf/playwright.config.ts`) | `tests/perf/` | the app with 20 sessions (the default shell plus 19 created through the CLI), 10 printing heavy output and one of them shown in the window: main's event-loop delay (`monitorEventLoopDelay`, minus its 1 ms interval), RSS, CPU and the app's total memory, and the CPU and memory of the `mindal-host` processes, idle and under load, printed as a table and written to `test-results/perf/`; the table's formatting is unit-tested (`report.ts`) |

E2E screenshots go to `test-results/screenshots/`. CI (`.github/workflows/ci.yml`) runs
`cargo test`, the host build (its Linux binary also started in Ubuntu 22.04 and Debian 12
containers), typecheck, unit, integration and E2E on macOS, Ubuntu (E2E under `xvfb-run` with openbox, which
closing the window needs to minimize it; zsh, Xvfb and openbox installed and AppArmor's
user-namespace restriction lifted for Electron's sandbox) and Windows (E2E sessions in PowerShell 7;
the `stty`/`cat -v` checks, POSIX signals and macOS-only tests skipped there); only macOS is
verified by hand.

### Files of the tests

```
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
                        an update to the next version while programs run, with the installers
                        themselves (`update.spec.ts`), helpers.ts, its own playwright.config.ts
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
                        `parsePid()`
  processes.ts          `TestProcesses`: the processes that a test asks about or ends, each noted with its
                        start (on Windows asked through `mindal-host --created`, and ended with
                        `--end`), so that no later one with its PID is taken for it; `removeFolder()`:
                        waits until nobody holds a test's folder, and says on Windows who does
  fake-backend.ts       `FakeBackend`, a `SessionBackend` without processes: a test says what a
                        session's program does (`FakeProcess`)
  machine.ts            `Machine`: a data folder with a `FakeBackend`, on which one core after the other runs
  screen-check.ts       `HostScreen` (the host's screen in a `screen-check` process), `XtermScreen`
                        (an xterm.js as the window has it) and `differences()` between two;
                        xterm-colors.ts: the colour replies of such an xterm.js
```

### Notes on writing tests

The rules on isolation and on processes that a test leaves behind are in `AGENTS.md`.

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
  `MINDAL_TEST_HOST_FIRST_CLIENT_MS` the 10 for the first client, `MINDAL_TEST_HOST_STUCK_MS` the 5
  after which a client that takes nothing is let go; an hour in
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
  replace the message box waits for ever. What stays or goes is checked with `TestProcesses`; `endHosts()` ends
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
  process's answer back, `nameless` keeps `runOf` from telling which one it is. `tests/unit/left-processes.test.ts` is the table of what a start does
  with a process that is left: a change there begins with its rows. `tests/integration/live-sessions.test.ts` kills a run-core, and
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
- Packaged tests (`tests/packaged/helpers.ts`): `launchPackaged()` starts the app with a PATH without
  the folders that hold Rust or Zig, and with its questions on; `leave()` and `stop()` answer the quit
  question. `Agent` is a program in a session that prints `tick N` and, when told to, calls `mindal
  status set` without a pause, every second time as a hook with its JSON on stdin, and notes the exit code and output of every call: a change to the shims,
  to `keep` or to the start must leave each of them at 0 and silent. The update test installs into a
  temp folder (the `.dmg` copied out, the AppImage file replaced, the Windows installer with `/D=`);
  the `.deb` and the Windows installer change the machine and run only in CI. On a developer's Mac only
  the app's resources get the quarantine mark: starting a marked app may bring up a question of macOS.
