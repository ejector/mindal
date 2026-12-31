# Command overlays

## Specification

### Goal
Open a program quickly over a session, by a key or from the CLI, and be back at the same terminal when it ends.

### Requirements

**The overlay**
- A temporary terminal covers the terminal area of the session's pane (the session bar stays, as under a viewer). The program under it goes on, and the overlay changes nothing about the size of its terminal. In a split it covers only that session's pane.
- It works as an ordinary terminal: colours, mouse, wheel, copy and paste, links, file drops, Shift+Enter, font, theme and zoom as in a session.
- The keyboard goes into it wherever the window gives the session's terminal the focus today, and back to the session when it closes. The input lock of a session does not apply to its overlay, and nothing typed there unlocks the session.
- When its program ends, the overlay closes. With `wait` it stays and shows `[Program exited (code N). Press any key to close]`; a key that types something closes it. App shortcuts, bare modifiers, copying, scrolling, the mouse and focus changes do not.
- A program that never ran (not found, not executable, or its process could not be started) keeps the overlay open the same way without `wait` too, with its message, so that a mistyped command does not just flash. With `--block` it closes at once and gives the code: 127 for a program that is not found, on Windows too.
- Close Session (Cmd+W, Ctrl+Shift+W, the menu item) on a pane with an overlay closes the overlay with its program and everything it started, without a question, not the session.
- One overlay per session. Opening one over a running one is an error (CLI: exit 1 and a message; window: the message bar). One that only waits for a key is replaced.
- An overlay goes on top of a viewer, and Close Session closes it first; the viewer is still there afterwards.
- Closing the session (its workspace too) closes its overlay. A reloaded or crashed window shows a running overlay again. An overlay is never saved, restored or reopened.
- The command line runs as `session new --exec` runs one (`/bin/sh -c` with the login environment's PATH, `cmd.exe` on Windows), so `&&`, pipes and variables work and shell aliases do not. `MINDAL_SESSION_ID` in it names the covered session; hook and status line reports of an agent that runs inside the overlay do not change that session's status, bar or Claude session.

**The user's own commands**, `commands` in `settings.yaml`:
```yaml
commands:
  - name: Lazygit
    key: Cmd+G
    run: lazygit
  - name: Tests
    run: npm test
    wait: true
```
- A command opens as an overlay over the selected session, in that session's current folder, by its key or its item in the new Commands menu (the native menu and the page-drawn one). `key` and `wait` are optional.
- With no commands the menu has one item, `Add Commands in settings.yaml…`, which opens the file.
- A key is modifiers (`Cmd`, `Ctrl`, `Alt`, `Shift`; also `Command`, `Control`, `Option`, `Opt`; any case) and one key: a letter, a digit, `F1`–`F24`, `Up`, `Down`, `Left`, `Right`, `Tab`, `Enter`, `Space`, or one of `` [ ] = - \ , . / ; ' ` ``. All but a function key need `Cmd`, `Ctrl` or `Alt`. `Cmd` exists on macOS only.
- A key that Mindal takes itself stays Mindal's: every shortcut of the window and the menu, the menu roles' keys (Hide, Undo, Cut, Select All, Full Screen, …) and the pane keys also while no split is shown.
- Mistakes are reported where the other mistakes of the file are (the window's message bar, `mindal settings`, the settings window), each naming the command, or its place in the list (`commands[2]`) when it has no name. One wrong entry does not affect the others or other settings:
  - a key that is taken, does not parse, has no modifier, uses `Cmd` off macOS, or belongs to an earlier command: the command stays in the menu without a key;
  - a wrong `wait` or an unknown field: the command stays, `wait` counts as false and the field is ignored;
  - a name used before, or no `name` or `run`: the entry is left out, the earlier command stays.
- Changes of the file apply without a restart; an open overlay is left alone.
- `mindal settings` lists the commands; `mindal settings set` and the settings window leave `commands` and its comments as they are.

**CLI**
- `mindal overlay open <s> "command" [--workspace W] [--cwd dir] [--wait | --block]` opens an overlay; without `--cwd` in the session's current folder (the help and the skill say so: an agent's own folder may be another one), a relative `--cwd` counts from the caller's folder. It prints the overlay's ID (`--json`: the session with its `overlay`). It never changes the user's selection.
- With `--block` it waits for the end and exits with the program's exit code. `--json` prints `{"exitCode": N, "closed": false}`. When the overlay was closed before its program ended (the user, `overlay close`, the session closed): a message on stderr, exit 1, `{"exitCode": null, "closed": true}`; when Mindal quits or is gone meanwhile: exit 4 (the other commands keep their codes). An interrupted CLI leaves the overlay open. Errors of the call itself keep Mindal's exit codes (1, 2, 3, 4), have a message on stderr and with `--json` an `error`, which tells them from the program's.
- `--wait` with `--block` is exit 2.
- `mindal overlay close <s> [--workspace W]` closes it with its program; without one it succeeds, as `view close` does.
- `session list --json` shows a session's `overlay` or null, as it does its `viewer`.

**Quitting**
- However Mindal quits (Leave Running, Stop, a signal), overlays and their programs are ended. After a crash or a kill, the next start ends what is left of them and shows no session for it.
- Overlays are not counted or named in the quit question and raise none by themselves. When the question is shown and one is open, it says that open overlays are closed.

**Documents**: README (a section on overlays and commands, the CLI table, Close Session, a key example for each system), `src/cli/skill.md` (when to use an overlay instead of `session new --exec` or `view open`; that `--block` on a session that is not shown waits until the user goes there; `--cwd "$PWD"` in the example for an agent's own work), ARCHITECTURE.md, AGENTS.md. The help of `overlay open` and the exit code tables of README and the skill say that `--block` exits with the program's code and how to tell it from Mindal's own. A new `settings.yaml` has a commented-out example of `commands` whose key is valid and free on the system it is made on.

### Out of scope
A floating window, hiding without closing, reading or typing into an overlay from the CLI, editing the commands in the settings window, ready-made default commands, a `--timeout` for `--block`, a sidebar mark of an overlay.

### Acceptance criteria
1. Over a shown session, `mindal overlay open` shows the program's output and takes typed text; the terminal under it keeps its columns, rows and its running program; E2E with a screenshot, also in a split with typing in the other pane.
2. When the program ends the overlay goes and typed text reaches the session's terminal. With `--wait` the text and the line with the code stay; copying and scrolling keep it, a key closes it (E2E, screenshot).
3. A command that is not found keeps its message on screen; with `--block` it exits 127; both on Windows too. A shell opened as an overlay that ends with 127 after the user typed in it closes.
4. Close Session closes the overlay (its program is gone from the process table) and the session stays; with a viewer under it, the viewer stays and the next Close Session closes that.
5. In a locked session an overlay takes typed text, and the session is still locked after it closes.
6. A second `overlay open` over a running one exits 1 with a message; over one that waits for a key it succeeds.
7. `--block` exits with the program's code (0 and another one); closed early: exit 1, `closed: true`; Mindal quits or is killed: exit 4; `--wait --block`: exit 2; an unknown session: exit 3. `--cwd` and the session's own folder are the program's folder.
8. After Leave Running, Stop and a signal no overlay process is left; after a killed Mindal the next start ends it and lists no new session.
9. A hook report from inside an overlay leaves the session's status, bar and Claude session as they were.
10. With `commands` in `settings.yaml` the menu shows them with their keys, native and page-drawn; the key and the item open the overlay in the session's current folder, once per press, also while a viewer's page or an overlay has the keyboard (E2E, screenshot).
11. A change of the file adds, removes and changes commands and keys without a restart. Each mistake listed above is reported by name, and the rest works.
12. `mindal settings set` on a file with `commands` and comments leaves them byte for byte the same.
13. A window reload shows a running overlay again.
14. `npm run typecheck`, `npm test` and `npm run test:e2e` pass on macOS here and on macOS, Linux and Windows in the pull request's CI; core and CLI tests of overlays run on Windows too.

## Architecture

### Project's user
A developer who runs AI agents (mostly Claude Code) and ordinary programs in the Mindal desktop terminal on macOS, Linux or Windows; the agents in its sessions use the `mindal` CLI. User-facing: yes.

### Overview
An overlay is a program in a `mindal-host` process of its own (`HostedSession`, exec mode) under an ID of its own, `ov_…`, which is not a Model session. What the window and the CLI need to know stands in the Model as `Session.overlay`, live only, like `Session.viewer`. The window shows it with a second `TerminalView` in the session's pane, whose ID is the overlay's, so output, snapshots, acks, input and resizes use the channels there are.

### Core (`src/core/`)
- `ids.ts`: kind `ov`.
- `types.ts`: `Overlay {id, command, name: string | null, wait: boolean, state: 'running' | 'exited', exitCode: number | null}` (`exited`: it waits for a key), `Session.overlay: Overlay | null`, event `session.overlay` (data: the session). `UserCommand {name, key: string | null, run, wait}`, `SettingsState.commands: UserCommand[]` (`key` in canonical form, null when none or refused).
- `model.ts`: `setOverlay(session, overlay | null)` with the event, `overlay: null` wherever `viewer: null` is set, left out of the saved state; the session's close clears it.
- `overlays.ts` (new): `Overlays`, given the Model, the `SessionHost` and the shutdown state; holds what overlays run.
  - `open({session, workspace?, command, cwd?, wait?, name?})` → the session; refuses a running one, replaces a waiting one; starts with the columns and rows the covered session has now.
  - `openAndWait(params, signal)` → `{exitCode, closed}` for `--block`. The result comes from the end of that very overlay, so a program that ends at once loses nothing. An aborted signal drops the wait, not the overlay.
  - `close(session, overlay?)`: with an ID only that overlay, so a late key press never closes a newer one.
  - `exited(id, code)`, `letAlone(id)`: the ends the `SessionHost` reports. Without `wait` (or with a waiting `--block`) `host.close(id)` and `overlay: null`; else state `exited` and the line in the terminal.
  - `end()` for the shutdown; pending waits are answered by the API server's "shutting down".
- `session-host.ts`: `SessionSpec` gains optional `coveredSession` (what `MINDAL_SESSION_ID` names; the run ID stays the overlay's own, so `currentRun` drops reports from inside) and `exitLine` (the text in place of `[Session exited (code N)]`, or none); optional first columns and rows; and whether the program ever ran: it did not when its process could not be started, or when it ended with 126 or 127 before the user typed anything into the overlay. On Windows an end with another code than 0 counts as 127 when the command line names one program (`namesItsProgram`) that is not in the folder or on the environment's PATH (with PATHEXT): `cmd.exe /c` may report a missing program with 1.
- `core.ts`: events of `ov_` IDs go to `Overlays` and touch no session state (command marks, notes, history, folder, title); `session.closed` closes the overlay. `shutdown` closes the API first and then ends all overlays, whatever becomes of the sessions, before `host.leave()`. At the start every found `ov_` ID is ended (`endLeftover`) and its snapshot is pruned; it never reaches `decideUnknown`.
- API: `overlay.open`, `overlay.close` in the dispatch; `overlay.open` with `block: true` in `Connection.run` with the connection's signal, as `session.wait`.
- `user-commands.ts` (new, no Node APIs): checks the `commands` list (its plain values from the YAML document, no alias expansion beyond what `plainValue` allows) for a platform and gives the commands and the problems. `settings.ts` calls it from `parseSettings`; `setSettingInText` changes only the setting's own lines when the file has `commands`. The table of the app's keys stays in `src/preload/commands.ts` (no Electron, no DOM), which gains the key names above, `canonicalAccelerator`, and `takenAccelerators(platform)` = `appAccelerators(platform, true)` + the roles' default keys; `user-commands.ts` imports it.

### Main and preload
- `bridge.ts`: `session.snapshot`, `session.resize`, `session.input` accept an overlay's ID (its `HostedSession`, no lock). An overlay's attachment ends with it (`session.overlay`, `session.closed`). New: `app.runCommand {name, session}`: the command from the settings in use, over that session, in its folder; `overlay.close {session, overlay?}`.
- `commands.ts`: `AppCommand` gains `{command: 'command.run', name}`; `commandFor`, `isAppShortcut` and `shortcutForInput` take the user's commands; on macOS only, a letter with Alt also matches by the physical key when the typed character is not an ASCII letter (`©`, `ß`, a dead key); elsewhere the layout's character counts as before.
- `menu.ts`: `menuTemplate` takes the commands: the Commands menu between View and Window (IDs `commands.run:<name>`, `&` escaped), or the item that opens the file. `index.ts` rebuilds the menu when `settings.changed` brings other commands, keeps the menu bar hidden off macOS, and sends `mindal:menu` so that the page asks for `app.menu` again; `TitleBar.setMenu` may be called again and drops the old listeners.

### Renderer
- `terminal-view.ts`: `Pane.setOverlay(overlay | null)` puts a `.overlay` element with a `TerminalView` over the terminal and the viewer (above the viewer's z-index, below the split outline); what is under it is `inert`. `Pane.focus()`: overlay, viewer, terminal. Opening takes the focus where the pane had it, closing gives it back. `TerminalArea` includes overlay views in fitting, looks, showing and hiding, observing, disposing and in `receive`/`view(id)`; a file dropped on the pane goes to the overlay. An `exited` overlay closes on xterm.js's `onKey` (not on pastes, mouse or focus reports).
- `main.ts`: Close Session asks for the focused pane's overlay first; a command's failure shows in the message bar; `mindalDebug.overlay(session?)`.

### CLI
- `overlay open|close` in `COMMANDS`; a command's result may carry an exit code of its own. `overlay open --block` maps the errors that `hasGone()` recognises to exit 4.

### Tests
Unit: Model, `Overlays` over the fake backend (with `tests/machine.ts` for quit, crash and restart), bridge, key parsing and conflicts per OS, `commands` parsing, menu template, renderer modules without DOM. Integration: the bundled CLI against run-core with real programs, on Windows too. E2E: `tests/e2e/overlay.spec.ts`, `tests/e2e/commands.spec.ts`.

## Tasks

### Task 1: Overlays in the core
- [x] `ov` IDs, `Overlay`, `Session.overlay` and `session.overlay` in the types and the Model, never saved
- [x] `SessionHost` starts an overlay: the covered session in `MINDAL_SESSION_ID`, a run ID of its own, its own exit line, first columns and rows, and whether the program ran at all
- [x] `overlays.ts`: open, refuse, replace, wait, never-ran, close with everything it started, end with the session; no effect on the covered session's marks, notes, history, title, folder, status, bar or Claude session
- [x] API `overlay.open` (with `block`) and `overlay.close`; a client that leaves drops only the wait
- [x] Every way to quit ends overlays; the next start after a kill ends what is left and adds no session
- [x] Unit tests over the fake backend (also a shell that ends with 127 after typing) and integration tests with real programs that run on Windows too (codes, a missing program, folder, environment, `--block` results, quit, kill, a hook report from inside)
- [x] ARCHITECTURE.md and AGENTS.md about this task's changes

After this task the branch is pushed and a draft pull request into `live-sessions` is opened, so that CI runs the tests on the three systems from here on.

### Task 2: The window shows overlays
- [x] Bridge: snapshot, output, resize and input of an overlay's ID, without the lock; detached when it ends
- [x] `Pane`/`TerminalArea`: the overlay's view over the terminal and the viewer, in every place that handles a pane's view; focus rules; a waiting overlay closes on a key; file drops
- [x] Close Session closes the overlay first, then the viewer, then the session; `mindalDebug.overlay`
- [x] Unit tests for the bridge and the modules without DOM
- [x] ARCHITECTURE.md and AGENTS.md about this task's changes

### Task 3: `mindal overlay open` and `close` (user-facing)
- [x] The CLI commands with their options, help, exit codes and `--json` results; integration tests, on Windows too, also of a quit and a killed Mindal during `--block`
- [x] The quit question's sentence about open overlays
- [x] E2E `overlay.spec.ts` with screenshots: criteria 1–6, 13, a session that is not shown, a session closed with its overlay
- [x] README, skill.md, ARCHITECTURE.md and AGENTS.md about overlays and the CLI

### Task 4: `commands` in `settings.yaml` (user-facing)
- [x] Key names, canonical form, matching with Alt, the keys that Mindal takes per OS
- [x] `user-commands.ts` and `SettingsState.commands`; every mistake reported by name in the window, `mindal settings` and the settings window; `mindal settings` lists the commands
- [x] `settings set` and the settings window leave `commands` byte for byte; the commented-out example in a new file
- [x] Unit tests per OS (also that Reopen Closed Session follows the layout's character off macOS); tests of the CLI's output
- [x] README about the format of `commands` and its keys, ARCHITECTURE.md and AGENTS.md about this task's changes

### Task 5: The Commands menu and keys (user-facing)
- [x] `app.runCommand`; keys in the page, in the terminals, in viewer frames and in the native menu, one run per press
- [x] The Commands menu, native and page-drawn, rebuilt when the commands change; the item for a file without commands; the menu bar stays hidden off macOS and the settings window stays without a menu
- [x] A failure in the message bar
- [x] E2E `commands.spec.ts` with screenshots: criteria 10 and 11
- [x] README, ARCHITECTURE.md and AGENTS.md about commands

### Task 6: The whole check
- [x] The newer commits of `origin/live-sessions` are merged (up to 3be90c5)
- [x] `npm run typecheck`, `npm test` and the whole `npm run test:e2e` pass; the screenshots were looked at; the documents agree with the result

Then the branch is pushed, CI is green on macOS, Linux and Windows, and the pull request is marked ready.

## Decisions
- An overlay is a process and an ID of its own outside the list of sessions, not a hidden session. Why: it must not appear in the sidebar, the state, the history, the quit question or a restore, and an ID of its own kind is recognised after a crash.
- The branch starts from `live-sessions` and its pull request goes to that branch. Why: it replaces how programs are started; against `main` the request would carry its 65 commits.
- No strip with a name over the overlay's terminal. Why: it is an ordinary terminal, as agterm's full overlay is; the program shows what it is.
- A program that never ran stays on screen until a key also without `wait`. Why: otherwise a mistyped command looks like a dead key; the program did not end, it did not start.
- `--block` exits with the program's code, 1 when the overlay was closed before. Why: as agterm's `--block`; `--json` tells the cases apart.
- An overlay is above a viewer, and its keys ignore the session's lock. Why: it was opened last, and the lock protects the session's program, not the overlay's.
- Overlays raise no question when they or Mindal are closed. Why: an overlay is temporary by definition; as in agterm.
- With `Cmd` off macOS a command keeps its menu item and loses its key, with a message. Why: a silent change to Ctrl would take a key from the programs in the terminal.
- The Commands menu is there without commands too, with one item that opens `settings.yaml`. Why: an upgrade adds no example to a file that exists, and an empty menu explains nothing.
- The key table stays in `src/preload/commands.ts` and the core imports it. Why: it has no Electron or DOM, and the CLI reports the same mistakes from the same table.
- A program counts as never run by 126 or 127 only before the user typed into the overlay. Why: a shell opened as an overlay ends with the code of its last command, and must close.
- `overlay open --block` alone turns a Mindal that quits into exit 4. Why: 1 would read as an overlay closed by the user; changing the code of the other commands would break scripts.
- A command without a selected session does nothing. Why: as the other commands of the menu.
- Not done: a `--timeout` for `--block`, and a sidebar mark of an overlay on a session that is not shown. Why: beyond the task.
- Not done: a pull request into `main`. Why: `live-sessions` has to be merged first.
- A second overlay over a running one is an error with a code of its own, `busy`. Why: the CLI ends with 1 for it, and 2 is for wrong arguments, which `invalid_params` means.
- The events of an overlay come with its `SessionSpec` (`covers.events`), and `Overlays` prints the line at its end. Why: nothing of the core's handlers for sessions can see an overlay then, and only `Overlays` knows whether it stays.
- On Windows a missing program counts as 127 for exec sessions too, not only for overlays. Why: both run a command line the same way, and 127 is what an exec session already promises.
- An overlay whose process cannot be used any more closes, and with `wait` shows the reason and waits for a key without an exit code; `--block` counts it as closed. Why: nobody can tell how its program ended, and its program must not go on unseen.
- The start after a kill does not wait until the overlays that were left have ended. Why: no session depends on them.
- An overlay over a session that is not shown gets its terminal in the window when the session is shown. Why: xterm.js measures its cells when it opens, and the program goes on without a window as that of a session does.
- An overlay that waits for a key takes no dropped files. Why: nothing reads them any more.
- Shift+Enter and the text of an input method close an overlay that waits for a key too. Why: they type something, though xterm.js reports no key for them.
- F11 off macOS does not close an overlay that waits for a key, but programs in sessions and overlays still get it. Why: it is Toggle Full Screen's key in the menu, and the programs in the terminal get it today.
- With `--json` an overlay that was closed before its program ended gives only `"closed": true` on stdout, without a message on stderr. Why: the other commands write nothing to stderr with `--json` either, and output that holds both streams stays valid JSON.
- With `--json` `overlay close` prints `null`, as `view close` does. Why: the same kind of command.
- The quit question says that open overlays are closed as its last sentence, also for one that only waits for a key. Why: it applies to Leave Running and Stop alike.
- The description of the skill that `setup claude` installs names `mindal overlay open`. Why: Claude Code loads the skill by it, as for `view open`.
- `overlay open --cwd` and `overlay.open` refuse a given folder that does not exist, unlike `session new --cwd`. Why: the command would run in the home folder, unseen with `--block`; a session's own folder that is gone keeps the fallback with its notice.
- A line that begins with a command of sh itself (`exit`, `eval`, `exec`, `export`) runs without `exec` in front of it, for exec sessions too. Why: `exec` looks for a program of that name, and `exit 7` would end with 127.
- The place in `commands[2]` is counted from 1. Why: positions of sessions and workspaces in the CLI are, and the list is read by people.
- A name or a `run` that is not text (`name: 2048`, `run: true`) leaves the entry out with a message to put it in quotes, and so does a name with a line break or control characters. Why: the other settings do not convert types either, and the name is a menu item's label.
- An entry that is left out holds neither its name nor its key. Why: no command has them then, and a later entry must not suffer from an earlier mistake.
- The punctuation keys are matched by the layout's character, as letters are, and by the physical key with Shift, with Alt on macOS and on a dead key. Why: some layouts have them on another key or a letter's, and with Shift or Alt the character says nothing about the key.
- Keys that the system takes for itself (`Cmd+Space`) are not reported. Why: Mindal cannot know them, they can be changed in the system's settings.
- A setting is changed by replacing only its own text, or by adding a line, in every file, not only in one with `commands`. Why: one way to write is simpler to trust, and the commented-out example of a new file stays as it is too.
- An edit that cannot be made without rewriting `commands`, or that would change a command through a YAML anchor, is refused with a message. Why: the list must stay as it was written.
- `mindal settings --json`, `settings set --json` and the event `settings.changed` carry `commands` beside `values`. Why: the commands are no setting that `settings set` takes.
- Not done: "edit `commands` in the file" as the answer to `mindal settings set commands`, and a word in the message about broken YAML that the commands are gone until it is fixed. Why: beyond the task.
- Not done: a "not executable" message for a file that exists and cannot be run (it counts as not found, 127), and a mark of an overlay in the plain `mindal session list` table. Why: beyond the task.
- Not done: a program that starts while its overlay is being closed can go on running on Windows, and without an answer from `ps` one that ignores SIGHUP can on macOS and Linux. Why: `mindal-host` and its backend end sessions' programs the same way; the change belongs to `live-sessions`.
- Which of the user's keys a press is, is asked of the whole list (`fittingAccelerator`), after Mindal's own: an exact match first, else without a Shift that the layout needs to type a punctuation key. Why: `Ctrl+/` could never be pressed on a German layout (Shift+7), and one press must not mean two commands or take `Ctrl+Shift+7` from who has it. `Ctrl+Shift+;` on AZERTY stays out of reach.
- Off macOS a press with Ctrl+Alt that types a character other than the key's own runs no command of the user's, whatever the key: digits and brackets too. A letter of another script is the key's own, and so is what a key without a letter types with Shift. Mindal's own shortcuts match as before. Why: Ctrl+Alt is AltGr, and the `{` of a German layout (AltGr+7) belongs to the shell; a Cyrillic layout must not lose `Ctrl+Alt+G`.
- F2 off macOS, Rename in the sidebar, counts as a key of Mindal itself; programs in the terminal still get it. Why: a command with it would take Rename's key.
- Control characters in a command's `run` are allowed, and `mindal settings` shows them as spaces. Why: a command line may hold a tab or several lines, but the listing must not act on the terminal.
- A held key runs a command once; its repeats are dropped. Why: each would only report the program that the first one opened.
- While an input method composes a text, a command's key is the input method's. Why: `F7` makes katakana of the text there, and `F6` hiragana.
- `Add Commands in settings.yaml…` opens the file through the window, as "Open settings.yaml" of the settings window does. Why: a failure then shows in the message bar, and the file is shown in its folder when no app opens it.
- A command's overlay takes the keyboard from the sidebar too. Why: the key or the menu item was the user's own, as for a new session or a split; an overlay that an agent opens does not.
- The Commands menu stands after Go, before Window. Why: Window comes last on macOS.
- Not done: the session's name instead of its ID in the window's message that an overlay is open already. Why: beyond the task.
- Commits of `live-sessions` after 3be90c5 are not merged. Why: the next one holds a temporary probe.
- Not done: the README's text on quitting still quotes the old question. Why: what Leave Running and Stop do is described by the last task of the live sessions plan.
