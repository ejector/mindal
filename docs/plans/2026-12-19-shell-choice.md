# Choose the shell

## Specification

### Goal
Let the user (and the agents in sessions) choose which shell new shell sessions run, instead of always the OS default, keeping Mindal's shell integration wherever the chosen shell supports it.

### Requirements
- A new setting `terminal.shell` in `settings.yaml`, listed by `mindal settings` and changeable with `mindal settings set terminal.shell <value>` (with or without a running Mindal), default `default`. A `settings.yaml` without the key behaves as today.
- Its value is one of:
  - `default`: today's shell (`$SHELL` as a login shell with `-l` on macOS/Linux; PowerShell 7 `pwsh` when installed, else Windows PowerShell, on Windows).
  - A named choice: `pwsh` (PowerShell 7), `powershell` (Windows PowerShell), `cmd` (`cmd.exe`), `git-bash` (Git for Windows' `bash.exe`, found the way VS Code finds it: `%ProgramW6432%`/`%ProgramFiles%`/`%LocalAppData%\Programs` `\Git\bin\bash.exe`, or next to `git.exe` on PATH, never a bare `bash` on PATH), `wsl` (`wsl.exe`, the default distribution's shell). `pwsh` also works on macOS/Linux where PowerShell is installed; `powershell`, `cmd`, `git-bash` and `wsl` exist only on Windows.
  - Any other value is a command line: a program (an absolute path, or a name found on the PATH: on macOS/Linux the PATH of the captured login-shell environment (the session's start waits for its capture), then the app's own; on Windows the app's own), resolved to its absolute path each time a session starts (the given value is what the setting, state.json and the JSON hold) and optional arguments; a path with spaces is quoted, or given alone as the whole value. A program given without arguments is started as a login shell on macOS/Linux (`-l`, as the default is); with arguments, the arguments are used exactly as given. The named choices get the arguments VS Code uses (`pwsh`/`powershell`: `-NoLogo`, `pwsh` on macOS/Linux `-l -NoLogo`; `git-bash`: `--login -i`; `cmd` and `wsl`: none).
- The setting applies to shell sessions started after it changes (new sessions from the window and the CLI, Split Session, the first session of a new workspace); running sessions keep the shell they started with. Exec sessions (`--exec`) are unchanged: `/bin/sh -c` on macOS/Linux, `cmd.exe` on Windows.
- A shell session either follows the setting or has its own shell: a session given `--shell` has its own, kept as the value it was given; every other shell session follows the setting. A running session keeps the program it started with; a restart (restored shells) and `session reopen` start a following session with the setting's shell at that moment (as today: `default` is resolved again, so a changed `$SHELL` or a newly installed PowerShell 7 is picked up), and a session with its own shell with that shell again. A saved state without the field means the session follows the setting. `session list --json`/`session get --json` show `shell`: the session's own value, or null when it follows the setting (and for exec sessions).
- `mindal session new --shell <value>` picks the shell for one session, with the same values as the setting (`default` included); `--shell` together with `--exec` is a usage error; a value that cannot be found is an error (`Shell not found: <value>`), and no session is made.
- Which shell a new shell session runs: `--shell` when given (`--shell default` gives the session the default shell as its own, whatever the setting); else, for Split Session and `session new --split-of <s>` without `--shell`, the own shell of `<s>` when it has one (the new session has it as its own too); else the setting.
- No per-workspace shell: a workspace has no shell of its own.
- A shell that cannot be started from the setting or from a saved session (a path that does not exist, a named choice not installed or not on this OS) never leaves a dead terminal: the session prints `mindal: shell not found: <value>; started the default shell` and runs the default shell.
- Shell integration (OSC 133 prompt and command marks, OSC 633 E command lines, OSC 7 folder, `mindal` first on PATH) keeps working for zsh, bash (Git Bash included), fish and PowerShell (7 and Windows), whatever path they are chosen by, when they are started without arguments or only with the arguments that keep the integration (as today), which the README lists: zsh and fish `-l`, `--login`, `-i`, `--interactive`; bash `-l`, `--login`, `-i`, `--noprofile`, `--norc`; PowerShell `-NoLogo`, `-NoProfile`, `-Login`, `-l`. Any other argument starts the shell as given, without the integration.
- A shell Mindal does not integrate (`cmd.exe`, WSL, `sh`, `dash`, `ksh`, `tcsh`, nushell, …, or a supported shell with other arguments) starts and works as a plain terminal, as VS Code does: no prompt marks (readiness for `session write`/`session wait` by quiet output, as today for such shells), no command lines kept for `restore.commands` or Claude resume after a restart or reopen, no line clearing before the sidebar's Claude resume; the folder follows `cd` only if the shell itself sends OSC 7. `MINDAL_*` variables and the `mindal` CLI work in such shells except inside WSL (Linux cannot reach Mindal's named pipe; the variables do not cross into WSL).
- Git Bash: the folder from its OSC 7 (`/c/Users/x`) becomes the Windows path `C:/Users/x`; `mindal` works when typed in Git Bash (the POSIX shim `<dataDir>/bin/mindal` Mindal already writes on every OS) and stays first on its PATH (the integration script converts the Windows path of Mindal's `bin` folder with `cygpath -u` under MSYS). On Windows an OSC 7 path that is not a Windows path after that mapping (e.g. WSL's `/home/u`; `/mnt/c/x` maps to `C:/x`) is ignored.
- The test override (`MINDAL_TEST_SHELL`, `startCore({shellOverride})`) stands in for `default` only; any other value of the setting or `--shell` wins over it.
- README (settings block, CLI table, limits of unsupported shells and WSL), `src/cli/skill.md` (`--shell`), `ARCHITECTURE.md` and `AGENTS.md` are updated.

### Out of scope
A shell picker in the window (menu or button; the settings window is built separately and lists settings from the settings table), a per-workspace shell, shell integration for cmd.exe, WSL or other shells, translating paths into WSL, `MINDAL_*`/the CLI inside WSL, other options per shell (env, icon, name), changing the shell of a running session, changing how exec sessions run.

### Acceptance criteria
- `mindal settings` lists `terminal.shell` with default `default`; `mindal settings set terminal.shell /bin/sh` writes it; an empty value is refused.
- With `terminal.shell` set to another shell (e.g. a zsh, bash or fish path, or a bash with arguments), a new session runs that shell (tests: the session's root process / `$0`), and with zsh/bash/fish it reports prompts and its folder (OSC 133 / OSC 7) as the default shell does.
- With `terminal.shell: /bin/sh` (not integrated), a session starts, `session write` delivers input after the quiet period, and the session exits normally.
- A missing path in the setting gives a session running the default shell with the `mindal: shell not found` line.
- `session new --shell <path>` runs that shell; `--shell` with `--exec` is a usage error; `--shell /missing` fails and creates no session.
- Split Session / `--split-of` of a session started with another shell runs that session's shell.
- Changing the setting while a session runs leaves that session's shell (and its restore/reopen line quoting, Claude resume keys) as it was; after a restart and a reopen, a following session runs the setting's shell of that moment and a session with its own shell runs that shell.
- On Windows (unit tests over a fake lookup and env): `pwsh`, `powershell`, `cmd`, `git-bash`, `wsl` resolve to the right programs and arguments; System32 `bash.exe`/`wsl.exe` are not injected; Git Bash is injected as bash; `parseOsc7` maps `/c/…` and `/mnt/c/…` and drops other POSIX paths. Windows E2E for `cmd` and Git Bash (prompt, folder, `mindal session list` typed in Git Bash) is added for CI.
- Tests that need fish skip when it is not installed; the Windows E2E runs only in CI and is not run by this work.
- `npm run typecheck`, `npm test` and the E2E suite pass on macOS.

## Architecture

### Overview
The shell stops being one value fixed for the whole `SessionHost`. A session carries the choice it was given (`Session.shell`: a value, or null to follow the setting); the core turns a choice into a program and arguments when the session's process starts; each hosted session keeps the program it started with, and everything that depends on the shell (its kind, whether it is injected, line quoting, Claude resume keys) reads it from that session.

```
settings.yaml terminal.shell ─┐
session new --shell / split ──┴─> Model: Session.shell (value | null) ─> session.created
                                                                         │
core: shellFor(choice) = resolveShellChoice(choice ?? setting, lookup) ──┤ (fallback: default + notice)
                                                                         v
SessionHost.start ─> HostedSession { shell: ShellSpec, kind, integrated } ─> shellIntegration ─> node-pty
```

### Components

**`src/core/shell.ts`** (plain Node, no new imports beyond `fs`/`path`)
- `SHELL_CHOICES = ['default', 'pwsh', 'powershell', 'cmd', 'git-bash', 'wsl']`.
- `resolveShellChoice(value: string, lookup: ShellChoiceLookup): ShellSpec | null` — null when the shell cannot be found. `ShellChoiceLookup` = `{ platform?, env? (process env), loginEnv? (captured login env, may be absent), override?: ShellSpec, findExecutable?(name, env), isFile?(path) }` (the last two overridable for tests).
  - `default` → `override` when given, else `defaultShell()` (unchanged).
  - `pwsh` → `pwsh` found on the PATH (macOS/Linux: the login env's PATH first, as a bare name), args `['-NoLogo']` on Windows, `['-l', '-NoLogo']` on macOS/Linux.
  - `powershell` (win32 only) → `<SystemRoot>\System32\WindowsPowerShell\v1.0\powershell.exe`, `['-NoLogo']`.
  - `cmd` (win32 only) → `%ComSpec%` when that file exists, else `<SystemRoot>\System32\cmd.exe`, `[]`.
  - `git-bash` (win32 only) → `gitBashPath()`: the first existing of `%ProgramW6432%\Git\bin\bash.exe`, `%ProgramFiles%\Git\bin\bash.exe`, `%ProgramFiles(x86)%\Git\bin\bash.exe`, `%LocalAppData%\Programs\Git\bin\bash.exe`, then `<dir of git.exe on PATH>\..\bin\bash.exe` (and `..\..\bin\bash.exe` for `mingw64\bin\git.exe`); never a bare `bash`. Args `['--login', '-i']`.
  - `wsl` (win32 only) → `<SystemRoot>\System32\wsl.exe`, `[]`.
  - Any other value: when the whole trimmed value is an existing file, it is the program with no arguments; else `splitCommandLine` → program + args. A program with a path separator must be an absolute path to an existing file; a bare name is looked up on the PATH of `loginEnv` (macOS/Linux, when given), then of `env`. Without arguments: macOS/Linux → `['-l']`; Windows → `['-NoLogo']` for a PowerShell, else `[]`. With arguments: as given.
  - A named choice not on this OS, a missing file or name → null.
- `isWslBash(file, platform)`: win32 and the file is `bash.exe` in a `System32` (or `Sysnative`) folder. `shellIntegration` returns `unchanged` for it (WSL's launcher); `wsl.exe` already has no kind.
- `shellIntegration` for bash on win32 passes the `--rcfile` path with forward slashes (MSYS bash reads `C:/…`).
- `KEEPS_INTEGRATION` (exported per kind: the argument lists `shellIntegration` already uses) so README and tests name the same lists.

**`src/core/shell-integration/bash/mindal.bash`**: under MSYS/Cygwin (`command -v cygpath` succeeds and `MINDAL_BIN` looks like `X:\…` or `X:/…`), the PATH de-duplication and prepend use `cygpath -u "$MINDAL_BIN"` (converted once per value; the exported `MINDAL_BIN` stays a Windows path). bash 3.2 compatible; checked with `bash -n`.

**`src/core/session-host.ts`**
- `parseOsc7` on win32: `/C:/…` as today; `/<letter>/…` (MSYS, Git Bash), `/mnt/<letter>/…` (WSL) and `/cygdrive/<letter>/…` (Cygwin) → `<LETTER>:/…`; any other path → null (ignored: the cwd stays).
- `SessionHostOptions.shell: ShellSpec` is replaced by `shellFor(spec: SessionSpec): ShellStart | Promise<ShellStart>` with `ShellStart = { shell: ShellSpec; notice: string | null }`. `SessionSpec` gains `shell` (`Pick<Session, … | 'shell'>`).
- `start()` of a shell session calls `shellFor`; when it returns a promise (a bare name waiting for the login env), the spawn waits for it as an exec session waits for `loginEnv` (the same killed/replaced checks). A `notice` is written into the terminal before the spawn (as the missing-cwd notice is).
- `HostedSession.whenSpawned(): Promise<void>`: resolves when its process has started, or its start was abandoned (killed, replaced, failed); at once for a session restored as exited.
- `HostedSession` gets `shell: ShellSpec | null` (null for exec sessions and before the spawn), `shellKind` from it (`shellKind(file)`, null for WSL's `bash.exe`), and `integrated: boolean` (the `injected` of its `shellIntegration`). `SessionHost.shellKind` and `injectsShells` are removed.

**`src/core/types.ts` / `src/core/model.ts`**
- `Session.shell: string | null`: the session's own shell (the `--shell` value, trimmed), null when it follows the setting and for exec sessions. Saved in state.json with the session (and so in `ClosedEntry` sessions); `load()` sets a missing `shell` to null.
- `createSession({…, shell?})`: a non-empty string; `shell` with an `exec` is `invalid_params` (`Give either exec or shell, not both`). Without `shell`, a `splitOf` session's own `shell` is copied (Split Session from the window goes through the same `splitOf`). Reopen brings the field back with the session.
- No workspace field.

**`src/core/settings-table.ts` / `settings.ts`**: `terminal.shell`, a `stringSetting` with default `default`, allowed `default, pwsh, powershell, cmd, git-bash, wsl, or a shell's path or command line`, range `a choice (pwsh, cmd, …) or a path or command line`, comment `shell of new sessions: default, pwsh, powershell, cmd, git-bash, wsl, or a shell's path or command line`. The check is syntax only (non-empty): whether it exists is known when a session starts.

**`src/core/core.ts`**
- Keeps `loginEnvValue` once `loginEnv` resolves; `shellLookup()` = `{ env: options.shellEnv ?? process.env, loginEnv: loginEnvValue, override }` (override = `parseShellOverride(options.shellOverride)` when given).
- `shellFor(spec)`: value = `spec.shell ?? settings terminal.shell`; on macOS/Linux a value whose program is looked up on a PATH (a bare name, and the named choice `pwsh`; not `default`, not an existing whole-value file) always waits for the login env (captured once at startup, with its timeout and fallback) and is then resolved with its PATH first (a promise); any other value is resolved at once; when null → the default (`resolveShellChoice('default')`) with notice `mindal: shell not found: <value>; started the default shell\r\n`.
- `session.create` (the agent API and the window's IPC): with `shell` given, resolve it first (awaiting the login env for a bare name, as `shellFor` does); null → `MindalError('invalid_params', 'Shell not found: <value>')`, no session made.
- `syntaxOf(id)` reads the hosted session's kind (unchanged code, now per session). `shellSyntax()` becomes `choiceSyntax(choice)`: the kind of the shell `shellFor` would start for `choice ?? setting` now (the default shell's when not found), used where the shell is not running yet: `execClaudeLine` on Windows (the reopened shell follows the setting) and the closed lines' `withoutAssignments` (each closed session by its own `shell`).
- `!host.injectsShells` → `!host.get(id)?.integrated` in `typeSavedLines` and `typeReopenLines`, which first await the session's `whenSpawned()` before reading `syntaxOf` and `integrated`.

**`src/main/bridge.ts`**: `clearLine` already reads `host.get(session)?.shellKind`: now the session's own; no change beyond types.

**`src/cli/main.ts`**: `session new --shell <value>` → `params.shell`; with `--exec` a `UsageError` before connecting; help text lists the values. `session list/get --json` show `shell`. `skill.md`: when to use `--shell` (e.g. `--shell bash` for a bash script session; Windows `cmd`/`git-bash`).

**Docs**: README (settings block `terminal.shell`, values per OS, which arguments keep the integration, shells without integration and their limits, WSL limits, `--shell` in the CLI table, "a session keeps its shell; restart/reopen"); ARCHITECTURE (shell resolution, `Session.shell`, the CLI table); AGENTS.md (plan link, test notes for shells).

### Data flow
1. `mindal settings set terminal.shell /opt/homebrew/bin/fish` writes `settings.yaml`; the core's watcher reads it into the Model's settings.
2. A new session (window, CLI, split) → `Model.createSession` (with `shell` from `--shell` or a split's own shell, else null) → `session.created` → `host.start(session)` → `shellFor` → `{shell, notice}` → `shellIntegration` (injected for zsh/bash/fish/pwsh with the known arguments) → spawn. The hosted session keeps `shell`, `shellKind`, `integrated`.
3. Restart: `restoreState` keeps `shell`; each restored shell session goes through the same `host.start` → `shellFor` (a following session gets the setting of now). Reopen: the same.

### Tests
- Unit: `resolveShellChoice` per OS with fake `findExecutable`/`isFile`/env (every named choice, Git Bash candidates, `-l` rule, quoted path, whole-value path, login PATH first, null cases, override for `default`); `shellIntegration` for Git Bash (forward-slash rcfile) and WSL `bash.exe` (not injected); `parseOsc7` win32 mappings; settings table (`terminal.shell` default, empty refused); Model (`shell` param, `exec`+`shell`, split inheritance, load of a missing field, reopen keeps it); SessionHost over a fake backend (`shellFor` used per session, notice before spawn, async `shellFor`, `shellKind`/`integrated` per session).
- Integration (`startCore`/run-core, real PTY, clean shells): setting changed while a session runs (old session keeps its kind and syntax, a new one gets the new shell); `/bin/sh` setting (no prompt marks, `session write` works after the quiet period); missing path (default shell + notice); CLI `session new --shell` (`$0`, usage error with `--exec`, `Shell not found`); `--split-of` inheritance; restart and reopen (following vs own). zsh with a temp `ZDOTDIR`/HOME, bash `--noprofile --norc`, fish only when installed.
- E2E (macOS/Linux): `mindal settings set terminal.shell <zsh path>` then a new session from the window shows zsh with prompt marks and its folder after `cd` (Split Session opens there). Windows E2E (CI only, skipped elsewhere): `cmd` and `git-bash` sessions start; Git Bash follows `cd` and runs `mindal session list`.

### Project's user
- PROJECT_USER: a person using the Mindal terminal app on macOS, Linux or Windows, and the agents in its sessions that drive it through the `mindal` CLI.
- USER_FACING: yes

## Tasks

### Task 1: Resolve a shell choice
- [x] `src/core/shell.ts`: `SHELL_CHOICES`, `resolveShellChoice(value, lookup)` with `ShellChoiceLookup` (`platform`, `env`, `loginEnv`, `override`, `findExecutable`, `isFile`) as the plan's Architecture describes: `default` (override, else `defaultShell`), `pwsh`, `powershell`, `cmd`, `git-bash` (`gitBashPath`: the VS Code candidates, never a bare `bash`), `wsl`, and a command line (whole value an existing file; `splitCommandLine`; absolute path must exist; bare name on the login env's PATH, then `env`'s; `-l` without arguments on macOS/Linux, `-NoLogo` for a PowerShell on Windows, else `[]`; arguments as given); null when not found or not on this OS
- [x] `shellIntegration`: WSL's System32/Sysnative `bash.exe` on win32 is returned unchanged; a win32 bash gets its `--rcfile` path with forward slashes; export the argument lists that keep the integration per kind (`KEEPS_INTEGRATION`) and use them in `shellIntegration`
- [x] `parseOsc7` on win32: `/<letter>/…`, `/mnt/<letter>/…` and `/cygdrive/<letter>/…` map to `<LETTER>:/…`; other paths that are not Windows paths give null
- [x] `mindal.bash`: under MSYS/Cygwin (`cygpath` exists and `MINDAL_BIN` is a Windows path) convert `MINDAL_BIN` with `cygpath -u` before the de-duplication and the prepend; `bash -n`; keep bash 3.2 working
- [x] Unit tests in `tests/unit/shell.test.ts`, `tests/unit/shell-integration.test.ts` and the `parseOsc7` tests: every choice per OS over fake lookups, Git Bash candidates in order, the `-l` rule, a quoted path, a whole-value path with spaces, login PATH before the app's, null cases, override for `default`; WSL bash not injected; Git Bash injected with a forward-slash rcfile; OSC 7 mappings

### Task 2: The setting and the session's shell in the Model (user-facing)
- [x] `terminal.shell` in `SETTINGS` (`stringSetting`, default `default`, allowed/range/comment as in the Architecture); the default `settings.yaml` text and `mindal settings` list it; unit tests in `tests/unit/settings.test.ts` (default, `settings set` value, empty refused, a file without the key)
- [x] `Session.shell: string | null` in `src/core/types.ts`; `Model.createSession` takes `shell` (non-empty string, trimmed; with `exec` → `invalid_params` `Give either exec or shell, not both`), copies a `splitOf` session's own `shell` when none is given; `load()` sets a missing `shell` to null; saved and reopened with the session; fix every place that builds a `Session` (tests, fixtures)
- [x] Unit tests in the Model tests: the param, the error, split inheritance (own shell copied, null stays null), load of an old state, reopen keeps it, `session.created` carries it

### Task 3: Start each session with its shell (user-facing)
- [x] `SessionHost`: `shellFor(spec)` replaces `options.shell` (sync or a promise; a notice written before the spawn; the spawn waits for a promise with the same killed/replaced checks as an exec session); `SessionSpec` gains `shell`; `HostedSession.whenSpawned()`; `HostedSession.shell`, `shellKind` (its own; null for WSL's bash) and `integrated`; remove `SessionHost.shellKind` and `injectsShells`
- [x] `core.ts`: keep the captured login env once resolved; `shellFor` = the session's choice or `terminal.shell`, resolved with `resolveShellChoice` (the test override for `default`), a bare name and `pwsh` on macOS/Linux always waiting for the login env and looked up on its PATH first, fallback to the default with `mindal: shell not found: <value>; started the default shell`; `choiceSyntax(choice)` replaces `shellSyntax()` (exec Claude lines on Windows, closed lines' `withoutAssignments` per closed session); `typeSavedLines`/`typeReopenLines` await the session's `whenSpawned()`, then check `host.get(id)?.integrated` and its syntax
- [x] `session.create` with `shell`: resolve it first (awaiting the login env for a bare name); not found → `invalid_params` `Shell not found: <value>`, no session made
- [x] `src/main/bridge.ts` and anything else that read the host's shell kind compile against the per-session kind; `startCore`, `run-core` and `src/main/index.ts` keep passing the test override
- [x] Unit tests over a fake PTY (SessionHost, core): `shellFor` per session, the notice, the async path (a bare name waits for the login env; a restored session with a bare-name shell still gets its saved Claude line typed), kind/integrated per session, a setting change while a session runs (old session keeps its kind and syntax; a new one gets the new shell), `session.create` errors, restart and reopen (a following session gets the setting of now, an own shell stays)
- [x] Integration tests (real PTY, clean shells, temp HOME/ZDOTDIR): `terminal.shell` set to a zsh path (prompt marks and OSC 7 folder), to `/bin/bash --noprofile --norc` (injected), to `/bin/sh` (not injected: `session write` works after the quiet period, the session exits normally), to a missing path (default shell and the notice); fish cases only when fish is installed

### Task 4: `session new --shell` (user-facing)
- [x] `src/cli/main.ts`: `--shell <value>` on `session new` → `params.shell`; with `--exec` a `UsageError` before connecting; help text and details list the values and say the setting is used without it
- [x] `--json` of `session new/list/get` carries `shell`
- [x] CLI integration tests in `tests/integration/cli.test.ts`: `--shell <path>` runs that shell (`echo $0` or the root process), `--shell` + `--exec` usage error, `--shell /missing` fails and `session list` shows no new session, `--split-of` of a session with its own shell runs that shell
- [x] `src/cli/skill.md`: when to use `--shell` (a session needing a given shell, Windows `cmd`/`git-bash`), with a test if the skill has content tests

### Task 5: Window E2E and Windows checks
- [x] E2E (`tests/e2e/shell-choice.spec.ts`): `mindal settings set terminal.shell <zsh path>` through the app's shim, then a new session from the window runs zsh (the default stays bash for the other sessions), shows its prompt, and after `cd` Split Session opens in that folder; screenshots in `test-results/screenshots/`; skip on Windows
- [x] Windows E2E in the same file (skipped off Windows, CI only): `terminal.shell: cmd` session starts and runs a command; `git-bash` session (skipped when Git Bash is not found) follows `cd` (the session's cwd is a Windows path) and `mindal session list` typed there prints the sessions

### Task 6: Documentation
- [x] README: the `terminal.shell` setting in the settings block (values per OS, `default`, which arguments keep the integration, names looked up on the login PATH, applies to new sessions, a session keeps its shell, restart/reopen rules), shells without integration and what they lose, WSL limits, `--shell` in the CLI table
- [x] `ARCHITECTURE.md`: shell resolution, `Session.shell`, `SessionHost.shellFor`, the per-session kind, the CLI table row
- [x] `AGENTS.md`: the plan's link in the list of plans; test notes (how tests set `terminal.shell` with clean shells, the test override stands for `default` only, fish skipped when missing, Windows shell E2E CI only)

## Decisions

- One app setting `terminal.shell` (default `default`) chooses the shell of new sessions, with named choices for Windows (`pwsh`, `powershell`, `cmd`, `git-bash`, `wsl`) and any shell path or command line elsewhere. Why: like VS Code's `terminal.integrated.defaultProfile` with its detected Windows profiles, and agterm's single shell for all sessions.
- No per-workspace shell. Why: neither agterm nor VS Code's terminal has a shell per folder outside per-folder settings files, and Mindal has no per-workspace settings.
- `mindal session new --shell <value>` picks the shell of one session, with the setting's values; a value that cannot be found is an error and no session is made; `--shell` with `--exec` is a usage error. Why: like VS Code's "New Terminal With Profile"; agents on Windows need cmd or Git Bash sessions next to PowerShell ones.
- Split Session and `--split-of` give the new session the own shell of the session split, when it has one. Why: VS Code's split terminal keeps the profile of the terminal it splits.
- A session either follows the setting (its `shell` is null) or has its own shell (`--shell`, or a split of a session with one); a restart and a reopen start a following session with the setting's shell of that moment (`default` resolved again) and a session with its own shell with that shell. Why: someone who never chooses a shell keeps today's restart behaviour (a `chsh` or a newly installed PowerShell 7 is picked up), and a shell chosen for one session stays with it, as VS Code revives a terminal with its profile.
- A running session keeps the program it started with; its shell kind, injection, line quoting and Claude resume keys come from that session, not from the setting. Why: the setting is applied live, and a session must not be treated as another shell than the one it runs.
- A shell from the setting or a saved session that cannot be found starts the default shell with the line `mindal: shell not found: <value>; started the default shell`. Why: like Mindal's missing-folder fallback; a wrong value never leaves a dead terminal, also when `settings.yaml` is shared between OSes.
- `terminal.shell` is checked for syntax only (non-empty) by `settings set` and the file check; whether it exists is known when a session starts. Why: the settings table has no Node APIs, and a value may be right on another OS sharing the file.
- A program given without arguments starts as a login shell on macOS/Linux (`-l`), with arguments exactly as given; the named choices get VS Code's arguments (`-NoLogo` for PowerShell, `--login -i` for Git Bash). Why: like the default shell today and VS Code's profiles (path plus args).
- A bare program name is looked up on the PATH of the captured login-shell environment, then the app's own (Windows: the app's own). Why: an app started from the Dock or Finder has a minimal PATH without Homebrew's folder.
- Git Bash is found as VS Code finds it (`Git\bin\bash.exe` under Program Files or LocalAppData, or next to `git.exe` on the PATH), never as a bare `bash`; System32's `bash.exe` (WSL's launcher) is never injected. Why: like VS Code; a bare `bash` on Windows may be WSL's.
- Shells Mindal does not integrate (cmd.exe, WSL, sh, dash, ksh, tcsh, nushell, or a supported shell with other arguments) run as plain terminals: no prompt marks (readiness by quiet output), no command lines kept for restore or Claude resume, no line clearing, the folder only from the shell's own OSC 7. Why: VS Code's automatic shell integration covers bash, zsh, fish and PowerShell only.
- Inside WSL the `mindal` CLI and agent hooks do not reach Mindal (no `MINDAL_*` across WSL, Mindal's named pipe is not reachable from Linux); OSC 7 paths from WSL map `/mnt/<d>/…` to `<D>:/…` and other Linux paths are ignored. Why: the socket is a Windows named pipe; VS Code's local WSL profile has the same limits.
- Under Git Bash the integration script puts `cygpath -u` of `MINDAL_BIN` first on PATH but leaves the exported `MINDAL_BIN` a Windows path. Why: Windows programs started from Git Bash (Node, `mindal setup claude`) read `MINDAL_BIN` and need a Windows path; only PATH holds POSIX paths there.
- A command-line value is a program path only when it is absolute and names an existing file that can be started (executable on macOS/Linux); a relative path is not found. Why: a session's folder changes, so a relative path would name a different program per session; a file that cannot be started would leave a dead terminal instead of the default shell.
- On Windows an OSC 7 UNC path (`//server/share/…`) is kept as a folder, as before. Why: PowerShell in a UNC folder reports it that way, and it is a Windows path.
- The test shell override (`MINDAL_TEST_SHELL`, `shellOverride`) stands in for `default` only. Why: tests stay isolated by default and can still test an explicit setting.
- A saved session's `shell` that is neither null nor a non-empty string makes `state.json` corrupt, as any other invalid session field; a missing one is null. Why: the saved sessions are checked strictly (only the list of closed sessions is read leniently), and an older state has no field.
- The skill's settings table lists `terminal.shell` with the setting itself. Why: a unit test keeps that table equal to the settings table.
- No shell picker in the window. Why: the settings window is built separately (`settings-window`) and lists the settings table, which gains `terminal.shell`.
- Not done: `mindal settings` and `settings set` do not warn about a `terminal.shell` value that cannot be used on this machine (a missing path, `cmd` on macOS); it shows when a session starts. Why: beyond the task.
- The quoting of a shell that does not run yet (a reopen's exec Claude line on Windows, the closed sessions' lines without their `VAR=value` words) is that of the shell a session with that choice would start now, the default shell's when the choice is not found. Why: such a session starts the default shell, and its lines are read the way that shell reads them.
- A closed session's line whose shell choice is a name looked up on the login PATH keeps its `VAR=value` words until the login environment is captured; then the closed lines are rewritten again while restore is still off. Why: before the capture such a name reads as not found, so as the default shell's quoting, and a PowerShell line would lose words that are not assignments there.
- The sidebar's Claude resume clears the input line only in a shell with Mindal's integration (a known shell with other arguments gets no clearing). Why: the plan lists no line clearing for every shell Mindal does not integrate, and keys meant for a shell's own line editor may do something else under other options.
- `session.create` checks a given shell only when no exec is given; a shell with an exec gets the Model's `Give either exec or shell, not both`. Why: the usage error says more than a lookup of a shell that would never run.
- A `shellFor` that throws or rejects ends the session with `mindal: failed to start the shell: <message>` and exit code 1, as a failed spawn does. Why: the core's `shellFor` falls back to the default shell and never fails, but a session must not stay `starting` forever.
- Not done: a line saved for a restart is typed with the quoting of the shell the restored session starts, also when the setting changed between runs to a shell of another syntax. Why: beyond the task.
- Not done: `session list/get --json` show only a session's own shell (null when it follows the setting), not the program it runs, nor whether it has the shell integration. Why: beyond the task.
- Not done: a program that refuses `-l` cannot be given without arguments on macOS/Linux (give it its arguments instead). Why: beyond the task.
- `--shell` with `--exec`, and an empty or blank `--shell`, are usage errors of the CLI before it connects (exit 2). Why: like `--parent` with `--top` and an empty `--split-of`; the core refuses both as well.
- The CLI has no `session get`: the session's `shell` shows in the `--json` of `session new` and `session list` (the agent API's `session.get` carries it too). Why: the CLI's session commands are unchanged by this task.
- Only an explicit `--shell` is checked when a session is created; a shell inherited by a `--split-of` session (or Split Session) that is no longer found starts the default shell with the `shell not found` notice, as a saved session's shell does, and the help and the skill say so. Why: the split's shell was accepted when its first session was made, and a program removed since is the same case as a restart after an uninstall, which already falls back instead of failing.
- The Windows shell E2E (`cmd` from the setting, a `--shell git-bash` session) runs only in CI: it is skipped off Windows, and the Git Bash case is skipped when Mindal's own `gitBashPath` finds no Git Bash (Program Files, `%LocalAppData%\Programs`, or next to `git.exe` on the PATH). Why: there is no Windows machine for this work; the cases follow the existing Windows E2E patterns and are not run here.
- The E2E waits for a `settings set` to apply by reading the settings in use from main (`app.state` through the page), not by a fixed delay. Why: the core reads `settings.yaml` after a debounce, and a session made before that would still get the old shell.
- The named choice `pwsh` starts with `-l -NoLogo` on macOS/Linux (`-NoLogo` on Windows). Why: a shell session starts from the app's own environment, which has launchd's minimal PATH when the app is started from the Dock or Finder; as a login shell PowerShell's profile sets PATH, as for the default shell and a pwsh given by its path.
- The core keeps a shell choice's resolution per trimmed value for 5 s (`SHELL_CACHE_MS`), drops all of them when the login environment is captured and at each read of `settings.yaml`, and `session.create`'s check looks up again a choice cached as missing. Why: a resolution walks the PATH's folders with synchronous file checks on main's event loop at each session start and for each closed session's quoting (a slow network folder on the PATH would block main each time); a short time and the drops at a settings read keep a newly installed shell picked up, and an explicit `--shell` installed just before is never refused.
- A cached shell resolution older than `SHELL_CACHE_MS` is dropped at the next lookup that misses the cache, so the cache holds only what was resolved lately. Why: agents' `--shell` values (typos included) and closed sessions' shells would otherwise stay in the map for the life of the process.
- A shell choice's bare name is looked up only in the absolute folders of a PATH (`findExecutable`'s `absoluteOnly`); a relative entry such as `.` or `bin` is skipped. Why: a relative entry gives a relative file, which names a different program per session folder, like a relative path does.
- Not done: the Windows E2E cases (`cmd`, Git Bash) and the fish integration case were not run by this work (no Windows machine; fish is not installed here): the Windows cases run in CI on the pull request, the fish case where fish is installed. Why: needs a machine the agents do not have.
