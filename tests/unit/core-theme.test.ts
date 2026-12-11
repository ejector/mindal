// The terminal theme in the core: `terminal.theme` resolved when the settings are read, its theme
// file (`<data folder>/themes/<name>.json`) watched, and main's terminals answering colour queries
// from the active theme. Over a core with a fake PTY backend.
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startCore, type Core } from '../../src/core/core';
import type { Disposable, PtyBackend, PtyExit, PtyProcess, PtySpawnOptions } from '../../src/core/pty-backend';
import { DARK_THEME, LIGHT_THEME } from '../../src/core/terminal-theme';

class FakePty implements PtyProcess {
  readonly pid = 4242;
  readonly written: string[] = [];
  private dataListeners: Array<(d: string) => void> = [];
  private exitListeners: Array<(e: PtyExit) => void> = [];
  write(data: string | Buffer): void {
    this.written.push(data.toString());
  }
  resize(): void {}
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
    return null;
  }
  output(data: string): void {
    for (const l of this.dataListeners) l(data);
  }
}

const roots: string[] = [];
const cores: Core[] = [];

afterEach(async () => {
  for (const core of cores.splice(0)) await core.shutdown();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A core over a data folder that holds `settings` (and `themes/` files, by name) before it starts. */
async function setup(settings: string, themes: Record<string, string> = {}): Promise<{ core: Core; dataDir: string; ptys: FakePty[] }> {
  const root = mkdtempSync(join(tmpdir(), 'mindal-theme-'));
  roots.push(root);
  const home = join(root, 'home');
  const dataDir = join(root, 'data');
  mkdirSync(home);
  mkdirSync(dataDir);
  writeFileSync(join(dataDir, 'settings.yaml'), settings);
  if (Object.keys(themes).length > 0) mkdirSync(join(dataDir, 'themes'));
  for (const [name, text] of Object.entries(themes)) writeFileSync(join(dataDir, 'themes', name), text);
  const ptys: FakePty[] = [];
  const backend: PtyBackend = {
    spawn: (_options: PtySpawnOptions) => {
      const pty = new FakePty();
      ptys.push(pty);
      return pty;
    },
  };
  const core = await startCore({
    dataDir,
    home,
    backend,
    shellOverride: '/bin/sh',
    shellEnv: {},
    loginEnv: {},
    snapshotIntervalMs: 60_000,
    settingsDebounceMs: 20,
    host: { killGraceMs: 10 },
  });
  cores.push(core);
  return { core, dataDir, ptys };
}

/** Counts the settings.changed events from now on: the settings were read again. */
function settingsReads(core: Core): () => number {
  let reads = 0;
  core.model.subscribe((message) => {
    if (message.event === 'settings.changed') reads++;
  });
  return () => reads;
}

/** The background colour the session's terminal reports for an OSC 11 query. */
async function reportedBackground(pty: FakePty): Promise<string> {
  const before = pty.written.length;
  pty.output('\x1b]11;?\x1b\\');
  let reply: string | undefined;
  await vi.waitFor(() => {
    reply = pty.written.slice(before).find((w) => w.startsWith('\x1b]11;'));
    expect(reply).toBeDefined();
  });
  return reply!.slice('\x1b]11;'.length, -2);
}

describe('the terminal theme in the core', () => {
  it('answers colour queries from the built-in theme terminal.theme names, and from a new one at once', async () => {
    const { core, dataDir, ptys } = await setup('terminal:\n  theme: light\n');
    expect(core.settings().terminalTheme).toEqual(LIGHT_THEME);
    expect(await reportedBackground(ptys[0]!)).toBe('rgb:ffff/ffff/ffff');
    writeFileSync(join(dataDir, 'settings.yaml'), 'terminal:\n  theme: dark\n');
    await vi.waitFor(() => expect(core.settings().terminalTheme).toEqual(DARK_THEME), { timeout: 5000 });
    expect(await reportedBackground(ptys[0]!)).toBe('rgb:1e1e/1e1e/1e1e');
  });

  it('reads the theme file and follows changes to it', async () => {
    const { core, dataDir, ptys } = await setup('terminal:\n  theme: paper\n', { 'paper.json': '{"background": "#f0f0f0", "foreground": "#111"}' });
    expect(core.settings()).toMatchObject({ errors: [], terminalTheme: { background: '#f0f0f0', foreground: '#111111' } });
    expect(await reportedBackground(ptys[0]!)).toBe('rgb:f0f0/f0f0/f0f0');
    writeFileSync(join(dataDir, 'themes', 'paper.json'), '{"background": "#202020"}');
    await vi.waitFor(() => expect(core.settings().terminalTheme.background).toBe('#202020'), { timeout: 5000 });
    expect(await reportedBackground(ptys[0]!)).toBe('rgb:2020/2020/2020');
    // A broken file: dark, and the problem.
    writeFileSync(join(dataDir, 'themes', 'paper.json'), '{');
    await vi.waitFor(() => expect(core.settings().errors).toEqual([expect.stringMatching(/^themes\/paper\.json: not valid JSON/)]), { timeout: 5000 });
    expect(core.settings().terminalTheme).toEqual(DARK_THEME);
  });

  it('uses dark for a missing theme file and notices the file (and its folder) once made', async () => {
    const { core, dataDir } = await setup('terminal:\n  theme: paper\n');
    expect(core.settings()).toMatchObject({
      errors: ['themes/paper.json: not found (terminal.theme is paper); the dark theme is used'],
      terminalTheme: DARK_THEME,
    });
    const reads = settingsReads(core);
    mkdirSync(join(dataDir, 'themes'));
    // The folder is watched once the data folder's watch saw it made (the settings are read again).
    await vi.waitFor(() => expect(reads()).toBeGreaterThan(0), { timeout: 5000 });
    writeFileSync(join(dataDir, 'themes', 'paper.json'), '{"background": "#fafafa"}');
    await vi.waitFor(() => expect(core.settings()).toMatchObject({ errors: [], terminalTheme: { background: '#fafafa' } }), { timeout: 5000 });
  });

  it('follows the theme file in a themes/ folder removed and made again', async () => {
    const { core, dataDir } = await setup('terminal:\n  theme: paper\n', { 'paper.json': '{"background": "#010101"}' });
    expect(core.settings().terminalTheme.background).toBe('#010101');
    rmSync(join(dataDir, 'themes'), { recursive: true });
    await vi.waitFor(() => expect(core.settings().errors).toEqual([expect.stringMatching(/^themes\/paper\.json: not found/)]), { timeout: 5000 });
    const reads = settingsReads(core);
    mkdirSync(join(dataDir, 'themes'));
    await vi.waitFor(() => expect(reads()).toBeGreaterThan(0), { timeout: 5000 });
    writeFileSync(join(dataDir, 'themes', 'paper.json'), '{"background": "#030303"}');
    await vi.waitFor(() => expect(core.settings()).toMatchObject({ errors: [], terminalTheme: { background: '#030303' } }), { timeout: 5000 });
    writeFileSync(join(dataDir, 'themes', 'paper.json'), '{"background": "#040404"}');
    await vi.waitFor(() => expect(core.settings().terminalTheme.background).toBe('#040404'), { timeout: 5000 });
  });

  it.skipIf(process.platform === 'win32')('follows a theme file that is a symbolic link into another folder', async () => {
    const { core, dataDir } = await setup('terminal:\n  theme: dark\n', { 'other.json': '{}' });
    const dotfiles = join(dataDir, '..', 'dotfiles');
    mkdirSync(dotfiles);
    writeFileSync(join(dotfiles, 'paper.json'), '{"background": "#050505"}');
    symlinkSync(join(dotfiles, 'paper.json'), join(dataDir, 'themes', 'paper.json'));
    writeFileSync(join(dataDir, 'settings.yaml'), 'terminal:\n  theme: paper\n');
    await vi.waitFor(() => expect(core.settings().terminalTheme.background).toBe('#050505'), { timeout: 5000 });
    // An edit of the linked file (in its own folder) applies at once.
    writeFileSync(join(dotfiles, 'paper.json'), '{"background": "#060606"}');
    await vi.waitFor(() => expect(core.settings().terminalTheme.background).toBe('#060606'), { timeout: 5000 });
  });

  it('watches the theme file a changed terminal.theme names, not the one before', async () => {
    const { core, dataDir } = await setup('terminal:\n  theme: one\n', { 'one.json': '{"background": "#010101"}', 'two.json': '{"background": "#020202"}' });
    expect(core.settings().terminalTheme.background).toBe('#010101');
    writeFileSync(join(dataDir, 'settings.yaml'), 'terminal:\n  theme: two\n');
    await vi.waitFor(() => expect(core.settings().terminalTheme.background).toBe('#020202'), { timeout: 5000 });
    writeFileSync(join(dataDir, 'themes', 'two.json'), '{"background": "#222222"}');
    await vi.waitFor(() => expect(core.settings().terminalTheme.background).toBe('#222222'), { timeout: 5000 });
  });
});
