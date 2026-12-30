// The command lines of a shell from its marks: taken as they come (`followMark`; the reports of a
// session are tested in session-host.test.ts), and made up for from the marks that a session's
// process kept (`catchUp`).
import { describe, expect, it } from 'vitest';
import { catchUp, commandEndNonce, followMark, NO_COMMAND, parseOsc633Line, type CommandEvent, type CommandState } from '../../src/core/command-marks';
import type { Osc } from '../../src/core/session-backend';
import { keepMark } from '../fake-backend';

const NONCE = 'secret';
const mark = (data: string): Osc => ({ osc: 133, data });
const [A, B, C] = [mark('A'), mark('B'), mark('C')];
const line = (text: string): Osc => ({ osc: 633, data: `E;${text};${NONCE}` });
/** The shell's own end of its line. */
const end = (code: number): Osc => mark(`D;${code};${NONCE}`);
const run = (text: string): Osc[] => [line(text), C];

/** What a Mindal knows that saw all of these. */
const known = (oscs: readonly Osc[]): CommandState => oscs.reduce((state, osc) => followMark(state, osc, NONCE).state, { ...NO_COMMAND } as CommandState);
/** What the process of the session keeps of them. */
const kept = (oscs: readonly Osc[]): Osc[] => oscs.reduce<Osc[]>(keepMark, []);
/** What is told to a Mindal that saw `before` and was away during `meanwhile`. */
const missed = (before: Osc[], meanwhile: Osc[]): CommandEvent[] => catchUp(known(before), kept([...before, ...meanwhile]), NONCE).events;

/** A shell from its start: lines with and without a text, one through `ssh`, whose shell sends marks of its own, and a prompt that is drawn again. */
const SHELL: Osc[] = [
  ...[A, B, ...run('make'), end(2), A, B, ...run('ls'), end(0), A, B, A, B, C, end(0), A, B],
  ...[...run('ssh host'), A, B, C, mark('D;1'), A, B, C, mark('D'), end(255), A, B, ...run('claude'), end(0), A, B],
];

describe('the parts of the marks', () => {
  it("parseOsc633Line unescapes VS Code's escapes and gives the nonce", () => {
    expect(parseOsc633Line('E;a\\\\b\\x3bc\\x0ad\\x1B')).toEqual({ line: 'a\\b;c\nd\x1b', nonce: null });
    expect(parseOsc633Line('E;')).toEqual({ line: '', nonce: null });
    expect(parseOsc633Line('E;x;nonce')).toEqual({ line: 'x', nonce: 'nonce' });
    expect(parseOsc633Line('E;x;')).toEqual({ line: 'x', nonce: '' });
    expect(parseOsc633Line('A')).toBeNull();
    expect(parseOsc633Line('P;Cwd=/x')).toBeNull();
  });

  it('commandEndNonce gives the nonce of an OSC 133 D', () => {
    expect(commandEndNonce('D;0;abc')).toBe('abc');
    expect(commandEndNonce('D;0')).toBeNull();
  });
});

describe('catchUp', () => {
  it('tells nothing to a Mindal that knows everything, wherever the connection was lost', () => {
    for (let at = 0; at <= SHELL.length; at++) {
      const seen = SHELL.slice(0, at);
      expect(catchUp(known(seen), kept(seen), NONCE), `after ${at} marks`).toEqual({ state: known(seen), events: [] });
    }
  });

  it('tells a line that ended, one that started, and one after another', () => {
    const prompt = [A, B];
    expect(missed([...prompt, ...run('make')], [end(2), A, B])).toEqual([{ kind: 'end', exitCode: 2 }, { kind: 'lineEnd', exitCode: 2 }]);
    // Before its prompt is there again, too.
    expect(missed([...prompt, ...run('make')], [end(2)])).toEqual([{ kind: 'end', exitCode: 2 }, { kind: 'lineEnd', exitCode: 2 }]);
    expect(missed(prompt, run('make'))).toEqual([{ kind: 'start', line: 'make' }]);
    expect(missed([...prompt, line('make')], [C])).toEqual([{ kind: 'start', line: 'make' }]);
    expect(missed([...prompt, ...run('make')], [end(0), ...prompt, ...run('ls')])).toEqual([
      { kind: 'end', exitCode: 0 },
      { kind: 'lineEnd', exitCode: 0 },
      { kind: 'start', line: 'ls' },
    ]);
    // Without a text there is no line to compare: the end before it tells that it is another one.
    expect(missed([...prompt, ...run('make')], [end(0), ...prompt, C]).at(-1)).toEqual({ kind: 'start', line: null });
    // The user's own integration sends its C first; the line follows.
    expect(missed([...prompt, C], run('make'))).toEqual([{ kind: 'start', line: 'make' }]);
  });

  it('keeps the line of a program that prints marks itself', () => {
    const ssh = [A, B, ...run('ssh host')];
    expect(missed(ssh, [A, B])).toEqual([{ kind: 'end', exitCode: null }]);
    expect(missed([...ssh, A, B], [C])).toEqual([{ kind: 'start', line: null }]);
    expect(missed([...ssh, A, B, C], [mark('D;1')])).toEqual([{ kind: 'end', exitCode: 1 }]);
    expect(catchUp(known(ssh), kept([...ssh, A, B, C]), NONCE).state).toMatchObject({ running: true, open: true, line: 'ssh host' });
    // Its end is told although the program's prompt ended the command before.
    expect(missed([...ssh, A, B], [end(255), A, B])).toEqual([{ kind: 'lineEnd', exitCode: 255 }]);
  });

  it('starts from what an earlier Mindal left as JSON, or from nothing', () => {
    const left = JSON.parse(JSON.stringify(known([A, B, ...run('claude')]))) as CommandState;
    const running = kept([A, B, ...run('claude')]);
    expect(catchUp(left, running, NONCE).events).toEqual([]);
    expect(catchUp(left, kept([...running, end(1), A, B]), NONCE).events).toEqual([{ kind: 'end', exitCode: 1 }, { kind: 'lineEnd', exitCode: 1 }]);
    // Nothing was left: what runs now is new, what ended is over.
    expect(catchUp(NO_COMMAND, kept([A, B, ...run('make'), end(2), A, B, ...run('claude')]), NONCE).events).toEqual([{ kind: 'start', line: 'claude' }]);
    expect(catchUp(NO_COMMAND, [end(2), A, B], NONCE).events).toEqual([]);
    expect(catchUp(left, [], NONCE)).toEqual({ state: left, events: [] });
  });

  it('sees the end of a line behind a second prompt, or behind the marks of another shell integration', () => {
    const ended = [{ kind: 'end', exitCode: 0 }, { kind: 'lineEnd', exitCode: 0 }];
    expect(missed([A, B, ...run('make')], [end(0), A, B, A, B])).toEqual(ended);
    expect(missed([A, B, ...run('make')], [end(0), A, mark('D;0'), A, B])).toEqual(ended);
  });

  it('goes on from there as if it had seen everything', () => {
    // But for a line whose start is hidden: `ssh` was started meanwhile and has shown a prompt.
    const ssh = SHELL.findIndex((osc) => osc.data.includes('ssh'));
    const sshEnd = SHELL.findIndex((osc) => osc.data === end(255).data);
    for (let from = 0; from <= SHELL.length; from++) {
      for (let to = from; to <= SHELL.length; to++) {
        if (from < ssh + 2 && to > ssh + 2 && to <= sshEnd) continue;
        const { state } = catchUp(known(SHELL.slice(0, from)), kept(SHELL.slice(0, to)), NONCE);
        expect({ from, to, ...state }).toEqual({ from, to, ...known(SHELL.slice(0, to)) });
      }
    }
  });
});
