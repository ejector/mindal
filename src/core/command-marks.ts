// The command lines of a shell, as its marks tell them: OSC 133 (A: a prompt, C: a command line
// runs, D: it ended) and OSC 633 E (the line that the next C runs). `followMark` takes the marks as
// they come. `catchUp` takes the ones that a session's process kept for a Mindal that connects
// later, and tells what is new in them from what is known already. No I/O.
import type { Osc } from './session-backend';

/** What is known of a shell's command lines. Plain data: it can be kept as JSON. */
export interface CommandState {
  /** A command runs: a C came, and no D or A after it. A program's output can hold these marks too. */
  running: boolean;
  /** The running command was reported with its line. */
  hasLine: boolean;
  /** The shell itself has not ended its line: no D with the nonce came after the C. */
  open: boolean;
  /** The line that is open, if the shell told it. */
  line: string | null;
  /** The line of an OSC 633 E, until the C it belongs to (or the next A). */
  pendingLine: string | null;
}

/** What happened to the command lines (`SessionHostEvents`: `onCommandStart`, `onCommandEnd`, `onLineEnd`). */
export type CommandEvent =
  | { kind: 'start'; line: string | null }
  | { kind: 'end'; exitCode: number | null }
  | { kind: 'lineEnd'; exitCode: number | null };

export interface CommandChange {
  state: CommandState;
  /** In the order in which they happened. */
  events: CommandEvent[];
}

export const NO_COMMAND: Readonly<CommandState> = { running: false, hasLine: false, open: false, line: null, pendingLine: null };

/**
 * An OSC 633 E (`E;<line>;<nonce>`, as VS Code's shell integration sends it): the line unescaped
 * as VS Code does (`\\` → `\`, `\xNN` → that character) and the nonce (null when none follows the
 * line); null for another OSC 633 message.
 */
export function parseOsc633Line(data: string): { line: string; nonce: string | null } | null {
  if (!data.startsWith('E;')) return null;
  const [value = '', nonce] = data.slice(2).split(';', 2);
  const line = value.replace(/\\(\\|x([0-9a-f]{2}))/gi, (_match, op: string, hex?: string) => (hex ? String.fromCharCode(parseInt(hex, 16)) : op));
  return { line, nonce: nonce ?? null };
}

/** The exit code of an OSC 133 D (`D;<code>`), or null when it carries none. */
function commandEndCode(data: string): number | null {
  const code = data.split(';')[1];
  return code !== undefined && /^-?\d+$/.test(code) ? Number(code) : null;
}

/** The nonce of an OSC 133 D (`D;<code>;<nonce>`, as Mindal's scripts send it), or null. */
export function commandEndNonce(data: string): string | null {
  return data.split(';')[2] ?? null;
}

/** Which mark an OSC is (`A`, `B`, `C`, `D`), or null when it is no OSC 133. */
function markOf({ osc, data }: Osc): string | null {
  return osc === 133 ? data.split(';', 1)[0]! : null;
}

/** Whether an OSC says that a prompt starts (OSC 133 A). */
export const isPromptMark = (osc: Osc): boolean => markOf(osc) === 'A';

/** Whether these marks show that the shell has run a command line: one started (C), or the shell itself ended one. */
export const hasRunLine = (marks: readonly Osc[], nonce: string): boolean =>
  marks.some((osc) => markOf(osc) === 'C' || (markOf(osc) === 'D' && commandEndNonce(osc.data) === nonce));

/**
 * Takes the next OSC 133 or 633 of a shell with this nonce. A C starts a command line, a D or an A
 * ends it. The shell sends the line in an E with its nonce right before the C; an E without it was
 * printed by a program and is ignored. A C while a command runs starts nothing, unless it follows
 * such an E and the running command has no line yet: the user's own shell integration (iTerm2's,
 * Powerlevel10k's) may send its C first, from a hook that runs before Mindal's, and the shell's
 * line still wins then. A D with the nonce is the shell's own end of the line, also after a
 * program's mark ended the command earlier.
 */
export function followMark(known: CommandState, osc: Osc, nonce: string): CommandChange {
  const state = { ...known };
  const events: CommandEvent[] = [];
  if (osc.osc === 633) {
    const e = parseOsc633Line(osc.data);
    if (e !== null && e.nonce === nonce) state.pendingLine = e.line;
    return { state, events };
  }
  const mark = markOf(osc);
  if (mark === 'A' || mark === 'C') state.pendingLine = null;
  if (mark === 'C') {
    const line = known.pendingLine;
    if (!known.running || (line !== null && !known.hasLine)) {
      state.running = true;
      state.hasLine = line !== null;
      // A program's C (through `ssh`) says nothing about the line that is open.
      state.line = line ?? (known.open ? known.line : null);
      state.open = true;
      events.push({ kind: 'start', line });
    }
  } else if ((mark === 'D' || mark === 'A') && known.running) {
    state.running = state.hasLine = false;
    events.push({ kind: 'end', exitCode: mark === 'D' ? commandEndCode(osc.data) : null });
  }
  if (mark === 'D' && commandEndNonce(osc.data) === nonce) {
    state.open = false;
    state.line = null;
    events.push({ kind: 'lineEnd', exitCode: commandEndCode(osc.data) });
  }
  return { state, events };
}

/**
 * What happened since `known`, from the marks that the session's process kept: those since the last
 * prompt, and before them how the line before that prompt ended (`SessionFacts.marks`). Most
 * of them are known already when only the connection was lost; after a restart of Mindal `known` is
 * what the last one left behind. So the marks are not taken as new: they give the state of now, and
 * the events are what leads there from the known one. What came and went in between is not told.
 *
 * The same line that ended and was started again looks as if it had gone on: the marks need not say
 * whether the end in them is that of the known line or of the one before it. This is accepted. While
 * Mindal is away nobody can type, so only a line that was typed ahead can do that. While it is
 * connected (a RESYNC) anybody can, but only when more than 16 MiB of events waited for Mindal.
 */
export function catchUp(known: CommandState, marks: readonly Osc[], nonce: string): CommandChange {
  let now: CommandState = { ...NO_COMMAND };
  /** How the shell ended the last line that has ended, if the marks hold that. */
  let lineEnd: { exitCode: number | null } | null = null;
  /** The last mark that says whether a command runs. */
  let last: Osc | null = null;
  for (const osc of marks) {
    const next = followMark(now, osc, nonce);
    now = next.state;
    for (const event of next.events) if (event.kind === 'lineEnd') lineEnd = event;
    if (['A', 'C', 'D'].includes(markOf(osc) ?? '')) last = osc;
  }
  if (last === null) return { state: { ...known, pendingLine: now.pendingLine ?? known.pendingLine }, events: [] };

  const events: CommandEvent[] = [];
  const exitCode = markOf(last) === 'D' ? commandEndCode(last.data) : null;
  // With the end of the line before, the marks hold all of the present one. Without it the last
  // prompt may be one that a program printed, and they need not say anything about the line.
  const goesOn =
    known.open &&
    (lineEnd === null ? now.line === null || known.line === null || now.line === known.line : now.open && now.line === known.line);
  if (goesOn) {
    if (known.running && !now.running) events.push({ kind: 'end', exitCode });
    else if (now.running && (!known.running || (now.hasLine && !known.hasLine))) events.push({ kind: 'start', line: now.hasLine ? now.line : null });
    return { state: { ...now, open: true, line: now.line ?? known.line }, events };
  }
  if (known.open) {
    const ended = lineEnd?.exitCode ?? null;
    if (known.running) events.push({ kind: 'end', exitCode: ended });
    events.push({ kind: 'lineEnd', exitCode: ended });
  }
  if (now.open) {
    events.push({ kind: 'start', line: now.line });
    if (!now.running) events.push({ kind: 'end', exitCode });
  }
  return { state: now, events };
}
