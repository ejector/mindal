# Next version (after 0.2.0)

The features of the version after 0.2.0, the order they are built in, and how each is built.
Each feature has its own plan file, written when it is built.

## Features and order

| # | Feature | Branch | Built on |
| --- | --- | --- | --- |
| 1 | Activity line under a session in the sidebar | `activity-line` | `origin/main` (v0.2.0) |
| 2 | Closing a session together with its helpers | `close-with-helpers` | `activity-line` |
| 3 | Reopening a closed session | `reopen-session` | `close-with-helpers` |
| 4 | Joining open sessions into a split | `join-split` | `reopen-session` |
| 5 | Codex statuses | `codex-status` | `join-split` |
| 6 | Choosing the shell | `shell-choice` | `codex-status` |
| 7 | HTML and markdown viewer | `viewer` | `shell-choice` |

Small features come first, the largest last. Reopening comes right after closing with helpers:
both change how a session is closed.

Built separately, already in progress: the settings window (`settings-window`) and the Split
Session button in the title bar (`split-button`).

Not in this version: statuses of agents other than Codex, a marker on a folded row naming the
helper that waits, top/bottom splits and moving panes by drag, a signed macOS build and
auto-update, the polish backlog (the `Not done:` lines of earlier plans), scrollback search,
`mindal ask`.

## How each feature is built

1. A git worktree `.claude/worktrees/<branch>` on a new branch `<branch>`, made from the branch
   of the previous feature (the first from `origin/main`), so each feature contains the ones
   before it.
2. A new Mindal session in that worktree runs Claude Code with
   `/plan:implement autonomous <the feature's task below>`: no approvals; open questions are
   decided the way agterm or the VS Code terminal does, and recorded in the feature's plan.
3. When it finishes, the branch is pushed and a pull request is opened. A feature's pull request
   targets the previous feature's branch (the first targets `main`), so each shows only its own
   change; they are merged in order.
4. Then the next feature starts from that branch.

## Tasks

### 1. Activity line

Show what an agent is doing under its session in the sidebar. Today a session's status message
(`mindal status set <s> <state> --msg <text>`) is only the tooltip of the status badge. Show it
as a second, short, dim line under the session's name in the sidebar row, so the user sees what
each agent is busy with without hovering. Cut a long message to the row's width. Decide when the
line goes (e.g. a status without `--msg`, the user opening the session, `idle`) and whether
Claude Code's hooks fill it, the way agterm's sidebar activity line does. Tell agents in the
skill (`src/cli/skill.md`) to set a short message while they work.

### 2. Close with helpers

Closing a session that has helpers (child sessions under it in the sidebar tree, at any depth)
asks whether to close them too: e.g. "This session has 3 helper sessions. Close them too?" with
the choices to close them all, close only this session (the helpers stay and move up a level, as
today), or cancel. Closing them all closes the whole subtree. Applies to closing from the
window (menu, shortcut, sidebar context menu). Decide how the CLI's `session close` does the
same (e.g. an option to close the children too; it never asks). Out of scope: a marker on a
folded row naming the helper that waits.

### 3. Reopen a closed session

Bring back a session closed by mistake, like reopening a closed tab in a browser: the session
comes back in its workspace at its place in the sidebar, with its name, folder, owner and its
output history, followed by a separator and a new shell; if Claude Code ran in it, it is resumed
with `claude --resume <id>` (as the restore of 0.2.0 does). Decide how it is invoked (a shortcut
such as Cmd/Ctrl+Shift+T, a menu item, a CLI command), how many closed sessions are remembered
and whether across an app restart, whether helpers closed together with it come back with it,
and what happens to the session ID (IDs are never reused today).

### 4. Join open sessions into a split

Let the user and agents put sessions that are already open into one split, side by side, instead
of only creating a new session in a split (`--split-of`, Split Session). Both from the window
(e.g. the sidebar: select several sessions, or a context menu item "Split with…") and from the
CLI. Joining a session into a session that is already in a split adds it to that split. Out of
scope: top/bottom splits and grids, moving panes inside a split by drag, splits across
workspaces.

### 5. Codex statuses

Sessions running OpenAI's Codex CLI get statuses in the sidebar (`working`, `blocked`, `done`)
and the notifications, as Claude Code sessions do through their hooks. First find out what
Codex offers to report its state (its `notify` program, hooks, or anything else in its current
version and documentation), then add a setup command like `mindal setup codex` that installs it
without touching the user's other Codex settings, as `mindal setup claude` does. Tests never
touch the real `~/.codex` (use a temp `CODEX_HOME`). Only Codex: no other agents, no Codex
session bar, no Codex sessions submenu, no Codex restore.

### 6. Choose the shell

Let the user choose which shell new sessions run, instead of always the default (`$SHELL` as a
login shell on macOS and Linux, PowerShell 7 or Windows PowerShell on Windows). A setting in
`settings.yaml` (also `mindal settings set`); on Windows the choices include PowerShell 7,
Windows PowerShell, `cmd.exe`, Git Bash and WSL; on macOS and Linux any shell path. Keep the
shell integration (OSC 133 / OSC 7) working for the shells it supports, and decide what happens
for a shell it does not support. Decide whether a workspace can have its own shell and whether
`session new` can pick one.

### 7. HTML and markdown viewer

Let agents show the user an HTML page or a markdown file over a session (an overlay above its
terminal), e.g. a report, a plan or a diff an agent made, and let the user close it and get back
to the terminal. Opened through the CLI (e.g. `mindal show <session> <file>`). Markdown is
rendered; HTML is shown isolated from Mindal (no Node, no access to the app or its API) and
local files it links stay viewable. Decide whether URLs (e.g. a dev server) can be shown too,
whether the overlay follows the file's changes, and how it looks in a split, the way agterm's
overlays do.
