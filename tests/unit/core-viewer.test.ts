// Viewers in the core: `view.open` / `view.diff` / `view.close`, each file viewer's token and scope, the frame
// URL, the scheme's answers through the core, the file watcher and a theme change. Over a core with
// a fake PTY backend.
import { promises as fsp, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startCore, type Core } from '../../src/core/core';
import { MindalError, type ErrorCode, type EventMessage, type Session, type SessionId } from '../../src/core/protocol';
import type { Disposable, PtyBackend, PtyExit, PtyProcess } from '../../src/core/pty-backend';
import { viewerFileUrl, type ViewerResponse } from '../../src/core/viewer';
import type { TextPageStart } from '../../src/viewer-page/page-data';

class FakePty implements PtyProcess {
  readonly pid = 4242;
  private exitListeners: Array<(e: PtyExit) => void> = [];
  write(): void {}
  resize(): void {}
  onData(): Disposable {
    return { dispose: () => {} };
  }
  onExit(listener: (exit: PtyExit) => void): Disposable {
    this.exitListeners.push(listener);
    return { dispose: () => {} };
  }
  kill(): void {
    for (const l of this.exitListeners.splice(0)) l({ exitCode: 0 });
  }
  async foreground(): Promise<string | null | undefined> {
    return null;
  }
}

/** How often the tests' cores poll a viewer's file. */
const WATCH_INTERVAL_MS = 50;
const roots: string[] = [];
const cores: Core[] = [];

afterEach(async () => {
  for (const core of cores.splice(0)) await core.shutdown();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface Setup {
  core: Core;
  dataDir: string;
  home: string;
  /** A folder with `plan.md`, `report.html`, `notes.txt` and `sub/pic.png`. */
  docs: string;
  session: SessionId;
}

async function setup(options: { refusedViewerOrigins?: string[] } = {}): Promise<Setup> {
  // Resolved: macOS's temp folder is behind a symbolic link, and served paths are resolved.
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'mindal-viewer-')));
  roots.push(root);
  const home = join(root, 'home');
  const dataDir = join(root, 'data');
  const docs = join(root, 'docs');
  mkdirSync(home);
  mkdirSync(dataDir);
  mkdirSync(join(docs, 'sub'), { recursive: true });
  writeFileSync(join(docs, 'plan.md'), '# Plan\n');
  writeFileSync(join(docs, 'report.html'), '<!DOCTYPE html><p>Report</p>');
  writeFileSync(join(docs, 'notes.txt'), 'notes');
  writeFileSync(join(docs, 'sub', 'pic.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const backend: PtyBackend = { spawn: () => new FakePty() };
  const core = await startCore({
    dataDir,
    home,
    backend,
    shellOverride: '/bin/sh',
    shellEnv: {},
    loginEnv: {},
    snapshotIntervalMs: 60_000,
    settingsDebounceMs: 20,
    viewerWatchIntervalMs: WATCH_INTERVAL_MS,
    refusedViewerOrigins: options.refusedViewerOrigins,
    host: { killGraceMs: 10 },
  });
  cores.push(core);
  const session = core.model.listSessions()[0]!.id;
  return { core, dataDir, home, docs, session };
}

async function expectRejects(promise: Promise<unknown>, code: ErrorCode, message?: string | RegExp): Promise<void> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(MindalError);
    expect((err as MindalError).code).toBe(code);
    if (typeof message === 'string') expect((err as MindalError).message).toBe(message);
    else if (message) expect((err as MindalError).message).toMatch(message);
    return;
  }
  throw new Error(`expected a ${code} error`);
}

async function bodyText(response: ViewerResponse): Promise<string> {
  if (Buffer.isBuffer(response.body)) return response.body.toString('utf8');
  const chunks: Buffer[] = [];
  for await (const chunk of response.body as Readable) chunks.push(Buffer.from(chunk as Buffer));
  return Buffer.concat(chunks).toString('utf8');
}

/** A response's status and headers; a streamed body is closed unread. */
function head(response: ViewerResponse): { status: number; headers: Record<string, string> } {
  if (!Buffer.isBuffer(response.body)) (response.body as Readable).destroy();
  return { status: response.status, headers: response.headers };
}

/**
 * Waits until the viewers' file watchers have their baseline: `fs.watchFile` takes its first `stat`
 * on libuv's thread pool after `view.open` returns, and a change made before it is never reported.
 * A few poll intervals cover it on an idle machine; on a busy one the `stat` waits in the pool's
 * queue, and the test's own ones, asked for after it, wait behind it.
 */
const watchersStarted = async (): Promise<void> => {
  await new Promise((resolve) => setTimeout(resolve, 4 * WATCH_INTERVAL_MS));
  for (let i = 0; i < 3; i++) {
    await fsp.stat(import.meta.filename);
    await new Promise((resolve) => setTimeout(resolve, WATCH_INTERVAL_MS));
  }
};

/**
 * Writes over a file in one step, without emptying it first: `writeFileSync` alone truncates and then
 * writes, and a poll between the two reports two changes. What the old text has past the new one stays.
 */
const overwrite = (file: string, text: string): void => writeFileSync(file, text, { flag: 'r+' });

const revision = (core: Core, id: SessionId): number | undefined => core.model.getSession(id)?.viewer?.revision;

describe('a text viewer', () => {
  it("serves its page with the Model's position and the settings' look, and its file alone", async () => {
    const { core, dataDir, docs, session } = await setup();
    const notes = join(docs, 'notes.txt');
    const startNow = async (): Promise<TextPageStart> =>
      JSON.parse(/id="start">(.*?)<\/script>/s.exec(await bodyText(await core.viewerResponse(core.viewerFrameUrl(session)!)))![1]!) as TextPageStart;
    core.model.openViewer({ session, kind: 'text', target: notes, line: 3, column: 2 });
    const url = core.viewerFrameUrl(session)!;
    expect(await startNow()).toMatchObject({ name: 'notes.txt', line: 3, column: 2, look: { scheme: 'dark', fontSize: 13 } });
    expect(await bodyText(await core.viewerResponse(`${url}?from=0&to=9`))).toBe('notes');
    expect(head(await core.viewerResponse(url.replace('notes.txt', 'plan.md'))).status).toBe(403);

    // Opened again at another line: the same token, the new position.
    core.model.openViewer({ session, kind: 'text', target: notes, line: 5 });
    expect(core.viewerFrameUrl(session)).toBe(url);
    expect(await startNow()).toMatchObject({ line: 5, column: null });

    writeFileSync(join(dataDir, 'settings.yaml'), 'terminal:\n  theme: light\n  font-size: 17\n  font-family: Courier\n');
    const info = async (): Promise<unknown> => JSON.parse(await bodyText(await core.viewerResponse(`${url}?info`)));
    await vi.waitFor(async () => expect(await info()).toMatchObject({ size: 5, look: { scheme: 'light', fontSize: 17, fontFamily: 'Courier' } }), { timeout: 5000 });
  });

  it('gets a new token when the same file opens as another kind, and none answers once closed', async () => {
    const { core, docs, session } = await setup();
    const notes = join(docs, 'notes.txt');
    core.model.openViewer({ session, kind: 'file', target: notes });
    const asFile = core.viewerFrameUrl(session)!;
    core.model.openViewer({ session, kind: 'text', target: notes });
    const asText = core.viewerFrameUrl(session)!;
    expect(asText).not.toBe(asFile);
    expect(head(await core.viewerResponse(asFile)).status).toBe(404);
    expect(head(await core.viewerResponse(`${asText}?info`)).status).toBe(200);
    await core.dispatch('view.close', { session });
    expect(head(await core.viewerResponse(`${asText}?info`)).status).toBe(404);
  });
});

describe('view.open', () => {
  it('opens a file viewer with the normalized absolute path and returns the session', async () => {
    const { core, docs, session } = await setup();
    const s = (await core.dispatch('view.open', { session, target: join(docs, 'sub', '..', 'plan.md') })) as { id: string; viewer: unknown };
    expect(s.id).toBe(session);
    expect(s.viewer).toEqual({ kind: 'markdown', target: join(docs, 'plan.md'), js: false, revision: 1, line: null, column: null });
    const html = (await core.dispatch('view.open', { session, target: join(docs, 'report.html'), js: true })) as { viewer: unknown };
    expect(html.viewer).toEqual({ kind: 'html', target: join(docs, 'report.html'), js: true, revision: 1, line: null, column: null });
  });

  it('opens a text file at a line, and again without one', async () => {
    const { core, docs, session } = await setup();
    const target = join(docs, 'notes.txt');
    const open = async (params: object): Promise<unknown> => ((await core.dispatch('view.open', { session, target, ...params })) as { viewer: unknown }).viewer;
    expect(await open({ line: 3, column: 7 })).toEqual({ kind: 'text', target, js: false, revision: 1, line: 3, column: 7 });
    expect(await open({})).toEqual({ kind: 'text', target, js: false, revision: 2, line: null, column: null });
  });

  it('opens a URL viewer with the URL as its href', async () => {
    const { core, session } = await setup();
    const s = (await core.dispatch('view.open', { session, target: 'http://127.0.0.1:5173' })) as { viewer: unknown };
    expect(s.viewer).toEqual({ kind: 'url', target: 'http://127.0.0.1:5173/', js: false, revision: 1, line: null, column: null });
    expect(core.viewerFrameUrl(session)).toBe('http://127.0.0.1:5173/');
  });

  it('refuses what cannot be shown', async () => {
    const { core, docs, session } = await setup({ refusedViewerOrigins: ['http://localhost:5173/'] });
    await expectRejects(core.dispatch('view.open', { session, target: join(docs, 'missing.md') }), 'invalid_params', `File not found: ${join(docs, 'missing.md')}`);
    mkdirSync(join(docs, 'folder.md'));
    await expectRejects(core.dispatch('view.open', { session, target: join(docs, 'folder.md') }), 'invalid_params', `Not a file: ${join(docs, 'folder.md')}`);
    await expectRejects(core.dispatch('view.open', { session, target: 'plan.md' }), 'invalid_params', /absolute path/);
    writeFileSync(join(docs, 'tool'), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 0]));
    await expectRejects(core.dispatch('view.open', { session, target: join(docs, 'tool') }), 'invalid_params', /^cannot show .*tool: it is not a text file; the viewer shows markdown files/);
    await expectRejects(core.dispatch('view.open', { session, target: join(docs, 'sub', 'pic.png') }), 'invalid_params', /a picture, sound or video opens only by a click/);
    for (const target of [join(docs, 'plan.md'), join(docs, 'report.html'), 'http://example.com/']) {
      await expectRejects(core.dispatch('view.open', { session, target, line: 3 }), 'invalid_params', 'line applies to text files only');
    }
    await expectRejects(core.dispatch('view.open', { session, target: join(docs, 'notes.txt'), line: 0 }), 'invalid_params', 'line must be a positive whole number');
    await expectRejects(core.dispatch('view.open', { session, target: join(docs, 'notes.txt'), column: 2 }), 'invalid_params', 'column needs a line');
    await expectRejects(core.dispatch('view.open', { session, target: join(docs, 'notes.txt'), js: true }), 'invalid_params', 'js applies to HTML files only');
    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      writeFileSync(join(docs, 'secret.txt'), 'x', { mode: 0o000 });
      await expectRejects(core.dispatch('view.open', { session, target: join(docs, 'secret.txt') }), 'invalid_params', /^Cannot read /);
    }
    await expectRejects(core.dispatch('view.open', { session, target: 'ftp://example.com/a.md' }), 'invalid_params', /cannot show ftp:/);
    await expectRejects(core.dispatch('view.open', { session, target: join(docs, 'plan.md'), js: true }), 'invalid_params', 'js applies to HTML files only');
    await expectRejects(core.dispatch('view.open', { session, target: 'http://example.com/', js: true }), 'invalid_params', 'js applies to HTML files only');
    await expectRejects(core.dispatch('view.open', { session, target: 'http://localhost:5173/index.html' }), 'invalid_params', /Mindal's own page/);
    await expectRejects(core.dispatch('view.open', { session }), 'invalid_params');
    await expectRejects(core.dispatch('view.open', { session: 's_nope', target: join(docs, 'missing.md') }), 'not_found');
    expect(core.model.getSession(session)!.viewer).toBeNull();
  });
});

describe('view.close', () => {
  it('closes the viewer, and succeeds without one', async () => {
    const { core, docs, session } = await setup();
    await core.dispatch('view.open', { session, target: join(docs, 'plan.md') });
    expect(((await core.dispatch('view.close', { session })) as { viewer: unknown }).viewer).toBeNull();
    expect(((await core.dispatch('view.close', { session })) as { viewer: unknown }).viewer).toBeNull();
    expect(core.viewerFrameUrl(session)).toBeNull();
  });
});

describe('view.diff', () => {
  const diffOf = (line: string): string => `diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+${line}\n`;
  const shown = async (core: Core, url: string): Promise<{ status: number; text: string }> => {
    const response = await core.viewerResponse(`${url}?diff`);
    return { status: response.status, text: await bodyText(response) };
  };

  it('shows the diff at a URL of its own, called Changes without a title, and returns the session', async () => {
    const { core, session } = await setup();
    const answer = (await core.dispatch('view.diff', { session, diff: diffOf('first') })) as Session;
    expect(answer).toMatchObject({ id: session, viewer: { kind: 'diff', target: 'Changes', js: false, revision: 1, line: null, column: null } });
    const url = core.viewerFrameUrl(session)!;
    expect(url).toMatch(/^mindal-view:\/\/[0-9a-f]{32}\/diff$/);
    expect(await shown(core, url)).toEqual({ status: 200, text: diffOf('first') });
    expect(core.viewerSession(url)).toBe(session);
    // It has no file, whatever path is asked for.
    expect(await core.viewerPath(url)).toBeNull();
    expect((await core.viewerResponse(new URL('/etc/hosts', url).href)).status).toBe(404);
  });

  it('takes another diff into the open page, also with another title', async () => {
    const { core, dataDir, session } = await setup();
    await core.dispatch('view.diff', { session, diff: diffOf('first') });
    const url = core.viewerFrameUrl(session)!;
    const info = async (): Promise<unknown> => JSON.parse(await bodyText(await core.viewerResponse(`${url}?info`)));
    expect(await info()).toMatchObject({ revision: 1, look: { scheme: 'dark' } });
    await core.dispatch('view.diff', { session, diff: diffOf('second'), title: ' Fixed ' });
    expect(core.model.getSession(session)!.viewer).toMatchObject({ target: 'Fixed', revision: 2 });
    expect(core.viewerFrameUrl(session)).toBe(url);
    expect(await info()).toMatchObject({ revision: 2 });
    expect((await shown(core, url)).text).toBe(diffOf('second'));

    writeFileSync(join(dataDir, 'settings.yaml'), 'terminal:\n  theme: light\n  font-size: 17\n');
    await vi.waitFor(async () => expect(await info()).toEqual({ revision: 2, look: expect.objectContaining({ scheme: 'light', fontSize: 17 }) }), { timeout: 5000 });
  });

  it('makes the diff plain before it checks and keeps it', async () => {
    const { core, session } = await setup();
    await core.dispatch('view.diff', { session, diff: `\ufeff${diffOf('first').replaceAll('\n', '\r\n')}` });
    const plain = 'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\r\n+first\r\n';
    expect((await shown(core, core.viewerFrameUrl(session)!)).text).toBe(plain);
  });

  it('makes one line without control characters of a title, and takes a blank one as none', async () => {
    const { core, session } = await setup();
    const titled = async (title: string): Promise<string> =>
      ((await core.dispatch('view.diff', { session, diff: diffOf('first'), title })) as Session).viewer!.target;
    expect(await titled('Fix the parser\r\n\n\x1b]0;x\x07Why\tso\x9b\n')).toBe('Fix the parser ]0;x Why so');
    for (const blank of ['', ' \n\t ', '\x1b\x00']) expect(await titled(blank)).toBe('Changes');
  });

  it('keeps the text when the viewer changes without a new one, and reports a diff viewer that never had one', async () => {
    const { core, docs, session } = await setup();
    await core.dispatch('view.diff', { session, diff: diffOf('first') });
    const url = core.viewerFrameUrl(session)!;
    core.model.bumpViewer(session, 'Changes');
    expect(core.model.getSession(session)!.viewer).toMatchObject({ revision: 2 });
    expect(core.viewerFrameUrl(session)).toBe(url);
    expect((await shown(core, url)).text).toBe(diffOf('first'));

    await core.dispatch('view.open', { session, target: join(docs, 'notes.txt') });
    const reported = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      core.model.openViewer({ session, kind: 'diff', target: 'Changes' });
      expect(reported).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ message: expect.stringContaining('has no text') }));
    } finally {
      reported.mockRestore();
    }
    expect(core.viewerFrameUrl(session)).toBeNull();
  });

  it('keeps each session its own diff', async () => {
    const { core, session } = await setup();
    const other = core.model.createSession({ workspace: core.model.listWorkspaces()[0]!.id }).id;
    await core.dispatch('view.diff', { session, diff: diffOf('mine') });
    await core.dispatch('view.diff', { session: other, diff: diffOf('theirs') });
    expect((await shown(core, core.viewerFrameUrl(session)!)).text).toBe(diffOf('mine'));
    expect((await shown(core, core.viewerFrameUrl(other)!)).text).toBe(diffOf('theirs'));
  });

  it('forgets the diff at a close, another page, the end of the session and the shutdown', async () => {
    const { core, docs, session } = await setup();
    const open = async (id: SessionId): Promise<string> => {
      await core.dispatch('view.diff', { session: id, diff: diffOf('secret') });
      return core.viewerFrameUrl(id)!;
    };
    const closed = await open(session);
    await core.dispatch('view.close', { session });
    const replaced = await open(session);
    expect(replaced).not.toBe(closed);
    await core.dispatch('view.open', { session, target: join(docs, 'notes.txt') });
    const other = core.model.createSession({ workspace: core.model.listWorkspaces()[0]!.id }).id;
    const ended = await open(other);
    await core.dispatch('session.close', { session: other });
    const last = await open(session);
    expect((await shown(core, last)).status).toBe(200);
    await core.shutdown();
    for (const url of [closed, replaced, ended, last]) {
      const answer = await shown(core, url);
      expect(answer.status).toBe(404);
      expect(answer.text).not.toContain('secret');
    }
  });

  it('refuses what is no diff and wrong parameters, and leaves the open page as it is', async () => {
    const { core, session } = await setup();
    await core.dispatch('view.diff', { session, diff: diffOf('first') });
    const events: EventMessage[] = [];
    core.model.subscribe((event) => events.push(event));
    const refused = (params: Record<string, unknown>, message: string | RegExp) => expectRejects(core.dispatch('view.diff', { session, ...params }), 'invalid_params', message);
    await refused({}, 'diff must be a string');
    await refused({ diff: 4 }, 'diff must be a string');
    await refused({ diff: '' }, /^the diff is empty/);
    await refused({ diff: 'hello\n' }, /^the input is not a diff/);
    await refused({ diff: `${diffOf('first')}diff --cc b.ts\n` }, /combined diff/);
    await refused({ diff: diffOf('x'), title: 7 }, 'title must be a string');
    await expectRejects(core.dispatch('view.diff', { session: 's_nope', diff: diffOf('x') }), 'not_found');
    // A diff comes by `view.diff` alone.
    await expectRejects(core.dispatch('view.open', { session, kind: 'diff', target: 'Changes' }), 'invalid_params');
    expect(events).toEqual([]);
    expect((await shown(core, core.viewerFrameUrl(session)!)).text).toBe(diffOf('first'));
  });
});

describe('tokens, frame URLs and responses', () => {
  it('gives a file viewer a frame URL under a random token, with the file\'s absolute path', async () => {
    const { core, docs, session } = await setup();
    await core.dispatch('view.open', { session, target: join(docs, 'plan.md') });
    const url = core.viewerFrameUrl(session)!;
    expect(url).toMatch(/^mindal-view:\/\/[0-9a-f]{32}\//);
    expect(url).toBe(viewerFileUrl(new URL(url).hostname, join(docs, 'plan.md')));
    const page = await core.viewerResponse(url);
    expect(page.status).toBe(200);
    expect(await bodyText(page)).toContain('<h1>Plan</h1>');
    // Files beside it and below it are served; the token never appears in the session.
    const token = new URL(url).hostname;
    expect(JSON.stringify(core.model.getSession(session))).not.toContain(token);
    expect(head(await core.viewerResponse(viewerFileUrl(token, join(docs, 'sub', 'pic.png')))).headers['Content-Type']).toBe('image/png');
    expect(await bodyText(await core.viewerResponse(viewerFileUrl(token, join(docs, 'notes.txt'))))).toBe('notes');
    expect(head(await core.viewerResponse(new URL('../home/x', url).href)).status).toBe(403);
  });

  it('serves only the file itself when it lies in the home folder', async () => {
    const { core, home, session } = await setup();
    writeFileSync(join(home, 'report.html'), '<p>home report</p>');
    writeFileSync(join(home, 'secret.txt'), 'secret');
    await core.dispatch('view.open', { session, target: join(home, 'report.html') });
    const url = core.viewerFrameUrl(session)!;
    expect(url).toBe(viewerFileUrl(new URL(url).hostname, join(home, 'report.html')));
    expect(await bodyText(await core.viewerResponse(url))).toBe('<p>home report</p>');
    expect((await core.viewerResponse(new URL('secret.txt', url).href)).status).toBe(403);
  });

  it('answers 404 for an unknown token and for a closed viewer', async () => {
    const { core, docs, session } = await setup();
    expect((await core.viewerResponse(`mindal-view://${'0'.repeat(32)}/plan.md`)).status).toBe(404);
    await core.dispatch('view.open', { session, target: join(docs, 'plan.md') });
    const url = core.viewerFrameUrl(session)!;
    expect((await core.viewerResponse(url)).status).toBe(200);
    await core.dispatch('view.close', { session });
    expect((await core.viewerResponse(url)).status).toBe(404);
  });

  it('forgets the token when the session closes', async () => {
    const { core, docs, session } = await setup();
    await core.dispatch('view.open', { session, target: join(docs, 'plan.md') });
    const url = core.viewerFrameUrl(session)!;
    await core.dispatch('session.close', { session });
    expect((await core.viewerResponse(url)).status).toBe(404);
    expect(core.openViewers()).toEqual([]);
  });

  it('keeps the token for the same target opened again, and makes a new one otherwise', async () => {
    const { core, docs, session } = await setup();
    await core.dispatch('view.open', { session, target: join(docs, 'report.html') });
    const first = core.viewerFrameUrl(session)!;
    await core.dispatch('view.open', { session, target: join(docs, 'report.html') });
    expect(core.viewerFrameUrl(session)).toBe(first);
    expect(revision(core, session)).toBe(2);
    await core.dispatch('view.open', { session, target: join(docs, 'report.html'), js: true });
    const withJs = core.viewerFrameUrl(session)!;
    expect(withJs).not.toBe(first);
    expect((await core.viewerResponse(first)).status).toBe(404);
    expect(head(await core.viewerResponse(withJs)).headers['Content-Security-Policy']).toContain("'unsafe-inline'");
    // A URL viewer replaces it: the file's token goes.
    await core.dispatch('view.open', { session, target: 'https://example.com/' });
    expect((await core.viewerResponse(withJs)).status).toBe(404);
  });

  it.skipIf(process.platform === 'win32')('serves the opened file when it is a symbolic link to a file out of its folder', async () => {
    const { core, docs, session } = await setup();
    const elsewhere = join(docs, '..', 'elsewhere');
    mkdirSync(elsewhere);
    writeFileSync(join(elsewhere, 'plan.md'), '# Linked plan\n');
    writeFileSync(join(elsewhere, 'secret.txt'), 'secret');
    const link = join(docs, 'linked.md');
    symlinkSync(join(elsewhere, 'plan.md'), link);
    await core.dispatch('view.open', { session, target: link });
    const url = core.viewerFrameUrl(session)!;
    expect(url).toBe(viewerFileUrl(new URL(url).hostname, link));
    const response = await core.viewerResponse(url);
    expect(response.status).toBe(200);
    expect(await bodyText(response)).toContain('Linked plan');
    expect(await core.viewerPath(url)).toBe(join(elsewhere, 'plan.md'));
    // The link's folder stays the scope: the target's own folder is not served.
    expect((await core.viewerResponse(new URL('../elsewhere/secret.txt', url).href)).status).toBe(403);
    expect(await core.viewerPath(new URL('sub/pic.png', url).href)).toBe(join(docs, 'sub', 'pic.png'));
  });

  it('maps a viewer URL back to its file path (viewerPath)', async () => {
    const { core, docs, session } = await setup();
    await core.dispatch('view.open', { session, target: join(docs, 'plan.md') });
    const url = core.viewerFrameUrl(session)!;
    expect(await core.viewerPath(new URL('sub/pic.png', url).href)).toBe(join(docs, 'sub', 'pic.png'));
    expect(await core.viewerPath(new URL('missing.png', url).href)).toBeNull();
    expect(await core.viewerPath(new URL('../home/x', url).href)).toBeNull();
    expect(await core.viewerPath(viewerFileUrl('0'.repeat(32), join(docs, 'plan.md')))).toBeNull();
  });

  it('tells the session of a viewer URL by its token (viewerSession)', async () => {
    const { core, docs, session } = await setup();
    await core.dispatch('view.open', { session, target: join(docs, 'plan.md') });
    const url = core.viewerFrameUrl(session)!;
    expect(core.viewerSession(url)).toBe(session);
    expect(core.viewerSession(new URL('../outside.html', url).href)).toBe(session);
    expect(core.viewerSession(viewerFileUrl('0'.repeat(32), join(docs, 'plan.md')))).toBeNull();
    expect(core.viewerSession('https://example.com/')).toBeNull();
    await core.dispatch('view.close', { session });
    expect(core.viewerSession(url)).toBeNull();
  });

  it('lists the open viewers (openViewers)', async () => {
    const { core, docs, session } = await setup();
    const other = core.model.createSession({ workspace: core.model.listWorkspaces()[0]!.id }).id;
    await core.dispatch('view.open', { session, target: join(docs, 'plan.md') });
    await core.dispatch('view.open', { session: other, target: 'http://127.0.0.1:3000/' });
    expect(core.openViewers()).toEqual([
      { session, kind: 'markdown', target: join(docs, 'plan.md') },
      { session: other, kind: 'url', target: 'http://127.0.0.1:3000/' },
    ]);
  });
});

describe('following the file', () => {
  it('bumps the revision when the file is written, replaced by a rename, deleted and made again', async () => {
    const { core, docs, session } = await setup();
    const file = join(docs, 'plan.md');
    await core.dispatch('view.open', { session, target: file });
    const url = core.viewerFrameUrl(session)!;
    await watchersStarted();
    overwrite(file, '# Plan, rewritten\n');
    await vi.waitFor(() => expect(revision(core, session)).toBe(2), { timeout: 5000 });
    // The token stays: the frame reloads the same URL.
    expect(core.viewerFrameUrl(session)).toBe(url);
    expect(await bodyText(await core.viewerResponse(url))).toContain('Plan, rewritten');

    const temp = join(docs, 'plan.md.tmp');
    writeFileSync(temp, '# Plan, renamed over it\n');
    renameSync(temp, file);
    await vi.waitFor(() => expect(revision(core, session)).toBe(3), { timeout: 5000 });
    expect(await bodyText(await core.viewerResponse(url))).toContain('Plan, renamed over it');

    unlinkSync(file);
    await vi.waitFor(() => expect(revision(core, session)).toBe(4), { timeout: 5000 });
    expect((await core.viewerResponse(url)).status).toBe(404);
    writeFileSync(temp, '# Back\n');
    renameSync(temp, file);
    await vi.waitFor(() => expect(revision(core, session)).toBe(5), { timeout: 5000 });
    expect((await core.viewerResponse(url)).status).toBe(200);
  });

  it('stops watching when the viewer closes or its session closes', async () => {
    const { core, docs, session } = await setup();
    const file = join(docs, 'plan.md');
    // A viewer of the same file in another session stays open: its bump shows that the file's
    // poll saw the change (Node polls one file with one watcher for all its listeners).
    const other = core.model.createSession({ workspace: core.model.listWorkspaces()[0]!.id }).id;
    await core.dispatch('view.open', { session: other, target: file });
    const bumps = vi.spyOn(core.model, 'bumpViewer');
    const bumpsOf = (id: SessionId): number => bumps.mock.calls.filter(([s]) => s === id).length;
    let events = 0;
    core.model.subscribe((m) => {
      if (m.event === 'session.viewer') events++;
    });
    await core.dispatch('view.open', { session, target: file });
    await core.dispatch('view.close', { session });
    expect(events).toBe(2);
    await watchersStarted();
    overwrite(file, '# Changed after the close\n');
    await vi.waitFor(() => expect(revision(core, other)).toBe(2), { timeout: 5000 });
    expect(bumpsOf(session)).toBe(0);
    expect(events).toBe(3);

    await core.dispatch('view.open', { session, target: file });
    await core.dispatch('session.close', { session });
    expect(events).toBe(4);
    overwrite(file, '# Changed after the session closed, longer\n');
    await vi.waitFor(() => expect(revision(core, other)).toBe(3), { timeout: 5000 });
    expect(bumpsOf(session)).toBe(0);
    expect(events).toBe(5);
  });

  it('does not reload for a change of another file in its folder', async () => {
    const { core, docs, session } = await setup();
    await core.dispatch('view.open', { session, target: join(docs, 'report.html') });
    // A viewer of another file, polled as often: two of its bumps after the change of notes.txt
    // span a whole poll interval, so the report's own poll has run since that change.
    const other = core.model.createSession({ workspace: core.model.listWorkspaces()[0]!.id }).id;
    await core.dispatch('view.open', { session: other, target: join(docs, 'plan.md') });
    await watchersStarted();
    writeFileSync(join(docs, 'notes.txt'), 'other notes, longer');
    overwrite(join(docs, 'plan.md'), '# Plan, changed\n');
    await vi.waitFor(() => expect(revision(core, other)).toBe(2), { timeout: 5000 });
    overwrite(join(docs, 'plan.md'), '# Plan, changed again\n');
    await vi.waitFor(() => expect(revision(core, other)).toBe(3), { timeout: 5000 });
    expect(revision(core, session)).toBe(1);
  });

  it('does not watch a text file: its page follows it', async () => {
    const { core, docs, session } = await setup();
    const other = core.model.createSession({ workspace: core.model.listWorkspaces()[0]!.id }).id;
    const log = join(docs, 'run.log');
    writeFileSync(log, 'line 1\n');
    await core.dispatch('view.open', { session, target: log });
    // A viewer of another kind on the same file is bumped: it shows that the change was polled.
    core.model.openViewer({ session: other, kind: 'html', target: log });
    await watchersStarted();
    overwrite(log, 'line 1\nline 2\n');
    await vi.waitFor(() => expect(revision(core, other)).toBe(2), { timeout: 5000 });
    expect(revision(core, session)).toBe(1);
  });

  it('renders markdown in a new terminal theme without bumping any viewer (the window reloads its frames)', async () => {
    const { core, dataDir, docs, session } = await setup();
    const other = core.model.createSession({ workspace: core.model.listWorkspaces()[0]!.id }).id;
    await core.dispatch('view.open', { session, target: join(docs, 'plan.md') });
    await core.dispatch('view.open', { session: other, target: join(docs, 'report.html') });
    const page = await bodyText(await core.viewerResponse(core.viewerFrameUrl(session)!));
    writeFileSync(join(dataDir, 'settings.yaml'), 'terminal:\n  theme: light\n');
    // The page is rendered in the new theme's colours.
    await vi.waitFor(async () => expect(await bodyText(await core.viewerResponse(core.viewerFrameUrl(session)!))).not.toBe(page), { timeout: 5000 });
    // A bump would send a frame that shows a linked page back to the opened file.
    expect(revision(core, session)).toBe(1);
    expect(revision(core, other)).toBe(1);
  });
});

describe('paths clicked in a terminal', () => {
  /** A repository `repo` with `src/main.ts` and `README.md`; the session is in `repo/src`, its workspace's folder is `docs`. */
  async function inRepo(): Promise<Setup & { repo: string; id: SessionId }> {
    const s = await setup();
    const repo = join(s.docs, '..', 'repo');
    mkdirSync(join(repo, '.git'), { recursive: true });
    mkdirSync(join(repo, 'src'));
    writeFileSync(join(repo, 'src', 'main.ts'), 'export {};\n');
    writeFileSync(join(repo, 'README.md'), '# Repo\n');
    writeFileSync(join(repo, 'tool.bin'), Buffer.from([0, 1, 2, 3]));
    const workspace = s.core.model.createWorkspace({ name: 'docs', cwd: s.docs });
    const id = s.core.model.createSession({ workspace: workspace.id, cwd: join(repo, 'src') }).id;
    return { ...s, repo, id };
  }

  it('findPaths looks in the current folder, the git root, then the workspace folder', async () => {
    const { core, id, home, repo } = await inRepo();
    writeFileSync(join(home, 'note.md'), 'x');
    const texts = ['main.ts', 'src/main.ts', 'plan.md', 'sub/', '~/note.md', join(repo, 'README.md'), 'missing.ts', 'http://'];
    expect(await core.findPaths(id, texts)).toEqual(['file', 'file', 'file', 'folder', 'file', 'file', null, null]);
    expect(await core.findPaths(id, [])).toEqual([]);
    await expectRejects(core.findPaths('s_nope', ['a']), 'not_found');
  });

  it("findPaths follows the session's current folder", async () => {
    const { core, id, home } = await inRepo();
    writeFileSync(join(home, 'only-home.txt'), 'x');
    expect(await core.findPaths(id, ['only-home.txt'])).toEqual([null]);
    core.model.setCwd(id, home);
    expect(await core.findPaths(id, ['only-home.txt', 'main.ts'])).toEqual(['file', null]);
  });

  it('openPath opens the viewer over the session with the position', async () => {
    const { core, id, docs, repo } = await inRepo();
    const main = join(repo, 'src', 'main.ts');
    expect(await core.openPath(id, 'src/main.ts', { line: 42, column: 7 })).toEqual({ shown: 'viewer', path: main });
    expect(core.model.getSession(id)!.viewer).toEqual({ kind: 'text', target: main, js: false, revision: 1, line: 42, column: 7 });
    expect(await bodyText(await core.viewerResponse(`${core.viewerFrameUrl(id)!}?from=0&to=99`))).toBe('export {};\n');
    // The same file opened at no position; a markdown and an HTML file, its scripts off.
    await core.openPath(id, 'main.ts', { line: null, column: null });
    expect(core.model.getSession(id)!.viewer).toMatchObject({ target: main, revision: 2, line: null, column: null });
    await core.openPath(id, 'README.md', { line: 3, column: null });
    expect(core.model.getSession(id)!.viewer).toMatchObject({ kind: 'markdown', target: join(repo, 'README.md'), line: 3 });
    await core.openPath(id, 'report.html', { line: null, column: null });
    expect(core.model.getSession(id)!.viewer).toMatchObject({ kind: 'html', target: join(docs, 'report.html'), js: false });
  });

  it('openPath leaves a folder and a file the viewer cannot show to the file manager', async () => {
    const { core, id, docs, repo } = await inRepo();
    const none = { line: null, column: null };
    expect(await core.openPath(id, 'tool.bin', none)).toEqual({ shown: 'folder', path: join(repo, 'tool.bin') });
    expect(await core.openPath(id, 'sub/', none)).toEqual({ shown: 'folder', path: join(docs, 'sub') });
    expect(core.model.getSession(id)!.viewer).toBeNull();
  });

  it('openPath fails when the file has gone since it was found', async () => {
    const { core, id, repo } = await inRepo();
    expect(await core.findPaths(id, ['main.ts'])).toEqual(['file']);
    unlinkSync(join(repo, 'src', 'main.ts'));
    await expectRejects(core.openPath(id, 'main.ts', { line: 1, column: null }), 'not_found', 'File not found: main.ts');
    expect(core.model.getSession(id)!.viewer).toBeNull();
  });

  it("a restored exited session's ~/ paths: none when its shell, own or terminal.shell, runs in WSL", async () => {
    const { core, dataDir, docs } = await setup();
    // An existing file, so the choice is found on every OS.
    const wsl = join(docs, 'wsl.exe');
    writeFileSync(wsl, '');
    const workspace = core.model.listWorkspaces()[0]!.id;
    const own = core.model.createSession({ workspace, shell: wsl }).id;
    const following = core.model.createSession({ workspace }).id;
    for (const id of [own, following]) core.model.setExited(id, 0);
    await core.shutdown();

    const home = 'C:\\Users\\me';
    const realStat = fsp.stat;
    const stat = vi.spyOn(fsp, 'stat').mockImplementation(((file: string, ...rest: []) => realStat(file === `${home}\\note.md` ? wsl : file, ...rest)) as typeof fsp.stat);
    /** What `~/note.md` is in each session after a restart on Windows with this default shell. */
    const afterRestart = async (defaultShell: string): Promise<unknown[]> => {
      const restarted = await startCore({
        dataDir,
        home,
        backend: { spawn: () => new FakePty() },
        shellOverride: { file: defaultShell, args: [] },
        shellEnv: {},
        loginEnv: {},
        host: { killGraceMs: 10, platform: 'win32' },
      });
      cores.push(restarted);
      expect([own, following].map((id) => restarted.model.getSession(id)!.state)).toEqual(['exited', 'exited']);
      const found = [await restarted.findPaths(own, ['~/note.md']), await restarted.findPaths(following, ['~/note.md'])];
      await restarted.shutdown();
      return found.flat();
    };
    try {
      expect(await afterRestart('C:\\Windows\\System32\\cmd.exe')).toEqual([null, 'file']);
      expect(await afterRestart('C:\\Windows\\System32\\wsl.exe')).toEqual([null, null]);
    } finally {
      stat.mockRestore();
    }
  });
});
