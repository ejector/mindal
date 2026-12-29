# Activity line

## Specification

### Goal
The user sees what each agent is busy with in the sidebar, without hovering: a session's status message shows as a short dim line under the session's name.

### Requirements
- A session's status message (`mindal status set <s> <state> --msg <text>`, `session.setStatus`'s `msg`) shows as a dim line under the session's name in its sidebar row, in the place of the terminal-title line: while a message is shown the row shows the message, not the title; without one, the title shows as today. The row keeps two lines at most.
- The line is one line: a long message is cut to the row's width with an ellipsis, line breaks show as spaces. The full message stays readable on hover (the status badge's tooltip `state: msg`, as today).
- The line shows the session's own message, never a hidden descendant's (a folded row's badge still shows a descendant's blocked/done, as today).
- The line shows for every state but `idle`; an `idle` status has no line.
- When the line goes:
  - a `status set` without `--msg` (not from a hook), or with `--msg ''`, clears it;
  - the user opening a `done` session, or an agent writing or pressing keys into it, clears it (the status goes back to `idle`, as today);
  - the user opening a `blocked` session (to answer a permission prompt or a question), or an agent writing or pressing keys into it (an orchestrator answering its helper), hides the line, since the status goes back to `idle` as today, but Mindal keeps the message aside: the next hook `working` or `blocked` report without `--msg` shows it again. The hooks report one permission prompt twice, and a session the user watches is reset after each: the second `blocked` report brings the kept message back and its reset puts it aside again. Anything that would clear the line (above and below) drops the kept message too, and so does the end of the session's command line (a `claude` killed without its hooks leaves nothing to a later one);
  - Claude Code's hooks (`status set … --hook` without `--msg`) keep the current message while the session goes on working or gets blocked, and clear it when they move the session to `done` from another state (the turn ended) or report `idle` (the Claude session ended; a message kept aside is dropped too, never brought back by a later Claude session); the UserPromptSubmit hook's `working` (told apart by the `hook_event_name` of the hook's JSON on stdin) starts a new turn and clears the message and the one kept aside, also after a turn that ended without a Stop hook (Esc, a denied permission prompt);
  - the message is never saved: after a restart sessions start `idle` without one (as today).
- Claude Code's hooks do not fill the line themselves: only the agent (or any program) sets it with `--msg`, as agterm's `session info` line is set only by the agent. The hook commands `mindal setup claude` writes stay the same, so no rerun is needed for them; only the skill file's pre-approval of `status set` (below, in Decisions) needs `setup claude` run again.
- The skill (`src/cli/skill.md`) tells agents to set a short message (a few words, e.g. `--msg "running the tests"`) with `working` while they work and to change it at each step, says when the line goes (so an agent knows the hooks keep it, also across a permission prompt the user answers, and that it need not re-send it with each hook), and that `session list` (its STATUS column, `status.msg` with `--json`) reads it back.
- `status set`'s help, the README's CLI table, `ARCHITECTURE.md` and `AGENTS.md` describe the new behaviour; `session list`'s output (`state: msg`) and `--json` output stay unchanged.

### Out of scope
- A separate activity command or field next to the status message (agterm's `session info` with markdown, colours and `--hide-after`).
- Hooks writing the current tool or step into the line.
- A setting to hide the line.
- The other features of docs/plans/2026-12-19-next-version.md.

### Acceptance criteria
- `mindal status set <s> working --msg "running the tests"` makes the session's row show `running the tests` as a dim line under its name, without hovering (E2E, screenshot).
- A message longer than the row is cut with an ellipsis on one line, and the row's height does not grow (E2E).
- A session whose terminal set a title shows the message instead of the title while the message is set, and the title again after the message goes (E2E).
- `status set <s> working` without `--msg` clears the line; `status set <s> idle --msg x` shows no line (E2E or unit).
- A `working --hook` report without `--msg` keeps the message; a `blocked --hook` keeps it; a `done --hook` or `idle --hook` from `working` clears it (integration test of the hook commands as Claude Code runs them).
- Opening a `done` session with a message clears the line (E2E).
- Opening a `blocked` session with a message hides the line; a following `working --hook` report without `--msg` shows the same message again (unit and E2E or integration).
- Two `blocked --hook` reports with the session seen after each, then a `working --hook` report, show the message again; an agent's `session press` into a `blocked` session, then a `working --hook` report, shows it again (unit).
- A folded parent row does not show a hidden child's message under its own name (unit or E2E).
- `src/cli/skill.md` tells agents to set a short `--msg` while working, and `mindal skill show` prints it.
- `npm run typecheck`, `npm test` and `npm run test:e2e` pass.

## Architecture

### Components and changes

1. **Model (`src/core/model.ts`)**: the message rules.
   - `setStatus(params)` takes a new optional boolean `keepMsg` (checked: anything but a boolean or absent is `invalid_params`). The new message is:
     - `msg` when given (as today, `''` included);
     - otherwise, with `keepMsg: true`: for `idle`, `null`; for `done`, the current `status.msg` when the previous state is `done` too, else `null`; for `working`, `blocked` and `error`, `null` when the previous state is `done`, else the current `status.msg`, or when that is `null` the message kept aside for the session (below);
     - otherwise (`keepMsg` absent or false): `null`, as today.
   - A private `keptMsg: Map<SessionId, string>`: `resetSeen` (from `markSeen` or `agentInput`) of a `blocked` session puts its message there when it has one, before it sets `{idle, msg: null}`. Every `setStatus` (after computing the new message), the shell's own end of the session's command line (`Model.dropKeptMsg`, called from the core's `lineEnded`) and the session's close delete the entry. So an entry exists only while the session is `idle` after a `blocked` reset; the kept message is used by the next `keepMsg` report (`working` or `blocked`), and dropped by anything else that sets the status. When the hooks report one prompt twice, the second `blocked` report brings it back and its reset puts it aside again.
   - The rule is a pure exported function `nextStatusMsg(prev: SessionStatus, kept: string | null, state, msg: string | undefined, keepMsg: boolean): string | null` in `model.ts` (unit-tested directly and through `Model`).
   - `status.msg` stays what the wire carries (`session.status`, `session.list`, `--json`), unchanged in shape; the kept message never shows there.
2. **Core (`src/core/core.ts`)**: `session.setStatus` already passes all params to `model.setStatus` (routed background reports too); `lineEnded` (the shell's own end of a command line) calls `model.dropKeptMsg`.
3. **CLI (`src/cli/main.ts`, `status set`)**: in the `--hook` path, when `--msg` is not given, every `session.setStatus` call carries `keepMsg: true`. The plain path is unchanged. The help text (`details`) and the `--msg` option's help say what keeps and clears the message. The hook commands in `setup-claude.ts` stay byte for byte the same.
4. **Renderer**:
   - New DOM-free module `src/renderer/activity.ts`: `activityText(status: SessionStatus): string` — `''` for `idle`, a null or blank message; otherwise the message with every run of whitespace (line breaks included) turned into one space, trimmed.
   - `sidebar.ts`: a new `<span class="session-activity">` after `.session-title` in `.session-text`, part of `SessionItem` (`activity`). `renderSession` sets its text from `activityText(session.status)` (the session's own status, not `tree.status`) and toggles the row class `has-activity`. The row's `title` tooltip stays `name — title`; the badge tooltip stays `state: msg` (from `tree.status`, as today).
   - `styles.css`: `.session-activity` like `.session-title` (11px, `--text-dim`, `nowrap`, `overflow: hidden`, `text-overflow: ellipsis`), hidden when empty; `.session.has-activity .session-title { display: none }`. So a row has the name and at most one dim line; a long message ends in `…`.
5. **Docs**:
   - `src/cli/skill.md` §Statuses: set a short message (a few words) with `working` while working and at each step; the line under the session's name shows it; the hooks keep it while you work and across a permission prompt the user answers; it goes at the end of your turn (`done`), on `idle`, on a `status set` without `--msg`, when the user opens a `done` session; `session list` (STATUS) and `session list --json` (`status.msg`) read it back.
   - `README.md` CLI table row of `status set`; `ARCHITECTURE.md` (the sidebar row, `session.setStatus`'s `keepMsg`, the hook's message rule, `activity.ts`); `AGENTS.md` (link to this plan, `activity.ts` in the source layout and the DOM-free module list, the E2E note).
6. **Tests**:
   - Unit: `tests/unit/model.test.ts` (the rule through `Model`: keep, clear on `done`/`idle` from another state, keep on `done` from `done`, kept aside after `markSeen` or `agentInput` of `blocked` and brought back by a `working` or `blocked` keepMsg report, kept across two `blocked` reports each followed by `markSeen`, `blocked` seen then `idle --hook` then `working --hook` gives no message, dropped by a plain set and by the end of the command line (`dropKeptMsg`), a `done` message never put aside by `markSeen`/`agentInput`, `invalid_params` for a non-boolean `keepMsg`); `tests/unit/core-restore.test.ts` (the shell's own end of the line drops the kept message, a mark a program prints does not); `tests/unit/activity.test.ts` (`activityText`).
   - Integration: `tests/integration/claude-hooks.test.ts`: the installed hook commands run as Claude Code runs them (`sh -c`, `claudeEnv()`), after a plain `status set working --msg`: `working`/`blocked` hooks keep it, `done`/`idle` hooks clear it; `markSeen` of a blocked session then a `working` hook brings it back.
   - E2E: new `tests/e2e/activity-line.spec.ts` with `mindal()`: the line shows the message under the name (screenshot `activity-line.png`); a long message is one line with an ellipsis (`scrollWidth > clientWidth`) and the row's height equals a row with a short message; a title set by the shell (`printf '\e]0;…\a'`) is hidden while the message shows and back after `status set … working`; `idle --msg` shows no line; opening a `done` session clears the line; opening a `blocked` session hides it and `status set … working --hook` (under `claudeEnv()`) brings it back; a folded parent does not show its child's message. Existing `lock-status.spec.ts` keeps passing.

### Data flow
`mindal status set <s> working --msg X` → `session.setStatus {msg: X}` → Model sets `status.msg` → `session.status` event → renderer state → sidebar row's `.session-activity` = X, `.session-title` hidden.
Hook `status set "$MINDAL_SESSION_ID" working --hook` → `session.setStatus {keepMsg: true}` → Model keeps X (or brings back the kept one) → same path.
Window opens a `blocked` session (`session.markSeen`) or an agent writes into it (`agentInput`) → Model keeps X aside, status `{idle, null}` → line hidden.

### Project's user
- PROJECT_USER: a person using the Mindal app who runs several agents (mostly Claude Code) in sidebar sessions, plus the agents themselves, which report through the `mindal` CLI and the skill.
- USER_FACING: yes

## Tasks

### Task 1: The message rules in the Model
- [x] `src/core/model.ts`: export `nextStatusMsg(prev, kept, state, msg, keepMsg)` with the rule of the architecture (given `msg` wins; with `keepMsg`: `idle` gives `null`, `done` keeps the current message only when the previous state is `done`, `working`/`blocked`/`error` keep the current message (none from `done`) or the kept one when there is none; no `keepMsg` gives `null`)
- [x] `Model.setStatus`: accept the optional boolean `keepMsg` (`invalid_params` for anything else), compute the message with `nextStatusMsg`, delete the session's kept message
- [x] A private `keptMsg` map: `resetSeen` of a `blocked` session with a message keeps it there; the session's close and the shell's own end of its command line (`dropKeptMsg` from the core's `lineEnded`) delete the entry; nothing of it shows in `status`, `session.list` or events
- [x] Unit tests in `tests/unit/model.test.ts` for every case of the architecture's unit-test list (keep, clear on `done`/`idle` from another state, keep on `done` from `done`, kept aside by `markSeen`/`agentInput` of `blocked` and brought back by a `working` or `blocked` keepMsg report, kept across two `blocked` reports each followed by `markSeen`, `blocked` seen then `idle --hook` then `working --hook` gives no message, dropped by a plain set and by `dropKeptMsg`, a `done` message never put aside by `markSeen`/`agentInput`, `invalid_params` for a non-boolean `keepMsg`)
- [x] `ARCHITECTURE.md`: `session.setStatus`'s `keepMsg` and the message rule (where the protocol and the statuses are described)

### Task 2: Hooks keep the message (user-facing)
- [x] `src/cli/main.ts` `status set`: in the `--hook` path, when `--msg` is not given, every `session.setStatus` call carries `keepMsg: true` (routed background reports too); the plain path is unchanged; `setup-claude.ts`'s hook commands stay the same
- [x] `status set`'s help (`details`, the `--msg` option's help): what keeps and what clears the message, and that the sidebar shows it under the session's name
- [x] `README.md`: the `status set` row of the CLI table mentions the line under the session's name
- [x] Integration tests in `tests/integration/claude-hooks.test.ts`: the installed hook commands run as Claude Code runs them (`sh -c`, `claudeEnv()`), after a plain `status set working --msg`: the `working` and `blocked` hooks keep the message, the `done` and `idle` hooks clear it; after `session.markSeen` of a blocked session, a `working` hook brings it back
- [x] `status set --hook` for `working` without `--msg` reads the hook's JSON from stdin and sends no `keepMsg` for `hook_event_name: "UserPromptSubmit"` (a new turn); the installed `working` hook fed UserPromptSubmit's JSON clears the message and the kept-aside one, fed PostToolUse's keeps it (integration), the CLI sends no `keepMsg` for it (unit)
- [x] `ARCHITECTURE.md`: the CLI table and the hook flow say `--hook` sends `keepMsg`

### Task 3: The activity line in the sidebar (user-facing)
- [x] `src/renderer/activity.ts` (no DOM): `activityText(status)` — `''` for `idle` and a null or blank message, otherwise the message with each run of whitespace turned into one space, trimmed; unit tests in `tests/unit/activity.test.ts`
- [x] `src/renderer/sidebar.ts`: a `.session-activity` span after `.session-title` (in `SessionItem`), its text from `activityText(session.status)` (the session's own status, not `tree.status`), the row class `has-activity`; tooltips unchanged
- [x] `src/renderer/styles.css`: `.session-activity` like `.session-title` (11px, `--text-dim`, one line, ellipsis), hidden when empty; `.session.has-activity .session-title` hidden
- [x] E2E `tests/e2e/activity-line.spec.ts`: the message under the name (screenshot `activity-line.png` in `test-results/screenshots/`); a long message on one line with an ellipsis and the same row height as a short one; a title set by the shell hidden while the message shows and back after `status set … working`; `idle --msg` shows no line; opening a `done` session clears the line; opening a `blocked` session hides it and a `working --hook` report (under `claudeEnv()`) brings it back; a folded parent does not show its child's message; `tests/e2e/lock-status.spec.ts` still passes
- [x] `ARCHITECTURE.md` (the sidebar row, `activity.ts`) and `AGENTS.md` (`activity.ts` in the source layout and in the list of DOM-free renderer modules tested without Electron, a note on the activity-line E2E)

### Task 4: The skill and the plan link (user-facing)
- [x] `src/cli/skill.md` §Statuses: set a short message (a few words, e.g. `--msg "running the tests"`) with `working` while working and change it at each step; the line under the session's name shows it; the hooks keep it while you work and across a permission prompt answered by the user or an orchestrator, so it need not be re-sent; it goes at the end of the turn (`done`), on `idle`, on a `status set` without `--msg`, when the user opens a `done` session; `session list` (STATUS) and `session list --json` (`status.msg`) read it back
- [x] A test that `mindal skill show` prints the new text (e.g. in `tests/unit/` next to `skill-bar.test.ts`)
- [x] `AGENTS.md`: link to `docs/plans/2026-12-19-activity-line.md` in the plan list
- [x] Run `npm run typecheck`, `npm test` and `npm run test:e2e`; look at the screenshots

## Decisions

- The activity line is the status message (`status.msg`), not a separate field or command. Why: the task asks to show the existing `--msg`; agterm's separate `session info` (markdown, colours, `--hide-after`) is more than the task needs.
- The message takes the place of the terminal-title line while it is shown; the title shows again when the message goes, and stays in the row's tooltip. Why: the row already has a dim second line (the title); a third line would change every row's height and layout.
- The line comes from the session's own message, never from a folded row's hidden descendant. Why: the line says what this session is doing; the badge already carries the descendant's blocked/done.
- No line for `idle`. Why: the badge shows nothing for `idle` either, and `idle` means no activity.
- A `status set --hook` without `--msg` keeps the current message (a new internal `keepMsg` of `session.setStatus`), except a move to `done` from another state and any `idle`, which clear it (a hook `idle` never brings back a kept message, so a later Claude session in the same terminal starts without the old one); a plain `status set` without `--msg` clears it as before. Why: the PostToolUse hook of the very Bash call that sets the message would otherwise wipe it at once; `done` and `idle` from a hook mean the turn or the Claude session ended, and so did the activity.
- Opening a `blocked` session or an agent's input into it hides the line (the status goes back to `idle`, as before) but keeps the message aside; the next `working` or `blocked` hook report without `--msg` shows it again (a prompt reported twice brings it back with the second `blocked`, and that reset puts it aside again). Opening a `done` session or an agent's input into it clears the message. Why: `blocked` means the turn goes on after the answer (from the user or an orchestrator), and the hooks report one permission prompt twice while a watched session is reset after each; `done` means the turn ended.
- Claude Code's hooks do not fill the line (no tool names, prompts or notification texts); the installed hook commands stay the same. Why: like agterm, whose bundled hooks never write its activity line; the hooks need no `setup claude` rerun (only the skill file's pre-approval of `status set` does).
- The message is never saved across a restart. Why: like agterm's activity line; statuses already start `idle` after a restart.
- Not done: when the user stops a turn with Esc, or denies a permission prompt and Claude waits for input, Claude Code sends no Stop hook, so the session stays `working` and the old message shows until the next prompt (whose UserPromptSubmit hook clears it). Why: beyond the task; the working badge has the same limit today. Solved later for Claude Code versions that state their status: `docs/plans/2026-12-29-accurate-statuses.md`.
- Not done: an exited session keeps its last status and so its message, dimmed with the rest of the row. Why: beyond the task; exited sessions keep their status today.
- Not done: `--msg ''` stores `''`, not `null`, so `--json` shows `"msg": ""`; the line is cleared all the same. Why: beyond the task; the wire output stays as it is.
- With `keepMsg`, an `error` report keeps or brings back the message like `working`. Why: no installed hook reports `error`; a hook-style report of it is still activity of the same turn.
- The kept-aside message is dropped when the shell itself ends the session's command line (an OSC 133 D with the session's nonce). Why: a `claude` killed or crashed runs no `idle` hook, and a later `claude` in the same terminal would otherwise bring back the old message on its first prompt; a mark a program prints (ssh, tmux) ends no line and drops nothing.
- Not done: after `error --msg 'build failed'`, a following `working --hook` keeps `build failed` as the working message until the agent sets a new one. Why: beyond the task; as specified (`working` keeps the current message).
- Not done: a row without a terminal title grows from one line to two while a message shows, so the rows below it move by half a row when a message is set and back when it goes. Why: beyond the task; Claude Code rows already carry a title, and reserving the line on every row would change rows that never get a message.
- Not done: only agents that load the Mindal skill learn to set the message; its description (`setup claude`'s skill file) still loads it for work with other sessions, the session bar or Mindal itself. Why: naming the status message there would load the whole skill into every agent in a Mindal session, a context cost the task does not ask for; orchestrating agents, whose helpers the user watches from the sidebar, do load it.
- The skill file `setup claude` writes pre-approves `status set` in its `allowed-tools`, as `Bash(mindal status set:*)` and `Bash('<shim>' status set:*)`, next to the two `skill show` forms. Why: the skill asks for a message at each step, and a permission prompt for each one would mark the session `blocked` and call the user for a cosmetic line; `status set` changes nothing but a session's status and its message.
- The skill tells agents that `setup claude` pre-approves `status set`, and that if setting the message still asks for permission they set no more messages in that session and tell the user once, naming `mindal setup claude` after an upgrade as the way to the current pre-approval without claiming it as the cause; the README says to run it again after an upgrade. Why: `skill show` serves the new instructions to existing installs at once, while their SKILL.md keeps its old `allowed-tools` until `setup claude` runs again.
- Not done: a plain `status set` from a Claude session under the background supervisor is not routed to its attach sessions; the skill tells agents there (`CLAUDE_JOB_DIR` set) to set no message. Why: routing plain reports is beyond the task; under the supervisor `$MINDAL_SESSION_ID` names the shell that started it, so a message would land on an unrelated row that no hook resets.
- A job-control stop of the session's command line (Ctrl+Z, `JOB_STOP_EXIT_CODES`) keeps the kept-aside message. Why: the program is still alive and `fg` resumes it, as the restore line is kept for the same codes.
- A `keepMsg` report does not keep a message stored with `idle` (a plain `status set idle --msg`). Why: `idle` shows no line and means no activity, so a hook's next `working` must not bring that message up as the new turn's.
- The UserPromptSubmit hook's `working --hook` sends no `keepMsg`, so a new prompt clears the message and the one kept aside; `status set --hook` tells it from PostToolUse's by the `hook_event_name` of the hook's JSON on stdin, read for `working` without `--msg`, and the installed hook commands stay the same. Why: a turn stopped with Esc or a denied permission prompt sends no Stop hook, and without this the next turn would show the old turn's message, or bring back the one set aside when the user opened the `blocked` session to deny the prompt.
- The end of a `jobs`/`bg` line and `fg` for a job that does not exist keep the kept-aside message too, under the same conditions that keep the restore line. Why: the stopped `claude` is still alive, and the next `fg` resumes it with its turn.
- The skill file pre-approves `mindal status set:*` for any session, not only the agent's own. Why: Claude Code's Bash rules match the literal command text, and a rule for the `"$MINDAL_SESSION_ID"` form cannot be checked here without the real `claude`; a wrong rule would bring back a permission prompt for every message.
- A `keepMsg` report of `working`, `blocked` or `error` keeps no message from `done`; `done` from `done` keeps its own. Why: a `done` message tells what ended (e.g. an agent's `done --msg "tests pass"` in the middle of a turn), so the next PostToolUse hook would otherwise show it as the work going on ("working: tests pass").
- The shell's own end of the command line still drops the kept-aside message, although the UserPromptSubmit hook clears it on a new prompt. Why: it is the fallback when that hook's JSON could not be read from stdin in time (the CLI then sends `keepMsg`), and for a `claude` killed without its hooks.
- Not done: no test runs the real `claude` to check that the skill's `allowed-tools` rule lets `mindal status set "$MINDAL_SESSION_ID" working --msg …` run without a permission prompt on later turns. Why: it needs the real login and paid model turns (`tests/real-claude/`, opt-in); the skill's fallback tells agents to stop setting messages and tell the user once if a prompt appears.
- A `working --hook` report reads the hook's whole JSON from stdin to tell UserPromptSubmit from PostToolUse, even when PostToolUse carries a large `tool_response`. Why: Claude Code writes the JSON and closes stdin, so the read ends at EOF without waiting; stopping before EOF could break Claude Code's write into the hook's pipe, and one parse per tool call costs milliseconds.
- Not done: a message set explicitly with `blocked --msg` (e.g. a question) is kept aside like any other when the session is opened, and the next `working` hook shows it as the activity. Why: beyond the task and rare (a blocked Claude Code session gets its `blocked` from the hooks, which carry the working message); telling the two apart needs a flag per message.
- Not done: the acceptance criterion "`npm run test:e2e` passes" did not hold in full local runs on this machine: hover and drag steps of `claude-resume.spec.ts` and `sidebar-resize.spec.ts` failed intermittently (2 of 108 in one run, 6 in another), and the same specs fail the same way on the base commit d949342; `activity-line.spec.ts` and `lock-status.spec.ts` passed every time, and `npm run typecheck` and `npm test` passed (a timing test of `core-theme.test.ts` failed once and passed on rerun). Why: the failures are not caused by this change; CI is the place to confirm the suite.
