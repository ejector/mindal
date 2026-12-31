// The skill's "Showing a page to the user" section says what the CLI does: every `mindal view …`
// command it quotes parses, its targets are kinds the viewer shows (`--js` only with an HTML
// file), the viewer's fields are the `Viewer` type's, the exit codes are the CLI's for a refused
// target and an unknown session, and the Close Session keys are the shortcut table's. The kinds,
// the scope, the following of changes and that `view close` succeeds without a viewer are checked
// as text. Pure: no files but the skill (a refused target is never read).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { EXIT, exitCodeFor, parseArgs, runCli } from '../../src/cli/main';
import { viewerKind } from '../../src/core/viewer-target';
import { MAX_LINE_BYTES } from '../../src/core/protocol';
import type { Viewer } from '../../src/core/types';
import { SHORTCUTS } from '../../src/preload/commands';

// A Windows checkout may give the file CRLF line ends: the test reads it with LF.
const skill = readFileSync(join(import.meta.dirname, '../../src/cli/skill.md'), 'utf8').replace(/\r\n/g, '\n');
const start = skill.indexOf('## Showing a page to the user');
const section = skill.slice(start, skill.indexOf('\n## ', start + 1));
const flat = section.replace(/\s+/g, ' ');

/** The words of a quoted `mindal …` command line, its shell variables and quotes left as text. */
function words(line: string): string[] {
  return [...line.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((match) => match[1] ?? match[2] ?? match[3] ?? '');
}

/** Every `mindal view …` command line the section quotes, in its code block and inline (a bare command name aside). */
function commands(): string[] {
  const found = [...section.matchAll(/mindal (view [^`\n]+)/g)].map((match) => (match[1] ?? '').trim());
  return found.map((command) => command.replace(/\s+#.*$/, '')).filter((command) => words(command).length > 2);
}

describe("the skill's viewer section", () => {
  it('is there, after the splits section and before the restart section', () => {
    expect(start).toBeGreaterThan(skill.indexOf('## Splits'));
    expect(start).toBeLessThan(skill.indexOf('## After a restart of Mindal'));
  });

  it('quotes view open and view close commands that parse, with targets the viewer shows', () => {
    const quoted = commands();
    expect(quoted.some((command) => command.startsWith('view open'))).toBe(true);
    expect(quoted.some((command) => command.startsWith('view close'))).toBe(true);
    for (const command of quoted) {
      const parsed = parseArgs(words(command));
      expect(parsed, command).toMatchObject({ kind: 'command' });
      if (parsed.kind !== 'command' || parsed.command.verb !== 'open') continue;
      const target = parsed.args.target ?? '';
      const kind = viewerKind(target);
      // A target of no kind is a text file.
      if (kind !== null) expect(parsed.options.line, command).toBeUndefined();
      if (parsed.options.js === true) expect(kind, command).toBe('html');
    }
    // Each kind is shown once.
    const kinds = quoted.filter((command) => command.startsWith('view open')).map((command) => viewerKind(words(command)[3] ?? ''));
    expect(kinds).toHaveLength(4);
    expect(new Set(kinds)).toEqual(new Set(['markdown', 'html', null, 'url']));
  });

  it('names the kinds, the refusals and their exit codes', async () => {
    for (const kind of ['`.md`', '`.markdown`', '`.html`', '`.htm`', '`http://`', '`https://`']) expect(flat).toContain(kind);
    // The CLI refuses these before it connects; the core answers an unknown session `not_found`.
    const refused = [['missing.md'], ['page.md', '--js'], ['page.md', '--line', '4'], ['ftp://example.com/']];
    for (const target of refused) {
      const code = await runCli(['view', 'open', ...target], {
        stdout: () => undefined,
        stderr: () => undefined,
        env: {},
        cwd: join(import.meta.dirname, 'no-such-folder'),
      });
      expect(code, target.join(' ')).toBe(EXIT.usage);
    }
    expect(flat).toContain(`refused with exit code ${EXIT.usage}`);
    expect(flat).toContain(`an unknown session gives ${exitCodeFor('not_found')}`);
    expect(flat).toContain('any other text file (source code, config, a log, a `.diff`)');
    expect(flat).toContain('A picture, sound, video or another binary file');
  });

  it("names the viewer's fields as --json prints them", () => {
    // Every field of `Viewer`, in the type's order: a new field fails to compile here.
    const fields = { kind: true, target: true, js: true, revision: true, line: true, column: true } satisfies Record<keyof Viewer, true>;
    expect(flat).toContain(`\`{${Object.keys(fields).join(', ')}}\``);
    expect(flat).toContain("`session list --json` gives each session's `viewer`");
  });

  it('states the scope, the scripts rule and the following of changes', () => {
    expect(flat).toContain('A file page loads and links the files in its own folder and below');
    expect(flat).toContain("When the folder is the file system's root, a drive's root or the home folder, only the file itself is served");
    expect(flat).toContain("An HTML file's own scripts run only with `--js` (HTML files only)");
    expect(flat).toContain('no `localStorage` and no cookies');
    expect(flat).toContain('A file viewer follows its file');
    expect(flat).toContain('`view open` with the same URL reloads it');
  });

  it("names Close Session's keys from the shortcut table and that view close succeeds without a viewer", () => {
    const close = SHORTCUTS.find((shortcut) => shortcut.command === 'session.close');
    expect(close).toMatchObject({ mac: 'Cmd+W', other: 'Ctrl+Shift+W' });
    expect(flat).toContain('Close Session (⌘W on macOS, Ctrl+Shift+W on Windows and Linux), which closes the page, not the session');
    expect(flat).toContain('it succeeds also when the user already closed it');
    expect(flat).toContain('`mindal session select`');
  });
});

// The commands themselves are run by tests/integration/skill-diff.test.ts.
describe("the skill's part on showing changes", () => {
  const part = section.slice(section.indexOf('### Showing changes')).replace(/\s+/g, ' ');

  it('shows the diff with a title, from the branch’s start, with the options that keep the user’s git settings out', () => {
    expect(commands().filter((command) => command.startsWith('view diff'))).toEqual(['view diff "$MINDAL_SESSION_ID" --title "What changed"']);
    expect(part).toContain('git diff --no-color --no-ext-diff --no-textconv --submodule=short --src-prefix=a/ --dst-prefix=b/ --merge-base main');
    expect(part).toContain('When the user asks to see what you changed');
  });

  it('says how to find the base and to check the files, and what to do about new files, a part and a fix', () => {
    expect(part).toContain('The base is the commit your work started from');
    for (const base of ['--merge-base origin/main', '--merge-base <first commit>^', 'HEAD', '<merge>^1 <merge>', '"$(git hash-object -t tree /dev/null)"']) expect(part).toContain(`- \`${base}\``);
    expect(part).toContain('check that the diff has your files and no others');
    expect(part).toContain('never `git add` files only to show them');
    expect(part).toContain(`too large (over ${MAX_LINE_BYTES / 1024 / 1024} MB), name paths`);
    expect(part).toContain('and during an unfinished merge, conflicts included');
    expect(part).toContain('If its `kind` is still `diff`, run the same command again');
    expect(part).toContain('If the user has closed it, say that the fix is done and offer to show it');
    expect(part).toContain('markdown file with the pieces in ```` ```diff ```` blocks');
  });

  it('names the exit code of a refusal, and the reason that also a failed git gives', async () => {
    const said: string[] = [];
    const code = await runCli(['view', 'diff', 's_ab12'], { stdout: () => undefined, stderr: (text) => said.push(text), env: {}, cwd: '/', stdin: async () => '', stdinIsTerminal: false });
    expect(part).toContain(`refused with exit code ${code}`);
    const reason = /The reason `([^`]+)` also comes when git itself failed/.exec(part)![1]!;
    expect(said.join('')).toContain(reason);
  });
});
