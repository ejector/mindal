# Status of background Claude sessions

## Specification
### Goal
The status and the session bar of a Claude Code session that runs under Claude's background supervisor show up in the Mindal session where it is attached, and Claude processes holding Mindal variables from another run or session never change the wrong Mindal session.

### Background (measured on macOS with Claude Code 2.1.341, `claude --bg`, `claude attach`, `←`)
- A background session runs as `claude bg-spare …` under `claude bg-pty-host …` under the supervisor `claude daemon run …`, never under the terminal. Every hook and every status line call of a background session runs as a child of that session process, also while a terminal is attached with `claude attach <id>`.
- Their environment is the environment of the shell that started the supervisor (the first `claude --bg`, `←`, `/bg` or `claude agents`), for every background session, whoever dispatched or attached it. So a supervisor started in Mindal session A of run 1 makes every background session report `MINDAL_SESSION_ID`=A, `MINDAL_SOCKET`/`MINDAL_APP_PID` of run 1, after Mindal restarts too. On Windows the pipe name is random per run, so the reports fail; on macOS/Linux `hook-guard` finds no Mindal ancestor and drops them. Either way nothing reaches Mindal.
- Hook stdin and the status line JSON carry `session_id` (the Claude session UUID). The hook env of a background session has `CLAUDE_JOB_DIR=<claude config dir>/jobs/<jobId>`; `<jobId>` is the first 8 hex digits of the session UUID (e.g. `9cb27d19` for `9cb27d19-0cfd-…`). Nothing in them names the attach client.
- The attach client is a process `claude attach <id|name>` in the terminal; its argv does not change when the user moves to the agent view inside it. It runs no hooks.
- `claude --resume <uuid>` of a session that runs in the background prints "That session is running in the background (<jobId>). Run `claude attach <jobId>` …" and exits 1. `~/.claude/sessions/<pid>.json` of a background session has `kind: "bg"`, `jobId`, `sessionId`.
- `←` on an empty prompt forks the conversation into a new background session (new UUID, SessionStart `source: "fork"`), and the terminal's own claude shows the agent view.

### Requirements
- R1. The `mindal` CLI, given a `MINDAL_SOCKET` that nothing listens on (missing pipe/socket, refused), falls back to `<dataDir>/socket-path` before reporting that Mindal is not running.
- R2. Every session gets a new variable `MINDAL_RUN_ID`, random per core start. A hook or status line report (`status set --hook`, `bar report`) whose `MINDAL_RUN_ID` is set and differs from the running core's is not applied to the session it names (it is applied only through R3, else dropped silently).
- R3. A report from a background Claude session (its env has `CLAUDE_JOB_DIR` and that folder's name equals the first 8 characters, lower case, of the report's Claude `session_id`; anything else is not a background report) is routed by the Claude session, not by `MINDAL_SESSION_ID`: it is applied to every Mindal session whose PTY has a descendant process `claude attach <ref>` where `<ref>` is the report's job id, its full session UUID or a prefix of that UUID of at least 8 characters (case-insensitive). With no such Mindal session it is dropped silently. This works on macOS, Linux and Windows.
- R4. Hooks and the status line of a background session are not dropped by the nested-claude guard just because the supervisor is not a Mindal descendant; the routing of R3 decides. A nested `claude` started inside a background session (different session id) is not routed to the attached session.
- R5. Reports from interactive (non-background) Claude in a Mindal session of the current run behave as before (same session, same nested-claude guard).
- R6. The Claude Sessions submenu: a Claude session that runs in the background counts as open in a Mindal session that has a `claude attach` client for it (the menu switches there), and otherwise "resume" types `claude attach <jobId>` instead of `claude --resume <uuid>` (which Claude refuses).
- R9. When the attach client in a Mindal session ends (the shell shows its prompt again: OSC 133 D or A after the command), a session whose status or bar came through background routing (R3) gets status `idle` and an empty bar, so it never stays `working`/`blocked` after a detach.
- R7. The hook commands and status line command written by `mindal setup claude` are unchanged (no re-run of `setup claude` needed).
- R8. Tests: unit and integration tests for R1–R6 with fake processes; an opt-in test against the real `claude` in the background (skipped unless `MINDAL_REAL_CLAUDE=1`) that reproduces the bug: supervisor started from Mindal session A, core restarted, `claude attach` in a new session B, a prompt sent: B gets `working`/`done` and a bar, A is untouched.

### Out of scope
- Knowing which session an attach client shows after the user switches sessions inside its agent view (the argv does not change); `claude agents` (agent view without attach) in a Mindal session gets no routed reports.
- `claude attach <name>` by session name (only id / UUID / UUID prefix).
- Changing Claude Code, its supervisor or its environment; stopping background sessions on Mindal quit.
- Verifying on a real Windows machine (CI only).

### Acceptance criteria
- AC1. With `MINDAL_SOCKET` naming a missing socket and `MINDAL_DATA_DIR` naming a running core's data folder, `mindal session list` works (integration test).
- AC2. `status set --hook` / `bar report` with a stale `MINDAL_RUN_ID` and no background markers change nothing (integration test); with the current run id they work as before (existing hook tests stay green).
- AC3. A background report (env `CLAUDE_JOB_DIR=…/jobs/<jobId>`, stale `MINDAL_SESSION_ID`/`MINDAL_RUN_ID`) sets the status/bar of the Mindal session that runs a fake `claude attach <jobId>` (also by full UUID and by an 8+ char prefix), and of no other session; with no attach client it changes nothing (integration tests on run-core; the process-table parser for macOS `ps`, Linux `ps` and Windows' PowerShell output is unit-tested).
- AC4. A nested claude's report inside a background session (different session id) is not routed (test).
- AC5. Claude Sessions submenu: a background session with an attach client in session X → selecting it switches to X; a background session without one → a new session types `claude attach <jobId>` (unit tests over fake files/PTY).
- AC6. `mindal setup claude` writes byte-identical hooks and status line to before (existing setup tests unchanged).
- AC7. `MINDAL_REAL_CLAUDE=1 npm run test:real-claude` runs (not skipped) and passes on this Mac against the real `claude`; without the variable it is skipped and `npm test` does not run it.
- AC9. A session that got a routed background status shows `idle` and an empty bar once its `claude attach` command ends (test over run-core with a fake attach client).
- AC8. `npm run typecheck`, `npm test` pass; `ARCHITECTURE.md`/`AGENTS.md` describe the routing, `MINDAL_RUN_ID` and the real-claude test; `README.md` says that the status and bar of a background session follow `claude attach`, that the Claude Sessions menu attaches to running background sessions, and the limits (id / UUID / 8+ prefix only, no routing for `claude agents` without attach or after switching inside it, nothing when the supervisor was started outside Mindal: `claude daemon stop` and start it from Mindal), and how to run `npm run test:real-claude` (real login, a few Haiku turns, trust entries in `~/.claude.json`, skipped while a supervisor runs: stop background sessions first).

## Architecture
### Project's user
User: a person working in the Mindal terminal app who runs Claude Code in its sessions and watches each session's status and bar, and the agents that read statuses through the `mindal` CLI. User-facing: yes.

### Components
1. `src/cli/client.ts` — `discoverSocket` keeps `MINDAL_SOCKET` first; `connect` (or the caller that opens the connection) retries once with the path from `<dataDir>/socket-path` when the `MINDAL_SOCKET` connection fails with a not-running error and that path differs. `NotRunningError` only after both fail.
2. `src/core/shell-env.ts` — `sessionEnv` sets `MINDAL_RUN_ID` from a new option `runId`; `startCore` makes one (`randomBytes(8).toString('hex')`) per start and exposes `core.runId`.
3. `src/core/process-table.ts` (new, host-free) — `readProcessTable(platform)`: pid, ppid and full command line of every process. macOS/Linux: `ps -A -o pid=,ppid=,args=` (`execFile`, async, timeout). Windows: `powershell -NoProfile -NonInteractive -Command "Get-CimInstance Win32_Process | ForEach-Object { … }"` printing `pid<TAB>ppid<TAB>commandline` per line. Pure parsers per format, unit-tested. Cached for ~1 s and shared: concurrent requests wait on one in-flight read (Windows' PowerShell read takes 0.5–2 s and the status line fires often).
4. `src/core/claude-attach.ts` (new, host-free, no I/O) — `parseClaudeAttach(commandLine): string | null`: the `<ref>` of a `claude attach <ref>` command line, where the program is `claude`/`claude.exe` (any path, also the native installer's `…/claude/versions/<v>`), or a JS runtime (`node`, `bun`) whose script is `…/claude` or `@anthropic-ai/claude-code/cli.js`; options before `attach` are skipped; Windows quoting (`"C:\…\claude.exe" attach 9cb27d19`) handled. `refMatches(ref, claudeSession, jobId)`: equal to jobId, or a ≥8-char case-insensitive prefix of the UUID. `attachedSessions(table, sessionRoots: Map<SessionId, pid>, claudeSession, jobId)`: the Mindal sessions whose root PTY pid is an ancestor of a matching attach client.
5. `SessionHost` — exposes each running session's PTY root pid (`pid()` on `PtyProcess`; node-pty has `pid`).
6. Core dispatch — a new internal method `session.route` (`{session?, workspace?, runId?, claudeSession?, jobId?, background?: boolean}` → `{sessions: SessionId[]}`):
   - `background` true → R3: read the process table, `attachedSessions(...)`, then keep only Mindal sessions whose shell has a command running (`SessionHost`'s OSC 133 C without D/A after it; where the shell has no integration, the PTY's foreground program), so a stale cached table never routes to a session that already detached; requires `claudeSession` (UUID) or `jobId`.
   - otherwise → the named session when `runId` is absent or equals `core.runId`, else `[]`.
   It never throws for an unknown session in the stale case (returns `[]`); for the current run an unknown session keeps today's `not_found`.
7. CLI `status set --hook` and `bar report` (`src/cli/main.ts`, a shared helper e.g. `src/cli/report-target.ts`):
   - read the hook stdin (`status set --hook`: always now when stdin is not a terminal, bounded by `HOOK_INPUT_TIMEOUT_MS`; `bar report`: the status line JSON it reads already) for `session_id`;
   - `background` = `CLAUDE_JOB_DIR` is set and its basename equals the first 8 characters (lower case) of the stdin `session_id` (jobId = that basename); a nested claude in a background session (other session id) is therefore not background and falls to the guard;
   - background → skip `hookShouldReport` (the guard would find no Mindal ancestor), call `session.route`; non-background → `hookShouldReport` as today, then `session.route` with `MINDAL_RUN_ID`;
   - apply `setStatus` / `getBar`+`setBar` (and SessionEnd's bar clearing) to each routed session; none → silent no-op, exit 0.
   - `MINDAL_SESSION_ID` unset and not background → no-op as today. Background with `MINDAL_SESSION_ID` unset (supervisor started outside Mindal) → still routed (the CLI finds the core through `MINDAL_DATA_DIR`/default data dir). The hook command itself is `[ -z "$MINDAL_SESSION_ID" ] || …` (R7 keeps it), so that case stays a no-op: a known limit, stated in the `status set` / `bar report` help and in `ARCHITECTURE.md` with the way out (`claude daemon stop`, then start the supervisor from a Mindal session).
   - Windows change, decided: today in the same run every report goes to `MINDAL_SESSION_ID` (the guard is off there), so a supervisor started in session A reports all background sessions to A; now A gets only what is attached in A.
8. Claude Sessions submenu (`src/main/bridge.ts`, `src/core/claude-sessions.ts`):
   - `backgroundClaudeJobs(configDir)`: reads `<config>/sessions/*.json`, entries with `kind: "bg"`, a live `pid`, `sessionId`, `jobId` (read-only, async, tolerant of bad files).
   - `openClaudes`: also counts a Mindal session whose PTY has an attach client for that Claude session (via `session.route`'s matching).
   - `resumeClaude`: for a Claude session running in the background and not attached in Mindal, types `claude attach <jobId>`.
9. Real-claude test: `tests/real-claude/background.test.ts`, a separate vitest project `real-claude` run by `npm run test:real-claude`, skipped unless `MINDAL_REAL_CLAUDE=1`. It uses the real `claude` login and config (it cannot run with a temp `CLAUDE_CONFIG_DIR`: no login there), passes its own hooks/status line pointing at the bundled CLI with `--settings <tmp json>` (never edits `settings.json`), `--model haiku`, tiny prompts; it is skipped when a Claude supervisor is already running (`claude daemon status`), and at the end stops its sessions (`claude stop`); it stops the supervisor it started (`claude daemon stop`) only when `claude agents --json` then lists no background session it did not start, otherwise it leaves the supervisor running and prints why. It trusts its temp folder by answering Claude's trust prompt once in a PTY (Claude writes that to `~/.claude.json`). Its run-core gives the session shells the real `HOME` (Claude's login is in the Keychain and `~/.claude.json`) and no `CLAUDE_CONFIG_DIR`, still without inherited `MINDAL_*`, `CLAUDECODE`, `CLAUDE_CODE_*`, `CLAUDE_JOB_DIR`. The user's own Mindal hooks from `settings.json` fire too; assertions do not depend on how many reports arrive. A skip prints why; AC7 needs one run that is not skipped.

10. Detach (R9) — the core keeps the set of Mindal sessions that received a routed background report; when such a session's command ends (SessionHost's OSC 133 D/A after C, a new `onCommandEnd` callback or event to the core), the core clears the process-table cache, sets it `idle`, clears its bar and removes it from the set.

### Data flow (background report)
Claude bg session process (env: run 1, session A) → hook `sh -c 'mindal status set "$MINDAL_SESSION_ID" done --hook'` → CLI: `CLAUDE_JOB_DIR` set → connect (`MINDAL_SOCKET` dead → `socket-path`) → `session.route {background, claudeSession, jobId}` → core reads the process table, finds `claude attach 9cb27d19` under session B's shell → `[B]` → CLI `session.setStatus {session: B, state: done}`.

## Tasks
### Task 1: CLI falls back to socket-path
- [x] In `src/cli/client.ts`, when connecting to `MINDAL_SOCKET` fails with a not-running error, try the path in `<dataDir>/socket-path` (if it exists and differs) before `NotRunningError`
- [x] Unit test for the discovery order; integration test: `MINDAL_SOCKET` = a missing path, `MINDAL_DATA_DIR` = a running run-core's folder → `mindal session list` works (AC1)

### Task 2: Run id and the process table
- [x] `MINDAL_RUN_ID` in `sessionEnv` (option `runId`), one random id per `startCore`, `core.runId`; shell-env tests
- [x] `src/core/process-table.ts`: async reader for macOS/Linux (`ps -A -o pid=,ppid=,args=`) and Windows (PowerShell `Get-CimInstance Win32_Process`), pure parsers, ~1 s cache; unit tests for each format
- [x] `PtyProcess.pid` and `SessionHost` access to each running session's root pid

### Task 3: Attach clients and `session.route`
- [x] `src/core/claude-attach.ts`: `parseClaudeAttach`, `refMatches`, `attachedSessions` with unit tests (native binary, versions path, node/bun script, Windows quoted path, options before `attach`, non-matching commands, UUID prefix rules)
- [x] Core dispatch `session.route` (rules of Architecture 6) with unit/integration tests over run-core and fake attach processes (a script named `claude` run as `claude attach <id>`)

### Task 4: Hooks and the status line use the routing (user-facing)
- [x] Add `CLAUDE_JOB_DIR` to what `sanitizeEnv` (session envs) and `tests/test-env.ts` `sanitizedEnv()` remove
- [x] A shared report-target helper in the CLI: Claude session id from stdin, `CLAUDE_JOB_DIR` job id, background check, guard skip for background, `session.route`
- [x] `status set --hook` (stdin read always for hooks, bounded) and `bar report` apply to every routed session; none → silent no-op
- [x] Integration tests: AC2 (stale run id dropped, current run unchanged), AC3 (background report routed by job id / UUID / prefix to the attach session only; none → nothing), AC4 (nested claude in a background session not routed); existing hook/bar tests stay green; `setup claude` output unchanged (AC6)

- [x] R9: the core resets a routed session to `idle` with an empty bar when its command ends (SessionHost reports OSC 133 D/A after C); test with a fake attach client that exits (AC9), including a routed report that arrives right after the exit and changes nothing; `session.route` keeps only sessions with a running command

### Task 5: Claude Sessions submenu attaches to background sessions (user-facing)
- [x] `backgroundClaudeJobs` in `src/core/claude-sessions.ts` (read-only, async) with unit tests
- [x] `openClaudes` counts attach clients; `resumeClaude` types `claude attach <jobId>` for a background session that is not attached; unit tests in `tests/unit/bridge-claude.test.ts` (AC5)

### Task 6: Opt-in test against the real background Claude
- [x] `tests/real-claude/background.test.ts`, vitest project `real-claude`, `npm run test:real-claude`, skipped unless `MINDAL_REAL_CLAUDE=1`, excluded from `npm test`
- [x] Scenario: run-core; session A starts the supervisor with `claude --bg` (own `--settings` hooks/status line → bundled CLI, `--model haiku`); core stopped and started again on the same data folder; session B runs `claude attach <jobId>`; a prompt is typed; B gets `working` then `done` and a non-empty bar, A unchanged; cleanup (`claude stop` of its sessions; `claude daemon stop` only if the test started the supervisor and no other background session is listed, else leave it and print why); skipped when a supervisor already runs
- [x] Run it on this Mac and record the result: passed (2026-12-10, Claude Code 2.1.341, macOS): B saw `working → done` and a full bar (plan, Haiku, 5h and weekly meters), A got no status or bar events; two Haiku turns, ~10 s; the supervisor the test started exited by itself after `claude stop`

### Task 7: Docs
- [ ] `README.md`: background sessions (status/bar follow `claude attach`, the menu attaches), the limits and the way out, `npm run test:real-claude` (what it uses and costs, when it skips)
- [ ] `ARCHITECTURE.md` (components table, `session.route`, `MINDAL_RUN_ID`, the routing data flow), `AGENTS.md` (source layout, the real-claude test and its isolation exception), CLI help text of `status set` / `bar report`

## Decisions
- The design follows measurements on macOS with Claude Code 2.1.341 (`claude --bg`, `claude attach`, `←`, `--resume` of a running background session): hooks and the status line of a background session always run in its process under the supervisor with the environment of the shell that started the supervisor; only the attach client's argv links a terminal to a session. Proposed by: main session. Why: measured, not documented by Claude Code.
- A report is a background report only when `basename(CLAUDE_JOB_DIR)` equals the first 8 characters of the stdin `session_id`; `CLAUDE_JOB_DIR` is removed by `sanitizeEnv` and `sanitizedEnv()`. Proposed by: architect. Why: a nested claude inside a background session inherits `CLAUDE_JOB_DIR` and must not be routed.
- The hook and status line commands stay unchanged (R7), so a supervisor started outside Mindal reports nothing; documented with the way out (`claude daemon stop`, start it from Mindal). Proposed by: architect. Why: no `setup claude` re-run and no change to the hooks other Claude Code sessions run.
- On Windows a supervisor started in session A no longer reports all background sessions to A; only sessions attached with `claude attach` get reports. Proposed by: architect. Why: today's behaviour sends them to the wrong session.
- The process-table read is cached for ~1 s with one shared in-flight read; a command end clears it, and `session.route` keeps only sessions with a running command. Proposed by: architect. Why: PowerShell's read is slow on Windows; a stale table must not route to a session that detached.
- The real-claude test uses the real Claude login, config and `HOME` (an exception to the test isolation rules), is opt-in (`MINDAL_REAL_CLAUDE=1`), skips while a supervisor runs, and stops the supervisor only when it started it and no other background session is listed. Proposed by: architect. Why: no login exists in a temp config; the user's own background sessions must survive.
- This work is developed from a Claude session that runs inside the user's own Mindal: every command that starts `claude`, run-core or the CLI removes inherited `MINDAL_*`, `CLAUDECODE`, `CLAUDE_CODE_*` and `CLAUDE_JOB_DIR`; nothing is installed over the installed Mindal (its shim, `~/.claude/settings.json`); no process that the work did not start is stopped. Proposed by: user. Why: a supervisor started with the real environment would report into the user's running Mindal.
- R9 also works without OSC 133 marks: a 2 s timer re-checks routed sessions' running command (on Windows without marks it can only fall back to the marks, so there a shell without integration may keep the last routed status). Proposed by: review. Why: routing accepts sessions through the PTY foreground fallback, so the reset must not depend on marks alone.
- In the Claude Sessions submenu a Claude session that runs in the background is open only where a `claude attach` client of it runs (with a running command); a Mindal session whose bar names it does not count. The core's `claudeAttachSessions` shares `session.route`'s matching but marks nothing as routed. Proposed by: coder. Why: a background session runs only under the supervisor, so a bar holder is stale; the menu must not trigger R9's reset bookkeeping.
- Not done: after switching sessions inside an attached agent view, the Mindal session keeps showing the first job's status; attaching by session name is not routed. Proposed by: user agent. Why: beyond the task (the attach client's argv does not change).
- Not done: supervisors started before this change carry no `MINDAL_RUN_ID`, so their non-background reports are still applied by name until the supervisor restarts. Proposed by: architect. Why: beyond the task.
- Not done: after `←` in session A, A's bar may still record its earlier interactive Claude id, so the menu may say that conversation is open in A. Proposed by: architect. Why: beyond the task.
- R9 also resets a routed session whose command ends without OSC 133 marks: the core checks its routed sessions' `commandActive()` every 2 s; `session.route` drops a session whose command ended while it was checked (a per-session command-end counter). Proposed by: fixer (review). Why: routing accepts sessions by the PTY's foreground, which have no marks; the end must not race the route.
- The real-claude test trusts its temp folder in session A by running `claude` there and answering the trust prompt (Down to "Yes, I trust this folder", Enter; "No, exit" is preselected), then Ctrl+C twice. It recognizes Claude's prompt by the `Claude Code v<N>` banner followed by `❯`, and the answers by a line that is only `pong` / `ping`. `npm test` now names its projects (`--project unit --project integration`) so the `real-claude` project never runs there; `startRunCore` takes `{home, unset}` for the real `HOME` and the developer's Claude variables (`CLAUDE_CONFIG_DIR`, `CLAUDE_EFFORT`, `CLAUDE_PID`, `AI_AGENT`, `npm_*`). Proposed by: coder. Why: measured in the first runs.
- Cleanup of the real-claude test: a supervisor started by `claude --bg` is transient and exits by itself once its sessions stop (`claude daemon stop` refuses it without `--any`), so the test waits up to 10 s for it to exit, and only if it still runs lists `claude agents --json` (which would start a supervisor when none runs) and stops it with `claude daemon stop --any` when no other background session is listed. Proposed by: coder. Why: measured; `claude daemon stop` printed "no background service is installed, but a daemon is running (origin=transient)".
- Result of the real run (Task 6, AC7): passed on this Mac with Claude Code 2.1.341: the background session started from session A of run 1 reported `working → done` and its bar to session B of run 2, where `claude attach <jobId>` ran; A received no `session.status` or `session.bar` events. Proposed by: coder. Why: AC7 needs one run that is not skipped.
