# Mindal: instructions for agents

You are running inside Mindal, a terminal whose sidebar lists workspaces and their sessions
(terminal tabs). The `mindal` CLI lets you create workspaces and sessions, type into them, press
keys, read their output, and start other Claude Code agents in them and wait for their status.
The user sees every session and its status in the sidebar.

Inside a Mindal session `mindal` is on PATH, and `MINDAL_SESSION_ID` is your own session's ID.

## Always name the session explicitly

Every command that acts on a session takes it explicitly, never "the current one":

- by ID: `mindal session read s_k3f9`
- or by name together with its workspace (ID or name): `mindal session read worker --workspace demo`

A name without `--workspace`, an unknown name or a name matching several sessions is an error.
Prefer IDs: `session new` prints the new session's ID; keep it.

## Workspaces and sessions

```sh
mindal workspace list
mindal workspace new demo --cwd ~/projects/demo     # prints the workspace ID
mindal session list --workspace demo
mindal session new --workspace demo --name worker   # prints the session ID; runs a shell
mindal session new --workspace demo --exec "npm run dev"   # runs a program instead of a shell
mindal session rename <s> new-name
mindal session close <s>            # kills its processes
mindal workspace close demo         # closes all its sessions
```

A `--name` already used in the workspace is an error (as for `rename`): pick another name or
leave `--name` out (the default name gets `-2`, `-3` … when taken).

Sessions you create belong to your session, and the user's keyboard input in them is locked until
the user unlocks it. Close the sessions you no longer need.

## Run a command in a session

`session write` types text. It NEVER presses Enter: press it yourself.

```sh
mindal session write <s> 'ls -la'
mindal session press <s> enter
mindal session read <s> --lines 40
```

- A new shell session takes the text once its first prompt is shown (`write` waits for it).
- Keys for `press`: `enter`, `tab`, `esc`, `backspace`, `delete`, `up`, `down`, `left`, `right`,
  `home`, `end`, `pgup`, `pgdn`, `space`, `ctrl+<letter>` (e.g. `ctrl+c` to interrupt).
- Use single quotes around the text so your own shell does not expand `$…` in it.
- Put `--` before a text that starts with `-`: `mindal session write <s> -- '--help'`. Without it,
  an option word (`-h`, `--help`, `--json`, …) is taken as that option, not typed.
- `session wait <s> --exit --timeout 540` waits for the session's program (or shell) to exit and
  prints its exit code.

## Start another Claude Code agent

Give the child its first task as an argument to `claude`; do not type the task into a Claude Code
that is still starting (the text can be lost before its input box is drawn):

```sh
S=$(mindal session new --workspace demo --name reviewer)
mindal session write "$S" 'claude "Review the changes in src/ and list the bugs you find"'
mindal session press "$S" enter
mindal session wait "$S" --status done,blocked --timeout 540
```

Waiting:

- Always wait with `--status done,blocked --timeout 540` (below the Bash tool's time limit). It
  prints the status reached: `done` (the agent finished its turn) or `blocked` (it needs the
  user, e.g. a permission prompt).
- A timeout exits with code 1. Before waiting again, look at the session:
  `mindal session read "$S" --lines 20`. If the child shows a question or prompt (for example
  Claude Code asking whether you trust the folder, common in a new folder or git worktree) or is
  back at a shell prompt, do not wait again: tell the user which session needs them. Otherwise
  the child is still working: run the same wait command again.
- `wait` returns at once if the status was already reached since your last `write`/`press` into
  that session, so you never miss it.
- After `blocked`: tell the user that the session needs them (name it), then wait with
  `--status working,done --timeout 540` until they have answered it. Do not wait for
  `done,blocked` again right away: it would return `blocked` at once.
- After `done`: read the result with `mindal session read "$S" --lines 80`.

Follow-up messages: write into a running Claude Code only after `wait` returned `done` or
`blocked`, then press Enter and wait again:

```sh
mindal session write "$S" 'Now fix the first bug'
mindal session press "$S" enter
mindal session wait "$S" --status done,blocked --timeout 540
```

Your `write`/`press` clears the previous `done`, so the next wait waits for the new turn.

## Statuses

Statuses are `working`, `blocked`, `done`, `error` and `idle`; the sidebar shows them. Claude Code
sessions report theirs through hooks (`mindal setup claude` installs them). Any program can set
one:

```sh
mindal status set "$MINDAL_SESSION_ID" working --msg "running the tests"
mindal status set <s> error --msg "build failed"
```

## Output and exit codes

Every command takes `--json` (the result as JSON; errors as `{"error": {"code", "message"}}`)
and `--help`.

| Exit code | Meaning |
| --- | --- |
| 0 | success |
| 1 | error, or a timeout of `wait` / `write` |
| 2 | invalid arguments |
| 3 | the workspace or session was not found, or the name is ambiguous |
| 4 | Mindal is not running |

Other commands: `mindal events` prints events as JSON lines until interrupted;
`mindal <command> --help` describes each command.
