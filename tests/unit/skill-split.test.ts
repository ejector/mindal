// The skill's "Splits" section says what the CLI does: every `mindal` command it quotes parses,
// with the options it names, and the JSON fields it names are the session's split fields. Pure:
// no files but the skill.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseArgs } from '../../src/cli/main';
import type { Session } from '../../src/core/types';

// A Windows checkout may give the file CRLF line ends: the test reads it with LF.
const skill = readFileSync(join(import.meta.dirname, '../../src/cli/skill.md'), 'utf8').replace(/\r\n/g, '\n');
const start = skill.indexOf('## Splits');
const section = skill.slice(start, skill.indexOf('\n## ', start + 1));

/** The words of a quoted `mindal …` command line, its shell variables and quotes left as text. */
function words(line: string): string[] {
  return [...line.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((match) => match[1] ?? match[2] ?? match[3] ?? '');
}

/** Every `mindal …` command the section quotes, in its code block and inline. */
function commands(): string[] {
  const found = [...section.matchAll(/mindal ((?:session|workspace) [^`\n)]+)/g)].map((match) => (match[1] ?? '').trim());
  return found.map((command) => command.replace(/\s+#.*$/, ''));
}

describe("the skill's splits section", () => {
  it('is there and comes before the restart section', () => {
    expect(start).toBeGreaterThan(0);
    expect(start).toBeLessThan(skill.indexOf('## After a restart of Mindal'));
  });

  it('quotes commands that parse, with --split-of and session unsplit among them', () => {
    const quoted = commands();
    expect(quoted.some((command) => command.includes('--split-of'))).toBe(true);
    expect(quoted.some((command) => command.startsWith('session unsplit'))).toBe(true);
    for (const command of quoted) {
      expect(parseArgs(words(command)), command).toMatchObject({ kind: 'command' });
    }
  });

  it('names the options --split-of works with, each parsing together with --split-of', () => {
    expect(section).toContain('`--split-of`');
    for (const option of ['--exec', '--name', '--cwd', '--parent', '--top']) {
      expect(section).toContain(`\`${option}\``);
      const argv = ['session', 'new', '--workspace', 'w', '--split-of', 's', option, ...(option === '--top' ? [] : ['x'])];
      expect(parseArgs(argv), argv.join(' ')).toMatchObject({ kind: 'command', options: { 'split-of': 's' } });
    }
  });

  it("names the session's split fields", () => {
    const fields: (keyof Session)[] = ['split', 'splitPlace'];
    for (const field of fields) expect(section).toContain(`\`${field}\``);
    expect(section).toContain('`sp_…`');
    expect(section).toContain('`session select`');
  });
});
