# Accurate statuses

## Specification

### Goal
A session's status shows what its agent is really doing: it leaves `working` when the turn is stopped, and leaves `blocked` as soon as the user answers.

### Requirements
- Mindal's terminals take part in the Program Status Protocol (OSC 7501, revision 0.4), by which Claude Code (its documentation says 2.1.295 and later) and Codex (its source says 0.164 and later) state what they are doing: the support query is answered, and the states of these two agents (`app=claude-code`, `app=codex`) set their session's status.
- A Claude Code or Codex turn stopped with Esc, or ended by a denied permission prompt, sets the session `idle`, and its activity line goes.
- A permission prompt or question the user answers sets the session `working` at once, also while the approved command still runs.
- While a program states its own status, a hook report that contradicts it changes nothing: a hook that arrives late, `PermissionRequest` in Codex's auto review, `Stop` while Claude goes on (background agents, another Stop hook that continues the turn).
- A Claude turn that ends and leaves only background shells running (a dev server) is still `done`, as today, although Claude states `working` then; not before all Stop hooks have finished.
- The status changes as soon as the agent states it (within a second), not at the next hook.
- An orchestrating agent can learn that the user stopped a turn: a `session wait` with `idle` in its list returns `idle` then, and also when the agent ended with a turn or question open, but not for the `idle` an agent states before its first turn or after a `done` was seen.
- `session wait` and notifications follow these statuses: no `done` or `blocked` that is not true, and a `done` that no `wait` has read yet is not lost when the user looks at the session.
- An agent's own `mindal status set` always applies, and its message is kept and cleared by today's rules.
- When the program ends (also killed), a `working` or `blocked` it stated goes to `idle`. A program stopped with Ctrl+Z keeps its status, and `fg` brings its stated status back.
- Nothing to set up: neither `mindal setup claude` nor `mindal setup codex` has to run again. Agents that state nothing keep today's hook statuses.

### Out of scope
- Agents that do not state their status: Claude Code before 2.1.295, inside tmux or with `CLAUDE_CODE_DISABLE_TERMINAL_TITLE=1`; Codex before 0.163. They keep the hooks' limits. (Codex 0.163 states its status but has no `done`: see Decisions.)
- Statuses of other programs that speak the protocol: their reports are read and ignored.
- Showing the protocol's `msg`, `title`, `progress` or the records of single background tasks.
- A setting for the protocol.

### Acceptance criteria
- A program in a session that writes `OSC 7501 ; ? ST` gets the answer `OSC 7501 ; ? : states=… : kinds=… ST`, once, whether or not the window shows the session.
- With stated `working` then `idle`, the session is `idle` without a message; with `blocked` then `working` it is `working` before any PostToolUse hook, and keeps the message.
- Each contradicting hook report of the requirements leaves the status as it is (tests over the real CLI and run-core); without stated statuses the existing hook tests pass unchanged.
- A Stop hook whose `background_tasks` are all shells gives `done` once the agent states its root `working` again; not before, not when a tool or prompt hook comes first (another Stop hook made the turn go on), and not with a running subagent.
- A `done` that is the first state stated (`claude attach` to a finished background session) raises no `done`.
- A report with another `app`, or none, changes no status.
- `session wait --status done,blocked` started before a turn returns on the stated `done`, does not return for a contradicted hook, and still returns `done` after a stated `done` → `idle`. With `idle` in the list it does not return for a starting agent's `idle` (also after its trust question), and returns `idle` for a stopped turn, also when the row already shows `idle` because the user opened the `blocked` session, or an agent pressed a key in it, before the denial.
- Notifications: one per real `blocked` or `done`, none for contradicted hooks (E2E).
- A program killed while it stated `working` leaves the session `idle`; Ctrl+Z leaves the status; `fg` restores the stated one.
- The opt-in real-claude test covers Esc, a denied prompt and an approved long command with the real `claude`, and passes on macOS.
- `npm run typecheck`, `npm test` and `npm run test:e2e` pass (failures that also happen on the base commit are named).

## Architecture

### Project's user
A person running coding agents (Claude Code, Codex) in Mindal's sessions, who reads the sidebar, the badge and the notifications to see which session needs them; and an orchestrating agent that relies on `mindal session wait`. User-facing: yes.

### What the agents send (measured)
Claude Code 2.1.358 was run (in a run-core with an OSC 7501 answer added), Codex 0.180.0 was read in its source at the release tag, not run.

| Case | Claude Code: hooks | Claude Code: OSC 7501 | Codex: hooks | Codex: OSC 7501 |
| --- | --- | --- | --- | --- |
| Esc in a turn | `Interrupt` (2.1.335 and later), no Stop | `idle` | `Interrupt`, no Stop | `idle` |
| Esc or No at a permission prompt | `Interrupt` | `idle` | `Interrupt` | `idle` |
| No with a comment | later tool hooks, Stop | `working` | none | `working` |
| Approval of a long command | none until PostToolUse at its end | `working` at once | none until PostToolUse | `working` at once |
| Turn end | Stop | `done`, after all Stop hooks finished | Stop | `done` or `error` |
| Turn end with a background subagent | Stop | stays `working`; `done` when all is over | Stop | `done` |
| Turn end with a background shell started in this turn | Stop, `background_tasks: [{type: "shell", …}]` | root `working` again, with a `msg` | Stop | `done` |
| Esc or a denied prompt while an earlier background shell runs | `Interrupt` | `idle` | | |
| That background shell ends | UserPromptSubmit (Claude reacts in a new turn), Stop | `working`, then `done` | | |
| Failed turn | not observed | not observed | none (source) | `error` |
| Trust question at the start | none | `blocked`, `clear`, `idle` | none | `blocked` in a child record |
| Queued prompt sent on by Esc | `Interrupt`, while the next turn already runs | stays `working` | | |
| `claude attach` to a working / finished background session | routed hooks | `clear`, `working` / `done` | | |
| Exit | SessionEnd | `clear` | SessionEnd | `clear` |

- The transcript shows an interruption (`[Request interrupted by user]`) but neither a pending prompt nor its approval. The title shows only working or not (Claude's spinner glyph), not blocked. `~/.claude/sessions/<pid>.json` holds the same state (`busy`, `waiting`, `idle`) but is undocumented and local to the machine.
- Claude states a state only when it changes and only after the terminal answered its query at the start; after Ctrl+Z and `fg` it does not state it again. Codex needs no query, sends `clear` at a suspend and around an external editor, and states its state again after them; its `done` goes to `idle` with the user's next key.

### Components
- `src/core/program-status.ts` (new; no Node APIs, no `electron`): the protocol and the per-session record keeping.
  - `parseProgramStatus(data): ProgramReport | 'query' | null` by the specification: `key=value` pairs split at `:`, whitespace trimmed, a malformed pair skipped, unknown keys ignored, the last of a repeated key wins; `null` for a missing or unknown state, a bad `id` (over 8 segments of 32 characters, 128 in all, other characters), or a sequence over 4096 characters. `msg` and `title` are not decoded, as they are not used. `ProgramReport = { state: 'idle'|'working'|'blocked'|'done'|'error'|'clear', id: string, app: string | null }` (`''` is the root id).
  - `PROGRAM_STATUS_REPLY`: the answer to the query, with both lists.
  - `class ProgramStatus` (one per session, no I/O) holds the records by id (at most 64, the least recently updated goes), the state of the turn and a mark; each input returns an `Effect`: `null` (nothing), `{ set: state }` or `{ settle: true }` (`idle` that `session wait` is not told of; a `done` or `error` stays for it, a `blocked` or `working` that is over does not). Its rules are the next section.
- `src/core/session-host.ts`: an OSC 7501 handler on the headless terminal's parser: the query is answered through `input()` like the other queries; a report goes to the new host event `onProgramStatus(id, report)`; nothing after a kill request. The window's xterm.js ignores the unknown OSC, so it needs no change.
- `src/core/model.ts`: `{ set }` is `setStatedStatus(id, state)`: `setStatus` with the hooks' message rule (`keepMsg`), skipped only when both the shown status and `reported` already are that state: a `blocked` session the user opened shows `idle` while `reported` is still `blocked`, and the denial's `idle` must reach `session wait` and drop the message kept aside. `{ settle }` is the new `settleIdle(id)`: status `idle`, no message, none kept aside; `reported` keeps `done` and `error`, and becomes null when it is `blocked` or `working` (an answered trust question blocks nothing any more).
- `src/core/core.ts`: keeps a `ProgramStatus` per session and passes it: the reports; whether the end of the program will be seen (`ends`: `'line'` while a command line the shell itself announced runs, i.e. `commandStarted` got the line, `'exec'` in an `--exec` session, else `'unknown'`, e.g. cmd.exe); the shell's own line end (`lineEnded`: a job stop, `fg` for no such job, or an end; not called for a `jobs`/`bg` line), a started `fg`/`%…`; the process exit, before `setExited`. A closed session is forgotten. `session.setStatus` with the internal `hook: true` (and `shellsLeft: true`) asks `hook()` first, for a report routed to a `claude attach` session too; one that does not apply returns the session unchanged, but still marks a routed session as routed, so a detach resets it as today. A `status set` without `--hook` always applies and changes nothing in `ProgramStatus`.
- `src/cli/main.ts`: `status set --hook` sends `hook: true`, and for `done` `shellsLeft: true` when the hook's JSON has a non-empty `background_tasks` whose entries are all of `type: "shell"`.
- `tests/real-claude/statuses.test.ts` (new, same rules as `background.test.ts`): Esc in a turn, Esc at a permission prompt, an approved `sleep`.

### Rules of `ProgramStatus`
Records: only `claude-code` and `codex` count; a child without `app` takes its nearest recorded ancestor's (reports of other apps leave no record, so a program of another app in between is skipped); a report of another or unknown `app` is ignored; a `clear` needs no `app` and counts as the app of the records it removes. A report replaces its record; `clear` removes a record with its children, without an id all.

Stated state: `blocked` when any record is, else the root's, else (children only) `working` when one works, else none.

Turn: `none`, `question` (only questions so far), `running`, `left` (a question cleared without another statement), `unknown` (a resumed job whose records were not kept: it may be an agent in mid-turn).

| The stated state | Effect | Turn after |
| --- | --- | --- |
| becomes `working` | set | `running` |
| becomes `blocked`, or a report that itself says `blocked` repeats it (the next prompt of a queue) | set | `running` stays, else `question` |
| becomes `idle` | turn `running` or `question`: set (stopped or denied); `left`: settle; `unknown`: set for Claude Code, settle for Codex; `none`: settle after a stated `done`/`error`, else nothing | `none` |
| becomes `done` or `error` | turn `running` or `question`: set; `left`: settle; `unknown`: set for Claude Code, settle for Codex; `none`: nothing (an old result, e.g. at `claude attach`) | `none` |
| becomes none by a `clear`, Claude Code | `running`: set `idle`; `question`: settle | `running` → `none`, `question` → `left` |
| becomes none by a `clear`, Codex | `ends` known: nothing, the status stays until the next statement or the end; unknown: `running`: set `idle`, `question`: settle | `running` stays (`none` when `ends` is unknown), `question` → `left` |
| becomes none by a report (only children that are `idle`, `done` or `error` are left, no root) | nothing, the status stays | stays |
| stays the same | nothing, except the marked turn end | |

- A `clear` that removes the last `blocked` record of a `question` first makes the turn `left`, and only then the table applies: Codex's trust question (a child record) beside a root that already states `idle` settles, it does not set.
- Marked turn end (background shells): a `done` hook with `shellsLeft` while `working` is stated and the turn is `running` sets the mark. The next root report `working` then sets `done` and the turn is `none`; any change of the stated state and any `working` hook drops the mark. Later `working` reports of the root change nothing.
- `hook(state, shellsLeft)`: nothing stated: applies, as today. Else `working` applies when `working` is stated (and the turn is `running` again: a new prompt while a shell still runs), `blocked` when `blocked` is stated, `idle` unless `working` or `blocked` is stated, `error` always, `done` never. An applied `done`, `error` or `idle` closes the turn (`none`).
- End of the program (line end, process exit): turn neither `none` nor `unknown`: set `idle`; the current records, turn and mark are forgotten.
- Job stop (Ctrl+Z): the count of stopped jobs goes up, the status stays and nothing counts as stated. While exactly one job is stopped, its records, turn and mark are kept aside, also when it stated nothing; with a second one nothing is kept of either, as the shell does not say which one an `fg` resumes.
- `fg`/`%…`: the count goes down, not below 0. What is aside comes back, and a stated `working` or `blocked` is set when the turn is `running` or `question`; `done`, `error` and `idle` are never set again. With nothing aside nothing is set, and the turn is `unknown`, also at a count of 0: the stop of a chained line (`claude; ls`) is not seen, and an `fg` for a job started with `&` takes the count of another.
- `fg` for no such job (`noJob`) is undone: the count and what was aside are as before, but a status it set stays. That `fg` and a resumed job that failed both end with 1: a job that stated something since the `fg` was there, so it ended. Any other line leaves the count and what is aside alone; the end of a `jobs`/`bg` line is not told.
- The exit of the process forgets the stopped jobs.

### Data flow
Claude asks `OSC 7501 ; ?` → main's headless terminal answers → Claude writes `state=…` at each change → `session-host` parses it → the core keeps the record and sets the Model's status → `session.status` event → sidebar, `session wait`, notifications. Hooks arrive in parallel through the CLI (about 100 ms later) and are checked against the record.

### Compatibility
- With support announced, Claude leaves its `✳`/spinner glyph out of the title, so a row's title no longer starts with it.
- A failed Codex turn shows `error`; before it stayed `working`, as Codex runs no Stop hook then. `notifications.statuses` lists only `blocked` and `done`, so it raises no notification, as before.
- A trust question now shows `blocked` (and may notify); a session whose background subagent still works stays `working` after the main turn, where it said `done` before.
- A program that prints these bytes on purpose can fake its own session's status, as it can its title.
- Windows: ConPTY passes unknown OSC sequences on, as the shell integration's OSC 633 relies on; whether the answer to the query reaches Claude there is unverified. Without it the hooks work as today.

## Tasks

### Task 1: Read the Program Status Protocol
- [x] `src/core/program-status.ts` with `parseProgramStatus`, `PROGRAM_STATUS_REPLY` and `ProgramStatus`, as in Architecture
- [x] `tests/unit/program-status.test.ts`: every state, whitespace, unknown and repeated keys, malformed pairs, limits, ids and children, clear with and without an id, queued `blocked`, other apps, every row and bullet of `Rules of ProgramStatus`, with the recorded sequences of `What the agents send` as cases (trust question, attach, background shell and its end, Codex's editor, Codex's startup question beside an `idle` root)

### Task 2: A session's status follows what its program states (user-facing)
- [x] `session-host.ts`: answer the query, report `onProgramStatus`, nothing after a kill; unit tests with a fake PTY (the answer once, BEL and ST terminators, a sequence split over chunks)
- [x] `Model.settleIdle` and the skip rule; unit tests with `markSeen` and `agentInput` between `blocked` and `idle`
- [x] `core.ts`: the wiring of Architecture (`ends`, line end, Ctrl+Z, `fg`, exit, close, an `--exec` session); unit tests over a fake PTY, and an integration test with the real bash: a script states `working` and is killed, is stopped with Ctrl+Z and resumed, also with another line run in between
- [x] `session wait`: integration tests for `done`, `done` → `idle`, and `idle` in the list: a starting agent, after the trust question, a stopped turn, a denial after the user opened the session, a first `done` as at `claude attach`
- [x] ARCHITECTURE.md (Statuses, the terminal queries, the component table), AGENTS.md (the source layout line of the new file, the link to this plan)

### Task 3: Hooks yield to the stated status (user-facing)
- [x] The CLI sends `hook` and `shellsLeft`; the core's rule; params checked (`invalid_params` for a non-boolean)
- [x] Unit tests of the rule's table; integration tests through the real shim (`claude-hooks.test.ts`, `codex-hooks.test.ts`): each contradicted hook, the background shells with and without another Stop hook that goes on, a new prompt's message reset, background-routed reports
- [x] ARCHITECTURE.md (CLI table's `status set`, hooks), `status set --help`

### Task 4: E2E, the real claude, docs (user-facing)
- [x] `tests/e2e/program-status.spec.ts`: a script in an unselected session states a turn (Esc: `working` → `idle`, no line, no notification; approval: `blocked` → `working`, one notification; `done`: one notification), contradicting hooks run through the app's shim meanwhile; on Windows with PowerShell where it can run
- [x] `tests/real-claude/statuses.test.ts`; run it once with `MINDAL_REAL_CLAUDE=1` and record the result here: passed on macOS on 2026-12-30 with Claude Code 2.1.358 (Haiku 5.5), twice, alone and after `background.test.ts`, which passed too
- [x] README.md: what the statuses follow, versions, which of the known cases each agent had and has now, background sessions, no setup to repeat, tmux and the other limits, Codex's auto-review limit only for older versions, the titles without the glyph; `skill.md`: Statuses, a child stopped by the user is `idle`, so the wait for a turn becomes `--status done,blocked,error,idle` and the wait after `blocked` (Codex's auto-review advice too) `--status working,done,error,idle`, with what to do after `idle` (the turn has no result: read the session, tell the user) and `error`, the trust question is `blocked`, a Codex child reports without trusted hooks, the auto-review `blocked` is of older versions only; ARCHITECTURE.md and AGENTS.md for the tests
- [x] `docs/plans/2026-12-19-activity-line.md` and `2026-12-19-codex-status.md`: a note at the solved `Not done:` lines that points here
- [x] Full `npm run typecheck`, `npm test`, `npm run test:e2e`

## Decisions
- OSC 7501 is the signal, for Claude Code and Codex. Why: both agents state their own state there, it covers Esc, denial and approval, it needs no setup step, and it is a published protocol; the transcript and the title do not show approvals, and `~/.claude/sessions/<pid>.json` is undocumented.
- Claude's `Interrupt` hook is not installed. Why: it also fires while a queued prompt already goes on, with that prompt's own `prompt_id`, so taking it as `idle` gives a wrong `idle`; agents that state their status do not need it.
- A hook that contradicts the stated status is dropped, one that agrees applies. Why: hooks arrive through a process, later than the terminal's output; agreeing hooks still reset an agent's own `status set` and the message of an old turn.
- Only `claude-code` and `codex` set a status. Why: statuses, the badge and notifications for builds and other tools are beyond the task. Since then Kiro CLI (`kiro-cli`) sets one too: `docs/plans/2027-01-01-kiro-status.md`.
- A Claude turn that leaves only shells is `done` at the agent's next statement, not at the Stop hook. Why: another Stop hook may make the turn go on, and a `done` before that is wrong.
- `session list --json`, `events` and the protocol's documented parameters do not change. Why: the correction is the core's own; `hook` and `shellsLeft` are internal like `keepMsg`.
- `skill.md` tells orchestrators to list `error` and `idle` in their waits. Why: without them a failed turn or one the user stopped is seen only at the timeout; the `idle` stated before a first turn is not reported, so the wait does not return early.
- `clear` from Codex keeps the turn open, from Claude Code it does not. Why: Codex clears around an external editor in mid-turn and states its state after it; Claude Code clears only after the trust question and at its end (measured: not at its editor nor at Ctrl+Z), also inside `ssh`, where the end of the line is hours away.
- Not done: a Codex quit in mid-turn inside `ssh` (or killed there, as a Claude Code killed there) keeps `working` until the `ssh` line ends. Why: a remote program's end is not visible, and an earlier `idle` could be wrong.
- Not done: a program stopped with Ctrl+Z and then killed keeps its last status until the next one is set. Why: the shell does not say that a stopped job died; the same as before.
- Not done: `done` for Codex 0.163, which ends every turn with a stated `idle`; the session shows `idle` then. Why: 0.164 and later state `done`, and the README asks for 0.164; telling that one version apart is not worth a rule.
- Not done: a notification for `error`. Why: `notifications.statuses` has no such choice today, and a new choice is beyond the task.
- Not done: a turn that leaves a background shell when Mindal's Stop hook is not installed stays `working` until the shell ends. Why: only the hook's JSON tells a shell from a background agent.
- Not done: Esc, denial and approval for agents that state nothing (tmux, `CLAUDE_CODE_DISABLE_TERMINAL_TITLE=1`, older versions). Why: no reliable signal is left there; a guess risks a wrong `idle`.
- Not done: verification on Linux and Windows, and with a running Codex. Why: only macOS is at hand, and Codex was read in its source.
- This branch is based on `main` at 0.3.0 (6e869d0, with PR #44, the viewer's keyboard focus). Why: the branches of 0.4.0 start from the released version; #44 touches no code of this change.
- A child report without `app` takes the app of its nearest recorded ancestor, also when a program in between belongs to another app. Why: records of other apps are not kept, both agents name their app in every report, and a second program writing below an agent's records is not known to exist.
- A report that leaves only records that state nothing together (children that are `idle`, `done` or `error`, no root) changes nothing. Why: neither agent does it, and when unsure the status stays.
- Not done: taking back the status that a started `fg` sets when the job turns out not to exist. Why: it differs from the shown status only when another agent ran between the Ctrl+Z and a mistyped `fg`; not setting it would leave another agent's `done` on a job that works again.
- The end of a routed `claude attach` leaves a reported `done` or `error` to `session wait`; the row goes to `idle` as before. Why: a finished turn that no `wait` has read is not lost when the user looks at the session, and a detach is no other case.
- A full reset of the terminal (RIS, `ESC c`) keeps the records, unlike the protocol's text. Why: neither agent sends one, and a `reset` run while an agent works must not hide its state.
- Not done: a `done` or `error` stated in the last output before the process exits. Why: the terminal parses that output after the exit is reported; neither agent does this, and the session shows as exited.
- At most one notification per session, status and second. Why: a program's output changes the status as fast as it is read, and the protocol asks terminals to limit notifications; a `blocked` right before a `done` still shows both, and the badge follows every change.
- The real-claude test of the statuses runs `claude` without the user's own settings (`--setting-sources project,local`), unlike `background.test.ts`. Why: an installed Mindal's hooks would report to the test's core too, and the user's permission rules could answer the prompts it waits for.
- The files of `tests/real-claude/` run one after the other. Why: one starts a Claude supervisor, and each skips itself while one runs.
- Not done: the cleanup check of `tests/real-claude/background.test.ts` logs "unexpected `claude agents --json` shape" with Claude Code 2.1.358 and would then leave a supervisor it started running. Why: it was so before this change and is outside the task.
- `TMUX` and `TMUX_PANE` that Mindal itself inherited stay in a session's environment. Why: measured with Claude Code 2.1.358, a session with an inherited `TMUX` still gets its query answered and states its status; only a real tmux in between keeps the query from Mindal.
- With one job stopped by Ctrl+Z in a shell its records come back with any `fg`; with several nothing is kept, hooks apply as without the protocol, and the next statement of the resumed Claude Code counts whatever it is. Why: the shell does not say which job an `fg` resumes, records of another job would give a wrong `idle` or drop true hooks, and one count is a rule simple enough for a rare case.
- A resumed Codex whose records were not kept only settles by its first `idle`, `done` or `error`. Why: it states its state again after every `fg`, so that may be an old `done`; when it works it says so first.
- Not done: noticing that a stopped job was killed (`kill %1`) or went on by `bg` and ended. Why: the shell does not announce it; the count of stopped jobs stays too high then, which only means that records are not kept.
- Not done: `done` for a Claude Code turn that leaves only background shells when the agent was resumed with several jobs stopped: its `working` for the shells follows the Stop hook's `done`. The session then shows `working` until the shells end or the next turn is over. Why: nothing is stated at that hook, so it cannot mark the turn, and the case is rare.
- Not done: a clean full `npm run test:e2e` on the very last commit. Why: that run gave 147 passed, 3 skipped and one failure, `sidebar-resize.spec.ts` "the sidebar shrinks with a narrow window…" (a drag that did not register, 272 px instead of 400); the spec then passed 4 of 4 repeats alone, the full run one commit earlier had passed (148 passed, 3 skipped), and the drag steps of this spec are recorded as intermittent in `2026-12-19-activity-line.md`. This change touches nothing in `src/renderer`.
