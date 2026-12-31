# Live sessions

## Specification

### Goal
Programs in Mindal sessions keep running while Mindal is closed, updated or has crashed, on macOS, Linux and Windows.

### Requirements
- Each session is held by its own background process, `mindal-host` (Rust, libghostty-vt for the screen, a PTY; ConPTY on Windows): it starts the session's program, keeps the screen and up to 10,000 lines of history, and goes on when Mindal is gone. It ends when its program has ended and Mindal has taken the result, or when the session is closed.
- There is one way of running sessions on all three systems: Mindal starts no session program itself and keeps no terminal of its own for it; the old code for that and `node-pty` are removed. No fallback, no setting. `mindal-host` is part of the installers.
- Quitting while programs run asks: "Leave Running", "Stop" or "Cancel". Leave keeps every session, Stop does what quitting does today. With only idle shells open there is no question, nothing stays in the background, and those sessions are restored as today.
- After the next start a session that was left running goes on where it was: screen, history up to 10,000 lines, colours, cursor, modes, input. It gets no `── restarted` line and no command is typed into it.
- After a crash or a kill of Mindal the programs keep running and the next start connects to them.
- When a program ended while Mindal was closed, its last output and its exit code are shown after the start.
- Statuses that agents reported while Mindal was closed show after the start.
- A new version of Mindal connects to the `mindal-host` processes of the previous version, and an update (also the Windows installer's) works while they run.
- A crash of one `mindal-host` affects only its session.
- Closing a session stops its programs, as today.
- Emoji take the right width in the window and in what `mindal-host` keeps. Flags and keycap emoji are checked first.
- Everything else the user and the `mindal` CLI see stays unchanged.

### Out of scope
- Programs surviving a restart of the computer or signing out: those sessions are restored as today.
- `mindal` commands while the app is closed (other than reports of statuses being kept).
- A setting that turns this off; a setting for the history size.
- Intel macOS, Windows on ARM, Linux on ARM: Mindal ships no installers for them.

### Acceptance criteria
- A counter keeps counting while Mindal is closed; after the start the history has no gaps (macOS, Linux, Windows).
- vim looks the same after Mindal was closed and started, and takes input (macOS, Linux).
- After a forced kill of Mindal the programs are alive and the next start connects to them (macOS, Linux, Windows).
- "Stop" and closing a session leave no processes behind (macOS, Linux, Windows).
- Mindal connects to a `mindal-host` of another version.
- The installers of all three systems contain `mindal-host`, and the packaged app runs sessions with it on a machine without Rust and Zig.
- On Windows an update installs while old `mindal-host` processes run, and they go on.
- A status set while Mindal was closed, and an exit code from that time, show after the start.
- All existing tests pass on the three systems (tests of removed code are replaced by tests of what took its place).

### Working limits
- Work happens in the worktree and branch `live-sessions`. Pushing that branch is allowed; no pull request, no merge, no push to any other branch, no tag or release.
- Linux and Windows are checked only through GitHub Actions on pushes of that branch.
- Building Mindal from source may need Rust on all systems and Zig on Linux; installing it needs neither.
- If Windows cannot be made to work this way, the old way is not kept there: stop and report to the user.

### Facts already checked
- `host/` on this branch holds the screen module over libghostty-vt 1.1.0 (`src/screen.rs`, `src/ffi.rs`) and the check against xterm.js (`check/`): text, colours and cursor match for git, vim, less, top, bash, vitest and 13,000 log lines. The formatter gives only the active screen, so the normal screen under vim comes from a copy.
- xterm.js counts an emoji as one cell unless `@xterm/addon-unicode11` is active; libghostty-vt counts two. With the addon they agree, except flags (xterm.js 2 cells, libghostty-vt 4 with its default modes); a keycap emoji loses its U+FE0F. Untried: grapheme mode 2027 in libghostty-vt with `@xterm/addon-unicode-graphemes`, or a width provider of our own in xterm.js.
- When the window gets lower, xterm.js drops rows below the cursor and libghostty-vt keeps them; libghostty-vt drops history by pages, so its limit needs a margin.
- Memory of one process with the screen only: 1.2 MB empty, 17-19 MB with 10,000 full lines; giving back the whole screen takes 3-12 ms.
- Prebuilt libghostty-vt exists for macOS and Windows (windows-gnu), none for Linux (Zig 0.17 builds it): https://release.files.ghostty.org/libghostty-vt/1.1.0/
- The branch `windows-probe` (`probe/`) shows on macOS and on GitHub's Windows runner that a detached Rust process (portable-pty 0.9.0, interprocess 2.4.11, a named pipe or Unix socket) started by Node or Electron survives the starter's quit and kill, serves a new connection, takes input and Ctrl+C, and leaves nothing after `exit`. It must call `SetConsoleCtrlHandler(NULL, FALSE)` before starting the program, or Ctrl+C is ignored in it, and must answer ConPTY's first cursor query.

## Architecture

### Shape
One session = one `mindal-host` process, always: a running program, an exited one that is still shown, and a restored exited session (a host started with saved text and no program). The host stays small and dumb, because an old one may live for weeks beside a newer Mindal: it holds the PTY, the screen (libghostty-vt) and the raw facts a reconnecting Mindal needs. What they mean (nonce checks, readiness timers, the input queue, paste and key encoding, restore, statuses) stays in TypeScript in `src/core`, as today.

```
window (xterm.js) ── bridge ── core (Model, SessionHost) ──socket── mindal-host ── PTY ── program
                                                          (one per session, detached)
```

### mindal-host (`host/`, Rust)
- `screen.rs` (exists, grows): grapheme mode 2027 on by default (also after RIS); outputs `window` (both screens, modes, cursor, program-set colours, unfinished sequence), `history` (normal screen only, no modes, cursor below the last text: what `history/<id>.snap` holds today) and `text` (active screen, wrapped rows joined, trimmed: what `readText` gives).
- Replies: the host is the only one that answers queries, and answers exactly what xterm.js 6 answers today (DA1, DA2, DSR/CPR, DECRQM, DECRQSS, OSC 4/10/11/12 with program colours over the theme), same bytes. Colours come from the active theme, also while Mindal is closed. Everything else libghostty-vt would answer (kitty keyboard `CSI ? u`, XTVERSION, kitty graphics, size reports) is dropped, and modes xterm.js does not know (2027, 2048…) are answered "not recognized" as today: the window is xterm.js and does not have these features.
- `osc.rs`: a scanner over the raw output for OSC 0/2, 7, 133, 633; it reports payloads as they are, in stream order with the output. For a later connection it keeps the last title, the last OSC 7 and the 133/633 marks since the last prompt (bounded).
- Keeps for Mindal: an opaque note (`NOTE`, bounded) that Mindal rewrites on change and gets back in HELLO: the session's shown status and message, its last reported status (what `session wait` answers from), bar, lock, restore line, Claude session id, whether a command runs and its line. It survives a crash of Mindal; the host never reads it.
- While no client is connected and output arrived, it writes `history/<session id>.snap` every 30 s and at SIGTERM, as Mindal does while it runs, so a restart of the computer restores today's way with recent text.
- `pty/`: `openpty` on macOS and Linux, ConPTY on Windows, `SetConsoleCtrlHandler(NULL, FALSE)` before the program starts. The host puts `MINDAL_APP_PID=<its own pid>` into the program's environment (the hook guard walks parents up to it).
- `server.rs`: a Unix socket (folder 0700, socket 0600; a short path in a private folder under `/tmp` when the path is over 100 bytes, as `api-server.ts` does) or a named pipe with a random name open to the user only. A random token from the host file is checked in HELLO. One client; a new one with the token replaces the old. A slow client never slows the program: over 4 MiB of unsent OUTPUT, output for it is dropped and `RESYNC` sent. Only OUTPUT counts and is dropped, never answers, OSC, MODES or EXIT, so a large coloured history always arrives.
- Start: `mindal-host <folder> <session id>`, detached, with the data folder as its working directory and no inherited file descriptors (an AppImage's mount must not stay busy); the start request (program, args, cwd, env, size, saved text, theme, nonce, run id) comes in on stdin, never on the command line. It writes `<dataDir>/hosts/<session id>.json` (0600, atomic) when it listens and removes it at its end.
- End: after the program ends it keeps the screen and the exit code until a client sends `END`. Without a client it waits. SIGTERM (sign-out, shutdown) ends it at once.

### Protocol (`host/PROTOCOL.md`, version 1)
Frame: type u8, length u32 LE, payload. Bytes for output and input, JSON for the rest. All answers travel in order on the one stream, so a screen is exact at its place in the output.
- To the host: HELLO {protocol, token}, INPUT, RESIZE {cols, rows}, THEME, NOTE, WATCH {on}, SCREEN {id}, HISTORY {id}, TEXT {id}, PRINT {text} (Mindal's own lines, e.g. `[Session exited (code N)]`: fed to the screen and sent out as OUTPUT, in order), SYNC {id} (answered once all output read so far is processed), HANGUP (closes the PTY; how a program is stopped on Windows), END.
- From the host: HELLO {protocol, version, pid, program pid, cols, rows, exited, kept facts, note, run id, nonce}, OUTPUT (only while watched), OSC, MODES {bracketedPaste, applicationCursor} on change, DIRTY (output arrived since the last HISTORY answer; for history saves only), answers, RESYNC, EXIT {code}, FAILED {reason} when the program cannot be started.
- Compatibility: unknown frame types and JSON fields are ignored by both sides; a change that needs more raises the number, and Mindal keeps speaking every number since 1.

### Mindal
- `scripts/build-host.mjs` (part of `npm run build` and of the integration tests' setup): fetches libghostty-vt by a checksum kept in the repository (macOS, Windows prebuilt; Linux built from source with a pinned Zig), runs cargo (PATH, then `~/.cargo/bin`), puts the binary into `out/host/`. Linux links statically (musl), so the binary does not depend on the runner's glibc.
- `src/core/host-protocol.ts` (frames, types), `host-client.ts` (one connection), `host-files.ts` (the binary copied by content, without extended attributes, to `<dataDir>/host/<hash>/`; host files; removal of unused copies), `session-backend.ts` (the interface that takes `PtyBackend`'s place: `start(spec)`, `find()`, and the real implementation).
- `session-host.ts`: `HostedSession` drops the headless terminal; it keeps a synchronous mirror (state, size, modes, marks, exit) fed by host events; reads (`readText`, `window`, `history`) become async. WATCH is on from the start until the session is ready and its prompt has settled, so the readiness timers see every piece of output; after that only while the window shows it. The exit line and the failed-start line are PRINTed, also for a program that ended while Mindal was closed; the note records that, so none is printed twice. Input, resize and typed lines stay ordered on the one socket, so `cancelled()` works as today. The POSIX kill (process tree over `ps`, SIGHUP, grace, SIGKILL) stays in TypeScript and works from the program's pid; Windows sends HANGUP; both end with END, and the host itself is killed when it does not answer.
- `bridge.ts`: a snapshot is a SCREEN answer; decoding continues from its last bytes; the window's flow control stays as it is.
- Removed: `node-pty`, `NodePtyBackend`, the headless terminal in `src/core`, `spawn-helper` steps, node-pty packing. `@xterm/headless` stays a dev dependency for tests.
- Widths: `src/core/char-width.ts`, a width provider for xterm.js that follows libghostty-vt's grapheme mode, used by the window; checked against the library.

### Start, stop, reconnect
- Start: for each saved session, a live host (its file, a connection, the token) → adopt it: its facts, note, size, exit; no separator, no typed lines, nothing pruned. No live host → today's restore. A host without a saved session: marked closing → stopped; otherwise it becomes a session in the first workspace (a lost `state.json` must not kill programs).
- Run ids: each host gets its own at its start and keeps it over reconnects; a report is checked against the run id of its session's present host, so an adopted session keeps reporting and a report of the session's earlier program is still dropped.
- A program runs when the close question's rule says so (`runningPrograms`); where the marks and `ps` cannot tell (cmd.exe, a shell without the integration on Windows), a shell with child processes counts as running. For the quit question a shell with a live background or stopped job (`./build.sh &`, a suspended vim) counts as running too; the close question stays as it is.
- Quit: programs running → question with Leave Running (default), Stop, Cancel; none → stop everything without asking. Leave: save snapshots and state, end hosts whose program has ended, disconnect. Stop: today's shutdown. SIGTERM, SIGINT, SIGHUP to Mindal: leave. The system's shutdown or sign-out: today's shutdown. `MINDAL_TEST_AUTO_CONFIRM=1` answers Stop.
- A failed start of the core disconnects and stops only hosts it started itself.
- A host that dies while Mindal runs: its session becomes exited, leftover processes of its program are stopped, and a new host shows its last saved history with a line saying that the session's process ended unexpectedly.
- A session whose host cannot start or be reached (missing or blocked binary, folder not writable) is exited and answers its reads from plain text: its saved history and a line with the reason, never saved over `history/<id>.snap`.
- Reports while Mindal is closed: for `status` and `bar`, the shim first runs `mindal-host keep` from the data folder, on every system. When Mindal answers on its socket, `keep` leaves stdin unread and the shim goes on to the CLI as today. When Mindal is closed and the session's host lives, `keep` adds the call to the folder `<dataDir>/hosts/<id>.reports/` (arguments, the used fields of stdin, the `MINDAL_*`/Claude/Codex variables the report uses, the parent processes the hook guard walks; statuses in order, bounded; only the last bar) and exits 0. The app's executable is never started for it, so nothing is lost while an update replaces the app or an AppImage's mount is gone, and no installer meets a file in use. Without a live host: exit 4 as today.
- The start replays the kept reports through the CLI's own logic and the same operations, without notifications: a session's kept reports always before any live report of that session, and the folder is read once more after the API accepts calls, so a report written in between is neither lost nor applied late over a newer one.

### Packaging
`extraResources` puts `mindal-host` into the app; it always runs from its copy in the data folder, so an installer never meets a running file, and an AppImage's mount may go away. The Windows installer closes only the app's own processes.

### Tests
- `cargo test` for the screen, the scanner, the frames; `tests/integration/host*.test.ts` drive the real binary from Node on the three systems.
- One shared fake of `session-backend.ts` for the unit tests (`tests/fake-backend.ts`, over `@xterm/headless`) replaces their own copies of a fake `PtyBackend`.
- Every helper that starts Mindal stops the hosts of its data folder at the end; a check fails a run that leaves one.

### Decision reversed
Decision 2 of `docs/plans/2026-12-07-mindal-design.md` ("No separate daemon") no longer holds; that document gets a line pointing here.

### Project's user
`PROJECT_USER`: a developer who runs AI agents (mostly Claude Code) and ordinary programs in the Mindal desktop terminal on macOS, Linux or Windows; the agents in its sessions use the `mindal` CLI
`USER_FACING`: yes

## Tasks

### Task 1: Build the host on the three systems
- [x] `scripts/build-host.mjs`: fetch libghostty-vt 1.1.0 by checksums kept in the repository (replaces `host/fetch-ghostty.sh`), build it from source with a pinned Zig on Linux, run cargo, put the binary into `out/host/`; `npm run build` runs it; clear errors when Rust or Zig is missing
- [x] `host/build.rs` links on macOS arm64, Windows x64 and Linux x64 (static, musl); the crate has `cargo test` with the existing screen module covered (history, normal screen under the alternate one, a cut inside a sequence)
- [x] The Linux binary starts in an Ubuntu 22.04 and a Debian 12 container
- [x] `ci.yml`: Rust, Zig on Linux, caches, `cargo test`; runs on pushes of `live-sessions` until the last task; push and see the host build and its tests green on all three systems (stop and report if Windows cannot link the library)

### Task 2: The host's screen gives what Mindal needs
- [x] Grapheme mode by default; `window`, `history` and `text` outputs; program-set colours in `window`
- [x] Replies equal to xterm.js 6 for every query it answers (theme colours included), nothing for the others; a test compares both over a list of queries
- [x] The OSC scanner with kept facts, split sequences and both terminators
- [x] `host/check/` becomes a repeatable test over small committed recordings without personal data; the listed differences (resize, wrap marks) are the only ones

### Task 3: Emoji widths in the window (user-facing)
- [x] `src/core/char-width.ts` follows libghostty-vt's grapheme mode; registered in the window's terminals and, until Task 6, in the core's headless terminal
- [x] A test compares it with the library over all single code points and the emoji sequences (flags, keycaps, skin tones, families)
- [x] E2E: a line with emoji and a bar at its end shows the bar in the right column

### Task 4: The mindal-host process
- [x] `host/PROTOCOL.md` and the frames; server with token, one client, bounded queue, RESYNC
- [x] PTY with program, args, cwd, env, size, `MINDAL_APP_PID`; exit code; PRINT and FAILED; a host without a program that shows saved text; host file; NOTE; history written while no client is connected
- [x] Integration tests in Node on the three systems: input, Ctrl+C, resize, screen exact at its place in the output, exit while nobody is connected, reconnect, a coloured history larger than the output limit, a client that stops reading, wrong token, the starter killed, nothing left after END
- [x] Before anything old is removed: on GitHub's Windows a throwaway NSIS installer run from `release.yml` (which gets a push trigger for `live-sessions`; publishing stays limited to tags) replaces an installed app while a host runs from the data folder, and the host goes on (stop and report if this cannot work)

### Task 5: Mindal's side of the protocol
- [x] `host-protocol.ts`, `host-client.ts`, `host-files.ts`, `session-backend.ts` with its real implementation: start, find, adopt, stop, the copied binary, stale files, a host that does not answer
- [x] Protocol compatibility: tests with a host that announces another version, a higher protocol number, unknown frames and fields; recorded version 1 frames kept as a fixture
- [x] `tests/fake-backend.ts`

### Task 6: Sessions run in mindal-host
- [x] `session-host.ts` over `session-backend.ts`, with the mirror and async reads; `core.ts`, `bridge.ts`, `run-core.ts` follow; ordering rules kept (command text before command start, command end before line end, all before exit; events before a later answer)
- [x] A session without a host (binary missing, folder not writable) shows its saved history and the reason; `session write` right after `session new` works in a session that is not shown
- [x] The kill path over the program's pid; Windows through HANGUP; closing and "Stop" leave no process
- [x] `node-pty`, `NodePtyBackend`, the core's headless terminal and everything that mentions them are removed; unit tests use the shared fake, integration tests the real host
- [x] The packaged app gets `mindal-host` (`extraResources`), node-pty leaves `electron-builder.yml`, `release.yml` gets Rust and Zig; `test:packaged` green on the three systems
- [x] Test helpers stop the hosts they started and fail on leftovers; unit, integration and E2E green on the three systems; `npm run perf` compared with main

### Task 7: Sessions go on after Mindal is gone (user-facing)
- [x] Adoption at start: screen, title, folder, running command, exit code, and from the note the shown and the reported status, message, bar, lock, restore line and Claude id; the exit line printed once; no separator, no retyped lines, no pruning; hosts without a session; splits, bar and statuses of adopted sessions kept
- [x] `session wait --status done` returns at once after a restart when `done` was reported and the session opened before it
- [x] Run ids per session; hooks and `bar report` of an adopted session are accepted
- [x] macOS folder permissions: read a file in `~/Documents` from a session left running, as far as it can be tried without the user; otherwise it goes to the report as a check by hand
- [x] A dead host affects only its session; a failed core start stops no adopted host; SIGTERM leaves, the system's shutdown stops
- [x] E2E on the three systems: a counter without gaps after a kill of the app; vim (macOS, Linux) looks the same and takes input; an exit code from the time without Mindal

### Task 8: The quit question (user-facing)
- [x] When a program counts as running (the close question's rule, child processes where it cannot tell, background and stopped jobs)
- [x] Leave Running, Stop, Cancel with the running programs' names; no question with idle shells only; texts in `lifecycle.ts`; the tray, the menu and Cmd+Q
- [x] Leave and Stop end to end on the three systems; Stop leaves no process; restored sessions after Stop as today

### Task 9: Statuses reported while Mindal is closed (user-facing)
- [x] `mindal-host keep` and the shims (sh, cmd) for `status` and `bar`; bounded; exit codes; the time it adds to a report while Mindal runs is measured
- [x] The start replays them without notifications, always before a live report of the same session; a test fires hooks during the start
- [x] Tests with the real hook commands of Claude Code and Codex, background Claude sessions included

### Task 10: Installers and updates
- [x] The packaged smoke test runs a session without Rust and Zig on PATH, closes the app, starts it again and finds the session, on the three systems; the copy in the data folder carries no quarantine attribute
- [x] Ubuntu: the built `.AppImage` itself: a counter, Leave Running, a status through the shim, a new start, both are there
- [x] Windows: the real installer runs over the installed app while hosts run and a session calls `mindal status set` in a loop; the installation succeeds, the programs go on, the last status shows after the start
- [x] Unused copies of old hosts are removed
- [x] The installers carry the licence notices of libghostty-vt (MIT) and of the Rust crates built into `mindal-host`

### Task 11: Documents and the last check
- [x] README (quitting, restarting, updating with Leave Running, building from source), the design document's line about the reversed decision, ARCHITECTURE.md, AGENTS.md (layout, isolation rules, host teardown, commands), the skill text: exit code 4 or a broken-off wait means that Mindal is closed and helpers may still run; start no replacements, try again later with the same IDs, tell the user if it stays closed; how a session that went on differs from a restored one (the `── restarted` line)
- [ ] The push triggers for `live-sessions` removed from `ci.yml` and `release.yml` after a last green run on the three systems; leftovers of the check removed from the worktree

## Decisions

- The host stays small and keeps raw facts; their meaning stays in TypeScript. Why: an old host may live beside a newer Mindal, so little in it should need changing.
- Every session has a host, also an exited or restored one. Why: one way for every screen; an empty one takes about 1 MB.
- Grapheme mode in libghostty-vt and an own width provider in xterm.js. Why: measured: flags, keycaps and families get 2 cells and keep their characters; the ready-made addons give other widths.
- Reported and shown status, bar, lock and restore line live in a note the host keeps. Why: they are not saved today and would be lost by a restart or a crash.
- The host answers only what xterm.js answers today, with the theme's colours. Why: libghostty-vt promises programs a kitty keyboard and graphics that the window does not have.
- The host writes the history file while Mindal is closed. Why: otherwise a restart of the computer loses what was printed meanwhile.
- PRINT, FAILED, and answers outside the output limit are in protocol version 1. Why: Mindal's own lines need a way to the screen, and a large history must not loop through RESYNC.
- Reports made while Mindal is closed go through `mindal-host keep` on every system. Why: the app's executable is missing or locked during an update and in a closed AppImage; one way instead of two.
- For the quit question a background or stopped job counts as running; the close question is unchanged. Why: today quitting asks in that case, so silence would lose programs.
- SIGTERM, SIGINT and SIGHUP to Mindal leave the programs running; the system's shutdown or sign-out stops them as today. Why: a killed Mindal must not take programs with it.
- A host whose session is unknown comes back as a session, unless it was marked closing. Why: a lost or late `state.json` must not kill programs.
- CI and the release workflow run on pushes of `live-sessions` until the last task; publishing stays limited to tags. Why: Linux, Windows and the installers can be checked only there.
- Not done: uninstalling Mindal does not stop programs that were left running, and they cannot be stopped without starting Mindal. Why: beyond the task.
- On Windows the host is built for the MSVC target and linked by `rust-lld` against the static libghostty-vt, with the C runtime linked in. Why: MSVC's own linker rejects the library's object files, its DLL would be a second file to install and copy, and the MinGW target would need a second compiler; `rust-lld` comes with Rust.
- `build-host.mjs` takes any Zig 0.17.x from PATH and does not download one; CI pins 0.17.1 by checksum. Why: the library accepts every patch release of 0.17, and a build should not install a compiler unasked.
- The installers carry the licence notices of what is built into `mindal-host`. Why: found in Task 1; the MIT licence asks for the notice in every copy.
- `mindal-host` splits the output with a parser of its own that follows xterm.js, and libghostty-vt gets only what xterm.js knows. Why: found in Task 2: the library acts on more; OSC 133 alone moves its cursor and clears the prompt on a resize, and the two screens drift apart.
- The host follows the modes and answers the queries itself; none of libghostty-vt's replies are used. Why: the library knows other modes, resets them differently and answers with other bytes.
- A string of a program (OSC, DCS) over 1 MiB is ignored. Why: the host must not grow without limit; titles, folders and command lines are far shorter.
- Where a program erased the text around the place at which a line wraps, the given screen has two lines instead of one. Why: libghostty-vt's formatter puts the rest of such a line into the wrong row; only the mark of the wrap is lost.
- Not done: these differ from xterm.js after a reconnect: a zero-width space is dropped, the background of the rows that a scroll down (`CSI T`) brings in and of the last cell before a wide character that did not fit, the look of half a wide character that was written over, and the letters of `ESC # 8` in the program's style. Why: libghostty-vt keeps them another way, and no recorded program showed one except the zero-width space.
- Not done: the cursor that a program saved (`ESC 7`) is not given back to the window. Why: today's snapshots do not hold it either.
- A CSI or ESC sequence over 4 KiB is ignored, like a string over 1 MiB. Why: a sequence without an end must not fill the memory; real ones are far shorter.
- At a resize the host cuts the rows of the line under the cursor off and drops the rows below the cursor before libghostty-vt wraps the rest. Why: xterm.js does so and a shell counts on it when it writes its line again; with a command longer than a row the two were a row apart, and the shell wrote over a line of output in the host's screen.
- Not done: after a resize these still differ: a background without text that goes to the edge wraps into a row of its own when the window gets narrower; the line that was cut stays cut at the next resize; a line under the cursor that begins in the history, or on the normal screen under an alternate one, is wrapped again; the cursor may be some rows higher or lower when lines below it wrap. Why: equality there needs a reflow of our own.
- Not done: the host's screen ignores `CSI SP @`, `CSI SP A`, `CSI ' }` and `CSI ' ~`, which move columns. Why: libghostty-vt does not know them, and programs hardly use them.
- Not done: these differ from xterm.js too: a cursor restored after the screen scrolled since it was saved (xterm.js moves it up with the text), moves of the cursor in origin mode other than to a position (xterm.js adds the top of the scrolling region each time), a tab backwards from the end of a full row, the repeat (`CSI b`) of a character with a combining mark, a link left open while the screen changes, and the character set after restoring a cursor that was never saved. Why: found by comparing random sequences; each needs code of its own for what programs hardly do.
- Not done: a window that connects again does not learn which characters on the screen a program protected (DECSCA). Why: libghostty-vt's formatter does not give it.
- The table of character widths is generated from libghostty-vt and kept in the repository (6.5 KB); the rules that join characters are written in `char-width.ts`. Why: the Unicode version of Node and Electron differs from the library's, and a test compares all characters with it.
- `char-width.ts` also reaches into xterm.js's internals: a character joins the cell before the cursor after an escape sequence too, U+FE0E takes a column back, a byte order mark at the start of a row takes none, and a repair of the way in which xterm.js moves cells of several characters at a resize. Why: a provider alone cannot do the first three, and without them the window and the host are a column apart; the repair, because emoji of a wrapped line turned into others when the window got narrower. xterm.js is pinned, and tests fail when it changes.
- A character without a width that joins nothing (a zero-width space, a variation selector after a letter) stays in the window's text and is dropped by the host. Why: it changes no column, and libghostty-vt does not store it.
- An emoji that is wide only because of U+FE0F (⚠️, ❤️, a keycap) stays in one column, without the U+FE0F, when a program writes or erases at its second column, in the window and in the host. Why: vim takes such an emoji for one column and puts the cursor there; the emoji vanished from the screen.
- After steps back (backspace, `CSI D`) it is erased as before. Why: zsh steps back as many columns as it thinks there are and means the emoji itself; keeping it would show it twice.
- The host holds back the first bytes of a character that comes over such a second column until it is whole. Why: whether it joins the emoji decides what happens to it, and libghostty-vt prints a replacement character when it is interrupted.
- After an escape sequence a character joins a cell with more than 64 UTF-16 units only if it has no width. Why: the text of the cell is read again each time, and the work would grow with its square.
- `CSI ? 2027 l` in what the host gives back keeps the next character out of the cell before it; the window follows it for one character. Why: two halves of a flag that were written one by one would become one flag, and the rest of the row would move.
- Not done: the host joins such neighbours when it reads a saved history after a restart. Why: it reads it like the output of a program, which must not turn the grapheme mode off; only these two characters are affected.
- Not done: in vim a blank after such an emoji may be covered by its second column (`✔️ done` looks like `✔️done`), because vim steps over it and writes nothing there. A keycap takes two columns where vim and zsh count one: the rest of the line stands a column further right, and zsh leaves an empty column before a keycap that is pasted. Why: the terminal cannot know how a program counts.
- Not done: a wide emoji that U+FE0E made narrow in the last column wraps when the screen is given back. Why: it is written wide first, and no known program does this.
- The host opens the pseudo terminal and the named pipe itself, over `libc` and `windows-sys`, not with portable-pty and interprocess. Why: programs must start as with node-pty today; portable-pty sets no UTF-8 mode for the line editing, always asks ConPTY for the inherited cursor, takes no ready command line and loads a `conpty.dll` that it finds on the way; the pipe needs an access list and timeouts of its own, and little of a library would be left.
- A started host prints the content of its file as one line on stdout when it listens. Why: Mindal need not watch for the file, and learns the reason when a host cannot start.
- The frames since the start are kept for the first client for 10 seconds. Why: the first output, title and mark of a program come before Mindal is connected.
- After a RESYNC no output comes until the client has asked for the screen. Why: what comes before it would land on a screen with a hole.
- A client that reads never loses its connection. The host sends the waiting frames together, up to 256 KiB at once. When 16 MiB of OSC and MODES wait all the same, they are dropped, and a RESYNC says how things are now (title, folder, marks, modes, as in HELLO). Only a client that has taken nothing for 5 seconds by then is disconnected. Why: events cannot be dropped silently and the host must not grow without limit, but with one write for each frame the host itself fell behind: a log with dense marks and titles, or a program that sets its title in a loop, cost a client that read everything its connection within 0.1 seconds, and after five of them within 5 seconds the session was given up.
- A known frame with content that makes no sense ends the connection, not the host; an unknown frame is ignored. Why: after a broken frame nothing that follows can be trusted, and a later version may send more kinds.
- An answer that cannot be given comes as ERROR. Why: Mindal would wait for it.
- After a client went that had asked for the history, the host writes the history again. Why: Mindal may have been killed before it saved it.
- On Windows a second, short-lived `mindal-host` lists the processes of a console before it is closed. Why: only a process inside the console can ask, and closing the console ends that one too; a program that ignores the close would stay otherwise.
- `END` ends a program that still runs. Why: a program without a host has no terminal and nobody could find it.
- A line whose first character was put before a wide one that had wrapped is given back as two lines; one that U+FE0E made narrow stays one. Why: the narrow character would land in the row above, while an emoji before U+FE0E is printed wide and wraps again.
- When a client goes, stops reading or is replaced, the host still does what had arrived from it by then, and only then lets the next client in. Why: Mindal writes its last note or END and goes at once; a failed write to it, or a quick restart, lost them and left a program running that nobody could find.
- The end of what arrived is what the system holds for reading at that moment, not a waiting time. Why: it is exact for a client that is gone, also on a busy machine, and one that is still there cannot delay the next.
- Clients are served in the order in which they connected, not in which their HELLO was read. Why: on a busy machine a client that was gone already was read late and took the place of the next one.
- `mindal-host` waits for the history that it is writing before it ends. Why: a SIGTERM during the write lost that history, and a temporary file stayed.
- HELLO to the host stays within 4 KiB in every version. Why: a host reads no more from somebody who has not shown the token, and old hosts cannot be changed.
- The times of `mindal-host` (HELLO, the first client, writing the history, a client that takes nothing) can be shortened by `MINDAL_TEST_HOST_*` variables. Why: tests check these rules, which cannot be corrected in hosts that already run.
- A host is accepted only by its answer to the token. It counts as gone only when nobody is at its socket and its PID is free or belongs to a process that is no `mindal-host` of that session by its command line; on Windows when its pipe is gone. Why: PIDs are used again, and a host that is only stopped or busy still holds a program.
- A session whose host is there but cannot be used (no answer, a newer protocol, a file that cannot be read) gets the reason instead of a process, and no second host is started for it. Why: the second one would take the first one's file, and nobody could find its program again.
- Such a host is killed only when somebody is at its socket or the process table shows that it is a host of that session. Why: a PID from a file may be somebody else's by now.
- What waits for an answer of a host runs before the next frame is reported. Why: the window counts the output that is in a screen; without the rule, output that arrives together with the answer would be counted wrongly.
- `find` gives the sessions and `connect` the process of one. Why: one host that does not answer takes 5 seconds, and the other sessions need not wait for it; a lost connection is made again the same way.
- `mindal-host` is copied once per run of Mindal, into a folder named after its content. Why: an update may replace the original while Mindal runs, and versions never write over each other.
- On macOS and Linux an unused copy is removed only when the process table shows no process that runs from it. Why: a host starts nothing from it there today, but a later version may.
- A conversation with a host of protocol 1 is recorded and kept as it is. Why: such hosts may still run beside a later Mindal, and a test against the present host would not notice when the client stops understanding them.
- The length of a host's answers is not limited to 64 MiB. Why: 10,000 wide lines with a colour in every cell come near it, and closing the connection would come back with every new try.
- The process tree over `ps` is a module of its own. Why: the old and the new way of running programs both need it until node-pty is removed.
- Mindal signals a host's program only after a process table has shown it as the host's child, and later only while its start time is the same. Why: the end of a program is not told when its host died or the connection was lost, or is told up to 2 seconds late, and the PID may be another process's by then.
- One process table, up to a second old, serves all sessions that connect together; only a program that is not in it yet costs another read. Why: many sessions connect at the start of Mindal.
- When the process table cannot be read, the host closes the program's terminal, and where SIGKILL is due it kills the program itself (`HANGUP {kill: true}`). Why: a program that ignores the hangup stayed, and the host is its parent: until it has waited for the program, that PID is nobody else's.
- On Windows only the host ends its programs, and without a connection Mindal sends nothing. Why: it needs no PID there, and the programs' console closes with the host.
- `find` rejects when the folder of the host files cannot be read, and gives an empty list only when nothing is there. Why: programs that still run would be lost from sight, and their sessions restored a second time.
- A refused second start of a session does not ask its process. Why: a host has one client, and asking would take the connection from the session that works.
- What a Mindal that crashed left running is ended at the next start, before its sessions start again. Why: two programs would hold one session until Task 7 takes such sessions over.
- When the `hosts` folder cannot be read, Mindal starts and says so in the window. Why: programs may still be running then, and taking the error for "nothing runs" would hide them.
- A session whose process is not there shows a text that Mindal holds itself: the saved history and the reason. `session read` takes the escape sequences out of it. Why: a second terminal in the core only for this case would keep what this task removes.
- Mindal asks a host for output while the session's first prompt is awaited, and from the moment the window shows the session for the first time until it is closed, also while the window shows another one. Why: switching back is instant and keeps the scroll position and the selection, as before; sessions that the window has never shown cost Mindal nothing, and titles, folders and marks come as events anyway. Measured on macOS with ten busy sessions, all shown once and then hidden: 0.6 cores for all of Mindal with its hosts, where one process with all programs took 1.1.
- A close that keeps the history asks for it before the program is ended and waits at most one second; a reopen waits as long for it and then takes the history that was saved last. Why: a host that does not answer must hold up neither the close nor the reopens behind it.
- A read of the process table never gets the answer of a `ps` that ran already; what is asked for at once shares one. Why: a close right after a program had started a job missed the job.
- A session that is reopened starts when the process of the closed one is gone. Why: both have the same ID, and with it the same host file.
- A screen that could not be had is asked for again after a second. Why: the window would stay empty otherwise.
- `MINDAL_APP_PID` is the PID of the session's host. Why: it starts the program, and a hook that looks for an agent above it stops there; Mindal is no longer among the program's ancestors.
- Every test run has a temp folder of its own and fails when a process that names it is left at the end. Why: a host outlives the test that started it, and nothing else would notice.
- `npm run perf` counts the CPU time and memory of the hosts too. Why: the work moved there, and Electron's own numbers do not show it.
- The sessions are asked for their histories at the same time, and only the writing of the files goes one after another. Why: a host that does not answer held up the histories of all others.
- At a shutdown `state.json` is written before anything waits for a host, and once more at the end. The histories get one second; one that comes later is still written while the programs end. Why: at a logout the system may end Mindal at any moment, and one host must not hold up the quit.
- Once Mindal quits, a host that does not react to `END` is killed after 3 seconds instead of 10, without another grace period. Why: its programs had theirs already.
- Not done: a quit waits for a host that is just being started and hangs, up to 30 seconds. Why: it cannot be told to end before it listens, and leaving it would leave a program that nobody asked for; the state and the histories are saved by then.
- After a connection was made again, the marks that the host kept are compared with what Mindal knows (`catchUp`), and only the difference is reported. Why: taken as new, they ended the running command and started it again, which reset its status and lost its Claude session.
- What Mindal knows of the command lines is plain data that fits into the note. Why: after a restart the same comparison starts from what the last Mindal left.
- Not done: a line that ended and was started again while Mindal was away, with the same text, counts as the one that ran before. Why: the marks look the same, and nobody can type without Mindal; only a line typed ahead can do that.
- The host keeps every end of a command line (OSC 133 D) since the line began, not only the one right before the last prompt. Why: a prompt drawn twice, or the marks of another shell integration, hid the shell's own end of the line from a Mindal that connects later.
- A host sends the first output after a quiet moment at once and collects what comes then for 16 ms; no other frame waits, and the output before it goes out with it. Why: every frame costs Mindal the same, however small it is. With ten busy sessions, shown once and then hidden, Mindal's main process went from 0.7 cores to under 0.1; with 8 ms it had half as much again to do as with 16 when the sessions print a line per millisecond (0.19 cores instead of 0.13), and a key was not on the screen sooner.
- What follows the first output within 4 ms is not collected either. Why: a program draws in several pieces, and the window showed the first one alone for 16 ms: a redraw of 6 KB took 20 ms to arrive instead of 0.2.
- For 100 ms after an input or a new size a host collects nothing. Why: the output may be the answer to a key, or the redraw for the size. Without this rule a key in a session that prints took 13 ms to the screen instead of 8 (the median).
- `host/PROTOCOL.md` says that output may be collected. Why: hosts stay when Mindal is updated, and no version may rely on output that comes at once.
- While small pieces of output come close together, the thread that reads a program's terminal rests for 50 µs after each (macOS and Linux). Why: it was woken for nearly every line, and that was most of what a host cost: a million short lines take it 0.1 seconds of processor time instead of 1.0, and ten busy sessions that were never shown 0.2 cores instead of 1.1. A program that had to wait at the end of a rest is read without rests for a while.
- Not done: a program that writes many small pieces as fast as it can, without computing anything between them, is up to 15 % slower through these rests (measured on macOS with lines of 40 to 200 bytes). Why: only such a program fills the terminal's buffer within a rest, and without the rests every other program that prints line by line costs a multiple.
- At the start every session with a process is connected at the same time, and the start waits at most a second for all of them; one that answers later is taken on then, and requests about it wait. Why: a process that does not answer takes 5 seconds, and must hold up neither the other sessions nor the window.
- The note holds only what the host cannot know, a missing or wrong field counts as not known, and fields of another version are written back. A recorded note is a fixture that never changes. Why: a program may run for weeks beside newer and older versions of Mindal.
- A note that says `closing` is written before the program of a closed session, or of any session at a quit, is ended. Why: when Mindal is killed in the grace period, the next start would bring back a session that the user closed.
- A process whose session is not in the saved state comes back as a session at the end of the first workspace, owned by the user. Why: the state may be lost, or Mindal may be killed before it is saved, and a program that nobody sees is worse than one in the wrong place.
- A session whose process is there but cannot be used is shown as exited, with its saved history and the reason; only closing it ends the process, a quit does not. Why: its program may still work, and the user cannot see what would be lost.
- A session that is lost again after five reconnections within 5 seconds is given up, and its program goes on. Why: two Mindals on one data folder would take it from each other for ever. The socket keeps a second one from starting; this is for the case that it does not.
- The run id belongs to a program and not to a start of Mindal. Why: the hooks of an agent that went on must be accepted, and those of an earlier program in a restored session must not.
- After SIGTERM, SIGINT and SIGHUP the running programs go on, and sessions that have ended are restored as after a quit. Why: a signal is no answer to the quit question, and an ended session needs no process while Mindal is away.
- The restore test that killed the app now ends the programs too, as when the computer goes down. Why: after a kill of the app alone nothing is restored any more.
- On Windows a host closes every handle that it inherited besides its three pipes. Why: Electron's own output can be inherited there, and whoever reads the output of the app could wait for its end until the last session ended.
- Not done: a full-screen program that starts after the window became smaller has up to that many rows above its screen, to which the wheel scrolls. Why: xterm.js keeps the larger length for the alternate screen; it is so without a restart too.
- Not done: after a host dies, the window still shows the session's last output while `session read` gives only the last saved history, and after the next start the window has no more than that either. Why: beyond the task; a host that dies is rare, and its session says what happened.
- Not done: after a crash the window selects the first session and not the one that was open. Why: beyond the task; it is how every start works.
- A saved line that is not typed yet is in the note as one that waits, also the Claude line of a reopened session, and the Mindal that takes the session on types it. Why: when Mindal went before the shell's first prompt, the line was taken for one that runs, and was never typed.
- The note stops saying that a line waits before the line, or any other input at the prompt, is sent; a session that was taken on gets the line only while its shell has run nothing and is itself in the foreground. Why: a line lost in a crash can be typed by hand; one typed twice, or into a running program, can do harm.
- A process that is there and cannot be used is let alone by everything but the user's close, whether it is found so at the start or while Mindal runs, and `state.json` goes on to say what its session was. Why: its program may still work, and the next start that can use the process, or knows that it is gone, needs that.
- Closing a session that was given up after its connection was lost again and again ends its program. Why: it is what the text in the session says, and what a close does everywhere else.
- When the connection to a process is lost and looking for the process fails, the process counts as one that cannot be used. Why: a failed look says nothing about the program, which was ended before.
- The note of a closed session says `closed` besides `closing`, and the next start closes such a session if the state still has it. Why: after a quit the session comes back, after a close it must not.
- The state is saved at once when a workspace or session is made, closed or moved, with one write for all changes of one turn of the event loop. Why: killed within the 200 ms, Mindal brought back closed sessions and put new ones into the first workspace; closing many at once must not write for each.
- Taking on a session asks for no screen; only output that was dropped with nobody showing the session does. Why: every session paid for a full screen at each start, and nobody looked at it.
- A terminal in the window keeps the size of a screen it was given until that is parsed. Why: the screen's rows and the cursor's place fit only that size; a window that got smaller meanwhile showed empty rows and a second prompt.
- Not done: reading a file in `~/Documents` from a session that was left running, on macOS; it is a check by hand in the final report. Why: macOS asks the person at the computer for that permission, so no test can answer it.
- The quit question always stands on the window, which is shown for it. Why: on macOS a message box without a window stops the main process until it is answered (checked with a small Electron program), and with it the sessions, the `mindal` CLI and a shutdown of the system.
- A second quit while the question stands shows the window with it again. Why: the user may have lost it from sight, and a second question would say the same.
- For the quit question a job of a shell counts as running, in the background or stopped; for closing one session only the foreground counts, as before. Why: the plan asks for it, and a quit ends everything at once, out of sight.
- Helpers of a prompt (`gitstatusd`, `starship`, `oh-my-posh`) and an idle zsh on a terminal of its own (`zpty`) do not count. Why: with them every quit would ask, although nobody started a program.
- A command line that runs by its marks counts also when no process is found for it. Why: a loop of the shell itself is work that would be lost.
- On Windows `mindal-host --programs` tells what runs beside a shell: the processes of its console, and what they started in a hidden console of its own. Why: ConPTY knows no foreground, a list of all processes through PowerShell takes seconds, and a job of PowerShell is in another console. A program with a window, or without a console, goes on by itself and does not count.
- At a hangup on Windows the host now ends the jobs in hidden consoles too. Why: Stop must leave nothing of what the question counted.
- What runs in WSL cannot be told and always counts. Why: its processes are not in Windows' process list, and to ask once too often is better than to lose a program.
- Finding out what runs takes at most 3 seconds; a session without an answer counts as running, and the question then says "may". Why: one process that does not answer must not hold up a quit, nor be ended unasked.
- The question names three sessions and then "and N more", all four when there are four. Why: it stays readable with twenty, and "and 1 more" is no shorter than the name.
- After Stop every process gets the note `closing` before anything is saved. Why: when Mindal is killed in between, the next start would take the programs on, the opposite of the answer.
- Not done: a process that is still being looked for when Stop is answered (in the first 5 seconds after a start) gets that note only when it is found. Why: there is no connection to it before.
- The Claude line of a reopened session that was not typed yet is saved as the session's restore line at a quit that ends its process, when restore is on. Why: it was lost, and the session came back as an empty shell.
- Not done: a program whose parent has ended (`(command &)`) is neither counted nor ended. Why: nothing ties it to its session any more; it was so before.
- The test of the old quit question (`N sessions are running. Quit?`) is replaced by `quit.spec.ts`. Why: that question is gone.
- On Windows a process counts as a session's only when it was made after the one that started it, and is ended only when an open handle shows the creation time that it was found with; one whose time cannot be read is neither listed nor ended. Why: PIDs are used again and a dead parent's stays with its children, so a stranger's program could be taken for a session's.
- Not done: a test in which Windows really uses a PID again. Why: on the CI machine none of 40 PIDs came again in 19,000 new processes. The choice is tested over made-up process tables, the times and the opening with real processes.
- A host that does not react is ended only when it is the process that had its PID at a time when that was certainly the host's: when it answered, was started, or wrote its host file. Why: it may have ended just now, and its PID be another process's; without a proof the close fails and says so.
- Without a process table Mindal signals nothing by PID any more; only the host does, and only its own program. Why: the groups seen before may be others' by then.
- The quit question waits, within its 3 seconds, for processes whose session the saved state does not know, and names those left as sessions "not in the sidebar yet"; one that it did not name goes on after Stop. Why: nothing is ended unasked.
- What was started while the quit question stood is ended by Stop as before. Why: the answer holds for what runs in the sessions that it was asked for; a second question would come after the answer.
- A process that is still being ended when its session is reopened gets the note of the reopened session, `closing` without `closed`. Why: when Mindal was killed then, the next start closed the reopened session, and its Claude line was lost.
- Not done: the Claude line of a session that was closed and reopened before its process had answered (in the first seconds after a start) is not typed. Why: it was only in that process's note, which nobody had read.
- For an exec session whose command line does not begin with the program (`cd /tmp && node server.js`) the quit question asks the process table, with the same deadline; the close question still names the first word. Why: "cd" says nothing about what would be lost; the close question is unchanged by the plan.
- A kept report is a file of its own in the folder `hosts/<id>.reports/`, in place of one file for all. Why: reports that come at once need no lock, a full disk or a kill in the middle leaves no torn line, and a file goes when its report is applied.
- `mindal-host keep` takes only what a session's own program reports: `status set` for `MINDAL_SESSION_ID`, and `bar report`. For everything else, `bar set` and `bar clear` too, the shim goes on to the CLI, which ends with 4 as before. Why: those are commands of a user or an agent that expects an answer, and nobody makes them in a hook.
- Any exit code of `keep` besides 0 and 4 lets the CLI run, and any doubt whether Mindal is open counts as open. Why: a missing, broken or older `mindal-host` must not make a command fail that works without it.
- Every step of `keep` has a time limit; a hook's stdin that does not end is given up after half a second, a status line's after 2 seconds, which then is not kept. Why: a hook must end, and half a JSON says nothing.
- Of the environment only variables given by name are written, of the API key and token only whether they are set, and of the JSON on stdin only the fields that a report uses. Command lines of the parent processes are cut to the program, and to the script of a JavaScript runtime when it is an agent's. Why: the environment, prompts, tool outputs and command lines may hold secrets.
- A status that is like the one before it takes its place, of the bars of a Claude session the last one is kept, and at most 200 statuses and 20 bars of a session; the oldest go. Why: an agent reports `working` after every step, for as long as Mindal is closed. A message that was given before the 200 last statuses is lost.
- (Superseded below: the shims run `keep` in place of the CLI.) When Mindal goes between the check of `keep` and the request of the CLI, the CLI runs `keep` itself. Why: the report would be lost although the next start could show it.
- `keep` tells a Mindal that was opened while it wrote (`app.takeReports`), besides the second reading of the plan. Why: however late a hook writes, no file waits unseen until the start after.
- A kept report never changes a status, or a bar, that this Mindal was told itself; no times are compared. Why: whatever was kept was made before Mindal answered, and clocks jump.
- A report's file goes only when the session's host has the note with the result, so after a crash it may be applied again. Why: twice gives the same result, and the other order loses it.
- Kept reports go with their session: when it is closed, was being ended, or comes back without its process. Those of a process that cannot be used stay. Why: a report of a program that is gone says nothing about the shell that replaced it.
- The check for an agent inside another one uses the parent processes as they were at the report. Why: they are gone at the start. When `ps` failed, the report counts, as while Mindal is open.
- Not done: the reports of a background Claude session go to the sessions that show it at the start, not to those that showed it at the report. Why: who shows it can be told only by looking for `claude attach` below each session, which needs Mindal; one that has ended since would have been reset anyway, and one that was started since shows the session's present status.
- Not done: the Claude plan and the bar's template are read at the start, not at the report. Why: both are files that change rarely, and copies of Claude's files would hold account data.
- Not done: a limit window that only an earlier one of several kept bars had is missing until Claude reports it again. Why: only the last bar is kept.
- On Windows the `mindal.cmd` shim takes the paths of `mindal-host` and the data folder, `MINDAL_DATA_DIR` too, from its own place, and does each call and its exit codes in one line. Why: cmd.exe reads the file in the console's code page, which spoils other characters in a written path, and a session that outlived its Mindal finds the next one's pipe only through the data folder; cmd.exe reads the next line only after the program has ended, when the file may be another one.
- Not done: the paths of the app and of the CLI's script in `mindal.cmd` are still written ones, so in a user folder with other characters than the console's code page has, the CLI may not start. Why: it was so before; a kept report does not need them.
- Measured on macOS (Apple silicon, 150 runs each, old and new shim in turn): a whole `mindal status set` takes 62.8 ms instead of 60.3 (p90 64.0 instead of 61.6), `mindal bar report` 89.8 instead of 87.7 (p90 91.5 instead of 89.0). While Mindal is closed a hook takes 33 ms.
- The host test that takes screens in the middle of the output prints anew for each screen. Why: it waited for more output after the program may have printed everything, and failed once on Ubuntu.
- A connection that is reset before Mindal accepts it means that Mindal is not running, for every command of the CLI (exit 4 in place of 1). Why: Linux answers so when Mindal goes at that moment; nothing was sent yet, and the report was lost.
- The test of Stop waits for the first output of its program. Why: the program writes its PID before it prints, and was sometimes stopped in between.
- What a report does (`reports.ts`, `report-target.ts`, `hook-guard.ts`, `claude-plan.ts`, `bar-template-file.ts`, and the folders that the environment names) is in `src/core`, and the CLI imports it from there. Why: the start of the app applies kept reports, and must not depend on the CLI's socket client or on the module that edits Claude's settings.
- `mindal-host keep` reads the JSON of a report as it comes and holds only the fields that are used; the others are passed over unchecked. Why: one text cut in the middle of an emoji, or a deep value, in a field that nobody needs lost the whole report; and a hook's JSON may hold a tool's whole output (60 MB take 0.2 s and 3.5 MB of memory).
- A hook of a background Claude session whose JSON cannot be read is not kept, and `keep` ends with 4. Why: only its JSON says which session it is about; it was said to be kept and then went nowhere.
- A status line that is JSON but no object is not kept, and the CLI refuses it (exit 2). Why: it holds nothing that a bar could show.
- Of the script of a JavaScript runtime above a report only the end is written that says that it is an agent's (`claude`, `@openai/codex/bin/codex.js`). Why: what stands there may be code with a key in it (`node -e`), and nothing else is used.
- The Model notes which statuses and bars were changed since the start, where it changes them, and a kept report changes none of those; writing to a session, pressing a key in it and opening a blocked or done one count as well. Why: a late report brought back the `done` of the last turn after the next task was written; a new command cannot forget the rule. Opening a session with nothing to see does not count, nor does the reset of one whose `claude attach` ended. Why: neither says anything newer than the report.
- In `mindal.cmd` the arguments reach `mindal-host keep` through a variable with delayed expansion. Why: after an odd quote (`5" left`) cmd.exe took the redirection and the exit codes on that line for arguments, and only the CLI, which starts later and not in every folder, still kept the report; in a block a `)` would end it.
- Not done: arguments that cmd.exe takes apart itself, such as `&`, `|`, `<`, `>` or `^` after an odd quote. Why: it reads them as commands before the shim gets them, for every batch file.
- `mindal.cmd` asks for its own place in a subroutine. Why: outside one it is the current folder when the shim is found through PATH and its name is in quotes; the CLI then used another data folder.
- In `mindal.cmd` everything from the first program on is one block, and what differs between versions stands behind it on one line. Why: cmd.exe reads a batch file anew for each command, and the first start of an update replaces the file while a call waits; a block is read before it runs.
- (Superseded below: the shims run `keep` in place of the CLI.) The shims run `keep` once more after a report whose CLI failed. Why: on Windows the CLI is `Mindal.exe` as well, so the installer ends it together with the app, after `keep` had found Mindal open; on Linux the mounted image of an AppImage goes with the app.
- When the program that runs the CLI is gone, `keep` keeps a report although Mindal is open, and tells it. Why: a new version that starts has the socket before it has written its shims, and with an AppImage those of the version before name a mounted image that is gone; the reports of that moment were lost.
- Not done: other calls of the CLI that run at that moment, such as `mindal session wait`, are broken off by the Windows installer. Why: they need Mindal, which is closed then anyway.
- Without the app's program the shims end with 4 and say that Mindal is not running or has moved. Why: the mounted image of an AppImage is gone while Mindal is closed, and the shell's own 127 looks like a missing `mindal`.
- The copy of `mindal-host` that the shims named before a start stays until the next start. Why: a call of the old shim may still run and use it.
- Sessions and hosts do not get what the start of an AppImage adds to the environment: its variables, and its mounted folder in PATH, LD_LIBRARY_PATH and others. Why: the folder is gone when Mindal is closed, and a program that goes on must not depend on it.
- How the Windows installer closes the app (electron-builder 26.18): it ends every process whose program is in the installation folder, at once; without PowerShell it closes the windows of `Mindal.exe` first and ends it after a second. Nothing in Mindal is changed for it. Why: Mindal asks no question then, the hosts are in the data folder and have another name, and a session's state is with its host.
- Not done: a data folder whose path begins with the path of the installation folder is taken for a part of it by the installer, which then ends the hosts too. Why: it needs a data folder or an installation folder chosen that way; the default ones are apart.
- The licence notices are made at each build from `cargo metadata` and the texts in `host/licenses/`, and a missing one fails the build. Why: a new crate cannot come in without its notice, and no further tool is needed. The notices of Electron and the npm packages are a matter of their own.
- The update tests install a second build of the same sources with the next patch version (`npm run dist:next`), made only for them. Why: the version is compiled into `mindal-host`, so both builds have a host of their own, as two releases do.
- `mindal.cmd` ends in one place, with the code that it has noted. Why: `exit /b 4` before other commands of a block loses its code, and `cmd /c` ended with 0.
- A shim that cannot be replaced stays until the next start, and Mindal starts all the same. Why: Git Bash keeps the file open while a hook's `keep` runs, and Windows refuses to replace it; the old shim's copy of `mindal-host` stays as well, and the app is at the same place.
- Not done: on Windows, lines are missing from the history when a session with more output than its rows gets a higher window, as many as there are new rows: a session that was started by an agent and is then opened loses 15. Why: ConPTY paints its own screen over the lines that come back from the history; it was so before the hosts, and the screen of the host and the one of the window would have to grow in another way there, both the same.
- The shims run `mindal-host keep` in place of the CLI for a report, and it runs the CLI while Mindal is open; the second `keep` after a CLI that failed and the CLI's own call of `keep` are gone. Why: stdin can be read once, and the CLI that had read it may be ended together with Mindal: the report was lost, or kept as if the hook had given no JSON, and the next start set a wrong status. `mindal-host` in the data folder survives an installer. A file for every report would cost a disk write for each hook.
- `keep` passes stdin on to the CLI as it comes, and holds only the fields that a report uses. Why: the CLI starts as early as before, its time limits stay, and a hook's JSON may be long and hold secrets.
- A CLI that ends without a word, by a signal or with 4 did not make the report, and it is kept, also while Mindal is open, which is told. Why: the CLI always says why it refuses a report, the installer may end it a moment before the app, and a report that was made after all does no harm twice.
- The exit code of a CLI that ran under `keep` is given back plus 100. Why: every other code means that `keep` could not do it and the shim runs the CLI; after stdin is used up it must not run again.
- What the CLI prints is shown only when the report is not kept; its errors go through descriptor 3, on Windows through stderr or the shim's console. Why: a kept report must not say that Mindal is not running, and what the shell says of a broken `mindal-host` is of no use to anybody.
- A kept report is dropped only when the status, or the bar, was changed after the time at which it was made; the time of the last change is noted in ms. At the same time the report counts. Why: a report is also kept while Mindal is open and its program is gone (moved, deleted, replaced), and was dropped as soon as the session had one live status. A program makes its next report when the last one is there.
- A kept report from the time since this Mindal answers is as good as a live one: notifications, the session's own programs that this Mindal has started, and its time counts for the next one. Why: for whoever made it Mindal was open.
- For a kept report from before the start, or with a time that is still to come, any change since the start is newer, and such reports are applied in the order of their files. Why: the clock may have been set meanwhile.
- Measured on macOS (150 runs each, old and new shim in turn, other tests running beside): `mindal status set` takes 64.8 ms instead of 65.2 (p90 76.8 instead of 80.5), with `--hook` 125.2 instead of 125.6 (155.8 instead of 151.2), `mindal bar report` 126.3 instead of 126.9 (160.8 instead of 154.6): no difference beyond the noise. A hook's JSON of 60 MB takes 0.35 s instead of 0.2.
- Not done: when `mindal-host keep` itself is killed while its CLI runs, the shim runs the CLI once more, without the JSON. Why: from outside it looks like a `mindal-host` that cannot run, and nothing ends it in an update.
- The Release workflow runs for pull requests that change the shims, the copies of `mindal-host`, the kept reports, how sessions are started or `src/main/`. Why: only its update tests check them with real installers.
- Without a process table the host kills two process groups: the program's own, and the one in the foreground of its terminal when a living process of that group is in the program's session. Why: the program leads its group and session, only its descendants can be in that session, a group is in one session, and the program's number is not given away before the host has waited for it. The group's leader proves nothing: in a pipeline it may have ended, and then the job survived a close. The number that the terminal gives is not enough either: when all of the group have ended, it may be another group's.
- After a hangup the host does not wait for a program that has ended while its former foreground group still runs. Why: the program's number is the proof that the group is the session's. Otherwise a shell that ends at the hangup would leave the job that ignores it.
- Not done: without a process table jobs in other groups (in the background, or stopped) stay, and so does what is left when only the second `ps` fails and the host has waited for the program already. Why: nothing shows for certain whose they are.
- `HANGUP {kill}` needs no new protocol version. Why: a host of an earlier build ignores the field and hangs up as before.
- A call is answered when the save that it asked for is written, or has failed. Why: a session came back when Mindal was killed right after the answer to its close and the session's host, which also notes the close, did not answer in time at the next start.
- At a hangup on Windows the host asks for the session's programs again and again, until all that it knows have ended and there is no new one. Why: programs that a program started after the only list were never ended (44 of 60 in a test).
- After the close a program is known as one of the console by the number of the process that served it, which Windows keeps for each process (`ProcessConsoleHostProcess`). Why: a closed console can be asked for its processes no more, and one whose parent has ended is not found through the parents. This number is not documented; where the system gives none, the parents and their creation times are what is left.
- Not done: a job object for the programs of a session. Why: it would hold everything that they start, also an app opened with `start`, a server without a console and what Mindal lets go on today; a process can leave a job only when it asks for that at its start, and which of its processes should stay in it is known only later.
- `mindal-host --programs` waits up to half a second for a program that was made just now and is in no console yet. Why: it was missed by the quit question and by a close.
- A process that is older than the process serving the session's console counts as one in it only when the console lists it. Why: Windows keeps the number of the server for a process after its console is closed, and gives that number out again, so a program that outlived an earlier console could be taken for one of the session and ended.
- On Windows the host waits at its end for the process that serves its console, half a second, and then ends it. Why: that process works in the data folder, as the host does, and newer versions of Windows close a console without waiting for it; it could outlast the session, and nobody could remove the folder.
- A HANGUP without content is one without `kill`. Why: the protocol says so, and the host closed the connection instead.
- Tests ask about processes and end them only as the ones that they have noted, by their start, and let alone what they cannot identify. Why: a PID is given out again, and a test could end a program of the user. The time of the note itself is no proof on Windows: Node's clock may be a little behind the one that dates processes.
- Node 22.12 is the oldest version that the repository is built and tested with (`engines`). Why: Electron 45 asks for it, and the code uses what 20.19 does not have.
- A session whose connection was made again five times within 5 seconds and is lost once more is still given up, and only a new start of Mindal or a close goes on from there. Why: a host ends no connection of a client that reads, so what is left is another Mindal that takes the session over each time; going on would take it away from there without end. Another try from the session itself would need a way back out of its exited state for a case that the lock on the data folder already rules out.
- A process that an earlier Mindal left is ended when the state says that its session was closed (`closed`, `retiredIds`), whatever its note says; one whose session is in the list again by then is ended too, and the session starts anew. Only a session that the state does not know at all comes back. Why: a session that was closed while its process was still looked for came back when Mindal was killed before the process answered, and one that was reopened at that moment could not start.
- The history of a process with a closed session is kept before it is ended, for as long as the session can be reopened, with the 1 second that a close has for it. Why: after a kill of Mindal right after a close, a reopen brought the session back without its last output.
- While the process of a session is still looked for, or its connection is being made again, the questions before a close and a quit wait up to 3 seconds for it and then say that a program may be running. New Claude and Resume open a new session then, and a Claude session that was there counts as open. Why: "nobody can tell" was taken for "nothing runs": a session was closed without a question, and `claude` was typed into the program that ran there.
- `build-host.mjs` always names the Rust target, on macOS the one that the installed Rust is for. Why: with `CARGO_BUILD_TARGET` set, cargo built for another system into another folder, and an old `mindal-host` was taken or none was found.
- The notices of libghostty-vt include the one of the X11 colour names, from the `COPYING` of xorg's `rgb`. Why: its table of colour names is built in, and has its own licence.
- The update test takes the place of the first test of the Windows installer. Why: it runs the real app with two versions; from the old test it takes over that the installer ends a process of the app that has no window. `--updated` is tested no more: only an updater passes it, and Mindal has none.
- The tests of the system's shutdown emit the event that Electron emits then (`shutdown`, on Windows the window's `session-end`), while a program runs. Not done: a real sign-out or shutdown. Why: it would end the test itself.
- What ends a process as that of a closed session is that the state names this very process (`closedRuns`: a digest of the token in its host file), no longer that it has the ID of a closed session. One that the state does not name comes back as its session, also when the state is of a build that did not name any. Why: when a session was reopened and nothing could be saved after that, the state still called it closed, and the next start ended the program that ran in it. The host file can be read while the process does not answer, and a time would depend on the clock.
- A reopen of a session that the state calls closed, while a process of it that nobody closed is still looked for, waits for that process and gives the session that comes back with it; when the process cannot be used, the reopen fails and says so. Why: a new shell would need the place of a program that the user left running.
- Not done: a session that is closed while its process is still being started, and Mindal killed before the process has written its file, comes back. Why: nothing can name the process yet; its program has only just started, and nothing is lost.
- Not done: macOS's own `/bin/bash` (3.2) can crash right after its start, and the session then shows `[Session exited (code 133)]`. Why: it is a fault of that bash, which allocates memory in a signal handler; it was seen before there was a `mindal-host` too, three times in all.
