// The `mindal` CLI without a server: parsing, help, exit codes, output formatting and socket
// discovery.
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connectDiscovered, dataDirFrom, defaultDataDir, discoverSocket, MindalClient, NotRunningError, RemoteError } from '../../src/cli/client';
import {
  COMMANDS,
  commandHelp,
  EXIT,
  exitCodeFor,
  formatSessions,
  formatTable,
  formatWorkspaces,
  hookObject,
  isEphemeralHook,
  isPromptSubmit,
  leavesOnlyShells,
  parseArgs,
  parseItemsOption,
  parseStatusList,
  reportedBarItems,
  reportedLimits,
  runCli,
  sessionEndKeepsBar,
  UsageError,
  viewTarget,
  type Parsed,
} from '../../src/cli/main';
import { barText, parseBarItems } from '../../src/core/bar';
import { SHELL_CHOICES } from '../../src/core/shell';
import type { Session } from '../../src/core/protocol';
import { claudeEnv } from '../test-env';

const root = mkdtempSync(join(tmpdir(), 'mindal-cli-unit-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function command(argv: string[]): Extract<Parsed, { kind: 'command' }> {
  const parsed = parseArgs(argv);
  if (parsed.kind !== 'command') throw new Error('expected a command');
  return parsed;
}

function usage(argv: string[]): UsageError {
  try {
    parseArgs(argv);
  } catch (error) {
    if (error instanceof UsageError) return error;
    throw error;
  }
  throw new Error(`no usage error for ${argv.join(' ')}`);
}

describe('move commands', () => {
  const notConnected = async (_method: string, _params?: Record<string, unknown>): Promise<unknown> => {
    throw new Error('connected');
  };
  async function runMove(argv: string[], call = notConnected) {
    const parsed = command(argv);
    return parsed.command.run({
      args: parsed.args,
      options: parsed.options,
      json: false,
      env: {},
      cwd: '/',
      print: () => undefined,
      warn: () => undefined,
      readStdin: async () => '',
      call,
      connection: async () => {
        throw new Error('connected');
      },
    });
  }

  it('lists --to, --before and --after in the help', () => {
    for (const noun of ['workspace', 'session']) {
      const help = commandHelp(command([noun, 'move', 'x']).command);
      expect(help).toContain('--to <N|last>');
      expect(help).toContain('--before <X>');
      expect(help).toContain('--after <X>');
    }
  });

  it('checks the position options before connecting', async () => {
    const bad = [
      ['workspace', 'move', 'a'],
      ['workspace', 'move', 'a', '--to', '1', '--before', 'b'],
      ['workspace', 'move', 'a', '--before', 'b', '--after', 'c'],
      ['workspace', 'move', 'a', '--to', '0'],
      ['workspace', 'move', 'a', '--to', '-1'],
      ['workspace', 'move', 'a', '--to', 'x'],
      ['workspace', 'move', 'a', '--to', '1.5'],
      ['session', 'move', 's_ab12'],
      ['session', 'move', 's_ab12', '--to', 'first'],
      ['session', 'move', 's_ab12', '--workspace', 'w'],
      ['session', 'move', 's_ab12', '--to-workspace', ''],
      ['session', 'move', 's_ab12', '--to-workspace', ' ', '--to', '1'],
      ['session', 'move', 's_ab12', '--to-workspace', 'w', '--to', '0'],
      ['session', 'move', 's_ab12', '--to-workspace', 'w', '--before', ''],
      ['session', 'move', 's_ab12', '--to-workspace', 'w', '--to', '1', '--after', 'b'],
      ['session', 'move', 's_ab12', '--to-workspace', 'w', '--before', 'a', '--after', 'b'],
    ];
    for (const argv of bad) {
      await expect(runMove(argv), argv.join(' ')).rejects.toBeInstanceOf(UsageError);
    }
    // A good one gets as far as connecting.
    for (const argv of [['workspace', 'move', 'a', '--to', 'last'], ['session', 'move', 's_ab12', '--after', 'b']]) {
      await expect(runMove(argv)).rejects.toThrow('connected');
    }
  });

  it('session move --to-workspace sends toWorkspace, with a place only when given', async () => {
    const sent: unknown[] = [];
    const call = async (method: string, params?: Record<string, unknown>) => sent.push([method, params]);
    await runMove(['session', 'move', 's_ab12', '--to-workspace', 'demo'], call);
    await runMove(['session', 'move', 'worker', '--workspace', 'old', '--to-workspace', 'demo', '--to', '2'], call);
    await runMove(['session', 'move', 's_ab12', '--to-workspace', 'demo', '--before', 'x'], call);
    expect(sent).toEqual([
      ['session.move', { session: 's_ab12', toWorkspace: 'demo' }],
      ['session.move', { session: 'worker', workspace: 'old', toWorkspace: 'demo', to: 2 }],
      ['session.move', { session: 's_ab12', toWorkspace: 'demo', before: 'x' }],
    ]);
    expect(commandHelp(command(['session', 'move', 'x']).command)).toContain('--to-workspace <W>');
  });
});

describe('session new --shell', () => {
  /** Runs `session new` with a fake connection; returns the params of `session.create`. */
  async function created(argv: string[]): Promise<Record<string, unknown>> {
    const parsed = command(['session', 'new', '--workspace', 'w', ...argv]);
    let params: Record<string, unknown> | undefined;
    await parsed.command.run({
      args: parsed.args,
      options: parsed.options,
      json: false,
      env: {},
      cwd: '/',
      print: () => undefined,
      warn: () => undefined,
      readStdin: async () => '',
      call: async (method: string, given?: unknown) => {
        if (method !== 'session.create') throw new Error(`unexpected ${method}`);
        params = given as Record<string, unknown>;
        return { id: 's_new' };
      },
      connection: async () => {
        throw new Error('connected');
      },
    });
    if (!params) throw new Error('session.create not called');
    return params;
  }

  it('sends the value as given as shell, and nothing without it', async () => {
    expect(await created(['--shell', 'git-bash'])).toMatchObject({ workspace: 'w', shell: 'git-bash' });
    expect(await created(['--shell', '"/opt/my shell/bin/zsh" -l'])).toMatchObject({ shell: '"/opt/my shell/bin/zsh" -l' });
    expect(await created(['--shell', 'default', '--split-of', 's_ab12'])).toMatchObject({ shell: 'default', splitOf: 's_ab12' });
    expect(await created([])).not.toHaveProperty('shell');
  });

  it('refuses --shell with --exec and an empty --shell before connecting', async () => {
    await expect(created(['--shell', 'cmd', '--exec', 'npm test'])).rejects.toThrow(new UsageError('Give either --exec or --shell, not both', 'mindal session new'));
    await expect(created(['--shell', ''])).rejects.toThrow('--shell needs a shell');
    await expect(created(['--shell', '  '])).rejects.toBeInstanceOf(UsageError);
  });

  it('lists the shell values in the help and says the setting is used without it', () => {
    const help = commandHelp(command(['session', 'new', '--workspace', 'w']).command);
    expect(help).toContain('[--exec <command> | --shell <shell>]');
    expect(help).toMatch(/--shell <shell>\s+run this shell instead of the terminal.shell setting/);
    // Every choice, in order, in the option's line and in the details.
    const choices = SHELL_CHOICES.join(', ');
    expect(help).toMatch(new RegExp(`--shell <shell>\\s+run this shell[^\\n]*setting: ${choices}, or a shell's path`));
    expect(help).toContain('The shell is the terminal.shell setting');
    const flat = help.replace(/\s+/g, ' ');
    expect(flat).toContain(`or the shell of --shell: ${choices.replace('default', 'default (the login shell; PowerShell on Windows)')} (the last four only on Windows)`);
    expect(flat).toContain('A --shell that cannot be found is an error and no session is made');
    expect(flat).toContain('A --split-of session without --shell gets the --shell of the session it splits, if it had one; if that shell is no longer found, it starts the default shell with a notice');
  });
});

describe("session new's workspace", () => {
  // The calling session s_me started in ws_old and is now in ws_new; s_left stayed behind.
  const inside = { MINDAL_SESSION_ID: 's_me', MINDAL_WORKSPACE_ID: 'ws_old' };
  const homes: Record<string, string> = { s_me: 'ws_new', s_left: 'ws_old', s_far: 'ws_far' };

  interface Run {
    /** The params of `session.create`. */
    created: Record<string, unknown> | undefined;
    methods: string[];
    warned: string[];
  }

  /** Runs `session new` over a fake Mindal with the sessions of `sessions` (ID → workspace) and the workspaces `open`. */
  async function run(argv: string[], env: Record<string, string>, sessions = homes, open = ['old', 'new', 'far']): Promise<Run> {
    const parsed = command(['session', 'new', ...argv]);
    const result: Run = { created: undefined, methods: [], warned: [] };
    const checkOpen = (ref: unknown): void => {
      if (!open.includes(String(ref).replace('ws_', ''))) throw new RemoteError({ code: 'not_found', message: `Workspace not found: ${String(ref)}` });
    };
    await parsed.command.run({
      args: parsed.args,
      options: parsed.options,
      json: false,
      env,
      cwd: '/',
      print: () => undefined,
      warn: (line) => result.warned.push(line),
      readStdin: async () => '',
      call: async (method: string, params?: Record<string, unknown>) => {
        result.methods.push(method);
        if (method === 'workspace.list') return open.map((name) => ({ id: `ws_${name}`, name }));
        if (method === 'session.get') {
          if (params?.workspace !== undefined) checkOpen(params.workspace);
          const id = String(params?.session);
          const workspace = sessions[id];
          if (workspace === undefined || (params?.workspace !== undefined && params.workspace !== workspace)) {
            throw new RemoteError({ code: 'not_found', message: `Session not found: ${id}` });
          }
          return { id, workspace };
        }
        if (method !== 'session.create') throw new Error(`unexpected ${method}`);
        checkOpen(params?.workspace);
        result.created = params;
        return { id: 's_made' };
      },
      connection: async () => {
        throw new Error('connected');
      },
    });
    return result;
  }

  it("is the calling session's current one without --workspace", async () => {
    const plain = await run([], inside);
    expect(plain.created).toEqual({ workspace: 'ws_new', owner: 's_me', parent: 's_me' });
    expect(plain.warned).toEqual([]);
    expect((await run(['--top'], inside)).created).toEqual({ workspace: 'ws_new', owner: 's_me', top: true });
    // Names are looked up there.
    expect((await run(['--split-of', 'tester'], inside)).created).toEqual({ workspace: 'ws_new', owner: 's_me', splitOf: 'tester' });
  });

  it('is that of the --split-of session, else of the --parent session, given by ID', async () => {
    expect((await run(['--split-of', 's_far'], inside)).created).toEqual({ workspace: 'ws_far', owner: 's_me', splitOf: 's_far' });
    expect((await run(['--parent', 's_far'], inside)).created).toEqual({ workspace: 'ws_far', owner: 's_me', parent: 's_far' });
    expect((await run(['--split-of', 'tester', '--parent', 's_far'], inside)).created).toMatchObject({ workspace: 'ws_far', splitOf: 'tester', parent: 's_far' });
    // --split-of decides; a parent of another workspace is then not found.
    await expect(run(['--split-of', 's_far', '--parent', 's_left'], inside)).rejects.toThrow('Session not found: s_left');
  });

  it("takes the variable's value with a session given by ID as that session's workspace, without a note", async () => {
    for (const open of [['old', 'new', 'far'], ['new', 'far']]) {
      const split = await run(['--workspace', 'ws_old', '--split-of', 's_me'], inside, homes, open);
      expect(split.created).toEqual({ workspace: 'ws_new', owner: 's_me', splitOf: 's_me' });
      expect(split.warned).toEqual([]);
      expect((await run(['--workspace', 'ws_old', '--parent', 's_me'], inside, homes, open)).created).toMatchObject({ workspace: 'ws_new', parent: 's_me' });
    }
    const left = await run(['--workspace', 'ws_old', '--split-of', 's_left'], inside);
    expect(left).toMatchObject({ created: { workspace: 'ws_old', splitOf: 's_left' }, warned: [] });
  });

  it("obeys the variable's value alone, with a note when the calling session is elsewhere", async () => {
    const note = 'Note: created in "old"; this session is now in "new" (leave out --workspace to create it there)';
    expect(await run(['--workspace', 'ws_old'], inside)).toMatchObject({ created: { workspace: 'ws_old', owner: 's_me' }, warned: [note] });
    // Before a move, and for a calling session that is closed: no note.
    expect((await run(['--workspace', 'ws_old'], inside, { s_me: 'ws_old' })).warned).toEqual([]);
    expect(await run(['--workspace', 'ws_old'], inside, {})).toMatchObject({ created: { workspace: 'ws_old' }, warned: [] });
  });

  it('gives no advice to leave out --workspace with a session given by name', async () => {
    const note = 'Note: created in "old"; this session is now in "new"';
    // The fake Mindal finds a session by the key of `sessions`, here the name `lead`.
    const sessions = { ...homes, lead: 'ws_old' };
    expect(await run(['--workspace', 'ws_old', '--split-of', 'lead'], inside, sessions)).toMatchObject({ created: { workspace: 'ws_old', splitOf: 'lead' }, warned: [note] });
    expect(await run(['--workspace', 'ws_old', '--parent', 'lead'], inside, sessions)).toMatchObject({ created: { workspace: 'ws_old', parent: 'lead' }, warned: [note] });
  });

  it("adds where the calling session is to the not_found of the variable's closed workspace only", async () => {
    const hint = 'Workspace not found: ws_old; this session is now in "new" (leave out --workspace to create it there)';
    await expect(run(['--workspace', 'ws_old'], inside, homes, ['new', 'far'])).rejects.toThrow(hint);
    await expect(run(['--workspace', 'ws_old', '--parent', 'lead'], inside, homes, ['new', 'far'])).rejects.toMatchObject({
      payload: { code: 'not_found', message: 'Workspace not found: ws_old; this session is now in "new"' },
    });
    await expect(run(['--workspace', 'ws_gone'], inside)).rejects.toMatchObject({ message: 'Workspace not found: ws_gone' });
    await expect(run(['--workspace', 'ws_old', '--parent', 'lead'], inside)).rejects.toMatchObject({ message: 'Session not found: lead' });
  });

  it('obeys another workspace, and everything outside a session, without asking about the calling session', async () => {
    expect(await run(['--workspace', 'far'], inside)).toMatchObject({ created: { workspace: 'far' }, methods: ['session.create'], warned: [] });
    expect(await run(['--workspace', 'ws_new', '--split-of', 's_far'], inside)).toMatchObject({ created: { workspace: 'ws_new' }, methods: ['session.create'] });
    expect(await run(['--workspace', 'ws_old', '--split-of', 's_me'], { MINDAL_WORKSPACE_ID: 'ws_old' })).toMatchObject({ created: { workspace: 'ws_old' }, methods: ['session.create'] });
  });

  it('is required outside a session, and when the calling session is closed', async () => {
    await expect(run([], {})).rejects.toThrow(new UsageError('Missing option --workspace <W>', 'mindal session new'));
    await expect(run(['--parent', 's_far'], { MINDAL_WORKSPACE_ID: 'ws_old' })).rejects.toBeInstanceOf(UsageError);
    await expect(run([], inside, {})).rejects.toThrow(new UsageError('Missing option --workspace <W> (the calling session s_me is not open)', 'mindal session new'));
  });

  it('is described in the help', () => {
    const help = commandHelp(command(['session', 'new']).command);
    expect(help).toContain('Usage: mindal session new [--workspace <W>]');
    const flat = help.replace(/\s+/g, ' ');
    expect(flat).toContain('Inside a Mindal session --workspace may be left out');
    expect(flat).toContain('Outside a session --workspace is required');
    expect(flat).toContain('$MINDAL_WORKSPACE_ID is the workspace the calling session started in');
  });
});

describe('view diff', () => {
  const DIFF = 'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-a\n+b\n';
  const viewer = { kind: 'diff', target: 'My change', js: false, revision: 1, line: null, column: null };

  /** Runs the command with a diff on stdin; `calls` keeps the requests it sent. */
  async function diffRun(input: string | null, argv: string[] = [], calls: Array<{ method: string; params: unknown }> = []) {
    const parsed = command(['view', 'diff', 'worker', ...argv]);
    return parsed.command.run({
      args: parsed.args,
      options: parsed.options,
      json: false,
      env: {},
      cwd: '/',
      print: () => undefined,
      warn: () => undefined,
      readStdin: async () => {
        if (input === null) throw new Error('read the terminal');
        return input;
      },
      stdinIsTerminal: input === null,
      call: async (method: string, params?: unknown) => {
        calls.push({ method, params });
        return { id: 's_ab12', viewer };
      },
      connection: async () => {
        throw new Error('connected');
      },
    });
  }

  it('sends the diff, without git’s colours, and prints the viewer', async () => {
    const calls: Array<{ method: string; params: unknown }> = [];
    const coloured = DIFF.replace(/^(diff|---|\+\+\+|@@|-a|\+b)(.*)$/gm, '\x1b[1m$1$2\x1b[m');
    const output = await diffRun(coloured, ['--title', 'My change', '--workspace', 'demo'], calls);
    expect(output).toEqual({ json: viewer, text: 'diff My change' });
    await diffRun(DIFF, [], calls);
    expect(calls).toEqual([
      { method: 'view.diff', params: { session: 'worker', workspace: 'demo', diff: DIFF, title: 'My change' } },
      { method: 'view.diff', params: { session: 'worker', diff: DIFF } },
    ]);
  });

  it('refuses what is no diff to show before connecting, and says why', async () => {
    const refusals: Array<[string | null, RegExp]> = [
      [null, /no diff on stdin/],
      ['', /the diff is empty/],
      ['hello\n', /not a diff/],
      ['diff --cc a.ts\nindex 1,2..3\n--- a/a.ts\n+++ b/a.ts\n@@@ -1,1 -1,1 +1,1 @@@\n- a\n -b\n++c\n', /combined diff/],
      // Under the limit itself; the quotes are longer in the request.
      [`${DIFF.replace('+b', `+${'"'.repeat(9 * 1024 * 1024)}`)}`, /too large: 18\.0 MB of at most 16\.0 MB.*-- src/s],
    ];
    for (const [input, message] of refusals) {
      const calls: Array<{ method: string; params: unknown }> = [];
      const error = await diffRun(input, [], calls).then(() => null, (thrown: unknown) => thrown);
      expect(error).toBeInstanceOf(UsageError);
      expect((error as UsageError).message).toMatch(message);
      expect((error as UsageError).help).toBe('mindal view diff');
      expect(calls).toEqual([]);
    }
  });

  it('has help with the command that keeps the user’s git settings out', () => {
    const help = commandHelp(command(['view', 'diff', 's']).command);
    expect(help).toContain('Usage: <diff> | mindal view diff <s> [--title <T>] [--workspace <W>] [--json]');
    expect(help).toContain('--no-color --no-ext-diff --no-textconv --submodule=short --src-prefix=a/ --dst-prefix=b/');
  });
});

describe('view open and view close', () => {
  const pages = join(root, 'pages');
  mkdirSync(join(pages, 'sub'), { recursive: true });
  for (const name of ['plan.md', 'notes.MARKDOWN', 'report.html', 'old.HTM', 'log.txt']) writeFileSync(join(pages, name), 'x');

  /**
   * Runs a view command with a fake connection; returns the requests it sent (also into `calls`,
   * which keeps them when the run rejects) and its output.
   */
  async function viewRun(argv: string[], answer: unknown = { viewer: null }, calls: Array<{ method: string; params: unknown }> = []) {
    const parsed = command(argv);
    const output = await parsed.command.run({
      args: parsed.args,
      options: parsed.options,
      json: false,
      env: {},
      cwd: pages,
      print: () => undefined,
      warn: () => undefined,
      readStdin: async () => '',
      call: async (method: string, params?: unknown) => {
        calls.push({ method, params });
        return answer;
      },
      connection: async () => {
        throw new Error('connected');
      },
    });
    return { calls, output };
  }

  it('makes a relative path absolute against the current folder and keeps a URL as given', () => {
    expect(viewTarget('plan.md', false, pages)).toEqual({ target: join(pages, 'plan.md'), js: false });
    expect(viewTarget('../report.html', true, join(pages, 'sub'))).toEqual({ target: join(pages, 'report.html'), js: true });
    expect(viewTarget(join(pages, 'notes.MARKDOWN'), false, '/')).toEqual({ target: join(pages, 'notes.MARKDOWN'), js: false });
    expect(viewTarget('old.HTM', true, pages).target).toBe(join(pages, 'old.HTM'));
    expect(viewTarget('http://127.0.0.1:3000', false, pages)).toEqual({ target: 'http://127.0.0.1:3000', js: false });
    expect(viewTarget('https://example.com/a?b#c', false, pages).target).toBe('https://example.com/a?b#c');
  });

  it('takes any other file as text, whose content the core checks, and a line in it', () => {
    const target = join(pages, 'log.txt');
    expect(viewTarget('log.txt', false, pages)).toEqual({ target, js: false });
    expect(viewTarget('log.txt', false, pages, '42')).toEqual({ target, js: false, line: 42 });
    expect(viewTarget('log.txt', false, pages, '42:7')).toEqual({ target, js: false, line: 42, column: 7 });
  });

  it('refuses a missing file, a folder, another scheme, --js off an HTML file and --line off a text file', () => {
    const fails = (given: string, js: boolean, message: string | RegExp, line?: string): void => {
      let error: unknown;
      try {
        viewTarget(given, js, pages, line);
      } catch (caught) {
        error = caught;
      }
      expect(error, given).toBeInstanceOf(UsageError);
      expect((error as UsageError).help).toBe('mindal view open');
      expect((error as UsageError).message).toMatch(message);
    };
    fails('missing.md', false, `File not found: ${join(pages, 'missing.md')}`);
    fails('sub', false, `Not a file: ${join(pages, 'sub')}`);
    fails('log.txt', true, '--js applies to HTML files only');
    for (const line of ['0', 'x', '', '3:', '3:0', '-1', '1.5', '3:4:5', '9'.repeat(20)]) fails('log.txt', false, /^--line must be <line> or <line>:<column>, whole numbers from 1: /, line);
    for (const given of ['plan.md', 'report.html', 'http://127.0.0.1:3000/']) fails(given, false, /^--line applies to text files only/, '3');
    // A position in the path: the path is taken literally, the error says what to do.
    fails('log.txt:42', false, `File not found: ${join(pages, 'log.txt:42')} (to open log.txt at that line: log.txt --line 42)`);
    fails('log.txt:42:7', false, /log\.txt --line 42:7\)$/);
    fails('plan.md:42', false, /\(open plan\.md without the position\)$/);
    fails('none.txt:42', false, /none\.txt:42$/);
    fails('ftp://example.com/plan.md', false, /cannot show ftp:\/\/example\.com\/plan\.md/);
    fails('file:///tmp/plan.md', false, /cannot show file:/);
    fails('http://', false, /cannot show http:\/\//);
    fails('plan.md', true, '--js applies to HTML files only');
    fails('http://127.0.0.1:3000/', true, '--js applies to HTML files only');
    fails('', false, '<target> needs a file or a URL');
    fails('  ', false, '<target> needs a file or a URL');
    // A folder named like a page is no file.
    mkdirSync(join(pages, 'folder.md'), { recursive: true });
    fails('folder.md', false, `Not a file: ${join(pages, 'folder.md')}`);
  });

  it('checks the target before connecting and sends view.open with the absolute target', async () => {
    for (const argv of [
      ['view', 'open', 's_ab12', 'missing.md'],
      ['view', 'open', 's_ab12', 'log.txt', '--line', '0'],
      ['view', 'open', 's_ab12', 'ftp://example.com/'],
      ['view', 'open', 's_ab12', 'plan.md', '--js'],
    ]) {
      const calls: Array<{ method: string; params: unknown }> = [];
      await expect(viewRun(argv, undefined, calls), argv.join(' ')).rejects.toBeInstanceOf(UsageError);
      expect(calls, argv.join(' ')).toEqual([]);
    }
    const viewer = { kind: 'markdown', target: join(pages, 'plan.md'), js: false, revision: 1, line: null, column: null };
    const opened = await viewRun(['view', 'open', 'worker', 'plan.md', '--workspace', 'demo'], { id: 's_ab12', viewer });
    expect(opened.calls).toEqual([{ method: 'view.open', params: { session: 'worker', workspace: 'demo', target: join(pages, 'plan.md'), js: false } }]);
    expect(opened.output).toEqual({ json: viewer, text: `markdown ${join(pages, 'plan.md')}` });
    const html = await viewRun(['view', 'open', 's_ab12', 'report.html', '--js']);
    expect(html.calls[0]!.params).toEqual({ session: 's_ab12', target: join(pages, 'report.html'), js: true });
    const text = await viewRun(['view', 'open', 's_ab12', 'log.txt', '--line', '3:2']);
    expect(text.calls[0]!.params).toEqual({ session: 's_ab12', target: join(pages, 'log.txt'), js: false, line: 3, column: 2 });
  });

  it('sends view.close and prints nothing (null with --json)', async () => {
    const closed = await viewRun(['view', 'close', 'worker', '--workspace', 'demo'], { id: 's_ab12', viewer: null });
    expect(closed.calls).toEqual([{ method: 'view.close', params: { session: 'worker', workspace: 'demo' } }]);
    expect(closed.output).toEqual({ json: null, text: null });
  });

  it('describes the commands in the help', () => {
    expect(commandHelp(command(['view', 'open', 's', 't']).command)).toContain('Usage: mindal view open <s> <target> [--workspace <W>] [--line <n[:column]>] [--js] [--json]');
    expect(commandHelp(command(['view', 'close', 's']).command)).toContain('Usage: mindal view close <s> [--workspace <W>] [--json]');
    expect(parseArgs(['view', '--help'])).toMatchObject({ kind: 'help', text: expect.stringMatching(/open\s+Show a file/) });
  });
});

describe('parseArgs', () => {
  it('finds the command, its arguments and options', () => {
    const parsed = command(['session', 'write', 'worker', '--workspace', 'demo', 'echo hi']);
    expect(`${parsed.command.noun} ${parsed.command.verb}`).toBe('session write');
    expect(parsed.args).toEqual({ s: 'worker', text: 'echo hi' });
    expect(parsed.options).toEqual({ workspace: 'demo' });
    expect(parsed.json).toBe(false);
  });

  it('takes --name=value, flags and --json anywhere', () => {
    const parsed = command(['--json', 'session', 'wait', 's_ab12', '--exit', '--timeout=5']);
    expect(parsed.options).toEqual({ exit: true, timeout: '5' });
    expect(parsed.json).toBe(true);
    expect(command(['session', 'list', '--json']).json).toBe(true);
  });

  it('treats everything after -- and single-dash words as arguments', () => {
    expect(command(['session', 'write', 's_ab12', '--', '--json']).args.text).toBe('--json');
    expect(command(['session', 'write', 's_ab12', '--', '--help']).args.text).toBe('--help');
    expect(command(['session', 'write', 's_ab12', '-la']).args.text).toBe('-la');
    expect(command(['session', 'write', 's_ab12', '']).args.text).toBe('');
  });

  it('marks usage errors with --json, also when it comes after the error, but not as a value', () => {
    expect(usage(['nope', '--json']).json).toBe(true);
    expect(usage(['session', 'read', '--json']).json).toBe(true);
    expect(usage(['session', 'read', '--bogus', '--json']).json).toBe(true);
    expect(usage(['session', 'read']).json).toBe(false);
    expect(usage(['session', 'write', 's_ab12', '--bogus', '--', '--json']).json).toBe(false);
    expect(usage(['session', 'read', '--bogus', '--workspace', '--json']).json).toBe(false);
  });

  it('takes --hook on status set as a flag', () => {
    expect(command(['status', 'set', 's_ab12', 'done', '--hook']).options).toEqual({ hook: true });
    expect(usage(['status', 'set', 's_ab12', 'done', '--hook=1']).message).toBe('--hook takes no value');
  });

  it('parses the bar commands', () => {
    const set = command(['bar', 'set', 'agent', '--workspace', 'demo', '--items', '[]']);
    expect(set.args).toEqual({ s: 'agent' });
    expect(set.options).toEqual({ workspace: 'demo', items: '[]' });
    expect(command(['bar', 'set', 's_ab12', '--items=[{"type":"separator"}]']).options.items).toBe('[{"type":"separator"}]');
    expect(command(['bar', 'show', 's_ab12', '--json'])).toMatchObject({ args: { s: 's_ab12' }, json: true });
    expect(command(['bar', 'clear', 'agent', '--workspace', 'demo']).options).toEqual({ workspace: 'demo' });
    expect(usage(['bar', 'set', 's_ab12']).message).toBe('Missing option --items <json>');
    expect(usage(['bar', 'set', '--items', '[]']).message).toBe('Missing argument <s>');
    expect(usage(['bar', 'show']).help).toBe('mindal bar show');
    expect(usage(['bar', 'clear', 's_ab12', '--items', '[]']).message).toBe('Unknown option: --items');
    expect(usage(['bar']).message).toBe('Missing command: mindal bar <command>');
    const help = parseArgs(['bar', 'set', '--help']);
    expect(help.kind === 'help' && help.text).toMatch(/"type": "meter".*\n.*"type": "countdown"/s);
  });

  it('parses bar report and bar customize, which take no arguments', () => {
    expect(command(['bar', 'report'])).toMatchObject({ args: {}, options: {}, json: false });
    expect(command(['bar', 'customize', '--json'])).toMatchObject({ args: {}, options: {}, json: true });
    expect(usage(['bar', 'report', 's_ab12']).message).toBe('Unexpected argument: s_ab12');
    expect(usage(['bar', 'customize', '--workspace', 'demo']).message).toBe('Unknown option: --workspace');
    const help = parseArgs(['bar', 'report', '--help']);
    expect(help.kind === 'help' && help.text).toContain('with the status\nline JSON on stdin');
  });

  it('knows the commands without a verb', () => {
    expect(command(['events', '--workspace', 'demo']).options).toEqual({ workspace: 'demo' });
  });

  it('parses settings and settings set (a noun that is a command and takes a verb)', () => {
    expect(command(['settings', '--json'])).toMatchObject({ command: { noun: 'settings', verb: '' }, args: {}, json: true });
    expect(command(['settings', 'set', 'bar.height', '30'])).toMatchObject({ command: { verb: 'set' }, args: { key: 'bar.height', value: '30' } });
    expect(command(['settings', 'set', '--', 'bar.color', '#fff'])).toMatchObject({ args: { key: 'bar.color', value: '#fff' } });
    expect(usage(['settings', 'set', 'bar.height']).message).toBe('Missing argument <value>');
    expect(usage(['settings', 'other']).message).toBe('Unexpected argument: other');
    const help = parseArgs(['settings', '--help']);
    expect(help.kind === 'help' && help.text).toContain('bar.font-size');
  });

  it('has exactly the commands of the design', () => {
    expect(COMMANDS.map((c) => `${c.noun} ${c.verb}`.trim())).toEqual([
      'workspace list',
      'workspace new',
      'workspace rename',
      'workspace move',
      'workspace close',
      'session list',
      'session new',
      'session read',
      'session write',
      'session press',
      'session wait',
      'session rename',
      'session move',
      'session close',
      'session reopen',
      'session unsplit',
      'session join',
      'session select',
      'status set',
      'bar set',
      'bar show',
      'bar clear',
      'bar report',
      'bar customize',
      'view open',
      'view diff',
      'view close',
      'events',
      'settings',
      'settings set',
      'skill show',
      'setup claude',
      'setup codex',
    ]);
  });

  it('gives help for the CLI, a noun and every command', () => {
    expect(parseArgs(['--help'])).toMatchObject({ kind: 'help', text: expect.stringContaining('Exit codes') });
    expect(parseArgs(['session', '-h'])).toMatchObject({ kind: 'help', text: expect.stringContaining('wait') });
    expect(parseArgs(['session', 'list', '--help', '--json'])).toMatchObject({ kind: 'help', json: true });
    for (const c of COMMANDS) {
      const parsed = parseArgs([c.noun, ...(c.verb ? [c.verb] : []), '--help']);
      expect(parsed.kind).toBe('help');
      expect(parsed.kind === 'help' && parsed.text).toContain('--json');
    }
    const write = parseArgs(['session', 'write', '--help']);
    expect(write.kind === 'help' && write.text).toMatch(/does NOT press Enter/);
    const wait = parseArgs(['session', 'wait', '--help']);
    expect(wait.kind === 'help' && wait.text).toContain('(--status <list> | --exit)');
  });

  it('names Claude Code and Codex hooks in the status set help', () => {
    const help = parseArgs(['status', 'set', '--help']);
    const text = help.kind === 'help' ? help.text : '';
    for (const needle of [
      'called from a Claude Code or Codex hook: do nothing for a nested agent',
      '`mindal setup claude`',
      '`mindal setup codex`',
      '"transcript_path": null',
      'claude or codex started by another claude, codex or kiro-cli',
      'Kiro CLI (3.14 and later',
      'Interrupt',
      'A status set without --hook always counts',
      '`codex --no-daemon`',
      '`codex features disable daemon_auto_start`',
      '`codex app-server daemon stop`',
    ]) {
      expect(text).toContain(needle);
    }
  });

  it('gives a graphic meter example in the bar set help that parses with its style', () => {
    const help = parseArgs(['bar', 'set', '--help']);
    const text = help.kind === 'help' ? help.text : '';
    const item = /^\s*(\{"type": "meter"[^}]*"style": "graphic"\})/m.exec(text)?.[1];
    expect(item).toBeDefined();
    expect(parseBarItems([JSON.parse(item ?? '')])).toEqual([expect.objectContaining({ type: 'meter', style: 'graphic' })]);
  });

  it('rejects bad arguments with a usage error pointing to the right help', () => {
    expect(usage([]).message).toBe('Missing command');
    expect(usage(['nope']).message).toBe('Unknown command: nope');
    expect(usage(['session']).help).toBe('mindal session');
    expect(usage(['session', 'nope']).message).toBe('Unknown command: session nope');
    expect(usage(['session', 'read']).message).toBe('Missing argument <s>');
    expect(usage(['session', 'read']).help).toBe('mindal session read');
    expect(usage(['session', 'read', 'a', 'b']).message).toBe('Unexpected argument: b');
    expect(usage(['session', 'read', 'a', '--nope']).message).toBe('Unknown option: --nope');
    expect(usage(['session', 'read', 'a', '--lines']).message).toMatch(/--lines needs a value/);
    expect(usage(['session', 'read', 'a', '--lines', '1', '--lines', '2']).message).toMatch(/given twice/);
    expect(usage(['session', 'wait', 'a', '--exit=yes']).message).toMatch(/takes no value/);
    expect(usage(['session', 'join', 's_ab12']).message).toBe('Missing option --split-of <s>');
    expect(usage(['--workspace', 'x', 'session', 'list']).message).toBe('Unknown option: --workspace');
  });
});

describe('exit codes', () => {
  it('maps error codes', () => {
    expect(exitCodeFor('invalid_params')).toBe(EXIT.usage);
    expect(exitCodeFor('not_found')).toBe(3);
    expect(exitCodeFor('ambiguous')).toBe(3);
    expect(exitCodeFor('not_running')).toBe(4);
    for (const code of ['timeout', 'exited', 'no_window', 'internal', 'anything']) expect(exitCodeFor(code)).toBe(1);
  });
});

describe('parseStatusList', () => {
  it('splits a comma-separated list and checks each status', () => {
    expect(parseStatusList('done')).toEqual(['done']);
    expect(parseStatusList('done, blocked,')).toEqual(['done', 'blocked']);
    expect(() => parseStatusList(',')).toThrow(UsageError);
    expect(() => parseStatusList('done,finished')).toThrow(/Unknown status: finished/);
  });
});

describe('parseItemsOption', () => {
  it('takes a JSON array as it is: Mindal checks the items', () => {
    expect(parseItemsOption('[]')).toEqual([]);
    expect(parseItemsOption(' [{"type": "text", "text": "hi", "color": "red"}, {"type": "bogus"}] ')).toEqual([
      { type: 'text', text: 'hi', color: 'red' },
      { type: 'bogus' },
    ]);
  });

  it('rejects text that is not JSON, or JSON that is not an array', () => {
    for (const bad of ['', '[', "[{'type': 'text'}]", 'items']) {
      const error = (() => {
        try {
          parseItemsOption(bad);
        } catch (e) {
          return e;
        }
        return null;
      })();
      expect(error).toBeInstanceOf(UsageError);
      expect((error as UsageError).message).toMatch(/^--items is not valid JSON: /);
      expect((error as UsageError).help).toBe('mindal bar set');
    }
    for (const notArray of ['{"type": "text", "text": "hi"}', '"hi"', '42', 'null']) {
      expect(() => parseItemsOption(notArray)).toThrow(/^--items must be a JSON array of items/);
    }
  });
});

describe('formatting', () => {
  it('aligns columns', () => {
    expect(formatTable([['ID', 'NAME'], ['ws_1', 'a'], ['ws_22', 'bb']])).toBe('ID     NAME\nws_1   a\nws_22  bb');
  });

  it('replaces control characters in cells with spaces', () => {
    expect(formatTable([['A', 'B'], ['x\x1b]52;c;aGk=\x07y', 'a\r\nb\tc\x7fd\x9be']])).toBe('A               B\nx ]52;c;aGk= y  a  b c d e');
    expect(formatTable([['é ü 日本']])).toBe('é ü 日本');
  });

  it('lists workspaces and sessions, nothing for empty lists', () => {
    expect(formatWorkspaces([])).toBeNull();
    expect(formatWorkspaces([{ id: 'ws_a', name: 'demo', cwd: '/p', sessions: ['s_1', 's_2'], splits: [] }])).toBe('ID    NAME  SESSIONS  CWD\nws_a  demo  2         /p');
    expect(formatSessions([], new Map())).toBeNull();
    const session: Session = {
      id: 's_a',
      workspace: 'ws_a',
      name: 'worker',
      cwd: '/p',
      mode: 'exec',
      exec: 'false',
      shell: null,
      owner: 'user',
      parent: null,
      folded: false,
      userInput: 'unlocked',
      state: 'exited',
      exitCode: 1,
      title: 'a\ttitle',
      status: { state: 'blocked', msg: 'needs input', at: 0 },
      bar: [],
      split: null,
      splitPlace: null,
      viewer: null,
    };
    const text = formatSessions([session], new Map([['ws_a', 'demo']]));
    expect(text?.split('\n')[1]).toBe('s_a  demo       worker  exited 1  blocked: needs input  a title');
    // Line breaks in any cell would break the table.
    const multiLine = formatSessions([{ ...session, name: 'two\nlines', status: { state: 'done', msg: 'a\r\nb', at: 0 } }], new Map());
    expect(multiLine?.split('\n')).toHaveLength(2);
  });
});

describe('socket discovery', () => {
  it('computes the default data folder per OS like Electron', () => {
    expect(defaultDataDir('darwin', {}, '/Users/u')).toBe(join('/Users/u', 'Library', 'Application Support', 'mindal'));
    expect(defaultDataDir('linux', {}, '/home/u')).toBe(join('/home/u', '.config', 'mindal'));
    expect(defaultDataDir('linux', { XDG_CONFIG_HOME: '/x' }, '/home/u')).toBe(join('/x', 'mindal'));
    expect(defaultDataDir('win32', { APPDATA: 'C:\\AppData' }, 'C:\\Users\\u')).toBe(join('C:\\AppData', 'mindal'));
  });

  it('resolves a relative MINDAL_DATA_DIR against the current folder', () => {
    expect(dataDirFrom({ MINDAL_DATA_DIR: 'data' }, '/work')).toBe(resolve('/work', 'data'));
    expect(dataDirFrom({ MINDAL_DATA_DIR: '/abs' }, '/work')).toBe(resolve('/abs'));
  });

  it('prefers MINDAL_SOCKET, then the data folder socket-path file', () => {
    const dataDir = join(root, 'd1');
    mkdirSync(dataDir);
    expect(discoverSocket({ MINDAL_SOCKET: '/s.sock', MINDAL_DATA_DIR: dataDir })).toBe('/s.sock');
    expect(() => discoverSocket({ MINDAL_DATA_DIR: dataDir })).toThrow(NotRunningError);
    writeFileSync(join(dataDir, 'socket-path'), '/run/mindal.sock\n');
    expect(discoverSocket({ MINDAL_DATA_DIR: dataDir })).toBe('/run/mindal.sock');
    writeFileSync(join(dataDir, 'socket-path'), '\n');
    expect(() => discoverSocket({ MINDAL_DATA_DIR: dataDir })).toThrow(NotRunningError);
  });

  describe('falls back to socket-path when nothing listens on MINDAL_SOCKET', () => {
    const client = {} as MindalClient;
    let dirCount = 0;

    /** A fresh data folder, with a socket-path file when `socketPath` is given. */
    function dataDirWith(socketPath?: string): string {
      const dataDir = join(root, `fallback-${++dirCount}`);
      mkdirSync(dataDir);
      if (socketPath !== undefined) writeFileSync(join(dataDir, 'socket-path'), `${socketPath}\n`);
      return dataDir;
    }

    /** Runs discovery with a fake connect where only the paths in `live` answer; returns the result and the paths tried. */
    async function run(env: Record<string, string>, live: string[]): Promise<{ result: MindalClient | Error; attempts: string[] }> {
      const attempts: string[] = [];
      const connect = async (path: string): Promise<MindalClient> => {
        attempts.push(path);
        if (live.includes(path)) return client;
        throw new NotRunningError();
      };
      const result = await connectDiscovered(env, root, connect).catch((error: Error) => error);
      return { result, attempts };
    }

    it('tries only MINDAL_SOCKET when there is no socket-path file', async () => {
      const env = { MINDAL_SOCKET: '/old.sock', MINDAL_DATA_DIR: dataDirWith() };
      expect(await run(env, [])).toEqual({ result: expect.any(NotRunningError), attempts: ['/old.sock'] });
    });

    it('does not try socket-path when MINDAL_SOCKET answers', async () => {
      const env = { MINDAL_SOCKET: '/old.sock', MINDAL_DATA_DIR: dataDirWith('/new.sock') };
      expect(await run(env, ['/old.sock', '/new.sock'])).toEqual({ result: client, attempts: ['/old.sock'] });
    });

    it('connects to socket-path when MINDAL_SOCKET does not answer', async () => {
      const env = { MINDAL_SOCKET: '/old.sock', MINDAL_DATA_DIR: dataDirWith('/new.sock') };
      expect(await run(env, ['/new.sock'])).toEqual({ result: client, attempts: ['/old.sock', '/new.sock'] });
    });

    it('fails with NotRunningError when neither answers', async () => {
      const env = { MINDAL_SOCKET: '/old.sock', MINDAL_DATA_DIR: dataDirWith('/new.sock') };
      expect(await run(env, [])).toEqual({ result: expect.any(NotRunningError), attempts: ['/old.sock', '/new.sock'] });
    });

    it('does not try the same path twice', async () => {
      const env = { MINDAL_SOCKET: '/new.sock', MINDAL_DATA_DIR: dataDirWith('/new.sock') };
      expect(await run(env, [])).toEqual({ result: expect.any(NotRunningError), attempts: ['/new.sock'] });
    });

    it('tries only socket-path without MINDAL_SOCKET', async () => {
      const env = { MINDAL_DATA_DIR: dataDirWith('/new.sock') };
      expect(await run(env, [])).toEqual({ result: expect.any(NotRunningError), attempts: ['/new.sock'] });
    });

    it('does not retry errors other than "not running"', async () => {
      const env = { MINDAL_SOCKET: '/old.sock', MINDAL_DATA_DIR: dataDirWith('/new.sock') };
      const attempts: string[] = [];
      const broken = async (path: string): Promise<MindalClient> => {
        attempts.push(path);
        throw new Error('EACCES');
      };
      await expect(connectDiscovered(env, root, broken)).rejects.toThrow('EACCES');
      expect(attempts).toEqual(['/old.sock']);
    });
  });
});

describe('runCli without a server', () => {
  async function run(argv: string[], env: Record<string, string> = { MINDAL_DATA_DIR: join(root, 'empty') }, stdin = '') {
    let stdout = '';
    let stderr = '';
    const code = await runCli(argv, { stdout: (t) => (stdout += t), stderr: (t) => (stderr += t), stdin: async () => stdin, env, cwd: root });
    return { code, stdout, stderr };
  }

  it('prints help with exit 0 and usage errors with exit 2', async () => {
    expect(await run(['--help'])).toMatchObject({ code: 0, stdout: expect.stringContaining('Usage: mindal') });
    const bad = await run(['session', 'read']);
    expect(bad).toMatchObject({ code: 2, stdout: '' });
    expect(bad.stderr).toBe("mindal: Missing argument <s>\nRun 'mindal session read --help' for usage.\n");
    const badJson = await run(['session', 'read', '--json']);
    expect(badJson.code).toBe(2);
    expect(JSON.parse(badJson.stdout)).toEqual({ error: { code: 'invalid_params', message: 'Missing argument <s>' } });
    expect(JSON.parse((await run(['--help', '--json'])).stdout).help).toContain('Usage: mindal');
  });

  it('checks option values before connecting', async () => {
    expect((await run(['session', 'read', 's_ab12', '--lines', '0'])).code).toBe(2);
    const noWorkspace = await run(['session', 'new', '--split-of', 's_ab12']);
    expect(noWorkspace).toEqual({ code: 2, stdout: '', stderr: "mindal: Missing option --workspace <W>\nRun 'mindal session new --help' for usage.\n" });
    expect((await run(['session', 'wait', 's_ab12'])).stderr).toMatch(/Give either --status <list> or --exit/);
    expect((await run(['session', 'wait', 's_ab12', '--status', 'done', '--exit'])).code).toBe(2);
    expect((await run(['session', 'wait', 's_ab12', '--status', 'nope'])).code).toBe(2);
    expect((await run(['session', 'wait', 's_ab12', '--exit', '--timeout', '-1'])).code).toBe(2);
    const tooLong = await run(['session', 'wait', 's_ab12', '--exit', '--timeout', '2147484']);
    expect(tooLong.code).toBe(2);
    expect(tooLong.stderr).toMatch(/--timeout must be at most 2147483 seconds/);
    expect((await run(['session', 'write', 's_ab12', 'x', '--timeout', '9'.repeat(400)])).code).toBe(2);
    const badKey = await run(['session', 'press', 's_ab12', 'hyperspace']);
    expect(badKey.code).toBe(2);
    expect(badKey.stderr).toMatch(/^mindal: Unknown key: hyperspace\./);
    expect((await run(['status', 'set', 's_ab12', 'finished'])).code).toBe(2);
    const badItems = await run(['bar', 'set', 's_ab12', '--items', '{"type": "text"}']);
    expect(badItems).toMatchObject({ code: 2, stdout: '' });
    expect(badItems.stderr).toMatch(/^mindal: --items must be a JSON array of items/);
    const badJson = await run(['bar', 'set', 's_ab12', '--items', '[', '--json']);
    expect(badJson.code).toBe(2);
    expect(JSON.parse(badJson.stdout).error).toMatchObject({ code: 'invalid_params', message: expect.stringMatching(/^--items is not valid JSON/) });
    expect((await run(['bar', 'set', 's_ab12', '--items', '[]'])).code).toBe(4);
    // Valid values get as far as looking for Mindal.
    expect((await run(['session', 'press', 's_ab12', 'Ctrl+C'])).code).toBe(4);
    expect((await run(['session', 'wait', 's_ab12', '--exit', '--timeout', '2147483'])).code).toBe(4);
  });

  it('exits 4 when Mindal is not running', async () => {
    expect(await run(['session', 'list'])).toMatchObject({ code: 4, stderr: 'mindal: Mindal is not running\n' });
    const json = await run(['workspace', 'list', '--json']);
    expect(json.code).toBe(4);
    expect(JSON.parse(json.stdout)).toEqual({ error: { code: 'not_running', message: 'Mindal is not running' } });
  });

  it('runs skill show and setup claude without Mindal', async () => {
    const skill = await run(['skill', 'show']);
    expect(skill.code).toBe(0);
    expect(skill.stdout).toContain('Mindal');
    expect(JSON.parse((await run(['skill', 'show', '--json'])).stdout).text).toContain('Mindal');
    const env = { MINDAL_DATA_DIR: join(root, 'empty'), CLAUDE_CONFIG_DIR: join(root, 'claude-config') };
    const setup = await run(['setup', 'claude'], env);
    expect(setup).toMatchObject({ code: 0, stderr: '' });
    expect(setup.stdout).toContain(`Installed Mindal into Claude Code (${join(root, 'claude-config')})`);
    expect(JSON.parse((await run(['setup', 'claude', '--json'], env)).stdout)).toMatchObject({ installed: true, changed: false });
  });

  it('runs bar report outside a Mindal session without reading stdin or connecting', async () => {
    let read = false;
    let stdout = '';
    const code = await runCli(['bar', 'report'], {
      stdout: (t) => (stdout += t),
      stderr: (t) => (stdout += t),
      stdin: async () => ((read = true), 'not json'),
      env: { MINDAL_DATA_DIR: join(root, 'empty') },
      cwd: root,
    });
    expect({ code, stdout, read }).toEqual({ code: 0, stdout: '', read: false });
    expect(await run(['bar', 'report', '--json'])).toEqual({ code: 0, stdout: '{"reported":false}\n', stderr: '' });
  });

  it('refuses stdin that is not JSON in bar report, before connecting', async () => {
    const env = { MINDAL_DATA_DIR: join(root, 'empty'), MINDAL_SESSION_ID: 's_ab12' };
    const result = await run(['bar', 'report'], env, '{"rate_limits":');
    expect(result.code).toBe(2);
    expect(result.stderr).toMatch(/^mindal: stdin is not JSON/);
    expect((await run(['bar', 'report'], env, '')).code).toBe(2);
  });

  it('copies the default bar template once with bar customize, without Mindal', async () => {
    const env = { MINDAL_DATA_DIR: join(root, 'customize') };
    const path = join(root, 'customize', 'bar.txt');
    expect(await run(['bar', 'customize'], env)).toEqual({ code: 0, stdout: `Bar template: ${path} (created from the default)\n`, stderr: '' });
    expect(readFileSync(path, 'utf8')).toContain('subscription:');
    writeFileSync(path, 'api: mine\n');
    expect((await run(['bar', 'customize'], env)).stdout).toBe(`Bar template: ${path} (already there, unchanged)\n`);
    expect(JSON.parse((await run(['bar', 'customize', '--json'], env)).stdout)).toEqual({ path, created: false });
    expect(readFileSync(path, 'utf8')).toBe('api: mine\n');
  });

  it('fails setup claude with exit 1 for a settings file it cannot merge', async () => {
    const config = join(root, 'claude-bad');
    mkdirSync(config, { recursive: true });
    writeFileSync(join(config, 'settings.json'), 'not json');
    const result = await run(['setup', 'claude'], { MINDAL_DATA_DIR: join(root, 'empty'), CLAUDE_CONFIG_DIR: config });
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/^mindal: .*settings\.json is not valid JSON/);
  });

  it('runs setup codex without Mindal and fails with exit 1 for a hooks.json it cannot merge', async () => {
    const codex = join(root, 'codex-home');
    const env = { MINDAL_DATA_DIR: join(root, 'empty'), CODEX_HOME: codex };
    const setup = await run(['setup', 'codex'], env);
    expect(setup).toMatchObject({ code: 0, stderr: '' });
    expect(setup.stdout).toContain(`Installed Mindal's status hooks into Codex (${codex})`);
    expect(JSON.parse((await run(['setup', 'codex', '--json'], env)).stdout)).toMatchObject({ installed: true, changed: false, codexHome: codex });
    const bad = join(root, 'codex-bad');
    mkdirSync(bad, { recursive: true });
    writeFileSync(join(bad, 'hooks.json'), '{"hooks": []}');
    const result = await run(['setup', 'codex'], { MINDAL_DATA_DIR: join(root, 'empty'), CODEX_HOME: bad });
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/^mindal: "hooks" in hooks\.json is not an object .*nothing was changed/);
  });

  it('prints the skill with the rules agents need', async () => {
    const text = (await run(['skill', 'show'])).stdout;
    for (const needle of [
      '--workspace',
      "mindal session write \"$S\" 'claude \"",
      'mindal session press "$S" enter',
      '--status done,blocked,error,idle --timeout 540',
      '--status working,done,error,idle',
      'NEVER presses Enter',
      'mindal session read',
      'mindal status set',
      '--json',
      '| 4 | Mindal is not running |',
    ]) {
      expect(text).toContain(needle);
    }
  });
});

describe('sessionEndKeepsBar', () => {
  it('keeps the bar only for reason "clear"', () => {
    expect(sessionEndKeepsBar(hookObject('{"hook_event_name":"SessionEnd","reason":"clear"}'))).toBe(true);
    expect(sessionEndKeepsBar(hookObject('{"reason":"logout"}'))).toBe(false);
    expect(sessionEndKeepsBar(hookObject('{"reason":"prompt_input_exit"}'))).toBe(false);
    expect(sessionEndKeepsBar(hookObject(''))).toBe(false);
    expect(sessionEndKeepsBar(hookObject('{"reason":"clear"'))).toBe(false);
    expect(sessionEndKeepsBar(hookObject('"clear"'))).toBe(false);
  });
});

describe('isPromptSubmit', () => {
  it('is true only for the UserPromptSubmit hook\'s JSON', () => {
    expect(isPromptSubmit(hookObject('{"hook_event_name":"UserPromptSubmit","prompt":"hi"}'))).toBe(true);
    expect(isPromptSubmit(hookObject('{"hook_event_name":"PostToolUse"}'))).toBe(false);
    expect(isPromptSubmit(hookObject(''))).toBe(false);
    expect(isPromptSubmit(hookObject('{"hook_event_name":"UserPromptSubmit"'))).toBe(false);
    expect(isPromptSubmit(hookObject('"UserPromptSubmit"'))).toBe(false);
  });
});

describe('leavesOnlyShells', () => {
  const tasks = (...list: unknown[]) => leavesOnlyShells({ hook_event_name: 'Stop', background_tasks: list });
  const shell = { id: 'blck24h4g', type: 'shell', status: 'running', description: 'Run a sleep' };
  const subagent = { id: 'a8142c482343ecaf3', type: 'subagent', status: 'running', description: 'Look around' };

  it('is true when only background shells are left', () => {
    expect(tasks(shell)).toBe(true);
    expect(tasks(shell, { ...shell, id: 'b2' })).toBe(true);
    expect(tasks({ type: 'shell' })).toBe(true);
  });

  it('is false when nothing or something else is left, or the JSON does not say', () => {
    expect(tasks()).toBe(false);
    expect(tasks(subagent)).toBe(false);
    expect(tasks(shell, subagent)).toBe(false);
    expect(tasks(shell, { ...subagent, status: 'pending' })).toBe(false);
    expect(tasks(shell, 'shell')).toBe(false);
    expect(tasks({ id: 'b1' })).toBe(false);
    expect(leavesOnlyShells({ background_tasks: 'shell' })).toBe(false);
    expect(leavesOnlyShells({})).toBe(false);
    expect(leavesOnlyShells(undefined)).toBe(false);
  });
});

describe('isEphemeralHook', () => {
  it('is true only for a JSON whose transcript_path is null (Codex\'s internal threads)', () => {
    expect(isEphemeralHook(hookObject('{"hook_event_name":"UserPromptSubmit","transcript_path":null}'))).toBe(true);
    expect(isEphemeralHook(hookObject('{"hook_event_name":"PostToolUse","transcript_path":"/tmp/rollout.jsonl"}'))).toBe(false);
    expect(isEphemeralHook(hookObject('{"hook_event_name":"PostToolUse"}'))).toBe(false);
    expect(isEphemeralHook({ transcript_path: undefined })).toBe(false);
    expect(isEphemeralHook({ transcript_path: '' })).toBe(false);
    expect(isEphemeralHook(hookObject(''))).toBe(false);
    expect(isEphemeralHook(hookObject('null'))).toBe(false);
    expect(isEphemeralHook(undefined)).toBe(false);
  });
});

describe('reportedBarItems', () => {
  // A temp Claude config and home (`claudeEnv()`): the developer's real Claude setup is never read.
  const dataDir = join(root, 'report-data');
  const claudeJson = { oauthAccount: { organizationType: 'claude_max', organizationRateLimitTier: 'default_claude_max_5x' } };
  const env = claudeEnv(join(root, 'report'), { MINDAL_DATA_DIR: dataDir }, claudeJson);
  /** Friday 15 January 2027, 08:00 UTC. */
  const now = 1_800_000_000;
  // Clock times in UTC.
  let savedTz: string | undefined;
  beforeAll(() => {
    savedTz = process.env.TZ;
    process.env.TZ = 'UTC';
  });
  afterAll(() => {
    if (savedTz === undefined) delete process.env.TZ;
    else process.env.TZ = savedTz;
  });

  it('fills the default template with the plan from the config', () => {
    const statusLine = {
      model: { display_name: 'Opus' },
      effort: { level: 'high' },
      rate_limits: { five_hour: { used_percentage: 50, resets_at: now + 3600 }, seven_day: { used_percentage: 80, resets_at: now + 86400 } },
    };
    const items = reportedBarItems(env, root, statusLine, now);
    expect(items[0]).toEqual({ type: 'spacer' });
    expect(barText(items, now)).toBe('Max 5x │ Opus ◕ high │ 5h ▰▰▰▰▰▱▱▱▱▱ 50% 09:00 │ Week ▰▰▰▰▰▰▰▰▱▱ 80% Sat 08:00');
    expect(items.some((item) => item.type === 'meter' && item.color === 'yellow')).toBe(true);
    expect(barText(reportedBarItems({ ...env, ANTHROPIC_API_KEY: 'sk-test' }, root, { cost: { total_cost_usd: 1.5 } }, now), now)).toBe('API │ $1.50');
  });

  it("keeps a window the report lacks from the previous report's: as it was until its reset, estimated after", () => {
    const previous = { fiveHour: { used: 42, resetsAt: now + 3600 }, sevenDay: { used: 10, resetsAt: now + 86400 } };
    const statusLine = { rate_limits: { seven_day: { used_percentage: 67, resets_at: now + 2 * 86400 } } };
    // The report's own window wins; the missing 5h one comes from the previous report.
    expect(reportedLimits(statusLine, previous)).toEqual({ fiveHour: previous.fiveHour, sevenDay: { used: 67, resetsAt: now + 2 * 86400 } });
    const items = reportedBarItems(env, root, statusLine, now, reportedLimits(statusLine, previous));
    expect(barText(items, now)).toBe('Max 5x │ 5h ▰▰▰▰▱▱▱▱▱▱ 42% 09:00 │ Week ▰▰▰▰▰▰▰▱▱▱ 67% Sun 08:00');
    // The window switches to the estimate at the old reset, without a new report…
    expect(barText(items, now + 3600)).toBe('Max 5x │ 5h ▱▱▱▱▱▱▱▱▱▱ 0% 14:00 │ Week ▰▰▰▰▰▰▰▱▱▱ 67% Sun 08:00');
    // …and a report after it draws the estimate, anchored at the old reset.
    const later = now + 3600 + 600;
    expect(barText(reportedBarItems(env, root, statusLine, later, reportedLimits(statusLine, previous)), later)).toBe('Max 5x │ 5h ▱▱▱▱▱▱▱▱▱▱ 0% 14:00 │ Week ▰▰▰▰▰▰▰▱▱▱ 67% Sun 08:00');
  });

  it('picks the plan from the report alone: an API-key report shows no kept limits', () => {
    const previous = { fiveHour: { used: 42, resetsAt: now + 3600 } };
    const statusLine = { cost: { total_cost_usd: 1.5 } };
    const items = reportedBarItems({ ...env, ANTHROPIC_API_KEY: 'sk-test' }, root, statusLine, now, reportedLimits(statusLine, previous));
    expect(barText(items, now)).toBe('API │ $1.50');
  });

  it("ignores a malformed previous report's windows", () => {
    const statusLine = { rate_limits: { seven_day: { used_percentage: 67, resets_at: now + 2 * 86400 } } };
    const expected = barText(reportedBarItems(env, root, statusLine, now), now);
    for (const previous of ['junk', null, [1], { fiveHour: 'x' }, { fiveHour: { used: 'a', resetsAt: -5 } }, { five_hour: { used: 42 } }]) {
      expect(reportedLimits(statusLine, previous)).toEqual({ sevenDay: { used: 67, resetsAt: now + 2 * 86400 } });
      expect(barText(reportedBarItems(env, root, statusLine, now, reportedLimits(statusLine, previous)), now)).toBe(expected);
    }
    // Checked as the status line's windows: the percent clamped, a reset time outside a Date dropped.
    expect(reportedLimits({}, { fiveHour: { used: 140, resetsAt: now + 3600 }, extra: 1 })).toEqual({ fiveHour: { used: 100, resetsAt: now + 3600 } });
    // A window without a reset time is not kept: no estimate could ever replace it.
    expect(reportedLimits({}, { fiveHour: { used: 140, resetsAt: 1e300 }, sevenDay: { used: 30 } })).toEqual({});
  });

  it("uses the data folder's bar.txt, its mistakes as red items", () => {
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, 'bar.txt'), 'api: {plan} {nope}\n');
    try {
      const items = reportedBarItems({ ...env, ANTHROPIC_API_KEY: 'sk-test' }, root, {}, now);
      expect(barText(items, now)).toBe('API {nope?}');
      expect(items).toContainEqual(expect.objectContaining({ type: 'text', color: 'red', text: expect.stringContaining('nope') }));
    } finally {
      rmSync(join(dataDir, 'bar.txt'));
    }
  });
});

describe('routed background reports (status set --hook, bar report)', () => {
  const UUID = '9cb27d19-0cfd-4a2b-8c3d-1234567890ab';
  const env = claudeEnv(join(root, 'routed'), {
    MINDAL_DATA_DIR: join(root, 'routed-data'),
    MINDAL_SESSION_ID: 's_named',
    // Upper case: the job folder name is compared lower case.
    CLAUDE_JOB_DIR: join(root, 'jobs', '9CB27D19'),
  });

  /** Runs a command over a fake core: `session.route` gives three sessions, `failing` throws its error. */
  async function runRouted(argv: string[], stdin: string, failing: Record<string, RemoteError>) {
    const calls: Array<[string, Record<string, unknown> | undefined]> = [];
    const parsed = command(argv);
    const run = parsed.command.run({
      args: parsed.args,
      options: parsed.options,
      json: false,
      env,
      cwd: root,
      print: () => {},
      warn: () => {},
      readStdin: async () => stdin,
      call: async (method, params) => {
        calls.push([method, params]);
        if (method === 'session.route') return { sessions: ['s_a', 's_b', 's_c'] };
        const error = failing[`${method} ${String(params?.session)}`];
        if (error) throw error;
        return method === 'session.getBar' ? { items: [], memo: null } : {};
      },
      connection: async () => {
        throw new Error('no connection');
      },
    });
    return { run, calls };
  }
  const gone = (code: 'exited' | 'not_found') => new RemoteError({ code, message: code });

  it('bar report skips a routed session that is gone, and never records the Claude session on the attach session', async () => {
    const { run, calls } = await runRouted(['bar', 'report'], JSON.stringify({ session_id: UUID }), {
      'session.getBar s_a': gone('exited'),
      'session.setBar s_b': gone('not_found'),
    });
    await run;
    expect(calls[0]).toEqual(['session.route', { background: true, claudeSession: UUID, jobId: '9cb27d19' }]);
    const setBars = calls.filter(([method]) => method === 'session.setBar');
    expect(setBars.map(([, params]) => params?.session)).toEqual(['s_b', 's_c']);
    for (const [, params] of setBars) {
      expect(params).toMatchObject({ background: true, jobId: '9cb27d19' });
      expect(params?.claudeSession).toBeUndefined();
    }
  });

  it('status set --hook skips a routed session that is gone, and throws other errors', async () => {
    const input = JSON.stringify({ session_id: UUID, reason: 'other' });
    const { run, calls } = await runRouted(['status', 'set', 's_named', 'idle', '--hook'], input, { 'session.setStatus s_a': gone('exited') });
    await run;
    expect(calls.filter(([method]) => method !== 'session.route').map(([method, params]) => `${method} ${String(params?.session)}`)).toEqual([
      'session.setStatus s_a',
      'session.setStatus s_b',
      'session.setBar s_b',
      'session.setStatus s_c',
      'session.setBar s_c',
    ]);
    const other = await runRouted(['status', 'set', 's_named', 'working', '--hook'], input, {
      'session.setStatus s_a': new RemoteError({ code: 'internal', message: 'boom' }),
    });
    await expect(other.run).rejects.toThrow('boom');
  });

  it('status set --hook sends keepMsg to every routed session without --msg, and the message with it', async () => {
    const input = JSON.stringify({ session_id: UUID });
    const kept = await runRouted(['status', 'set', 's_named', 'working', '--hook'], input, {});
    await kept.run;
    const keptCalls = kept.calls.filter(([method]) => method === 'session.setStatus');
    expect(keptCalls).toHaveLength(3);
    for (const [, params] of keptCalls) {
      expect(params).toMatchObject({ state: 'working', keepMsg: true, background: true, jobId: '9cb27d19' });
      expect(params).not.toHaveProperty('msg');
    }
    const given = await runRouted(['status', 'set', 's_named', 'working', '--hook', '--msg', 'testing'], input, {});
    await given.run;
    const givenCalls = given.calls.filter(([method]) => method === 'session.setStatus');
    expect(givenCalls).toHaveLength(3);
    for (const [, params] of givenCalls) {
      expect(params).toMatchObject({ state: 'working', msg: 'testing' });
      expect(params).not.toHaveProperty('keepMsg');
    }
  });

  it('status set working --hook from UserPromptSubmit sends neither keepMsg nor a message (a new turn)', async () => {
    const prompt = await runRouted(['status', 'set', 's_named', 'working', '--hook'], JSON.stringify({ session_id: UUID, hook_event_name: 'UserPromptSubmit' }), {});
    await prompt.run;
    const promptCalls = prompt.calls.filter(([method]) => method === 'session.setStatus');
    expect(promptCalls).toHaveLength(3);
    for (const [, params] of promptCalls) {
      expect(params).toMatchObject({ state: 'working', background: true, jobId: '9cb27d19' });
      expect(params).not.toHaveProperty('keepMsg');
      expect(params).not.toHaveProperty('msg');
    }
    const tool = await runRouted(['status', 'set', 's_named', 'working', '--hook'], JSON.stringify({ session_id: UUID, hook_event_name: 'PostToolUse' }), {});
    await tool.run;
    for (const [, params] of tool.calls.filter(([method]) => method === 'session.setStatus')) {
      expect(params).toMatchObject({ state: 'working', keepMsg: true });
    }
  });

  it('status set --hook says it is a hook, and `done` whether only background shells are left', async () => {
    const setStatus = async (argv: string[], background_tasks: unknown[]) => {
      const { run, calls } = await runRouted(['status', 'set', 's_named', ...argv], JSON.stringify({ session_id: UUID, background_tasks }), {});
      await run;
      return calls.find(([method]) => method === 'session.setStatus')![1]!;
    };
    const shell = { type: 'shell', status: 'running' };
    expect(await setStatus(['done', '--hook'], [shell])).toMatchObject({ state: 'done', hook: true, shellsLeft: true });
    for (const [state, tasks] of [
      ['done', []],
      ['done', [shell, { type: 'subagent', status: 'running' }]],
      ['working', [shell]],
    ] as const) {
      const params = await setStatus([state, '--hook'], [...tasks]);
      expect(params).toMatchObject({ state, hook: true });
      expect(params).not.toHaveProperty('shellsLeft');
    }
    expect(await setStatus(['done'], [shell])).not.toHaveProperty('hook');
  });

  it('status set --hook skips a hook JSON with transcript_path null without calling Mindal', async () => {
    for (const state of ['working', 'blocked', 'done', 'idle']) {
      const input = JSON.stringify({ session_id: UUID, hook_event_name: 'UserPromptSubmit', transcript_path: null });
      const { run, calls } = await runRouted(['status', 'set', 's_named', state, '--hook'], input, {});
      expect(await run).toEqual({ json: { skipped: true }, text: null });
      expect(calls).toEqual([]);
    }
    for (const state of ['working', 'blocked', 'done']) {
      const kept = await runRouted(['status', 'set', 's_named', state, '--hook'], JSON.stringify({ session_id: UUID, transcript_path: '/t.jsonl' }), {});
      await kept.run;
      expect(kept.calls.filter(([method]) => method === 'session.setStatus')).toHaveLength(3);
    }
  });

  it('status set --hook reads stdin for every state, with or without the background supervisor', async () => {
    const reads = async (state: string, hookEnv: Record<string, string | undefined>, extra: string[] = []): Promise<number> => {
      let count = 0;
      const parsed = command(['status', 'set', 's_named', state, '--hook', ...extra]);
      await parsed.command
        .run({
          args: parsed.args,
          options: parsed.options,
          json: false,
          env: hookEnv,
          cwd: root,
          print: () => {},
          warn: () => {},
          readStdin: async () => {
            count++;
            return '';
          },
          call: async () => ({ sessions: [] }),
          connection: async () => {
            throw new Error('no connection');
          },
        })
        .catch(() => undefined);
      return count;
    };
    const plain = { ...env, CLAUDE_JOB_DIR: undefined };
    expect(await reads('blocked', plain)).toBe(1);
    expect(await reads('done', plain)).toBe(1);
    expect(await reads('working', plain, ['--msg', 'testing'])).toBe(1);
    expect(await reads('working', plain)).toBe(1);
    expect(await reads('idle', plain)).toBe(1);
    expect(await reads('error', plain)).toBe(1);
    expect(await reads('done', env)).toBe(1);
  });
});
