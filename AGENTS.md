# AGENTS.md

Instructions for agents (and humans) working on this repository.

## What Mindal is

Mindal is an open, cross-platform terminal (macOS, Linux, Windows) for working with agents,
built on Electron + xterm.js; a Rust program, `mindal-host`, runs each session. A sidebar on the left lists workspaces and their
sessions; the terminal of the selected session is on the right. Agents running in sessions
(primarily Claude Code) use the `mindal` CLI to create workspaces and sessions, write to them,
read them and wait for their statuses, which the sidebar shows, and to show the user a page
(a markdown or HTML file, a web page) or run a program for them over a session's terminal.

The plans, each with its specification and its decisions, are in [`docs/plans/`](docs/plans); a later one
wins over an earlier one:

- `2026-12-07-mindal-design.md`: the design; `2026-12-07-mindal-v1.md`: the first version
- `2026-12-30-live-sessions.md`: programs that outlive Mindal, one `mindal-host` process per session
- Window: `2026-12-07-custom-title-bar.md`, `2026-12-08-resizable-sidebar.md`, `2026-12-09-reorder.md` (dragging
  rows, `move`), `2026-12-18-split-button.md`, `2026-12-18-settings-window.md`, `2026-12-08-shift-enter.md`
- Closing and reopening: `2026-12-08-close-confirm.md` (also the sidebar's context menu),
  `2026-12-10-confirm-workspace-close.md`, `2026-12-19-close-with-helpers.md`, `2026-12-19-reopen-session.md`
- Splits: `2026-12-12-splits.md`, `2026-12-17-split-of-placement.md` (`--split-of`), `2026-12-19-join-split.md`
- Session bar: `2026-12-08-session-bar.md`, `2026-12-09-session-bar-polish.md` (also `settings.yaml`),
  `2026-12-09-bar-effort-spacers.md`, `2026-12-11-graphic-meters.md`
- Claude Code and Codex: `2026-12-10-background-claude-status.md`, `2026-12-19-activity-line.md`,
  `2026-12-19-codex-status.md`; the Claude Sessions submenu: `2026-12-09-claude-resume-menu.md`,
  `2026-12-09-claude-menu-new.md`, `2026-12-17-claude-menu-loading.md`
- `2026-12-11-v0-2-features.md`: restore, notifications, terminal look, the session tree, `session select`
- `2026-12-19-shell-choice.md` (`terminal.shell`, `--shell`), `2026-12-19-viewer.md` (`mindal view`)
- `2026-12-31-command-overlays.md`: a program over a session's terminal (`mindal overlay`), the user's `commands` in
  `settings.yaml`
- `2026-12-08-release-builds.md`: packaging and the release workflow; `2026-12-19-next-version.md`: the order of the
  features after 0.2.0

How it is built: [`ARCHITECTURE.md`](ARCHITECTURE.md). Read the sections about what you change.

## Conventions

- **English only**: code, comments, docs, UI text, CLI messages and commit messages.
- TypeScript in strict mode (`noUncheckedIndexedAccess` on). Renderer UI is plain TypeScript +
  DOM, no framework.
- `src/core/` is plain Node and never imports `electron`. A session's program runs in
  `mindal-host`, reached only through `SessionBackend` (`src/core/session-backend.ts`); no npm
  package with native code.
- The Model in main is the single source of truth; the window and the CLI call the same
  operations.
- Open questions that the design doc does not answer: decide them the way agterm
  (`~/.claude/skills/agterm/` describes its behaviour) or the VS Code integrated terminal does,
  and record the decision in the plan's `## Decisions` section.
- The renderer's modules that tests import use no DOM types; the renderer imports model types from
  `src/core/types.ts`, never from `protocol.ts` (Node's `Buffer`).
- A CLI command is an entry of `COMMANDS` in `src/cli/main.ts` and a row of the CLI table in
  `ARCHITECTURE.md`; its arguments are checked before it connects.
- A change of the protocol between Mindal and `mindal-host` goes into `host/PROTOCOL.md` in the same
  commit. A host may run for weeks: a later Mindal must understand every earlier host and its note.
- Keep `AGENTS.md` and `ARCHITECTURE.md` current: a change to the structure, components, data
  flow, protocol, CLI commands or conventions updates them in the same commit.
  This file is read at the start of every session: keep it short, detail goes into `ARCHITECTURE.md`.

## Test isolation rules

Tests must never touch the real user setup:

- Never the real `~/.claude`: set `CLAUDE_CONFIG_DIR` to a temp folder.
- Never the real `~/.codex`: set `CODEX_HOME` to a temp folder. `sanitizedEnv()` drops an
  inherited `CODEX_HOME` and every other `CODEX_*` variable; `claudeEnv()`, the E2E
  `launchApp()` and the E2E `mindal()` set `CODEX_HOME` to a temp folder (anything else that runs
  `mindal setup codex` must set it too: without it the CLI writes `~/.codex/hooks.json`).
- Never the real app data folder: set `MINDAL_DATA_DIR` to a temp folder. A core started there
  writes its own `settings.yaml` (the defaults), so tests never read the user's settings.
- Never the real home folder, the user's shell startup files or shell histories (a bash that is hung
  up rewrites `~/.bash_history`): anything that starts Mindal or a shell gets `homeEnv(<temp home>)`
  from `tests/test-env.ts` (a temp `HOME`, `HISTFILE` empty, no `ZDOTDIR`/`BASH_ENV`/`ENV`), in both
  `shellEnv` and `loginEnv` of a `startCore()`; `startRunCore()` and `isolatedEnv()` do it. A run of
  integration, E2E, perf or packaged tests has a home folder of its own besides, and fails when a
  history in it was changed (`useTestHome()` in `tests/leftovers.ts`).
- Never a running Mindal: remove inherited `MINDAL_*` variables (e.g. `MINDAL_SOCKET`) from the
  environment of anything a test starts.
- A PID that a test reads from a file or a program's output comes through `readPid()` / `parsePid()`
  (`tests/host-process.ts`), or from a pattern that ends behind the number: a file that is still empty reads as 0, and a signal to 0
  goes to the test's own process group; half a number is somebody else's process.
- A test asks about a process and ends it only through `TestProcesses` (`tests/processes.ts`), which notes
  it with its start while it certainly runs (`note(pid, {parent, commandLine})`) and refuses every other
  PID: the number of one that has ended may be a program of the user. Never `process.kill(pid)`; only a
  child of the test itself is ended with its own `kill()`.
- No test leaves a process behind: a run of integration, E2E, perf or packaged tests has a temp
  folder of its own (`tests/leftovers.ts`, `TMPDIR`/`TEMP`), and at its end whatever still runs with
  that folder in its command line is ended, and the run fails. So everything a test starts
  gets its folders from `tmpdir()`. A `mindal-host` outlives the Mindal that a test kills or signals:
  end what is left with `endHosts(dataDir)` (E2E: `launchApp().close()` does it), and check a quit that
  must leave nothing with `checkHostsEnded(dataDir)`. A test that starts a host itself notes it and
  its program and calls `endAll()`, also when the test fails.
- Remove `ELECTRON_RUN_AS_NODE`, `ELECTRON_RENDERER_URL`, `CLAUDECODE`, `CLAUDE_CODE_*` and `CLAUDE_JOB_DIR` from
  the environment of launched apps and child processes: use `sanitizedEnv()` from
  `tests/test-env.ts` (`tests/e2e/helpers.ts` uses it).
- Never the real Claude setup in what a Claude Code hook or status line runs (`mindal bar report`,
  `status set --hook`), or in what a Codex hook runs: run them with
  `claudeEnv(tempRoot, extra, claudeJson?)` from `tests/test-env.ts` (a temp `CLAUDE_CONFIG_DIR`
  holding the test's `.claude.json`, a temp `CODEX_HOME`, temp `HOME`/`USERPROFILE`,
  `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN` empty, no `CLAUDE_CODE_USE_*`, `MINDAL_APP_PID` =
  the test's PID); a test about the API key sets it in `extra`.
- The one exception: `tests/real-claude/` (`npm run test:real-claude`, opt-in with
  `MINDAL_REAL_CLAUDE=1`, never part of `npm test`) runs the real `claude` with the real login,
  config and `HOME` (`startRunCore({home, unset})`; no login exists in a temp
  `CLAUDE_CONFIG_DIR`). It still removes inherited `MINDAL_*`, `CLAUDECODE`, `CLAUDE_CODE_*`,
  `CLAUDE_JOB_DIR` and the developer's `CLAUDE_CONFIG_DIR`, passes its hooks and status line with
  `--settings <temp json>` (never edits `settings.json`), skips while a Claude supervisor runs,
  and stops only what it started (its sessions; the supervisor only when no other background
  session is listed). It leaves a trust entry in `~/.claude.json` and transcripts in
  `~/.claude/projects`. When working from a Claude session inside your own Mindal, any command
  that starts `claude`, run-core or the CLI must drop these variables too, or a supervisor it
  starts reports into the running Mindal.
- Use a clean shell where the test does not need the user's own: `/bin/bash --noprofile --norc`
  or zsh with a temp `ZDOTDIR`.
- E2E runs with `MINDAL_TEST_AUTO_CONFIRM=1` (no questions: a quit stops the
  programs, a close takes its default button) and
  `MINDAL_TEST_NOTIFICATIONS=1` (main records notifications instead of showing them), and writes
  screenshots to `test-results/screenshots/`.

## Commands

| Command | What it does |
| --- | --- |
| `npm install` | install dependencies |
| `npm start` | build everything and launch the app |
| `npm run dev` | `mindal-host` built, then `electron-vite dev`: main and preload built, renderer from the Vite dev server (`ELECTRON_RENDERER_URL`, honoured only when not packaged) |
| `npm run build` | `scripts/build-host.mjs` (`mindal-host` → `out/host/`; needs Rust, on Linux also its `x86_64-unknown-linux-musl` target and Zig 0.17) + `electron-vite build` (main, preload, renderer → `out/`) + esbuild bundles `out/cli/mindal.js` and `out/core/run-core.js` |
| `npm run typecheck` | `tsc` for Node code (`tsconfig.json`) and for the renderer (`src/renderer/tsconfig.json`) |
| `npm test` | vitest: unit + integration projects (named with `--project`, so `real-claude` never runs here) |
| `npm run test:unit` / `npm run test:integration` | one vitest project |
| `npm run test:host` | `cargo test` of `host/` through `scripts/build-host.mjs --test`, which finds cargo in `~/.cargo/bin` too and fetches libghostty-vt first |
| `MINDAL_REAL_CLAUDE=1 npm run test:real-claude` | opt-in: the background routing against the real `claude` (`tests/real-claude/`, real login, two Haiku turns; skipped without the variable, off macOS/Linux, or while a Claude supervisor runs) |
| `npm run test:e2e` | build, then Playwright E2E against the Electron app |
| `npm run dist` | build, then electron-builder (`electron-builder.yml`) packages the installer of this OS into `release/` (macOS: arm64 `.dmg`, ad-hoc signed; Windows: x64 NSIS `.exe`; Linux: x64 `.AppImage` and `.deb`) |
| `npm run dist:next` | the present sources packaged once more as the next patch version, with a `mindal-host` of its own, into `release/next/`: what the update tests install over `release/`; needs a build first, never released |
| `npm run test:packaged` | Playwright tests of the packaged app in `release/` (`tests/packaged/`; `MINDAL_PACKAGED_APP` names another executable for the smoke tests); the update test needs `npm run dist:next` too and is skipped without it, except in CI |
| `npm run perf` | build, then the performance check (`tests/perf/perf.spec.ts`): 20 sessions, 10 printing, one shown; prints main's event-loop delay, memory and CPU, writes `test-results/perf/report.{txt,json}` (`MINDAL_PERF_SECONDS`, `MINDAL_PERF_IDLE_SECONDS`, `MINDAL_PERF_COMMAND` change the run) |

## Source layout

What each file does is in the Components table of `ARCHITECTURE.md`, the test files in its "Testing layers".

```
src/core/       plain Node, no Electron: the Model, sessions, persistence, settings, the API server;
                startCore() in core.ts wires them, run-core.ts runs them without Electron
src/main/       Electron main: the app's life, windows, menus, the bridge between window and core
src/preload/    the window's API (`window.mindal`), IPC channels, the shortcut table
src/renderer/   the window and the settings window (own tsconfig with DOM types)
src/cli/        the `mindal` command, `setup claude`, `setup codex`, skill.md (`mindal skill show`)
host/           `mindal-host` (Rust): one process per session with its program and screen; PROTOCOL.md is
                its contract with Mindal; vendor/ is git-ignored
scripts/        builds (CLI, `mindal-host`, the next version for the update tests), icons, the character table
resources/      tray and app icons (drawn by scripts/make-icons.mjs; the PNGs are committed)
tests/          unit/, integration/ (real processes), scenario/, e2e/, packaged/, perf/, real-claude/; the
                helpers of all of them beside these folders
.github/        ci.yml: every test on macOS, Ubuntu and Windows (only macOS is verified by hand);
                release.yml: installers and their tests, a draft release on a tag
```

## Notes on tooling

- No `"type": "module"` in `package.json`: electron-vite emits CommonJS for main and preload,
  and Playwright loads E2E files as CommonJS (use `__dirname` there). Vitest tests run as ESM
  (use `import.meta.dirname`).
- xterm packages are pinned to exact matching versions; upgrade them together. `terminal-view.ts`
  and `char-width.ts` use internals of xterm.js; the tests of widths fail when those change.
- Character widths: after a change of libghostty-vt's version run
  `node scripts/make-char-width.mjs`; `tests/integration/char-width.test.ts` compares
  `char-width.ts` with the library over all characters and over emoji sequences at every column (a
  new kind of sequence goes into its `SEQUENCES`). Every xterm.js that stands for a session's screen
  calls `useCharWidths()`, in tests too.
- `@xterm/headless` and `@xterm/addon-serialize` are only for tests (`tests/screen-check.ts`), as
  what the screen of `mindal-host` is compared with. They are CommonJS bundles: under vitest (Node
  ESM) only their `default` export exists.
- The shell-integration scripts are imported with `?raw` (Vite, vitest, and a plugin in
  `scripts/build-cli.mjs`); `src/core/shell-integration/raw.d.ts` types them. Check script
  syntax with `bash -n` / `zsh -n` after editing; the bash script must keep working with
  macOS's bash 3.2.
- Packaging: `electron-builder.yml` puts `mindal-host` beside `app.asar` (`extraResources`), where
  `hostProgram()` (`src/main/resources.ts`) finds it; on macOS it is signed with the app. The
  `mindal` shim of a packaged app runs
  `<app.asar>/out/cli/mindal.js` with the app's executable as Node, so the RunAsNode fuse must
  stay enabled. Do not add a top-level `productName` to `package.json`: the app name `mindal`
  keys the data folder, which the CLI computes too (`productName` lives in
  `electron-builder.yml`; the smoke test checks `app.getName()`).
- Licence notices: `scripts/build-host.mjs` writes `out/host/mindal-host-licenses.txt` from what
  `cargo metadata` says is built in for the target and from `host/licenses/`. A crate without a licence
  file, or another version of libghostty-vt without a `host/licenses/libghostty-vt-<version>/`, fails
  the build. After a change of the Rust version compare `rust.txt` with that version's notices
  (`tests/integration/host-build.test.ts` names a crate of the standard library that it lacks).
- A change to the packaging is checked by the Release workflow on its pull request: it builds
  and tests on every OS without publishing (see `## Releasing`). It also runs for the sources that an update
  depends on (`src/core/cli-shim.ts`, `host-files.ts`, `session-backend.ts`, `kept-reports.ts`, `src/main/`): another
  file that the update tests check goes into `pull_request.paths` of `release.yml`.
- Before you write or change a test, read "Notes on writing tests" in `ARCHITECTURE.md`: the helpers, the
  fake programs, what each E2E file relies on, and what differs on Windows. In short: unit tests use
  `FakeBackend` (`tests/fake-backend.ts`), integration tests real hosts or `startRunCore()`
  (`tests/run-core-process.ts`), E2E tests `launchApp()` (`tests/e2e/helpers.ts`); keep temp data folders
  short (a socket path over 100 bytes moves to `/tmp`); wait for an effect, not for a fixed time.

## Releasing

Versions follow SemVer. Until 1.0.0: a new feature or a breaking change of the public API (the
`mindal` commands, their options and `--json` output, the hooks `setup claude` writes) raises the
minor version (0.1.0 → 0.2.0), a fix alone raises the patch (0.1.0 → 0.1.1). 1.0.0 comes when
the owner decides the CLI is stable.

Pushing a tag and publishing a release are the owner's decisions: an agent does them only when
the owner asks for that release.

1. Everything for the release is merged into `main` (pull requests go there), and its CI is
   green.
2. Set the version on that branch: `npm version <x.y.z> --no-git-tag-version`, commit
   `Release v<x.y.z>` and push.
3. Tag that commit and push the tag: `git tag v<x.y.z> && git push origin v<x.y.z>`.
4. The `Release` workflow (`.github/workflows/release.yml`) checks that the tag equals
   `v` + the `package.json` version, packages the app on macOS, Windows and Ubuntu, runs
   `npm run test:packaged` on each and creates a draft release `v<x.y.z>` with
   `Mindal-<x.y.z>-arm64.dmg`, `Mindal-Setup-<x.y.z>.exe`, `Mindal-<x.y.z>.AppImage` and
   `mindal_<x.y.z>_amd64.deb`. If it fails, fix on the branch, delete the tag
   (`git push origin :refs/tags/v<x.y.z>`, `git tag -d v<x.y.z>`) and tag the fixed commit.
5. Check the installers by hand: the tests run them without anybody at the screen, so not the
   installer's own windows, nor what the system asks about an unsigned download.
   At least download the `.dmg`, install it and open it the way the README says (the build is
   unsigned); the `.exe`, `.deb` and AppImage where a machine is at hand.
6. Edit the draft's notes (generated from the merged pull requests) and publish it.

## How to verify a change

1. `npm run typecheck`
2. `npm test`
3. For a change in `host/` or `scripts/build-host.mjs`: `npm run test:host` (`npm test` builds
   `mindal-host` but does not run its tests).
4. For anything the window shows or main does: `npm run test:e2e`, and look at the screenshots
   in `test-results/screenshots/`.
5. For a change to the packaging or to what a packaged app does differently (`app.isPackaged`,
   paths from `app.getAppPath()`): `npm run dist && npm run test:packaged`.
6. Update `ARCHITECTURE.md` / `AGENTS.md` if the change touched what they describe.
