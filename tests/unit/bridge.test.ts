// The window bridge (`src/main/bridge.ts`) over a core with a fake PTY backend: requests, events,
// snapshots with sequence numbers, output batching, flow control and resync, input and resize,
// new workspaces from the folder picker, the page menu, the window state and the close confirmation.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startCore, type Core } from '../../src/core/core';
import { DEFAULT_SETTINGS_TEXT, parseSettings } from '../../src/core/settings';
import { defaultSettings } from '../../src/core/settings-table';
import { DARK_THEME, LIGHT_THEME } from '../../src/core/terminal-theme';
import { viewerFileUrl } from '../../src/core/viewer';
import type { Disposable, PtyBackend, PtyExit, PtyProcess, PtySpawnOptions } from '../../src/core/pty-backend';
import { MindalError, type EventMessage, type Session, type Workspace } from '../../src/core/protocol';
import { WindowBridge, workspaceNameFor, type BridgeOptions } from '../../src/main/bridge';
import type { CloseQuestion } from '../../src/main/lifecycle';
import type { OutputMessage, PageMenu, SettingsPageState, SnapshotResult, WindowState } from '../../src/preload/messages';

class FakePty implements PtyProcess {
  readonly pid = 4242;
  readonly written: Array<string | Buffer> = [];
  readonly sizes: Array<[number, number]> = [];
  /** What `foreground()` answers: the program in front of the shell, null (the shell), undefined (unknown). */
  foregroundName: string | null | undefined = null;
  private dataListeners: Array<(d: string) => void> = [];
  private exitListeners: Array<(e: PtyExit) => void> = [];
  constructor(readonly options: PtySpawnOptions) {}
  write(data: string | Buffer): void {
    this.written.push(data);
  }
  resize(cols: number, rows: number): void {
    this.sizes.push([cols, rows]);
  }
  onData(listener: (data: string) => void): Disposable {
    this.dataListeners.push(listener);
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
    return this.foregroundName;
  }
  output(data: string): void {
    for (const l of this.dataListeners) l(data);
  }
}

class FakeBackend implements PtyBackend {
  readonly spawned: FakePty[] = [];
  spawn(options: PtySpawnOptions): PtyProcess {
    const p = new FakePty(options);
    this.spawned.push(p);
    return p;
  }
}

const roots: string[] = [];
const cores: Core[] = [];
const bridges: WindowBridge[] = [];

afterEach(async () => {
  for (const bridge of bridges.splice(0)) bridge.dispose();
  for (const core of cores.splice(0)) await core.shutdown();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function setup(options: Partial<Omit<BridgeOptions, 'core' | 'sendEvent' | 'sendOutput'>> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'mindal-bridge-'));
  roots.push(root);
  const home = join(root, 'home');
  mkdirSync(home);
  const backend = new FakeBackend();
  const core = await startCore({
    dataDir: join(root, 'data'),
    home,
    backend,
    shellOverride: '/bin/sh',
    shellEnv: {},
    loginEnv: {},
    snapshotIntervalMs: 60_000,
    host: { killGraceMs: 10 },
  });
  cores.push(core);
  const events: EventMessage[] = [];
  const output: OutputMessage[] = [];
  const bridge = new WindowBridge({
    core,
    sendEvent: (message) => events.push(message),
    sendOutput: (message) => output.push(message),
    pickFolder: async () => null,
    flushMs: 5,
    ...options,
  });
  bridges.push(bridge);
  const state = (await bridge.invoke('app.state', undefined)) as WindowState;
  const session = state.sessions[0]!;
  const pty = backend.spawned[0]!;
  return { core, backend, bridge, events, output, session, pty, root };
}

const dataMessages = (output: OutputMessage[]) => output.filter((m): m is Extract<OutputMessage, { kind: 'data' }> => m.kind === 'data');

describe('WindowBridge', () => {
  it('shows the app notice in the window state until it is dismissed', async () => {
    let notice: string | null = 'The saved state was corrupted and has been reset. A copy was kept at /x.';
    const { bridge } = await setup({ notice: { text: () => notice, dismiss: () => (notice = null) } });
    expect(((await bridge.invoke('app.state', undefined)) as WindowState).notice).toBe(notice);
    // A reload (or another window) still gets it.
    expect(((await bridge.invoke('app.state', undefined)) as WindowState).notice).toMatch(/corrupted/);
    expect(await bridge.invoke('app.dismissNotice', undefined)).toEqual({ ok: true });
    expect(((await bridge.invoke('app.state', undefined)) as WindowState).notice).toBeNull();
  });

  it('carries each session\'s bar in the window state and forwards session.bar', async () => {
    const { bridge, events, session } = await setup();
    const state = (await bridge.invoke('app.state', undefined)) as WindowState;
    expect(Object.keys(state).sort()).toEqual(['notice', 'sessions', 'settings', 'workspaces']);
    expect(state.sessions[0]!.bar).toEqual([]);
    const items = [{ type: 'text', text: 'Max 5x', color: 'blue' }, { type: 'separator' }, { type: 'meter', value: 0.5 }];
    await bridge.invoke('session.setBar', { session: session.id, items });
    expect(events).toEqual([{ event: 'session.bar', data: expect.objectContaining({ id: session.id, bar: items }) }]);
    expect(((await bridge.invoke('app.state', undefined)) as WindowState).sessions[0]!.bar).toEqual(items);
  });

  it('carries the app settings in the window state and forwards settings.changed when settings.yaml changes', async () => {
    const { bridge, events, core } = await setup();
    const state = (await bridge.invoke('app.state', undefined)) as WindowState;
    expect(state.settings).toEqual({ values: defaultSettings(), errors: [], terminalTheme: DARK_THEME });
    writeFileSync(join(core.dataDir, 'settings.yaml'), 'bar:\n  height: 40\n  font-size: 99\n');
    const expected = {
      values: { ...defaultSettings(), bar: { height: 40, 'font-size': 12, color: '#d4d4d4' } },
      errors: ['settings.yaml: bar.font-size must be a whole number from 9 to 20; 12 is used'],
      terminalTheme: DARK_THEME,
    };
    // The last one: the file's creation at the start may still bring an earlier settings.changed.
    await vi.waitFor(() => expect(events.filter((e) => e.event === 'settings.changed').at(-1)?.data).toEqual(expected), { timeout: 5000 });
    expect(((await bridge.invoke('app.state', undefined)) as WindowState).settings).toEqual(expected);
    expect(core.settings()).toEqual(expected);
  });

  it('sends only the Model events given in events (the settings window: settings.changed)', async () => {
    const { events, core, session } = await setup({ events: ['settings.changed'] });
    core.model.createSession({ workspace: session.workspace, name: 'other' });
    writeFileSync(join(core.dataDir, 'settings.yaml'), 'bar:\n  height: 40\n');
    await vi.waitFor(() => expect(events.some((e) => e.event === 'settings.changed')).toBe(true), { timeout: 5000 });
    expect(events.every((e) => e.event === 'settings.changed')).toBe(true);
  });

  it('follows a settings.yaml that is a symbolic link: changes to the linked file reach the Model', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mindal-bridge-'));
    roots.push(root);
    const dataDir = join(root, 'data');
    const dotfiles = join(root, 'dotfiles');
    mkdirSync(dataDir);
    mkdirSync(dotfiles);
    mkdirSync(join(root, 'home'));
    const target = join(dotfiles, 'mindal.yaml');
    writeFileSync(target, 'bar:\n  height: 30\n');
    symlinkSync(target, join(dataDir, 'settings.yaml'));
    const core = await startCore({
      dataDir,
      home: join(root, 'home'),
      backend: new FakeBackend(),
      shellOverride: '/bin/sh',
      shellEnv: {},
      loginEnv: {},
      snapshotIntervalMs: 60_000,
      host: { killGraceMs: 10 },
    });
    cores.push(core);
    expect(core.settings().values.bar.height).toBe(30);
    // A folder watch started a moment ago can miss a write on macOS (FSEvents starts its stream
    // asynchronously): write again until one is seen, less often than the 100 ms debounce.
    await vi.waitFor(
      () => {
        if (core.settings().values.bar.height !== 40) writeFileSync(target, 'bar:\n  height: 40\n');
        expect(core.settings().values.bar.height).toBe(40);
      },
      { timeout: 4000, interval: 300 },
    );
  });

  it('follows a settings.yaml replaced by a symbolic link after the start: later changes to the linked file reach the Model', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mindal-bridge-'));
    roots.push(root);
    const dataDir = join(root, 'data');
    const dotfiles = join(root, 'dotfiles');
    mkdirSync(dataDir);
    mkdirSync(dotfiles);
    mkdirSync(join(root, 'home'));
    const core = await startCore({
      dataDir,
      home: join(root, 'home'),
      backend: new FakeBackend(),
      shellOverride: '/bin/sh',
      shellEnv: {},
      loginEnv: {},
      snapshotIntervalMs: 60_000,
      host: { killGraceMs: 10 },
    });
    cores.push(core);
    expect(core.settings().values.bar.height).toBe(28);
    const target = join(dotfiles, 'mindal.yaml');
    writeFileSync(target, 'bar:\n  height: 30\n');
    rmSync(join(dataDir, 'settings.yaml'));
    symlinkSync(target, join(dataDir, 'settings.yaml'));
    await vi.waitFor(() => expect(core.settings().values.bar.height).toBe(30), { timeout: 5000 });
    // Saved in the dotfiles folder only: no event in the data folder.
    writeFileSync(target, 'bar:\n  height: 40\n');
    await vi.waitFor(() => expect(core.settings().values.bar.height).toBe(40), { timeout: 5000 });
  });

  it('serves the core methods and the window state, and forwards Model events', async () => {
    const { bridge, events, session } = await setup();
    const state = (await bridge.invoke('app.state', undefined)) as WindowState;
    expect(state.workspaces.map((ws) => ws.name)).toEqual(['default']);
    expect(state.sessions.map((s) => s.id)).toEqual([session.id]);
    expect(state.notice).toBeNull();

    const created = (await bridge.invoke('session.create', { workspace: 'default', name: 'two' })) as Session;
    expect(events.map((e) => e.event)).toEqual(['session.created', 'workspace.updated']);
    expect(events[0]!.data).toMatchObject({ id: created.id, name: 'two', owner: 'user', userInput: 'unlocked' });

    await bridge.invoke('session.rename', { session: created.id, name: 'renamed' });
    expect(events.at(-1)).toMatchObject({ event: 'session.updated', data: { name: 'renamed' } });

    await expect(bridge.invoke('session.wait', { session: created.id })).rejects.toMatchObject({ code: 'invalid_params' });
    await expect(bridge.invoke('session.snapshot', { session: 's_none' })).rejects.toMatchObject({ code: 'not_found' });
  });

  it('attaches with a snapshot numbered by output chunk and sends later output in batches', async () => {
    const { bridge, output, session, pty } = await setup();
    pty.output('before-1\r\n');
    pty.output('before-2\r\n');
    // Nothing is sent for a session the window has not attached; numbering starts at the attach.
    bridge.flush();
    expect(output).toEqual([]);

    const pending = bridge.invoke('session.snapshot', { session: session.id }) as Promise<SnapshotResult>;
    // Arrives after the snapshot was requested but before it was taken: not in it, sent instead.
    pty.output('after-1\r\n');
    const snapshot = await pending;
    expect(snapshot.seq).toBe(0);
    expect(snapshot.data).toContain('before-2');
    expect(snapshot.data).not.toContain('after-1');
    expect(snapshot).toMatchObject({ cols: 120, rows: 30 });
    // Colour restores come first (the window may hold colours of an earlier snapshot).
    expect(snapshot.data.startsWith('\x1b]104\x1b\\')).toBe(true);

    pty.output('after-2\r\n');
    pty.output('after-3\r\n');
    await vi.waitFor(() => expect(dataMessages(output).at(-1)?.lastSeq).toBe(3));
    const batches = dataMessages(output);
    expect(batches.map((b) => b.data).join('')).toBe('after-1\r\nafter-2\r\nafter-3\r\n');
    expect(batches[0]!.firstSeq).toBe(1);
    // Chunks within one flush period go out together.
    expect(batches.length).toBeLessThan(3);
    expect(bridge.attachedSessions()).toEqual([session.id]);
  });

  it('sends output after a quiet period at once and output right after a flush with the period', async () => {
    const { bridge, output, session, pty } = await setup({ flushMs: 60_000, quietFlushMs: 1 });
    await bridge.invoke('session.snapshot', { session: session.id });
    // Nothing was sent lately: an echo or a redraw goes out without waiting for the period.
    pty.output('echo');
    await vi.waitFor(() => expect(dataMessages(output).map((m) => m.data)).toEqual(['echo']));
    // Right after a flush: it waits for the rest of the period, so busy output still goes in batches.
    pty.output('more');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(dataMessages(output)).toHaveLength(1);
    bridge.flush();
    expect(dataMessages(output).map((m) => m.data)).toEqual(['echo', 'more']);
  });

  it('a second snapshot drops what is pending and continues the numbering', async () => {
    const { bridge, output, session, pty } = await setup({ flushMs: 1000 });
    await bridge.invoke('session.snapshot', { session: session.id });
    pty.output('x');
    pty.output('y');
    const snapshot = (await bridge.invoke('session.snapshot', { session: session.id })) as SnapshotResult;
    expect(snapshot.seq).toBe(2);
    expect(snapshot.data).toContain('xy');
    bridge.flush();
    expect(output).toEqual([]);
  });

  it('starts a snapshot with the colours the program set before the window attached', async () => {
    const { bridge, session, pty } = await setup();
    pty.output('\x1b]11;#102030\x07\x1b]4;1;#00ff00\x07colourful');
    const snapshot = (await bridge.invoke('session.snapshot', { session: session.id })) as SnapshotResult;
    const content = snapshot.data.indexOf('colourful');
    expect(snapshot.data.indexOf('\x1b]11;rgb:1010/2020/3030\x1b\\')).toBeGreaterThan(-1);
    expect(snapshot.data.indexOf('\x1b]11;rgb:1010/2020/3030\x1b\\')).toBeLessThan(content);
    expect(snapshot.data.indexOf('\x1b]4;1;rgb:0000/ffff/0000\x1b\\')).toBeLessThan(content);
  });

  it('pauses sending while too much output is unacknowledged and resumes on ack', async () => {
    const { bridge, output, session, pty } = await setup({ maxUnackedChars: 10 });
    await bridge.invoke('session.snapshot', { session: session.id });
    pty.output('0123456789AB'); // 12 chars: over the window once sent
    await vi.waitFor(() => expect(dataMessages(output)).toHaveLength(1));
    pty.output('next');
    bridge.flush();
    expect(dataMessages(output)).toHaveLength(1);
    bridge.ack(session.id, 12);
    await vi.waitFor(() => expect(dataMessages(output)).toHaveLength(2));
    expect(dataMessages(output)[1]).toMatchObject({ data: 'next', firstSeq: 2, lastSeq: 2 });
  });

  it('drops pending output over the limit with a resync, and a new snapshot resumes sending', async () => {
    const { bridge, output, session, pty } = await setup({ maxUnackedChars: 4, maxPendingChars: 20 });
    await bridge.invoke('session.snapshot', { session: session.id });
    pty.output('aaaa');
    await vi.waitFor(() => expect(dataMessages(output)).toHaveLength(1));
    // Not acknowledged: the rest piles up until it passes the limit.
    for (let i = 0; i < 6; i++) pty.output('bbbb');
    expect(output.at(-1)).toEqual({ kind: 'resync', session: session.id });
    pty.output('cccc'); // dropped too: the next snapshot contains it
    bridge.flush();
    expect(output.filter((m) => m.kind === 'resync')).toHaveLength(1);
    expect(dataMessages(output)).toHaveLength(1);

    const snapshot = (await bridge.invoke('session.snapshot', { session: session.id })) as SnapshotResult;
    expect(snapshot.seq).toBe(8);
    expect(snapshot.data).toContain('cccc');
    pty.output('dddd');
    await vi.waitFor(() => expect(dataMessages(output).at(-1)).toMatchObject({ data: 'dddd', firstSeq: 9 }));
  });

  it('sends user input and window sizes to the session', async () => {
    const { core, bridge, session, pty } = await setup();
    expect(await bridge.invoke('session.input', { session: session.id, data: 'ls\r' })).toEqual({ ok: true });
    expect(pty.written).toEqual(['ls\r']);
    await bridge.invoke('session.resize', { session: session.id, cols: 90, rows: 20 });
    expect(pty.sizes).toEqual([[90, 20]]);
    expect(core.host.get(session.id)).toMatchObject({ cols: 90, rows: 20 });
    await expect(bridge.invoke('session.resize', { session: session.id, cols: 0, rows: 20 })).rejects.toMatchObject({ code: 'invalid_params' });
    await expect(bridge.invoke('session.input', { session: session.id })).rejects.toMatchObject({ code: 'invalid_params' });
  });

  it('counts typing after the first prompt mark, not focus or binary mouse reports (a saved line is not typed onto it)', async () => {
    const { core, bridge, session, pty } = await setup();
    const hosted = core.host.get(session.id)!;
    await bridge.invoke('session.input', { session: session.id, data: 'y\r' });
    expect(hosted.typedAtPrompt).toBe(false); // before the first prompt mark
    pty.output('\x1b]133;A\x07$ ');
    await hosted.flush();
    await bridge.invoke('session.input', { session: session.id, data: '\x1b[I' });
    await bridge.invoke('session.input', { session: session.id, data: '\x1b[M !!', binary: true });
    expect(hosted.typedAtPrompt).toBe(false);
    await bridge.invoke('session.input', { session: session.id, data: 'g' });
    expect(hosted.typedAtPrompt).toBe(true);
  });

  it('writes binary input (X10 mouse reports) byte for byte', async () => {
    const { bridge, session, pty } = await setup();
    await bridge.invoke('session.input', { session: session.id, data: '\x1b[M \xa1\xff', binary: true });
    expect(pty.written).toEqual([Buffer.from([0x1b, 0x5b, 0x4d, 0x20, 0xa1, 0xff])]);
    await expect(bridge.invoke('session.input', { session: session.id, data: 'x', binary: 1 })).rejects.toMatchObject({ code: 'invalid_params' });
  });

  it('opens http(s) and mailto links only', async () => {
    const opened: string[] = [];
    const { bridge } = await setup({ openExternal: (url) => void opened.push(url) });
    for (const url of ['https://example.com/a?b=1', 'http://localhost:3000/', 'mailto:someone@example.com']) {
      expect(await bridge.invoke('app.openLink', { url })).toEqual({ ok: true });
    }
    for (const url of ['file:///etc/passwd', 'javascript:alert(1)', 'vscode://x', 'not a url', 42]) {
      await expect(bridge.invoke('app.openLink', { url })).rejects.toMatchObject({ code: 'invalid_params' });
    }
    expect(opened).toEqual(['https://example.com/a?b=1', 'http://localhost:3000/', 'mailto:someone@example.com']);
  });

  it('opens the parsed link, not the raw text the check saw', async () => {
    const opened: string[] = [];
    const { bridge } = await setup({ openExternal: (url) => void opened.push(url) });
    expect(await bridge.invoke('app.openLink', { url: '\x01ht\ttps://example.com/a b' })).toEqual({ ok: true });
    expect(opened).toEqual(['https://example.com/a%20b']);
  });

  it('serves the page menu, or null when the page draws none', async () => {
    const menu: PageMenu = [
      { label: 'File', items: [{ kind: 'item', id: 'session.new', label: 'New Session', accelerator: 'Ctrl+Shift+T', enabled: true }, { kind: 'separator' }] },
    ];
    expect(await (await setup({ appMenu: () => menu })).bridge.invoke('app.menu', undefined)).toEqual(menu);
    expect(await (await setup({ appMenu: () => null })).bridge.invoke('app.menu', undefined)).toBeNull();
    expect(await (await setup()).bridge.invoke('app.menu', undefined)).toBeNull();
  });

  it('runs a menu item by id; a bad id is invalid, an unknown one not found', async () => {
    const ran: string[] = [];
    const { bridge } = await setup({ runMenuItem: (id) => id === 'edit.copy' && ran.push(id) > 0 });
    expect(await bridge.invoke('app.runMenuItem', { id: 'edit.copy' })).toEqual({ ok: true });
    expect(ran).toEqual(['edit.copy']);
    for (const params of [{ id: 42 }, { id: '' }, {}, undefined]) {
      await expect(bridge.invoke('app.runMenuItem', params)).rejects.toMatchObject({ code: 'invalid_params' });
    }
    await expect(bridge.invoke('app.runMenuItem', { id: 'nope' })).rejects.toMatchObject({ code: 'not_found' });
    expect(ran).toEqual(['edit.copy']);
    // Without a menu, no item exists.
    await expect((await setup()).bridge.invoke('app.runMenuItem', { id: 'edit.copy' })).rejects.toMatchObject({ code: 'not_found' });
  });

  it("serves the window's state", async () => {
    let fullScreen = false;
    const { bridge } = await setup({ windowState: () => ({ fullScreen, focused: true, viewerFocused: true }) });
    expect(await bridge.invoke('app.windowState', undefined)).toEqual({ fullScreen: false, focused: true, viewerFocused: true });
    fullScreen = true;
    expect(await bridge.invoke('app.windowState', undefined)).toEqual({ fullScreen: true, focused: true, viewerFocused: true });
    expect(await (await setup()).bridge.invoke('app.windowState', undefined)).toEqual({ fullScreen: false, focused: false, viewerFocused: false });
  });

  it("gives the URL a session's viewer frame loads, null without a viewer", async () => {
    const { bridge, session, root } = await setup();
    expect(await bridge.invoke('app.viewerFrame', { session: session.id })).toEqual({ url: null });
    const docs = join(root, 'docs');
    mkdirSync(docs);
    writeFileSync(join(docs, 'plan.md'), '# Plan\n');
    await bridge.invoke('view.open', { session: session.id, target: join(docs, 'plan.md') });
    const { url } = (await bridge.invoke('app.viewerFrame', { session: session.id })) as { url: string };
    // The file's absolute path under a random token of the viewer.
    expect(url).toMatch(/^mindal-view:\/\/[0-9a-f]{32}\//);
    expect(url).toBe(viewerFileUrl(new URL(url).hostname, join(docs, 'plan.md')));
    // A URL viewer's frame loads its target.
    await bridge.invoke('view.open', { session: session.id, target: 'http://127.0.0.1:3000' });
    expect(await bridge.invoke('app.viewerFrame', { session: session.id })).toEqual({ url: 'http://127.0.0.1:3000/' });
    await bridge.invoke('view.close', { session: session.id });
    expect(await bridge.invoke('app.viewerFrame', { session: session.id })).toEqual({ url: null });
    await expect(bridge.invoke('app.viewerFrame', { session: 's_nope' })).rejects.toMatchObject({ code: 'not_found' });
  });

  it("reloads a file viewer's frame when it shows the opened file, else leaves the load to the window", async () => {
    const frames: Array<{ url: string; session: string | null; reloads: number }> = [];
    const handles = () => frames.map((frame) => ({ url: frame.url, session: frame.session, reload: async () => (frame.reloads++, true) }));
    const { bridge, session, root } = await setup({ viewerFrames: handles });
    const docs = join(root, 'docs');
    mkdirSync(docs);
    writeFileSync(join(docs, 'plan.md'), '# Plan\n');
    writeFileSync(join(docs, 'other.md'), '# Other\n');
    expect(await bridge.invoke('app.reloadViewer', { session: session.id })).toEqual({ reloaded: false });
    await bridge.invoke('view.open', { session: session.id, target: join(docs, 'plan.md') });
    const { url } = (await bridge.invoke('app.viewerFrame', { session: session.id })) as { url: string };
    // Not loaded yet: the window loads the page itself.
    frames.push({ url: 'about:blank', session: session.id, reloads: 0 });
    expect(await bridge.invoke('app.reloadViewer', { session: session.id })).toEqual({ reloaded: false });
    // Showing the opened file (also with the window's `?r=` query): main reloads it.
    frames[0]!.url = url;
    expect(await bridge.invoke('app.reloadViewer', { session: session.id })).toEqual({ reloaded: true });
    frames[0]!.url = `${url}?r=3`;
    expect(await bridge.invoke('app.reloadViewer', { session: session.id })).toEqual({ reloaded: true });
    // The same page however its path is percent-encoded (Chromium's `WebFrameMain.url`).
    frames[0]!.url = url.replace(/plan\.md$/, '%70lan.md');
    expect(await bridge.invoke('app.reloadViewer', { session: session.id })).toEqual({ reloaded: true });
    expect(frames[0]!.reloads).toBe(3);
    // Another page of its folder (after a link): the window loads the opened file again.
    frames[0]!.url = url.replace(/plan\.md$/, 'other.md');
    expect(await bridge.invoke('app.reloadViewer', { session: session.id })).toEqual({ reloaded: false });
    // Another viewer's frame on the same file is never reloaded for this one.
    frames[0]!.url = url.replace(/\/\/[0-9a-f]{32}\//, `//${'0'.repeat(32)}/`);
    expect(await bridge.invoke('app.reloadViewer', { session: session.id })).toEqual({ reloaded: false });
    expect(frames[0]!.reloads).toBe(3);
    // A URL viewer is loaded again by the window.
    await bridge.invoke('view.open', { session: session.id, target: 'http://127.0.0.1:3000/' });
    frames[0]!.url = 'http://127.0.0.1:3000/';
    expect(await bridge.invoke('app.reloadViewer', { session: session.id })).toEqual({ reloaded: false });
  });

  it('opens the page a viewer shows in the default browser: a file by its file address, a web page as it is', async () => {
    const opened: string[] = [];
    const frames: Array<{ url: string; session: string | null }> = [];
    const { bridge, session, root } = await setup({
      openExternal: (url) => void opened.push(url),
      viewerFrames: () => frames.map((frame) => ({ ...frame, reload: async () => true })),
    });
    await expect(bridge.invoke('app.openViewer', { session: session.id })).rejects.toMatchObject({ code: 'invalid_params' });
    // Its real path: a served file's path is resolved (macOS's temp folder is a link).
    const docs = join(realpathSync.native(root), 'docs');
    mkdirSync(docs);
    writeFileSync(join(docs, 'report.html'), '<h1>Report</h1>');
    writeFileSync(join(docs, 'details.html'), '<h1>Details</h1>');
    await bridge.invoke('view.open', { session: session.id, target: join(docs, 'report.html') });
    // Before the frame has loaded: the opened file.
    await bridge.invoke('app.openViewer', { session: session.id });
    const { url } = (await bridge.invoke('app.viewerFrame', { session: session.id })) as { url: string };
    // After a link: the page shown, by its own file address (never the viewer URL).
    frames.push({ url: url.replace(/report\.html$/, 'details.html'), session: session.id });
    await bridge.invoke('app.openViewer', { session: session.id });
    // A helper page (a file outside the folder): the opened file.
    frames[0]!.url = url.replace(/docs\/report\.html$/, 'outside.html');
    await bridge.invoke('app.openViewer', { session: session.id });
    expect(opened).toEqual([
      pathToFileURL(join(docs, 'report.html')).href,
      pathToFileURL(join(docs, 'details.html')).href,
      pathToFileURL(join(docs, 'report.html')).href,
    ]);
    // A URL viewer: the page its frame shows now, else its target.
    opened.length = 0;
    await bridge.invoke('view.open', { session: session.id, target: 'http://127.0.0.1:3000/' });
    frames[0]!.url = 'http://127.0.0.1:3000/docs/page';
    await bridge.invoke('app.openViewer', { session: session.id });
    frames[0]!.url = 'http://127.0.0.1:3000/other';
    await bridge.invoke('app.openViewer', { session: session.id });
    frames.length = 0;
    await bridge.invoke('app.openViewer', { session: session.id });
    expect(opened).toEqual(['http://127.0.0.1:3000/docs/page', 'http://127.0.0.1:3000/other', 'http://127.0.0.1:3000/']);
  });

  it('opens no linked script, program, folder or link to one by its address: the opened file instead', async () => {
    const opened: string[] = [];
    const frames: Array<{ url: string; session: string | null }> = [];
    const { bridge, session, root } = await setup({
      openExternal: (url) => void opened.push(url),
      viewerFrames: () => frames.map((frame) => ({ ...frame, reload: async () => true })),
    });
    const docs = join(realpathSync.native(root), 'docs');
    mkdirSync(docs);
    writeFileSync(join(docs, 'report.html'), '<a href="tool.command">Tool</a>');
    writeFileSync(join(docs, 'tool.command'), '#!/bin/sh\necho ran\n');
    writeFileSync(join(docs, 'run.exe'), 'MZ');
    writeFileSync(join(docs, 'notes.md'), '# Notes\n');
    mkdirSync(join(docs, 'Thing.app'));
    mkdirSync(join(docs, 'folder.html'));
    symlinkSync(join(docs, 'tool.command'), join(docs, 'page.html'));
    await bridge.invoke('view.open', { session: session.id, target: join(docs, 'report.html') });
    const { url } = (await bridge.invoke('app.viewerFrame', { session: session.id })) as { url: string };
    frames.push({ url, session: session.id });
    for (const name of ['tool.command', 'run.exe', 'Thing.app/', 'folder.html/', 'page.html', 'notes.md']) {
      frames[0]!.url = url.replace(/report\.html$/, name);
      await bridge.invoke('app.openViewer', { session: session.id });
    }
    const report = pathToFileURL(join(docs, 'report.html')).href;
    // A linked markdown file too (the system would open it in an editor): the opened file.
    expect(opened).toEqual([report, report, report, report, report, report]);
  });

  describe('paths clicked in a terminal', () => {
    /** A bridge whose session is in a folder with `main.ts`, `tool.command`, `tool.bin` and `sub/`; what it gave to the OS. */
    async function setupPaths() {
      const shown: string[] = [];
      const opened: string[] = [];
      const s = await setup({
        showItemInFolder: (path) => void shown.push(path),
        openPath: (path) => (opened.push(path), ''),
        openExternal: (url) => void opened.push(url),
      });
      const work = join(realpathSync.native(s.root), 'work');
      mkdirSync(join(work, 'sub'), { recursive: true });
      writeFileSync(join(work, 'main.ts'), 'export {};\n');
      writeFileSync(join(work, 'tool.command'), '#!/bin/sh\n');
      writeFileSync(join(work, 'tool.bin'), Buffer.from([0, 1, 2]));
      s.core.model.setCwd(s.session.id, work);
      const viewer = () => s.core.model.getSession(s.session.id)!.viewer;
      return { ...s, work, shown, opened, viewer };
    }

    it('says which exist, for at most 256 texts of at most 4096 characters', async () => {
      const { bridge, session } = await setupPaths();
      const find = (paths: unknown) => bridge.invoke('app.findPaths', { session: session.id, paths });
      expect(await find(['main.ts', 'sub/', 'missing.ts'])).toEqual({ found: ['file', 'folder', null] });
      expect(await find([])).toEqual({ found: [] });
      expect(await find(Array(256).fill('a'.repeat(4096)))).toEqual({ found: Array(256).fill(null) });
      for (const paths of [undefined, 'main.ts', [1], [''], [null], Array(257).fill('a'), ['a'.repeat(4097)]]) {
        await expect(find(paths)).rejects.toMatchObject({ code: 'invalid_params' });
      }
      await expect(bridge.invoke('app.findPaths', { session: 's_nope', paths: [] })).rejects.toMatchObject({ code: 'not_found' });
    });

    it('opens a file in the viewer over the session; Open in Browser is refused for it', async () => {
      const { bridge, session, work, shown, opened, viewer } = await setupPaths();
      expect(await bridge.invoke('app.openPath', { session: session.id, path: 'main.ts', line: 42, column: 7 })).toEqual({ ok: true });
      expect(viewer()).toEqual({ kind: 'text', target: join(work, 'main.ts'), js: false, revision: 1, line: 42, column: 7 });
      // A script is shown as text, never opened by its address: that would run it.
      await bridge.invoke('app.openPath', { session: session.id, path: 'tool.command', line: null, column: null });
      expect(viewer()).toMatchObject({ kind: 'text', target: join(work, 'tool.command'), line: null });
      await expect(bridge.invoke('app.openViewer', { session: session.id })).rejects.toMatchObject({ code: 'invalid_params', message: expect.stringContaining('cannot be opened in the browser') });
      writeFileSync(join(work, 'pic.png'), 'x');
      await bridge.invoke('app.openPath', { session: session.id, path: 'pic.png' });
      expect(viewer()).toMatchObject({ kind: 'file' });
      await expect(bridge.invoke('app.openViewer', { session: session.id })).rejects.toMatchObject({ code: 'invalid_params' });
      expect([shown, opened]).toEqual([[], []]);
    });

    it('shows a folder and a file the viewer cannot show in the file manager, never opens them', async () => {
      const { bridge, session, work, shown, opened, viewer } = await setupPaths();
      await bridge.invoke('app.openPath', { session: session.id, path: 'tool.bin' });
      await bridge.invoke('app.openPath', { session: session.id, path: './sub/' });
      expect(shown).toEqual([join(work, 'tool.bin'), join(work, 'sub')]);
      expect(opened).toEqual([]);
      expect(viewer()).toBeNull();
    });

    it('refuses wrong parameters and a missing file', async () => {
      const { bridge, session, shown, opened, viewer } = await setupPaths();
      const open = (params: Record<string, unknown>) => bridge.invoke('app.openPath', { session: session.id, path: 'main.ts', ...params });
      for (const params of [{ path: undefined }, { path: '' }, { path: 4 }, { path: 'a'.repeat(4097) }, { line: 0 }, { line: '4' }, { line: 1, column: 1.5 }, { column: 2 }, { path: 'sub/', line: -1 }]) {
        await expect(open(params), JSON.stringify(params).slice(0, 60)).rejects.toMatchObject({ code: 'invalid_params' });
      }
      await expect(open({ path: 'missing.ts' })).rejects.toMatchObject({ code: 'not_found', message: 'File not found: missing.ts' });
      await expect(open({ session: 's_nope' })).rejects.toMatchObject({ code: 'not_found' });
      expect([shown, opened, viewer()]).toEqual([[], [], null]);
    });

    it('works in a locked session, which stays locked, and in an exited one', async () => {
      const { core, bridge, session, work, pty } = await setupPaths();
      const worker = (await bridge.invoke('session.create', { workspace: 'default', owner: session.id, cwd: work })) as Session;
      expect(worker.userInput).toBe('locked');
      expect(await bridge.invoke('app.findPaths', { session: worker.id, paths: ['main.ts'] })).toEqual({ found: ['file'] });
      await bridge.invoke('app.openPath', { session: worker.id, path: 'main.ts' });
      expect(core.model.getSession(worker.id)).toMatchObject({ userInput: 'locked', viewer: { kind: 'text' } });
      pty.kill();
      await vi.waitFor(() => expect(core.model.getSession(session.id)!.state).toBe('exited'));
      expect(await bridge.invoke('app.findPaths', { session: session.id, paths: ['main.ts'] })).toEqual({ found: ['file'] });
      await bridge.invoke('app.openPath', { session: session.id, path: 'main.ts' });
      expect(core.model.getSession(session.id)!.viewer).toMatchObject({ kind: 'text', target: join(work, 'main.ts') });
    });
  });

  it('refuses Open in Browser for a diff', async () => {
    const opened: string[] = [];
    const { bridge, session } = await setup({ openExternal: (url) => void opened.push(url) });
    await bridge.invoke('view.diff', { session: session.id, title: 'http://127.0.0.1/', diff: 'diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-1\n+2\n' });
    await expect(bridge.invoke('app.openViewer', { session: session.id })).rejects.toMatchObject({ code: 'invalid_params', message: expect.stringContaining('cannot be opened in the browser') });
    expect(opened).toEqual([]);
  });

  it("finds a URL viewer's frame by the session it belongs to, never another frame of its origin", async () => {
    const opened: string[] = [];
    const frames: Array<{ url: string; session: string | null }> = [];
    const { bridge, session } = await setup({
      openExternal: (url) => void opened.push(url),
      viewerFrames: () => frames.map((frame) => ({ ...frame, reload: async () => true })),
    });
    await bridge.invoke('view.open', { session: session.id, target: 'http://127.0.0.1:3000/' });
    // Another session's frame on the same origin (whatever its page renamed it to) is never this viewer's.
    frames.push({ url: 'http://127.0.0.1:3000/theirs', session: 's_other' });
    frames.push({ url: 'http://127.0.0.1:3000/unknown', session: null });
    await bridge.invoke('app.openViewer', { session: session.id });
    frames.push({ url: 'http://127.0.0.1:3000/mine', session: session.id });
    await bridge.invoke('app.openViewer', { session: session.id });
    expect(opened).toEqual(['http://127.0.0.1:3000/', 'http://127.0.0.1:3000/mine']);
  });

  it("reloads every file viewer's frame in place, whatever page it shows, but a text page's and a diff page's, when the terminal theme changes", async () => {
    const frames: Array<{ url: string; session: string | null; reloads: number }> = [];
    const handles = () => frames.map((frame) => ({ url: frame.url, session: frame.session, reload: async () => (frame.reloads++, true) }));
    const { bridge, core, session, root } = await setup({ viewerFrames: handles });
    const docs = join(root, 'docs');
    mkdirSync(docs);
    writeFileSync(join(docs, 'plan.md'), '# Plan\n');
    writeFileSync(join(docs, 'report.html'), '<h1>Report</h1>');
    const other = core.model.createSession({ workspace: core.model.listWorkspaces()[0]!.id }).id;
    const web = core.model.createSession({ workspace: core.model.listWorkspaces()[0]!.id }).id;
    await bridge.invoke('view.open', { session: session.id, target: join(docs, 'plan.md') });
    await bridge.invoke('view.open', { session: other, target: join(docs, 'report.html') });
    await bridge.invoke('view.open', { session: web, target: 'http://127.0.0.1:3000/' });
    // A text page and a diff page take the new theme themselves.
    const text = core.model.createSession({ workspace: core.model.listWorkspaces()[0]!.id }).id;
    writeFileSync(join(docs, 'main.ts'), 'export {};');
    await bridge.invoke('view.open', { session: text, target: join(docs, 'main.ts') });
    const diff = core.model.createSession({ workspace: core.model.listWorkspaces()[0]!.id }).id;
    await bridge.invoke('view.diff', { session: diff, diff: 'diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-1\n+2\n' });
    const planUrl = ((await bridge.invoke('app.viewerFrame', { session: session.id })) as { url: string }).url;
    const reportUrl = ((await bridge.invoke('app.viewerFrame', { session: other })) as { url: string }).url;
    // The markdown viewer after a link to another page, the HTML viewer on a linked markdown file.
    frames.push({ url: planUrl.replace(/plan\.md$/, 'other.md'), session: session.id, reloads: 0 });
    frames.push({ url: reportUrl.replace(/report\.html$/, 'notes.md'), session: other, reloads: 0 });
    frames.push({ url: 'http://127.0.0.1:3000/', session: web, reloads: 0 });
    frames.push({ url: ((await bridge.invoke('app.viewerFrame', { session: text })) as { url: string }).url, session: text, reloads: 0 });
    frames.push({ url: ((await bridge.invoke('app.viewerFrame', { session: diff })) as { url: string }).url, session: diff, reloads: 0 });
    const revisions = () => core.model.listSessions().map((s) => s.viewer?.revision);
    const before = revisions();
    // Settings without a new theme reload nothing.
    core.model.setSettings(core.model.getSettings());
    expect(frames.map((frame) => frame.reloads)).toEqual([0, 0, 0, 0, 0]);
    core.model.setSettings({ ...core.model.getSettings(), terminalTheme: { ...LIGHT_THEME } });
    // The file viewers' frames are reloaded where they are; no revision bump sends them back.
    expect(frames.map((frame) => frame.reloads)).toEqual([1, 1, 0, 0, 0]);
    expect(revisions()).toEqual(before);
  });

  it('passes on whether the window shows a split', async () => {
    const shown: boolean[] = [];
    const { bridge } = await setup({ splitShown: (value) => void shown.push(value) });
    expect(await bridge.invoke('app.splitShown', { shown: true })).toEqual({ ok: true });
    await bridge.invoke('app.splitShown', { shown: false });
    expect(shown).toEqual([true, false]);
    await expect(bridge.invoke('app.splitShown', { shown: 'yes' })).rejects.toMatchObject({ code: 'invalid_params' });
  });

  it('passes on what the window shows and the badge it drew', async () => {
    const views: unknown[] = [];
    const images: Array<[number, string]> = [];
    const { bridge, session } = await setup({ onViewState: (view) => views.push(view), badgeImage: (count, image) => images.push([count, image]) });
    expect(await bridge.invoke('app.viewState', { selected: session.id, focused: true })).toEqual({ ok: true });
    await bridge.invoke('app.viewState', { selected: null, focused: false });
    expect(views).toEqual([
      { selected: session.id, focused: true },
      { selected: null, focused: false },
    ]);
    for (const params of [{ selected: 3, focused: true }, { selected: null }, undefined]) {
      await expect(bridge.invoke('app.viewState', params)).rejects.toMatchObject({ code: 'invalid_params' });
    }
    const png = 'data:image/png;base64,iVBORw0KGgo=';
    expect(await bridge.invoke('app.badgeImage', { count: 3, image: png })).toEqual({ ok: true });
    expect(images).toEqual([[3, png]]);
    for (const params of [
      { count: 0, image: png },
      { count: 1.5, image: png },
      { count: 2, image: 'data:image/jpeg;base64,AAAA' },
      { count: 2, image: `data:image/png;base64,${'A'.repeat(300 * 1024)}` },
    ]) {
      await expect(bridge.invoke('app.badgeImage', params)).rejects.toMatchObject({ code: 'invalid_params' });
    }
    expect(images).toHaveLength(1);
    // Without the options: accepted, nothing happens.
    expect(await (await setup()).bridge.invoke('app.viewState', { selected: null, focused: true })).toEqual({ ok: true });
  });

  it('drops input to a locked session; Enter unlocks it without being sent', async () => {
    const { core, backend, bridge, events, session, pty } = await setup();
    const worker = (await bridge.invoke('session.create', { workspace: 'default', owner: session.id })) as Session;
    expect(worker.userInput).toBe('locked');
    const workerPty = await vi.waitFor(() => {
      const found = backend.spawned.find((p) => p.options.env?.MINDAL_SESSION_ID === worker.id);
      if (!found) throw new Error('not spawned yet');
      return found;
    });

    expect(await bridge.invoke('session.input', { session: worker.id, data: 'x' })).toEqual({ ok: true });
    expect(await bridge.invoke('session.input', { session: worker.id, data: 'ls\r' })).toEqual({ ok: true });
    expect(await bridge.invoke('session.input', { session: worker.id, data: '\x1b[M !!', binary: true })).toEqual({ ok: true });
    expect(core.model.getSession(worker.id)?.userInput).toBe('locked');
    expect(workerPty.written).toEqual([]);
    // Focus reports still reach the program (it tracks focus with mode 1004).
    await bridge.invoke('session.input', { session: worker.id, data: '\x1b[I' });
    await bridge.invoke('session.input', { session: worker.id, data: '\x1b[O' });
    expect(workerPty.written).toEqual(['\x1b[I', '\x1b[O']);
    workerPty.written.length = 0;

    events.length = 0;
    expect(await bridge.invoke('session.input', { session: worker.id, data: '\r' })).toEqual({ ok: true });
    expect(workerPty.written).toEqual([]);
    expect(core.model.getSession(worker.id)?.userInput).toBe('unlocked');
    expect(events).toContainEqual({ event: 'session.updated', data: expect.objectContaining({ id: worker.id, userInput: 'unlocked' }) });

    // Unlocked: input goes through, Enter included.
    expect(await bridge.invoke('session.input', { session: worker.id, data: 'y\r' })).toEqual({ ok: true });
    expect(workerPty.written).toEqual(['y\r']);
    expect(pty.written).toEqual([]);
  });

  it('forgets a closed session and everything on reset', async () => {
    const { bridge, output, session, pty } = await setup();
    const other = (await bridge.invoke('session.create', { workspace: 'default' })) as Session;
    await bridge.invoke('session.snapshot', { session: session.id });
    await bridge.invoke('session.snapshot', { session: other.id });
    await bridge.invoke('session.close', { session: other.id });
    expect(bridge.attachedSessions()).toEqual([session.id]);

    bridge.reset();
    expect(bridge.attachedSessions()).toEqual([]);
    pty.output('after reset');
    bridge.flush();
    expect(output).toEqual([]);
  });

  it('fails a snapshot still being taken when its session closes or the window reloads', async () => {
    const { bridge, session } = await setup();
    const other = (await bridge.invoke('session.create', { workspace: 'default' })) as Session;
    const closing = bridge.invoke('session.snapshot', { session: other.id });
    await bridge.invoke('session.close', { session: other.id });
    await expect(closing).rejects.toMatchObject({ code: 'not_found' });

    const reloading = bridge.invoke('session.snapshot', { session: session.id });
    bridge.reset();
    await expect(reloading).rejects.toMatchObject({ code: 'not_found' });
    // A snapshot after the reload attaches again.
    await expect(bridge.invoke('session.snapshot', { session: session.id })).resolves.toMatchObject({ seq: 0 });
  });

  it('creates a workspace named after the picked folder, with a shell session', async () => {
    let picked: string | null = null;
    const { bridge, root } = await setup({ pickFolder: async () => picked });
    expect(await bridge.invoke('workspace.new', undefined)).toBeNull();

    picked = join(root, 'home');
    const created = (await bridge.invoke('workspace.new', undefined)) as { workspace: Workspace; session: Session };
    expect(created.workspace).toMatchObject({ name: 'home', cwd: picked, sessions: [created.session.id] });
    expect(created.session).toMatchObject({ workspace: created.workspace.id, name: 'shell', cwd: picked, owner: 'user' });
  });

  it("splits a session: a shell in its current folder, right after it in the sidebar and in its split", async () => {
    const { core, bridge, session, root } = await setup();
    const folder = join(root, 'home');
    core.model.setCwd(session.id, folder);
    const child = core.model.createSession({ workspace: session.workspace, parent: session.id, name: 'child' });

    const first = (await bridge.invoke('app.splitSession', { session: session.id })) as Session;
    expect(first).toMatchObject({ workspace: session.workspace, name: expect.stringMatching(/^shell/), cwd: folder, parent: null, exec: null });
    // After the session's block (its child stays under it), same parent; a new split of the two.
    let workspace = core.model.getWorkspace(session.workspace)!;
    expect(workspace.sessions).toEqual([session.id, child.id, first.id]);
    expect(workspace.splits).toHaveLength(1);
    expect(workspace.splits[0]).toMatchObject({ sessions: [session.id, first.id], sizes: [0.5, 0.5] });
    expect(first).toMatchObject({ split: workspace.splits[0]!.id, splitPlace: 2 });

    // Splitting it again puts the new pane right of it, before the pane split off earlier.
    const second = (await bridge.invoke('app.splitSession', { session: session.id })) as Session;
    workspace = core.model.getWorkspace(session.workspace)!;
    expect(workspace.splits[0]!.sessions).toEqual([session.id, second.id, first.id]);
    for (const size of workspace.splits[0]!.sizes) expect(size).toBeCloseTo(1 / 3);
    expect(second.cwd).toBe(folder);

    // A child session's split takes its parent; another split of its own.
    const childSplit = (await bridge.invoke('app.splitSession', { session: child.id })) as Session;
    expect(childSplit.parent).toBe(session.id);
    workspace = core.model.getWorkspace(session.workspace)!;
    expect(workspace.sessions.indexOf(childSplit.id)).toBe(workspace.sessions.indexOf(child.id) + 1);
    expect(workspace.splits.map((split) => split.sessions)).toEqual([[session.id, second.id, first.id], [child.id, childSplit.id]]);

    await expect(bridge.invoke('app.splitSession', { session: 's_gone' })).rejects.toMatchObject({ code: 'not_found' });
    await expect(bridge.invoke('app.splitSession', {})).rejects.toMatchObject({ code: 'invalid_params' });
  });

  describe('closing from the window', () => {
    /** The answers of a Close / Cancel question: the buttons' indices. */
    const CLOSE = 0;
    const CANCEL = 1;
    /**
     * A `confirmClose` that records the questions and answers them with the button index `answer`
     * (a pending promise: never).
     */
    function asker(answer: number | 'pending' = CLOSE) {
      const asked: Array<{ question: CloseQuestion; signal: AbortSignal }> = [];
      const confirmClose = vi.fn((question: CloseQuestion, signal: AbortSignal) => {
        asked.push({ question, signal });
        if (answer !== 'pending') return Promise.resolve(answer);
        // Like Electron's message box: an aborted question is answered as cancelled (its last button).
        return new Promise<number>((resolve) => signal.addEventListener('abort', () => resolve(question.buttons.length - 1)));
      });
      return { asked, confirmClose };
    }

    /** `lead` with a child `child` and a grandchild `grand`, then a top-level `other`. */
    async function tree(options: Partial<Omit<BridgeOptions, 'core' | 'sendEvent' | 'sendOutput'>> = {}) {
      const done = await setup(options);
      const { core, session } = done;
      const lead = core.model.renameSession({ session: session.id, name: 'lead' });
      const child = core.model.createSession({ workspace: session.workspace, parent: session.id, name: 'child' });
      const grand = core.model.createSession({ workspace: session.workspace, parent: child.id, name: 'grand' });
      const other = core.model.createSession({ workspace: session.workspace, name: 'other' });
      return { ...done, lead, child, grand, other };
    }

    const buttons = ['Close', 'Cancel'];
    const ids = (core: Core) => core.model.listSessions().map((s) => s.id);

    it('closes an idle shell without asking', async () => {
      const { asked, confirmClose } = asker(CANCEL);
      const { core, bridge, session } = await setup({ confirmClose });
      expect(await bridge.invoke('app.closeSession', { session: session.id })).toEqual({ closed: true });
      expect(asked).toEqual([]);
      expect(ids(core)).toEqual([]);
    });

    it('asks before closing a session a program runs in: Cancel keeps it, Close closes it', async () => {
      let answer = CANCEL;
      const confirmClose = vi.fn(async () => answer);
      const { core, bridge, session, pty } = await setup({ confirmClose });
      pty.foregroundName = 'claude';
      expect(await bridge.invoke('app.closeSession', { session: session.id })).toEqual({ closed: false });
      expect(confirmClose).toHaveBeenCalledWith(
        { message: 'Close session "shell"?', detail: '"claude" is still running.', buttons },
        expect.any(AbortSignal),
      );
      expect(ids(core)).toEqual([session.id]);
      expect(pty.written).toEqual([]);

      answer = CLOSE;
      expect(await bridge.invoke('app.closeSession', { session: 'shell', workspace: 'default' })).toEqual({ closed: true });
      expect(ids(core)).toEqual([]);
    });

    it('asks for a running exec session and a program found only by the OSC 133 marks', async () => {
      const { asked, confirmClose } = asker(CANCEL);
      const { core, backend, bridge, pty, session } = await setup({ confirmClose });
      const exec = (await core.dispatch('session.create', { workspace: 'default', exec: 'sleep 100' })) as Session;
      expect(await bridge.invoke('app.closeSession', { session: exec.id })).toEqual({ closed: false });
      expect(asked[0]!.question).toEqual({ message: 'Close session "sleep"?', detail: '"sleep" is still running.', buttons });

      // The foreground is unknown (Windows): a command line between C and D counts, name unknown.
      pty.foregroundName = undefined;
      pty.output('\x1b]133;C\x07');
      expect(await bridge.invoke('app.closeSession', { session: session.id })).toEqual({ closed: false });
      expect(asked[1]!.question.detail).toBe('A program is still running.');

      // The exec program exited: no question.
      backend.spawned[1]!.kill();
      await vi.waitFor(() => expect(core.model.getSession(exec.id)?.state).toBe('exited'));
      expect(await bridge.invoke('app.closeSession', { session: exec.id })).toEqual({ closed: true });
      expect(asked).toHaveLength(2);
    });

    it('asks before closing a workspace, naming what runs in it', async () => {
      const { asked, confirmClose } = asker(CANCEL);
      const { core, backend, bridge, pty } = await setup({ confirmClose });
      const ws = (await core.dispatch('workspace.create', { name: 'main' })) as Workspace;
      const agent = (await core.dispatch('session.create', { workspace: ws.id, name: 'agent' })) as Session;
      await core.dispatch('session.create', { workspace: ws.id, name: 'idle' });
      backend.spawned.at(-2)!.foregroundName = 'claude';
      pty.foregroundName = 'vim'; // in another workspace: not asked about

      expect(await bridge.invoke('app.closeWorkspace', { workspace: 'main' })).toEqual({ closed: false });
      expect(asked.map((a) => a.question)).toEqual([
        { message: 'Close workspace "main"?', detail: '"claude" is still running in session "agent".', buttons },
      ]);
      expect(core.model.getWorkspace(ws.id)).toBeDefined();

      // Idle shells only: asks too, without saying a program runs.
      backend.spawned.at(-2)!.foregroundName = null;
      expect(await bridge.invoke('app.closeWorkspace', { workspace: ws.id })).toEqual({ closed: false });
      expect(asked.at(-1)!.question).toEqual({
        message: 'Close workspace "main"?',
        detail: 'Its 2 sessions will be closed.',
        buttons,
      });
      expect(core.model.getWorkspace(ws.id)).toBeDefined();
      expect(core.model.getSession(agent.id)).toBeDefined();
    });

    it('asks before closing an idle or an empty workspace, and closes it once the user confirms', async () => {
      const { asked, confirmClose } = asker(CLOSE);
      const { core, bridge } = await setup({ confirmClose });
      const idle = (await core.dispatch('workspace.create', { name: 'idle' })) as Workspace;
      await core.dispatch('session.create', { workspace: idle.id });
      expect(await bridge.invoke('app.closeWorkspace', { workspace: 'idle' })).toEqual({ closed: true });
      expect(asked.map((a) => a.question)).toEqual([
        { message: 'Close workspace "idle"?', detail: 'Its session will be closed.', buttons },
      ]);
      expect(core.model.getWorkspace(idle.id)).toBeUndefined();

      const empty = (await core.dispatch('workspace.create', { name: 'empty' })) as Workspace;
      expect(await bridge.invoke('app.closeWorkspace', { workspace: 'empty' })).toEqual({ closed: true });
      expect(asked.at(-1)!.question).toEqual({
        message: 'Close workspace "empty"?',
        detail: 'The workspace has no sessions.',
        buttons,
      });
      expect(core.model.getWorkspace(empty.id)).toBeUndefined();
    });

    it('closes a workspace once the user confirms', async () => {
      const { asked, confirmClose } = asker(CLOSE);
      const { core, backend, bridge } = await setup({ confirmClose });
      const ws = (await core.dispatch('workspace.create', { name: 'main' })) as Workspace;
      await core.dispatch('session.create', { workspace: ws.id, name: 'agent' });
      await core.dispatch('session.create', { workspace: ws.id, name: 'build' });
      backend.spawned.at(-2)!.foregroundName = 'claude';
      backend.spawned.at(-1)!.foregroundName = 'npm';
      expect(await bridge.invoke('app.closeWorkspace', { workspace: 'main' })).toEqual({ closed: true });
      expect(asked[0]!.question.detail).toBe('Programs are still running in 2 sessions: "agent" (claude), "build" (npm).');
      expect(core.model.getWorkspace(ws.id)).toBeUndefined();
    });

    it('asks again when a program the question did not name runs once Close is confirmed', async () => {
      const answers: Array<() => Promise<number>> = [];
      const asked: CloseQuestion[] = [];
      const confirmClose = vi.fn((question: CloseQuestion) => {
        asked.push(question);
        return answers.shift()!();
      });
      const { core, backend, bridge } = await setup({ confirmClose });
      const ws = (await core.dispatch('workspace.create', { name: 'main' })) as Workspace;
      await core.dispatch('session.create', { workspace: ws.id, name: 'agent' });
      backend.spawned.at(-1)!.foregroundName = 'claude';

      // While the question is open, an agent adds a session that runs a build: asked again with
      // both; Cancel keeps the workspace.
      answers.push(async () => {
        await core.dispatch('session.create', { workspace: ws.id, name: 'build' });
        backend.spawned.at(-1)!.foregroundName = 'npm';
        return CLOSE;
      });
      answers.push(async () => CANCEL);
      expect(await bridge.invoke('app.closeWorkspace', { workspace: 'main' })).toEqual({ closed: false });
      expect(asked).toEqual([
        { message: 'Close workspace "main"?', detail: '"claude" is still running in session "agent".', buttons },
        { message: 'Close workspace "main"?', detail: 'Programs are still running in 2 sessions: "agent" (claude), "build" (npm).', buttons },
      ]);
      expect(core.model.getWorkspace(ws.id)).toBeDefined();

      // A named program that ended meanwhile, or the same programs again, ask no more: closed.
      answers.push(async () => {
        backend.spawned.at(-1)!.foregroundName = null;
        return CLOSE;
      });
      expect(await bridge.invoke('app.closeWorkspace', { workspace: 'main' })).toEqual({ closed: true });
      expect(asked).toHaveLength(3);
      expect(core.model.getWorkspace(ws.id)).toBeUndefined();
    });

    it('takes the question away when an agent closes the target, and counts that as closed', async () => {
      const { asked, confirmClose } = asker('pending');
      const { core, backend, bridge, session, pty } = await setup({ confirmClose });
      pty.foregroundName = 'claude';
      const dispatch = vi.spyOn(core, 'dispatch');
      const closing = bridge.invoke('app.closeSession', { session: session.id });
      await vi.waitFor(() => expect(asked).toHaveLength(1));
      await core.dispatch('session.close', { session: session.id }); // the agent
      expect(asked[0]!.signal.aborted).toBe(true);
      expect(await closing).toEqual({ closed: true });
      expect(dispatch).toHaveBeenCalledTimes(1); // the agent's close only

      // A workspace: its own close by an agent takes its question away.
      const ws = (await core.dispatch('workspace.create', { name: 'main' })) as Workspace;
      await core.dispatch('session.create', { workspace: ws.id });
      backend.spawned.at(-1)!.foregroundName = 'npm';
      const closingWs = bridge.invoke('app.closeWorkspace', { workspace: ws.id });
      await vi.waitFor(() => expect(asked).toHaveLength(2));
      await core.dispatch('workspace.close', { workspace: ws.id });
      expect(await closingWs).toEqual({ closed: true });
    });

    it('counts a session that vanished during the check or the close as closed', async () => {
      const { asked, confirmClose } = asker(CLOSE);
      const { core, bridge, session, pty } = await setup({ confirmClose });
      pty.foregroundName = 'claude';
      // Closed by an agent while the programs were being checked: no question.
      const check = core.runningPrograms.bind(core);
      vi.spyOn(core, 'runningPrograms').mockImplementationOnce(async (sessionIds) => {
        const running = await check(sessionIds);
        await core.dispatch('session.close', { session: session.id });
        return running;
      });
      expect(await bridge.invoke('app.closeSession', { session: session.id })).toEqual({ closed: true });
      expect(asked).toEqual([]);

      // The close itself finds nothing: closed.
      const other = (await core.dispatch('session.create', { workspace: 'default' })) as Session;
      vi.spyOn(core.model, 'closeSession').mockImplementationOnce(() => {
        throw new MindalError('not_found', 'gone');
      });
      expect(await bridge.invoke('app.closeSession', { session: other.id })).toEqual({ closed: true });
      // Other errors still fail the request; an unknown session is not found, as before.
      vi.spyOn(core.model, 'closeSession').mockImplementationOnce(() => {
        throw new MindalError('internal', 'broken');
      });
      await expect(bridge.invoke('app.closeSession', { session: other.id })).rejects.toMatchObject({ code: 'internal' });
      await expect(bridge.invoke('app.closeSession', { session: 's_none' })).rejects.toMatchObject({ code: 'not_found' });
      await expect(bridge.invoke('app.closeWorkspace', { workspace: 'nope' })).rejects.toMatchObject({ code: 'not_found' });
    });

    it('refuses another close while a question is open', async () => {
      const { asked, confirmClose } = asker('pending');
      const { core, backend, bridge, session, pty } = await setup({ confirmClose });
      pty.foregroundName = 'claude';
      const other = (await core.dispatch('session.create', { workspace: 'default' })) as Session;
      backend.spawned.at(-1)!.foregroundName = 'npm';
      const first = bridge.invoke('app.closeSession', { session: session.id });
      await vi.waitFor(() => expect(asked).toHaveLength(1));
      expect(await bridge.invoke('app.closeSession', { session: other.id })).toEqual({ closed: false });
      expect(await bridge.invoke('app.closeWorkspace', { workspace: 'default' })).toEqual({ closed: false });
      expect(asked).toHaveLength(1);
      // An idle session still closes at once.
      const idle = (await core.dispatch('session.create', { workspace: 'default' })) as Session;
      expect(await bridge.invoke('app.closeSession', { session: idle.id })).toEqual({ closed: true });

      // The window goes away: the question too, nothing closes.
      bridge.dispose();
      expect(asked[0]!.signal.aborted).toBe(true);
      expect(await first).toEqual({ closed: false });
      expect(core.model.getSession(session.id)).toBeDefined();
    });

    describe('a session with helpers', () => {
      const helperButtons = ['Close All', 'Close Only This Session', 'Cancel'];
      const CLOSE_ALL = 0;
      const CLOSE_ONLY = 1;
      const CANCEL_HELPERS = 2;

      it('asks also when nothing runs; Cancel keeps all of them', async () => {
        const { asked, confirmClose } = asker(CANCEL_HELPERS);
        const { core, bridge, lead, child, grand, other } = await tree({ confirmClose });
        expect(await bridge.invoke('app.closeSession', { session: lead.id })).toEqual({ closed: false });
        expect(asked.map((a) => a.question)).toEqual([
          {
            message: 'Close session "lead"?',
            detail: 'This session has 2 helper sessions. Close them too?',
            buttons: helperButtons,
          },
        ]);
        expect(ids(core)).toEqual([lead.id, child.id, grand.id, other.id]);

        // One helper: worded for one.
        expect(await bridge.invoke('app.closeSession', { session: child.id })).toEqual({ closed: false });
        expect(asked[1]!.question.detail).toBe('This session has 1 helper session. Close it too?');
        expect(ids(core)).toEqual([lead.id, child.id, grand.id, other.id]);
      });

      it('Close Only This Session closes the session alone: its children move up', async () => {
        const { asked, confirmClose } = asker(CLOSE_ONLY);
        const { core, bridge, lead, child, grand, other } = await tree({ confirmClose });
        expect(await bridge.invoke('app.closeSession', { session: lead.id })).toEqual({ closed: true });
        expect(asked).toHaveLength(1);
        expect(ids(core)).toEqual([child.id, grand.id, other.id]);
        expect(core.model.getSession(child.id)!.parent).toBeNull();
        expect(core.model.getSession(grand.id)!.parent).toBe(child.id);
      });

      it('Close All closes the whole subtree, nothing outside it', async () => {
        const { asked, confirmClose } = asker(CLOSE_ALL);
        const { core, bridge, lead, child, grand, other } = await tree({ confirmClose });
        const close = vi.spyOn(core.model, 'closeSession');
        expect(await bridge.invoke('app.closeSession', { session: lead.id })).toEqual({ closed: true });
        expect(asked).toHaveLength(1);
        expect(close).toHaveBeenCalledWith({ session: lead.id, withHelpers: true }, 'window');
        expect(ids(core)).toEqual([other.id]);
        for (const id of [lead.id, child.id, grand.id]) expect(core.model.getSession(id)).toBeUndefined();
      });

      it('names the programs that run in the session and its helpers', async () => {
        const { asked, confirmClose } = asker(CANCEL_HELPERS);
        const { core, backend, bridge, lead, other } = await tree({ confirmClose });
        // Spawned in order: lead, child, grand, other.
        backend.spawned[0]!.foregroundName = 'claude';
        backend.spawned[2]!.foregroundName = 'npm';
        backend.spawned[3]!.foregroundName = 'vim'; // outside the subtree: not named
        expect(await bridge.invoke('app.closeSession', { session: lead.id })).toEqual({ closed: false });
        expect(asked[0]!.question.detail).toBe(
          'This session has 2 helper sessions. Close them too?\n\n' +
            'Programs are still running in 2 sessions: "lead" (claude), "grand" (npm).',
        );
        backend.spawned[0]!.foregroundName = null;
        expect(await bridge.invoke('app.closeSession', { session: lead.id })).toEqual({ closed: false });
        expect(asked[1]!.question.detail).toBe(
          'This session has 2 helper sessions. Close them too?\n\n"npm" is still running in session "grand".',
        );
        expect(core.model.getSession(other.id)).toBeDefined();
      });

      it('a session without helpers closes as before: a child without children of its own too', async () => {
        const { asked, confirmClose } = asker('pending');
        const { core, backend, bridge, lead, child, grand, other } = await tree({ confirmClose });
        expect(await bridge.invoke('app.closeSession', { session: grand.id })).toEqual({ closed: true });
        expect(await bridge.invoke('app.closeSession', { session: other.id })).toEqual({ closed: true });
        expect(asked).toEqual([]);
        expect(ids(core)).toEqual([lead.id, child.id]);
        // A program runs in it: the Close / Cancel question.
        backend.spawned[1]!.foregroundName = 'claude';
        const closing = bridge.invoke('app.closeSession', { session: child.id });
        await vi.waitFor(() => expect(asked).toHaveLength(1));
        expect(asked[0]!.question).toEqual({ message: 'Close session "child"?', detail: '"claude" is still running.', buttons });
        bridge.dispose();
        expect(await closing).toEqual({ closed: false });
      });

      it("an agent's close takes the question away; another close meanwhile is refused", async () => {
        const { asked, confirmClose } = asker('pending');
        const { core, bridge, lead, child, grand, other } = await tree({ confirmClose });
        const closing = bridge.invoke('app.closeSession', { session: lead.id });
        await vi.waitFor(() => expect(asked).toHaveLength(1));
        // One question at a time: the second close (of a helper itself with a helper) is refused.
        expect(await bridge.invoke('app.closeSession', { session: child.id })).toEqual({ closed: false });
        expect(asked).toHaveLength(1);
        // A helper closed by an agent leaves the question open.
        await core.dispatch('session.close', { session: grand.id });
        expect(asked[0]!.signal.aborted).toBe(false);
        // The session itself closed by an agent: the question goes, and counts as closed.
        await core.dispatch('session.close', { session: lead.id });
        expect(asked[0]!.signal.aborted).toBe(true);
        expect(await closing).toEqual({ closed: true });
        expect(ids(core)).toEqual([child.id, other.id]);
      });

      it('helpers closed while the programs are checked: the plain close, no helpers question', async () => {
        const { asked, confirmClose } = asker(CANCEL);
        const { core, backend, bridge, lead, child, other } = await tree({ confirmClose });
        /** The next program check closes `helper` with its own helpers, as an agent would. */
        const closeDuringCheck = (helper: string): void => {
          const check = core.runningPrograms.bind(core);
          vi.spyOn(core, 'runningPrograms').mockImplementationOnce(async (sessionIds) => {
            const running = await check(sessionIds);
            await core.dispatch('session.close', { session: helper, withHelpers: true });
            return running;
          });
        };
        // A program runs in the session: the Close / Cancel question; Cancel keeps it.
        backend.spawned[0]!.foregroundName = 'claude';
        closeDuringCheck(child.id);
        expect(await bridge.invoke('app.closeSession', { session: lead.id })).toEqual({ closed: false });
        expect(asked.map((a) => a.question)).toEqual([
          { message: 'Close session "lead"?', detail: '"claude" is still running.', buttons },
        ]);
        expect(ids(core)).toEqual([lead.id, other.id]);

        // Nothing runs: it closes without asking.
        const second = core.model.createSession({ workspace: lead.workspace, parent: lead.id, name: 'child' });
        backend.spawned[0]!.foregroundName = null;
        closeDuringCheck(second.id);
        expect(await bridge.invoke('app.closeSession', { session: lead.id })).toEqual({ closed: true });
        expect(asked).toHaveLength(1);
        expect(ids(core)).toEqual([other.id]);
      });

      it('closes the subtree as it is when the user answers', async () => {
        let added: Session | undefined;
        const confirmClose = vi.fn(async () => {
          // An agent adds a helper under the grandchild meanwhile.
          added = core.model.createSession({ workspace: lead.workspace, parent: grand.id, name: 'late' });
          return CLOSE_ALL;
        });
        const { core, bridge, lead, grand, other } = await tree({ confirmClose });
        expect(await bridge.invoke('app.closeSession', { session: lead.id })).toEqual({ closed: true });
        expect(added).toBeDefined();
        expect(ids(core)).toEqual([other.id]);
      });

      it('without a confirmation, closes the whole subtree (the default button)', async () => {
        const { core, bridge, lead, other } = await tree();
        expect(await bridge.invoke('app.closeSession', { session: lead.id })).toEqual({ closed: true });
        expect(ids(core)).toEqual([other.id]);
      });

      it('an answer outside the buttons keeps everything', async () => {
        const confirmClose = vi.fn(async () => 7);
        const { core, bridge, lead } = await tree({ confirmClose });
        expect(await bridge.invoke('app.closeSession', { session: lead.id })).toEqual({ closed: false });
        expect(ids(core)).toHaveLength(4);
      });
    });

    it('closes without asking when there is no confirmation, and through the agent methods', async () => {
      const { asked, confirmClose } = asker(CANCEL);
      const { core, backend, bridge, pty } = await setup({ confirmClose });
      pty.foregroundName = 'claude';
      // `session.close` / `workspace.close` (the agent API's methods) never ask.
      const ws = (await core.dispatch('workspace.create', { name: 'main' })) as Workspace;
      await core.dispatch('session.create', { workspace: ws.id });
      backend.spawned.at(-1)!.foregroundName = 'npm';
      await bridge.invoke('session.close', { session: core.model.listSessions()[0]!.id });
      await bridge.invoke('workspace.close', { workspace: ws.id });
      expect(asked).toEqual([]);
      expect(ids(core)).toEqual([]);

      const plain = await setup();
      plain.pty.foregroundName = 'claude';
      expect(await plain.bridge.invoke('app.closeSession', { session: plain.session.id })).toEqual({ closed: true });
      expect(ids(plain.core)).toEqual([]);
    });

    describe('reopening', () => {
      const byOf = (core: Core, id: string) => core.model.closedEntry({ session: id }).by;

      it('records every close of the window as a window close, the agent methods as agent closes', async () => {
        // Close (no question), Close Only This Session, Close All.
        const plain = await setup({ confirmClose: asker(CLOSE).confirmClose });
        await plain.bridge.invoke('app.closeSession', { session: plain.session.id });
        expect(byOf(plain.core, plain.session.id)).toBe('window');

        for (const [answer, closed] of [
          [1, ['lead']],
          [0, ['lead', 'child', 'grand']],
        ] as const) {
          const { core, bridge, lead, child, grand } = await tree({ confirmClose: asker(answer).confirmClose });
          await bridge.invoke('app.closeSession', { session: lead.id });
          const entry = core.model.closedEntry({ session: lead.id });
          expect(entry.by).toBe('window');
          const names = new Map([lead, child, grand].map((s) => [s.id, s.name]));
          expect(entry.sessions.map((s) => names.get(s.id))).toEqual(closed);
        }

        // The agent API's method, also when it is sent through the window's bridge and says `window`.
        const agent = await setup();
        const other = (await agent.core.dispatch('session.create', { workspace: 'default' })) as Session;
        await agent.bridge.invoke('session.close', { session: agent.session.id });
        await agent.bridge.invoke('session.close', { session: other.id, by: 'window' });
        expect(byOf(agent.core, agent.session.id)).toBe('agent');
        expect(byOf(agent.core, other.id)).toBe('agent');
      });

      it('app.reopenSession brings back the newest window close, never an agent close; null without one', async () => {
        const { core, bridge, session, events } = await setup();
        expect(await bridge.invoke('app.reopenSession', undefined)).toBeNull();

        const agentClosed = (await core.dispatch('session.create', { workspace: 'default', name: 'agent-closed' })) as Session;
        await core.dispatch('session.close', { session: agentClosed.id });
        // Only an agent's close: nothing for the window.
        expect(await bridge.invoke('app.reopenSession', undefined)).toBeNull();

        await bridge.invoke('app.closeSession', { session: session.id });
        const later = (await core.dispatch('session.create', { workspace: 'default', name: 'later' })) as Session;
        await core.dispatch('session.close', { session: later.id }); // an agent's close after the window's
        events.length = 0;
        const reopened = (await bridge.invoke('app.reopenSession', undefined)) as Session;
        expect(reopened).toMatchObject({ id: session.id, name: session.name, workspace: session.workspace });
        expect(core.model.getSession(session.id)).toBeDefined();
        expect(core.model.getSession(agentClosed.id)).toBeUndefined();
        expect(core.model.getSession(later.id)).toBeUndefined();
        // The window hears of it as of any new session.
        expect(events.map((e) => e.event)).toEqual(['session.created', 'workspace.updated']);

        // Nothing of the window's left: null again; the agent's closes stay listed.
        expect(await bridge.invoke('app.reopenSession', undefined)).toBeNull();
        expect(byOf(core, later.id)).toBe('agent');

        // Closed and reopened again under the same ID.
        await bridge.invoke('app.closeSession', { session: session.id });
        expect(((await bridge.invoke('app.reopenSession', undefined)) as Session).id).toBe(session.id);
      });

      it('app.reopenSession fails with other errors', async () => {
        const { core, bridge, session } = await setup();
        await bridge.invoke('app.closeSession', { session: session.id });
        vi.spyOn(core, 'dispatch').mockRejectedValueOnce(new MindalError('internal', 'broken'));
        await expect(bridge.invoke('app.reopenSession', undefined)).rejects.toMatchObject({ code: 'internal' });
      });
    });
  });

  describe('the settings window', () => {
    it('serves the file, the settings in use, their problems by setting and the theme files', async () => {
      const { bridge, core } = await setup();
      mkdirSync(join(core.dataDir, 'themes'));
      for (const file of ['solar.json', 'Night.json', 'light.json', 'bad name.json', 'notes.txt']) writeFileSync(join(core.dataDir, 'themes', file), '{}');
      const shown = (await bridge.invoke('app.settings', undefined)) as SettingsPageState;
      expect(shown).toEqual({
        path: join(core.dataDir, 'settings.yaml'),
        state: core.model.getSettings(),
        problems: [],
        themes: ['Night', 'solar'],
      });

      const broken = parseSettings('bar:\n  color: red\nextra: 1\n');
      core.model.setSettings(broken);
      const problems = ((await bridge.invoke('app.settings', undefined)) as SettingsPageState).problems;
      expect(problems).toEqual([
        { key: 'bar.color', text: expect.stringMatching(/^settings\.yaml: bar\.color must be /) },
        { key: null, text: expect.stringContaining('extra') },
      ]);
    });

    it('writes a setting as `mindal settings set` does, and the Model follows the file', async () => {
      const { bridge, core, events } = await setup();
      const path = join(core.dataDir, 'settings.yaml');
      expect(await bridge.invoke('app.setSetting', { key: 'bar.height', value: '30' })).toEqual({ ok: true });
      const text = readFileSync(path, 'utf8');
      expect(text).toBe(DEFAULT_SETTINGS_TEXT.replace(/^(  height: )28\b/m, '$130'));
      await vi.waitFor(() => expect(events.filter((e) => e.event === 'settings.changed').at(-1)?.data.values.bar.height).toBe(30), { timeout: 5000 });
      expect(((await bridge.invoke('app.settings', undefined)) as SettingsPageState).state.values.bar.height).toBe(30);
    });

    it('refuses a wrong key or value, and a file that does not parse, without touching the file', async () => {
      const { bridge, core } = await setup();
      const path = join(core.dataDir, 'settings.yaml');
      const before = readFileSync(path, 'utf8');
      await expect(bridge.invoke('app.setSetting', { key: 'bar.height', value: '99' })).rejects.toMatchObject({ code: 'invalid_params', message: expect.stringMatching(/bar\.height/) });
      await expect(bridge.invoke('app.setSetting', { key: 'bar.nope', value: '1' })).rejects.toMatchObject({ code: 'invalid_params' });
      await expect(bridge.invoke('app.setSetting', { key: 'bar.height', value: 30 })).rejects.toMatchObject({ code: 'invalid_params' });
      await expect(bridge.invoke('app.setSetting', { value: '30' })).rejects.toMatchObject({ code: 'invalid_params' });
      expect(readFileSync(path, 'utf8')).toBe(before);
      writeFileSync(path, 'bar: [unclosed\n');
      await expect(bridge.invoke('app.setSetting', { key: 'bar.height', value: '30' })).rejects.toMatchObject({ code: 'invalid_params' });
      expect(readFileSync(path, 'utf8')).toBe('bar: [unclosed\n');
    });

    it('opens settings.yaml, written first when missing', async () => {
      const opened: string[] = [];
      const shownInFolder: string[] = [];
      const { bridge, core } = await setup({ openPath: (path) => (opened.push(path), ''), showItemInFolder: (path) => void shownInFolder.push(path) });
      const path = join(core.dataDir, 'settings.yaml');
      rmSync(path);
      expect(await bridge.invoke('app.openSettingsFile', undefined)).toEqual({ ok: true });
      expect(opened).toEqual([path]);
      expect(readFileSync(path, 'utf8')).toBe(DEFAULT_SETTINGS_TEXT);
      expect(shownInFolder).toEqual([]);
    });

    it('shows settings.yaml in its folder when no app opens it, and says why', async () => {
      const shownInFolder: string[] = [];
      const { bridge, core } = await setup({
        openPath: async () => 'No application knows how to open the file',
        showItemInFolder: (path) => void shownInFolder.push(path),
      });
      await expect(bridge.invoke('app.openSettingsFile', undefined)).rejects.toMatchObject({
        code: 'internal',
        message: expect.stringContaining('No application knows how to open the file'),
      });
      expect(shownInFolder).toEqual([join(core.dataDir, 'settings.yaml')]);
    });

    it('opens the settings window', async () => {
      let opened = 0;
      const { bridge } = await setup({ openSettings: () => void opened++ });
      expect(await bridge.invoke('app.openSettings', undefined)).toEqual({ ok: true });
      expect(opened).toBe(1);
      await expect((await setup()).bridge.invoke('app.openSettings', undefined)).rejects.toMatchObject({ code: 'internal' });
    });
  });

  it('stops after dispose', async () => {
    const { core, bridge, events } = await setup();
    bridge.dispose();
    await expect(bridge.invoke('app.state', undefined)).rejects.toMatchObject({ code: 'internal' });
    // Model events no longer reach the window.
    await core.dispatch('session.create', { workspace: 'default' });
    expect(events).toEqual([]);
  });
});

describe('workspaceNameFor', () => {
  it('is the folder basename, the path for a root, and never an ID-like name', () => {
    expect(workspaceNameFor('/Users/me/projects/app')).toBe('app');
    expect(workspaceNameFor('/Users/me/projects/app/')).toBe('app');
    expect(workspaceNameFor('/')).toBe('/');
    expect(workspaceNameFor('/tmp/s_ab12')).toBe('s_ab12 folder');
  });

  it('replaces line breaks and tabs with spaces and never returns a blank name', () => {
    expect(workspaceNameFor('/tmp/two\nlines')).toBe('two lines');
    expect(workspaceNameFor('/tmp/a\tb\r')).toBe('a b');
    expect(workspaceNameFor('/tmp/\n\t')).toBe('folder');
    expect(workspaceNameFor('/tmp/a\x1b[31mb\x9b')).toBe('a [31mb');
  });
});
