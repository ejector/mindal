// `status set --hook`: the nested-claude check over a process table.
import { describe, expect, it } from 'vitest';
import { countClaudeRuns, hookShouldReport, isClaudeProcess, isJsRuntime, parseProcessTable, psColumn, sessionChain } from '../../src/cli/hook-guard';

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

  it('knows Claude Code run by a JS runtime from its script', () => {
    expect(isClaudeProcess('node /usr/local/bin/claude -p hi', 'args')).toBe(true);
    expect(isClaudeProcess('/usr/bin/node --max-old-space-size=4096 /usr/lib/node_modules/@anthropic-ai/claude-code/cli.js', 'args')).toBe(true);
    expect(isClaudeProcess('bun /home/u/.npm/_npx/1/node_modules/.bin/claude', 'args')).toBe(true);
    expect(isClaudeProcess('node /x/server.js claude', 'args')).toBe(false);
    expect(isClaudeProcess('/usr/bin/python3 /usr/local/bin/claude', 'args')).toBe(false);
    // macOS: `comm` is the runtime; the command line comes from `args`.
    expect(isClaudeProcess('/opt/homebrew/bin/node', 'comm', 'node /opt/homebrew/bin/claude')).toBe(true);
    expect(isClaudeProcess('/opt/homebrew/bin/node', 'comm', 'node /x/server.js')).toBe(false);
    expect(isClaudeProcess('/opt/homebrew/bin/node', 'comm')).toBe(false);
    expect(isJsRuntime('/opt/homebrew/bin/node', 'comm')).toBe(true);
    expect(isJsRuntime('node /x.js', 'args')).toBe(true);
    expect(isJsRuntime('/bin/zsh', 'comm')).toBe(false);
  });
});

/** `sessionChain` then `countClaudeRuns`, as `hookShouldReport` uses them. */
function runs(table: ReturnType<typeof parseProcessTable>, startPid: number, appPid?: number): number | 'outside' | null {
  const chain = sessionChain(table, startPid, appPid);
  return Array.isArray(chain) ? countClaudeRuns(chain, 'comm') : chain;
}

describe('sessionChain and countClaudeRuns', () => {
  // app 100 → session shell 200 → claude 300 (the agent, one process) → Bash tool zsh 400 →
  // claude 500 → its hook sh 600. The agent's own hook: sh 700. A `claude` started by a `claude`
  // directly (`claude rc` starts its sessions as `claude --print --sdk-url …`): 310 → hook sh 710.
  // A tmux server started in the session re-parented to launchd: 900 → zsh 910 → claude 920 → sh 930.
  const table = parseProcessTable(
    ps([
      [1, 0, 'launchd'],
      [5, 5, 'self-parented'],
      [6, 5, 'sh'],
      [50, 1, 'claude'], // a claude above Mindal (Mindal started from Claude Code)
      [100, 50, 'Electron'],
      [200, 100, '/bin/zsh'],
      [300, 200, '/Users/u/.local/share/claude/versions/2.1.337'],
      [310, 300, '/Users/u/.local/share/claude/versions/2.1.337'],
      [400, 300, '/bin/zsh'],
      [500, 400, 'claude'],
      [600, 500, 'sh'],
      [700, 300, 'sh'],
      [710, 310, 'sh'],
      [900, 1, 'tmux'],
      [910, 900, '/bin/zsh'],
      [920, 910, 'claude'],
      [930, 920, 'sh'],
    ]),
  );

  it('counts separate claude runs up to the session root', () => {
    expect(runs(table, 600, 100)).toBe(2);
    expect(runs(table, 700, 100)).toBe(1);
    // A claude started by a claude directly counts as the same run.
    expect(runs(table, 710, 100)).toBe(1);
    expect(runs(table, 200, 100)).toBe(0);
    expect(runs(table, 100, 100)).toBe(0);
  });

  it('stops at the app: a claude above Mindal does not count', () => {
    expect(runs(table, 700)).toBe(2); // without the app PID the walk goes to the top
  });

  it('is outside Mindal when the walk ends without meeting the app', () => {
    expect(runs(table, 930, 100)).toBe('outside');
    expect(runs(table, 6, 100)).toBe('outside');
    expect(runs(table, 930)).toBe(1); // without the app PID nothing tells
  });

  it('lists the chain from the start up to the session root', () => {
    const chain = sessionChain(table, 600, 100);
    expect(Array.isArray(chain) && chain.map((info) => info.pid)).toEqual([600, 500, 400, 300, 200]);
  });

  it('returns null when the chain cannot be read', () => {
    expect(runs(table, 999, 100)).toBeNull();
  });
});

describe('hookShouldReport', () => {
  const table = ps([
    [100, 1, 'node'],
    [200, 100, 'claude'],
    [300, 200, 'sh'],
    [400, 300, 'claude'],
    [500, 400, 'sh'],
    [600, 1, 'tmux'],
    [700, 600, 'sh'],
  ]);
  const env = { MINDAL_APP_PID: '100' };

  it('is false only for a nested claude and outside Mindal', () => {
    expect(hookShouldReport({ env, platform: 'darwin', startPid: 500, readTable: () => table })).toBe(false);
    expect(hookShouldReport({ env, platform: 'darwin', startPid: 300, readTable: () => table })).toBe(true);
    expect(hookShouldReport({ env, platform: 'darwin', startPid: 700, readTable: () => table })).toBe(false);
    expect(hookShouldReport({ env: {}, platform: 'darwin', startPid: 700, readTable: () => table })).toBe(true);
  });

  it('reports when ps fails, the chain is broken, and always on Windows', () => {
    expect(hookShouldReport({ env, platform: 'darwin', startPid: 500, readTable: () => { throw new Error('no ps'); } })).toBe(true);
    expect(hookShouldReport({ env, platform: 'darwin', startPid: 999, readTable: () => table })).toBe(true);
    expect(hookShouldReport({ env, platform: 'win32', startPid: 500, readTable: () => table })).toBe(true);
  });

  it('reads the args column on Linux', () => {
    const asked: string[] = [];
    hookShouldReport({ env, platform: 'linux', startPid: 500, readTable: (column) => (asked.push(column), table) });
    expect(asked).toEqual(['args']);
  });

  it('reads the command lines on macOS only for a JS runtime in the chain', () => {
    const comm = ps([
      [100, 1, 'Electron'],
      [200, 100, '/bin/zsh'],
      [300, 200, '/usr/local/bin/node'],
      [400, 300, '/bin/zsh'],
      [500, 400, '/usr/local/bin/node'],
      [600, 500, 'sh'],
    ]);
    const args = ps([
      [300, 200, 'node /usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js'],
      [500, 400, 'node /usr/local/bin/claude -p hi'],
    ]);
    const asked: string[] = [];
    const readTable = (column: 'comm' | 'args') => (asked.push(column), column === 'comm' ? comm : args);
    expect(hookShouldReport({ env, platform: 'darwin', startPid: 600, readTable })).toBe(false);
    expect(asked).toEqual(['comm', 'args']);
    asked.length = 0;
    expect(hookShouldReport({ env, platform: 'darwin', startPid: 200, readTable })).toBe(true);
    expect(asked).toEqual(['comm']);
  });
});
