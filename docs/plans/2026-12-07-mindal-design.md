# Mindal — first version design

Outcome of the design discussion on December 6–7, 2026. The "Decisions" section was settled by the project owner. The "Data flow", "Errors" and "Testing" sections are proposals and are refined during implementation.

## What it is

Mindal is an open, cross-platform terminal (macOS, Linux, Windows) for working with agents. A sidebar on the left lists workspaces and their sessions; the terminal of the selected session is on the right. Agents running in sessions (primarily Claude Code) use the `mindal` CLI to create workspaces and sessions, write to them and read them.

**Goal of the first version:** Claude Code running in Mindal spawns new Claude Code sessions, and they appear in the sidebar with their statuses.

**Who writes the code:** agents. The stack was chosen by two criteria: agents know it well, and the result can be checked automatically.

**Language:** all documents, code comments and UI text are in English.

## Decisions

**Later change:** decision 2 (no separate daemon) and node-pty in decision 1 were reversed by [Live sessions](2026-12-30-live-sessions.md): a process of its own, `mindal-host`, now runs each session and outlives Mindal. Where the text below says otherwise (node-pty, `PtyBackend`, the headless terminal in main, quitting, a crash of main), that plan holds. The text is kept as it was decided then.

| # | Decision | Alternatives considered |
| --- | --- | --- |
| 1 | **Stack: Electron + node-pty + xterm.js.** The same engine on every OS; this combination is proven by the VS Code terminal; the UI can be tested with Playwright | Tauri (three different web engines), Qt + C++ (the same Chromium or a custom terminal widget), native Rust (GPUI/iced + `alacritty_terminal`), a WezTerm fork (large foreign codebase, GPU-drawn UI) |
| 2 | **No separate daemon.** (Reversed, see above.) Closing the window hides the app to the tray; quitting is only through the menu. Agents live as long as the app lives | a central daemon as in Rex, a process per session as zmx in agterm, tmux |
| 3 | **A session runs the user's shell by default.** An agent runs programs by typing commands like a human. Additionally there is direct launch `--exec`: a program instead of the shell, with a known exit code | shell only; direct launch only |
| 4 | **A session stays after its process exits** — both `--exec` sessions and regular ones where `exit` was typed in the shell. The output is kept, and a final line "Session exited" with the exit code is shown. It is closed manually or by a command | always close (agterm, iTerm2, VS Code); close only on successful exit (Terminal.app, Windows Terminal) |
| 5 | **A session has an owner** (`user` or an agent's session). In an agent's session, user input is locked by default. A line at the bottom of the terminal reads: "Session locked by an agent. Press Enter to unlock". Enter removes the lock (the Enter itself is not sent to the session), and from then on both can type. Owner and lock survive an app restart | hard lock; taking turns; a button instead of Enter; unlocking on restart |
| 6 | **An agent can control any session** in any workspace. **The session must always be given explicitly in a command**, otherwise it is an error | limit to own workspace or own tree; an implicit target (like `active` in agterm) |
| 7 | **One window, no splits:** a session is one terminal | — |
| 8 | **Flat sidebar:** workspaces, sessions inside them; agent sessions look the same as regular ones | a "who spawned whom" tree |
| 9 | **Statuses:** `working`, `blocked`, `done`, `error`, `idle`. `blocked` and `done` reset when the user opens the session. A shortcut jumps to the next session in `blocked` or `done` | — |
| 10 | **The only status source is Claude Code hooks** | OSC 7501 (Rex format), integrations for Codex, OpenCode and others — later |
| 11 | **After an app restart** workspaces and sessions are restored. Each session shows its previous output, then a separator `── restarted · <date> ──` and a new shell in the previous folder. Claude Code is not restarted automatically | automatic `claude --resume`; an empty window |
| 12 | **The agent interface is the `mindal` CLI and a skill.** No MCP server | MCP over the same socket — later |
| 13 | **Controlling Mindal from remote machines** (an agent on an ssh server creates sessions in Mindal) — not now | — |

## Architecture

```text
┌──────────────── renderer (window) ──────────────┐
│  Sidebar        workspaces, sessions, statuses  │
│  TerminalView   one xterm.js per session,       │
│                 created when first opened       │
└──────────────┬──────────────────────────────────┘
               │ IPC (preload + contextBridge)
┌──────────────┴──────── main ────────────────────┐
│  Model          tree of workspaces and sessions,│
│                 operations and events           │
│  SessionHost    node-pty + @xterm/headless      │
│                 per session                     │
│  ApiServer      unix socket / named pipe        │
│  Persistence    state and history on disk       │
│  Lifecycle      tray, menu, quit                │
└─────────────────────────────────────────────────┘
        ▲
        │ socket
   mindal CLI  ← called by agents and Claude Code hooks
```

- **The model is the single source of truth.** The window and agents are equal clients: the "new session" button and `mindal session new` call the same operation.
- **The window is a thin client.** It stores nothing but UI preferences such as the sidebar's width (in `localStorage`). After a crash or reload the window reconnects and receives the state and screen snapshots.
- **The PTY is hidden behind a `PtyBackend` interface** (`spawn`, `write`, `resize`, `onData`, `onExit`, `kill`). No other code calls node-pty directly. This allows moving SessionHost into a separate process (`utilityProcess`) if needed, like ptyHost in VS Code.

## Model

```json
{
  "workspaces": [
    { "id": "ws_k3f9", "name": "mindal", "cwd": "~/projects/mindal",
      "sessions": ["s_a1b2", "s_c3d4"] }
  ],
  "sessions": {
    "s_c3d4": {
      "id": "s_c3d4", "workspace": "ws_k3f9", "name": "reviewer",
      "cwd": "~/projects/mindal",
      "mode": "shell",
      "exec": null,
      "owner": "s_a1b2",
      "userInput": "locked",
      "state": "running", "exitCode": null,
      "title": "✳ Review PR",
      "status": { "state": "working", "msg": "reading the diff", "at": 1765090440 }
    }
  }
}
```

- `mode` is `shell` or `exec`. For `exec`, the `exec` field holds the launched command.
- `cwd` is updated from OSC 7, `title` from OSC 0/2, as in a regular terminal.
- `owner` is `user` or the ID of an agent's session. `userInput` is `locked` or `unlocked`; user sessions are always `unlocked`.
- `state` is `running` or `exited`; `exitCode` is filled for `exec` sessions.

**Operations:**
- `workspace.create`, `workspace.rename`, `workspace.close`;
- `session.create`, `session.rename`, `session.close`, `session.write`, `session.press`, `session.read`, `session.setStatus`, `session.setUserInput`.

**Events:** `workspace.created|updated|closed`, `session.created|updated|exited|closed`, `session.status`.

**IDs:** short, with a type prefix (`ws_…`, `s_…`), never reused.

## Sessions

- **Shell.** On macOS and Linux: the user's `$SHELL` as a login shell. On Windows, like VS Code: PowerShell 7 (`pwsh`) if installed, otherwise Windows PowerShell. Choosing a shell in settings (WSL, Git Bash, `cmd.exe`) — later.
- **Environment.** Every session gets `MINDAL_SOCKET`, `MINDAL_SESSION_ID`, `MINDAL_WORKSPACE_ID`, plus `TERM=xterm-256color` and `COLORTERM=truecolor`.
- **`--exec`.** The program runs instead of the shell, with the user's environment. A GUI app gets a trimmed `PATH`, so at startup Mindal captures the environment of the user's login shell once (like VS Code) and runs `--exec` programs with it.
- **Input from an agent (`session write`).**
  - Mindal waits until the shell is ready for input: the prompt has appeared. Text sent earlier can be cut off while the shell is loading.
  - Multi-line text is sent as a paste (bracketed paste), so line breaks do not act as Enter.
  - If the shell does not become ready within the wait time, the command returns an error.
- **Shell integration.** To know when the shell is ready, Mindal injects integration scripts for zsh, bash, fish and PowerShell (like VS Code, OSC 133): the shell itself reports "prompt shown". Without integration, e.g. in `cmd.exe`, readiness is detected by a quiet period after the first output.
- **A headless terminal per session** in main. It powers `session read` (screen and history as text), the snapshot for the window, and parsing of OSC 0/2/7.
- **The PTY is always read,** even when the window is closed or the session is not visible. Otherwise programs in the session would stall once the buffer fills.

## Data flow

- **Output:** PTY → main → written to the headless terminal → batched (once per frame) over IPC to the window → this session's xterm.js.
- **User input:** xterm.js → IPC → main checks the lock → PTY. If input is locked, keystrokes are not sent to the session. Enter removes the lock; other keys highlight the hint line.
- **Attaching the window to a session:** the window requests a snapshot (`@xterm/addon-serialize` from the headless terminal), writes it into xterm.js, then the live stream follows.
- **Flow control:** if the window falls behind, main buffers output up to a limit, then drops it and sends a snapshot when the window is ready again. The PTY is never throttled.

## Agent API

**Transport.** A unix socket in the app data folder with `0600` permissions; on Windows, a named pipe accessible only to the current user. Protocol: one JSON message per line — request `{id, method, params}`, response `{id, result}` or `{id, error}`; subscribing to events streams them over the same connection.

**CLI commands:** `mindal <noun> <verb>`.

| Command | What it does |
| --- | --- |
| `workspace list` / `new <name> [--cwd]` / `rename` / `close` | workspaces |
| `session list [--workspace]` | sessions with statuses |
| `session new --workspace W [--name] [--cwd] [--exec "cmd"]` | create; the owner is the calling agent; prints the ID |
| `session read <s> [--lines N]` | read the screen and history as text |
| `session write <s> "text"` | type text, as from a keyboard |
| `session press <s> <key>` | press a key: `enter`, `ctrl+c`, `esc`… |
| `session wait <s> --status done\|blocked [--timeout]` | wait for a status |
| `session wait <s> --exit [--timeout]` | wait for an `--exec` session to finish and return its code |
| `session rename` / `close` | — |
| `status set <s> <state> [--msg]` | set a status |
| `events [--workspace]` | event stream |
| `skill show` | instructions for the agent |
| `setup claude` | install the skill and status hooks into Claude Code |

- The session is given explicitly: by ID or by name within a workspace. If it is missing, not found or the name is ambiguous — an error.
- `--json` on every command — machine-readable output.
- **Exit codes:** `0` — success, `1` — error or timeout, `2` — invalid arguments, `3` — target not found or ambiguous, `4` — Mindal is not running.
- **The skill** for Claude Code calls `mindal skill show` when loaded, so it always matches the installed version.

## Statuses

`mindal setup claude` adds hooks to the Claude Code settings that call `mindal status set "$MINDAL_SESSION_ID" …`:

| Claude Code event | Status |
| --- | --- |
| `UserPromptSubmit` | `working` |
| `Notification` (permission request, waiting for input) | `blocked` |
| `Stop` | `done` |
| `SessionEnd` | `idle` |

The agent sets `error` itself through the CLI. The exact mapping of hook events to statuses is verified against the current Claude Code version during implementation.

**In the sidebar:**
- `working` — an animated indicator;
- `blocked` — a prominent badge;
- `done` — a "done" badge;
- `error` — a red badge;
- `idle` — no badge.

`blocked` and `done` reset to `idle` when the user opens the session.

## Keyboard shortcuts

Following each OS's conventions. On macOS — with ⌘. On Windows and Linux — with Ctrl+Shift, because Ctrl+C, Ctrl+V and similar are needed by programs in the terminal (same as VS Code and Windows Terminal). Initial set:

| Action | macOS | Windows / Linux |
| --- | --- | --- |
| New session | ⌘T | Ctrl+Shift+T |
| Close session | ⌘W | Ctrl+Shift+W |
| New workspace | ⌘⇧N | Ctrl+Shift+N |
| Next / previous session | ⌘⇧] / ⌘⇧[ | Ctrl+Tab / Ctrl+Shift+Tab |
| Session by number in the workspace | ⌘1…9 | Alt+1…9 |
| Next session in `blocked` or `done` | ⌘J | Ctrl+Shift+J |
| Copy / paste | ⌘C / ⌘V | Ctrl+Shift+C / Ctrl+Shift+V |
| Rename the item selected in the sidebar | Enter | F2 |

## Lifecycle and persistence

- **Closing the window** hides it; the app stays in the tray. On Linux without a tray (GNOME without the extension) the window is minimized, and quitting is through the app menu.
- **Quitting with running sessions** asks for confirmation: "N sessions are running. Quit?".
- **State** (workspaces, sessions without statuses) is stored as JSON in the app data folder. It is saved on every structural change, atomically (temp file, then rename).
- **Session history** for restore: a snapshot of each session's headless terminal is saved to a separate file on quit and periodically, to survive a crash.
- **On startup:** each session shows its saved history in the window, then the separator `── restarted · <date> ──`, then a new shell in the last known folder.
- **Exception — `--exec` sessions.** They are restored as exited: saved history and the line "Session exited: the app was restarted". The program is not restarted. Sessions that had already exited before the restart also stay exited.

## Errors

| Situation | Behavior |
| --- | --- |
| Mindal is not running | CLI: a message and exit code `4` |
| Session not given, not found or name ambiguous | exit code `3` |
| The session's folder no longer exists | the shell starts in the home folder, with a message in the session |
| `--exec`: program not found | the session is `exited` with code 127 and a message |
| `write` or `press` to an exited session | an error |
| The shell did not become ready within the `write` wait time | a timeout error |
| The session's process exited (shell or `--exec`) | the session stays: `state: exited`, output is kept, a final "Session exited" line (with the exit code) |
| Corrupted state file | a copy is kept next to it; the app starts empty and says so |
| The window (renderer) crashes | the window reloads and reconnects; sessions stay alive |
| Main crashes | all sessions end; on next launch they are restored by the rules above |

## Testing

- **Unit tests** (vitest): model, protocol, CLI argument parsing.
- **Integration tests without a window:** real node-pty sessions plus the headless terminal. Create a session, `write`, `read`, `wait --exit`, `status set`, the lock. Run on macOS, Linux and Windows in CI.
- **E2E** (Playwright for Electron): clicking the sidebar, creating a session, locking and unlocking, hiding to the tray, restoring after a restart. Screenshots for agents to check their own work.
- **Early performance check:** 10–20 sessions, some with heavy output. Measure main-process latency and memory; based on the results decide whether to move SessionHost into a separate process.
- **Scenario test for the first version's goal:** a script imitating an agent uses `mindal` to create a session, runs an "agent" in it, sets statuses and waits for `done`.

## Not in the first version

- splits and multiple windows;
- control from remote machines;
- an MCP server;
- OSC 7501 and statuses of other agents (Codex, OpenCode…);
- automatic `claude --resume` after a restart;
- system notifications and sounds;
- a "who spawned whom" tree in the sidebar.

## Open questions

None. Decisions in the "Data flow", "Errors" and "Testing" sections are refined during implementation.
