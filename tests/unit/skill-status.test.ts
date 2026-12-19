// The skill's "Statuses" section tells agents to set a short status message while they work and
// says what the code does with it: the commands it quotes parse, the line `session list` prints is
// the one it quotes, and `mindal skill show` prints the section. Pure: no files but the skill.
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

  it('tells agents to set a short message with working and to change it at each step', () => {
    expect(flat).toContain('set a short message (a few words) with `working`, and change it at each step of your task');
    const quoted = [...section.matchAll(/^mindal (status set .+)$/gm)].map((match) => match[1] ?? '');
    expect(quoted.filter((command) => command.includes('working --msg')).length).toBeGreaterThanOrEqual(2);
    for (const command of quoted) {
      expect(parseArgs(words(command)), command).toMatchObject({ kind: 'command', options: { msg: expect.any(String) } });
    }
  });

  it('says where the line shows, that the hooks keep it and when it goes', () => {
    expect(flat).toContain("a dim line under your session's name (one line, cut to the row's width)");
    expect(flat).toContain('`idle` shows no line');
    expect(flat).toContain("Claude Code's hooks keep it while you go on working");
    expect(flat).toContain('across a permission prompt or question answered by the user or an orchestrator');
    expect(flat).toContain('you need not send it again');
    expect(flat).toContain('It goes at the end of your turn (`done`), when Claude Code ends (`idle`), on a `status set` of yours without `--msg`');
    expect(flat).toContain('when the user opens your `done` session');
    expect(flat).toContain('never saved');
  });

  it("quotes session list's STATUS column as the CLI prints it, and the JSON field", () => {
    const session: Session = {
      id: 's_1',
      workspace: 'w_1',
      name: 'agent',
      cwd: '/p',
      mode: 'shell',
      exec: null,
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
    };
    const table = formatSessions([session], new Map([['w_1', 'demo']]));
    expect(table).toContain('working: reading the parser');
    expect(flat).toContain('STATUS `working: reading the parser`');
    expect(flat).toContain('`status.msg` with `--json`');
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
