// The skill's "Statuses" section tells agents to set a short status message while they work and
// says what the code does with it: the commands it quotes parse, the line `session list` prints is
// the one it quotes, and `mindal skill show` prints the section. Its Codex lines name the setup
// command and how to start and wait on a Codex child. Pure: no files but the skill.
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
      overlay: null,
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

describe("the skill's Codex lines", () => {
  const codexStart = skill.indexOf('### A Codex agent');
  const codex = skill.slice(codexStart, skill.indexOf('\n## ', codexStart + 1));
  const codexFlat = codex.replace(/\s+/g, ' ');

  it('starts a Codex child as codex "<task>" and waits on it as on a Claude child', () => {
    expect(codexStart).toBeGreaterThan(0);
    expect(codexFlat).toContain('`codex "<task>"`');
    const quoted = [...codex.matchAll(/^mindal (session .+)$/gm)].map((match) => match[1] ?? '');
    const write = quoted.find((command) => command.startsWith('session write'));
    expect(write).toBeDefined();
    expect(words(write ?? '')[3]).toMatch(/^codex "/);
    expect(quoted).toContain('session wait "$S" --status done,blocked --timeout 540');
    for (const command of quoted) expect(parseArgs(words(command)), command).toMatchObject({ kind: 'command' });
  });

  it('names the trust step and when to stop waiting', () => {
    for (const term of ['`mindal setup codex`', '`/hooks`', '"hooks need review"', 'trusting the folder', 'input box', '`--approve-for-me`', '`session read`']) {
      expect(codexFlat).toContain(term);
    }
  });

  it("waits out the auto reviewer's blocked with working,done, then done,blocked again", () => {
    const reviewer = codexFlat.slice(codexFlat.indexOf('`--approve-for-me`'));
    expect(reviewer).toContain('do not tell the user');
    expect(reviewer).toContain('`--status working,done --timeout 540`');
    expect(reviewer).toContain('wait for `done,blocked` again');
    expect(parseArgs(['session', 'wait', 'S', '--status', 'working,done', '--timeout', '540'])).toMatchObject({ kind: 'command' });
  });
});
