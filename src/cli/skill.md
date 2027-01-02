# Mindal: instructions for agents

You are running inside Mindal, a terminal whose sidebar lists workspaces and their sessions
(terminal tabs). The `mindal` CLI lets you create workspaces and sessions, type into them, press
keys, read their output, start other Claude Code, Codex or Kiro agents in them and wait for their
status, and show the user a page (a markdown or HTML file, the changes you made, code, a log, a dev
server's page) over a session's terminal. The user sees every session and its status in the sidebar.

Inside a Mindal session `mindal` is on PATH, and `MINDAL_SESSION_ID` is your own session's ID.
`MINDAL_WORKSPACE_ID` is only the workspace your session started in: when your session is moved to
another workspace, the variable keeps the old one. You do not need it: `session new` without
`--workspace` uses the workspace your session is in now. To find that one, run
`mindal session list --json` and take the `workspace` of the entry whose `id` is
`$MINDAL_SESSION_ID`.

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
mindal session new --name helper                    # in the workspace your session is in now
mindal session new --workspace demo --name worker   # prints the session ID; runs a shell
mindal session new --workspace demo --exec "npm run dev"   # runs a program instead of a shell
mindal session new --workspace demo --shell bash   # runs this shell instead of the user's (see below)
mindal session rename <s> new-name
mindal workspace move demo --before other   # reorder; also --after X or --to N|last
mindal session move <s> --after <other-s>   # only among its siblings (same parent)
mindal session move <s> --to-workspace demo   # to another workspace; its program keeps running
mindal session close <s>            # kills its processes; its children move up a level
mindal session close <s> --with-helpers   # closes it with its helpers (its children, any depth)
mindal session reopen <s>           # brings back a session you closed by mistake, under its ID
mindal session unsplit <s>          # takes it out of its split (see Splits below)
mindal session join <s> --split-of <t>   # shows an open session beside <t> (see Splits below)
mindal session select <s>           # shows it in the window (unfolds its parents)
mindal workspace close demo         # closes all its sessions
```

Without `--workspace`, `session new` goes to the workspace of the `--split-of` session (else of the
`--parent` session) when you give that by ID, else to your own session's current one; outside a
Mindal session `--workspace` is required. `--workspace "$MINDAL_WORKSPACE_ID"` after a move still
means the old workspace: the session is made there, and a note on stderr says where yours is now
(with a `--split-of` or `--parent` session given by ID, that session's workspace is used instead).

A `--name` already used in the workspace is an error (as for `rename`): pick another name or
leave `--name` out (the default name gets `-2`, `-3` … when taken).

A new session runs the user's shell (the `terminal.shell` setting). Give `--shell <shell>` only
when the session needs a given shell: a script written for bash, zsh or PowerShell, or on Windows
`cmd` (cmd.exe) or `git-bash` (Git Bash) beside the default PowerShell. The values are those of
`terminal.shell`: `default`, `pwsh`, `powershell`, `cmd`, `git-bash`, `wsl` (the last four on
Windows only), or a shell's path or command line (`/bin/zsh`, `bash`, `"bash --noprofile"`); not
together with `--exec`. A `--shell` that cannot be found is an error (exit 2, `Shell not found`)
and no session is made. The session keeps that shell, also after a restart or a reopen (`shell` in
`--json`; null for a session that follows the setting), and a `--split-of` session of it gets it
too (if that shell is no longer found by then, the split starts the default shell with a notice). In a shell without Mindal's integration (`cmd`, `wsl`, `sh`, …) `session write` waits for
the output to go quiet instead of for a prompt, and inside `wsl` the `mindal` CLI does not work.

Order: `list --json` gives each object a 1-based `position` (a session's within its workspace).
`move` takes exactly one of `--to N|last`, `--before X`, `--after X` (`session move` with
`--to-workspace` at most one, see below); for `workspace move`
`--to` is the final position after the move (for `session move` see the tree below). Prefer `--before`/`--after` to `list` + `--to N`: the user or another
agent can reorder between your calls. A `--before`/`--after` session given by name is looked up in the moved session's own workspace (`not_found` if it exists only elsewhere), with `--to-workspace` in that one. `--json` prints the moved object with its `position`.

Sessions you create belong to your session, and the user's keyboard input in them is locked until
the user unlocks it. The exception is a split helper (`--split-of` without `--parent`/`--top`, see
Splits below): it belongs to the session it is shown under, or to the user. Close only the
sessions you created, once you no longer need them; `mindal session close <s> --with-helpers`
closes one of them together with its own helpers (the sessions under it in the tree, at any
depth). Without `--with-helpers` its helpers stay open and move up a level. A split helper that
one of your children opens on itself is shown under you, beside that child, and its `owner` is
your ID: it is not one of the child's helpers and stays open when you close the child, even with
`--with-helpers`. Have the child close it first, or close it yourself after the child.

Closed one by mistake? `mindal session reopen <s>` with the ID of the session you closed brings it
back under that same ID: in its workspace at its old place in the tree, with its name, folder,
owner, input lock and the output it had, then a `── reopened ·` line and a new shell (a session
that ran a program comes back as a shell); when Claude Code ran in it, also as that program,
Claude is resumed there
(`claude … --resume <id>`). A close with `--with-helpers` comes back whole, also from a helper's
ID. It prints the ID (`--json`: the session) and does not change what the window shows. Always
pass the ID you closed: without `<s>` it reopens the newest close of anyone, possibly a session
the user closed on purpose. Mindal remembers the newest 20 closes made through the CLI, also
across a restart; a closed workspace's sessions cannot be reopened.

`mindal session move <s> --to-workspace <W>` moves a session with its helpers to another workspace
(ID or name); its program keeps running, and its ID, folder, status, owner and input lock stay. It
becomes a top-level session there: last, or at `--to N|last`, `--before X` or `--after X` among the
top-level sessions of `<W>` (a name `X` is looked up in `<W>`; exit 2 when `X` is a child or a
session of another workspace, exit 3 when it is unknown; nothing moves then). `--workspace` still
says only where the name `<s>` is looked up. A name already used in `<W>` gets `-2`, `-3` …, for the
helpers too: after a move name sessions by ID, or by the names `mindal session list` shows then.
A split goes along only when all its sessions move; otherwise the moved ones leave it. In
`mindal events --workspace <old>` the session is gone from `sessions` of the `workspace.updated`;
`--workspace <W>` gets its `session.updated`. An ID given with a workspace the session has left is
`not_found` (exit 3), and the message names the workspace it is in now. When `<W>` is the session's
own workspace, nothing changes without a place; with one it is the move among siblings (a child stays
under its parent). Move only sessions you created, or your own or another one when the user asks for
it: the user arranges the rest of the sidebar.

Sessions form a tree in the sidebar: a session you create in your own workspace is shown under
your session (its `parent` in `--json`; null for a top-level session), except a split helper,
which is shown beside the session it splits (see Splits below). `--parent <s>` shows it
under another session of that workspace (given by ID, `--workspace` can be left out), `--top` makes
it top-level (not both). `session move`
moves a session with its children among its siblings (the sessions with the same parent):
`--before`/`--after` must name a sibling, and `--to N` is always the place among the session's
siblings (the top-level sessions for a top-level session), not its `position`: the two are equal
only in a workspace without children.

Do not build deep trees: at most 3 levels of helpers below the user's session (your helper's
helper's helper). A helper that would need a fourth level should report back instead, so the
user can still follow the sidebar. To know your level, follow `parent` up from your own session
(`$MINDAL_SESSION_ID`) in `mindal session list --json` (every workspace, so also the one your
session is in now; not `--workspace "$MINDAL_WORKSPACE_ID"`) to the session the user
works in (the first one whose `owner` is `"user"`): each step is one level. At level 3, do not
create sessions. Or say in each child's task which level it is at ("you are helper level 2 of
3").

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
mindal session wait "$S" --status done,blocked,error,idle --timeout 540
```

Waiting:

- Always wait with `--status done,blocked,error,idle --timeout 540` (below the Bash tool's time
  limit). It prints the status reached: `done` (the agent finished its turn), `blocked` (it needs
  the user: a permission prompt, a question, or at the start whether to trust the folder, common
  in a new folder or git worktree), `error` (the turn failed) or `idle` (the user stopped the
  turn or denied a permission prompt, or the agent ended before it was done).
- A timeout exits with code 1. Before waiting again, look at the session:
  `mindal session read "$S" --lines 20`. If the child shows a question or prompt, waits at its
  input box or is back at a shell prompt, do not wait again: read the result, or tell the user
  which session needs them (older versions of Claude Code, and one inside tmux, do not report a
  stopped turn or the trust question). Otherwise the child is still working: run the same wait
  command again.
- `wait` returns at once if the status was already reached since your last `write`/`press` into
  that session, so you never miss it. The `idle` of an agent that is only starting does not count.
- After `blocked`: show the user that session with `mindal session select "$S"` (the window
  selects it and unfolds its parents, without taking the focus from another app), tell them that
  it needs them (name it), then wait with `--status working,done,error,idle --timeout 540` until
  they have answered it. Do not wait for `done,blocked,error,idle` again right away: it would
  return `blocked` at once. After `working` (they approved it) go back to that wait. Select a
  session only when the user should look at it: it changes what their window shows.
- After `done`: read the result with `mindal session read "$S" --lines 80`.
- After `idle`: the turn has no result. Read the session to see where it stopped and tell the
  user; do not wait again and do not repeat the task by yourself: the user stopped it. Wait again
  only after a new message to the child, yours or the user's.
- After `error`: read the session for the reason and tell the user, or send the child a new
  message if it can go on.

Follow-up messages: write into a running Claude Code only after `wait` returned (`blocked`: only
to answer its question), then press Enter and wait again:

```sh
mindal session write "$S" 'Now fix the first bug'
mindal session press "$S" enter
mindal session wait "$S" --status done,blocked,error,idle --timeout 540
```

Your `write`/`press` clears the previous status, so the next wait waits for the new turn.

### A Codex agent

OpenAI's Codex CLI reports the same statuses, so a child can run Codex instead: start it as
`codex "<task>"` (as for `claude`, give the task as an argument) and wait the same way:

```sh
mindal session write "$S" 'codex "Review the changes in src/ and list the bugs you find"'
mindal session press "$S" enter
mindal session wait "$S" --status done,blocked,error,idle --timeout 540
```

- Codex 0.164 and later reports its statuses by itself. An older one needs `mindal setup codex`
  and Mindal's hooks trusted in Codex (`/hooks`); without them the wait only times out.
- After a timed-out wait, read the session. If it shows "hooks need review", Codex's own question
  about trusting the folder, or Codex back at its input box with its answer printed, do not wait
  again: read the result, or tell the user which session needs them.
- Only with a Codex older than 0.164: under its auto review (`--approve-for-me`) a short `blocked`
  can be the reviewer, not the user: `session read` the child before telling the user it needs
  them. If it shows the reviewer at work (no question for the user), do not tell the user: wait
  with `--status working,done,error,idle --timeout 540`, then wait for `done,blocked,error,idle`
  again.

### A Kiro agent

Kiro CLI (3.14 and later, with its default agent harness) reports the same statuses with nothing
to set up: start it as `kiro-cli chat "<task>"` and wait the same way:

```sh
mindal session write "$S" 'kiro-cli chat "Review the changes in src/ and list the bugs you find"'
mindal session press "$S" enter
mindal session wait "$S" --status done,blocked,error,idle --timeout 540
```

- In a folder that is new to it (also a new git worktree) Kiro first asks whether to trust the
  folder, and reports nothing until that is answered. So for a child in such a folder, first run
  `mindal session wait "$S" --status working,done,blocked,error,idle --timeout 20`. If it returns,
  go on with the wait above. If it times out, `session read` the child: if it shows the question,
  show the user that session (`mindal session select "$S"`) and tell them that it needs them; then
  wait as above. The answer is theirs, and so is starting Kiro with `--trust-workspace`, which
  trusts the folder for that launch (its hooks, MCP servers and agents load): use it only when the
  user asked for it.
- After a timed-out wait, read the session. If it shows the trust question, tell the user. If the
  answer is printed and only background jobs are left (a dev server), do not wait again: Kiro
  stays `working` until they end, also after Esc. Read the result.
- Kiro reports `blocked` only once for a queue of permission prompts. After you answer one,
  `session read` the child before you wait again: if it shows another prompt, that one needs an
  answer too, and no wait will report it.
- A permission prompt the user denied does not stop Kiro's turn: it goes on (`working`) and ends
  in `done`. Read the result to see what was left out. Esc at the prompt gives `idle`.
- Inside tmux, or with `KIRO_NO_PROGRAM_STATUS` set, Kiro reports nothing: `session read` it
  instead of waiting.

## Splits: helpers side by side

The window can show several sessions side by side in a split (panes left to right). Each pane is
an ordinary session with its own sidebar row, status, bar and ID. Open a helper in a split of
your own session with `--split-of`:

```sh
S=$(mindal session new --split-of "$MINDAL_SESSION_ID" --name tester)
```

- Split only when the user wants to watch several agents work side by side (they asked for it,
  or the work is a few agents they follow), not for every helper: each pane narrows the user's
  own terminal. Keep a split to a few panes.
- `--split-of <s>` puts the new session right after `<s>` in its split (or makes a new split of
  the two). So to keep your helpers left to right in creation order, split the next one off the
  last helper (`--split-of "$S"`), not off your own session again.
- In the sidebar a split helper is placed as when the user splits `<s>` in the window: under
  `<s>`'s parent (top-level when `<s>` is), right after `<s>` and its children. So it is at the
  level of the session it splits: a split of your own session is at your level, not below you.
- It belongs to the session it is shown under, `<s>`'s parent (you only when `<s>` is your
  child), or to the user when it is top-level (then the user's input in it is not locked). The
  owner only decides the input lock: `write`, `press`, `read`, `wait`, `close` and `unsplit` work
  on a split helper as on any session.
- A split helper of your own session sits beside it, not under it, so it is not one of its
  helpers: it does not close with your session, not even with `--with-helpers`. Keep its ID and
  close it yourself when it is done (`mindal session close "$S"`), or take it out of the split
  (`mindal session unsplit "$S"`: it keeps running and is shown alone when selected). A split
  helper shown under a session (split off that session's child) is one of its helpers and closes
  with it when that session is closed with its helpers. Closing or unsplitting gives its width to
  the other panes; a split left with one session ends.
- It works with `--exec`, `--name`, `--cwd`, `--parent` and `--top` as usual; `<s>` is an ID
  (then `--workspace` can be left out, also when `<s>` is in another workspace than you) or a name
  in the workspace; a session of another workspace than a given `--workspace` is an error. `--parent` or `--top`
  places it as without `--split-of` and makes it yours (locked), like any session you create.
- To show a session that is already open beside another (e.g. helpers that already run), join
  it: `mindal session join "$S" --split-of "$MINDAL_SESSION_ID"`. As with `--split-of` of
  `session new`, do it only when the user wants to see them side by side, and never rearrange
  the user's own splits unasked. It goes right after the `--split-of` session in its split (or
  into a new split of the two) and the widths become equal; a session in another split leaves it
  (a split left with one session ends; two splits are never merged), and nothing changes when it
  is already in that split. Both must be in the same workspace; a `--split-of` name is looked up
  in the session's workspace. Only the split changes: its sidebar place, parent, owner and input
  lock stay. `--json` prints the joined session with its `split` and `splitPlace`.
- `--json` of `session list`, `session new` and `session join` gives each session `split`
  (`sp_…`, or null when it is in none) and `splitPlace` (its 1-based place from the left, or
  null).
- Agent commands never change which session the window shows or where the user's keyboard goes:
  only `session select` does. A `--split-of` (of `session new` or `session join`) the user is
  looking at (your own session while it is shown) adds the pane next to it at once; any other
  split shows when the user selects one of its sessions. A `session join` of the shown session
  shows the `--split-of` session's split at once, and one that takes a pane out of the shown split
  removes that pane at once; the selected session and the focus still stay.

## Showing a page to the user

The window can show a page over a session's terminal: a markdown file (rendered), an HTML file,
source code or a log, or a web page (e.g. your dev server). Use it when the user should read or
look at something: a report, a plan or a summary of findings you wrote, the line of code a question
is about, the log of a failed run, the page of a dev server you started. Not for every file you
touch: the page covers the terminal until it is closed. For the changes you made see
[Showing changes](#showing-changes).

```sh
mindal view open "$MINDAL_SESSION_ID" report.md      # a relative path is taken from your folder
mindal view open "$MINDAL_SESSION_ID" out/index.html --js
mindal view open "$MINDAL_SESSION_ID" src/main.ts --line 42      # code, a log: at line 42, marked
mindal view open "$MINDAL_SESSION_ID" http://localhost:5173/
mindal view close "$MINDAL_SESSION_ID"
```

- Kinds: `.md` and `.markdown` files (CommonMark with tables, strikethrough and fenced code, in
  the terminal theme's colours; raw HTML in the file shows as text), `.html` and `.htm` files,
  any other text file (source code, config, a log, a `.diff`), and `http://` / `https://` URLs. A
  picture, sound, video or another binary file, an `ftp://` URL, a missing file and `--js` with
  anything but an HTML file are refused with exit code 2; an unknown session gives 3.
- A text file shows as it is, read-only, with line numbers, highlighted by its name. `--line
  <n>[:<column>]` (from 1; text files only) scrolls to a line and marks it. Give the line there,
  not in the path: `src/main.ts:42` names no file. To show several places with your words around
  them, write a markdown file.
- A log opens at its end and follows the file while it grows, until the user scrolls up: open it
  once, while the program writes it. A log is a file named `*.log`, `*.out`, `*.output`
  or `*.err` (rotated ones too), `syslog`, `*_log` or `*-log`; name the output you want followed so.
  With `--line` it opens there, paused. A file of any size opens; over 50 MB or 500,000 lines the
  page holds a part: a log's last one, another file's first one, or the one around `--line`.
- The user can search a text page (⌘F on macOS, Ctrl+F on Windows and Linux) and wrap its long lines
  (`w`, or the Wrap button). You cannot do either from the CLI: for a place in a file use `--line`.
  Rendered markdown, HTML and web pages have no search of Mindal's.
- It covers only that session's terminal (only its pane in a split); the session bar under it
  stays. The terminal underneath keeps running and keeps its size. A session has one viewer:
  another `view open` replaces it, and the same target again reloads it (a text file goes to the
  new `--line`, or stays where it is without one). `--json` prints the viewer
  `{kind, target, js, revision, line, column}`; `session list --json` gives each
  session's `viewer` (null without one).
- The user can open a file themselves: a path you print is a link in their terminal (⌘-click on
  macOS, Ctrl+click on Windows and Linux), as is an `http(s)://` URL. Print paths of existing
  files, absolute ones to be safe (a relative one is looked up in the session's current folder,
  its git root and the workspace's folder), with the line if it matters: `/repo/src/main.ts:42`.
  Such a click opens a viewer too, code at its line. The viewer's `kind` is `markdown`, `html`,
  `text`, `url`, `diff` for changes, or `file` for a clicked picture, sound or video; `line` and
  `column` are the position it was opened at (null without one).
- A file page loads and links the files in its own folder and below (pictures, CSS, other
  pages; a linked text file shows as plain text), never a local file outside that folder. When
  the folder is the file system's root, a drive's root or the home folder, only the file itself
  is served: put a page with pictures or styles in a folder of its own (e.g. `mktemp -d`). Web
  resources (a CDN stylesheet, a font, a picture, with `--js` a script library) load.
- An HTML file's own scripts run only with `--js` (HTML files only). Even then the page has an
  origin of its own: no `localStorage` and no cookies, so do not rely on them. A URL page runs
  its scripts and keeps its server's origin, as in a browser tab.
- A file viewer follows its file: rewrite the same file (a write or a rename over it) and the
  page shows it within about a second, keeping its scroll position. You need not run
  `view open` again. A URL page is not reloaded on its own (a dev server reloads its page
  itself); `view open` with the same URL reloads it. A URL nothing listens on, or a site that
  refuses to be shown in a frame, shows an error in the viewer.
- Web links the user clicks open in their default browser; the strip at the top has the page's
  name, Open in Browser (HTML files and URLs) and Close.
- It never changes which session the window shows: when your session is the one the user looks at,
  the page shows at once (taking the keyboard focus your terminal had), otherwise when they select
  it. Select a session with `mindal session select` only when the user should look at it now.
- While it is open the user does not see that terminal. Tell them the page is open and that they
  close it with its Close button or Close Session (⌘W on macOS, Ctrl+Shift+W on Windows and
  Linux), which closes the page, not the session. Close it yourself with `mindal view close`
  when it is no longer needed; it succeeds also when the user already closed it.
- Viewers are not kept across a restart of Mindal and go away when their session closes.

### Showing changes

When the user asks to see what you changed, or to review it, show them the diff itself:
`mindal view diff` reads a git diff from stdin and shows it over the session's terminal, file by
file, with steps between the changes, a search, and one or two columns. You write no file for it, and
Mindal runs no git: what you pipe in is what the user sees. All changes of your branch, committed or
not, with the new files (in bash or zsh, from any folder of the repository):

```sh
(
  cd "$(git rev-parse --show-toplevel)" && tmp=$(mktemp -d) && trap 'rm -rf "$tmp"' EXIT &&
    index=$(git rev-parse --git-path index) && { [ ! -f "$index" ] || cp -p "$index" "$tmp/index"; } &&
    export GIT_INDEX_FILE="$tmp/index" && git add --intent-to-add . &&
    git diff --no-color --no-ext-diff --no-textconv --submodule=short --src-prefix=a/ --dst-prefix=b/ --merge-base main
) | mindal view diff "$MINDAL_SESSION_ID" --title "What changed"
```

- The base is the commit your work started from. `--merge-base main` fits a branch made from the
  local `main`. Otherwise put in its place:
  - `--merge-base origin/main` when your branch came from there, or your commits are on `main` itself
    and not pushed (`master` or another branch in the same way);
  - `--merge-base <first commit>^`, the parent of your first commit, when neither fits, also on a
    branch that already held the work of others;
  - `HEAD` for the uncommitted changes alone, and during an unfinished merge, conflicts included;
  - `<merge>^1 <merge>` for a merge commit: the combined diff git makes of it by itself is refused;
  - `"$(git hash-object -t tree /dev/null)"` in a repository without commits, or whose first commit
    is yours.
- Before you show it, check that the diff has your files and no others: run the command with
  `--name-status` after the base and without `| mindal …`. A wrong base gives no error.
- To show a part, to leave out new files that are not yours, or when the diff is too large (over
  16 MB), name paths from the repository's root after the base: `-- src docs`, or
  `-- . ':!package-lock.json'` for everything but a generated file.
- Keep the rest as it is: the options keep the user's git settings from changing the input, and the
  new files are added to a copy of git's index, so never `git add` files only to show them. Git's
  hint about an embedded repository is about that copy too. When `git add` fails on a nested
  repository without a commit, leave it out there: `--intent-to-add . ':!nested'`.
- `--title` is the page's name: say in a few words what the change does.
- The page does not follow your files. After a fix, look at your session's `viewer` in
  `mindal session list --json`. If its `kind` is still `diff`, run the same command again: the page
  shows the new diff and keeps the user's place, folded files and columns. If the user has closed it,
  say that the fix is done and offer to show it: the page would cover the terminal unasked.
- An empty diff, a text that is no diff (`--stat`, `--name-only`) and a cut or edited one are refused
  with exit code 2 and the reason, and a page that is already open stays as it is. The reason
  `the diff is empty` also comes when git itself failed: read what git printed.
- The page has no place for your words. To explain a change, piece by piece, write a markdown file
  with the pieces in ```` ```diff ```` blocks, which colour the added and removed lines, and open it
  with `mindal view open`. For a plain "show me the changes" use `view diff`, not such a file.
- All else is as for `view open`: one viewer in a session, `mindal view close`, and telling the user
  that the page is open and how to close it.

## After a restart of Mindal

When Mindal quits (or the machine restarts) and starts again, every session comes back with its
ID, its parent, its owner and input lock (as they were) and its output, followed by a line
`── restarted · <date> ──`; a session whose shell was running gets a new shell, while sessions
that had exited and `--exec` sessions stay exited. Statuses start `idle`. Your child Claude Code
sessions do not keep working:

- With the setting `restore.enabled` (off by default; it saves only the lines started while it
  is on), a child that ran `claude` comes back resumed: Mindal types `claude --resume <id>` with the child's flags (the task argument is
  dropped) into its new shell. This happens in the background once the new shell shows its
  prompt, and Claude Code then takes a while to start: `session read` the child until it shows
  Claude Code's input box with the resumed conversation, and only then write the next message
  and wait as above. The child waits for a message: a wait before you send one would only time
  out.
- This needs the status line `mindal setup claude` installs (it tells Mindal the Claude session
  id) and a child that got at least one message. Only a plain `claude [flags] [prompt]` line or
  a `claude attach …` line is typed again (and lines of other programs in `restore.commands`, as
  typed); not `claude -p`, `claude --cloud`, `claude -w`/`--worktree`, other `claude` subcommands, a `claude` line with a
  redirection (`>`, `<`) or chained lines (`&&`, `||`, `;`, `|`, `&`), nor a `claude` that had
  exited.
- Otherwise the child is a plain shell again: start a new `claude` there if you still need it.
  A session made with `--exec` gets no new process: it shows
  `Session exited: the app was restarted`.

## Statuses

Statuses are `working`, `blocked`, `done`, `error` and `idle`; the sidebar shows them. Claude Code
(2.1.295 and later), Codex (0.164 and later) and Kiro CLI (3.14 and later) tell Mindal theirs
themselves; older versions of Claude Code and Codex, and Claude Code inside tmux, report through
hooks (`mindal setup claude` and `mindal setup codex` install them), which miss a Claude Code turn
the user stopped. Any program can set one, with a message (an `error`'s says what went wrong).
While you work, tell the user what you are doing: set a short message (a few words) with
`working`, and change it at each step of your task:

```sh
mindal status set "$MINDAL_SESSION_ID" working --msg "reading the parser"
mindal status set "$MINDAL_SESSION_ID" working --msg "fixing the date bug"
mindal status set <s> error --msg "build failed"
```

- The sidebar shows the message as a dim line under your session's name (one line, cut to the
  row's width), so the user sees it without hovering. Keep it short; `idle` shows no line.
- It stays while you go on working, and across a permission prompt or question answered by the
  user or an orchestrator: you need not send it again after each tool call.
- It goes at the end of your turn (`done`, or `idle` when the user stops it), with a new prompt
  (a new turn starts without the old message), when Claude Code ends (`idle`), on
  a `status set` of yours without `--msg`, and when the user opens your `done` session (or an
  agent writes into it). It is never saved.
- `mindal session list` reads it back (STATUS `working: reading the parser`; `status.msg` with
  `--json`).
- `mindal setup claude` pre-approves `mindal status set` for this skill. If setting the message
  still asks for permission, set no more messages in this session and tell the user once
  (running `mindal setup claude` again after an upgrade brings the current pre-approval).
- Set no message when `CLAUDE_JOB_DIR` is set: under Claude Code's background supervisor
  `$MINDAL_SESSION_ID` names the shell that started the supervisor, not your session.

## Session bar

Under the terminal of the selected session the window draws one line, the session bar: for a
Claude Code session, at the right edge, its plan, the model and its reasoning effort, and either
the subscription limits or the money spent, e.g.
`Max 5x │ Opus ◕ high │ 5h ▰▰▰▰▱▱▱▱▱▱ 42% 18:40 │ Week ▰▰▰▰▰▰▰▱▱▱ 67% Fri 18:40` (meter,
percentage used and reset time of each limit) or `API │ Opus ◕ high │ $1.84`. A session with an
empty bar has no line. Claude Code fills it in through its status line command `mindal bar
report` (`mindal setup claude` installs it), which runs after every Claude message. The bar is
cleared when Claude Code ends (its SessionEnd hook, but not `/clear`) and when the session's
program exits; bars are not kept across a restart of Mindal.

```sh
mindal bar show <s>                 # the bar as text, or (empty); --json: all the items
mindal bar set <s> --items '[{"type": "text", "text": "build "}, {"type": "meter", "value": 0.4}]'
mindal bar clear <s>                # empty bar: the line goes
mindal bar customize                # copies the default template to bar.txt, prints its path
```

Any program can draw a session's bar with `bar set`; in a session where Claude Code runs
Mindal's status line, `bar report` replaces the items after Claude's next message.

### Items

`--items` is a JSON array of items, drawn back to back on one line (put spaces into the text):

- `{"type": "text", "text": "Max 5x "}`: the text as written, spaces kept;
- `{"type": "meter", "value": 0.4, "width": 6}`: `value` 0–1 (clamped) as `▰▰▱▱▱▱`; `width` in
  cells, 1–20, default 6; `"style"` is `text` (the `▰▱` characters, the default: a meter without
  `style`, also in `bar show --json`, is text) or `graphic`:
  `{"type": "meter", "value": 0.4, "width": 6, "style": "graphic"}` draws a rounded bar of the
  same length, filled to the value, in the window (`bar show` still prints `▰▰▱▱▱▱`); `color`,
  `title`, `from`/`until` and `width` work on both styles; an unknown `style` is dropped (the
  meter is text), and so is `style` on another item, like any unknown key;
- `{"type": "countdown", "to": 1798761600, "done": "—"}`: the time left until `to` (Unix
  seconds) in whole minutes as `1d 4h`, `2h 15m` or `15m` (`0m` under a minute), redrawn when the
  shown minute changes; `done` (default `—`) once the time is reached;
- `{"type": "time", "at": 1798761600, "day": "auto"}`: `at` (Unix seconds) as the window's local
  time, 24-hour: `18:40` when it is today, `Fri 18:40` on another day; `"day": "never"` always
  shows `18:40` alone;
- `{"type": "separator"}`: `│`, dim;
- `{"type": "spacer"}`: empty space taking the line's free width, e.g. text, spacer, text puts
  the second text at the right edge; several spacers share the free width equally; when the
  line is too narrow they shrink to nothing first, then the line is cut at the right.

A countdown or a time may have `"repeat"` (seconds, 60 to one year): once its time is reached it
moves on to the next `to + k·repeat` (`at + k·repeat`), so a countdown starts again from the full
`repeat` and never shows `done`.

Every item but a separator or a spacer may have `"color"` (`default`, `dim`, `green`, `yellow`, `red`,
`blue`, or a hex colour `#rgb` / `#rrggbb` such as `"#ff8800"`), `"title"` (a tooltip) and
`"from"` / `"until"` (Unix seconds): the item is shown while `from ≤ now < until` (either may be
left out), so a line can switch at a given time without a new `bar set`, e.g. a meter `"until":
T` followed by another `"from": T`. A separator or a spacer takes no other keys. When no item but
separators and spacers is shown, the line goes, as for an empty bar, and `bar show` prints
`(empty)`. At most 64 items; a text or `done` at most 200 characters, a
title at most 500; control characters are removed and unknown keys dropped. `bar set` with a bad
item exits 2 and names it (`items[1]: value must be a number`); `[]` clears the bar. `bar show`
prints the line as the window shows it at that moment (in this computer's local time; a spacer
as two spaces between items, nothing at the line's start or end); `bar show
--json` prints all the items, those outside their `from`/`until` too.

### The bar template

`bar report` draws the bar from a template: the built-in default, or `bar.txt` in Mindal's data
folder once `mindal bar customize` has copied the default there (it prints the path; it keeps a
file that is already there). Edit that file to change the line; Claude Code shows the edit after
its next message, when it runs the status line again. Deleting `bar.txt` brings back the
default; a `bar.txt` copied before a Mindal update keeps its own lines, so delete it (or copy
the new default's lines into it) to get a newer default. The template holds no code: only text
and the blocks below, so a block that needs a new kind of data needs a Mindal update.

One line per plan kind, `kind: line`, and the settings `meters`, `meter width` and `meter
style`; lines starting with `#` and blank lines are ignored. The default:

```text
meters: used
meter width: 10
meter style: text
subscription: {spacer}{plan} │ {model} {effort} │ 5h {5h} │ Week {week}
extra: {spacer}{plan} │ {model} {effort} │ 5h {5h} │ Week {week} │ extra {cost}
api: {spacer}{plan} │ {model} {effort} │ {cost}
cloud: {spacer}{plan} │ {model} {effort} │ {cost}
free: {spacer}{plan} │ {model} {effort} │ 5h {5h} │ Week {week}
```

The leading `{spacer}` puts the line at the right edge of the window.

| Kind | Used for |
| --- | --- |
| `subscription` | a claude.ai subscription (Pro, Max 5x, Max 20x, Team, Enterprise, …; `Subscription` when only the limits tell) |
| `extra` | a subscription with extra usage on; without an `extra` line, the `subscription` line |
| `api` | an API key (`ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `apiKeyHelper`, an Anthropic Console login's `primaryApiKey` in `.claude.json`), unless Claude reports subscription limits; a subscriber with such a key in the environment sees this line until Claude's first answer brings the limits (at start, after `/clear`, on resume) |
| `cloud` | Bedrock, Vertex or Foundry (`CLAUDE_CODE_USE_…`); without a `cloud` line, the `api` line |
| `free` | the free plan; without a `free` line, the `subscription` line |

A plan without a line shows `{plan}` alone; an empty line (`api:`) shows no bar for that plan.
Only the first line of a kind is used: a second one shows as a red item when that line is used.
The spaces right after `kind:` are not part of the line.

In a line, text is shown as written (spaces kept), `│` (U+2502, not `|`) is a separator, and
`{blocks}` are filled in from Claude Code's status line. With 42% of the 5-hour limit used and
its reset at 18:40 (in 2h 15m), 75% of the weekly limit used and its reset on Friday at 18:40
(in 3d 2h), a cost of $1.84, the model Opus at high effort and 63% of the context left, on a Tuesday at 16:25,
with the default settings:

| Block | Shows | Example |
| --- | --- | --- |
| `{plan}` | the plan's name | `Max 5x` |
| `{5h}` | `{5h.meter}`, `{5h.percent}` and `{5h.at}`, a space between | `▰▰▰▰▱▱▱▱▱▱ 42% 18:40` |
| `{5h.meter}` | the part of the 5-hour limit used (left with `meters: left`), `meter width` cells | `▰▰▰▰▱▱▱▱▱▱` |
| `{5h.percent}` | the percentage the meter shows | `42%` |
| `{5h.left}` | the part of the 5-hour limit left | `58%` |
| `{5h.used}` | the part of the 5-hour limit used | `42%` |
| `{5h.at}` | the 5-hour limit's reset time in local time, 24-hour, never with a day | `18:40` |
| `{5h.reset}` | the time to the 5-hour limit's reset, counted down in minutes | `2h 15m` |
| `{week}` | the same for the weekly limit, whose reset time has the weekday when it is not today; also `{week.meter}`, `{week.percent}`, `{week.left}`, `{week.used}`, `{week.at}`, `{week.reset}` | `▰▰▰▰▰▰▰▰▱▱ 75% Fri 18:40` |
| `{cost}` | this Claude session's estimated cost at API prices (not the bill) | `$1.84` |
| `{model}` | the model's name | `Opus` |
| `{effort}` | the model's reasoning effort: `◔ low`, `◑ medium`, `◕ high`, `● xhigh`, `● max` (an unknown level alone); nothing for a model without effort | `◕ high` |
| `{context}` | the part of the context window used (left with `meters: left`), `meter width` cells | `▰▰▰▰▱▱▱▱▱▱` |
| `{context.left}` | the part of the context window left | `63%` |
| `{spacer}` | empty space taking the line's free width (see below) | no text |

- Settings, one line each anywhere in the file: `meters: used` or `meters: left` says what the
  meters (also `{context}`) and `{5h.percent}` / `{week.percent}` show: the part used, growing,
  or the part left, shrinking (`{5h.used}`, `{5h.left}` and `{context.left}` stay as they are);
  `meter width: <1–20>` gives the cells per meter; `meter style: text` draws meters as `▰▱`
  characters and `meter style: graphic` as rounded bars of the same length, filled to the value
  (in the window only: `bar show`, and so the examples here, print `▰▱` for both). Without a
  line: `used`, 10 and `text`. A wrong value or a second line of a setting shows as a red item
  and the default is used. They apply to the template only: meters drawn with `bar set` keep
  their own `width` (default 6), `style` (default `text`) and `value`.
  Meters and blocks live in the template; nothing in it changes the bar's height, text size or
  text colour: those are app settings (see Settings).
- Meters have level colours, the same in both modes: with `meters: used`, yellow at 75% used or
  more and red at 90% or more; with `meters: left`, yellow at 25% left or less and red at 10% or
  less. The limit blocks have a tooltip with what the meter shows and the local reset time
  (`5-hour limit: 42% used, resets Tue 18:40`), `{cost}` one saying it is an estimate.
- When a limit's reset time passes, the line switches on its own to an estimate until Claude's
  next answer brings the real numbers: nothing used (`0%` and an empty meter; `100%` and a full
  meter with `meters: left`, `{….left}` `100%`), no level colour, the next reset 5 hours (7 days)
  after the old one by the clock and in `{….reset}` (`5h 0m` at the reset moment), rolling over
  again; its tooltip says it is an estimate. Each limit item is drawn twice for this: the
  reported one `until` the reset and the estimate `from` it (`bar show --json` lists both).
- A report without a limit window (5h or week) that the session's previous report had keeps
  that window: as it was until its reset time, the estimate after it. The plan, and so the line,
  comes from the current report alone (a session switched to an API key shows
  `API │ Opus ◕ high │ $…`).
- Colours: `{model|blue}` colours a block (and replaces a meter's level colour);
  `{"any text"|red}` is coloured text. Names: `default`, `dim`, `green`, `yellow`, `red`, `blue`;
  or a hex colour `#rgb` / `#rrggbb`: `{plan|#ff8800}`, `{"extra"|#888}`.
- Escapes: in text, `{{` and `}}` are a literal `{` and `}`; inside `{"…"}`, `\"` is `"` and `\\` is `\`.
- Empty blocks vanish: the line is split at `│` and `{spacer}` into parts, and a part whose
  blocks all have no data goes with its text and one separator (`│ 5h {5h}` goes when Claude
  reports no 5-hour limit; the free plan without limits shows `Free`). A part without blocks
  stays, unless it is only spaces at a spacer or at an edge left by a dropped part (in
  `{spacer} │ {model}` the ` ` between `{spacer}` and `│` goes with the `│`). A block without
  data in a part that stays takes one of the spaces around it, so no doubled space is left:
  `{model} {effort}` for a model without effort shows `Opus`, not `Opus ` with a doubled gap,
  and `x{cost} y` shows `x y`.
- Spacers: `{spacer}` takes the line's free width in the window, so `{spacer}{plan} │ …` puts
  the line at the right and `{plan} {spacer} {model} {spacer} 5h {5h}` puts the model between
  the plan and the limit. Several spacers share the free width equally, so a group between two
  of them is centred only when the groups on both sides are equally wide. A spacer bounds parts
  like `│`, but no `│` and no spaces are drawn next to it: text next to a spacer loses its
  spaces, so `{spacer}` may be written with or without spaces around it, and in
  `Week {week} {spacer} {model}` no weekly data leaves the model. When the line is too narrow
  the spacers shrink to nothing first. A spacer takes no colour: `{spacer|blue}` is a mistake.
- Mistakes (an unknown kind or block, a line without `kind:`, an unknown colour, a colour on
  `{spacer}`, a wrong setting, a `{` without its `}`) show as red items, e.g. `{modle?}`, whose tooltip says what is wrong (`bar show <s>
  --json` prints it as `title`); the rest of the line is still drawn. A `bar.txt` that cannot be
  read, is over 64 KB or is not a regular file gives the default with a red item.

To check an edit without waiting for your next message, feed `bar report` a status line JSON of
your own and read the bar in the same Bash call: Claude Code runs the status line again after a
tool result, and the real one then replaces yours. This JSON has limits that reset in 2h 15m and
3d 4h (without `resets_at`, the `.at` and `.reset` blocks and the reset times of `{5h}` and
`{week}` show nothing; a `resets_at` in the past shows the estimate after a reset):

```sh
printf '{"model": {"display_name": "Opus"}, "effort": {"level": "high"}, "cost": {"total_cost_usd": 1.84}, "context_window": {"remaining_percentage": 63}, "rate_limits": {"five_hour": {"used_percentage": 42, "resets_at": %d}, "seven_day": {"used_percentage": 75, "resets_at": %d}}}' $(( $(date +%s) + 8100 )) $(( $(date +%s) + 273600 )) | mindal bar report && mindal bar show "$MINDAL_SESSION_ID"
```

Reported limits mean a subscription, so this JSON never draws the `api` line, and the `cloud`
line only with a `CLAUDE_CODE_USE_…` variable set. To check the `api` line, leave `rate_limits`
out; `ANTHROPIC_API_KEY=x` picks that line in a session without an API key (it only picks the
plan), and `CLAUDE_CODE_USE_BEDROCK=1` in its place picks the `cloud` line:

```sh
printf '%s' '{"model": {"display_name": "Opus"}, "effort": {"level": "high"}, "cost": {"total_cost_usd": 1.84}, "context_window": {"remaining_percentage": 63}}' | ANTHROPIC_API_KEY=x mindal bar report && mindal bar show "$MINDAL_SESSION_ID"
```

Examples of edits to `bar.txt` (change the line of each kind the user wants, usually
`subscription`, and `extra` too, which a subscription with extra usage uses instead):

- Plan at the left, model and effort between the plan and the limits, limits at the right:
  `subscription: {plan} {spacer} {model|blue} {effort} {spacer} 5h {5h} │ Week {week}` →
  `Max 5x  Opus ◕ high  5h ▰▰▰▰▱▱▱▱▱▱ 42% 18:40 │ Week ▰▰▰▰▰▰▰▰▱▱ 75% Fri 18:40` (`bar show`
  prints each spacer as two spaces; the model is centred only if the plan and the limits are
  equally wide).
- The whole line at the left, as before Mindal had spacers: drop the leading `{spacer}`:
  `subscription: {plan} │ {model} {effort} │ 5h {5h} │ Week {week}` →
  `Max 5x │ Opus ◕ high │ 5h ▰▰▰▰▱▱▱▱▱▱ 42% 18:40 │ Week ▰▰▰▰▰▰▰▰▱▱ 75% Fri 18:40`.
- Add the context left:
  `subscription: {spacer}{plan} │ {model} {effort} │ 5h {5h} │ Week {week} │ Context {context.left}`
  → `Max 5x │ Opus ◕ high │ 5h ▰▰▰▰▱▱▱▱▱▱ 42% 18:40 │ Week ▰▰▰▰▰▰▰▰▱▱ 75% Fri 18:40 │ Context 63%`.
- Show the time to each reset instead of its clock time:
  `subscription: {spacer}{plan} │ {model} {effort} │ 5h {5h.meter} {5h.percent} {5h.reset} │ Week {week.meter} {week.percent} {week.reset}`
  → `Max 5x │ Opus ◕ high │ 5h ▰▰▰▰▱▱▱▱▱▱ 42% 2h 15m │ Week ▰▰▰▰▰▰▰▰▱▱ 75% 3d 2h`.
- Always show the cost (the `extra`, `api` and `cloud` lines already do):
  `subscription: {spacer}{plan} │ {model} {effort} │ 5h {5h} │ Week {week} │ {cost}` and
  `free: {spacer}{plan} │ {model} {effort} │ 5h {5h} │ Week {week} │ {cost}` →
  `Max 5x │ Opus ◕ high │ 5h ▰▰▰▰▱▱▱▱▱▱ 42% 18:40 │ Week ▰▰▰▰▰▰▰▰▱▱ 75% Fri 18:40 │ $1.84`.
- Meters of the part left, 6 cells: change the setting lines to `meters: left` and
  `meter width: 6` → `Max 5x │ Opus ◕ high │ 5h ▰▰▰▱▱▱ 58% 18:40 │ Week ▰▰▱▱▱▱ 25% Fri 18:40`.
- Meters drawn as bars: change the setting line to `meter style: graphic` (or add that line: a
  `bar.txt` copied before this setting existed has none); the window draws each meter as a
  rounded bar, while `bar show` prints the same `▰▱` line as before.

### A status line of the user's own

Claude Code runs one status line command. `mindal setup claude` keeps a status line the user
already has. Unless that command already runs `bar report`, the session bar then stays empty,
and the setup prints a command to use instead, which keeps the user's output and feeds the bar.
Its shape, with the shim's full path (`$MINDAL_BIN/mindal` in a session) and the user's command
filled in:

```sh
input=$(cat); { [ -z "$MINDAL_SESSION_ID" ] || printf '%s' "$input" | '/path/to/bin/mindal' bar report; } >/dev/null 2>&1; printf '%s' "$input" | { <the user's command>
}
```

It goes into `statusLine.command` of `settings.json` in `$CLAUDE_CONFIG_DIR` or `~/.claude`
(`setup claude` prints it JSON-encoded, ready to paste there). `MINDAL_SESSION_ID` is inherited:
there is nothing to pass. Outside Mindal it runs only the user's command.

## Settings

Mindal's app settings are in `settings.yaml` in its data folder (Mindal creates it with the
defaults and comments at its first start; a file of an older Mindal without the newer keys gives
them their defaults). Where each bar setting lives: the bar's height, text
size and text colour are here (`mindal settings`); its meters and blocks are in the bar template
(`bar.txt`, see above).

```sh
mindal settings                         # the file's path, each value with its default and range, problems
mindal settings set bar.height 30       # changes one value, keeping the file's comments
mindal settings set bar.color '#ffffff'
mindal settings set restore.enabled true              # true or false
mindal settings set notifications.statuses blocked,done   # a list: words separated by commas (or '[blocked, done]')
mindal settings set notifications.statuses ''         # the empty list
```

| Key | Default | Value |
| --- | --- | --- |
| `bar.height` | 28 | the session bar's height, a whole number of px from 20 to 48 |
| `bar.font-size` | 12 | the session bar's text size, a whole number of px from 9 to 20 |
| `bar.color` | `#d4d4d4` | the colour of the bar's text without a colour of its own, `#rgb` or `#rrggbb`; dim text, separators and the level colours keep theirs |
| `restore.enabled` | `false` | `true` types the commands that were running when Mindal quit into the sessions' new shells after a restart |
| `restore.commands` | `[claude]` | the programs whose command lines are kept for that, a list of program names |
| `notifications.statuses` | `[]` | the statuses that raise a system notification when a session not looked at reaches one: a list of `blocked`, `done` |
| `notifications.sound` | `false` | `true` makes the notifications play a sound |
| `terminal.font-family` | `Menlo, Monaco, "Cascadia Mono", Consolas, "DejaVu Sans Mono", monospace` | the terminal's font list (CSS `font-family`) |
| `terminal.font-size` | 13 | the terminal's text size, a whole number of px from 6 to 48 |
| `terminal.theme` | `dark` | the terminal's colours: `dark`, `light`, or `<name>` for `themes/<name>.json` in the data folder |
| `terminal.shell` | `default` | the shell of new shell sessions: `default` (the OS default), `pwsh`, `powershell`, `cmd`, `git-bash`, `wsl` (the last four on Windows only), or a shell's path or command line (`/opt/homebrew/bin/fish`, `/bin/bash --noprofile`); running sessions keep their shell |

The open window applies a saved change at once; both commands work without a running Mindal.
`settings set` refuses an unknown key or a wrong value (exit 2) and writes nothing. It also
refuses a `settings.yaml` that does not parse (a half-done hand edit): it names the YAML problem
and its line and leaves the file as it is; show that error to the person rather than rewriting
the file. A hand edit with a problem shows a message at the bottom of the window, and
`mindal settings` lists the problems: a wrong value gives that setting's default, broken YAML
gives all the defaults, and an unknown key is only reported.
`mindal settings --json` prints `{"path", "values", "errors"}`, with the values under the file's
keys: `{"bar": {"height": 28, "font-size": 12, "color": "#d4d4d4"}, "restore": {"enabled": false,
"commands": ["claude"]}, …}`.
In the file a colour needs quotes (`color: "#ffffff"`): unquoted, `#` starts a comment. A list is
a YAML sequence (`statuses: [blocked, done]`), `true`/`false` are written bare.

A theme file (`<data folder>/themes/<name>.json`, used with `terminal.theme <name>`) is a JSON
object of colours, each `"#rgb"` or `"#rrggbb"`: `background`, `foreground`, `cursor`,
`cursorAccent`, `selectionBackground`, `selectionForeground` and the 16 ANSI colours `black`,
`red`, `green`, `yellow`, `blue`, `magenta`, `cyan`, `white`, `brightBlack`, `brightRed`,
`brightGreen`, `brightYellow`, `brightBlue`, `brightMagenta`, `brightCyan`, `brightWhite`, and
`base`: `"dark"` or `"light"`, the built-in theme the colours it leaves out (or gets wrong) come
from. Without `base`, a light `background` gives `light` and anything else `dark`. Edits apply at
once.

```json
{ "base": "light", "background": "#fdf6e3", "foreground": "#586e75", "red": "#dc322f" }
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

Other commands: `mindal events` prints events as JSON lines until interrupted
(`settings.changed` carries the settings in use and the file's problems;
`workspaces.reordered` carries `{order}`, the workspace IDs in their new order; a workspace's
session order is `sessions` of `workspace.updated`: compare it with the previous array, because
that event has other causes too);
`mindal <command> --help` describes each command.
