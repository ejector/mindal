// `status set --hook`: the nested-agent check (Claude Code, Codex or Kiro CLI) over a process table.
import { describe, expect, it } from 'vitest';
import { countAgentRuns, hookShouldReport, isAgentProcess, isClaudeProcess, isCodexProcess, isJsRuntime, isKiroProcess, parseProcessTable, psColumn, sessionChain } from '../../src/cli/hook-guard';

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

describe('isCodexProcess', () => {
  it('knows the native codex binary by name', () => {
    // npm: node_modules/@openai/codex/vendor/<triple>/…/codex (the launcher starts it).
    expect(isCodexProcess('/opt/homebrew/lib/node_modules/@openai/codex/vendor/aarch64-apple-darwin/codex/codex', 'comm')).toBe(true);
    expect(isCodexProcess('/usr/lib/node_modules/@openai/codex/vendor/x86_64-unknown-linux-musl/bin/codex --yolo', 'args')).toBe(true);
    // Homebrew's cask link and the desktop app's bundled CLI.
    expect(isCodexProcess('/opt/homebrew/bin/codex', 'comm')).toBe(true);
    expect(isCodexProcess('/Applications/Codex.app/Contents/Resources/CodexCLI.app/Contents/MacOS/codex', 'comm')).toBe(true);
    expect(isCodexProcess('codex exec "fix it"', 'args')).toBe(true);
  });

  it('knows Codex run by a JS runtime from its script', () => {
    expect(isCodexProcess('node /usr/local/lib/node_modules/@openai/codex/bin/codex.js', 'args')).toBe(true);
    expect(isCodexProcess('node /usr/local/bin/codex --no-daemon', 'args')).toBe(true);
    expect(isCodexProcess('bun --smol /home/u/.npm/_npx/1/node_modules/@openai/codex/bin/codex.js exec hi', 'args')).toBe(true);
    // macOS: `comm` is the runtime; the command line comes from `args`.
    expect(isCodexProcess('/opt/homebrew/bin/node', 'comm', 'node /opt/homebrew/lib/node_modules/@openai/codex/bin/codex.js')).toBe(true);
    expect(isCodexProcess('/opt/homebrew/bin/node', 'comm', 'node /opt/homebrew/bin/codex')).toBe(true);
    expect(isCodexProcess('/opt/homebrew/bin/node', 'comm')).toBe(false);
  });

  it('does not take helpers, shells or other scripts for codex', () => {
    expect(isCodexProcess('/usr/lib/node_modules/@openai/codex/vendor/x86_64-unknown-linux-musl/bin/codex-linux-sandbox', 'comm')).toBe(false);
    expect(isCodexProcess('codex-linux-sandbox --sandbox-policy x', 'args')).toBe(false);
    expect(isCodexProcess('/bin/zsh', 'comm')).toBe(false);
    expect(isCodexProcess('node /x/server.js codex', 'args')).toBe(false);
    expect(isCodexProcess('/usr/bin/python3 /usr/local/bin/codex', 'args')).toBe(false);
    expect(isCodexProcess('/opt/homebrew/bin/node', 'comm', 'node /x/codex.js')).toBe(false);
  });

  it('isAgentProcess is Claude Code, Codex or Kiro CLI', () => {
    expect(isAgentProcess('claude', 'comm')).toBe(true);
    expect(isAgentProcess('/opt/homebrew/bin/codex', 'comm')).toBe(true);
    expect(isAgentProcess('/Users/u/.local/bin/kiro-cli', 'comm')).toBe(true);
    expect(isAgentProcess('/bin/zsh', 'comm')).toBe(false);
  });
});

/** Kiro CLI 3.14.0's runtime folder on macOS, as measured: its path has a space. */
const KIRO_RUNTIME = '/Users/u/Library/Application Support/kiro-cli/runtime/3.14.0-16362ad33f480ad8';
/** The same folder on Linux: assumed, not measured; its path has no space, so `args` shows the runtime. */
const KIRO_RUNTIME_LINUX = '/home/u/.local/share/kiro-cli/runtime/3.14.0-16362ad33f480ad8';
/** The command lines of Kiro's `bun` (no script) and `node`, as `ps` shows them on macOS. */
const kiroBunArgs = (runtime: string) => `${runtime}/bun --aot-program-file=${runtime}/aot/bun`;
const kiroNodeArgs = (runtime: string) =>
  `${runtime}/node --experimental-wasm-modules ${runtime}/kas/node_modules/@kiro/agent/dist/server/acp-server.js --transport=stdio --auth=acp-callback`;
/** `bun` with a script: Kiro's fallback, from its source, not seen running. */
const kiroBunFallbackArgs = (runtime: string) => `${runtime}/bun ${runtime}/tui.js`;

describe('isKiroProcess', () => {
  it('knows kiro-cli by name', () => {
    expect(isKiroProcess('kiro-cli', 'comm')).toBe(true);
    expect(isKiroProcess('/Users/u/.local/bin/kiro-cli', 'comm')).toBe(true);
    expect(isKiroProcess('/Applications/Kiro CLI.app/Contents/MacOS/kiro-cli', 'comm')).toBe(true);
    expect(isKiroProcess('/home/u/.local/bin/kiro-cli chat "fix it"', 'args')).toBe(true);
  });

  it('does not take its runtime, shells or other programs for kiro-cli', () => {
    for (const runtime of [KIRO_RUNTIME, KIRO_RUNTIME_LINUX]) {
      for (const [name, args] of [['bun', kiroBunArgs(runtime)], ['bun', kiroBunFallbackArgs(runtime)], ['node', kiroNodeArgs(runtime)]] as const) {
        const comm = `${runtime}/${name}`;
        expect(isJsRuntime(comm, 'comm')).toBe(true);
        expect(isKiroProcess(comm, 'comm')).toBe(false);
        expect(isAgentProcess(comm, 'comm', args)).toBe(false);
        // In `args` a program's path ends at its first space: only the Linux folder gets to the script check.
        expect(isJsRuntime(args, 'args')).toBe(runtime === KIRO_RUNTIME_LINUX);
        expect(isKiroProcess(args, 'args')).toBe(false);
        expect(isAgentProcess(args, 'args')).toBe(false);
      }
    }
    expect(isKiroProcess('/bin/zsh', 'comm')).toBe(false);
    expect(isKiroProcess('vim kiro-cli', 'args')).toBe(false);
    expect(isKiroProcess('kiro-cli-helper', 'comm')).toBe(false);
  });
});

/** `sessionChain` then `countAgentRuns`, as `hookShouldReport` uses them. */
function runs(table: ReturnType<typeof parseProcessTable>, startPid: number, appPid?: number): number | 'outside' | null {
  const chain = sessionChain(table, startPid, appPid);
  return Array.isArray(chain) ? countAgentRuns(chain, 'comm') : chain;
}

describe('sessionChain and countAgentRuns', () => {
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

  // Codex chains: app 100 → zsh 200 → the native codex 300 → its hook sh 310; an npm install's
  // launcher node 400 → native codex 410 → hook sh 420; claude 500 → Bash tool zsh 510 → codex 520
  // (`codex exec`) → hook sh 530; codex 600 → its command shell zsh 610 → claude 620 → hook sh 630.
  // Codex execs its command shell and sandbox wrappers, so an agent it starts is its direct child:
  // codex 700 → claude 720 → hook sh 730; codex 800 → launcher node 810 → native codex 820 → hook sh 830.
  const codex = parseProcessTable(
    ps([
      [100, 1, 'Electron'],
      [200, 100, '/bin/zsh'],
      [300, 200, '/opt/homebrew/bin/codex'],
      [310, 300, '/bin/sh'],
      [400, 200, '/opt/homebrew/bin/node'],
      [410, 400, '/opt/homebrew/lib/node_modules/@openai/codex/vendor/aarch64-apple-darwin/codex/codex'],
      [420, 410, '/bin/sh'],
      [500, 200, 'claude'],
      [510, 500, '/bin/zsh'],
      [520, 510, '/opt/homebrew/bin/codex'],
      [530, 520, '/bin/sh'],
      [600, 200, '/opt/homebrew/bin/codex'],
      [610, 600, '/bin/zsh'],
      [620, 610, 'claude'],
      [630, 620, '/bin/sh'],
      [700, 200, '/opt/homebrew/bin/codex'],
      [720, 700, 'claude'],
      [730, 720, '/bin/sh'],
      [800, 200, '/opt/homebrew/bin/codex'],
      [810, 800, '/opt/homebrew/bin/node'],
      [820, 810, '/opt/homebrew/lib/node_modules/@openai/codex/vendor/aarch64-apple-darwin/codex/codex'],
      [830, 820, '/bin/sh'],
    ]),
  );
  const launcher = 'node /opt/homebrew/lib/node_modules/@openai/codex/bin/codex.js';
  /** The chain from `startPid`, copied, with the launcher's command line on `launcherPid`. */
  function withLauncher(startPid: number, launcherPid: number) {
    const chain = sessionChain(codex, startPid, 100);
    if (!Array.isArray(chain)) throw new Error('no chain');
    return chain.map((info) => (info.pid === launcherPid ? { ...info, args: launcher } : { ...info }));
  }

  it('counts codex runs as agent runs, mixed with claude', () => {
    expect(runs(codex, 310, 100)).toBe(1);
    // The launcher's node is no agent without its command line; with it, it counts with the binary.
    expect(runs(codex, 420, 100)).toBe(1);
    expect(countAgentRuns(withLauncher(420, 400), 'comm')).toBe(1);
    expect(codex.get(400)?.args).toBeUndefined();
    expect(runs(codex, 530, 100)).toBe(2);
    expect(runs(codex, 630, 100)).toBe(2);
  });

  it('starts a run for an agent directly under codex: no shell is left between them', () => {
    expect(runs(codex, 730, 100)).toBe(2);
    // `codex exec` run by Codex: native codex → launcher → native codex.
    expect(runs(codex, 830, 100)).toBe(2);
    expect(countAgentRuns(withLauncher(830, 810), 'comm')).toBe(2);
  });

  it('continues a run only for claude under claude and the native codex under its launcher', () => {
    const chain = (rows: Array<[number, string, string?]>) =>
      rows.map(([pid, command, args], i) => ({ pid, ppid: rows[i + 1]?.[0] ?? 1, command, args }));
    expect(countAgentRuns(chain([[2, 'claude'], [3, 'claude']]), 'comm')).toBe(1);
    expect(countAgentRuns(chain([[2, '/opt/homebrew/bin/codex'], [3, '/opt/homebrew/bin/node', launcher]]), 'comm')).toBe(1);
    expect(countAgentRuns(chain([[2, '/opt/homebrew/bin/codex'], [3, '/opt/homebrew/bin/codex']]), 'comm')).toBe(2);
    expect(countAgentRuns(chain([[2, 'claude'], [3, '/opt/homebrew/bin/node', launcher]]), 'comm')).toBe(2);
    expect(countAgentRuns(chain([[2, '/opt/homebrew/bin/node', launcher], [3, '/opt/homebrew/bin/codex']]), 'comm')).toBe(2);
    expect(countAgentRuns(chain([[2, '/opt/homebrew/bin/codex'], [3, 'claude']]), 'comm')).toBe(2);
    // Linux `args`: the same rules from the command lines.
    expect(countAgentRuns(chain([[2, '/usr/lib/node_modules/@openai/codex/vendor/x86_64-unknown-linux-musl/bin/codex'], [3, 'node /usr/lib/node_modules/@openai/codex/bin/codex.js']]), 'args')).toBe(1);
    expect(countAgentRuns(chain([[2, 'claude -p hi'], [3, 'codex --yolo']]), 'args')).toBe(2);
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

  it('is false only for a nested agent and outside Mindal', () => {
    expect(hookShouldReport({ env, platform: 'darwin', startPid: 500, readTable: () => table })).toBe(false);
    expect(hookShouldReport({ env, platform: 'darwin', startPid: 300, readTable: () => table })).toBe(true);
    expect(hookShouldReport({ env, platform: 'darwin', startPid: 700, readTable: () => table })).toBe(false);
    expect(hookShouldReport({ env: {}, platform: 'darwin', startPid: 700, readTable: () => table })).toBe(true);
  });

  it('is false for a codex under a claude (and the reverse), true for a codex alone, false outside Mindal', () => {
    const agents = ps([
      [100, 1, 'Electron'],
      [200, 100, '/bin/zsh'],
      [300, 200, 'claude'],
      [310, 300, '/bin/zsh'],
      [320, 310, '/opt/homebrew/bin/codex'],
      [330, 320, '/bin/sh'],
      [400, 200, '/opt/homebrew/bin/codex'],
      [410, 400, '/bin/sh'],
      [420, 400, '/bin/zsh'],
      [430, 420, 'claude'],
      [440, 430, 'sh'],
      [500, 1, '/opt/homebrew/bin/codex'], // Codex's background app-server, outside Mindal's tree
      [510, 500, '/bin/sh'],
    ]);
    const report = (startPid: number) => hookShouldReport({ env, platform: 'darwin', startPid, readTable: () => agents });
    expect(report(330)).toBe(false);
    expect(report(440)).toBe(false);
    expect(report(410)).toBe(true);
    expect(report(510)).toBe(false);
  });

  it('reads the launcher command line on macOS: launcher → codex is one run, codex → launcher → codex two', () => {
    const comm = ps([
      [100, 1, 'Electron'],
      [200, 100, '/bin/zsh'],
      [300, 200, '/opt/homebrew/bin/node'],
      [310, 300, '/opt/homebrew/lib/node_modules/@openai/codex/vendor/aarch64-apple-darwin/codex/codex'],
      [320, 310, '/bin/sh'],
      [400, 200, '/opt/homebrew/bin/codex'],
      [410, 400, '/opt/homebrew/bin/node'],
      [420, 410, '/opt/homebrew/lib/node_modules/@openai/codex/vendor/aarch64-apple-darwin/codex/codex'],
      [430, 420, '/bin/sh'],
    ]);
    const args = ps([
      [300, 200, 'node /opt/homebrew/lib/node_modules/@openai/codex/bin/codex.js'],
      [410, 400, 'node /opt/homebrew/lib/node_modules/@openai/codex/bin/codex.js exec hi'],
    ]);
    const asked: string[] = [];
    const readTable = (column: 'comm' | 'args') => (asked.push(column), column === 'comm' ? comm : args);
    expect(hookShouldReport({ env, platform: 'darwin', startPid: 320, readTable })).toBe(true);
    expect(asked).toEqual(['comm', 'args']);
    asked.length = 0;
    expect(hookShouldReport({ env, platform: 'darwin', startPid: 430, readTable })).toBe(false);
    expect(asked).toEqual(['comm', 'args']);
  });

  it('counts kiro-cli, its bun and its node as one run, and a claude or codex below it as a second', () => {
    // app 100 → zsh 200 → kiro-cli 300 → bun 310 → node 320 → a tool's or hook's shell 330, under
    // which run claude 400 → hook sh 410, codex 500 → hook sh 510, and Codex's npm launcher
    // 600 → codex 610 → hook sh 620.
    const rows = (runtime: string): Array<[pid: number, ppid: number, comm: string, args?: string]> => [
      [100, 1, 'Electron'],
      [200, 100, '/bin/zsh'],
      [300, 200, '/Users/u/.local/bin/kiro-cli', '/Users/u/.local/bin/kiro-cli chat hi'],
      [310, 300, `${runtime}/bun`, kiroBunArgs(runtime)],
      [320, 310, `${runtime}/node`, kiroNodeArgs(runtime)],
      [330, 320, '/bin/sh', '/bin/sh -c x'],
      [400, 330, 'claude', 'claude -p hi'],
      [410, 400, '/bin/sh'],
      [500, 330, '/opt/homebrew/bin/codex', 'codex exec hi'],
      [510, 500, '/bin/sh'],
      [600, 330, '/opt/homebrew/bin/node', 'node /opt/homebrew/lib/node_modules/@openai/codex/bin/codex.js'],
      [610, 600, '/opt/homebrew/lib/node_modules/@openai/codex/vendor/aarch64-apple-darwin/codex/codex'],
      [620, 610, '/bin/sh'],
    ];
    const tableOf = (runtime: string) => (column: 'comm' | 'args') =>
      ps(rows(runtime).map(([pid, ppid, comm, args]) => [pid, ppid, column === 'comm' ? comm : (args ?? comm)]));
    for (const [platform, runtime] of [['darwin', KIRO_RUNTIME], ['linux', KIRO_RUNTIME_LINUX]] as const) {
      const report = (startPid: number) => hookShouldReport({ env, platform, startPid, readTable: tableOf(runtime) });
      expect(report(330)).toBe(true);
      expect(report(410)).toBe(false);
      expect(report(510)).toBe(false);
      expect(report(620)).toBe(false);
    }
    // `true` above could also be no run at all: the exact counts.
    for (const [column, runtime] of [['comm', KIRO_RUNTIME], ['args', KIRO_RUNTIME_LINUX]] as const) {
      const readTable = tableOf(runtime);
      const args = parseProcessTable(readTable('args'));
      const count = (startPid: number) => {
        const chain = sessionChain(parseProcessTable(readTable(column)), startPid, 100);
        if (!Array.isArray(chain)) throw new Error('no chain');
        return countAgentRuns(chain.map((info) => ({ ...info, args: args.get(info.pid)?.command })), column);
      };
      expect([330, 410, 510, 620].map(count)).toEqual([1, 2, 2, 2]);
    }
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
