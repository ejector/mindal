// The skill's "Splits" section says what the CLI does: every `mindal` command it quotes parses,
// with the options it names, and the JSON fields it names are the session's split fields; it says
// where a split helper lands, who owns it and that the agent closes it by ID, and the general
// ownership and tree rules name the split helper as their exception. Pure: no files but the skill.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { COMMANDS, parseArgs } from '../../src/cli/main';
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

  it('opens helpers without MINDAL_WORKSPACE_ID, which it says is the workspace the session started in', () => {
    expect(commands()).toContain('session new --split-of "$MINDAL_SESSION_ID" --name tester');
    const flat = skill.replace(/\s+/g, ' ');
    expect(flat).toContain('`MINDAL_WORKSPACE_ID` is only the workspace your session started in');
    expect(flat).toContain('run `mindal session list --json` and take the `workspace` of the entry whose `id` is `$MINDAL_SESSION_ID`');
    // No recipe (a line of a code block) uses the variable.
    for (const block of skill.matchAll(/```sh\n([\s\S]*?)```/g)) expect(block[1]).not.toContain('MINDAL_WORKSPACE_ID');
  });

  it('names the options --split-of works with, each parsing together with --split-of', () => {
    expect(section).toContain('`--split-of`');
    for (const option of ['--exec', '--name', '--cwd', '--parent', '--top']) {
      expect(section).toContain(`\`${option}\``);
      const argv = ['session', 'new', '--workspace', 'w', '--split-of', 's', option, ...(option === '--top' ? [] : ['x'])];
      expect(parseArgs(argv), argv.join(' ')).toMatchObject({ kind: 'command', options: { 'split-of': 's' } });
    }
  });

  it('tells the agent to join an open session only when the user wants it, never rearranging their splits', () => {
    const flat = section.replace(/\s+/g, ' ');
    expect(commands()).toContain('session join "$S" --split-of "$MINDAL_SESSION_ID"');
    expect(flat).toContain('do it only when the user wants to see them side by side, and never rearrange the user\'s own splits unasked');
    expect(flat).toContain('a session in another split leaves it');
    expect(flat).toContain('Only the split changes: its sidebar place, parent, owner and input lock stay');
    expect(parseArgs(['session', 'join', 's_abcd', '--split-of', 's_efgh', '--json'])).toMatchObject({ kind: 'command', options: { 'split-of': 's_efgh' } });
  });

  it("names the session's split fields", () => {
    const fields: (keyof Session)[] = ['split', 'splitPlace'];
    for (const field of fields) expect(section).toContain(`\`${field}\``);
    expect(section).toContain('`sp_…`');
    expect(section).toContain('`session select`');
  });

  it("places a split helper as the window's Split Session does, at the level of the session it splits", () => {
    const flat = section.replace(/\s+/g, ' ');
    expect(flat).toContain('placed as when the user splits `<s>` in the window');
    expect(flat).toContain("under `<s>`'s parent (top-level when `<s>` is), right after `<s>` and its children");
    expect(flat).toContain('at the level of the session it splits');
  });

  it("gives a split helper to the session it is shown under (`<s>`'s parent) or the user; the owner only decides the lock", () => {
    const flat = section.replace(/\s+/g, ' ');
    expect(flat).toContain("It belongs to the session it is shown under, `<s>`'s parent (you only when `<s>` is your child), or to the user when it is top-level");
    expect(flat).toContain('The owner only decides the input lock');
    // Each command it says works on a split helper is a session command of the CLI.
    for (const verb of ['write', 'press', 'read', 'wait', 'close', 'unsplit']) {
      expect(flat).toContain(`\`${verb}\``);
      expect(COMMANDS.some((command) => command.noun === 'session' && command.verb === verb), verb).toBe(true);
    }
    // `--parent` / `--top` bring back the caller as the owner.
    expect(flat).toContain('`--parent` or `--top` places it as without `--split-of` and makes it yours (locked)');
  });

  it('tells the agent to close its split helpers by ID itself', () => {
    const flat = section.replace(/\s+/g, ' ');
    expect(flat).toContain('A split helper of your own session sits beside it, not under it, so it is not one of its helpers: it does not close with your session, not even with `--with-helpers`');
    expect(flat).toContain('Keep its ID and close it yourself');
    expect(flat).toContain('closes with it when that session is closed with its helpers');
    expect(commands()).toContain('session close "$S"');
  });

  it('tells the agent that --with-helpers closes a session with its own helpers, and the option parses', () => {
    const flat = skill.slice(0, start).replace(/\s+/g, ' ');
    expect(flat).toContain('Close only the sessions you created, once you no longer need them; `mindal session close <s> --with-helpers` closes one of them together with its own helpers');
    expect(flat).toContain('Without `--with-helpers` its helpers stay open and move up a level.');
    // A child's own split helper sits beside the child, so it is not closed with the child.
    expect(flat).toContain("it is not one of the child's helpers and stays open when you close the child, even with `--with-helpers`");
    expect(parseArgs(['session', 'close', 's_abcd', '--with-helpers'])).toMatchObject({ kind: 'command', options: { 'with-helpers': true } });
  });

  it('names the split helper as the exception to the ownership and tree rules', () => {
    const flat = skill.slice(0, start).replace(/\s+/g, ' ');
    expect(flat).toContain('The exception is a split helper (`--split-of` without `--parent`/`--top`, see Splits below)');
    expect(flat).toContain('it belongs to the session it is shown under, or to the user');
    expect(flat).toContain('except a split helper, which is shown beside the session it splits');
  });
});
