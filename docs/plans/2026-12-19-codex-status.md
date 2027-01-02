# Codex statuses

Sessions running OpenAI's Codex CLI report `working`, `blocked`, `done` (and `idle`) to Mindal through Codex hooks that `mindal setup codex` installs. Feature 5 of [the next version](2026-12-19-next-version.md).

## Specification

### Goal
Sessions running OpenAI's Codex CLI show their status (`working`, `blocked`, `done`, back to `idle`) in Mindal's sidebar, badge and notifications, as Claude Code sessions do, after a one-time `mindal setup codex`.

### Requirements
- R1. `mindal setup codex` installs Mindal's status hooks into Codex's user hooks file `<codex home>/hooks.json`, where `<codex home>` is `$CODEX_HOME` (resolved against the cwd) or `<home>/.codex` (`USERPROFILE` on Windows, `HOME` elsewhere, as `setup claude` finds the home). It never writes `config.toml` or any other Codex file and never uses Codex's `notify` setting (one program only, already used by other tools, and it reports only the end of a turn).
- R2. Hook mapping (verified against codex-cli 0.177.4): `UserPromptSubmit`, `PreToolUse`, `PostToolUse` → `working`; `PermissionRequest` → `blocked`; `Stop` → `done`; `Interrupt` (Esc in a turn; Codex sends no `Stop` after it) → `idle`; `SessionEnd` → `idle`. No `SessionStart` hook (its `compact` source fires in the middle of a turn). One command handler per event, in a group without a matcher, synchronous, `timeout` 10 s (3 s for `Interrupt`, Codex's maximum for it).
- R3. The hook command is the one `setup claude` writes: `{ [ -z "$MINDAL_SESSION_ID" ] || '<shim>' status set "$MINDAL_SESSION_ID" <state> --hook; } >/dev/null 2>&1; exit 0`: silent, always exit 0, starts nothing outside a Mindal session. `<shim>` is found as `setup claude` finds it.
- R4. The merge keeps everything else in `hooks.json` (other top-level keys, the user's own hooks and their order). Mindal's handlers are recognized by the command's shape (as `setup claude` recognizes its own). A Mindal handler for another shim path or another state is rewritten in place, so the position of every other hook stays (Codex keys its trust by a hook's position in the file); a missing one is appended as a new group at the end of its event's list; duplicate Mindal handlers are rewritten in place too, never removed. A second run changes nothing. The file is written atomically (through a symlink to its target, keeping its mode; a new file gets 0600), and the original is copied once to `hooks.json.mindal-backup`. A `hooks.json` that is not valid JSON, not an object, or has a `hooks` that is not an object or an event that is not a list stops the setup with an error and nothing is written.
- R5. The output says what was written (or that nothing changed), the backup, and the step Codex needs: Codex runs new or changed hooks only after they are trusted, so the user opens `/hooks` in Codex and trusts Mindal's hooks (Codex shows "N hooks need review before they can run"); the hooks need trusting again after their command changes (another shim path). It adds a note when `config.toml` also has inline hook tables (`[[hooks.<Event>]]`): Codex then warns that it loads hooks from both files, which is harmless. It notes a shim that does not exist yet, as `setup claude` does. `--json` prints the result object (`installed`, `changed`, `codexHome`, `shim`, `hooks: {path, changed, backup}`, `message`). It works without a running Mindal. Mindal never writes Codex's trust (`[hooks.state]` in `config.toml`) itself.
- R6. `status set --hook` reads the hook's JSON from stdin for every state (same 500 ms bound, nothing read from a terminal) and skips a report whose hook JSON has `"transcript_path": null`, whatever the state: a Codex run without a transcript shows no status at all (Codex's internal ephemeral threads, such as memory consolidation, send prompt and tool events but no `Stop`; a user's `codex --ephemeral` / `codex exec --ephemeral` run has no transcript either).
- R7. The nested-agent guard of `status set --hook` counts agent runs, Claude Code or Codex: a `codex` started by a `claude` in a session (e.g. `codex exec` from Claude's Bash tool), or a `claude` started by a `codex`, leaves the outer agent's status alone. A Codex process is the native executable named `codex` (npm/Homebrew `…/vendor/<triple>/…/codex`, the desktop app's `…/CodexCLI.app/Contents/MacOS/codex`) or a JS runtime running `…/@openai/codex/bin/codex.js` or a script named `codex`; two agent processes in a row are one run only for a `claude` directly under a `claude` (`claude rc`) and the native `codex` directly under Codex's npm launcher; any other agent process starts a run, also one directly under `codex`.
- R8. A hook that Codex runs in its shared background app-server (outside Mindal's process tree) reports nothing, as today's guard does for any process outside Mindal: it never reaches another session. The docs give the way out (`codex --no-daemon`, or `codex features disable daemon_auto_start` and `codex app-server daemon stop`).
- R9. Docs: README gets a "Codex" section (the command, the file, the mapping, the trust step, the config.toml warning, the known limits: daemon-run hooks, no status for a `--ephemeral` run, a short false `blocked` under Codex's auto review (`--approve-for-me`), Windows unverified) and a CLI table row; the `setup codex` help; the `status set` help speaks of Claude Code and Codex hooks; the skill (`src/cli/skill.md`) says Codex sessions report statuses too, so an agent can start `codex` in a session and `session wait` on it, started as `codex "<task>"` (as for `claude`), but only once `mindal setup codex` has run and Mindal's hooks are trusted in Codex (`/hooks`); after a wait times out, a Codex screen that shows "hooks need review", Codex's own question about trusting the folder, or Codex back at its input box with its answer printed means: do not wait again, read the result or tell the user which session needs them; under Codex's auto review (`--approve-for-me`) a short `blocked` can be the reviewer, so `session read` the child before telling the user it needs them; `ARCHITECTURE.md` (CLI table, `setup codex` section, components, tests) and `AGENTS.md` (layout, test isolation: a temp `CODEX_HOME`).
- R10. Tests never touch the real `~/.codex`: `sanitizedEnv()` in `tests/test-env.ts` drops inherited `CODEX_HOME` and `CODEX_*`; `claudeEnv()` and the E2E `launchApp()` set `CODEX_HOME` to a temp folder; every `setup codex` test passes a temp `CODEX_HOME`.

### Out of scope
Other agents than Codex; a Codex session bar, Codex sessions submenu or Codex restore; a Mindal skill for Codex agents (`~/.codex/skills`); writing Codex's hook trust; a screen watcher that tells a real approval prompt from Codex's auto review (agterm's workaround); routing reports of daemon-run Codex hooks to the session that shows them; `commandWindows` and a verified Windows setup; a `done` vs `blocked` guess from the last assistant message (agterm's Stop question check).

### Acceptance criteria
- AC1. With a temp `CODEX_HOME` holding no `hooks.json`, `mindal setup codex` creates `<CODEX_HOME>/hooks.json` with exactly the seven handlers of R2 (events, states, timeouts) and the command of R3, prints the trust step, and a second run reports nothing changed and leaves the file byte for byte.
- AC2. With a `hooks.json` holding other top-level keys and the user's own hooks for the same events, setup keeps them and their positions, appends Mindal's groups, and writes `hooks.json.mindal-backup` with the original once; a Mindal handler for another shim path is rewritten in place (same group and handler index); invalid JSON or a wrong shape exits 1 with nothing written; a symlinked `hooks.json` stays a symlink with its target updated. `config.toml` (when present) is never modified, and a note is printed when it holds `[[hooks.` tables.
- AC3. Each installed command, run as Codex runs it (`sh -c`, the hook JSON on stdin) under a fake `codex` process in a Mindal session, sets that session's status per R2 (Interrupt and SessionEnd → `idle`), is silent and exits 0; outside Mindal (no `MINDAL_SESSION_ID`) it starts nothing and exits 0; with Mindal not running it exits 0.
- AC4. A hook JSON with `"transcript_path": null` leaves the status unchanged, for every state.
- AC5. A Codex hook under a `codex` that a fake `claude` started through a shell (and a Claude hook under a `claude` that a fake `codex` started) leaves the session's status alone; a single `codex` reports; a hook whose chain leaves Mindal's tree (pid 1) reports nothing.
- AC6. In the Electron app (E2E), a session where a fake `codex` runs the hook commands from the `hooks.json` that `mindal setup codex` wrote shows `blocked` and then `done` in the sidebar, and the app records a "Waiting for you" and a "Done" notification for it while another session is selected.
- AC7. `npm run typecheck`, `npm test` and `npm run test:e2e` pass; the docs of R9 are updated; no test reads or writes the real `~/.codex`.

## Architecture

### Overview
Nothing new in the core, the window or the protocol: Codex reports through the same path as Claude
Code, `mindal status set "$MINDAL_SESSION_ID" <state> --hook` run by an agent hook, which sends
`session.setStatus` over the socket; the sidebar, the badge and the notifications (`AttentionWatch`)
already react to `session.status`. The work is in the CLI: a new `setup codex` command that writes
Codex's `hooks.json`, two changes to `status set --hook` (the agent-run guard counts Codex; the
hook JSON is read for every state and one with `transcript_path: null` is skipped), docs and tests.

```
codex (TUI, in a Mindal session's PTY; in-process app-server)
  └─ sh -c '{ [ -z "$MINDAL_SESSION_ID" ] || '<shim>' status set "$MINDAL_SESSION_ID" <state> --hook; } >/dev/null 2>&1; exit 0'
       (hook JSON on stdin; env of the session: MINDAL_SESSION_ID, MINDAL_APP_PID, MINDAL_RUN_ID)
       └─ mindal CLI: read stdin (every state) → transcript_path null? skip
                      → routeReport → hookShouldReport (agent runs in the parent chain < 2, inside Mindal's tree)
                      → session.setStatus {state, keepMsg | new turn, runId}
                           → Model → session.status event → sidebar, badge, notification
```

### Components and changes

1. `src/cli/setup-codex.ts` (new)
   - `codexHome(env, cwd, platform)`: `CODEX_HOME` resolved against `cwd`, else
     `join(claudeHome(env, platform), '.codex')` (`claudeHome` is the home rule `setup claude` uses:
     `USERPROFILE` on Windows, `HOME` elsewhere, else `os.homedir()`).
   - `CODEX_HOOKS: readonly CodexHookSpec[]` = `{event, state, timeout}`:
     `UserPromptSubmit` working 10, `PreToolUse` working 10, `PostToolUse` working 10,
     `PermissionRequest` blocked 10, `Stop` done 10, `Interrupt` idle 3, `SessionEnd` idle 10.
   - `mergeCodexHooks(file: Record<string, unknown>, shim): CodexMerge`: returns `{file, review}`,
     `file` a new object and `review` the number of Mindal handlers added or rewritten (Codex asks
     to trust these again). `file.hooks` absent → `{}`; not an object → `SettingsError`; an event's value not a
     list → `SettingsError`. Per event of `CODEX_HOOKS`: walk the groups in order; in each group
     (object with a `hooks` array; other entries kept as they are) every handler that
     `isMindalHandler` recognizes (the first and any duplicates alike) → rewritten in place to
     `{...handler, type: 'command', command: hookCommand(shim, state), timeout}` (keeps its group
     and index; unchanged when equal); nothing is removed, so no group or handler moves. When the event had no Mindal handler, a group `{hooks: [{type: 'command', command,
     timeout}]}` (no matcher) is appended at the end of the event's list. Events and keys Mindal
     does not install stay as they are. Mindal handlers in events it no longer installs are left
     alone (none exist yet).
   - `setupCodex(options: {env?, cwd?, platform?}): Promise<SetupCodexResult>`: reads
     `<codexHome>/hooks.json` (missing or whitespace-only → `{}`; invalid JSON / not an object →
     `SettingsError` "…; nothing was changed"); merges; when changed, writes it like
     `setupClaude` writes `settings.json`: `writeTarget` (a symlink is written at its target), one
     `hooks.json.mindal-backup` copy (`COPYFILE_EXCL`, never over an existing backup), mode kept
     (new file 0600), `mkdir -p` of the folder, `atomicWrite`. It reads
     `<codexHome>/config.toml` only to look for inline hooks (`hasInlineHooks`, a line scan:
     `[[hooks.<Event>]]`, an event key of a `[hooks]` table, a top-level `hooks.<Event> = …` or
     inline table `hooks = { <Event> = … }`, bare or quoted; only Codex's CamelCase event names
     count, never `state` (Codex's trust) or another lowercase key) and never writes it. Result:
     `{installed: true, changed, codexHome, shim, hooks: {path, changed, backup}, inlineHooks:
     boolean, message}`.
   - Message (changed):
     ```
     Installed Mindal's status hooks into Codex (<codexHome>):
       hooks: <path>
       the previous hooks were copied to <backup>          (when a backup was made)
     Codex runs new or changed hooks only after you trust them: start codex, open /hooks and
     trust Mindal's <review> hooks (they are among those Codex lists as needing review).
     Then Codex sessions in Mindal report their status (working, blocked, done) to Mindal.
     ```
     The count is `review` (`trustCount`: "1 hook (it is among …)" for one); when a change needs
     no new trust (`review` 0), the last three lines give way to `If Codex sessions show no status,
     open /hooks in Codex and trust Mindal's hooks.`
     (unchanged): `Mindal's status hooks are already in Codex (<path>); nothing was changed.` plus
     that same line.
     Notes appended in both cases: inline hooks →
     `Note: <codexHome>/config.toml has hooks of its own: Codex warns that it loads hooks from both
     files; that is harmless.`; missing shim → the `setup claude` note; on Windows (the
     `platform` option, by default the process's) → `Note: Codex hooks on Windows are not
     verified; the hooks use POSIX shell syntax.`
   - From `setup-claude.ts` it imports `hookCommand`, `isMindalHandler`, `shimPath`, `claudeHome`,
     `SettingsError`, and two helpers that become exported there: `writeTarget`, `readIfExists`
     (no behaviour change in `setup claude`).

2. `src/cli/hook-guard.ts`
   - `isCodexProcess(command, column, args?)`: the program's basename is `codex` (covers
     `…/vendor/<triple>/…/codex`, Homebrew/npm links, `…/CodexCLI.app/Contents/MacOS/codex`), or
     a JS runtime whose script (first non-option argument) is named `codex` or ends in
     `@openai/codex/bin/codex.js`.
   - `isAgentProcess` = Claude or Codex; `countClaudeRuns` becomes `countAgentRuns` (every agent
     process starts a run, except a `claude` directly under a `claude` and the native `codex`
     directly under Codex's npm launcher); `hookShouldReport`
     uses it (`< 2`). The macOS `args` read for JS runtimes stays as it is. File comment updated.
   - `report-target.ts`: only its comments name the guard "nested-agent".

3. `src/cli/main.ts`
   - `status set --hook`: reads and parses the hook JSON for every state (`hookObject(await
     ctx.readStdin(HOOK_INPUT_TIMEOUT_MS))`), then `if (isEphemeralHook(input)) return { json: {
     skipped: true }, text: null };` before `routeReport` (no connection made), whatever the
     state. A comment says why (a Codex run without a transcript: internal threads,
     `--ephemeral`). `--hook`'s option help: "called from a Claude Code or Codex hook: do nothing for a
     nested agent"; details reworded to name `setup claude` and `setup codex`, the nested agent
     rule (claude or codex), the `transcript_path: null` skip, Codex's Interrupt/SessionEnd idle,
     and the known limit for daemon-run Codex hooks.
   - New `COMMANDS` entry `setup codex` (no args/options besides the global `--json`), summary
     `Install Mindal's status hooks into Codex`, details: the file, the mapping, kept settings
     (never `config.toml` or `notify`), the backup, the trust step, idempotent, works without a
     running Mindal, run it from a Mindal session so the hooks name the right shim. `run` →
     `setupCodex({env: ctx.env, cwd: ctx.cwd})` → `{json: result, text: result.message}`;
     `SettingsError` is an error (exit 1) as for `setup claude`.

4. `src/cli/skill.md`: the Statuses section says Claude Code and Codex sessions report through hooks
   (`mindal setup claude`, `mindal setup codex`); a short Codex paragraph where the skill starts a
   child agent and waits: start `codex "<task>"`; statuses need `mindal setup codex` and Mindal's
   hooks trusted in `/hooks`; after a timed-out wait, "hooks need review", Codex's folder-trust
   question or Codex back at its input box with its answer → stop waiting, read the result or tell
   the user which session needs them; under auto review a short `blocked` can be the reviewer:
   `session read` before telling the user, and when it shows the reviewer, wait for
   `working,done`, then `done,blocked` again, without telling the user.

5. Tests
   - `tests/test-env.ts`: `sanitizedEnv()` drops `CODEX_HOME` and every `CODEX_*`; `claudeEnv()`
     sets `CODEX_HOME` = `<tempRoot>/codex` (created). `tests/e2e/helpers.ts` `launchApp()` sets
     `CODEX_HOME` = `<dataDir>/codex`.
   - `tests/unit/setup-codex.test.ts`: `codexHome`, `mergeCodexHooks` (empty, own hooks kept in
     place, other keys kept, in-place rewrite of another shim's handler, duplicates rewritten in place,
     idempotent, bad shapes), `setupCodex` on a temp `CODEX_HOME` (new file and mode, backup once,
     symlink kept, invalid JSON writes nothing, config.toml untouched byte for byte and the inline
     note, messages).
   - `tests/unit/hook-guard.test.ts`: `isCodexProcess`, mixed claude/codex chains, the npm
     launcher → native codex counts once, an agent directly under codex starts a run.
   - `tests/integration/codex-hooks.test.ts`: run-core + the installed commands (read back from a
     `hooks.json` that `setupCodex` wrote under a temp `CODEX_HOME`) run as Codex runs them
     (`/bin/sh -c`, JSON on stdin with Codex's fields) under a fake `codex` (a symlink to
     `/bin/bash` named `codex`) with `claudeEnv()`: each event's status, Interrupt/SessionEnd idle,
     silent and exit 0, no `MINDAL_SESSION_ID` → nothing, Mindal not running → exit 0,
     `transcript_path: null` → unchanged, codex under claude (through a shell) and claude under
     codex → unchanged.
   - `tests/integration/cli.test.ts` (or the new file): `mindal setup codex` through the bundled
     CLI with a temp `CODEX_HOME`: text, `--json`, exit 1 on invalid JSON.
   - `tests/e2e/codex-status.spec.ts`: `settings.yaml` written before the launch with
     `notifications.statuses: [blocked, done]` (the default `[]` raises no notification), `launchApp({dataDir})`, `mindal setup codex` through the app's
     shim (temp `CODEX_HOME`), a second session selected, a fake `codex` in the first session that
     runs the hooks.json commands for PermissionRequest then Stop (as Codex: child processes of
     `codex`, JSON on stdin); the sidebar row shows blocked then done, and
     `globalThis.mindalTestNotifications` holds "Waiting for you" and "Done" for that session.
     Skipped on Windows (POSIX fake). Screenshot to `test-results/screenshots/`.

6. Docs: README ("Codex" section after "Claude Code", CLI table row), `ARCHITECTURE.md` (CLI
   table, a `setup codex` paragraph next to `setup claude`'s, the hook guard's agent rule, the
   components table and the tests table), `AGENTS.md` (source layout: `setup-codex.ts`; test
   isolation: never the real `~/.codex`, a temp `CODEX_HOME`, `sanitizedEnv()` drops `CODEX_*`;
   notes on tooling: the codex hook tests and the E2E).

### Data flow per Codex event (verified with codex-cli 0.177.4)
Every event's `status set --hook` reads the hook JSON from stdin, and a JSON with
`"transcript_path": null` reports nothing, whatever the event. UserPromptSubmit → `working --hook`
(`hook_event_name` = UserPromptSubmit → new turn, message cleared); PreToolUse/PostToolUse →
`working --hook` (message kept); PermissionRequest → `blocked --hook`; Stop → `done --hook`;
Interrupt → `idle --hook` (clears the bar, which a Codex session does not have); SessionEnd →
`idle --hook`.

### Project's user
- PROJECT_USER: a developer who runs OpenAI's Codex CLI in Mindal sessions and follows them in the sidebar, the badge and notifications; also Claude Code agents that start Codex in another session and wait on its status.
- USER_FACING: yes

## Tasks

### Task 1: Test isolation for Codex and the agent-run guard (user-facing)
- [x] `tests/test-env.ts`: `sanitizedEnv()` drops `CODEX_HOME` and every `CODEX_*` variable; `claudeEnv()` sets `CODEX_HOME` to `<tempRoot>/codex` (created); `tests/e2e/helpers.ts` `launchApp()` sets `CODEX_HOME` to `<dataDir>/codex`. AGENTS.md's test isolation rules: never the real `~/.codex`, a temp `CODEX_HOME`, `sanitizedEnv()` drops `CODEX_*` (and the E2E/`claudeEnv()` lines name `CODEX_HOME`).
- [x] `src/cli/hook-guard.ts`: `isCodexProcess(command, column, args?)` (basename `codex`; a JS runtime whose script is named `codex` or ends in `@openai/codex/bin/codex.js`), `isAgentProcess` (Claude or Codex), `countClaudeRuns` → `countAgentRuns` (a `claude` right under a `claude` and the native `codex` right under its npm launcher continue a run; any other agent process starts one), `hookShouldReport` uses it; the file comment and `report-target.ts`'s comments speak of nested agents (claude or codex).
- [x] `tests/unit/hook-guard.test.ts`: `isCodexProcess` for the native paths (npm/Homebrew vendor binary, `CodexCLI.app`), `node …/@openai/codex/bin/codex.js` (args, and comm + args), non-matches (`codex-linux-sandbox`, `/bin/zsh`, `node /x/server.js codex`); chains: codex alone → 1 run, node launcher → codex adjacent → 1, codex → shell → claude → 2, claude → shell → codex → 2, codex → claude without a shell → 2, codex → launcher → codex → 2; `hookShouldReport` false for codex under claude, true for codex alone, false outside Mindal's tree (pid 1).
- [x] `ARCHITECTURE.md`: the hook guard's description counts Claude Code and Codex runs.

### Task 2: `status set --hook` skips Codex's internal threads (user-facing)
- [x] `src/cli/main.ts`: an exported helper `isEphemeralHook(hook)` (`hook?.transcript_path === null`); `status set --hook` returns `{json: {skipped: true}, text: null}` without connecting when the JSON it read is ephemeral; it reads the hook JSON for every state, so the skip covers `blocked` and `done` too (a `--ephemeral` run shows no status at all). The `status set` help: `--hook` is "called from a Claude Code or Codex hook: do nothing for a nested agent"; the details name `mindal setup claude` and `mindal setup codex`, the nested agent rule (claude or codex), the `transcript_path: null` skip for every state (Codex's internal threads, `--ephemeral` runs), and the known limit that Codex hooks run by Codex's shared background app-server report nothing (way out: `codex --no-daemon`, or `codex features disable daemon_auto_start` then `codex app-server daemon stop`).
- [x] Unit test of `isEphemeralHook` (null → true; a string, missing, undefined JSON → false) and of the help text naming Codex where the existing help tests check help; `status set --hook` run in process with a `transcript_path: null` JSON for every state, a transcript path, and no JSON in `tests/integration/status-hook.test.ts` (integration: the nested-agent guard reads the real process table).
- [x] `ARCHITECTURE.md`: the `status set --hook` description gets the skip and the Codex wording.

### Task 3: `mindal setup codex` (user-facing)
- [x] `src/cli/setup-claude.ts`: export `writeTarget` and `readIfExists` (no behaviour change).
- [x] `src/cli/setup-codex.ts` as the architecture describes: `codexHome`, `CODEX_HOOKS` (UserPromptSubmit/PreToolUse/PostToolUse → working 10 s, PermissionRequest → blocked 10 s, Stop → done 10 s, Interrupt → idle 3 s, SessionEnd → idle 10 s), `mergeCodexHooks` (in-place rewrite of every Mindal handler per event, duplicates too, nothing removed, a missing one appended as a matcher-less group at the end, everything else kept), `setupCodex` (read, `SettingsError` with nothing written, backup once, symlink target, mode kept / 0600, atomic write, `config.toml` read only for inline hooks (`hasInlineHooks`), the messages and the result object), with a file comment giving the Codex facts it relies on (verified against codex-cli 0.177.4: hooks.json shape, events, trust, no `notify`, no `SessionStart`, Interrupt without Stop, daemon-run hooks silent).
- [x] `src/cli/main.ts`: the `setup codex` command (summary, details, `run`), `SettingsError` → exit 1 as for `setup claude`.
- [x] `tests/unit/setup-codex.test.ts`: `codexHome` (CODEX_HOME relative/absolute, HOME, USERPROFILE on win32); `mergeCodexHooks` (empty file; other top-level keys kept; the user's own handlers in the same events kept at their group and handler indexes; Mindal's appended last; another shim's handler rewritten in place; a wrong state rewritten; duplicates rewritten in place with every group and handler index kept, and counted in `review`; a second merge returns an equal object; `hooks` not an object / an event not a list → `SettingsError`; Mindal handlers in other events untouched); `setupCodex` on a temp `CODEX_HOME` (creates the folder and the file with mode 0600 and exactly the seven handlers; second run `changed: false` and the file byte for byte; backup made once and never overwritten; a symlinked `hooks.json` stays a symlink with its target written; invalid JSON and a non-object → error, file unchanged, no backup; `config.toml` byte for byte unchanged, `inlineHooks` and the note when it has `[[hooks.Stop]]`, no note for `[hooks.state]` alone; `hasInlineHooks` for each TOML form (array of tables, `[hooks]` table key, top-level dotted key, top-level inline table, quoted names) and negatives for `state` and other lowercase keys (`[hooks]` `enabled`); the Windows note only with `platform: 'win32'`; the trust step in the message; the missing-shim note).
- [x] `tests/integration/codex-hooks.test.ts` (POSIX; run-core; `claudeEnv()`): the commands read back from a `hooks.json` that `setupCodex` wrote under a temp `CODEX_HOME`, run as Codex runs them (`/bin/sh -c <command>`, Codex's hook JSON on stdin with `session_id`, `transcript_path`, `cwd`, `hook_event_name`, …) as children of a fake `codex` (a symlink to `/bin/bash` named `codex` running the command), with `MINDAL_SESSION_ID` of a run-core session: UserPromptSubmit/PreToolUse/PostToolUse → working, PermissionRequest → blocked, Stop → done, Interrupt → idle, SessionEnd → idle; every run silent with exit 0; without `MINDAL_SESSION_ID` nothing changes and exit 0; with Mindal stopped (a socket that is gone) exit 0; `transcript_path: null` → unchanged; a codex hook under a fake `claude` → shell → fake `codex` → unchanged; a claude hook (`hookCommand`) under fake `codex` → shell → fake `claude` → unchanged. The bundled CLI's `mindal setup codex` (text with the trust step, `--json` fields, exit 1 and nothing written for invalid JSON) with a temp `CODEX_HOME`.
- [x] `ARCHITECTURE.md`: CLI table row `setup codex`, a `setup codex` paragraph next to `setup claude`'s (file, mapping, merge, trust, config.toml note, limits), the components table's CLI row, the tests table; `AGENTS.md`: source layout (`setup-codex.ts`), notes on tooling (`setup codex` tests set a temp `CODEX_HOME`; codex hook tests run the command as Codex does with a fake `codex`).
- [x] `npm run typecheck` and `npm test` pass.

### Task 4: Codex in the README and the skill (user-facing)
- [x] `README.md`: a "Codex" section after "Claude Code": `mindal setup codex`, the file (`$CODEX_HOME/hooks.json` or `~/.codex/hooks.json`), the mapping, silent hooks that do nothing outside Mindal, the other Codex settings (`config.toml`, `notify`, own hooks) untouched, the backup, idempotent, run it from a Mindal session; the trust step (`/hooks`, again after the shim path changes); the "loads hooks from both files" warning is harmless; known limits: hooks run by Codex's shared background app-server report nothing (way out), a `codex --ephemeral` / `codex exec --ephemeral` run shows no status (no transcript), a short false `blocked` under Codex's auto review (`--approve-for-me`), Windows unverified; no Codex session bar, sessions submenu or restore. The CLI table gets the `mindal setup codex` row.
- [x] `src/cli/skill.md`: the Statuses section says Claude Code and Codex sessions report through hooks (`mindal setup claude`, `mindal setup codex`); where the skill starts a child agent and waits, a Codex paragraph: start it as `codex "<task>"`; its statuses need `mindal setup codex` and Mindal's hooks trusted in Codex (`/hooks`); after a timed-out wait, a screen with "hooks need review", Codex's folder-trust question, or Codex back at its input box with its answer → do not wait again: read the result or tell the user which session needs them; under Codex's auto review a short `blocked` can be the reviewer: `session read` the child before telling the user it needs them; when it shows the reviewer, wait with `--status working,done --timeout 540`, then for `done,blocked` again, without telling the user.
- [x] The skill tests (`tests/unit/skill-*.test.ts`) still pass; add a check that the skill names `mindal setup codex` and `codex "<task>"`; `ARCHITECTURE.md`'s skill description mentions the Codex lines.

### Task 5: E2E: Codex statuses in the sidebar and the notifications
- [x] `tests/e2e/codex-status.spec.ts` (skipped on Windows): a data folder of the test's own with `settings.yaml` written before the launch holding `notifications.statuses: [blocked, done]` (the default `[]` raises no notification), `launchApp({ dataDir })` (temp `CODEX_HOME`), `mindal setup codex` through the app's shim, two sessions with the second selected; in the first, a fake `codex` (a symlink to `/bin/bash` named `codex`, started by its full path, running a script) runs the commands of the written `hooks.json` for PermissionRequest and then, on a signal from the test, Stop, as Codex does (children of the `codex` process, the hook JSON on stdin); the first session's sidebar row shows `blocked`, then `done`; `globalThis.mindalTestNotifications` holds "Waiting for you" and "Done" for it; a screenshot to `test-results/screenshots/codex-status.png`.
- [x] `AGENTS.md` notes on tooling: the Codex E2E (a fake `codex`: `/bin/bash` under that name, started by its full path; temp `CODEX_HOME`).
- [x] `npm run typecheck`, `npm test` and `npm run test:e2e` pass; look at the screenshot.

## Decisions

- Codex reports its state through hooks in `$CODEX_HOME/hooks.json` (default `~/.codex/hooks.json`). Why: Codex hooks are stable and on by default (codex-cli 0.177.4), have events for a prompt, a tool, an approval, the end of a turn, an interrupt and the end of a session, and `hooks.json` has the JSON shape of Claude Code's settings hooks, so the merge, the backup and the atomic write of `setup claude` carry over.
- Codex's `notify` setting is not used. Why: it is one program for the whole config (often already taken, e.g. by Codex Computer Use's client) and reports only `agent-turn-complete`.
- The hooks go into `hooks.json`, never into inline `[[hooks.*]]` tables of `config.toml`. Why: Codex rewrites `config.toml` itself (it moved its own `[hooks.state]` and `[tui]` tables into agterm's marked block there), and keeping the user's TOML intact would need a TOML editor; `config.toml` stays untouched. Cost: when `config.toml` also has inline hook tables, Codex warns that it loads hooks from both files; `setup codex` prints a note that this is harmless.
- Mapping: `UserPromptSubmit`, `PreToolUse`, `PostToolUse` → `working`; `PermissionRequest` → `blocked`; `Stop` → `done`; `Interrupt` → `idle`; `SessionEnd` → `idle`; the command is the one `setup claude` writes. Why: verified with real codex-cli 0.177.4 runs against a run-core on a temp data folder: an approved command gave working, working, blocked, working, done and idle at exit; the hook commands ran as children of the `codex` process with the session's environment, through a POSIX shell, and reached Mindal's socket from Codex's default sandbox.
- `PreToolUse` reports `working` too (Claude's mapping has only `PostToolUse`). Why: after a denied approval Codex goes on with its next tool, and `PreToolUse` takes the session out of `blocked` then; it costs one more synchronous hook run per tool call, about 86 ms (median of 20 runs, at most 95 ms) measured with the bundled CLI against a run-core on macOS.
- No `SessionStart` hook. Why: its `compact` source fires in the middle of a turn, and a session starts `idle` anyway.
- `Interrupt` → `idle` with a 3 s timeout (10 s for the others). Why: verified: Esc in a turn fires `Interrupt` and no `Stop`, so without it the session would stay `working`; 3 s is Codex's maximum for `Interrupt`.
- Mindal never writes Codex's hook trust (`[hooks.state]` in `config.toml`); `setup codex` prints the step: open `/hooks` in Codex and trust Mindal's 7 hooks, again after their command changes. Why: trust is Codex's review of the commands it runs, and writing it would edit `config.toml`.
- `setup codex`'s trust step names the number of Mindal hooks that were added or rewritten (`mergeCodexHooks` returns it with the merged file as `review`): 7 the first time and after the shim path changes, fewer when only some changed; when a run changed nothing Codex has to trust again (nothing at all), the message says to open `/hooks` if Codex sessions show no status. Why: Codex asks to review exactly the hooks that are new or changed, so a fixed 7 would be wrong after a partial change.
- A Mindal handler for another shim path or state is rewritten in place; a missing one is appended at the end of its event. Why: Codex keys a hook's trust by its group and handler position in the file, so moving Mindal's groups would make the user's trusted hooks after them "modified".
- `status set --hook` skips a hook whose JSON has `"transcript_path": null`. Why: like agterm's Codex hook: Codex's ephemeral internal threads (memory consolidation) send prompt and tool events but no `Stop`, and would leave a session `working`.
- `--hook` reads the hook JSON for every state and a `transcript_path: null` JSON reports nothing, so a Codex run without a transcript (internal threads, `--ephemeral`) shows no status, consistently. Why: a skip only where stdin was read would give such a run `blocked`/`done` without `working` or `idle`.
- The nested-agent guard counts Claude Code and Codex runs. Why: `codex exec` run by Claude's Bash tool in a session would otherwise mark the busy Claude session `done`, and a `claude` run by Codex would do the same to the Codex session.
- Same-run rule of the nested-agent guard: a `claude` directly under a `claude` and a native `codex` directly under Codex's npm launcher continue a run; any other agent process starts one. Why: Codex execs its tool commands' shell and sandbox wrappers, so no shell is left between Codex and an agent it starts.
- A Codex hook run by Codex's shared background app-server reports nothing; the docs give the way out (`codex --no-daemon`, or `codex features disable daemon_auto_start` and `codex app-server daemon stop`). Why: like agterm: such a hook carries the daemon's environment (the session that started it, or none) and runs outside Mindal's process tree, where the existing guard already stays silent; in the 0.177.4 runs the TUI ran its app-server in-process.
- No `tests/real-codex/` test. Why: the task keeps every test away from the real `~/.codex`, and a real run needs the login kept there; the behaviour above was checked by hand with codex-cli 0.177.4.
- Not done: telling a real approval prompt from Codex's auto review (`--approve-for-me`), which fires `PermissionRequest` too and approves ~3 s later, so each auto-reviewed approval shows a short `blocked` (and a notification when the user looks elsewhere). Why: agterm's workaround watches the screen for Codex's prompt text, beyond a hook mapping; auto review is opt-in and the limit is documented. Solved later for Codex 0.164 and later, which states its status: `docs/plans/2026-12-29-accurate-statuses.md`.
- Not done: routing a daemon-run Codex hook to the Mindal session that shows the conversation. Why: nothing maps a Codex thread id to the terminal running its client.
- Not done: `commandWindows` and a verified Windows setup. Why: the shell Codex runs hook commands with on Windows is not documented and no Windows machine is at hand; `setup codex` writes the same command there, as `setup claude` does (unverified).
- Not done: a note from `setup codex` when `config.toml` turns hooks off (`[features] hooks = false`). Why: beyond the task.
- Not done: a Mindal skill for Codex agents (`$CODEX_HOME/skills`). Why: beyond the task (statuses only).
- Not done: `Stop` → `blocked` when the last answer ends in a question (agterm's check). Why: beyond the task; `Stop` → `done` as for Claude.
- Not done: an approved long-running command keeps the session `blocked` until it ends (`PostToolUse`). Why: beyond the task; Claude sessions behave the same today. Solved later for the versions of both agents that state their status: `docs/plans/2026-12-29-accurate-statuses.md`.
- Sub-agent threads need no filter: checked with codex-cli 0.177.4 (a sub-agent spawned with `spawn_agent`), a sub-agent's `PreToolUse`/`PostToolUse` carry its `agent_id` and report `working` like the main thread, and its end fires `SubagentStop` (not installed), never `Stop`; the one `Stop` came from the main thread at the end of its turn. Why: a review asked whether a sub-agent's `Stop` could show a false `done` while the main turn runs.
- Not done: a sub-agent that keeps running after the main thread's turn ends sets the session back to `working` by its tool hooks, and nothing reports its end (`SubagentStop` is not installed), so the session can stay `working` until the next turn. Why: not observed (the checked main thread waited for its sub-agent); handling it needs a rule for when a session with live sub-agents is done.
