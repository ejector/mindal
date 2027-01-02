// The Program Status Protocol (OSC 7501): reading reports, and what the states Claude Code, Codex
// and Kiro CLI state mean for a session's status.
import { describe, expect, it } from 'vitest';
import {
  parseProgramStatus,
  PROGRAM_STATUS_REPLY,
  ProgramStatus,
  type Effect,
  type ProgramEnds,
  type ProgramReport,
} from '../../src/core/program-status';

const SETTLE: Effect = { settle: true };
const set = (state: 'idle' | 'working' | 'blocked' | 'done' | 'error'): Effect => ({ set: state });

function parsed(data: string): ProgramReport {
  const report = parseProgramStatus(data);
  if (report === null || report === 'query') throw new Error(`not a report: ${data}`);
  return report;
}

/** A session whose program states `state=<state>:app=<app><rest>`. */
function session(app = 'claude-code', ends: ProgramEnds = 'line') {
  const status = new ProgramStatus();
  /** Reports as the program writes them (after `7501;`), each with its effect. */
  const raw = (data: string): Effect => status.report(parsed(data), ends);
  /** `working`, `blocked:id=a`, `clear` … with the app added. */
  const states = (...reports: string[]): Effect[] => reports.map((r) => raw(r.startsWith('clear') ? `state=${r}` : `state=${r}:app=${app}`));
  return { status, raw, states };
}

describe('parseProgramStatus', () => {
  it.each(['idle', 'working', 'done', 'blocked', 'error', 'clear'])('reads state=%s', (state) => {
    expect(parseProgramStatus(`state=${state}`)).toEqual({ state, id: '', app: null });
  });

  it('reads the app and the id, and ignores what it does not use', () => {
    expect(parseProgramStatus('state=blocked:kind=question:app=make:id=build/test:progress=40:msg=T3Zlcg==')).toEqual({
      state: 'blocked',
      id: 'build/test',
      app: 'make',
    });
  });

  it('trims whitespace around keys and values', () => {
    expect(parseProgramStatus(' state = working : app\t= codex : id = a/b ')).toEqual({ state: 'working', id: 'a/b', app: 'codex' });
  });

  it('ignores unknown keys, and the last of a repeated key wins', () => {
    expect(parseProgramStatus('state=idle:color=red:app=make:state=done:app=codex')).toEqual({ state: 'done', id: '', app: 'codex' });
    expect(parseProgramStatus('state=idle:state=later')).toBeNull();
  });

  it('skips malformed pairs', () => {
    const report = { state: 'working', id: '', app: 'codex' };
    for (const pair of ['', 'state', '=idle', 'State=idle', 'st4te=idle', 'state=', 'state=id le', 'app=co;dex', 'msg=é'])
      expect(parseProgramStatus(`state=working:app=codex:${pair}`), pair).toEqual(report);
  });

  it('ignores a report without a known state', () => {
    for (const data of ['', 'app=codex', 'state=paused', 'state=Working', 'working']) expect(parseProgramStatus(data), data).toBeNull();
  });

  it('takes a bad app as none', () => {
    expect(parsed(`state=idle:app=${'a'.repeat(32)}`).app).toBe('a'.repeat(32));
    expect(parsed(`state=idle:app=${'a'.repeat(33)}`).app).toBeNull();
    expect(parsed('state=idle:app=a/b').app).toBeNull();
  });

  it('ignores a report with a bad id', () => {
    const segment = 'x'.repeat(32);
    const longest = `${segment}/${segment}/${segment}/${'x'.repeat(29)}`;
    expect(longest).toHaveLength(128);
    for (const id of ['a', 'startup/trust', '1/2/3/4/5/6/7/8', segment, longest]) expect(parsed(`state=clear:id=${id}`).id, id).toBe(id);
    for (const id of ['', '/', 'a/', '/a', 'a//b', '1/2/3/4/5/6/7/8/9', `${segment}x`, `${longest}x`, 'a b', 'é'])
      expect(parseProgramStatus(`state=clear:id=${id}`), id).toBeNull();
    expect(parseProgramStatus('state=clear:id=a b:id=c')).toBeNull();
  });

  it('ignores a sequence over 4096 characters', () => {
    const start = 'state=idle:msg=';
    expect(parseProgramStatus(start + 'a'.repeat(4096 - start.length))).not.toBeNull();
    expect(parseProgramStatus(start + 'a'.repeat(4097 - start.length))).toBeNull();
  });

  it('tells the query from its answer', () => {
    expect(parseProgramStatus('?')).toBe('query');
    expect(parseProgramStatus(' ? ')).toBe('query');
    expect(PROGRAM_STATUS_REPLY).toBe('\x1b]7501;?:states=idle,working,done,blocked,error:kinds=permission,question,auth\x1b\\');
    // An answer the terminal's echo prints again must not be answered.
    expect(parseProgramStatus(PROGRAM_STATUS_REPLY.slice('\x1b]7501;'.length, -2))).toBeNull();
  });
});

describe('ProgramStatus: records', () => {
  it('ignores other programs', () => {
    const { status, raw, states } = session();
    expect(raw('state=working:app=make')).toBeNull();
    expect(raw('state=blocked')).toBeNull();
    expect(raw('state=blocked:id=a')).toBeNull();
    expect(status.lineEnded('ended')).toBeNull();
    states('working');
    expect(raw('state=done:app=make')).toBeNull();
    expect(raw('state=done')).toBeNull();
    expect(raw('state=clear:app=make')).toBeNull();
    expect(states('idle')).toEqual([set('idle')]);
  });

  it("a child without an app takes its nearest ancestor's", () => {
    const { raw } = session();
    raw('state=working:app=codex:id=a');
    expect(raw('state=blocked:id=ab')).toBeNull();
    expect(raw('state=blocked:id=a/b/c')).toEqual(set('blocked'));
    const root = session();
    root.states('working');
    expect(root.raw('state=blocked:id=a/b')).toEqual(set('blocked'));
  });

  it('any blocked record wins, then the root, then a working child', () => {
    const { states } = session();
    expect(states('working:id=a', 'idle', 'working:id=b', 'blocked:id=b')).toEqual([set('working'), set('idle'), null, set('blocked')]);
    // The child goes on: back to the root's `idle`, which ends the question.
    expect(states('working:id=b')).toEqual([set('idle')]);
  });

  it('children alone state only `working` and `blocked`', () => {
    const { states } = session();
    expect(states('done:id=a', 'idle:id=b', 'error:id=c')).toEqual([null, null, null]);
    expect(states('working:id=a', 'done:id=a')).toEqual([set('working'), null]);
  });

  it('a clear with an id removes that record and its children only', () => {
    const { states } = session();
    states('working', 'blocked:id=a/b', 'blocked:id=ab');
    expect(states('clear:id=a')).toEqual([null]);
    expect(states('clear:id=none')).toEqual([null]);
    expect(states('clear:id=ab')).toEqual([set('working')]);
  });

  it('a clear without an id removes every record', () => {
    const { status, states } = session();
    states('working', 'blocked:id=a/b', 'working:id=c');
    expect(states('clear')).toEqual([set('idle')]);
    expect(status.hook('done')).toBe(true);
    expect(states('clear')).toEqual([null]);
  });

  it('keeps 64 records: the least recently updated goes', () => {
    const { states } = session();
    states('blocked:id=first', 'blocked:id=second');
    for (let i = 0; i < 62; i++) states(`idle:id=r${i}`);
    states('blocked:id=first');
    // The 65th record: `second` goes, `first` was updated since.
    expect(states('idle:id=x')).toEqual([null]);
    expect(states('clear:id=first')).toEqual([SETTLE]);
  });
});

describe('ProgramStatus: turns', () => {
  it('becomes `working`: set from any turn', () => {
    expect(session().states('working', 'working')).toEqual([set('working'), null]);
    expect(session().states('idle', 'working')).toEqual([null, set('working')]);
    expect(session().states('blocked', 'working')).toEqual([set('blocked'), set('working')]);
    expect(session().states('blocked', 'clear', 'working')).toEqual([set('blocked'), SETTLE, set('working')]);
  });

  it('becomes `blocked`, or is `blocked` again for the next prompt of a queue', () => {
    const { states } = session();
    expect(states('working', 'blocked', 'blocked', 'working:id=a', 'blocked')).toEqual([
      set('working'),
      set('blocked'),
      set('blocked'),
      null,
      set('blocked'),
    ]);
    // The turn is still running, so its end is seen, also by a clear.
    expect(states('clear')).toEqual([set('idle')]);
  });

  it.each(['idle', 'done', 'error'] as const)('becomes `%s` in a running turn or at a question', (state) => {
    expect(session().states('working', state)).toEqual([set('working'), set(state)]);
    expect(session().states('blocked', state)).toEqual([set('blocked'), set(state)]);
    expect(session().states('working', 'blocked', state)).toEqual([set('working'), set('blocked'), set(state)]);
  });

  it.each(['idle', 'done', 'error'])('becomes `%s` after a question that was cleared: settles', (state) => {
    expect(session().states('blocked', 'clear', state)).toEqual([set('blocked'), SETTLE, SETTLE]);
  });

  it('without a turn, `idle` settles only a stated result, and a result is an old one', () => {
    expect(session().states('idle')).toEqual([null]);
    expect(session().states('done', 'idle')).toEqual([null, SETTLE]);
    expect(session().states('error', 'done', 'idle')).toEqual([null, null, SETTLE]);
    expect(session().states('working', 'done', 'idle', 'idle')).toEqual([set('working'), set('done'), SETTLE, null]);
  });

  it("Claude Code's clear ends a running turn and leaves a question", () => {
    for (const ends of ['line', 'exec', 'unknown'] as const) {
      const running = session('claude-code', ends);
      expect(running.states('working', 'clear')).toEqual([set('working'), set('idle')]);
      expect(running.status.lineEnded('ended')).toBeNull();
      const question = session('claude-code', ends);
      expect(question.states('blocked', 'clear')).toEqual([set('blocked'), SETTLE]);
      expect(question.status.lineEnded('ended')).toEqual(set('idle'));
    }
  });

  it("Codex's clear leaves the status to the next statement or the end, where the end is seen", () => {
    for (const ends of ['line', 'exec'] as const) {
      const running = session('codex', ends);
      expect(running.states('working', 'clear')).toEqual([set('working'), null]);
      expect(running.status.lineEnded('ended')).toEqual(set('idle'));
      const question = session('codex', ends);
      expect(question.states('blocked', 'clear')).toEqual([set('blocked'), null]);
      expect(question.states('idle')).toEqual([SETTLE]);
    }
  });

  it("Codex's clear counts as the end where the end is not seen", () => {
    const running = session('codex', 'unknown');
    expect(running.states('working', 'clear')).toEqual([set('working'), set('idle')]);
    expect(running.status.exited()).toBeNull();
    const question = session('codex', 'unknown');
    expect(question.states('blocked', 'clear')).toEqual([set('blocked'), SETTLE]);
    expect(question.status.exited()).toEqual(set('idle'));
  });

  it("Kiro's clear ends the turn at once, also where the end is seen", () => {
    for (const ends of ['line', 'exec', 'unknown'] as const) {
      const { status, states } = session('kiro-cli', ends);
      expect(states('working', 'clear')).toEqual([set('working'), set('idle')]);
      expect(status.lineEnded('ended')).toBeNull();
      expect(states('working', 'blocked', 'clear')).toEqual([set('working'), set('blocked'), set('idle')]);
      expect(status.exited()).toBeNull();
    }
  });

  it('a clear without a turn changes nothing', () => {
    expect(session().states('idle', 'clear')).toEqual([null, null]);
    expect(session().states('working', 'done', 'clear')).toEqual([set('working'), set('done'), null]);
  });
});

describe('ProgramStatus: hooks', () => {
  it('apply while nothing is stated', () => {
    const { status, states } = session();
    for (const state of ['working', 'blocked', 'done', 'error', 'idle'] as const) expect(status.hook(state), state).toBe(true);
    // A turn only hooks told of is not a stated one.
    status.hook('working');
    expect(status.lineEnded('ended')).toBeNull();
    states('working', 'clear');
    expect(status.hook('done')).toBe(true);
  });

  it.each([
    ['working', ['working', 'error']],
    ['blocked', ['blocked', 'error']],
    ['idle', ['idle', 'error']],
    ['done', ['idle', 'error']],
    ['error', ['idle', 'error']],
  ] as const)('while `%s` is stated only %j apply', (stated, applied) => {
    for (const state of ['working', 'blocked', 'done', 'error', 'idle'] as const) {
      const { status, states } = session();
      states(stated);
      expect(status.hook(state), state).toBe((applied as readonly string[]).includes(state));
    }
  });

  it('an applied `error`, `idle` or `done` closes the turn', () => {
    const { status, states } = session();
    states('working');
    status.hook('error');
    expect(states('done')).toEqual([null]);
    const codex = session('codex');
    codex.states('working', 'clear');
    codex.status.hook('done');
    expect(codex.status.lineEnded('ended')).toBeNull();
    const left = session();
    left.states('blocked', 'clear');
    left.status.hook('idle');
    expect(left.states('idle')).toEqual([null]);
  });

  it.each(['done', 'error', 'idle'] as const)("after Kiro's `%s` they are another agent's and apply", (stated) => {
    for (const state of ['working', 'blocked', 'done', 'error', 'idle'] as const) {
      const { status, states } = session('kiro-cli', 'unknown');
      states('working', stated);
      expect(status.hook(state), state).toBe(true);
      expect(status.stated).toBeNull();
    }
    const { status, states } = session('kiro-cli', 'unknown');
    states('working', stated);
    for (const state of ['working', 'done', 'working', 'blocked', 'idle'] as const) expect(status.hook(state), state).toBe(true);
    // A turn only hooks told of is not a stated one.
    expect(status.lineEnded('ended')).toBeNull();
    // The next Kiro in that shell.
    expect(states('idle', 'working', 'done')).toEqual([null, set('working'), set('done')]);
  });

  it("while Kiro's turn runs they are judged as for Claude Code and Codex", () => {
    for (const [stated, applied] of [
      ['working', ['working', 'error']],
      ['blocked', ['blocked', 'error']],
    ] as const)
      for (const state of ['working', 'blocked', 'done', 'error', 'idle'] as const) {
        const { status, states } = session('kiro-cli');
        states('working', stated);
        expect(status.hook(state), `${stated}, ${state}`).toBe((applied as readonly string[]).includes(state));
        expect(status.stated).toBe(stated);
      }
  });

  it('after a `done` of Claude Code or Codex they still yield to it', () => {
    for (const app of ['claude-code', 'codex']) {
      const { status, states } = session(app, 'unknown');
      states('working', 'done');
      expect(status.hook('working')).toBe(false);
      expect(status.hook('done')).toBe(false);
      expect(status.stated).toBe('done');
    }
  });

  it('one that does not apply leaves the turn open', () => {
    const { status, states } = session();
    states('working');
    for (const state of ['idle', 'done', 'blocked'] as const) status.hook(state);
    expect(states('idle')).toEqual([set('idle')]);
  });
});

describe('ProgramStatus: a turn that leaves background shells', () => {
  const STILL_RUNNING = 'state=working:app=claude-code:msg=MSBzaGVsbCBzdGlsbCBydW5uaW5n';

  it('is done at the next root `working`, once', () => {
    const { status, raw, states } = session();
    states('working', 'working:id=shell');
    expect(status.hook('done', true)).toBe(false);
    expect(states('working:id=shell')).toEqual([null]);
    expect(raw(STILL_RUNNING)).toEqual(set('done'));
    expect(raw(STILL_RUNNING)).toBeNull();
    expect(status.lineEnded('ended')).toBeNull();
  });

  it('is not done without the hook, or when something else is left too', () => {
    const { status, raw, states } = session();
    states('working');
    expect(raw(STILL_RUNNING)).toBeNull();
    expect(status.hook('done', false)).toBe(false);
    expect(raw(STILL_RUNNING)).toBeNull();
  });

  it('goes on after a `working` hook or another state', () => {
    const { status, raw, states } = session();
    states('working');
    status.hook('done', true);
    expect(status.hook('working')).toBe(true);
    expect(raw(STILL_RUNNING)).toBeNull();
    status.hook('done', true);
    states('blocked', 'working');
    expect(raw(STILL_RUNNING)).toBeNull();
    status.hook('done', true);
    status.hook('error');
    expect(raw(STILL_RUNNING)).toBeNull();
  });

  it('the hook counts only in a running turn of a stated `working`', () => {
    const { status, raw, states } = session();
    states('blocked');
    status.hook('done', true);
    states('working');
    expect(raw(STILL_RUNNING)).toBeNull();
    status.hook('done', true);
    expect(raw(STILL_RUNNING)).toEqual(set('done'));
    // The turn is over: a repeated hook marks nothing.
    status.hook('done', true);
    expect(raw(STILL_RUNNING)).toBeNull();
  });
});

describe('ProgramStatus: ends and stopped jobs', () => {
  it('the end of the program ends an open turn and forgets what was stated', () => {
    for (const end of [(s: ProgramStatus) => s.lineEnded('ended'), (s: ProgramStatus) => s.exited()]) {
      const { status, states } = session();
      states('working');
      expect(end(status)).toEqual(set('idle'));
      expect(end(status)).toBeNull();
      expect(status.hook('done')).toBe(true);
      expect(states('idle')).toEqual([null]);
      states('working', 'done');
      expect(end(status)).toBeNull();
    }
  });

  it('Ctrl+Z puts the stated status aside, `fg` brings it back', () => {
    const { status, states } = session();
    states('working');
    expect(status.lineEnded('stopped')).toBeNull();
    // Nothing is stated now: hooks apply, and other lines end without a word.
    expect(status.hook('done')).toBe(true);
    expect(status.lineEnded('ended')).toBeNull();
    expect(status.resumed()).toEqual(set('working'));
    expect(states('done')).toEqual([set('done')]);
  });

  it('`fg` sets a `blocked` again, but no result and no `idle`', () => {
    const blocked = session();
    blocked.states('blocked');
    blocked.status.lineEnded('stopped');
    expect(blocked.status.resumed()).toEqual(set('blocked'));
    for (const state of ['idle', 'done', 'error']) {
      const { status, states } = session();
      states('working', state);
      status.lineEnded('stopped');
      expect(status.resumed(), state).toBeNull();
      expect(states('working'), state).toEqual([set('working')]);
    }
  });

  it('`fg` does not set the `working` of a turn that left only shells', () => {
    const { status, states } = session();
    states('working');
    status.hook('done', true);
    // The mark is put aside with the rest.
    status.lineEnded('stopped');
    expect(status.resumed()).toEqual(set('working'));
    expect(states('working')).toEqual([set('done')]);
    status.lineEnded('stopped');
    expect(status.resumed()).toBeNull();
  });

  it('`fg` for no such job leaves the stopped one aside, and the status it set', () => {
    const { status, states } = session();
    expect(states('working')).toEqual([set('working')]);
    expect(status.lineEnded('stopped')).toBeNull();
    // Set before the shell says that there is no such job, and not taken back.
    expect(status.resumed()).toEqual(set('working'));
    expect(status.lineEnded('noJob')).toBeNull();
    expect(status.resumed()).toEqual(set('working'));
    // A job that stated something was there: `noJob` is its end.
    expect(states('blocked')).toEqual([set('blocked')]);
    expect(status.lineEnded('noJob')).toEqual(set('idle'));
    expect(status.resumed()).toBeNull();
  });

  it('`fg` for no such job changes nothing when no job was put aside', () => {
    const { status, states } = session();
    expect(status.resumed()).toBeNull();
    expect(status.lineEnded('noJob')).toBeNull();
    expect(status.hook('done')).toBe(true);
    expect(states('working')).toEqual([set('working')]);
  });

  it('a job resumed by `fg`, stopped again and killed: its records stay with it', () => {
    const { status, states } = session();
    states('working');
    status.lineEnded('stopped');
    status.resumed();
    expect(status.lineEnded('stopped')).toBeNull();
    expect(status.resumed()).toEqual(set('working'));
    expect(states('idle', 'working')).toEqual([set('idle'), set('working')]);
    status.lineEnded('stopped');
    status.resumed();
    expect(status.lineEnded('ended')).toEqual(set('idle'));
    expect(status.resumed()).toBeNull();
  });

  it('the exit of the session forgets the stopped jobs', () => {
    const { status, states } = session();
    for (const jobs of [1, 2]) {
      states('working');
      for (let i = 0; i < jobs; i++) status.lineEnded('stopped');
      expect(status.exited()).toBeNull();
      expect(status.resumed()).toBeNull();
      expect(status.stated).toBeNull();
      status.lineEnded('ended');
    }
  });
});

describe('ProgramStatus: several stopped jobs', () => {
  /** An agent in mid-turn and another job (an editor, or an agent whose turn is over) are stopped, and one is resumed. */
  function resumed(order: 'agent, editor' | 'editor, agent' | 'agent, agent', app = 'claude-code') {
    const s = session(app);
    if (order === 'editor, agent') s.status.lineEnded('stopped');
    s.states('working');
    s.status.lineEnded('stopped');
    if (order === 'agent, agent') s.states('working', 'done');
    if (order !== 'editor, agent') s.status.lineEnded('stopped');
    expect(s.status.resumed()).toBeNull();
    expect(s.status.stated).toBeNull();
    return s;
  }

  describe.each(['agent, editor', 'editor, agent', 'agent, agent'] as const)('%s', (order) => {
    it.each(['idle', 'done', 'error'] as const)('the first stated `%s` of Claude Code is set, once', (state) => {
      expect(resumed(order).states(state, 'idle')).toEqual([set(state), state === 'idle' ? null : SETTLE]);
    });

    it('a question and its denial are set, and a turn that goes on', () => {
      expect(resumed(order).states('blocked', 'idle')).toEqual([set('blocked'), set('idle')]);
      expect(resumed(order).states('working', 'done')).toEqual([set('working'), set('done')]);
    });

    it('hooks apply, and a `done` stated after its hook is no second one', () => {
      for (const state of ['done', 'error', 'idle'] as const) {
        const { status, states } = resumed(order);
        for (const applied of ['working', 'blocked', state] as const) expect(status.hook(applied)).toBe(true);
        expect(states('done', 'working')).toEqual([null, set('working')]);
      }
    });

    it('the end of a job that stated nothing sets nothing, and the other one is resumed as unknown too', () => {
      const { status, states } = resumed(order);
      expect(status.lineEnded('ended')).toBeNull();
      expect(status.resumed()).toBeNull();
      expect(states('idle')).toEqual([set('idle')]);
    });

    it('a job that stated something ends its turn', () => {
      const { status, states } = resumed(order);
      states('working');
      expect(status.lineEnded('noJob')).toEqual(set('idle'));
    });

    it.each(['codex', 'kiro-cli'])('%s states its state again: an old one only settles, a turn that goes on is set', (app) => {
      for (const state of ['idle', 'done', 'error']) expect(resumed(order, app).states(state)).toEqual([SETTLE]);
      expect(resumed(order, app).states('working', 'done')).toEqual([set('working'), set('done')]);
      expect(resumed(order, app).states('blocked', 'idle')).toEqual([set('blocked'), set('idle')]);
    });
  });

  it('stopped again it stays unknown, also when it is the only one left', () => {
    const { status, states } = resumed('agent, editor');
    status.lineEnded('stopped');
    // The editor ends.
    status.resumed();
    status.lineEnded('ended');
    status.resumed();
    status.lineEnded('stopped');
    expect(status.resumed()).toBeNull();
    expect(states('idle')).toEqual([set('idle')]);
  });

  it('`fg` for no such job is undone: the next one is judged as before it', () => {
    const { status, states } = session();
    states('working');
    status.lineEnded('stopped');
    status.lineEnded('stopped');
    for (let i = 0; i < 3; i++) {
      expect(status.resumed()).toBeNull();
      expect(status.lineEnded('noJob')).toBeNull();
    }
    for (let i = 0; i < 2; i++) {
      status.resumed();
      expect(states('idle')).toEqual([set('idle')]);
      status.lineEnded('ended');
    }
  });

  it('an agent whose stop was not counted counts by its next statement', () => {
    // `claude; ls`: the line ends as `ls` does.
    const chained = session();
    chained.states('working');
    expect(chained.status.lineEnded('ended')).toEqual(set('idle'));
    expect(chained.status.resumed()).toBeNull();
    expect(chained.status.hook('working')).toBe(true);
    expect(chained.states('done')).toEqual([set('done')]);
    // `npm run dev &`, the agent stopped, `fg %1` for the server: it used the count up.
    const { status, states } = session();
    states('working');
    status.lineEnded('stopped');
    status.resumed();
    status.lineEnded('ended');
    expect(status.resumed()).toBeNull();
    expect(states('idle')).toEqual([set('idle')]);
  });

  it('`fg` without any stopped job is undone too', () => {
    const { status, states } = session();
    expect(status.resumed()).toBeNull();
    expect(status.lineEnded('noJob')).toBeNull();
    expect(states('idle', 'working')).toEqual([null, set('working')]);
    status.lineEnded('stopped');
    expect(status.resumed()).toEqual(set('working'));
  });

  it('once all have ended, a job stopped alone keeps its records', () => {
    const { status, states } = resumed('agent, editor');
    status.lineEnded('ended');
    status.resumed();
    status.lineEnded('ended');
    states('working');
    status.lineEnded('stopped');
    expect(status.resumed()).toEqual(set('working'));
    expect(status.hook('done')).toBe(false);
    expect(status.lineEnded('ended')).toEqual(set('idle'));
  });
});

describe('ProgramStatus: what the agents send', () => {
  it('Claude Code: the trust question, then turns that are denied, stopped and finished', () => {
    const { status, raw, states } = session();
    expect(raw('state=blocked:app=claude-code:kind=permission:msg=dHJ1c3Q=')).toEqual(set('blocked'));
    expect(states('clear', 'idle')).toEqual([SETTLE, SETTLE]);
    expect(states('working', 'blocked', 'idle')).toEqual([set('working'), set('blocked'), set('idle')]);
    expect(states('working', 'idle')).toEqual([set('working'), set('idle')]);
    expect(states('working', 'blocked')).toEqual([set('working'), set('blocked')]);
    // Approved: `working` while the command runs, before PostToolUse.
    expect(states('working', 'done', 'clear')).toEqual([set('working'), set('done'), null]);
    expect(status.lineEnded('ended')).toBeNull();
  });

  it('Claude Code: a background subagent', () => {
    const { status, states } = session();
    expect(states('idle', 'working', 'working:id=a8142c482343ecaf3')).toEqual([null, set('working'), null]);
    // Stop, with the subagent in `background_tasks`; the Interrupt hook is not installed.
    expect(status.hook('done', false)).toBe(false);
    expect(states('clear:id=a8142c482343ecaf3', 'done')).toEqual([null, set('done')]);
  });

  it('Claude Code: Esc with a queued prompt', () => {
    const { status, states } = session();
    expect(states('idle', 'working')).toEqual([null, set('working')]);
    expect(status.hook('working')).toBe(true);
    // Esc: the queued prompt goes on at once, so `working` stays stated (the Interrupt hook is not
    // installed), and its UserPromptSubmit hook applies.
    expect(status.hook('working')).toBe(true);
    expect(status.hook('done', false)).toBe(false);
    expect(states('done')).toEqual([set('done')]);
  });

  it('Claude Code: a background shell, its end, and Esc in between', () => {
    const { status, states } = session();
    states('idle', 'working', 'working:id=bpvq80077');
    status.hook('done', true);
    expect(states('working:msg=MSBzaGVsbA==')).toEqual([set('done')]);
    // A new prompt while the shell runs, stopped with Esc.
    expect(states('working')).toEqual([null]);
    expect(status.hook('working')).toBe(true);
    expect(states('idle')).toEqual([set('idle')]);
    // The turn that reacts to the end of the shell.
    expect(states('working', 'clear:id=bpvq80077')).toEqual([set('working'), null]);
    expect(status.hook('working')).toBe(true);
    expect(status.hook('done', false)).toBe(false);
    expect(states('done')).toEqual([set('done')]);
  });

  it('Claude Code: `claude attach` to a working and to a finished background session', () => {
    expect(session().states('clear', 'working', 'done', 'clear')).toEqual([null, set('working'), set('done'), null]);
    expect(session().states('clear', 'done', 'clear')).toEqual([null, null, null]);
    expect(session().states('done', 'working', 'idle')).toEqual([null, set('working'), set('idle')]);
  });

  it('Codex: an external editor and Ctrl+Z in mid-turn', () => {
    const { status, states } = session('codex');
    expect(states('idle', 'working', 'clear', 'working')).toEqual([null, set('working'), null, set('working')]);
    expect(states('clear')).toEqual([null]);
    status.lineEnded('stopped');
    expect(status.resumed()).toBeNull();
    expect(states('working', 'done', 'idle')).toEqual([set('working'), set('done'), SETTLE]);
    expect(states('clear')).toEqual([null]);
    expect(status.lineEnded('ended')).toBeNull();
  });

  it("Codex: a startup question beside a root that is already `idle`, and before the root's first state", () => {
    expect(session('codex').states('idle', 'blocked:id=startup/hooks', 'clear:id=startup/hooks')).toEqual([null, set('blocked'), SETTLE]);
    const trust = session('codex');
    expect(trust.states('blocked:id=startup/trust', 'clear:id=startup/trust', 'idle')).toEqual([set('blocked'), null, SETTLE]);
    expect(trust.states('working', 'error')).toEqual([set('working'), set('error')]);
  });

  it('Kiro: prompts allowed and denied, Esc in mid-turn and at a prompt, its exit', () => {
    const { status, raw, states } = session('kiro-cli');
    expect(states('idle', 'working')).toEqual([null, set('working')]);
    expect(raw('state=working:app=kiro-cli:msg=UnVubmluZw==')).toBeNull();
    expect(raw('state=blocked:app=kiro-cli:kind=permission')).toEqual(set('blocked'));
    // Allowed and "Deny once" state the same: the turn goes on.
    expect(states('working', 'done')).toEqual([set('working'), set('done')]);
    expect(states('working', 'idle')).toEqual([set('working'), set('idle')]);
    expect(states('working', 'blocked', 'idle')).toEqual([set('working'), set('blocked'), set('idle')]);
    expect(states('clear')).toEqual([null]);
    expect(status.lineEnded('ended')).toBeNull();
  });

  it('Kiro: an exit after a `done` states nothing and leaves it, a kill in mid-turn leaves `idle`', () => {
    const { status, states } = session('kiro-cli');
    expect(states('idle', 'working', 'done')).toEqual([null, set('working'), set('done')]);
    expect(status.lineEnded('ended')).toBeNull();
    expect(states('idle', 'working')).toEqual([null, set('working')]);
    expect(status.lineEnded('ended')).toEqual(set('idle'));
  });

  it('Kiro: Ctrl+Z and `fg` alone in the shell, in mid-turn and after a finished one', () => {
    const { status, states } = session('kiro-cli');
    states('working');
    expect(status.lineEnded('stopped')).toBeNull();
    expect(status.resumed()).toEqual(set('working'));
    expect(states('working', 'done')).toEqual([null, set('done')]);
    expect(status.lineEnded('stopped')).toBeNull();
    expect(status.resumed()).toBeNull();
    expect(states('done', 'working')).toEqual([null, set('working')]);
  });

  it('Kiro: several sessions in one terminal (KMUX), a root that sums up the child records, stated before them', () => {
    const { raw, states } = session('kiro-cli');
    expect(states('working', 'working:id=a')).toEqual([set('working'), null]);
    expect(raw('state=idle:app=kiro-cli:id=b:title=VGVzdHM=')).toBeNull();
    expect(states('blocked', 'blocked:id=b')).toEqual([set('blocked'), set('blocked')]);
    // The child still says `blocked` until its own record follows the root's.
    expect(states('working', 'working:id=b')).toEqual([null, set('working')]);
    expect(states('done', 'done:id=a', 'done:id=b', 'clear:id=b')).toEqual([set('done'), null, null, null]);
    expect(states('clear')).toEqual([null]);
  });
});
