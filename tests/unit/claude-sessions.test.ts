import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { claudeProjectDir, clearClaudeSessionCache, listClaudeSessions, parseClaudeSession } from '../../src/core/claude-sessions';
import { startCore } from '../../src/core/core';
import type { PtyBackend } from '../../src/core/pty-backend';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'mindal-cs-')));
afterAll(() => rmSync(root, { recursive: true, force: true }));
beforeEach(() => clearClaudeSessionCache());

const j = (...lines: unknown[]) => lines.map((l) => JSON.stringify(l)).join('\n');
const user = (content: unknown, extra: object = {}) => ({ type: 'user', message: { role: 'user', content }, ...extra });
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

describe('parseClaudeSession', () => {
  it('prefers custom-title, then agent-name, then ai-title, then the first message', () => {
    const all = j(user('hello'), { type: 'ai-title', aiTitle: 'AI' }, { type: 'agent-name', agentName: 'Agent' }, { type: 'custom-title', customTitle: 'Custom' });
    expect(parseClaudeSession(all)).toEqual({ title: 'Custom', firstPrompt: 'hello' });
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

  it('collapses whitespace and cuts to 60 characters with an ellipsis', () => {
    const p = parseClaudeSession(j(user('a'.repeat(100)))).firstPrompt!;
    expect(Array.from(p)).toHaveLength(60);
    expect(p.endsWith('…')).toBe(true);
    expect(parseClaudeSession(j(user('a'.repeat(60)))).firstPrompt).toBe('a'.repeat(60));
  });

  it('skips broken lines; empty and titleless files give nothing', () => {
    expect(parseClaudeSession('not json\n{"type":"ai-title","aiTitle":"T"}\n{broken')).toEqual({ title: 'T', firstPrompt: null });
    expect(parseClaudeSession('')).toEqual({ title: null, firstPrompt: null });
    expect(parseClaudeSession(j({ type: 'summary' }))).toEqual({ title: null, firstPrompt: null });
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
    const rows = await listClaudeSessions(dir, 0);
    expect(rows.map((r) => [r.id, r.title, r.mtime])).toEqual([
      [uuid(2), 'new', 3_000_000],
      [uuid(1), 'old', 1_000_000],
    ]);
  });

  it('limits to 30 rows and reads past many untitled files', async () => {
    const dir = folder('b');
    for (let i = 1; i <= 120; i++) put(dir, uuid(i), '', 10_000 + i);
    for (let i = 200; i < 240; i++) put(dir, uuid(i), j({ type: 'ai-title', aiTitle: `t${i}` }), 1000 + i);
    const rows = await listClaudeSessions(dir, 0);
    expect(rows).toHaveLength(30);
    expect(rows[0]?.title).toBe('t239');
  });

  it('a missing folder gives no rows', async () => {
    expect(await listClaudeSessions(join(root, 'nope'), 0)).toEqual([]);
  });

  it('caches by path, mtime and size', async () => {
    const dir = folder('c');
    put(dir, uuid(1), j({ type: 'ai-title', aiTitle: 'first' }), 1000);
    expect((await listClaudeSessions(dir, 0))[0]?.title).toBe('first');
    put(dir, uuid(1), j({ type: 'ai-title', aiTitle: 'other' }), 1000); // same size and mtime
    expect((await listClaudeSessions(dir, 0))[0]?.title).toBe('first');
    put(dir, uuid(1), j({ type: 'ai-title', aiTitle: 'changed' }), 2000);
    expect((await listClaudeSessions(dir, 0))[0]?.title).toBe('changed');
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
});
