# Mindal

An open, cross-platform terminal for working with agents. A sidebar lists workspaces and their
sessions; the terminal of the selected session is on the right. Agents running in sessions
(primarily Claude Code) use the `mindal` CLI to create sessions, drive them and wait for their
statuses, which the sidebar shows.

Status: first version. Installers are on the
[Releases](https://github.com/ejector/mindal/releases) page; it also runs from source. See [the design](docs/plans/2026-12-07-mindal-design.md),
[`ARCHITECTURE.md`](ARCHITECTURE.md) and, for contributors and agents, [`AGENTS.md`](AGENTS.md).

## Download

Get the file for your system from the latest release on the
[Releases](https://github.com/ejector/mindal/releases) page. The builds are not signed, so each
system warns on the first start:

- **macOS** (Apple Silicon only): `Mindal-<version>-arm64.dmg`. Open it and drag Mindal to
  Applications. macOS refuses to open an app from an unknown developer (or says it is damaged):
  run `xattr -cr /Applications/Mindal.app` once, or try to open Mindal, then go to System
  Settings → Privacy & Security and click Open Anyway (since macOS 15, right-click → Open no
  longer skips this check).
- **Windows** (x64): `Mindal-Setup-<version>.exe`. SmartScreen says "Windows protected your PC":
  click More info → Run anyway.
- **Ubuntu / Debian** (x64): `mindal_<version>_amd64.deb`, installed with
  `sudo apt install ./mindal_<version>_amd64.deb`; Mindal appears in the applications menu.
- **Other Linux** (x64): `Mindal-<version>.AppImage`: `chmod +x Mindal-<version>.AppImage`, then
  run it.

There is no automatic update: to update, download the new version and install it over the old
one. Data (workspaces, sessions, history) stays in the data folder (see below).

## Run from source

Requirements:

- Node.js 20.19 or newer
- macOS (Linux and Windows are supported by the code but not yet verified, see below)


```sh
npm install
npm start      # builds, then opens the window
```

The first launch creates a workspace `default` in your home folder with one shell session (your
login shell; PowerShell on Windows; another shell with the `terminal.shell` setting, see
[Choosing the shell](#choosing-the-shell)). Closing the window does not quit: the sessions keep
running and the window comes back from the tray icon or the dock (on Linux the window is
minimized). Quit from the tray menu or the app menu (⌘Q / Ctrl+Shift+Q); with running sessions
Mindal asks `N sessions are running. Quit?`. On the next start every workspace and session comes
back with its previous output, a `── restarted · <date> ──` line and a new shell in the last
folder (the shell `terminal.shell` names then, or the session's own shell, see
[Choosing the shell](#choosing-the-shell)); programs started with `--exec` are not restarted.
With `restore.enabled` on, Claude Code sessions come back too (see
[Restarting programs](#restarting-programs)).

Closing a workspace from the window (its `×` or the right-click menu) always asks first, so a
mis-click cannot remove it: `Close workspace "main"?` with the programs still running in it, or
a note that its sessions will be closed. Closing a session (its `×`, the right-click menu, or
⌘W / Ctrl+Shift+W) that has helpers (sessions under it in the tree, see below) always asks
whether to close them too: `Close session "lead"? This session has 3 helper sessions. Close them
too?`, followed by the programs still running in the session or its helpers. `Close All` (the
default, Enter) closes the session and all its helpers at any depth; `Close Only This Session`
closes it alone, and its helpers move up a level; `Cancel` (Esc) keeps everything. A session
without helpers asks only when a program other than the shell runs in it, e.g.
`Close session "shell"? "claude" is still running.`; an idle shell or an exited session closes
at once. `mindal session close` and `mindal workspace close` never ask.

A session closed by mistake comes back like a closed browser tab: `Reopen Closed Session` in the
File menu, ⌘⇧T on macOS or Ctrl+Alt+Shift+T on Windows and Linux (Ctrl+Shift+T stays New Session
there), brings back the newest session closed in the window (its `×`, the shortcut, the menus) and
selects it; with nothing to reopen it does nothing. An agent brings back a session it closed with
`mindal session reopen <s>` (the closed session's ID); the shortcut never brings back a close made
through the CLI. A reopened session comes back under the same ID, in its workspace at its old place
in the tree (under its parent when that one is still open, else at the top level; never back into a
split), with its name, folder, owner and the output it had, then a `── reopened · <date> <time> ──`
line and a new shell in its folder (chosen as after a restart). When Claude Code ran in it (also
as its `--exec` program), `claude … --resume <id>` is typed at the new shell's first prompt, whatever `restore.enabled`
says; no other program is run again.
Helpers closed with it (`Close All`, `--with-helpers`) come back with it in their tree, and helpers
that moved up a level when it closed alone move back under it (except one that has moved to
another workspace since: it stays there). Mindal remembers the newest 20
closes made in the window and, apart from them, the newest 20 made through the CLI, also across a
restart; closing a workspace forgets the closes in it (a workspace cannot be reopened).

Right-click a session in the sidebar to rename, split or close it (or move it out of its split, or
to another workspace with Move to Workspace),
or a workspace to add a session to it, rename or close it.

Sessions form a tree: a session an agent creates with `mindal session new` from inside its own
session is shown under that session, indented, and its own helpers under it (a session it opens
with `--split-of` alone is placed as Split Session places it, below). A session with
children has a fold arrow (▸/▾; Left and Right on the focused sidebar fold and unfold); the fold
is kept across a restart, and a folded session shows the blocked or done status of a hidden
session below it. Closing a session with `Close Only This Session` or a plain `mindal session
close` keeps its children: they move up one level, in place; `Close All` and `mindal session close
--with-helpers` close them with it (all its helpers, at any depth). A split helper opened off a
session (Split Session, or `--split-of` alone) sits beside it, so it is not one of its helpers and
does not close with it. A dragged session moves with its children among
its siblings, or to another workspace: dropped on the workspace's name it goes last there, dropped
on the upper or lower half of a top-level session there it goes before or after it. Its program
keeps running, and a name already used there gets `-2`, `-3` ….

Several sessions can be shown side by side in a split. Split Session (⌘\ / Ctrl+Shift+5, the
View menu, the Split Session button at the right of the title bar, or a session's right-click
menu) opens a new shell in the session's current folder (the selected one, or the one
right-clicked; its own shell when it has one, given by `--shell` or by splitting such a session)
to the right of it and focuses it; in the sidebar it comes after that session and its children, at
the same level. The button, a rectangle split in two, shows the shortcut in its tooltip; it is
dimmed while no session is left to split. A
split takes any number of panes, each an ordinary session with its own sidebar row, status, bar
and lock. Selecting any of them (a click, the keyboard, ⌘J, `mindal session select`) shows the
whole split and focuses that pane; Focus Next / Previous Pane (⌥⌘→ / ⌥⌘←, Alt+Right / Alt+Left
on Windows and Linux) or a click moves the focus, and typing, ⌘W and the title follow the
focused pane. Drag the divider between two panes to change their widths. Split With (a
session's right-click menu) lists the other sessions of its workspace: the one you pick is shown
beside the right-clicked session, right after it in its split (or in a new split of the two),
unless the right-clicked session is in no split and the picked one is in one, then it joins the
picked one's split instead; the right-clicked session is then selected and focused. Move Out of Split
(right-click menu) or `mindal session unsplit` takes a session out: it keeps running and is shown
alone, and a split left with one session ends; closing a pane gives its width to the others. In
the sidebar the sessions of a split carry a mark with the split's number in its workspace, and
the rows of the split shown are tinted. A blocked or done status is reset only when you focus
that pane, not while it is merely visible. Splits and their widths are kept across a restart.
Agents open sessions in a split with `mindal session new --split-of <s>`. Without `--parent` or
`--top` such a session lands in the sidebar where Split Session puts it (after `<s>` and its
children, at the same level) and belongs to the session it is shown under, or to you when it is
at the top level (then it is not locked); the agent that opened it is its owner only when `<s>` is
that agent's child. The window shows the new pane at once only when that session is the one you
look at, and your selection and focus stay where they are. `mindal session join <s> --split-of
<t>` puts a session that is already open into `<t>`'s split, right after `<t>` (or makes a new
split of the two), with equal widths; a session in another split leaves it (a split left with one
session ends). Only the split changes: the session keeps its sidebar place, parent and lock.

The same menus list the recent Claude Code conversations of that folder (a workspace's folder, or
the session's own) in a `Claude Sessions` submenu, newest first by activity (as `claude --resume` orders them), up to 200
(the list scrolls), each with its title and age. `New` at the top starts a plain `claude` the same
way (a new session, or the idle shell). Click a row to run `claude --resume <id>`: from a workspace's menu in a new session;
from a session's menu in that session when its shell is idle (in bash, zsh, fish and PowerShell with
Mindal's shell integration the line you had typed there is cleared first), else in a new session beside it. If that conversation already runs in another
Mindal session, the click switches to that session instead. This works for the conversation id
Claude is running under now, and only where the status line reports of `mindal setup claude` are
installed, since Mindal learns the id from them; a conversation resumed this way may get a new id.
A conversation that runs in the background (under Claude Code's background supervisor, see
[Background sessions](#background-sessions)) counts as open where a `claude attach` of it runs,
and the click switches there; where none runs, the click types `claude attach <job id>` instead
of `claude --resume` (which Claude Code refuses for a session running in the background).

Search Claude Conversations… (⌘⇧F / Ctrl+Shift+F, or the Edit menu) finds a conversation by what
was said in it, in every project Claude Code has worked in. It searches your prompts (also those
typed while Claude was working, the arguments of slash commands and `!` commands) and Claude's
answers; it does not search titles, what tools were given or returned, Claude's thinking or the
transcripts of subagents. Type a few words: a conversation is found when all of them occur in it, in
any order, not necessarily in one message. A word is found inside a longer one too, `"…"` finds an
exact phrase, and upper and lower case are the same. Each result shows the conversation's title,
folder and age and the text around the found words; conversations with all the words in one message
come first, the newest at the top. Up and Down pick one, Enter or a click opens it, Esc closes the
search.

A conversation already open in a Mindal session is switched to. As with the submenu, Mindal knows
that from the status line reports `mindal setup claude` installs, or when the `claude` command line
in that session named the conversation; otherwise a second `claude` starts. Any other conversation
is resumed (`claude --resume <id>`, or `claude attach <job id>` when it runs in the background) in a
new session in its own folder, in the workspace of that folder or of its closest parent, else in the
selected workspace. `folder deleted` marks a conversation whose folder no longer exists (a removed
git worktree); it is resumed in the workspace's folder instead. The search only reads Claude Code's
files: it writes no index and sends nothing anywhere, and what it has read stays in Mindal's memory
until 5 minutes after the last search.

## Links in the terminal

Hold ⌘ (Ctrl on Windows and Linux) and click a web address or a file's path printed in a
terminal; it is underlined while the key is held and the pointer is over it. Without the key a
click does what it always did.

- An `http://` or `https://` address opens in your default browser.
- A path opens in a viewer over that session (see
  [Showing pages over a session](#showing-pages-over-a-session)): markdown rendered, an HTML page
  (without its scripts), text (source code, logs, settings) with line numbers, pictures, sound and
  video. Any other file and folders are only shown in Finder (or your system's file manager), never
  opened or run.
- Only paths of files and folders that exist are links. Absolute, `~/…` and relative paths and
  bare file names work; a relative one is looked up in the session's current folder, then in the
  root of its git repository, then in the workspace's folder. A folder needs a separator (`src/`).
- A position after the path is part of the link (`src/main.ts:42:7`, `main.ts(42,7)`,
  `"main.py", line 42`): a text file opens there, the line marked. Rendered markdown and HTML open
  at their top.
- A link wrapped over several rows is one link; a program's own line break ends it.
- It works in programs that use the mouse too (Claude Code's fullscreen mode, vim): they do not
  get the click that opens a link.
- Hyperlinks a program makes itself (OSC 8, such as `ls --hyperlink`) open the same way.
- On Windows a path on a network server is a link only when the workspace's folder is on that
  server; in a WSL session a Linux path is one only under `/mnt/<drive>/`.

## The `mindal` CLI

Every session gets the `mindal` command on its `PATH`: Mindal writes a small shim to
`<data folder>/bin/mindal` (`mindal.cmd` on Windows), puts that folder first on `PATH`, and the
shell integration puts it first again after your shell's startup files. Sessions also get
`MINDAL_SOCKET`, `MINDAL_SESSION_ID` and `MINDAL_WORKSPACE_ID`, so `mindal` inside a session
always talks to the Mindal that runs it. `MINDAL_WORKSPACE_ID` is the workspace the session started
in: a running program keeps it when its session moves to another workspace, so inside a session run
`mindal session new` without `--workspace` (it uses the session's current workspace).

From a terminal outside Mindal, call the shim by its full path, e.g. on macOS:

```sh
~/Library/Application\ Support/mindal/bin/mindal session list
```

A session is given by its ID (`s_…`) or by its name with `--workspace <W>` (a workspace ID or
name). Every command takes `--json` (machine-readable output; errors as
`{"error": {"code", "message"}}`) and `--help`.

| Command | What it does |
| --- | --- |
| `mindal workspace list` | list workspaces |
| `mindal workspace new <name> [--cwd dir]` | create a workspace (default folder: the current one); prints its ID |
| `mindal workspace rename <W> <name>` | rename a workspace |
| `mindal workspace move <W> --to N\|last` (or `--before X`, `--after X`) | move a workspace in the list; `--to` is its final 1-based position |
| `mindal workspace close <W>` | close a workspace and its sessions |
| `mindal session list [--workspace W]` | list sessions with their state and status (`--json` also gives each one's `split`, an ID or null, `splitPlace`, its 1-based place from the left, `shell`, its own shell or null when it follows `terminal.shell`, and `viewer`, the page shown over it or null) |
| `mindal session new [--workspace W] [--name n] [--cwd dir] [--exec "cmd" \| --shell sh] [--parent s \| --top] [--split-of s]` | start a shell (or a program with `--exec`); prints its ID. Inside a session `--workspace` may be left out: the workspace of the `--split-of` (else `--parent`) session given by ID, else the one the calling session is in now; outside a session it is required. The shell is `terminal.shell`'s, or with `--shell` one of the same values (`default`, `pwsh`, `cmd`, `git-bash`, a path or command line, …) kept as the session's own; a `--shell` that cannot be found is an error and no session is made, and `--shell` with `--exec` is a usage error. A `--split-of` session without `--shell` gets the own shell of the session it splits, if it has one. A session created from inside another session belongs to it, starts locked for the user and is shown under it (when in the same workspace); `--parent` shows it under another session, `--top` at the top level; `--split-of` shows it side by side with that session, right after it in its split (or in a new split of the two); without `--parent`/`--top` it is placed as the window's Split Session places it (after that session's block, at its level) and belongs to the session it is shown under, or to the user at the top level |
| `mindal session read <s> [--lines N]` | print what the session's terminal shows (the last N lines) |
| `mindal session write <s> "text" [--timeout sec]` | type text into the session. It never presses Enter: run `mindal session press <s> enter` next |
| `mindal session press <s> <key>` | press `enter`, `tab`, `esc`, `backspace`, `delete`, `up`, `down`, `left`, `right`, `home`, `end`, `pgup`, `pgdn`, `space` or `ctrl+<letter>` |
| `mindal session wait <s> --status done[,blocked,error,idle] [--timeout sec]` | wait until the session's agent reports one of the statuses; prints the one reached (`idle`: a turn that you stopped or an agent that ended, not one that is only starting) |
| `mindal session wait <s> --exit [--timeout sec]` | wait until the session's program exits; prints its exit code (and exits 0) |
| `mindal session rename <s> <name>` | rename a session |
| `mindal session move <s> --to N\|last` (or `--before X`, `--after X`) | move a session (with its children) among its siblings, the sessions with the same parent; `--to` is its place among them, not its `position` in `session list --json` |
| `mindal session move <s> --to-workspace W [--to N\|last]` (or `--before X`, `--after X`) | move a session (with its children) to another workspace while its program keeps running: it becomes a top-level session there, last or at the given place among the top-level sessions of `W`. A name already used in `W` gets `-2`, `-3` … (children too), so use IDs after a move. A split goes along when all its sessions move; otherwise the moved ones leave it. When `W` is the session's own workspace, nothing changes without a place, and with one it is the move among siblings above |
| `mindal session close <s> [--with-helpers]` | close a session (its processes are stopped); its children move up a level, or, with `--with-helpers`, close with it at any depth. Never asks |
| `mindal session reopen [<s>]` | bring back a closed session under its ID (`<s>`: the closed session's ID; without it the newest close): at its place, with its output, a `── reopened ·` line, a new shell and Claude Code resumed when it ran there; helpers closed with it come back too. Prints the ID of `<s>` (or of the close's top session); the window's selection stays |
| `mindal session unsplit <s>` | take a session out of its split; it keeps running, and a split left with one session ends |
| `mindal session join <s> --split-of <t>` | show an open session side by side with `<t>`: it goes right after `<t>` in its split (or into a new split of the two) and the widths become equal; a session in another split leaves it. Its sidebar place, parent and lock stay |
| `mindal session select <s>` | select a session in the window (its parents unfold; a hidden window is shown without taking the focus) |
| `mindal view open <s> <file\|url> [--line n[:column]] [--js]` | show a markdown file, an HTML file, any other text file (code, a log) or an `http(s)` URL over the session's terminal (see [Showing pages over a session](#showing-pages-over-a-session)); a relative path is taken from the current folder; `--line` scrolls to a line of a text file and marks it; `--js` runs an HTML file's own scripts. Another `view open` replaces the session's viewer; prints its kind and target |
| `<diff> \| mindal view diff <s> [--title T]` | show a git diff from stdin over the session's terminal (see [Showing changes](#showing-changes)); run again, it shows the new diff in the open page. Refuses, with the reason, an empty diff, a text that is no diff, a combined diff (of a merge) and one over 16 MB; prints `diff` and the title |
| `mindal view close <s>` | close the session's viewer; succeeds also when it shows none |
| `mindal status set <s> <working\|blocked\|done\|error\|idle> [--msg text]` | set a session's status (shown in the sidebar); the message shows as a dim line under the session's name (none for `idle`), until a status set without `--msg` (or with `--msg ''`), the end of the agent's turn, a new prompt, Claude Code ending, or the user opening a `done` session or an agent writing into it clears it |
| `mindal bar set <s> --items '<json>'` | set the line the window shows under the session's terminal: a JSON array of `text`, `meter`, `countdown`, `time`, `separator` and `spacer` items (a spacer takes the line's free width; a meter with `"style": "graphic"` is drawn as a bar instead of `▰▱`; `mindal bar set --help` lists their fields) |
| `mindal bar show <s>` | print a session's bar as text (`--json`: its items) |
| `mindal bar clear <s>` | clear a session's bar |
| `mindal bar report` | Claude Code's status line command (`mindal setup claude` installs it): draws the plan and the limits or the cost in the session's bar |
| `mindal bar customize` | copy the default bar template to the data folder (`bar.txt`) for editing, and print its path |
| `mindal events [--workspace W]` | print one JSON line per change until interrupted |
| `mindal settings` | print the app settings (`settings.yaml`): its path, each value with its default and range, and the file's problems |
| `mindal settings set <key> <value>` | change one setting in `settings.yaml`, keeping its comments (e.g. `bar.height 30`); refuses an unknown key, a wrong value or a file that does not parse |
| `mindal skill show` | print the instructions for agents |
| `mindal setup claude` | install the Claude Code skill, status hooks and the status line (session bar) |
| `mindal setup codex` | install Mindal's status hooks into Codex (`hooks.json`); see [Codex](#codex) |

Exit codes: `0` success, `1` error or timeout, `2` invalid arguments, `3` session or workspace
not found or ambiguous, `4` Mindal is not running.

## Showing pages over a session

An agent can show you a page over a session's terminal with `mindal view open <s> <file|url>`: a
report or a plan it wrote for you, code or a log at a line (`--line 42`), or the page of a dev server
it started; and the changes it made (see [Showing changes](#showing-changes)). A click on a file's
path in the terminal opens it here too (see [Links in the terminal](#links-in-the-terminal)).

- What shows: a markdown file (`.md`, `.markdown`) rendered in the terminal theme's colours
  (tables, code blocks, pictures; raw HTML in the file shows as text, and a fenced `diff` block
  colours its added and removed lines); an HTML file (`.html`, `.htm`) as it is authored; any other
  text file (source code, settings, logs, diffs, and markdown over 8 MB) as text; an `http://` or
  `https://` URL as a web page. A path clicked in the terminal also shows pictures, sound and video;
  `mindal view open` refuses those, and both refuse other binary files.
- Text shows read-only in the terminal's font and theme, with line numbers, which are never copied.
  Files up to 1 MB are highlighted by their name or `#!` line. A line given by `--line 42:7` or a
  click on `main.ts:42:7` is scrolled to the middle and marked, its column too; the same file
  opened again goes to the new line, or stays where it is without one. Long lines scroll sideways;
  the Wrap button at the bottom, or the `w` key, wraps them at the pane's width and back.
  Text is read as UTF-8, or as UTF-16 with a byte order mark.
- Search in text: ⌘F on macOS, Ctrl+F on Windows and Linux, or the Find button at the bottom. Upper
  and lower case are the same. Every match is marked, and the count says which one you are at.
  Typing goes to the first match from the top of the view on, in a log at its end to the last one;
  Enter and Shift+Enter (also ⌘G and ⌘⇧G, F3 and Shift+F3, which open the field too) go to the
  next and the previous one. Going to a match pauses a followed log. Esc closes the field. Of a
  large file shown in part, that part is searched, and the count says so. Rendered markdown, HTML
  pages and web pages have no search: Mindal runs nothing in them, and ⌘F / Ctrl+F there is the
  page's own key.
- A log opens at its end and follows the file: new lines show within about a second. A log is told
  by its name: `.log`, `.out`, `.output` or `.err`, also with a rotation's ending (`app.log.1`,
  `app.log.2026-12-29`), and `syslog`, `*_log`, `*-log`. Scrolling up pauses: the text stays still,
  and the line at the bottom counts the new lines. Resume, the End key or scrolling to the end
  follows again. A log opened at a line starts paused. Any other text opens at its top and is
  followed once you scroll to its end.
- A file of any size opens. Up to 50 MB and 500,000 lines it is shown whole. Of a larger one you see
  a part of that size, with its true line numbers and a note at the bottom: a log's last part,
  another file's first part, or the part around the given line. Go to end (or the End key) goes to
  the file's real end and follows it from there.
- The viewer covers the session's terminal; the session bar under it stays. The terminal keeps
  running and keeps its size underneath. In a split it covers only that session's pane: the
  other panes stay usable. A viewer opened on a session you are not looking at shows when you
  select that session; opening one never changes your selection.
- A strip at the top names the file or the URL; a click on the name brings back the page that
  was opened after you followed a link. Open in Browser (HTML files and URLs) opens the page in
  your default browser (an HTML file by its own `file://` address; after a link to a markdown
  file, the file that was opened). Close closes the viewer.
- Close it with its Close button, Close Session (⌘W / Ctrl+Shift+W, or the menu item) while its
  pane is the focused one (this closes the viewer, not the session), or `mindal view close <s>`.
  After you close it, the keyboard focus is back in the terminal.
- Keys: while the viewer has the keyboard focus, keys go to the page (scrolling, its own keys);
  the app's shortcuts (New Session, Next Session, Split Session, the pane keys, zoom, …) work as
  from the terminal, and Copy copies the text selected in the page. Wherever the window would put
  the focus in the terminal (selecting the session, focusing its pane), it goes to the viewer, so
  your keys never go unseen into the covered terminal.
- Links: a link to another markdown or HTML file in the page's folder opens in the viewer, a
  picture or a text file (a source file, a log) shows as a browser tab shows it; a web link opens
  in your default browser. A file page can load the files in its own folder and below (pictures,
  CSS, fonts) and web resources (a CDN stylesheet or font), never a local file outside that folder
  (when that folder is the root or your home folder, only the file itself).
- A file viewer follows its file: when the agent rewrites it, the page shows it within about a
  second, keeping its scroll position. When a text file is deleted, its text stays, with a note,
  until the file is back. A URL page is not reloaded on its own (a dev server
  reloads its page itself). A URL that cannot be reached, a site that refuses to be shown in a
  frame, or a page that redirects to another site (another host or port, or `http` to `https`)
  shows an error in the viewer; Open in Browser still works.
- Isolation: the page runs in a sandboxed frame with an origin of its own, with no access to
  Mindal or the app's page. An HTML file's own scripts run only with `--js`; a URL page runs its
  scripts with its server's origin, as in a browser tab. A text file shows in a page of Mindal's
  own, which can read that file alone.
- A viewer lives only while Mindal runs: it shows again after the window reloads, but goes away
  when its session closes and is not kept across a restart or brought back by reopening the
  session.

Agents learn the command from the skill (`mindal skill show`). After upgrading from a Mindal
without the viewer, or with one that showed no code, logs or changes, run `mindal setup claude`
again: the installed skill's description then names them, so Claude Code loads the skill when you ask
it to show you a report, a plan, a page, a line of code, a log or what it changed.

### Showing changes

`mindal view diff <s>` shows a git diff over a session's terminal, so that an agent can show you the
changes it made: ask it to "show me the changes". What it runs (you can too, in bash or zsh, from any
folder of the repository) shows all changes of a branch, committed or not, with its new files:

```bash
(
  cd "$(git rev-parse --show-toplevel)" && tmp=$(mktemp -d) && trap 'rm -rf "$tmp"' EXIT &&
    index=$(git rev-parse --git-path index) && { [ ! -f "$index" ] || cp -p "$index" "$tmp/index"; } &&
    export GIT_INDEX_FILE="$tmp/index" && git add --intent-to-add . &&
    git diff --no-color --no-ext-diff --no-textconv --submodule=short --src-prefix=a/ --dst-prefix=b/ --merge-base main
) | mindal view diff "$MINDAL_SESSION_ID" --title "What changed"
```

The base is the commit the work started from. In place of `--merge-base main`: `--merge-base
origin/main` when the branch came from there or the commits on `main` are not pushed, `--merge-base
<first commit>^` for the work since that commit, `HEAD` for the uncommitted changes alone,
`"$(git hash-object -t tree /dev/null)"` in a repository without commits. To show a part, name paths
from the repository's root after the base, e.g. `-- src docs`. The options keep your git settings from
changing what git writes. The files that git does not track yet, which `git diff` leaves out, are added
to a temporary copy of git's index; the index itself stays as it is.

- The files stand under each other, each under its name, which stays at the top while you read the
  file: `New`, `Deleted`, `Renamed`, `Binary` and the like beside it, the added and removed lines
  counted at the right. A click on the name folds the file and unfolds it.
- The bar at the top: the files with the diff's counts, the previous and the next change (`3 of
  41`), Two columns, Wrap and Find. A click on the files, or `f`, lists them; arrows and Enter or a
  click go to one, Esc closes the list. `]` and `[` go to the next and the previous change, and pass
  the changes of folded files by. `s` shows the old and the new file side by side and back, `w`
  wraps long lines.
- Code is highlighted by the file's name, except in a file with over 500 KB of changes. A line over
  1,000 characters is cut, with a button at its end that shows the rest.
- The search (⌘F / Ctrl+F) works as in a text file, over the whole diff; going to a match in a
  folded file unfolds it, and what matches in a cut line's hidden end counts as one match, marked on
  the button. After Esc the page stays at the match.
- Select with the mouse over any distance: by dragging, which scrolls the page at its edges, or by a
  click at one end and Shift+click at the other; a double click selects a word, a triple click a line,
  and Select All (⌘A / Ctrl+A) the whole diff, folded files too. What is copied is the code alone,
  without the line numbers and without `+` and `-`; between two files their lines are parted by the
  next file's path. In two columns a selection stays in the column it began in.
- When the agent runs the command again, the open page shows the new diff and stays where you are,
  with the same files folded, the same columns and the same wrapping.
- The diff is kept in memory only, until the page is closed. The page can read that diff alone, and
  HTML in it shows as text.

## Agent statuses

The sidebar, the badge, the notifications and `mindal session wait` show what an agent is doing:
`working`, `blocked` (it needs you), `done`, `error` or `idle`. Two things tell Mindal:

- **The agent itself.** Claude Code 2.1.295 and later, Codex 0.164 and later and Kiro CLI 3.14 and
  later state their status to the terminal (the Program Status Protocol, OSC 7501), at each change.
  Mindal follows it, with nothing to set up: after an upgrade of Mindal neither
  `mindal setup claude` nor `mindal setup codex` has to run again for it.
- **Hooks**, which `mindal setup claude` and `mindal setup codex` install. They are all there is
  for older versions of these two, and they miss some cases. While an agent states its status, a
  hook that says otherwise (it came late, or the agent goes on) changes nothing. An agent's own
  `mindal status set` always counts.

| What happens | Claude Code, hooks alone | Codex, hooks alone | Stated by the agent |
| --- | --- | --- | --- |
| You stop a turn with Esc | stays `working` until the next prompt | `idle` | `idle`; Kiro with background jobs running: `working` until they end |
| You deny a permission prompt | no report until the next prompt | `idle` | `idle`; Kiro: `working`, then `done` (Esc there: `idle`) |
| You approve a long command | no report until the command ends | no report until the command ends | `working` at once |
| The question whether to trust the folder | no status | no status | `blocked`; Kiro: no status |
| A turn ends, a background agent works on | `done` | `done` | Claude Code, Kiro: `working` until all is over; Codex: `done` |
| A turn ends, only background shells run on (a dev server) | `done` | `done` | `done` (Claude Code: with the hooks of `mindal setup claude`); Kiro: `working` until they end |
| A turn fails | not checked | stays `working` | Codex, Kiro: `error`; Claude Code: not checked |
| Codex's auto review (`--approve-for-me`) decides an approval | | a short `blocked` | stays `working` |

An agent that states its status and ends or is killed in mid-turn leaves the session `idle`; with
hooks alone a killed one keeps its last status. An agent stopped with Ctrl+Z keeps its status and
goes on with it after `fg`; when several programs were stopped in one shell, `fg` sets no status,
and only the hooks may tell it until the agent states the next one. As Claude Code states its
status this way, it no longer puts its `✳` or spinner at the start of the terminal title, so the
title under a session's name starts with its text.

Limits:

- Claude Code inside tmux, or with `CLAUDE_CODE_DISABLE_TERMINAL_TITLE=1`, does not state its
  status: the hooks alone tell it.
- Kiro CLI inside tmux, or with `KIRO_NO_PROGRAM_STATUS` set, shows no status.
- Codex 0.163 states its status but no `done`: a finished turn shows `idle`.
- An agent killed on the other side of an `ssh`, or a Codex quit there in mid-turn, keeps
  `working` until the `ssh` ends.
- A Claude Code turn that leaves a background shell running stays `working` until the shell ends
  when Mindal's hooks are not installed.
- `error` raises no notification.
- Checked on macOS with Claude Code 2.1.358 (its documentation names 2.1.295) and Kiro CLI 3.14.0.
  Kiro's `error`, its turns that leave background jobs running and its queued permission prompts
  come from its source, not from a run. Codex's versions come from its source (0.180.0); it was not
  run. Linux and Windows are not verified.

## Claude Code

```sh
mindal setup claude
```

This installs, into `CLAUDE_CONFIG_DIR` (or `~/.claude`):

- the skill `mindal` (`skills/mindal/SKILL.md`), which loads its instructions from
  `mindal skill show`: how to create sessions, start a child Claude Code in one, wait for it and
  read its output;
- status hooks in `settings.json`: a prompt or tool use → `working`, a permission question →
  `blocked`, the end of a turn → `done`, the end of the Claude Code session → `idle` (what the
  status follows besides them: [Agent statuses](#agent-statuses)). The hooks
  are silent and do nothing outside Mindal. Your other settings and hooks stay; the original
  file is copied once to `settings.json.mindal-backup`. Running it again changes nothing;
- a status line in `settings.json`:
  `{ [ -z "$MINDAL_SESSION_ID" ] || '<shim>' bar report; } >/dev/null 2>&1; exit 0`. Claude Code
  runs it after each message with its status line JSON; it prints nothing (Claude Code's own
  status line stays empty) and feeds the session bar. Outside Mindal it starts nothing. A status line of your own is kept, as
  Claude Code runs only one: the bar then stays empty, and `setup claude` prints a command to
  put in its place that keeps your status line's output and feeds the bar too.

Run it from inside a Mindal session (or with the shim's full path) so the hooks point at the
right shim. Then `claude` in any Mindal session shows its status in the sidebar. Run it again after
upgrading Mindal to get the skill file's current pre-approvals (e.g. `mindal status set`).

### Background sessions

A Claude Code session in the background (`claude --bg`, `/bg`, `←` on an empty prompt) does not
run in the terminal: it runs under Claude Code's background supervisor, which keeps the
environment of the shell that first started it, so its hooks and status line name that shell's
Mindal session (maybe of an earlier Mindal run) whoever looks at it. Mindal therefore routes its
reports by the Claude session instead: its status and session bar go to every Mindal session
where `claude attach <id>` of it runs, and to no other. The attached Claude Code also states its
status there itself; attaching to a session that is already done raises no `done`. When the `claude attach` command ends
(you detach), that session goes back to `idle` and its bar goes; a background session that is not
attached anywhere shows nothing. The `Claude Sessions` submenu attaches to a running background
session rather than resuming it (see above).

Limits:

- `claude attach` is recognized by the job id (as `claude agents` shows it), the session's full
  id, or a prefix of the full id of at least 8 characters; not by the session's name.
- `claude agents` without `attach` gets no status, and after you switch to another session inside
  an attached agent view, the Mindal session keeps showing the first one (`claude attach`'s
  command line does not change).
- A supervisor started outside Mindal (in another terminal) reports nothing: the installed hooks
  and status line run only inside a Mindal session. Run `claude daemon stop` (it stops the
  background sessions), then start the background session again from a Mindal session.

Mindal also sets `MINDAL_RUN_ID` in every session, so the hooks of a `claude` started before a
Mindal restart (other than a background one, routed as above) no longer change a session.

### The session bar

Under the terminal of the selected session, Mindal draws one line at its right edge with what
that session's Claude Code runs and costs: the plan, the model and its reasoning effort, and the
subscription limits used with the time of their reset
(`Max 5x │ Opus ◕ high │ 5h ▰▰▰▰▱▱▱▱▱▱ 42% 18:40 │ Week ▰▰▰▰▰▰▰▱▱▱ 67% Fri 18:40`), or the
session's estimated cost at API prices for an API key or a cloud provider
(`API │ Opus ◕ high │ $1.84`). The plan comes from the session's
Claude Code: `CLAUDE_CODE_USE_BEDROCK`/`_VERTEX`/`_FOUNDRY`; `ANTHROPIC_API_KEY`,
`ANTHROPIC_AUTH_TOKEN`, an `apiKeyHelper` in its settings or an Anthropic Console login
(`primaryApiKey` in `.claude.json`), unless Claude Code reports subscription limits; or the
account in `.claude.json` of its `CLAUDE_CONFIG_DIR` (or `~/.claude.json`), so sessions with different accounts show different lines (`mindal skill show`
has the exact rules). A meter turns yellow at 75 % used and red at 90 %. When a limit's reset
time passes, the line shows it reset (`0%` and the next reset time) until Claude's next answer
brings the real numbers. A session without Claude Code has no line; the line goes when Claude
Code ends.

The line comes from a template. `mindal bar customize` copies the default to `bar.txt` in the
data folder and prints its path; edit it to move, remove or add blocks (`{model}`, the
reasoning effort `{effort}` (`◔ low`, `◑ medium`, `◕ high`, `● xhigh`, `● max`), `{context}`,
`{cost}`, the countdown to a reset `{5h.reset}` in whole minutes such as `2h 15m`, `{spacer}`,
empty space taking the line's free width: the default lines start with one, which puts the
line at the right edge; drop it to put the line at the left, or put one between groups to push
them apart, …), your own text and colours (`{plan|#ff8800}`), or its settings: `meters: left`
for meters of the part left (shrinking, with the same colours: yellow at 25 % left, red at
10 %), `meter width: 6` for shorter meters and `meter style: graphic` for meters drawn as
rounded bars instead of `▰▱` characters (`mindal bar show` still prints `▰▱`). Claude Code
shows the edit after its next message. Deleting `bar.txt` brings back the default (a `bar.txt`
copied before an update keeps its own lines). `mindal skill show` describes the format, and
Claude Code in a Mindal session can change the line when you ask it to.

Where each bar setting lives: the bar's height, text size and text colour are app settings in
`settings.yaml` (`mindal settings`); its meters and blocks are in the bar template (`bar.txt`).

## Codex

```sh
mindal setup codex
```

This installs Mindal's status hooks for OpenAI's Codex CLI into its hooks file,
`$CODEX_HOME/hooks.json` (or `~/.codex/hooks.json`): a prompt or tool use (`UserPromptSubmit`,
`PreToolUse`, `PostToolUse`) → `working`, an approval question (`PermissionRequest`) →
`blocked`, the end of a turn (`Stop`) → `done`, Esc in a turn (`Interrupt`) and the end of the
Codex session (`SessionEnd`) → `idle`. The hooks are silent and do nothing outside Mindal. Your
other Codex settings stay: your own hooks and the other keys of `hooks.json` keep their places,
and `config.toml` (with its `notify`) is never changed. The original `hooks.json` is copied once
to `hooks.json.mindal-backup`. Running it again changes nothing. Run it from inside a Mindal
session (or with the shim's full path) so the hooks point at the right shim.

Codex 0.164 and later shows its status without these hooks too (see
[Agent statuses](#agent-statuses)); an older one needs them.

Codex runs new or changed hooks only after you trust them: start `codex`, open `/hooks` and
trust Mindal's hooks (the first time, Mindal's 7 hooks are among those Codex lists as needing
review).
Do it again when their command changes, e.g. after `setup codex` from a Mindal with another shim
path. Then `codex` in any Mindal session shows its status in the sidebar, the badge and the
notifications (see [Notifications](#notifications)).
When your `config.toml` has hooks of its own (`[[hooks.Stop]]` …), Codex warns that it loads
hooks from both files; that is harmless (`setup codex` notes it).

Limits:

- Hooks that Codex runs in its shared background app-server run outside Mindal and report
  nothing. Way out: `codex --no-daemon`, or `codex features disable daemon_auto_start` then
  `codex app-server daemon stop`.
- The hooks of a `codex --ephemeral` or `codex exec --ephemeral` run report nothing (it has no
  transcript, like Codex's internal threads, whose reports Mindal skips).
- Before Codex 0.164: under its auto review (`--approve-for-me`) each reviewed approval shows a
  short `blocked` (and a notification when you look elsewhere) until the reviewer answers.
- Windows is not verified.
- Codex sessions get statuses only: no session bar, no sessions submenu and no restore after a
  restart, which are Claude Code's.

## Kiro

There is nothing to set up: run `kiro-cli` in any Mindal session, and its status shows in the
sidebar, the badge and, once you turn them on, the notifications (see
[Agent statuses](#agent-statuses) and [Notifications](#notifications)). This works with Kiro CLI
3.14 and later and its default agent harness.

Limits:

- While Kiro asks whether to trust a new folder, the session shows no status.
- After "Deny once" at a permission prompt Kiro goes on with its turn, so the session shows
  `working`, then `done`. Esc stops the turn (`idle`).
- A turn that leaves background jobs running, such as a dev server, stays `working` until they end,
  also after Esc.
- When several permission prompts are queued, Kiro states `blocked` only for the first. Once you
  have answered it, the session may show `idle` while the next prompt waits for you.
- Kiro sessions get statuses only: no session bar, no sessions submenu and no restore after a
  restart.

## Settings

Settings… (⌘, on macOS, in the app menu; Ctrl+, on Windows and Linux, in File) opens the settings
window: every setting below in groups (Terminal, Session bar, Notifications, Restore), with a
field, checkbox, theme list or colour picker each. A change applies at once and is written to
`settings.yaml`, keeping its comments; a typed value is written on Enter or when you leave the
field. A value that is not allowed is not saved and its field says why. The window follows the
file: an edit of `settings.yaml` or `mindal settings set` shows in its fields, and a wrong value
in the file shows its message under the field it is about (setting the field fixes it). "Open
settings.yaml" opens the file in your editor, or shows it in its folder when no app opens
`.yaml` files.

Mindal creates `settings.yaml` in the data folder at its first start, with the defaults and
comments:

```yaml
# Mindal settings. Saved changes apply at once.
bar:
  height: 28      # session bar height, 20–48 px
  font-size: 12   # session bar text, 9–20 px
  color: "#d4d4d4"  # session bar text colour, #rgb or #rrggbb
restore:
  enabled: false  # retype the saved commands after a restart, true or false
  commands: [claude]  # the programs restore.enabled retypes
notifications:
  statuses: []    # notify when a session becomes blocked or done: [blocked, done]
  sound: false    # notifications play a sound, true or false
terminal:
  font-family: 'Menlo, Monaco, "Cascadia Mono", Consolas, "DejaVu Sans Mono", monospace'  # terminal font list (CSS font-family)
  font-size: 13   # terminal text, 6–48 px
  theme: "dark"   # dark, light or <name> of themes/<name>.json
  shell: "default"  # shell of new sessions: default, pwsh, powershell, cmd, git-bash, wsl, or a shell's path or command line
```

A `settings.yaml` of an older Mindal without the newer keys keeps working: they take their
defaults, and `mindal settings set` adds the key it sets. `bar.color` colours the bar's text that
has no colour of its own; the dim text, the separators and the warning colours keep theirs. A
saved change applies at once in the open window. A wrong value, an unknown key or broken YAML shows a message at the bottom of the window; a wrong value
gives that setting's default. `mindal settings` prints the values in use and the file's
problems; `mindal settings set bar.height 30` (or `bar.color '#ffffff'`) changes one value and
keeps the file's comments; both work without a running Mindal. On the command line a boolean is
`true` or `false` and a list is words separated by commas, `''` for the empty list
(`mindal settings set notifications.statuses blocked,done`).

`terminal.font-family` and `terminal.font-size` set every terminal's font; ⌘= / ⌘- / ⌘0
(Ctrl+= / Ctrl+- / Ctrl+0 on Windows and Linux, also in the View menu) make the text larger,
smaller (within 6–48 px) and back to `terminal.font-size` for the running app only. The
settings window's font size field shows the file's value, not the zoomed one, and a change of it
ends the zoom.

`terminal.theme` is `dark`, `light` or the name of a theme file `themes/<name>.json` in the data
folder: a JSON object of `#rrggbb` colours (`background`, `foreground`, `cursor`,
`selectionBackground`, the 16 ANSI colour names such as `red` and `brightWhite`) and an optional
`base` (`"dark"` or `"light"`) that gives the colours the file leaves out; without it a light
background takes the rest from `light`, any other from `dark`. For example
`{"base": "light", "background": "#fdf6e3", "foreground": "#586e75"}`. A theme file's edits
apply at once; a missing or broken one shows a message and the terminal uses `dark`. Programs
that ask the terminal for its colours get the theme's.

### Choosing the shell

`terminal.shell` chooses the shell of new shell sessions
(`mindal settings set terminal.shell /opt/homebrew/bin/fish`). Its values:

- `default`: your login shell (`$SHELL`) started as a login shell (`-l`) on macOS and Linux;
  PowerShell 7 (`pwsh`) when it is installed, else Windows PowerShell, on Windows.
- `pwsh` (PowerShell 7, also on macOS and Linux where it is installed), and on Windows only
  `powershell` (Windows PowerShell), `cmd` (`cmd.exe`), `git-bash` (Git for Windows' `bash.exe`,
  found under Program Files or `%LocalAppData%\Programs`, or next to `git.exe` on the `PATH`; never
  a plain `bash`, which may be WSL's) and `wsl` (`wsl.exe`, the default distribution's shell).
  PowerShell starts with `-NoLogo` (`pwsh` on macOS and Linux with `-l -NoLogo`, a login shell
  like the default), Git Bash with `--login -i`.
- Any other value is a shell's path or command line: `/bin/zsh`, `fish`, `"/opt/my shells/zsh"`,
  `/bin/bash --noprofile`. The program is an absolute path, or a name looked up on the `PATH` of
  your login shell's environment (so Homebrew's folder counts even when Mindal was started from
  the Dock), then on Mindal's own (Windows: Mindal's own); a relative path is not found. A path
  with spaces is quoted, or given alone as the whole value. A program given without arguments
  starts as a login shell on macOS and Linux (`-l`; on Windows a PowerShell gets `-NoLogo`); given
  arguments are used exactly as given.

The setting applies to shell sessions started after it changes: new sessions from the window or
the CLI, Split Session, the first session of a new workspace. Running sessions keep the shell
they started with. Programs started with `--exec` do not use it (`/bin/sh -c` on macOS and Linux,
`cmd.exe` on Windows). There is no shell per workspace. `mindal session new --shell <value>`
gives one session its own shell, with the same values; Split Session and `--split-of` of such a
session give the new session that shell too. After a restart or a reopen a session with its own
shell (given by `--shell`, or by splitting such a session) runs that shell again, and any other
session runs the shell `terminal.shell` names at that moment (`default` is looked up again, so a
changed login shell or a newly installed PowerShell 7 is used).

`mindal settings set` checks only that the value is not empty: whether the shell exists is known
when a session starts (a `settings.yaml` may be shared between systems). A shell from the setting
or from a restored session that cannot be found (a missing path, a choice not installed or not
on this system) starts the default shell instead, below the line
`mindal: shell not found: <value>; started the default shell`. A `--shell` that cannot be found
is an error, and no session is made.

Mindal's shell integration (prompt and command marks, the folder followed after `cd`, command
lines kept for [Restarting programs](#restarting-programs) and the Claude resume, `mindal` first on
the `PATH` after your startup files) works in zsh, bash (Git Bash too), fish and PowerShell (7 and
Windows), whatever path they are chosen by, when they are started without arguments or only with
these: zsh and fish `-l`, `--login`, `-i`, `--interactive`; bash `-l`, `--login`, `-i`,
`--noprofile`, `--norc`; PowerShell `-NoLogo`, `-NoProfile`, `-Login`, `-l`. Any other argument
starts the shell as given, without the integration. Such a shell, and any shell Mindal does not
integrate (`cmd.exe`, WSL, `sh`, `dash`, `ksh`, `tcsh`, nushell, …), works as a plain terminal, as
in VS Code: `mindal session write` waits for its output to go quiet instead of for a prompt; its
command lines are not kept, so a restart or a reopen types nothing into it (no `restore.enabled`
lines, no Claude resume); the sidebar's Claude resume does not clear the line typed there; its
folder follows `cd` only if the shell itself reports it (OSC 7), else Split Session opens in the
folder it started in. The `MINDAL_*` variables, the `mindal` command and the status hooks work
in it.

In Git Bash, `mindal` is Mindal's POSIX shim (first on its `PATH`), and the folder Git Bash
reports (`/c/Users/me`) is kept as `C:/Users/me`. Inside WSL, `mindal` and the hooks do not reach
Mindal: the `MINDAL_*` variables do not cross into WSL, and Linux cannot reach Mindal's named
pipe. A folder WSL reports under `/mnt/<drive>/` is kept as that Windows folder (`/mnt/c/x` →
`C:/x`); other Linux folders (`/home/me`) are ignored, and the session keeps its last Windows
folder.

### Restarting programs

With `restore.enabled: true` (`mindal settings set restore.enabled true`), a program that was
running in a session when Mindal quit, crashed or the machine restarted is typed again into
that session's new shell (in the folder it was started in) and Enter is pressed. Only programs
listed in `restore.commands` (by default `claude`) come back; one you exited before quitting
does not. Command lines are saved only while `restore.enabled` is on: turning it on applies to
programs started after that, not to one already running, and turning it off forgets the lines
already saved. Only `enabled: false` written under `restore:` counts as off: a `settings.yaml`
Mindal cannot read, a missing or misspelt key (`enable:`) or a wrong value keeps the lines.
The saved line is typed at the new shell's first prompt; if a startup file asks
something first (an update question, a passphrase), it waits until you answer and the prompt
shows (up to a minute; with no prompt by then, the line is dropped). If you run a command in the new shell before the saved line is typed,
the saved line is not typed.

A `claude` line comes back with its flags but without its prompt, as
`claude <flags> --resume <id>` of the conversation that session last ran, so
`claude --model opus "fix the tests"` returns as `claude --model opus --resume <id>`. A
`claude attach …` line comes back as it was. Not restored: `claude -p`, `claude --cloud`,
`claude -w`/`--worktree` (it runs in a git worktree; resuming there is not supported), other
`claude` subcommands, `claude` lines with a redirection (`> log`, `2>&1`), lines that chain
commands (`&&`, `||`, `;`, `|`, `&`), and programs started with `--exec`. Each saved line is used
once: one not typed at a start (restore off, no conversation) does not come back later, and one
typed comes back again only if it runs (the shell reports it). A
session's owner and input lock come back as they were, and the line is typed into a locked
session all the same.

Limits:

- It needs Mindal's shell integration, which reports the command lines (zsh, bash, fish,
  PowerShell). A shell Mindal does not inject (see [Choosing the shell](#choosing-the-shell)),
  PowerShell without PSReadLine, or a bash with a DEBUG trap of its own, reports none; for a line bash keeps out of its history (`ignorespace`
  or `ignoredups` in `HISTCONTROL`, history off) only the running simple command is reported.
- A line is split into words the way the session's shell quotes (PowerShell's backtick escapes
  and quotes in PowerShell, POSIX quoting in the other shells), with the shell the session starts
  after the restart (another one than ran the line when `terminal.shell` changed in between).
- Restoring `claude` needs the status line `mindal setup claude` installs, which tells Mindal the
  conversation's id (with a status line of your own, use the command `setup claude` prints). A
  Claude Code that got no message yet has no conversation to resume and is not typed again.

### Notifications

With `notifications.statuses` set (`mindal settings set notifications.statuses blocked,done`),
Mindal shows a system notification each time a session becomes blocked (`Waiting for you`) or
done while you are not looking at it: the window is hidden, minimized or not focused, or another
session is selected. Clicking it brings the window forward and opens the session. Notifications
are silent unless `notifications.sound` is `true`. The dock (macOS), the taskbar button (Windows)
or the launcher (Linux, where the desktop shows counts) carries the number of blocked and done
sessions; opening a session clears its status, as ⌘J (Ctrl+Shift+J) does.

The OS decides whether the notifications show. Allow them in:

- macOS: System Settings → Notifications → Mindal (macOS asks the first time a notification is
  shown; an app built from source shows up as Electron).
- Windows: Settings → System → Notifications → Mindal, and Focus assist / Do not disturb off.
- Linux: the desktop's notification settings (GNOME: Settings → Notifications → Mindal); a
  notification daemon must be running.

## Keyboard shortcuts

| Action | macOS | Windows and Linux |
| --- | --- | --- |
| New session | ⌘T | Ctrl+Shift+T |
| Close session | ⌘W | Ctrl+Shift+W |
| Reopen closed session | ⌘⇧T | Ctrl+Alt+Shift+T |
| New workspace | ⌘⇧N | Ctrl+Shift+N |
| Next / previous session | ⌘⇧] / ⌘⇧[ | Ctrl+Tab / Ctrl+Shift+Tab |
| Session 1–9 of the workspace | ⌘1…⌘9 | Alt+1…Alt+9 |
| Next blocked or done session (unfolds its parents) | ⌘J | Ctrl+Shift+J |
| Terminal text larger / smaller / default size | ⌘= / ⌘- / ⌘0 | Ctrl+= / Ctrl+- / Ctrl+0 |
| Search Claude conversations | ⌘⇧F | Ctrl+Shift+F |
| Split the selected session | ⌘\ | Ctrl+Shift+5 |
| Focus next / previous pane of a split | ⌥⌘→ / ⌥⌘← | Alt+Right / Alt+Left (only while a split is shown) |
| Fold / unfold a session's children | Left / Right (sidebar focused) | Left / Right (sidebar focused) |
| Copy / paste | ⌘C / ⌘V | Ctrl+Shift+C / Ctrl+Shift+V |
| Open the link under the pointer | ⌘-click | Ctrl+click |
| Find in a text or a diff page of the viewer | ⌘F | Ctrl+F |
| Next / previous match there | ⌘G / ⌘⇧G, or Enter / Shift+Enter in the field | F3 / Shift+F3, or Enter / Shift+Enter in the field |
| Wrap long lines there | w | w |
| Next / previous change in a diff page | ] / [ | ] / [ |
| Files of a diff page | f | f |
| One or two columns in a diff page | s | s |
| Rename the selected sidebar item | Enter (sidebar focused) | F2 (sidebar focused) |
| Settings… | ⌘, | Ctrl+, |
| Quit | ⌘Q | Ctrl+Shift+Q |

Close Session closes the focused pane's viewer (see
[Showing pages over a session](#showing-pages-over-a-session)) instead of the session when it shows
one. While a viewer's page has the keyboard focus, the shortcuts above work as from the terminal,
except that copy and paste act on the page. The keys for finding and wrapping belong to a text page
(code, a log) and a diff page alone, those for changes, files and columns to a diff page: in a
terminal they go to its program.

Shift+Enter sends `ESC CR` to the program in the session, on every OS: a new line in Claude
Code's prompt (the bytes Claude Code's `/terminal-setup` binds to Shift+Enter in VS Code). In a
shell it is not Enter, whatever the shell (zsh inserts a line break, bash beeps or switches to vi
editing mode, PowerShell reads it as Alt+Enter); press Enter to run the command.

A session an agent created is locked: your keys are not sent until you press Enter on the line
`Session locked by an agent. Press Enter to unlock`. A session an agent opened with `--split-of`
alone is locked only when it is shown under another session (it belongs to that one); at the top
level it is yours and unlocked.

## Where data is stored

The data folder is `MINDAL_DATA_DIR` if set, otherwise:

- macOS: `~/Library/Application Support/mindal`
- Linux: `$XDG_CONFIG_HOME/mindal` or `~/.config/mindal`
- Windows: `%APPDATA%\mindal`

It holds `state.json` (workspaces and sessions), `history/` (each session's saved output),
`bin/` (the `mindal` shims), `shell-integration/`, the socket `mindal.sock` and `socket-path`,
`settings.yaml` (the app settings), `themes/` (your terminal theme files), and `bar.txt` (the
session bar's template) after `mindal bar customize`.
Only one Mindal runs per data folder. A corrupted `state.json` is kept as
`state.json.corrupt-<timestamp>` and Mindal starts fresh.

## Tests

```sh
npm run typecheck   # TypeScript
npm test            # unit + integration tests (vitest)
npm run test:e2e    # builds, then end-to-end tests against the Electron app (Playwright);
                    # on a Mac its windows are invisible (MINDAL_TEST_SHOW_WINDOWS=1 shows them)
npm run perf        # builds, then the performance check: 20 sessions, 10 printing heavy output, one shown; prints main's event-loop delay, memory and CPU
npm run dist        # builds, then packages the installer for this OS into release/
npm run test:packaged  # smoke test of the packaged app in release/ (after npm run dist)
MINDAL_REAL_CLAUDE=1 npm run test:real-claude  # opt-in: background routing and the stated statuses against the real claude
```

`npm run test:real-claude` is skipped unless `MINDAL_REAL_CLAUDE=1` and is not part of `npm test`.
It runs the real `claude` with your login and config (the one exception to the isolation below):
a background session started from one Mindal session, Mindal restarted, `claude attach` in
another session, two tiny Haiku turns; and a `claude` in a session, stopped with Esc, denied one
command and allowed another, three Haiku turns (a little of your plan's limits, or API usage). It passes its own hooks and status line with `--settings` and never edits
`settings.json`, but it leaves a trust entry for each temp folder in `~/.claude.json` and the
transcripts in `~/.claude/projects`. It is skipped (the reason printed) off macOS/Linux and while
a Claude background supervisor already runs: stop your background sessions first. At the end it
stops its own background sessions, and the supervisor only when it started it and no other
background session is listed.

The other tests use temporary data and config folders and never touch a running Mindal or your
`~/.claude` or `~/.codex`. E2E screenshots go to `test-results/screenshots/`, the performance report to
`test-results/perf/`. CI (`.github/workflows/ci.yml`) runs typecheck, unit, integration and E2E tests on macOS,
Ubuntu (E2E under `xvfb-run` with openbox) and Windows (E2E sessions in PowerShell 7). On Windows the E2E shells write the
typed commands to PowerShell's history (PSReadLine) of the user running the tests: it cannot be moved
without a profile.

## Not verified yet

Developed and tested on macOS with zsh and bash. The code also handles the following, but they
have not been run:

- Linux and Windows by hand (CI runs the tests there; Windows Server 2025 with PowerShell 7);
- fish shell integration, and PowerShell's outside CI's Windows E2E;
- `cmd`, Git Bash and WSL sessions (`terminal.shell`, `--shell`) outside CI's Windows E2E (WSL
  not at all);
- restarting programs (`restore.enabled`) on Windows;
- links in the terminal on Linux and Windows: Ctrl+click, showing a file in the file manager,
  links in rows that Windows' console wraps, and Git Bash, WSL, Cygwin and network paths;
- code and logs in the viewer on Linux and Windows: Ctrl+F and F3, a log that is rotated or replaced
  while it is followed, and the UTF-16 logs PowerShell writes;
- the Windows named pipe's access rules;
- statuses that a running Codex states itself, Kiro CLI's `error`, its turns that leave background
  jobs running and its queued permission prompts, and the statuses of all three agents on Linux and
  Windows.

## License

[MIT](LICENSE).
