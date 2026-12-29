// The skill's paragraph on `session new --shell` says what the CLI does: the command it quotes
// parses, the values it names are the shell choices, and it names the session's `shell` field,
// the error and the options --shell does not go with. Pure: no files but the skill.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseArgs } from '../../src/cli/main';
import { SHELL_CHOICES } from '../../src/core/shell';
import type { Session } from '../../src/core/types';

// A Windows checkout may give the file CRLF line ends: the test reads it with LF.
const skill = readFileSync(join(import.meta.dirname, '../../src/cli/skill.md'), 'utf8').replace(/\r\n/g, '\n');
const start = skill.indexOf("A new session runs the user's shell");
const paragraph = skill.slice(start, skill.indexOf('\n\n', start)).replace(/\s+/g, ' ');

describe("the skill's --shell paragraph", () => {
  it('is in the workspaces and sessions section, and the command it quotes parses', () => {
    expect(start).toBeGreaterThan(skill.indexOf('## Workspaces and sessions'));
    expect(start).toBeLessThan(skill.indexOf('## Run a command in a session'));
    const line = /^mindal (session new [^#\n]*--shell [^#\n]*?)\s+#/m.exec(skill)?.[1];
    expect(line).toBe('session new --workspace demo --shell bash');
    expect(parseArgs(line!.split(' '))).toMatchObject({ kind: 'command', options: { shell: 'bash' } });
  });

  it('names every shell choice and the setting it overrides', () => {
    for (const choice of SHELL_CHOICES) expect(paragraph).toContain(`\`${choice}\``);
    expect(paragraph).toContain('`terminal.shell`');
    expect(paragraph).toContain('a shell\'s path or command line');
  });

  it('names the session field, the error, the exec rule and the split rule', () => {
    const field: keyof Session = 'shell';
    expect(paragraph).toContain(`\`${field}\` in \`--json\``);
    expect(paragraph).toContain('A `--shell` that cannot be found is an error (exit 2, `Shell not found`) and no session is made');
    expect(paragraph).toContain('not together with `--exec`');
    expect(paragraph).toContain('a `--split-of` session of it gets it too (if that shell is no longer found by then, the split starts the default shell with a notice)');
    expect(paragraph).toContain('inside `wsl` the `mindal` CLI does not work');
  });
});
