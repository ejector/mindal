import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, promises, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { CLAUDE_SEARCH_LIMIT, ClaudeSearch, ConversationScanner, saidIn, type ClaudeSearchOptions } from '../../src/core/claude-search';
import { claudeSessionBytesRead, resetClaudeSessionBytesRead } from '../../src/core/claude-sessions';
import { startCore } from '../../src/core/core';
import type { PtyBackend } from '../../src/core/pty-backend';
import type { ClaudeSearchUpdate } from '../../src/core/types';

const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'mindal-search-')));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const encode = (cwd: string) => cwd.replace(/[^a-zA-Z0-9]/g, '-');
const lines = (...entries: unknown[]) => entries.map((entry) => `${JSON.stringify(entry)}\n`).join('');

// Entries as Claude Code writes them.
const user = (content: unknown, extra: object = {}) => ({ parentUuid: null, isSidechain: false, type: 'user', message: { role: 'user', content }, ...extra });
const claude = (content: unknown, extra: object = {}) => ({
  parentUuid: null,
  isSidechain: false,
  message: { model: 'claude', type: 'message', role: 'assistant', content: typeof content === 'string' ? [{ type: 'text', text: content }] : content },
  type: 'assistant',
  ...extra,
});
const queued = (prompt: unknown, extra: object = {}) => ({
  type: 'attachment',
  attachment: { type: 'queued_command', commandMode: 'prompt', prompt, origin: { kind: 'human' }, ...extra },
});

let configs = 0;
/** A Claude config folder of the test's own, with a search over it. */
function setup(options: ClaudeSearchOptions = {}) {
  const config = join(root, `config-${++configs}`);
  const fileOf = (id: number, cwd: string) => join(config, 'projects', encode(cwd), `${uuid(id)}.jsonl`);
  return {
    config,
    search: new ClaudeSearch(async () => config, { home: join(root, 'home'), ...options }),
    fileOf,
    /** Writes a conversation's file, last written at `mtime` (s). */
    put(id: number, cwd: string, text: string, mtime = 1000 + id) {
      const path = fileOf(id, cwd);
      mkdirSync(join(path, '..'), { recursive: true });
      writeFileSync(path, text);
      utimesSync(path, mtime, mtime);
      return path;
    },
  };
}

/** All the updates of a search. */
async function updates(search: ClaudeSearch, query: string, signal = new AbortController().signal): Promise<ClaudeSearchUpdate[]> {
  const all: ClaudeSearchUpdate[] = [];
  await search.search(query, (update) => all.push(update), signal);
  return all;
}

/** The last update of a search. */
async function result(search: ClaudeSearch, query: string): Promise<ClaudeSearchUpdate> {
  const last = (await updates(search, query)).at(-1)!;
  expect(last.done).toBe(true);
  expect(last.read).toBe(last.total);
  return last;
}

const ids = (update: ClaudeSearchUpdate) => update.rows.map((row) => Number(row.id.slice(-12)));

describe('saidIn', () => {
  const text = (entry: unknown) => saidIn(entry)?.text ?? null;

  it('gives what the user and Claude said', () => {
    expect(saidIn(user('hello'))).toEqual({ who: 'user', text: 'hello' });
    expect(saidIn(user([{ type: 'image' }, { type: 'text', text: 'one' }, { type: 'text', text: 'two' }]))).toEqual({ who: 'user', text: 'one\ntwo' });
    expect(saidIn(claude([{ type: 'thinking', thinking: 'hm' }, { type: 'text', text: 'answer' }, { type: 'tool_use', input: { command: 'ls' } }]))).toEqual({ who: 'claude', text: 'answer' });
    expect(saidIn(user('hello', { origin: { kind: 'human' } }))?.who).toBe('user');
  });

  it('gives the prompts typed while Claude was working', () => {
    expect(saidIn(queued('wait'))).toEqual({ who: 'user', text: 'wait' });
    expect(text(queued([{ type: 'text', text: 'blocks' }]))).toBe('blocks');
    expect(text(queued('no origin', { origin: undefined }))).toBe('no origin');
    expect(text(queued('done', { commandMode: 'task-notification' }))).toBeNull();
    expect(text(queued('peer', { origin: { kind: 'peer' } }))).toBeNull();
    expect(text(queued('meta', { isMeta: true }))).toBeNull();
    expect(text({ type: 'attachment', attachment: { type: 'file', prompt: 'x' } })).toBeNull();
  });

  it('gives slash commands with their arguments and ! commands', () => {
    expect(text(user('<command-message>plan</command-message>\n<command-name>/plan</command-name>\n<command-args>the <b> tree</command-args>'))).toBe('/plan the <b> tree');
    expect(text(user('<command-name>/clear</command-name>\n<command-message>clear</command-message>\n<command-args></command-args>'))).toBe('/clear');
    expect(text(user('<bash-input>git status</bash-input>'))).toBe('git status');
  });

  it('keeps tags the user typed and the text of pasted content', () => {
    expect(text(user('<div>mine</div>'))).toBe('<div>mine</div>');
    expect(text(user('see <pasted_content id="1">the log</pasted_content> there'))).toBe('see the log there');
  });

  it('gives the prompt after what an IDE, a teammate or a hook put before it', () => {
    expect(text(user('<ide_opened_file>The user opened /a/b.ts.</ide_opened_file>\nfix the tree'))).toBe('fix the tree');
    expect(text(user('<ide_selection>\nx < 1\n</ide_selection> <ide_diagnostics>[]</ide_diagnostics>\n<div>mine</div>'))).toBe('<div>mine</div>');
    expect(text(user('<ide_opened_file>x</ide_opened_file><command-name>/plan</command-name><command-args>the tree</command-args>'))).toBe('/plan the tree');
    expect(text(user([{ type: 'text', text: '<ide_opened_file>x</ide_opened_file>' }, { type: 'text', text: 'mine' }]))).toBe('mine');
    // Only at the start, and only these tags.
    for (const own of ['why is <ide_selection>x</ide_selection> here', '<ide_other>mine</ide_other>', '<ide>mine</ide>', '<system-reminder_x>mine']) {
      expect(text(user(own))).toBe(own);
    }
  });

  it('gives nothing for texts nobody in the conversation wrote', () => {
    for (const entry of [
      user('meta', { isMeta: true }),
      user('side', { isSidechain: true }),
      claude('side', { isSidechain: true }),
      user('summary', { isCompactSummary: true }),
      user('peer', { origin: { kind: 'peer' } }),
      user('note', { origin: { kind: 'task-notification' } }),
      user([{ type: 'tool_result', content: 'x' }, { type: 'text', text: 'y' }]),
      user('<local-command-stdout>x</local-command-stdout>'),
      user('<local-command-caveat>x</local-command-caveat>'),
      user('<bash-stdout>x</bash-stdout><bash-stderr></bash-stderr>'),
      user('<bash-stderr>x</bash-stderr>'),
      user('<task-notification>x</task-notification>'),
      user([{ type: 'text', text: '<system-reminder>x</system-reminder>' }]),
      user('<ide_opened_file>x</ide_opened_file>'),
      user('<ide_selection>x</ide_selection>\n'),
      user('<ide_diagnostics>x</ide_diagnostics>'),
      user('<ide_selection>not closed'),
      user('<teammate-message teammate_id="lead" color="blue">\nx\n</teammate-message>\n\n<teammate-message teammate_id="dev">y</teammate-message>'),
      user('<user-prompt-submit-hook>x</user-prompt-submit-hook>'),
      user('[Request interrupted by user]'),
      user([{ type: 'text', text: '[Request interrupted by user for tool use]' }]),
      user('  \n'),
      claude('error', { isApiErrorMessage: true }),
      claude([{ type: 'thinking', thinking: 'x' }]),
      { type: 'assistant', message: { model: '<synthetic>', content: [{ type: 'text', text: 'x' }] } },
      { type: 'user' },
      { type: 'ai-title', aiTitle: 'x' },
      { type: 'attachment' },
      null,
      'text',
      [],
    ]) {
      expect(saidIn(entry), JSON.stringify(entry)).toBeNull();
    }
    expect(text(user([{ type: 'text', text: '<system-reminder>x</system-reminder>' }, { type: 'text', text: 'mine' }]))).toBe('mine');
  });
});

describe('ConversationScanner', () => {
  const cwdOf = (project: string, ...cwds: string[]) => {
    const scanner = new ConversationScanner(project);
    for (const cwd of cwds) scanner.feed(JSON.stringify(user('x', { cwd, sessionId: 's' })));
    return scanner.cwd;
  };

  it('takes the last folder that the project folder is named after, else the first one', () => {
    expect(cwdOf('-work-app', '/work/app', '/work/app/src', '/other')).toBe('/work/app');
    expect(cwdOf('-work-app', '/tmp', '/work.app', '/work/app', '/tmp')).toBe('/work/app');
    expect(cwdOf('-gone', '/one', '/two')).toBe('/one');
    expect(cwdOf('-gone')).toBeNull();
    expect(cwdOf('C--work-app', 'C:\\work\\app', 'C:\\work\\app\\"x"\\')).toBe('C:\\work\\app');
    expect(cwdOf('-x', 'C:\\work\\"x"\\')).toBe('C:\\work\\"x"\\');
  });

  it('knows a folder with a long name by its first 200 characters', () => {
    const long = `/work/${'long/'.repeat(60)}end`;
    const project = `${encode(long).slice(0, 200)}-1a2b3c`;
    expect(cwdOf(project, '/first', long, '/last')).toBe(long);
    // The folders inside it have the same first 200 characters.
    expect(cwdOf(project, long, `${long}/src/deep`)).toBe(long);
    expect(cwdOf(project, '/first', `${long}/src`, long, `${long}/src`)).toBe(long);
  });

  it('does not parse tool results, tool calls and service entries', () => {
    const scanner = new ConversationScanner('-w');
    const parse = vi.spyOn(JSON, 'parse');
    try {
      scanner.feed(JSON.stringify(user([{ type: 'tool_result', content: 'x' }])));
      scanner.feed(JSON.stringify(claude([{ type: 'tool_use', input: { a: 1 } }])));
      scanner.feed(JSON.stringify({ type: 'progress', data: 'x' }));
      expect(parse).not.toHaveBeenCalled();
    } finally {
      parse.mockRestore();
    }
  });

  it('goes on from a snapshot without changing it', () => {
    const scanner = new ConversationScanner('-w');
    scanner.feed(JSON.stringify(user('one', { cwd: '/w' })));
    const state = scanner.snapshot();
    const next = new ConversationScanner('-w', state);
    next.feed(JSON.stringify(claude('two')));
    expect(next.messages.map((message) => message.text)).toEqual(['one', 'two']);
    expect(next.cwd).toBe('/w');
    expect(state.messages).toHaveLength(1);
  });
});

describe('ClaudeSearch', () => {
  afterEach(() => vi.restoreAllMocks());

  it('finds what was said in every project, and only that', async () => {
    const { search, put, config } = setup();
    put(1, '/work/one', lines(user('please paint the kestrel', { cwd: '/work/one' }), claude('done'), { type: 'ai-title', aiTitle: 'Birds hiddentitle' }));
    put(2, '/work/two', lines(user('hello', { cwd: '/work/two' }), claude('a kestrel flies'), queued('and the osprey'), user('hiddensummary', { isCompactSummary: true })));
    put(
      3,
      '/work/two',
      lines(
        user('<command-message>plan</command-message>\n<command-name>/plan</command-name>\n<command-args>feed the magpie</command-args>'),
        user([{ type: 'tool_result', content: 'hiddentool' }]),
        claude([{ type: 'thinking', thinking: 'hiddenthought' }, { type: 'tool_use', input: { command: 'hiddeninput' } }]),
        user('hiddenmeta', { isMeta: true }),
        user('<task-notification>hiddennote</task-notification>', { origin: { kind: 'task-notification' } }),
      ),
    );
    const subagents = join(config, 'projects', encode('/work/one'), uuid(1), 'subagents');
    mkdirSync(subagents, { recursive: true });
    writeFileSync(join(subagents, `${uuid(9)}.jsonl`), lines(user('hiddenagent')));
    writeFileSync(join(config, 'projects', encode('/work/one'), 'agent-1.jsonl'), lines(user('hiddenagent')));

    const birds = await result(search, 'kestrel');
    expect(birds.rows).toMatchObject([
      { id: uuid(2), title: 'hello', folder: '/work/two', who: 'claude', snippet: 'a kestrel flies', marks: [[2, 9]], mtime: 1_002_000 },
      { id: uuid(1), title: 'Birds hiddentitle', folder: '/work/one', who: 'user', snippet: 'please paint the kestrel' },
    ]);
    expect(birds).toMatchObject({ found: 2, total: 3 });
    expect(ids(await result(search, 'osprey'))).toEqual([2]);
    expect((await result(search, 'magpie')).rows).toMatchObject([{ id: uuid(3), title: '/plan feed the magpie', who: 'user' }]);
    expect(await result(search, 'hidden')).toMatchObject({ rows: [], found: 0 });
  });

  it('puts the conversations with all the words in one message first, each group by activity', async () => {
    const { search, put } = setup();
    const at = (day: number) => ({ uuid: uuid(day), timestamp: new Date(Date.UTC(2026, 0, day)).toISOString() });
    const mtime = Date.UTC(2026, 1, 1) / 1000;
    put(1, '/w', lines(user('red green', at(1))), mtime);
    put(2, '/w', lines(user('red', at(4)), claude('green', at(5))), mtime + 1);
    put(3, '/w', lines(user('green and red', at(3))), mtime);
    put(4, '/w', lines(user('green', at(6)), claude('red', at(7))), mtime);
    put(5, '/w', lines(user('red', at(9))), mtime);
    const found = await result(search, 'red green');
    expect(ids(found)).toEqual([3, 1, 4, 2]);
    expect(found.rows[0]!.mtime).toBe(Date.UTC(2026, 0, 3));
  });

  it('gives at most 200 rows, the best ones, and counts all', async () => {
    const { search, put } = setup();
    // The oldest file is read last and still comes first: it has both words in one message.
    put(1, '/w', lines(user('red green')));
    for (let i = 2; i <= 230; i++) put(i, '/w', lines(user('red'), claude('green')));
    const { rows, found } = await result(search, 'red green');
    expect(rows).toHaveLength(CLAUDE_SEARCH_LIMIT);
    expect(found).toBe(230);
    expect([rows[0]!.id, rows[1]!.id, rows[199]!.id]).toEqual([uuid(1), uuid(230), uuid(32)]);
  });

  it('counts a conversation with files in two projects once: the newest file', async () => {
    const { search, put } = setup();
    put(1, '/old', lines(user('red old', { cwd: '/old' })), 1000);
    put(1, '/new', lines(user('red new', { cwd: '/new' })), 2000);
    expect(await result(search, 'red')).toMatchObject({ found: 1, total: 1, rows: [{ folder: '/new' }] });
    expect(await search.folderOf(uuid(1))).toEqual({ cwd: '/new' });
  });

  it('finds an appended message, reading only the new bytes', async () => {
    const { search, put } = setup();
    const path = put(1, '/w', lines(user('first question'), claude('x'.repeat(200_000))));
    resetClaudeSessionBytesRead();
    expect((await result(search, 'heron')).found).toBe(0);
    expect(claudeSessionBytesRead()).toBe(statSync(path).size);

    resetClaudeSessionBytesRead();
    expect((await result(search, 'question')).found).toBe(1);
    expect(claudeSessionBytesRead()).toBe(0);

    const added = lines(claude('a heron'));
    appendFileSync(path, added);
    // Both searches see the new text; the old one is still there.
    expect((await result(search, 'heron question')).found).toBe(1);
    // The 64 bytes before the old end are compared.
    expect(claudeSessionBytesRead()).toBe(64 + Buffer.byteLength(added));
  });

  it('reads a half-written last line again once it is complete', async () => {
    const { search, put } = setup();
    const line = lines(claude('a heron'));
    const path = put(1, '/w', lines(user('question')) + line.slice(0, 80));
    expect((await result(search, 'heron')).found).toBe(0);
    expect((await result(search, 'question')).found).toBe(1);
    appendFileSync(path, line.slice(80));
    expect((await result(search, 'heron')).found).toBe(1);
  });

  it('skips broken lines and files that cannot be read', async () => {
    const { search, put } = setup();
    put(1, '/w', `not json\nnull\n{"type":"user","message":{"role":"user"\n${lines(user('red'))}`);
    const locked = put(2, '/w', lines(user('red')));
    put(3, '/w', '');
    const readable = process.platform === 'win32' || process.getuid?.() === 0;
    if (!readable) chmodSync(locked, 0o000);
    try {
      expect(await result(search, 'red')).toMatchObject({ found: readable ? 2 : 1, total: 2 });
    } finally {
      chmodSync(locked, 0o600);
    }
    expect((await result(search, 'red')).found).toBe(2);
  });

  it('finds nothing without a config folder, and without words', async () => {
    const { search, put } = setup();
    expect(await updates(search, 'red')).toEqual([{ rows: [], found: 0, read: 0, total: 0, done: true }]);
    expect(await search.folderOf(uuid(1))).toBeNull();
    put(1, '/w', lines(user('red')));
    expect(await updates(search, '""')).toEqual([{ rows: [], found: 0, read: 1, total: 1, done: true }]);
  });

  it('gives an update after 100 ms when nothing is found yet, then the first row at once', async () => {
    const { config, put } = setup();
    put(1, '/w', lines(user('red')));
    let ready!: (dir: string) => void;
    const search = new ClaudeSearch(() => new Promise((resolve) => (ready = resolve)));
    const all: ClaudeSearchUpdate[] = [];
    const start = performance.now();
    let firstAt = 0;
    const run = search.search(
      'red',
      (update) => {
        firstAt ||= performance.now() - start;
        all.push(update);
      },
      new AbortController().signal,
    );
    await vi.waitFor(() => expect(all).toHaveLength(1), { timeout: 5000, interval: 5 });
    expect(all[0]).toEqual({ rows: [], found: 0, read: 0, total: 0, done: false });
    expect(firstAt).toBeGreaterThan(90);
    ready(config);
    await run;
    expect(all.slice(-2)).toMatchObject([
      { rows: [{ id: uuid(1) }], found: 1, total: 1, done: false },
      { rows: [{ id: uuid(1) }], found: 1, total: 1, done: true },
    ]);
  });

  it('reports nothing more once aborted, and the next search goes on from what was read', async () => {
    const { search, put } = setup();
    let bytes = 0;
    for (let i = 1; i <= 30; i++) bytes += statSync(put(i, '/w', lines(user('red'), claude(`x${i} `.repeat(20_000))))).size;
    resetClaudeSessionBytesRead();
    const abort = new AbortController();
    const old: ClaudeSearchUpdate[] = [];
    const first = search.search(
      'red',
      (update) => {
        old.push(update);
        abort.abort();
      },
      abort.signal,
    );
    await vi.waitFor(() => expect(old).toHaveLength(1), { timeout: 5000, interval: 1 });
    const next = await result(search, 'x7');
    await first;
    expect(ids(next)).toEqual([7]);
    expect(old).toHaveLength(1);
    expect(old[0]!.done).toBe(false);
    // Every file was read once, by one search or the other.
    expect(claudeSessionBytesRead()).toBe(bytes);
  });

  it('reads a file once for two searches at the same time', async () => {
    const { search, put } = setup();
    const size = statSync(put(1, '/w', lines(user('red'), claude('green '.repeat(50_000))))).size;
    resetClaudeSessionBytesRead();
    const [red, green, folder] = await Promise.all([result(search, 'red'), result(search, 'green'), search.folderOf(uuid(1))]);
    expect([red.found, green.found, folder]).toEqual([1, 1, { cwd: null }]);
    expect(claudeSessionBytesRead()).toBe(size);
  });

  it('gives the event loop turns while it matches conversations in memory', async () => {
    const { search, put } = setup();
    for (let i = 1; i <= 20; i++) put(i, '/w', lines(user('red')));
    await result(search, 'red');
    // Every look at the clock takes 5 ms.
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => (now += 5));
    let turns = 0;
    let turnsAtEnd = -1;
    await search.search(
      'red',
      ({ found, done }) => {
        // The first row comes as the matching begins; no file is read and no folder looked at after it.
        if (found === 1) setImmediate(() => turns++);
        if (done) turnsAtEnd = turns;
      },
      new AbortController().signal,
    );
    expect(turnsAtEnd).toBe(1);
  });

  it('drops the text some time after the last use', async () => {
    const { search, put } = setup({ releaseMs: 40 });
    const path = put(1, '/w', lines(user('red')));
    const { size } = statSync(path);
    await result(search, 'red');
    resetClaudeSessionBytesRead();
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect((await result(search, 'red')).found).toBe(1);
    expect(claudeSessionBytesRead()).toBe(size);
  });

  it('drops the text of a file that is gone', async () => {
    const { search, put } = setup();
    const path = put(1, '/w', lines(user('red')));
    const { size } = statSync(path);
    await result(search, 'red');
    rmSync(path);
    expect(await result(search, 'red')).toMatchObject({ found: 0, total: 0 });
    // The same file again, as old as before: the text in memory would do for it.
    put(1, '/w', lines(user('red')));
    resetClaudeSessionBytesRead();
    expect((await result(search, 'red')).found).toBe(1);
    expect(claudeSessionBytesRead()).toBe(size);
  });

  it('drops the text and ends the searches when disposed', async () => {
    const { search, put } = setup();
    put(1, '/w', lines(user('red')));
    await result(search, 'red');
    expect(search.keptConversations).toBe(1);
    const stopped = updates(search, 'red');
    search.dispose();
    expect(search.keptConversations).toBe(0);
    expect(await stopped).toEqual([]);
    expect(await updates(search, 'red')).toEqual([]);
    expect(search.keptConversations).toBe(0);
  });

  it('says where a conversation belongs, and which folders are gone', async () => {
    const home = join(root, 'home');
    const here = join(home, 'app');
    mkdirSync(join(here, 'src'), { recursive: true });
    const gone = join(root, 'gone');
    const { search, put } = setup();
    put(1, here, lines(user('red', { cwd: here }), user('red', { cwd: join(here, 'src') })));
    put(2, gone, lines(user('red', { cwd: gone })));
    put(3, '/unknown', lines(user('red')));
    put(4, home, lines(user('red', { cwd: home })));
    const { rows } = await result(search, 'red');
    expect(rows.map(({ folder, deleted }) => [folder, deleted])).toEqual([
      ['~', false],
      [null, false],
      [gone, true],
      [join('~', 'app'), false],
    ]);
    expect(await search.folderOf(uuid(1))).toEqual({ cwd: here });
    expect(await search.folderOf(uuid(2))).toEqual({ cwd: gone });
    expect(await search.folderOf(uuid(3))).toEqual({ cwd: null });
    expect(await search.folderOf(uuid(5))).toBeNull();
    expect(await search.folderOf(`../${encode(here)}/${uuid(1)}`)).toBeNull();
  });

  it('does not wait for folders that do not answer, and looks at each only once', async () => {
    const { search, put } = setup();
    const here = join(root, 'answers');
    mkdirSync(here, { recursive: true });
    const gone = join(root, 'answers-gone');
    put(1, gone, lines(user('red', { cwd: gone })));
    put(2, here, lines(user('red', { cwd: here })));
    put(3, '/dead/share', lines(user('red', { cwd: '/dead/share' })));
    const stat = promises.stat;
    let answer!: () => void;
    const answered = new Promise<void>((resolve) => (answer = resolve));
    const looks: string[] = [];
    vi.spyOn(promises, 'stat').mockImplementation((async (path: string) => {
      if (path !== '/dead/share') return stat(path);
      looks.push(path);
      await answered;
      throw Object.assign(new Error('gone'), { code: 'ENOENT' });
    }) as unknown as typeof promises.stat);

    const flags = (update: ClaudeSearchUpdate) => update.rows.map(({ deleted }) => deleted);
    const all = await updates(search, 'red');
    expect(ids(all[0]!)).toEqual([3]); // the first row, at once
    expect(ids(all.at(-1)!)).toEqual([3, 2, 1]);
    expect(all.at(-1)!.done).toBe(true);
    expect(flags(all.at(-1)!)).toEqual([false, false, true]);
    expect(flags(await result(search, 'red'))).toEqual([false, false, true]);
    expect(looks).toHaveLength(1);

    // An answer during a search corrects the row.
    const seen: ClaudeSearchUpdate[] = [];
    const onUpdate = (update: ClaudeSearchUpdate) => {
      seen.push(update);
      answer();
    };
    await search.search('red', onUpdate, new AbortController().signal);
    expect(flags(seen[0]!)).toEqual([false]);
    expect(flags(seen.at(-1)!)).toEqual([true, false, true]);
    expect(looks).toHaveLength(1);
  });

  it('keeps reading files while many folders do not answer', async () => {
    const { search, put } = setup();
    for (let i = 1; i <= 8; i++) put(i, `/dead/${i}`, lines(user('red', { cwd: `/dead/${i}` })));
    const stat = promises.stat;
    const answers: (() => void)[] = [];
    vi.spyOn(promises, 'stat').mockImplementation((async (path: string) => {
      if (path.startsWith('/dead/')) await new Promise<void>((resolve) => answers.push(resolve));
      return stat(path);
    }) as unknown as typeof promises.stat);
    expect((await result(search, 'red')).found).toBe(8);
    expect(answers).toHaveLength(2); // fewer than the threads that Node reads files with
    // The others get their turn.
    for (let i = 0; i < 8; i++) {
      await vi.waitFor(() => expect(answers.length).toBeGreaterThan(i), { timeout: 5000, interval: 1 });
      answers[i]!();
    }
    expect((await result(search, 'red')).found).toBe(8);
  });

  it('logs nothing, and an error names no query', async () => {
    const logged = (['log', 'info', 'warn', 'error', 'debug'] as const).map((name) => vi.spyOn(console, name).mockImplementation(() => undefined));
    const { search, put } = setup();
    put(1, '/w', `{"type":"user","message":"secrettext\n${lines(user('secrettext'))}`);
    await result(search, 'secrettext');
    for (const spy of logged) expect(spy).not.toHaveBeenCalled();
    const broken = new ClaudeSearch(() => Promise.reject(new Error('no config folder')));
    await expect(updates(broken, 'secretquery')).rejects.toThrow(/^no config folder$/);
  });

  it('is reached through the core, which ends it at shutdown', async () => {
    const { config, put } = setup();
    const home = join(root, 'core-home');
    mkdirSync(home, { recursive: true });
    put(1, home, lines(user('red', { cwd: home })));
    const backend: PtyBackend = {
      spawn: () => {
        throw new Error('no spawn');
      },
    };
    const core = await startCore({ dataDir: join(root, 'data'), home, claudeConfigDir: config, backend, shellOverride: '/bin/bash', loginEnv: {} });
    const all: ClaudeSearchUpdate[] = [];
    try {
      await core.searchClaude('red', (update) => all.push(update), new AbortController().signal);
      expect(all.at(-1)).toMatchObject({ done: true, rows: [{ id: uuid(1), folder: '~' }] });
      expect(await core.claudeFolder(uuid(1))).toEqual({ cwd: home });
    } finally {
      await core.shutdown();
    }
    const before = all.length;
    await core.searchClaude('red', (update) => all.push(update), new AbortController().signal);
    expect(all).toHaveLength(before);
  });
});
