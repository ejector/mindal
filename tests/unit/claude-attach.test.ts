// `claude attach <ref>` clients: parsing their command lines, matching refs, and the Mindal
// sessions they run in.
import { describe, expect, it } from 'vitest';
import { agentSessions, attachedSessions, isClaudeCommandLine, isCodexCommandLine, isKiroCommandLine, parseClaudeAttach, refMatches, splitCommandLine } from '../../src/core/claude-attach';
import type { ProcessEntry } from '../../src/core/process-table';

const UUID = '9cb27d19-0cfd-4a2b-8c3d-1234567890ab';
const JOB = '9cb27d19';

describe('splitCommandLine', () => {
  it('splits on whitespace and groups double-quoted words', () => {
    expect(splitCommandLine('a  b\tc')).toEqual(['a', 'b', 'c']);
    expect(splitCommandLine('"C:\\Program Files\\claude.exe" attach 9cb27d19')).toEqual(['C:\\Program Files\\claude.exe', 'attach', '9cb27d19']);
    expect(splitCommandLine('x ""')).toEqual(['x', '']);
    expect(splitCommandLine('')).toEqual([]);
  });
});

describe('parseClaudeAttach', () => {
  it.each([
    ['claude attach 9cb27d19', '9cb27d19'],
    ['/usr/local/bin/claude attach 9cb27d19', '9cb27d19'],
    [`/Users/me/.local/bin/claude attach ${UUID}`, UUID],
    ['/Users/me/.local/share/claude/versions/2.1.341 attach 9cb27d19', '9cb27d19'],
    ['C:\\Users\\me\\.local\\bin\\claude.exe attach 9cb27d19', '9cb27d19'],
    ['"C:\\Program Files\\Claude\\claude.exe" attach 9cb27d19', '9cb27d19'],
    ['"C:\\Users\\me\\.local\\share\\claude\\versions\\2.1.341" attach 9CB27D19', '9CB27D19'],
    ['node /usr/local/bin/claude attach 9cb27d19', '9cb27d19'],
    ['/opt/node/bin/node --no-warnings /usr/lib/node_modules/@anthropic-ai/claude-code/cli.js attach 9cb27d19', '9cb27d19'],
    ['"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js" attach 9cb27d19', '9cb27d19'],
    ['bun /home/me/.bun/bin/claude attach 9cb27d19', '9cb27d19'],
    ['claude --debug attach 9cb27d19', '9cb27d19'],
    ['claude --model haiku attach 9cb27d19', '9cb27d19'],
    ['claude --model=haiku attach --verbose 9cb27d19', '9cb27d19'],
    ['claude --settings /tmp/s.json --add-dir /tmp attach 9cb27d19', '9cb27d19'],
    ['claude attach --model haiku 9cb27d19', '9cb27d19'],
    ['claude attach 9cb27d19 --verbose', '9cb27d19'],
    ['claude attach --foo=bar 9cb27d19', '9cb27d19'],
    // Known limit: `ps` prints `claude "attach 9cb27d19"` (a one-word prompt) the same way.
  ])('%s → %s', (line, ref) => {
    expect(parseClaudeAttach(line)).toBe(ref);
  });

  it.each([
    'claude',
    'claude attach',
    'claude --resume 9cb27d19',
    'claude agents',
    // What `ps` shows for `claude -p "please attach 9cb27d19"`: a prompt, not a subcommand.
    'claude -p please attach 9cb27d19',
    'claude --verbose please attach 9cb27d19',
    'claude bg-spare attach 9cb27d19',
    // What `ps` shows for `claude "attach 9cb27d19 to the ticket"`: more than one word after `attach`.
    'claude attach 9cb27d19 to the ticket',
    'claude attach 9cb27d19 9cb27d19',
    // An option not known here given its value as the next word: two words, not taken as a ref.
    'claude attach --foo bar 9cb27d19',
    'claude-wrapper attach 9cb27d19',
    '/usr/bin/git attach 9cb27d19',
    'node /tmp/server.js attach 9cb27d19',
    'node',
    'bash -c claude attach 9cb27d19',
    'vim claude',
    '/opt/versions/2.1.341 attach 9cb27d19',
    '',
  ])('%s → null', (line) => {
    expect(parseClaudeAttach(line)).toBeNull();
  });
});

describe('isClaudeCommandLine', () => {
  it.each([
    '/usr/local/bin/claude bg-spare 9cb27d19',
    'claude',
    '/Users/me/.local/share/claude/versions/2.1.341 bg-spare',
    '"C:\\Program Files\\Claude\\claude.exe" bg-spare',
    'node --no-warnings /usr/lib/node_modules/@anthropic-ai/claude-code/cli.js bg-spare',
    'bun /opt/bin/claude',
  ])('Claude Code: %s', (line) => {
    expect(isClaudeCommandLine(line)).toBe(true);
  });

  it.each(['', '/usr/bin/python3 claude', 'node server.js claude', 'node', '/bin/bash -c claude', 'claude-helper'])('not Claude Code: %s', (line) => {
    expect(isClaudeCommandLine(line)).toBe(false);
  });
});

describe('isCodexCommandLine', () => {
  it.each([
    'codex exec "fix it"',
    '/usr/lib/node_modules/@openai/codex/vendor/x86_64-unknown-linux-musl/bin/codex --yolo',
    '"C:\\Program Files\\Codex\\codex.exe"',
    'node /usr/local/lib/node_modules/@openai/codex/bin/codex.js',
    'bun --smol /usr/local/bin/codex',
  ])('Codex: %s', (line) => {
    expect(isCodexCommandLine(line)).toBe(true);
  });

  it.each(['', 'codex-linux-sandbox --sandbox-policy x', 'node /x/server.js codex', 'node /x/codex.js', 'vim codex', 'claude'])(
    'not Codex: %s',
    (line) => {
      expect(isCodexCommandLine(line)).toBe(false);
    },
  );
});

/** Kiro CLI 3.14.0's runtime folder on macOS, as measured: `ps` prints its space unquoted. */
const KIRO_RUNTIME = '/Users/u/Library/Application Support/kiro-cli/runtime/3.14.0-16362ad33f480ad8';
const KIRO_BUN = `${KIRO_RUNTIME}/bun --aot-program-file=${KIRO_RUNTIME}/aot/bun`;
const KIRO_NODE = `${KIRO_RUNTIME}/node --experimental-wasm-modules ${KIRO_RUNTIME}/kas/node_modules/@kiro/agent/dist/server/acp-server.js --transport=stdio --auth=acp-callback`;
/** `bun` with a script: Kiro's fallback, from its source, not seen running. */
const KIRO_BUN_FALLBACK = `${KIRO_RUNTIME}/bun ${KIRO_RUNTIME}/tui.js`;

describe('isKiroCommandLine', () => {
  it.each(['kiro-cli', '/Users/u/.local/bin/kiro-cli chat "fix it"', '"C:\\Program Files\\Kiro CLI\\kiro-cli.exe" chat'])('Kiro CLI: %s', (line) => {
    expect(isKiroCommandLine(line)).toBe(true);
  });

  it.each(['', KIRO_BUN, KIRO_BUN_FALLBACK, KIRO_NODE, 'vim kiro-cli', '/bin/bash -c kiro-cli', 'kiro-cli-helper', 'claude'])('not Kiro CLI: %s', (line) => {
    expect(isKiroCommandLine(line)).toBe(false);
  });
});

describe('refMatches', () => {
  it('matches the job id and UUID prefixes of 8+ characters, in any case', () => {
    expect(refMatches(JOB, UUID, JOB)).toBe(true);
    expect(refMatches(JOB, undefined, JOB)).toBe(true);
    expect(refMatches(JOB, UUID, undefined)).toBe(true);
    expect(refMatches(UUID, UUID, JOB)).toBe(true);
    expect(refMatches(UUID.toUpperCase(), UUID, JOB)).toBe(true);
    expect(refMatches('9cb27d19-0c', UUID, undefined)).toBe(true);
  });

  it('rejects short prefixes, other sessions and empty refs', () => {
    expect(refMatches('9cb27d1', UUID, undefined)).toBe(false);
    expect(refMatches('9cb', UUID, JOB)).toBe(false);
    expect(refMatches('aaaaaaaa', UUID, JOB)).toBe(false);
    expect(refMatches(`${UUID}0`, UUID, JOB)).toBe(false);
    expect(refMatches(UUID, undefined, JOB)).toBe(false);
    expect(refMatches('', UUID, JOB)).toBe(false);
  });
});

describe('attachedSessions', () => {
  const row = (pid: number, ppid: number, commandLine: string): ProcessEntry => ({ pid, ppid, commandLine });
  const table: ProcessEntry[] = [
    row(1, 0, '/sbin/launchd'),
    row(100, 1, 'mindal'),
    row(200, 100, '/bin/zsh -il'), // session A's shell
    row(201, 200, `claude attach ${JOB}`),
    row(300, 100, '/bin/bash'), // session B's shell
    row(301, 300, 'tmux'),
    row(302, 301, `node /usr/local/bin/claude attach ${UUID.slice(0, 12)}`),
    row(400, 100, '/bin/bash'), // session C: attached to another Claude session
    row(401, 400, 'claude attach aaaaaaaa'),
    row(500, 100, '/bin/bash'), // session D: nothing attached
    row(600, 1, `claude attach ${JOB}`), // a client outside Mindal
    row(700, 100, `claude attach ${JOB}`), // session E: an exec session, the client is its root
  ];
  const roots = new Map([
    ['s_a', 200],
    ['s_b', 300],
    ['s_c', 400],
    ['s_d', 500],
    ['s_e', 700],
  ]);

  it('finds the sessions whose PTY has a matching client, in the order of the roots', () => {
    expect(attachedSessions(table, roots, UUID, JOB)).toEqual(['s_a', 's_b', 's_e']);
    expect(attachedSessions(table, roots, undefined, JOB)).toEqual(['s_a', 's_e']);
    expect(attachedSessions(table, roots, undefined, 'aaaaaaaa')).toEqual(['s_c']);
    expect(attachedSessions(table, roots, 'bbbbbbbb-0000', 'bbbbbbbb')).toEqual([]);
  });

  it('survives parent cycles and pids missing from the table', () => {
    const cyclic = [row(10, 11, `claude attach ${JOB}`), row(11, 10, 'sh'), row(20, 99, `claude attach ${JOB}`)];
    expect(attachedSessions(cyclic, new Map([['s_x', 50]]), UUID, JOB)).toEqual([]);
    expect(attachedSessions([], roots, UUID, JOB)).toEqual([]);
  });
});

describe('agentSessions', () => {
  it('finds the sessions where Claude Code or Codex runs, attached or not', () => {
    const row = (pid: number, ppid: number, commandLine: string): ProcessEntry => ({ pid, ppid, commandLine });
    const table = [
      row(200, 1, '/bin/zsh'),
      row(201, 200, `claude attach ${JOB}`),
      row(300, 1, '/bin/zsh'),
      row(301, 300, 'claude'),
      row(400, 1, 'codex'),
      row(500, 1, '/bin/zsh'),
      row(501, 500, 'vim claude'),
      row(600, 1, 'claude'),
    ];
    const roots = new Map([
      ['s_d', 500],
      ['s_c', 400],
      ['s_b', 300],
      ['s_a', 200],
    ]);
    expect(agentSessions(table, roots)).toEqual(['s_c', 's_b', 's_a']);
  });

  it('finds the sessions where Kiro CLI runs, in a shell or as the root', () => {
    const row = (pid: number, ppid: number, commandLine: string): ProcessEntry => ({ pid, ppid, commandLine });
    const table = [
      row(200, 1, '/bin/zsh'),
      row(201, 200, '/Users/u/.local/bin/kiro-cli chat hi'),
      row(202, 201, KIRO_BUN),
      row(203, 202, KIRO_NODE),
      row(300, 1, 'kiro-cli'),
      row(400, 1, '/bin/zsh'),
      row(401, 400, 'vim kiro-cli'),
    ];
    const roots = new Map([
      ['s_c', 400],
      ['s_b', 300],
      ['s_a', 200],
    ]);
    expect(agentSessions(table, roots)).toEqual(['s_b', 's_a']);
  });
});
