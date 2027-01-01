// The skill's "Running a program over a session" section says what the CLI does: every `mindal …`
// command it quotes parses, those that open an overlay for the agent's own work name its folder, the
// exit codes and the JSON are the CLI's, and the Close Session keys are the shortcut table's. Pure: no
// files but the skill.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { EXIT, exitCodeFor, parseArgs } from '../../src/cli/main';
import type { OverlayEnd } from '../../src/core/types';
import { SHORTCUTS } from '../../src/preload/commands';

// A Windows checkout may give the file CRLF line ends: the test reads it with LF.
const skill = readFileSync(join(import.meta.dirname, '../../src/cli/skill.md'), 'utf8').replace(/\r\n/g, '\n');
const start = skill.indexOf('## Running a program over a session');
const section = skill.slice(start, skill.indexOf('\n## ', start + 1));
const flat = section.replace(/\s+/g, ' ');
const code = /```sh\n([^]*?)```/.exec(section)![1]!;

/** The words of a quoted command line, its shell variables left as text. */
const words = (line: string): string[] => [...line.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((match) => match[1] ?? match[2] ?? match[3] ?? '');

describe("the skill's overlay section", () => {
  it('is there, after the viewer section and before the restart section', () => {
    expect(start).toBeGreaterThan(skill.indexOf('## Showing a page to the user'));
    expect(start).toBeLessThan(skill.indexOf('## After a restart of Mindal'));
  });

  it('quotes commands that parse, each in the folder of the agent', () => {
    const parsed = code.trim().split('\n').map((line) => parseArgs(words(line).slice(1)));
    const seen: string[] = [];
    for (const one of parsed) {
      if (one.kind !== 'command') throw new Error('not a command');
      seen.push([one.command.verb, ...Object.keys(one.options).filter((name) => name !== 'cwd')].join(' '));
      if (one.command.verb === 'open') expect(one.options.cwd).toBe('$PWD');
    }
    expect(seen).toEqual(['open', 'open wait', 'open block', 'close']);
  });

  it('says when to use a session or a page instead, and whose folder counts', () => {
    expect(flat).toContain('`mindal session new --exec`. You can neither read an overlay nor type into it');
    expect(flat).toContain('Something to read (a report, a plan, a diff): `mindal view open`');
    expect(flat).toContain("Without `--cwd` the program runs in the session's current folder, which can be another one than yours");
  });

  it('says that --block may wait for the user without end, and names its results as the CLI gives them', () => {
    expect(flat).toContain('over a session that the user is not looking at, `--block` waits until they go there and finish');
    const closed: OverlayEnd = { exitCode: null, closed: true };
    expect(section).toContain(`| ${EXIT.error} | a message on stderr (\`--json\`: \`${JSON.stringify(closed).replace(/([:,])/g, '$1 ')}\`)`);
    expect(section).toContain('`{"exitCode": N, "closed": false}`');
    expect(section).toContain(`| ${EXIT.notRunning} | a message on stderr (\`--json\`: \`error\`) | Mindal is not running, or quit meanwhile |`);
    expect(section).toContain(`| ${[exitCodeFor('busy'), exitCodeFor('invalid_params'), exitCodeFor('not_found')].join(', ')} |`);
    expect(skill.slice(skill.indexOf('## Output and exit codes'))).toContain('(#running-a-program-over-a-session)');
  });

  it("names Close Session's keys from the shortcut table", () => {
    expect(SHORTCUTS.find((shortcut) => shortcut.command === 'session.close')).toMatchObject({ mac: 'Cmd+W', other: 'Ctrl+Shift+W' });
    expect(flat).toContain('Close Session (⌘W on macOS, Ctrl+Shift+W on Windows and Linux), which ends the program and leaves the session open');
  });
});
