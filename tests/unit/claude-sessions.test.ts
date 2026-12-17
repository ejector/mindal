import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CLAUDE_READ_CHUNK,
  backgroundClaudeJobs,
  claudeProcessCheck,
  claudeProjectDir,
  claudeSessionBytesRead,
  claudeSessionCacheSize,
  clearClaudeSessionCache,
  listClaudeSessions,
  parseClaudeSession,
  processAlive,
  resetClaudeSessionBytesRead,
} from '../../src/core/claude-sessions';
import { startCore } from '../../src/core/core';
import type { PtyBackend } from '../../src/core/pty-backend';

const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'mindal-cs-')));
afterAll(() => rmSync(root, { recursive: true, force: true }));
beforeEach(() => clearClaudeSessionCache());

const j = (...lines: unknown[]) => lines.map((l) => JSON.stringify(l)).join('\n');
const user = (content: unknown, extra: object = {}) => ({ type: 'user', message: { role: 'user', content }, ...extra });
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

describe('parseClaudeSession', () => {
  it('falls back to the last prompt (as claude --resume does), then to the first message', () => {
    const text = j(user('first'), { type: 'last-prompt', lastPrompt: 'old' }, user('second'), { type: 'last-prompt', lastPrompt: 'newest' });
    const p = parseClaudeSession(text);
    expect(p.lastPrompt).toBe('newest');
    expect(p.firstPrompt).toBe('first');
    expect(parseClaudeSession(j({ type: 'last-prompt', leafUuid: 'x' })).lastPrompt).toBeNull();
  });

  it('takes the entry\'s own timestamp, not one nested in a payload', () => {
    const line = '{"type":"user","message":{"role":"user","content":"x"},"timestamp":"2026-12-09T10:00:00.000Z","toolUseResult":{"timestamp":"2021-01-01T00:00:00.000Z"}}';
    expect(parseClaudeSession(line).activity).toBe(Date.parse('2026-12-09T10:00:00.000Z'));
  });

  it('takes the entry\'s own timestamp when a payload before it carries one', () => {
    const uuid = '11111111-2222-3333-4444-555555555555';
    const line = `{"parentUuid":null,"message":{"role":"assistant","content":[{"type":"tool_use","input":{"timestamp":"2021-01-01T00:00:00.000Z","uuid":"${uuid}","timestamp2":1}}]},"type":"assistant","uuid":"${uuid}","timestamp":"2026-12-09T10:00:00.000Z"}`;
    expect(parseClaudeSession(line).activity).toBe(Date.parse('2026-12-09T10:00:00.000Z'));
    const nestedAfter = `{"type":"user","uuid":"${uuid}","timestamp":"2026-12-09T10:00:00.000Z","toolUseResult":{"timestamp":"2021-01-01T00:00:00.000Z"}}`;
    expect(parseClaudeSession(nestedAfter).activity).toBe(Date.parse('2026-12-09T10:00:00.000Z'));
  });

  it('ignores a wrapped last prompt (falls back to the first message)', () => {
    const p = parseClaudeSession(j(user('hello'), { type: 'last-prompt', lastPrompt: 'real' }, { type: 'last-prompt', lastPrompt: '<command-name>/clear</command-name>' }));
    expect(p.lastPrompt).toBe('real');
    const only = parseClaudeSession(j(user('hello'), { type: 'last-prompt', lastPrompt: '<command-name>/clear</command-name>' }));
    expect(only.lastPrompt).toBeNull();
    expect(only.firstPrompt).toBe('hello');
  });

  it('takes the last timestamp in the file as the activity time', () => {
    const text = j({ type: 'user', timestamp: '2026-12-09T10:00:00.000Z' }, { type: 'last-prompt' }, { type: 'assistant', timestamp: '2026-12-09T11:00:00.000Z' }, { type: 'last-prompt' });
    expect(parseClaudeSession(text).activity).toBe(Date.parse('2026-12-09T11:00:00.000Z'));
  });

  it('prefers custom-title, then agent-name, then ai-title, then the first message', () => {
    const all = j(user('hello'), { type: 'ai-title', aiTitle: 'AI' }, { type: 'agent-name', agentName: 'Agent' }, { type: 'custom-title', customTitle: 'Custom' });
    expect(parseClaudeSession(all)).toEqual({ title: 'Custom', firstPrompt: 'hello', lastPrompt: null, activity: null });
    expect(parseClaudeSession(j({ type: 'ai-title', aiTitle: 'AI' }, { type: 'agent-name', agentName: 'Agent' })).title).toBe('Agent');
    expect(parseClaudeSession(j({ type: 'ai-title', aiTitle: 'AI' })).title).toBe('AI');
  });

  it('the last custom-title wins', () => {
    const text = j({ type: 'custom-title', customTitle: 'one' }, { type: 'custom-title', customTitle: 'two' });
    expect(parseClaudeSession(text).title).toBe('two');
  });

  it('first real user message: skips meta, sidechain, wrappers and tool results', () => {
    const text = j(
      user('meta', { isMeta: true }),
      user('side', { isSidechain: true }),
      user('<local-command-caveat>x</local-command-caveat>'),
      user([{ type: 'tool_result', content: 'x' }]),
      user([{ type: 'text', text: '  real\n question  ' }]),
      user('later'),
    );
    expect(parseClaudeSession(text).firstPrompt).toBe('real question');
  });

  it('uses the first text block of array content, not a tool result array', () => {
    expect(parseClaudeSession(j(user([{ type: 'image' }, { type: 'text', text: 'q' }]))).firstPrompt).toBe('q');
    expect(parseClaudeSession(j(user([{ type: 'text', text: 'x' }, { type: 'tool_result' }]))).firstPrompt).toBeNull();
  });

  it('does not parse tool-result lines', () => {
    const spy = vi.spyOn(JSON, 'parse');
    try {
      const big = j(user([{ type: 'tool_result', content: 'x'.repeat(1000) }]));
      expect(parseClaudeSession(`${big}\n${j(user('real'))}`).firstPrompt).toBe('real');
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('collapses whitespace and cuts to 60 characters with an ellipsis', () => {
    const p = parseClaudeSession(j(user('a'.repeat(100)))).firstPrompt!;
    expect(Array.from(p)).toHaveLength(60);
    expect(p.endsWith('…')).toBe(true);
    expect(parseClaudeSession(j(user('a'.repeat(60)))).firstPrompt).toBe('a'.repeat(60));
  });

  it('skips broken lines; empty and titleless files give nothing', () => {
    expect(parseClaudeSession('not json\n{"type":"ai-title","aiTitle":"T"}\n{broken')).toEqual({ title: 'T', firstPrompt: null, lastPrompt: null, activity: null });
    expect(parseClaudeSession('')).toEqual({ title: null, firstPrompt: null, lastPrompt: null, activity: null });
    expect(parseClaudeSession(j({ type: 'summary' }))).toEqual({ title: null, firstPrompt: null, lastPrompt: null, activity: null });
  });

  it('relies on compact JSON: a line with spaces after the colon is not read as a user message', () => {
    // Claude Code writes compact JSON; if that changes, this test fails and the prefilter needs a rethink.
    expect(parseClaudeSession('{"type": "user", "message": {"role": "user", "content": "hi"}}')).toEqual({ title: null, firstPrompt: null, lastPrompt: null, activity: null });
    expect(parseClaudeSession('{"type":"user","message":{"role":"user","content":"hi"}}').firstPrompt).toBe('hi');
  });
});

describe('claudeProjectDir', () => {
  it('replaces every non-alphanumeric character, resolving the real path', async () => {
    const cwd = join(root, 'my.proj_x y');
    mkdirSync(cwd, { recursive: true });
    const dir = await claudeProjectDir('/cfg', cwd);
    expect(dir).toBe(join('/cfg', 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-')));
    expect(dir).toContain('my-proj-x-y');
  });

  it('resolves a symlink to the real folder', async () => {
    const real = join(root, 'realdir');
    mkdirSync(real, { recursive: true });
    const link = join(root, 'linkdir');
    symlinkSync(real, link);
    expect(await claudeProjectDir('/cfg', link)).toBe(join('/cfg', 'projects', real.replace(/[^a-zA-Z0-9]/g, '-')));
  });

  it('finds the folder of a long name by its first 200 characters', async () => {
    const cfg = join(root, 'cfg-long');
    const cwd = join(root, 'x'.repeat(220));
    const prefix = cwd.replace(/[^a-zA-Z0-9]/g, '-').slice(0, 200);
    mkdirSync(join(cfg, 'projects', `${prefix}-abc123`), { recursive: true });
    expect(await claudeProjectDir(cfg, cwd)).toBe(join(cfg, 'projects', `${prefix}-abc123`));
  });

  it('uses the plain cwd when it does not exist', async () => {
    expect(await claudeProjectDir('/cfg', '/no/such_dir')).toBe(join('/cfg', 'projects', '-no-such-dir'));
  });
});

describe('listClaudeSessions', () => {
  const folder = (name: string) => {
    const dir = join(root, name);
    mkdirSync(dir, { recursive: true });
    return dir;
  };
  const put = (dir: string, id: string, text: string, mtimeSec: number) => {
    const path = join(dir, `${id}.jsonl`);
    writeFileSync(path, text);
    utimesSync(path, mtimeSec, mtimeSec);
  };

  it('lists newest first and ignores non-UUID names and untitled files', async () => {
    const dir = folder('a');
    put(dir, uuid(1), j({ type: 'ai-title', aiTitle: 'old' }), 1000);
    put(dir, uuid(2), j({ type: 'ai-title', aiTitle: 'new' }), 3000);
    put(dir, uuid(3), j({ type: 'summary' }), 4000);
    put(dir, uuid(4), '', 5000);
    put(dir, 'notes', j({ type: 'ai-title', aiTitle: 'x' }), 6000);
    writeFileSync(join(dir, 'other.txt'), 'x');
    const rows = await listClaudeSessions(dir);
    expect(rows.map((r) => [r.id, r.title, r.mtime])).toEqual([
      [uuid(2), 'new', 3_000_000],
      [uuid(1), 'old', 1_000_000],
    ]);
  });

  it('orders by the last timestamp in the file, shows the last prompt of an untitled session', async () => {
    const dir = folder('ord');
    const at = (iso: string) => ({ type: 'assistant', timestamp: iso });
    // b was touched later than a, but its last message is older: claude --resume lists a first.
    put(dir, uuid(1), j(user('first a'), at('2026-12-09T10:00:00.000Z'), { type: 'last-prompt', lastPrompt: 'last a' }), 2_000_000_000); // 2033: after the timestamps, inside 32 bits (Windows truncates larger times)
    put(dir, uuid(2), j({ type: 'ai-title', aiTitle: 'b' }, at('2026-12-09T09:00:00.000Z')), 2_000_100_000);
    const rows = await listClaudeSessions(dir);
    expect(rows.map((r) => [r.id, r.title, r.mtime])).toEqual([
      [uuid(1), 'last a', Date.parse('2026-12-09T10:00:00.000Z')],
      [uuid(2), 'b', Date.parse('2026-12-09T09:00:00.000Z')],
    ]);
  });

  it('skips a folder named like a session file', async () => {
    const dir = folder('dirnamed');
    put(dir, uuid(1), j({ type: 'ai-title', aiTitle: 'ok' }), 1000);
    mkdirSync(join(dir, `${uuid(2)}.jsonl`));
    const rows = await listClaudeSessions(dir);
    expect(rows.map((r) => r.title)).toEqual(['ok']);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('skips an unreadable file without failing', async () => {
    const dir = folder('unreadable');
    put(dir, uuid(1), j({ type: 'ai-title', aiTitle: 'ok' }), 1000);
    put(dir, uuid(2), j({ type: 'ai-title', aiTitle: 'secret' }), 2000);
    chmodSync(join(dir, `${uuid(2)}.jsonl`), 0o000);
    try {
      const rows = await listClaudeSessions(dir);
      expect(rows.map((r) => r.title)).toEqual(['ok']);
    } finally {
      chmodSync(join(dir, `${uuid(2)}.jsonl`), 0o600);
    }
  });

  it('limits to 200 rows; untitled files are skipped and do not count as rows', async () => {
    const dir = folder('b');
    for (let i = 1; i <= 20; i++) put(dir, uuid(i), j({ type: 'summary' }), 10_000 + i);
    for (let i = 1000; i < 1250; i++) put(dir, uuid(i), j({ type: 'ai-title', aiTitle: `t${i}` }), 1000 + i);
    const rows = await listClaudeSessions(dir);
    expect(rows).toHaveLength(200);
    expect(rows[0]?.title).toBe('t1249');
    expect(rows[199]?.title).toBe('t1050');
  });

  it('keeps files read later whose activity is newer than the early files', async () => {
    const dir = folder('act');
    const titled = (name: string, iso: string) => j({ type: 'ai-title', aiTitle: name, timestamp: iso });
    const iso = (min: number) => new Date(Date.UTC(2026, 11, 9, 0, min)).toISOString();
    // 205 files with the newest mtimes (2033) but activity 01:00..; they are read first.
    for (let i = 0; i < 205; i++) put(dir, uuid(i + 1), titled(`a${i}`, iso(60 + i)), 2_000_100_000 + i);
    // 10 files with older mtimes (still after every activity) whose activity is newer than all of the above.
    for (let i = 0; i < 10; i++) put(dir, uuid(500 + i), titled(`b${i}`, iso(600 + i)), 2_000_000_000 + i);
    // Older mtime than the 200th row's activity (2026): cannot enter, so reading stops before it.
    put(dir, uuid(900), titled('c', iso(1000)), 1_700_000_000);
    const rows = await listClaudeSessions(dir);
    expect(rows).toHaveLength(200);
    expect(rows.slice(0, 10).map((r) => r.title)).toEqual(['b9', 'b8', 'b7', 'b6', 'b5', 'b4', 'b3', 'b2', 'b1', 'b0']);
    expect(rows[10]?.title).toBe('a204');
    expect(rows[199]?.title).toBe('a15');
    expect(rows.some((r) => r.title === 'c')).toBe(false);
  });

  it('examines at most 500 files', async () => {
    const dir = folder('cap');
    for (let i = 1; i <= 500; i++) put(dir, uuid(i), j({ type: 'summary' }), 10_000 + i);
    for (let i = 1000; i < 1005; i++) put(dir, uuid(i), j({ type: 'ai-title', aiTitle: `t${i}` }), 1000 + i);
    expect(await listClaudeSessions(dir)).toEqual([]);
  });

  it('forgets cached titles of removed files', async () => {
    const dir = folder('gone');
    put(dir, uuid(1), j({ type: 'ai-title', aiTitle: 'a' }), 1000);
    put(dir, uuid(2), j({ type: 'ai-title', aiTitle: 'b' }), 2000);
    await listClaudeSessions(dir);
    const before = claudeSessionCacheSize();
    rmSync(join(dir, `${uuid(1)}.jsonl`));
    await listClaudeSessions(dir);
    expect(claudeSessionCacheSize()).toBe(before - 1);
  });

  it('listing one folder keeps the cache of a sibling folder with the same name prefix', async () => {
    const a = folder('proj');
    const b = folder('proj--wt');
    put(a, uuid(1), j({ type: 'ai-title', aiTitle: 'a' }), 1000);
    put(b, uuid(2), j({ type: 'ai-title', aiTitle: 'b' }), 1000);
    await listClaudeSessions(b);
    await listClaudeSessions(a);
    expect(claudeSessionCacheSize()).toBe(2);
  });

  it('concurrent calls share one listing', async () => {
    const dir = folder('conc');
    put(dir, uuid(1), j({ type: 'ai-title', aiTitle: 'a' }), 1000);
    const p1 = listClaudeSessions(dir);
    expect(listClaudeSessions(dir)).toBe(p1);
    await p1;
  });

  it('a missing folder gives no rows', async () => {
    expect(await listClaudeSessions(join(root, 'nope'))).toEqual([]);
  });

  it('caches by path, mtime and size', async () => {
    const dir = folder('c');
    put(dir, uuid(1), j({ type: 'ai-title', aiTitle: 'first' }), 1000);
    expect((await listClaudeSessions(dir))[0]?.title).toBe('first');
    put(dir, uuid(1), j({ type: 'ai-title', aiTitle: 'other' }), 1000); // same size and mtime
    expect((await listClaudeSessions(dir))[0]?.title).toBe('first');
    put(dir, uuid(1), j({ type: 'ai-title', aiTitle: 'changed' }), 2000);
    expect((await listClaudeSessions(dir))[0]?.title).toBe('changed');
  });
});

describe('listClaudeSessions: grown files', () => {
  let n = 0;
  const folder = () => {
    const dir = join(root, `grow-${++n}`);
    mkdirSync(dir, { recursive: true });
    return dir;
  };
  const file = (dir: string) => join(dir, `${uuid(1)}.jsonl`);
  let tick = 2_000_000_000;
  /** A later mtime each time, so the cache sees a change even when the size stays. */
  const touch = (path: string) => {
    tick += 10;
    utimesSync(path, tick, tick);
  };
  const write = (dir: string, text: string | Buffer) => {
    writeFileSync(file(dir), text);
    touch(file(dir));
  };
  const append = (dir: string, text: string | Buffer) => {
    appendFileSync(file(dir), text);
    touch(file(dir));
  };
  /** What a listing gives with no cache: the same bytes and mtime in a folder never listed. */
  const fresh = async (dir: string) => {
    const other = folder();
    const path = file(other);
    writeFileSync(path, readFileSync(file(dir)));
    const { mtime } = statSync(file(dir));
    utimesSync(path, mtime, mtime);
    return listClaudeSessions(other);
  };
  /** Lists `dir` with its cache and checks the rows against a fresh read; gives the bytes the cached listing read. */
  const listed = async (dir: string) => {
    resetClaudeSessionBytesRead();
    const rows = await listClaudeSessions(dir);
    const read = claudeSessionBytesRead();
    expect(rows).toEqual(await fresh(dir));
    return { rows, read };
  };
  const at = (iso: string) => ({ type: 'assistant', timestamp: iso });

  it('reads only the appended bytes (and the 64 before them) and gives what a full read gives', async () => {
    const dir = folder();
    const first = j(user('hello'), at('2026-12-09T10:00:00.000Z'), { type: 'filler', x: 'y'.repeat(500) }) + '\n';
    write(dir, first);
    const one = await listed(dir);
    expect(one.read).toBe(first.length);
    expect(one.rows.map((r) => r.title)).toEqual(['hello']);
    const more = j({ type: 'ai-title', aiTitle: 'Named' }, at('2026-12-09T11:00:00.000Z')) + '\n';
    append(dir, more);
    const two = await listed(dir);
    expect(two.read).toBe(64 + more.length);
    expect(two.rows.map((r) => [r.title, r.mtime])).toEqual([['Named', Date.parse('2026-12-09T11:00:00.000Z')]]);
    // The restored title and activity time survive another grown read.
    append(dir, j({ type: 'last-prompt', lastPrompt: 'later' }) + '\n');
    expect((await listed(dir)).rows.map((r) => [r.title, r.mtime])).toEqual([['Named', Date.parse('2026-12-09T11:00:00.000Z')]]);
  });

  it.each([
    ['the first prompt', user('first'), 'first'],
    ['the last prompt', { type: 'last-prompt', lastPrompt: 'last' }, 'last'],
    ['the agent name', { type: 'agent-name', agentName: 'agent' }, 'agent'],
    ['the custom title', { type: 'custom-title', customTitle: 'custom' }, 'custom'],
  ])('keeps %s found in the first read when the grown part has none', async (_name, entry, title) => {
    const dir = folder();
    write(dir, j(entry, { type: 'filler', x: 'y'.repeat(300) }) + '\n');
    expect((await listed(dir)).rows.map((r) => r.title)).toEqual([title]);
    // A later user line neither replaces the first prompt nor beats a stored title.
    const more = j(user('later'), { type: 'filler', x: 'z' }) + '\n';
    append(dir, more);
    const grown = await listed(dir);
    expect(grown.rows.map((r) => r.title)).toEqual([title]);
    expect(grown.read).toBe(64 + more.length);
  });

  it('a half-written last line counts, and is read again once completed', async () => {
    const dir = folder();
    const line = JSON.stringify({ type: 'ai-title', aiTitle: 'Complete' });
    write(dir, j(user('first')) + '\n' + line.slice(0, 20));
    expect((await listed(dir)).rows.map((r) => r.title)).toEqual(['first']);
    append(dir, line.slice(20, 30));
    expect((await listed(dir)).rows.map((r) => r.title)).toEqual(['first']);
    // Completed without a newline: readline would give it as the last line, so it counts.
    append(dir, line.slice(30));
    expect((await listed(dir)).rows.map((r) => r.title)).toEqual(['Complete']);
    append(dir, '\n' + j(at('2026-12-09T12:00:00.000Z')));
    const done = await listed(dir);
    expect(done.rows.map((r) => [r.title, r.mtime])).toEqual([['Complete', Date.parse('2026-12-09T12:00:00.000Z')]]);
  });

  it('a multi-byte character across a chunk boundary is decoded whole, in a full and a grown read', async () => {
    const dir = folder();
    const head = '{"type":"ai-title","aiTitle":"';
    // The filler line ends so that the euro sign's three bytes start one byte before the chunk's end.
    const fillerLength = CLAUDE_READ_CHUNK - 1 - 1 - head.length;
    const filler = `{"type":"filler","x":"${'f'.repeat(fillerLength - '{"type":"filler","x":""}'.length)}"}`;
    expect(Buffer.byteLength(`${filler}\n${head}`)).toBe(CLAUDE_READ_CHUNK - 1);
    write(dir, `${filler}\n${head}€uro"}\n`);
    expect((await listed(dir)).rows.map((r) => r.title)).toEqual(['€uro']);
    // The same character split between a read and the next one (half-written, then completed).
    const two = folder();
    const euro = Buffer.from('€');
    write(two, Buffer.concat([Buffer.from(`${j(user('x'))}\n{"type":"ai-title","aiTitle":"`), euro.subarray(0, 1)]));
    expect((await listed(two)).rows.map((r) => r.title)).toEqual(['x']);
    append(two, Buffer.concat([euro.subarray(1), Buffer.from('uro"}\n')]));
    expect((await listed(two)).rows.map((r) => r.title)).toEqual(['€uro']);
  });

  it('reads CRLF lines like LF lines, also when grown', async () => {
    const dir = folder();
    write(dir, `${JSON.stringify(user('crlf'))}\r\n${JSON.stringify({ type: 'filler', x: 'y'.repeat(300) })}\r\n`);
    expect((await listed(dir)).rows.map((r) => r.title)).toEqual(['crlf']);
    append(dir, `${JSON.stringify({ type: 'ai-title', aiTitle: 'Titled' })}\r`);
    expect((await listed(dir)).rows.map((r) => r.title)).toEqual(['Titled']);
    append(dir, `\n${JSON.stringify({ type: 'custom-title', customTitle: 'Custom' })}\r\n`);
    const grown = await listed(dir);
    expect(grown.rows.map((r) => r.title)).toEqual(['Custom']);
    expect(grown.read).toBeLessThan(statSync(file(dir)).size);
  });

  it('a shrunk file is read in full', async () => {
    const dir = folder();
    write(dir, j({ type: 'ai-title', aiTitle: 'long one' }, { type: 'filler', x: 'y'.repeat(300) }) + '\n');
    await listed(dir);
    const short = j({ type: 'ai-title', aiTitle: 'short' }) + '\n';
    write(dir, short);
    const after = await listed(dir);
    expect(after.rows.map((r) => r.title)).toEqual(['short']);
    expect(after.read).toBe(short.length);
  });

  it('a file replaced by a larger one (another inode) is read in full', async () => {
    const dir = folder();
    const text = j({ type: 'ai-title', aiTitle: 'old' }) + '\n';
    write(dir, text);
    await listed(dir);
    const next = text + j({ type: 'ai-title', aiTitle: 'new' }) + '\n';
    const temp = join(dir, 'temp');
    writeFileSync(temp, next);
    renameSync(temp, file(dir));
    touch(file(dir));
    const after = await listed(dir);
    expect(after.rows.map((r) => r.title)).toEqual(['new']);
    expect(after.read).toBe(next.length);
  });

  it('a file rewritten in place, larger, with other bytes before the old end is read in full', async () => {
    const dir = folder();
    const text = j(user('first'), { type: 'ai-title', aiTitle: 'aaaa' }) + '\n';
    write(dir, text);
    await listed(dir);
    const ino = statSync(file(dir)).ino;
    // Same length up to the old end, but other bytes there: only the tail check can tell.
    const next = j(user('first'), { type: 'agent-name', agentName: 'bbb' }) + '\n' + j({ type: 'filler' }) + '\n';
    write(dir, next);
    expect(statSync(file(dir)).ino).toBe(ino);
    const after = await listed(dir);
    expect(after.rows.map((r) => r.title)).toEqual(['bbb']);
    expect(after.read).toBe(64 + next.length);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('a failed read is not retried until the file changes, then read in full', async () => {
    const dir = folder();
    const text = j({ type: 'ai-title', aiTitle: 'locked' }) + '\n';
    write(dir, text);
    chmodSync(file(dir), 0o000);
    try {
      expect(await listClaudeSessions(dir)).toEqual([]);
    } finally {
      chmodSync(file(dir), 0o600);
    }
    resetClaudeSessionBytesRead();
    expect(await listClaudeSessions(dir)).toEqual([]);
    expect(claudeSessionBytesRead()).toBe(0);
    append(dir, j(user('more')) + '\n');
    const after = await listed(dir);
    expect(after.rows.map((r) => r.title)).toEqual(['locked']);
    expect(after.read).toBe(statSync(file(dir)).size);
  });
});

describe('Core.claudeSessions', () => {
  it('reads the project folder of a cwd under claudeConfigDir', async () => {
    const config = join(root, 'cfg');
    const cwd = join(root, 'work.dir');
    mkdirSync(cwd, { recursive: true });
    const dir = await claudeProjectDir(config, cwd);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${uuid(7)}.jsonl`), j({ type: 'ai-title', aiTitle: 'Hi' }));
    const backend: PtyBackend = {
      spawn: () => {
        throw new Error('no spawn');
      },
    };
    const core = await startCore({ dataDir: join(root, 'data'), home: join(root, 'home'), claudeConfigDir: config, backend, shellOverride: '/bin/bash', loginEnv: {} });
    try {
      const rows = await core.claudeSessions(cwd);
      expect(rows.map((r) => r.title)).toEqual(['Hi']);
      expect(await core.claudeSessions(join(root, 'other'))).toEqual([]);
    } finally {
      await core.shutdown();
    }
  });

  it('without claudeConfigDir uses <home>/.claude, or CLAUDE_CONFIG_DIR of the login environment', async () => {
    const home = join(root, 'home2');
    const cwd = join(root, 'proj2');
    mkdirSync(cwd, { recursive: true });
    const backend: PtyBackend = {
      spawn: () => {
        throw new Error('no spawn');
      },
    };
    const seed = async (config: string, title: string) => {
      const dir = await claudeProjectDir(config, cwd);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `${uuid(9)}.jsonl`), j({ type: 'ai-title', aiTitle: title }));
    };
    await seed(join(home, '.claude'), 'Home');
    await seed(join(root, 'cfg-login'), 'Login');
    for (const [loginEnv, title] of [[{}, 'Home'], [{ CLAUDE_CONFIG_DIR: join(root, 'cfg-login') }, 'Login']] as const) {
      const core = await startCore({ dataDir: join(root, `data-${title}`), home, backend, shellOverride: '/bin/bash', loginEnv });
      try {
        expect((await core.claudeSessions(cwd)).map((r) => r.title)).toEqual([title]);
      } finally {
        await core.shutdown();
      }
    }
  });
});

describe('backgroundClaudeJobs', () => {
  const bg = (pid: number, n: number, extra: object = {}) => ({ pid, sessionId: uuid(n), jobId: '00000000', kind: 'bg', cwd: '/x', ...extra });
  const configWith = (files: Record<string, string>) => {
    const config = mkdtempSync(join(root, 'bg-'));
    mkdirSync(join(config, 'sessions'));
    for (const [name, text] of Object.entries(files)) writeFileSync(join(config, 'sessions', name), text);
    return config;
  };

  it('lists live background sessions only, read-only and tolerant of bad files', async () => {
    const config = configWith({
      '101.json': JSON.stringify(bg(101, 1)),
      '102.json': JSON.stringify(bg(102, 2, { kind: 'interactive' })),
      '103.json': JSON.stringify(bg(103, 3)), // not alive
      '104.json': '{not json',
      '105.json': JSON.stringify(bg(105, 5, { jobId: 'a b; rm' })), // unsafe to type
      '106.json': JSON.stringify(bg(106, 6, { sessionId: 'nope' })),
      '107.json': JSON.stringify(bg(-1, 7)),
      '108.json': JSON.stringify(bg(108, 8, { jobId: undefined })),
      '109.json': 'null',
      '110.json': JSON.stringify({ ...bg(110, 10), sessionId: uuid(10).toUpperCase(), jobId: 'AbCd1234' }),
      '111.json': JSON.stringify(bg(111, 11, { jobId: '-help' })), // an option to `claude attach`
      '112.json': JSON.stringify(bg(112, 12, { jobId: '_x' })),
      '101.abc.key': 'secret',
    });
    const alive = vi.fn((pid: number) => pid !== 103);
    expect(await backgroundClaudeJobs(config, alive)).toEqual([
      { pid: 101, sessionId: uuid(1), jobId: '00000000' },
      { pid: 110, sessionId: uuid(10), jobId: 'AbCd1234' },
    ]);
    expect(alive).not.toHaveBeenCalledWith(102);
  });

  it('a missing folder gives no rows', async () => {
    expect(await backgroundClaudeJobs(join(root, 'no-such-config'))).toEqual([]);
    expect(await backgroundClaudeJobs(mkdtempSync(join(root, 'bg-empty-')))).toEqual([]);
  });

  it('claudeProcessCheck: a live pid counts only when the process table shows Claude Code there', async () => {
    const config = configWith({
      '201.json': JSON.stringify(bg(201, 1)),
      '202.json': JSON.stringify(bg(202, 2, { jobId: 'bbbbbbbb' })), // pid reused by another program
      '203.json': JSON.stringify(bg(203, 3, { jobId: 'cccccccc' })), // not in the table
      '204.json': JSON.stringify(bg(204, 4, { jobId: 'dddddddd' })),
    });
    const table = [
      { pid: 201, ppid: 1, commandLine: '/Users/me/.local/share/claude/versions/2.1.341 bg-spare 00000000' },
      { pid: 202, ppid: 1, commandLine: '/usr/bin/python3 server.py' },
      { pid: 204, ppid: 1, commandLine: 'node --no-warnings /usr/lib/node_modules/@anthropic-ai/claude-code/cli.js bg-spare' },
    ];
    expect(await backgroundClaudeJobs(config, claudeProcessCheck(table, () => true))).toEqual([
      { pid: 201, sessionId: uuid(1), jobId: '00000000' },
      { pid: 204, sessionId: uuid(4), jobId: 'dddddddd' },
    ]);
    // Without a table (it could not be read): only whether the process runs.
    const alive = vi.fn((pid: number) => pid !== 203);
    expect((await backgroundClaudeJobs(config, claudeProcessCheck(null, alive))).map((job) => job.pid)).toEqual([201, 202, 204]);
  });

  it('reads the 500 newest session files by mtime when there are more', async () => {
    const files: Record<string, string> = {};
    // Old files of ended sessions first in name order; the live job's file is the newest.
    for (let i = 0; i < 520; i++) files[`a${String(i).padStart(3, '0')}.json`] = JSON.stringify(bg(1000 + i, i % 50, { kind: 'interactive' }));
    files['z.json'] = JSON.stringify(bg(4242, 1));
    const config = configWith(files);
    const old = new Date(Date.now() - 3_600_000);
    for (let i = 0; i < 520; i++) utimesSync(join(config, 'sessions', `a${String(i).padStart(3, '0')}.json`), old, old);
    expect(await backgroundClaudeJobs(config, () => true)).toEqual([{ pid: 4242, sessionId: uuid(1), jobId: '00000000' }]);
  });

  it('the default liveness check: this process runs', async () => {
    expect(processAlive(process.pid)).toBe(true);
    const config = configWith({ 'a.json': JSON.stringify(bg(process.pid, 1)) });
    expect(await backgroundClaudeJobs(config)).toEqual([{ pid: process.pid, sessionId: uuid(1), jobId: '00000000' }]);
  });
});
