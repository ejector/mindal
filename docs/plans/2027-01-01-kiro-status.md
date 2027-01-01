# Kiro statuses

## Specification

### Goal
A Kiro CLI session in Mindal shows its status (`working`, `blocked`, `done`, `error`, `idle`) in the sidebar, the badge, the notifications and `mindal session wait`, as Claude Code and Codex sessions do, with nothing to set up.

### Requirements
- R1. The status that Kiro CLI states to the terminal (the Program Status Protocol, OSC 7501, `app=kiro-cli`) sets its session's status, by the rules that hold for Claude Code and Codex: each change at once, `idle` before the first turn is no news, a program that ends or is killed in mid-turn leaves `idle`, an unread `done` or `error` stays after its exit.
- R2. Kiro's `clear` ends an open turn at once (it sends one only at its exit), as Claude Code's does.
- R3. After Ctrl+Z and `fg` Kiro states its last state again: with one stopped job nothing changes by that; where Mindal kept no records (several stopped jobs) a first `idle`, `done` or `error` may be an old one and only settles, as Codex's.
- R4. Mindal knows a Kiro process where it asks which agent runs: a `claude` or `codex` that Kiro starts is a nested agent, whose hooks report nothing for the session; and a session where Kiro runs and states its status keeps it when a routed `claude attach` client there has ended.
- R5. Hooks of a Claude Code or Codex that states nothing itself (an older version) still set the status when it is started in the same shell after a Kiro that exited on a stated `done` or `error` (Kiro sends no `clear` then), also in a shell that does not show where a command line ends.
- R6. The documentation says what a Kiro user gets and the limits: Kiro CLI 3.14 and later with its default agent harness; no setup; the question whether to trust a folder shows no status; a turn that leaves background jobs running stays `working` until they end; "Deny once" lets the turn go on (`working`, then `done`), unlike Esc; nothing reaches Mindal inside tmux or with `KIRO_NO_PROGRAM_STATUS` set; statuses only (no session bar, sessions submenu or restore). The skill tells an orchestrating agent how to start a Kiro child and wait for it, and when not to wait again.
- R7. Claude Code's, Codex's and other programs' statuses behave as before.

### Out of scope
Kiro CLI before 3.14; its `--v2` harness; Kiro hooks and a `mindal setup kiro`; a status for Kiro's trust question; a Kiro session bar, sessions submenu or restore after a restart; a Mindal skill installed into Kiro; a test that runs the real `kiro-cli`.

### Acceptance criteria
- AC1. In a session, reports with `app=kiro-cli` in the measured order (`idle`, `working`, `blocked`, `working`, `done`, for an allowed and for a denied prompt; `working`, `idle`; `working`, `blocked`, `idle`; `clear`) set `working`, `blocked`, `working`, `done`, `working`, `idle`, `working`, `blocked`, `idle`, and the `clear` nothing more.
- AC2. `session wait --status done,blocked,error,idle` on a program that states as Kiro does returns `blocked` at a permission prompt, `done` at a turn's end and `idle` after Esc.
- AC3. Ctrl+Z and `fg` of one such program leave its status; resumed beside another stopped job, a first stated `done` only settles (the row goes `idle`, no `done` is notified or given to `session wait`) and a `working` followed by `done` sets both. A `clear` in mid-turn sets `idle`, also where the end of the command line is seen.
- AC4. The hook guard counts one run for the process chain `kiro-cli` → `bun …` → `node …`, and two when a `claude` or `codex` runs below it; `agentSessions` names a session where `kiro-cli` runs.
- AC5. After a stated `working` and `done` of Kiro and no end of a line, a `working` and then a `done` hook apply; while Kiro's turn runs, hooks are judged as today; after a stated `done` of Claude Code or Codex they are judged as today.
- AC6. The existing tests of Claude Code's and Codex's statuses pass unchanged, and a program with another `app` still sets nothing.
- AC7. README.md, ARCHITECTURE.md, AGENTS.md and the skill say what R6 asks.
- AC8. `npm run typecheck`, `npm test` and `npm run test:e2e` pass.
- AC9. Against the real Kiro CLI 3.14.0 (by hand, macOS): `session wait` and `session list` of a core built from this branch show `blocked` at a permission prompt, `done` after it is allowed, and `idle` after Esc in mid-turn.
  Checked with the code of Task 1 (fda5983), kiro-cli 3.14.0 and a bash session: `session wait --status done,blocked,error,idle` gave `blocked` at the prompt, `done` after "Allow once", and `idle` after Esc in the next turn; `session list` showed the same, `working` in the turn, and `idle` after `/quit`.

## Architecture

### Project's user
A person running coding agents in Mindal's sessions, who reads the sidebar, the badge and the notifications to see which session needs them; and an orchestrating agent that relies on `mindal session wait`. User-facing: yes.

### What Kiro states (measured)
kiro-cli 3.14.0, run in a PTY on macOS; every report has `app=kiro-cli`:

| Case | OSC 7501 |
| --- | --- |
| Start with a prompt | `idle`, `working` |
| A tool runs | `working` with a `msg` |
| Permission prompt, then allowed | `blocked:kind=permission`, then `working` at once |
| "Deny once" at the prompt | `working` at once (the turn goes on), then `done` |
| Turn end | `done` |
| Esc in mid-turn, or at the permission prompt | `idle` |
| Ctrl+Z (twice), then `fg` | nothing, then the last state again (`working`, or `done` after a finished turn) |
| External editor | nothing |
| `/quit` after an `idle` | `clear` |
| Exit after a `done` (also Ctrl+C twice) | nothing |
| Trust question for a new folder | nothing until it is answered, then `idle`, `working` |
| Two sub-agents | the root record only |
| A turn ends while background jobs or workflows run (from the source, not run) | `working` with a `msg` until they end, then `done` |
| Esc while background jobs or workflows run (from the source, not run) | `working` until they end |
| Several permission prompts queued (from the source, not run) | `blocked` once: after an answer the next prompt follows with no `working` in between, and a report equal to the last one is not sent |

It sends no support query and states the same with and without an answer. Its source also has `error` for a failed turn, and child records (`id`, `title`, `app`) with an aggregated root for KMUX (several Kiro sessions in one terminal); neither was run. Through its hooks an Esc in mid-turn is not seen (no `Stop`), so hooks would be worse than what it states.

Process tree: shell → `kiro-cli chat …` → `…/kiro-cli/runtime/<v>/bun --aot-program-file=…/runtime/<v>/aot/bun` (no script; its source falls back to `bun …/tui.js`) → `…/runtime/<v>/node --experimental-wasm-modules …/runtime/<v>/kas/node_modules/@kiro/agent/dist/server/acp-server.js --transport=stdio --auth=acp-callback` → the shells of its tools. On macOS the runtime folder is in `~/Library/Application Support`, a path with a space; Linux's folder was not checked.

### Changes
- `src/core/program-status.ts`: `App` gains `kiro-cli` (`isApp`). The rule for an unknown turn (`became`), now tied to `codex`, asks whether the app states its state again after `fg`: Codex and Kiro do, Claude Code does not. `clear` needs no change: only Codex's keeps the turn open. Header and comments name Kiro, and the decision in `docs/plans/2026-12-29-accurate-statuses.md` that only the two agents set a status points here.
- `src/cli/hook-guard.ts`: `isKiroProcess` (the executable's name is `kiro-cli`), counted by `isAgentProcess`. Its `bun` and `node` children run no agent script, so a Kiro is one run.
- `src/core/claude-attach.ts`: `isKiroCommandLine` (the program is `kiro-cli`, any path, `.exe`), used by `agentSessions`.
- `ProgramStatus.hook`: when Kiro's record is the root and no turn is open, the hook comes from another agent (Kiro has no hooks of Mindal's): the records are forgotten and the hook applies.
- No change in the protocol, the Model, the window or the CLI's commands.
- Docs: README (`Agent statuses`, a `Kiro` section, the feature and verification lists where they name the agents), ARCHITECTURE.md, AGENTS.md (the plan's entry, the source and test lines), `src/cli/skill.md` (a Kiro child; the Statuses section), the comments and the `status set` help where they list the agents that state their status.

### Data flow
Kiro writes `OSC 7501 ; state=…:app=kiro-cli` → main's headless terminal → `session-host` parses it → `ProgramStatus` of the session → `Model.setStatedStatus` → `session.status` → sidebar, badge, notifications, `session wait`. As for Claude Code and Codex.

## Tasks

### Task 1: Follow the status Kiro states (user-facing)
- [x] `src/core/program-status.ts`: `kiro-cli` as an app, the rule for an unknown turn for apps that state again after `fg`, comments
- [x] `ProgramStatus.hook`: a hook after Kiro's turn is another agent's (R5)
- [x] Unit tests in `tests/unit/program-status.test.ts`: the measured order of AC1, the hooks of AC5, `clear` in mid-turn with each `ends`, Ctrl+Z and `fg` alone and beside another stopped job, a KMUX child record
- [x] `tests/stating-agent.ts` takes `kiro-cli`; integration test: `session wait` returns `blocked`, `done` and `idle` for it (AC2)
- [x] ARCHITECTURE.md: the stated status (rules, hooks) with Kiro; AGENTS.md: this plan's entry and the `program-status.ts` and `stating-agent.ts` lines; a pointer to this plan at the decision in `docs/plans/2026-12-29-accurate-statuses.md` that only `claude-code` and `codex` set a status
- [x] `npm run typecheck`, `npm test`

### Task 2: Know a Kiro process (user-facing)
- [x] `src/cli/hook-guard.ts`: `isKiroProcess`, counted as an agent run; unit tests with the measured chain (`comm` and `args`), with a `claude` and a `codex` below it
- [x] `src/core/claude-attach.ts`: `isKiroCommandLine` in `agentSessions`; unit tests
- [x] ARCHITECTURE.md and AGENTS.md: the nested-agent guard and the agents in a session count Kiro
- [x] `npm run typecheck`, `npm test`

### Task 3: Documentation and skill (user-facing)
- [x] README.md, `Agent statuses`: Kiro CLI 3.14 and later in the text; in the table Kiro's value wherever the column "Stated by the agent" is not true for it (a denied prompt: `working`, then `done`, Esc there: `idle`; the trust question: no status; background agents and shells: `working` until they end; a failed turn: `error`, from its source, not run); the limits (tmux, `KIRO_NO_PROGRAM_STATUS`); what is verified
- [x] README.md: a `Kiro` section (no setup, 3.14 and later with the default agent harness, statuses only, the trust question) and the other lists that name the agents
- [x] `src/cli/skill.md`: a Kiro child (`kiro-cli chat "<task>"`, the wait; after a timed-out wait read the session: the trust question needs the user, a printed answer with only background jobs left needs no other wait; a denied prompt ends in `done`), the introduction and the Statuses section; `tests/unit/skill-status.test.ts` covers the Kiro lines
- [x] `status set` help and the docs tables in ARCHITECTURE.md that describe the skill
- [x] `npm run typecheck`, `npm test`, `npm run test:e2e`

### Task 4: Check with the real Kiro CLI
- [x] By hand, never by an implementing agent: run a core built from this branch with a temp `MINDAL_DATA_DIR` and no inherited `MINDAL_*`, `CLAUDE*` variables, start Kiro CLI 3.14.0 in a session, and record under AC9 what `session wait` and `session list` show at a prompt, after it is allowed, and after Esc in mid-turn

## Decisions
- Kiro's own statement (OSC 7501) is the only signal; no hooks and no setup command. Why: it covers Esc, which Kiro's hooks miss, tells an approval at once, and works with nothing to install.
- Only Kiro CLI 3.14 and later with its default harness is supported; nothing detects an older one. Why: that is the version measured; a report carries no version.
- A turn of Kiro's that leaves background jobs shows `working` until they end, as Kiro states it. Why: only the report's `msg`, a text for people, names them, and it does not tell a dev server from an agent at work.
- Not done: a status while Kiro asks whether to trust a folder. Why: it states nothing then.
- Not done: a status for a second queued permission prompt. Why: Kiro states nothing new for it. The README and the skill name the limit.
- Not done: a test against the real `kiro-cli` in the repository. Why: it needs a login and spends credits; the order of its reports is recorded here and replayed by the tests.
