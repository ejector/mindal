// `status set --hook`: the nested-claude check over a process table.
import { describe, expect, it } from 'vitest';
import { claudeRunsInChain, hookShouldReport, isClaudeProcess, parseProcessTable, psColumn } from '../../src/cli/hook-guard';

/** A `ps` table from `[pid, ppid, command]` rows. */
function ps(rows: Array<[number, number, string]>): string {
  return rows.map(([pid, ppid, command]) => `${String(pid).padStart(6)} ${String(ppid).padStart(6)} ${command}`).join('\n');
}

describe('parseProcessTable', () => {
  it('reads pid, ppid and the command with spaces', () => {
    const table = parseProcessTable(`  12     1 /Applications/My App.app/x\n  13 12 sh\n\ngarbage\n`);
    expect(table.get(12)).toEqual({ pid: 12, ppid: 1, command: '/Applications/My App.app/x' });
    expect(table.get(13)).toEqual({ pid: 13, ppid: 12, command: 'sh' });
    expect(table.size).toBe(2);
  });
});

describe('isClaudeProcess', () => {
  it('knows claude by name, through a symlink path and by the versioned binary', () => {
    expect(isClaudeProcess('claude', 'comm')).toBe(true);
    expect(isClaudeProcess('/Users/u/.local/bin/claude', 'comm')).toBe(true);
    expect(isClaudeProcess('/Users/u/.local/share/claude/versions/2.1.337', 'comm')).toBe(true);
    expect(isClaudeProcess('/bin/zsh', 'comm')).toBe(false);
    expect(isClaudeProcess('/opt/claude-tools/run', 'comm')).toBe(false);
    expect(isClaudeProcess('claude -p hi', 'args')).toBe(true);
    expect(isClaudeProcess('/home/u/.local/share/claude/versions/2.1.337 --resume', 'args')).toBe(true);
    expect(isClaudeProcess('node /x/claude.js', 'args')).toBe(false);
    expect(psColumn('darwin')).toBe('comm');
    expect(psColumn('linux')).toBe('args');
  });
});

describe('claudeRunsInChain', () => {
  // app 100 → session shell 200 → claude 300 → (versioned child 310) → Bash tool sh 400 →
  // claude 500 → hook sh 600
  const table = parseProcessTable(
    ps([
      [1, 0, 'launchd'],
      [50, 1, 'claude'], // a claude above Mindal (Mindal started from Claude Code)
      [100, 50, 'Electron'],
      [200, 100, '/bin/zsh'],
      [300, 200, '/Users/u/.local/bin/claude'],
      [310, 300, '/Users/u/.local/share/claude/versions/2.1.337'],
      [400, 310, '/bin/zsh'],
      [500, 400, 'claude'],
      [600, 500, 'sh'],
      [700, 310, 'sh'],
    ]),
  );

  it('counts separate claude runs up to the session root', () => {
    expect(claudeRunsInChain(table, 600, 'comm', 100)).toBe(2);
    // The outer claude's own hook: the launcher and its versioned child count as one.
    expect(claudeRunsInChain(table, 700, 'comm', 100)).toBe(1);
    expect(claudeRunsInChain(table, 200, 'comm', 100)).toBe(0);
  });

  it('stops at the app: a claude above Mindal does not count', () => {
    expect(claudeRunsInChain(table, 700, 'comm', 100)).toBe(1);
    expect(claudeRunsInChain(table, 700, 'comm')).toBe(2); // without the app PID the walk goes to the top
  });

  it('returns null when the chain cannot be read', () => {
    expect(claudeRunsInChain(table, 999, 'comm', 100)).toBeNull();
  });
});

describe('hookShouldReport', () => {
  const table = ps([
    [100, 1, 'node'],
    [200, 100, 'claude'],
    [300, 200, 'sh'],
    [400, 300, 'claude'],
    [500, 400, 'sh'],
  ]);
  const env = { MINDAL_APP_PID: '100' };

  it('is false only for a nested claude', () => {
    expect(hookShouldReport({ env, platform: 'darwin', startPid: 500, readTable: () => table })).toBe(false);
    expect(hookShouldReport({ env, platform: 'darwin', startPid: 300, readTable: () => table })).toBe(true);
  });

  it('reports when ps fails, the chain is broken, and always on Windows', () => {
    expect(hookShouldReport({ env, platform: 'darwin', startPid: 500, readTable: () => { throw new Error('no ps'); } })).toBe(true);
    expect(hookShouldReport({ env, platform: 'darwin', startPid: 999, readTable: () => table })).toBe(true);
    expect(hookShouldReport({ env, platform: 'win32', startPid: 500, readTable: () => table })).toBe(true);
  });

  it('reads the args column on Linux', () => {
    let asked = '';
    hookShouldReport({ env, platform: 'linux', startPid: 500, readTable: (column) => ((asked = column), table) });
    expect(asked).toBe('args');
  });
});
