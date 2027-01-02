// The skill's "Statuses" section tells agents to set a short status message while they work and
// says what the code does with it: the commands it quotes parse, the line `session list` prints is
// the one it quotes, and `mindal skill show` prints the section. Its Codex lines name the setup
// command and how to start and wait on a Codex child, its Kiro lines how to start and wait on a
// Kiro child and when a wait cannot end, and every wait it shows lists the same statuses, but for
// the short first wait on a Kiro child in a new folder. Pure: no files but the skill.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { formatSessions, parseArgs, runCli } from '../../src/cli/main';
import type { Session } from '../../src/core/types';

// A Windows checkout may give the file CRLF line ends: the test reads it with LF.
const skill = readFileSync(join(import.meta.dirname, '../../src/cli/skill.md'), 'utf8').replace(/\r\n/g, '\n');
const start = skill.indexOf('## Statuses');
const section = skill.slice(start, skill.indexOf('\n## ', start + 1));
const flat = section.replace(/\s+/g, ' ');

/** The words of a quoted `mindal …` command line, its shell variables and quotes left as text. */
function words(line: string): string[] {
  return [...line.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((match) => match[1] ?? match[2] ?? match[3] ?? '');
}

describe("the skill's statuses section", () => {
  it('is there', () => {
    expect(start).toBeGreaterThan(0);
  });

  it('tells agents to set a message with working, and the commands it quotes parse', () => {
    for (const term of ['--msg', '`working`', '`done`', '`idle`']) expect(flat).toContain(term);
    const quoted = [...section.matchAll(/^mindal (status set .+)$/gm)].map((match) => match[1] ?? '');
    expect(quoted.filter((command) => command.includes('working --msg')).length).toBeGreaterThanOrEqual(2);
    for (const command of quoted) {
      expect(parseArgs(words(command)), command).toMatchObject({ kind: 'command', options: { msg: expect.any(String) } });
    }
  });

  it("quotes session list's STATUS column as the CLI prints it, and the JSON field", () => {
    const session: Session = {
      id: 's_1',
      workspace: 'w_1',
      name: 'agent',
      cwd: '/p',
      mode: 'shell',
      exec: null,
      shell: null,
      owner: 'user',
      parent: null,
      folded: false,
      userInput: 'unlocked',
      state: 'running',
      exitCode: null,
      title: '',
      status: { state: 'working', msg: 'reading the parser', at: 0 },
      bar: [],
      split: null,
      splitPlace: null,
      viewer: null,
    };
    const table = formatSessions([session], new Map([['w_1', 'demo']]));
    expect(table).toContain('working: reading the parser');
    expect(flat).toContain('`working: reading the parser`');
    expect(flat).toContain('`status.msg`');
  });

  it('names both setup commands, and both are commands', () => {
    expect(flat).toContain('`mindal setup claude`');
    expect(flat).toContain('`mindal setup codex`');
    expect(parseArgs(['setup', 'codex'])).toMatchObject({ kind: 'command' });
    expect(parseArgs(['setup', 'claude'])).toMatchObject({ kind: 'command' });
  });

  it('is printed by mindal skill show', async () => {
    let stdout = '';
    const code = await runCli(['skill', 'show'], {
      stdout: (text) => (stdout += text),
      stderr: () => undefined,
      env: {},
      cwd: import.meta.dirname,
    });
    expect(code).toBe(0);
    expect(stdout.replace(/\r\n/g, '\n')).toContain(section.trimEnd());
  });
});

describe("the skill's waits", () => {
  // The lists every wait uses: for a turn, and after `blocked`.
  const TURN = 'done,blocked,error,idle';
  const ANSWERED = 'working,done,error,idle';
  // Whether a Kiro child in a new folder reports anything: the one short wait.
  const ANY = 'working,done,blocked,error,idle';

  it('lists the end of a turn in every wait, also a failed and a stopped one', () => {
    const waits = [...skill.replace(/\s+/g, ' ').matchAll(/--status ([\w,]+)(?: --timeout (\d+))?/g)].map(([, list, timeout]) => ({ list, timeout }));
    expect(waits.filter(({ list }) => list === ANY)).toEqual([{ list: ANY, timeout: '20' }]);
    const lists = waits.map(({ list }) => list).filter((list) => list !== ANY);
    expect(lists.filter((list) => list === TURN).length).toBeGreaterThanOrEqual(4);
    expect(new Set(lists)).toEqual(new Set([TURN, ANSWERED]));
    for (const list of [TURN, ANSWERED]) {
      expect(parseArgs(['session', 'wait', 'S', '--status', list, '--timeout', '540'])).toMatchObject({ kind: 'command' });
    }
  });

  it('says what to do after each status', () => {
    const waiting = skill.slice(skill.indexOf('\nWaiting:'), skill.indexOf('### A Codex agent')).replace(/\s+/g, ' ');
    for (const state of ['blocked', 'done', 'idle', 'error']) expect(waiting).toContain(`- After \`${state}\`:`);
    expect(waiting).toContain('the turn has no result');
    expect(waiting.slice(waiting.indexOf('- After `blocked`:'))).toContain(`\`--status ${ANSWERED} --timeout 540\``);
  });
});

describe("the skill's Codex lines", () => {
  const codexStart = skill.indexOf('### A Codex agent');
  const codex = skill.slice(codexStart, skill.indexOf('\n### ', codexStart + 1));
  const codexFlat = codex.replace(/\s+/g, ' ');

  it('starts a Codex child as codex "<task>" and waits on it as on a Claude child', () => {
    expect(codexStart).toBeGreaterThan(0);
    expect(codexFlat).toContain('`codex "<task>"`');
    const quoted = [...codex.matchAll(/^mindal (session .+)$/gm)].map((match) => match[1] ?? '');
    const write = quoted.find((command) => command.startsWith('session write'));
    expect(write).toBeDefined();
    expect(words(write ?? '')[3]).toMatch(/^codex "/);
    expect(quoted).toContain('session wait "$S" --status done,blocked,error,idle --timeout 540');
    for (const command of quoted) expect(parseArgs(words(command)), command).toMatchObject({ kind: 'command' });
  });

  it('names the trust step and when to stop waiting', () => {
    for (const term of ['`mindal setup codex`', '`/hooks`', '"hooks need review"', 'trusting the folder', 'input box', '`--approve-for-me`', '`session read`']) {
      expect(codexFlat).toContain(term);
    }
  });

  it('says which Codex reports its statuses without the hooks', () => {
    expect(codexFlat).toContain('Codex 0.164 and later reports its statuses by itself');
  });

  it("waits out an older Codex's auto reviewer, then waits for the turn again", () => {
    const reviewer = codexFlat.slice(codexFlat.indexOf('Only with a Codex older than 0.164'));
    expect(reviewer).toContain('`--approve-for-me`');
    expect(reviewer).toContain('do not tell the user');
    expect(reviewer).toContain('`--status working,done,error,idle --timeout 540`');
    expect(reviewer).toContain('wait for `done,blocked,error,idle` again');
  });
});

describe("the skill's Kiro lines", () => {
  const kiroStart = skill.indexOf('### A Kiro agent');
  const kiro = skill.slice(kiroStart, skill.indexOf('\n## ', kiroStart + 1));
  const kiroFlat = kiro.replace(/\s+/g, ' ');

  it('starts a Kiro child as kiro-cli chat "<task>" and waits on it as on a Claude child', () => {
    expect(kiroStart).toBeGreaterThan(0);
    expect(kiroFlat).toContain('`kiro-cli chat "<task>"`');
    const quoted = [...kiro.matchAll(/^mindal (session .+)$/gm)].map((match) => match[1] ?? '');
    const write = quoted.find((command) => command.startsWith('session write'));
    expect(write).toBeDefined();
    expect(words(write ?? '')[3]).toMatch(/^kiro-cli chat "/);
    expect(quoted).toContain('session wait "$S" --status done,blocked,error,idle --timeout 540');
    for (const command of quoted) expect(parseArgs(words(command)), command).toMatchObject({ kind: 'command' });
  });

  it('says which Kiro reports its statuses, with nothing to set up', () => {
    expect(kiroFlat).toContain('3.14 and later, with its default agent harness');
    expect(kiroFlat).toContain('nothing to set up');
    expect(flat).toContain('Kiro CLI (3.14 and later)');
  });

  it('has a short first wait tell whether a child in a new folder asks for trust, and leaves the trust to the user', () => {
    const trust = kiroFlat.slice(kiroFlat.indexOf('- In a folder'), kiroFlat.indexOf('- After a timed-out wait'));
    const first = /`mindal (session wait [^`]+)`/.exec(trust)?.[1] ?? '';
    expect(first).toBe('session wait "$S" --status working,done,blocked,error,idle --timeout 20');
    expect(parseArgs(words(first))).toMatchObject({ kind: 'command' });
    for (const term of ['git worktree', 'If it times out, `session read` the child', '`mindal session select "$S"`', 'only when the user asked for it']) {
      expect(trust).toContain(term);
    }
    expect(skill).not.toContain('--trust-all-tools');
  });

  it('says when not to wait again, that a queued prompt is not reported, and how a denied prompt ends', () => {
    const timedOut = kiroFlat.slice(kiroFlat.indexOf('- After a timed-out wait'));
    for (const term of ['the trust question, tell the user', 'only background jobs are left', 'do not wait again', 'also after Esc', 'only once for a queue of permission prompts', '`done`', '`KIRO_NO_PROGRAM_STATUS`']) {
      expect(timedOut).toContain(term);
    }
  });
});
