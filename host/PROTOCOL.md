# The protocol of `mindal-host`, version 1

One `mindal-host` holds one session: its program in a pseudo terminal and its screen. Mindal starts
it, talks to it over a socket, may go, and comes back later, also in another version. This file is
what the two agree on; `src/protocol.rs` holds the frames. It also says which rules the host keeps,
because an old host may live beside a newer Mindal.

## Start

`mindal-host <data folder> <session id>`, started detached. The ID has only letters, digits, `_`
and `-`. The request is one JSON object on stdin, up to its end:

| Field | |
| --- | --- |
| `program` | the file to run (a name is looked up in the PATH of `env`); missing or null: no program, the session only shows its text |
| `args` | a list; on Windows also a string, which is the rest of the command line as it is |
| `cwd`, `env` | its folder and its whole environment, nothing is inherited. The host sets `MINDAL_APP_PID` to its own PID and, except on Windows, `PWD` |
| `cols`, `rows` | the size, 1 to 4096 each (a value outside is brought inside) |
| `text` | shown before the program starts: a restored history, a notice. On Windows it makes ConPTY go on at the cursor instead of clearing the screen |
| `theme` | the colours for the answers to colour queries: `{foreground, background, cursor, ansi: [16]}`, each `#rrggbb`; one that is missing or wrong is that of the theme `dark` |
| `note` | the first NOTE, any JSON |
| `runId`, `nonce` | given back in HELLO |
| `token` | the token of the host file, a new random one for each host: the starter can name the host before it has a file. Missing: the host makes one |

Texts must be well-formed Unicode. When the host has read the request, it prints a space on stdout;
if that fails, its starter is gone, and it ends without a program and without a file. When it
listens, it writes the host file and prints its content on stdout, up to the end of the line; then
it closes stdin, stdout and stderr. When it cannot start, it
prints the reason on stderr and ends with 1 (2 for wrong arguments), and no program was started.

The host file is `<data folder>/hosts/<session id>.json` (mode 0600, the folder 0700):
`{protocol, version, pid, socket, token}`. `socket` is a Unix socket beside it (0600), one in
`/tmp/mindal-<uid>/` (0700) when that path is over 100 bytes, or a named pipe that only the user can
open. Every host has a new name for it. The host removes both at its end.

## Frames

A frame is a type (u8), the length of the payload (u32, little-endian) and the payload. A payload is
JSON unless the tables say bytes. Both sides ignore types and JSON fields that they do not know. A
frame of a known type with a payload that makes no sense ends the connection, and so does one to the
host with over 64 MiB; an answer of the host may be longer.

The first frame is HELLO with the token, with a payload of at most 4 KiB, also in later versions.
When it is not whole within 5 seconds, too long or wrong, the connection is closed without an answer.

There is one client: a new one with the token takes the place of the old one, whose connection is
closed. A client may write its last frames and go at once, without waiting for anything: the host
does all that has arrived, up to the last whole frame, also when it cannot write to that client any
more, when it closes the connection because the client stopped reading, and when a new client comes.
The new one gets its HELLO after that. Nothing is read after a frame that makes no sense. New is the
one that connected later: a connection without a HELLO is closed when a client comes after it.

### To the host

| Type | | Payload |
| --- | --- | --- |
| 1 | HELLO | `{protocol, token}`; the host answers whatever `protocol` says |
| 2 | INPUT | bytes for the program |
| 3 | RESIZE | `{cols, rows}` |
| 4 | THEME | as `theme` above |
| 5 | NOTE | any JSON up to 256 KiB, kept in place of the last one (a longer one is not kept) |
| 6 | WATCH | `{on}`: whether OUTPUT is sent |
| 7 | SCREEN | `{id}` |
| 8 | HISTORY | `{id}` |
| 9 | TEXT | `{id, lines?}`: only the last `lines` lines |
| 10 | PRINT | `{text}`: Mindal's own text, shown as if the program had printed it; queries in it are not answered |
| 11 | SYNC | `{id}` |
| 12 | HANGUP | nothing (an empty payload is as good as `{}`) or `{kill}`: closes the pseudo terminal. macOS and Linux send the program SIGHUP, and one that ignores it goes on without a terminal, unless `kill` is true: then the program's process group and the one in the foreground of its terminal, also when the first program of that has ended, get SIGKILL first, also when the terminal was closed before. On Windows, with or without `kill`, the processes of its console are told to end, and ended after 2 seconds, with those that they start meanwhile. EXIT follows when the program is gone |
| 13 | END | ends the host, with a HANGUP before it if the program still runs (or after the one that is under way). No answer: the connection closes |

### From the host

| Type | | Payload |
| --- | --- | --- |
| 64 | HELLO | see below |
| 65 | OUTPUT | bytes the program printed, or a PRINT; only while watched |
| 66 | OSC | `{osc, data}`: an OSC 0, 2, 7, 133 or 633, as it is |
| 67 | MODES | `{bracketedPaste, applicationCursor}`, when one changed |
| 68 | DIRTY | the history is not saved as it is now: something was shown since the last HISTORY answer, or since the host wrote the history itself. Sent once until the next HISTORY answer; a new client gets it right after HELLO |
| 69 | SCREEN | bytes: id (u32), columns (u16), rows (u16), then what brings an empty xterm.js of that size to this screen |
| 70 | HISTORY | bytes: id (u32), then the normal screen without modes, as `history/<session id>.snap` holds it |
| 71 | TEXT | bytes: id (u32), then the text of the active screen, wrapped lines whole, without spaces at the ends of lines and empty lines at the end |
| 72 | SYNC | bytes: id (u32) |
| 73 | RESYNC | output was dropped; none comes until the next SCREEN answer. `{title, folder, marks, modes}` as in HELLO: OSC and MODES were dropped too, and this is how things are now. `{}`: none of them was |
| 74 | EXIT | `{code, signal}`: the program ended; no more output of it comes. When a signal ended it, `code` is 0 and `signal` its number, else null |
| 75 | FAILED | `{reason}`: the program could not be started. The host goes on without one |
| 76 | ERROR | `{id, reason}`: in place of an answer that could not be given |

HELLO: `{protocol, version, pid, programPid, cols, rows, exit, failed, title, folder, marks, modes,
note, runId, nonce, watching}`.

- `programPid`: null without a program. `exit`: the content of EXIT, null before it. `failed`: the
  reason of FAILED, or null.
- `title`: the last OSC 0 or 2 as `{osc, data}`; `folder`: the data of the last OSC 7; `marks`: the
  OSC 133 and 633 since the last prompt began (a list of `{osc, data}`; before them the OSC 133 D
  that came since the OSC 133 C before that prompt; the last 64 of them, up to 1 MiB). `modes`: the
  content of MODES.
- `watching`: whether OUTPUT is on already. It is for the first client that comes within 10 seconds
  of the start: it gets everything since the start, as if it had been connected all the time, and
  its HELLO says how things were then. A later one gets a HELLO with how things are now.

## Order

All frames come in the order in which things happened. An OSC or MODES comes right after the output
that ends with its cause (with only the ESC of an ending `ESC \`), the output after it follows. An
answer holds everything that the host had read from the program when it took the question, so what
OUTPUT brings after a SCREEN answer continues exactly that screen: send WATCH before SCREEN.

OUTPUT may be collected for a moment, so nobody may rely on it coming at once. This host sends the
first output after a quiet moment at once, and what follows it within 4 ms; what comes then goes out
16 ms after the last one, or sooner when more than 64 KiB wait. No other frame waits, and the output
before it goes out with it. For 0.1 seconds after an INPUT or a RESIZE nothing is collected. A later
host may have other times.

EXIT comes after the last output: when nobody has the terminal open any more, or nothing came for
0.2 seconds (2 seconds at most).

## Limits

- A slow client never slows the program. When more than 4 MiB of OUTPUT wait for it, they are
  dropped and RESYNC is sent. When more than 16 MiB of OSC, MODES and RESYNC wait (each frame counts
  as 64 bytes more than it has), they are dropped with the OUTPUT, and a RESYNC says how things are
  now. Answers and the other frames are never dropped.
- A client that reads keeps its connection. One that has taken nothing at all for 5 seconds when the
  16 MiB are reached has stopped reading: its connection is closed.
- Input that the program does not read waits; over 64 MiB it is lost, answers to queries over 1 MiB.
- 10,000 lines of history.

## Without a client

The host goes on, and stays when its program has ended, until a client sends END. When output came,
it writes `history/<session id>.snap` every 30 seconds; when that fails, it tries again later. While
a client is connected only the client writes that file.
SIGTERM and SIGINT write it once more, if no client is there, and end the host; SIGHUP does nothing.

## `mindal-host keep`

`mindal-host keep <data folder> <arguments of the CLI>` holds no session: the `mindal` shims run it
in place of the CLI for `status set` and `bar report` inside a session, so that a report made while Mindal
is closed waits for its next start. While Mindal is open, or nobody can tell in time whether it is, it runs the CLI, whose program and script the shim
names (`MINDAL_RUNTIME`, `MINDAL_SCRIPT`), and passes stdin on to it as it comes: an installer may end the
CLI together with Mindal after it has read a hook's JSON, which is then still here. The report is kept after
all when the CLI

- ends without a word, or a signal ends it: somebody else ended it;
- ends with 4: Mindal went before it took the report (`MINDAL_UNDER_KEEP`, which `keep` sets, makes the CLI end so also when the connection broke off);
- fails in another way, and Mindal is closed or the CLI's program is gone by then.

It ends with

| Code | |
| --- | --- |
| 0 | the CLI made the report, or it is kept |
| 4 | Mindal is closed and the report cannot be kept: the session's host is gone, the folder cannot be written, a status line's stdin did not end, a hook of a background Claude session gave no JSON |
| 100 + n | the CLI ran and refused the report with the exit code n (1 to 9; 1 for others): it must not run again |
| any other | this is no report of the session itself (`MINDAL_SESSION_ID`): the shim is to run the CLI. Stdin is unread, unless Mindal is closed and a status line's stdin held no JSON object: the CLI says so |

It prints only what the CLI printed, when the report is not kept: errors to descriptor 3, so that the shim can hide what the
shell says of a program that was killed or cannot run, or to stderr when there is none, as on Windows.

Mindal is open when something listens at `MINDAL_SOCKET` or at the address in `<data folder>/socket-path`;
an error that does not say the opposite counts as open. When the program that runs the CLI
is not there, a report is kept although Mindal is open, and Mindal is told
(`app.takeReports`): while a new version starts, the shim still names the program of the one before. Every step but the CLI has a time limit: 2 seconds to find
that out, 5 to keep the report
(half a second for a hook's stdin, 2 for
the status line's). A hook whose JSON does not come is kept without it, unless it is of a background session:
only the JSON says which one.

A report is one file, `<data folder>/hosts/<session id>.reports/<number>-<status|bar>-<pid>.json` (0600, the
folder 0700), written beside its place and renamed. The numbers give the order. A hook or bar report
with `CLAUDE_JOB_DIR` belongs to a background Claude session, whichever session its environment names, and goes to
`background.reports`. The file holds `{kind, session, at, state, msg, hook, input, env, cwd, parents}`:

- `at`: when the call began, in ms since 1970; `input`: of the JSON on stdin only the fields that a report uses (`HOOK_FIELDS`, `BAR_FIELDS` in `src/keep.rs`).
  The JSON is read as it comes, at most 64 MiB, and the other fields are not held in memory. What `JSON.parse` takes in them (half a surrogate
  pair, any depth) does no harm.
- `env`: only the variables named there. Of `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN` it says `set` when they are, never the value.
- `parents`: `{start, processes: [{pid, ppid, command, args}]}`, the processes above the shim up to the child of `MINDAL_APP_PID`, as `ps`
  shows them, without their arguments. Of the script of a JavaScript runtime only the end is kept that
  says that it is an agent's (`node claude`, `node @openai/codex/bin/codex.js`). Null on Windows, for a plain
  `status set`, and when `ps` failed.

A status like the one before it takes its place, a bar those of the same Claude session. At most 200
statuses and 20 bars are kept in a folder; the oldest go. When Mindal is open once the report is written, it is told
(`app.takeReports {name}` on its API socket, for at most a second).

## Changes

New frame types and fields need no new number, as long as the other side may ignore them. A change
that needs more raises the number, and Mindal keeps speaking every number since 1: the host's HELLO
and its file say which one it speaks. A Mindal that does not know that number leaves the host alone.
`check/protocol-<number>.json` holds a conversation in each number, recorded with
`check/record-protocol.mjs`; it never changes, and a test holds Mindal's client against it.
