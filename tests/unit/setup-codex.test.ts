// `mindal setup codex` into temp Codex homes: the hooks merge (positions kept), idempotence, the
// backup, the symlink, config.toml left alone and the errors. Never the real ~/.codex.
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { hookCommand, SettingsError } from '../../src/cli/setup-claude';
import { CODEX_HOOKS, codexHome, hasInlineHooks, mergeCodexHooks, setupCodex } from '../../src/cli/setup-codex';

const root = mkdtempSync(join(tmpdir(), 'mindal-setup-codex-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

let counter = 0;
/** A fresh Codex home and the env pointing at it (and at a data folder for the shim). */
function fresh(): { dir: string; env: Record<string, string> } {
  const dir = join(root, `codex-${++counter}`);
  return { dir, env: { CODEX_HOME: dir, MINDAL_DATA_DIR: join(root, 'data'), HOME: join(root, 'home') } };
}

interface Handler {
  type: string;
  command: string;
  timeout?: number;
}
interface Group {
  matcher?: string;
  hooks: Handler[];
}
type HooksFile = Record<string, unknown> & { hooks: Record<string, Group[]> };

function readHooks(dir: string): HooksFile {
  return JSON.parse(readFileSync(join(dir, 'hooks.json'), 'utf8'));
}

const SHIM = '/data/bin/mindal';
/** A shim path as `shimPath` gives it on this machine: forward slashes on Windows. */
const hostShim = (path: string): string => (process.platform === 'win32' ? path.replace(/\\/g, '/') : path);
const EVENTS = ['UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PermissionRequest', 'Stop', 'Interrupt', 'SessionEnd'];
const mindal = (state: Parameters<typeof hookCommand>[1], timeout = 10, shim = SHIM): Handler => ({ type: 'command', command: hookCommand(shim, state), timeout });

describe('codexHome', () => {
  it('uses CODEX_HOME (resolved against cwd) or <home>/.codex', () => {
    expect(codexHome({ CODEX_HOME: 'codex' }, '/work')).toBe(resolve('/work', 'codex'));
    expect(codexHome({ CODEX_HOME: '/abs/codex', HOME: '/home/u' }, '/work')).toBe(resolve('/abs/codex'));
    expect(codexHome({ HOME: '/home/u', USERPROFILE: '/profile' }, '/work', 'linux')).toBe(join('/home/u', '.codex'));
    expect(codexHome({ HOME: '/home/u', USERPROFILE: '/profile' }, '/work', 'darwin')).toBe(join('/home/u', '.codex'));
    expect(codexHome({ HOME: '/home/u', USERPROFILE: '/profile' }, '/work', 'win32')).toBe(join('/profile', '.codex'));
  });
});

describe('mergeCodexHooks', () => {
  it('adds the seven handlers with the mapping and timeouts to an empty file', () => {
    const { file, review } = mergeCodexHooks({}, SHIM);
    const merged = file as HooksFile;
    expect(Object.keys(merged.hooks)).toEqual(EVENTS);
    expect(review).toBe(7);
    expect(merged.hooks).toEqual({
      UserPromptSubmit: [{ hooks: [mindal('working')] }],
      PreToolUse: [{ hooks: [mindal('working')] }],
      PostToolUse: [{ hooks: [mindal('working')] }],
      PermissionRequest: [{ hooks: [mindal('blocked')] }],
      Stop: [{ hooks: [mindal('done')] }],
      Interrupt: [{ hooks: [mindal('idle', 3)] }],
      SessionEnd: [{ hooks: [mindal('idle')] }],
    });
    expect(CODEX_HOOKS.map((h) => h.event)).toEqual(EVENTS);
    // A second merge changes nothing.
    expect(mergeCodexHooks(merged, SHIM)).toEqual({ file: merged, review: 0 });
  });

  it("keeps other keys and the user's own handlers at their positions, and appends Mindal's last", () => {
    const own = { type: 'command', command: '/usr/local/bin/log-hook stop', timeout: 5 };
    const guard = { matcher: 'Bash', hooks: [{ type: 'command', command: 'check-bash' }] };
    const input = {
      version: 1,
      extra: { a: [1, 2] },
      hooks: {
        Stop: [{ hooks: [own] }, { matcher: 'x', hooks: [{ type: 'command', command: 'say done' }, own] }],
        PreToolUse: [guard],
        SessionStart: [{ hooks: [{ type: 'command', command: 'start-hook' }] }],
        Custom: 'whatever',
      },
    };
    const before = JSON.stringify(input);
    const merged = mergeCodexHooks(input, SHIM).file as HooksFile;
    expect(JSON.stringify(input)).toBe(before); // the input is not changed
    expect(merged.version).toBe(1);
    expect(merged.extra).toEqual({ a: [1, 2] });
    expect(merged.hooks.Stop).toEqual([...input.hooks.Stop, { hooks: [mindal('done')] }]);
    expect(merged.hooks.PreToolUse).toEqual([guard, { hooks: [mindal('working')] }]);
    expect(merged.hooks.SessionStart).toEqual(input.hooks.SessionStart);
    expect(merged.hooks.Custom).toBe('whatever');
    expect(Object.keys(merged.hooks).slice(0, 4)).toEqual(['Stop', 'PreToolUse', 'SessionStart', 'Custom']);
  });

  it("rewrites another shim's or a wrong state's handler and its duplicates in place, moving nothing", () => {
    const own = { type: 'command', command: 'say done' };
    const input = {
      hooks: {
        Stop: [
          { hooks: [own, { type: 'command', command: hookCommand('/old/bin/mindal', 'done'), timeout: 10, statusMessage: 'Mindal' }] },
          { hooks: [{ type: 'command', command: hookCommand(SHIM, 'done'), timeout: 10 }] },
          { hooks: [own, { type: 'command', command: hookCommand(SHIM, 'done') }, own] },
          { matcher: 'm', hooks: [own] },
        ],
        PermissionRequest: [{ matcher: 'Bash', hooks: [own, { type: 'command', command: hookCommand(SHIM, 'working'), timeout: 10 }] }],
        Interrupt: [{ hooks: [mindal('idle', 10)] }],
      },
    };
    const { file, review } = mergeCodexHooks(input, SHIM);
    const merged = file as HooksFile;
    // Every Mindal handler keeps its group and index (and its other fields), duplicates too, so
    // every group and the user's handlers stay at their indexes.
    expect(merged.hooks.Stop).toEqual([
      { hooks: [own, { ...mindal('done'), statusMessage: 'Mindal' }] },
      { hooks: [mindal('done')] },
      { hooks: [own, mindal('done'), own] },
      { matcher: 'm', hooks: [own] },
    ]);
    expect(merged.hooks.PermissionRequest).toEqual([{ matcher: 'Bash', hooks: [own, mindal('blocked')] }]);
    expect(merged.hooks.Interrupt).toEqual([{ hooks: [mindal('idle', 3)] }]);
    // Rewritten: two Stop handlers, PermissionRequest and Interrupt; four events added.
    expect(review).toBe(8);
    expect(mergeCodexHooks(merged, SHIM)).toEqual({ file: merged, review: 0 });
  });

  it('counts every Mindal handler Codex has to trust again', () => {
    const merged = mergeCodexHooks({}, SHIM).file as HooksFile;
    const moved = mergeCodexHooks(merged, '/new/bin/mindal');
    expect(moved.review).toBe(7);
    const partial = { hooks: { ...merged.hooks, Stop: [{ hooks: [mindal('done'), mindal('done')] }] } };
    expect(mergeCodexHooks(partial, SHIM)).toEqual({ file: partial, review: 0 });
    const both = mergeCodexHooks(partial, '/new/bin/mindal');
    expect(both.review).toBe(8);
    expect((both.file as HooksFile).hooks.Stop).toEqual([{ hooks: [mindal('done', 10, '/new/bin/mindal'), mindal('done', 10, '/new/bin/mindal')] }]);
  });

  it('leaves Mindal handlers in events it does not install alone', () => {
    const stray = { hooks: [mindal('working')] };
    const merged = mergeCodexHooks({ hooks: { SessionStart: [stray], PreCompact: [stray] } }, SHIM).file as HooksFile;
    expect(merged.hooks.SessionStart).toEqual([stray]);
    expect(merged.hooks.PreCompact).toEqual([stray]);
  });

  it('rejects shapes it cannot merge', () => {
    expect(() => mergeCodexHooks({ hooks: [] }, SHIM)).toThrow(SettingsError);
    expect(() => mergeCodexHooks({ hooks: 'x' }, SHIM)).toThrow(SettingsError);
    expect(() => mergeCodexHooks({ hooks: { Stop: {} } }, SHIM)).toThrow(/"hooks\.Stop" in hooks\.json is not a list/);
  });
});

describe('hasInlineHooks', () => {
  const trust = '[hooks.state."/h/hooks.json:stop:0:0"]\ntrusted_hash = "sha256:1"\n';
  it.each([
    ['an array of tables', '[[hooks.Stop]]\n[[hooks.Stop.hooks]]\ncommand = "x"\n'],
    ['an array of tables, quoted and spaced', '  [[ hooks . "Stop" ]]\n'],
    ['an event key of a [hooks] table', 'model = "m"\n[hooks]\nStop = [{ hooks = [{ type = "command", command = "x" }] }]\n'],
    ['a quoted event key of a [hooks] table', '[hooks]\nstate = {}\n"PreToolUse" = []\n'],
    ['a top-level dotted key', 'model = "m"\nhooks.Stop = [{ hooks = [] }]\n'],
    ['a quoted top-level dotted key', 'hooks."Stop" = []\n'],
    ['after the trust tables', `${trust}[[hooks.Stop]]\n`],
    ['a top-level inline table', 'hooks = { Stop = [{ hooks = [{ type = "command", command = "x" }] }] }\n'],
    ['a top-level inline table after its trust', 'hooks = { state = { "/h:stop:0:0" = { trusted_hash = "x" } }, "PreToolUse" = [] }\n'],
  ])('finds %s', (_name, toml) => {
    expect(hasInlineHooks(toml)).toBe(true);
  });

  it.each([
    ['nothing', ''],
    ['the trust tables alone', `notify = ["x"]\n${trust}[hooks.state]\n`],
    ['state in a [hooks] table', '[hooks]\nstate = {}\nstate."/h:stop:0:0" = { trusted_hash = "x" }\n'],
    ['a top-level dotted state key', 'hooks.state."/h:stop:0:0".trusted_hash = "x"\n'],
    ['an event key in another table', '[hooks]\n[profiles.a]\nStop = 1\n[tui]\nhooks.Stop = 1\n'],
    ['comments', '# [[hooks.Stop]]\n# hooks.Stop = []\n'],
    ['a lowercase key in a [hooks] table', '[hooks]\nenabled = true\n'],
    ['a lowercase top-level dotted key', 'hooks.enabled = true\n'],
    ['a top-level inline table with the trust alone', 'hooks = { state = { "/h:stop:0:0" = { trusted_hash = "x" } } }\n'],
  ])('ignores %s', (_name, toml) => {
    expect(hasInlineHooks(toml)).toBe(false);
  });
});

describe('setupCodex', () => {
  it('creates the folder and hooks.json with the seven handlers, and a second run changes nothing', async () => {
    const { dir, env } = fresh();
    const first = await setupCodex({ env, cwd: root });
    const shim = hostShim(join(root, 'data', 'bin', 'mindal'));
    expect(first).toMatchObject({ installed: true, changed: true, codexHome: dir, shim, hooks: { path: join(dir, 'hooks.json'), changed: true, backup: null }, inlineHooks: false });
    const file = readHooks(dir);
    expect(Object.keys(file)).toEqual(['hooks']);
    expect(Object.keys(file.hooks)).toEqual(EVENTS);
    const handlers = Object.values(file.hooks).flatMap((groups) => groups.flatMap((g) => g.hooks));
    expect(handlers).toHaveLength(7);
    expect(file.hooks.Interrupt).toEqual([{ hooks: [mindal('idle', 3, shim)] }]);
    expect(file.hooks.PermissionRequest).toEqual([{ hooks: [mindal('blocked', 10, shim)] }]);
    if (process.platform !== 'win32') expect(statSync(join(dir, 'hooks.json')).mode & 0o777).toBe(0o600);
    expect(first.message).toContain(`Installed Mindal's status hooks into Codex (${dir})`);
    expect(first.message).toContain('open /hooks');
    expect(first.message).toContain("trust Mindal's 7 hooks (they are among those Codex lists as needing review).");
    expect(first.message).toContain(`Note: ${shim} does not exist yet`);
    expect(first.message).not.toContain('config.toml');
    expect(readdirSync(dir)).toEqual(['hooks.json']);

    const before = readFileSync(join(dir, 'hooks.json'), 'utf8');
    const second = await setupCodex({ env, cwd: root });
    expect(second).toMatchObject({ changed: false, hooks: { changed: false, backup: null } });
    expect(second.message).toContain('already in Codex');
    expect(second.message).toContain('open /hooks in Codex');
    expect(readFileSync(join(dir, 'hooks.json'), 'utf8')).toBe(before);
  });

  it('keeps the existing hooks, backs the original up once and never overwrites the backup', async () => {
    const { dir, env } = fresh();
    mkdirSync(dir, { recursive: true });
    const original = { other: true, hooks: { Stop: [{ hooks: [{ type: 'command', command: 'afplay done.aiff' }] }] } };
    const originalText = `${JSON.stringify(original, null, 4)}\n`;
    writeFileSync(join(dir, 'hooks.json'), originalText, { mode: 0o644 });
    const result = await setupCodex({ env, cwd: root });
    expect(result.hooks.backup).toBe(join(dir, 'hooks.json.mindal-backup'));
    expect(result.message).toContain(`the previous hooks were copied to ${result.hooks.backup}`);
    expect(readFileSync(result.hooks.backup!, 'utf8')).toBe(originalText);
    const file = readHooks(dir);
    expect(file.other).toBe(true);
    expect(file.hooks.Stop).toEqual([original.hooks.Stop[0], { hooks: [mindal('done', 10, result.shim)] }]);
    if (process.platform !== 'win32') expect(statSync(join(dir, 'hooks.json')).mode & 0o777).toBe(0o644);

    // Another shim: rewritten in place, the first backup stays.
    const moved = await setupCodex({ env: { ...env, MINDAL_DATA_DIR: join(root, 'data2') }, cwd: root });
    expect(moved.hooks).toMatchObject({ changed: true, backup: null });
    expect(moved.message).toContain("trust Mindal's 7 hooks (they are among");
    expect(readFileSync(join(dir, 'hooks.json.mindal-backup'), 'utf8')).toBe(originalText);
    const after = readHooks(dir);
    expect(after.hooks.Stop).toEqual([original.hooks.Stop[0], { hooks: [mindal('done', 10, moved.shim)] }]);
    const commands = Object.values(after.hooks).flatMap((groups) => groups.flatMap((g) => g.hooks.map((h) => h.command)));
    expect(commands.filter((c) => c.includes('data2'))).toHaveLength(7);
  });

  it('writes a symlinked hooks.json at its target and keeps the symlink', async () => {
    if (process.platform === 'win32') return;
    const { dir, env } = fresh();
    mkdirSync(dir, { recursive: true });
    const dotfiles = join(root, `dotfiles-${counter}`);
    mkdirSync(dotfiles);
    const target = join(dotfiles, 'hooks.json');
    writeFileSync(target, '{"hooks": {}}\n', { mode: 0o640 });
    symlinkSync(target, join(dir, 'hooks.json'));
    const result = await setupCodex({ env, cwd: root });
    expect(lstatSync(join(dir, 'hooks.json')).isSymbolicLink()).toBe(true);
    expect(Object.keys(JSON.parse(readFileSync(target, 'utf8')).hooks)).toEqual(EVENTS);
    expect(statSync(target).mode & 0o777).toBe(0o640);
    expect(readFileSync(result.hooks.backup!, 'utf8')).toBe('{"hooks": {}}\n');
    expect(lstatSync(result.hooks.backup!).isSymbolicLink()).toBe(false);
    expect(readdirSync(dotfiles)).toEqual(['hooks.json']);
  });

  it('refuses a file that is not a JSON object or has a wrong shape, and writes nothing', async () => {
    const { dir, env } = fresh();
    mkdirSync(dir, { recursive: true });
    const path = join(dir, 'hooks.json');
    for (const [text, error] of [
      ['{ "hooks": ', /hooks\.json is not valid JSON.*nothing was changed/],
      ['[1]', /does not hold a JSON object; nothing was changed/],
      ['"x"', /does not hold a JSON object/],
      ['{"hooks": []}', /"hooks" in hooks\.json is not an object.*nothing was changed/],
      ['{"hooks": {"Stop": 1}}', /"hooks\.Stop" in hooks\.json is not a list.*nothing was changed/],
    ] as const) {
      writeFileSync(path, text);
      await expect(setupCodex({ env, cwd: root })).rejects.toThrow(error);
      expect(readFileSync(path, 'utf8')).toBe(text);
    }
    expect(readdirSync(dir)).toEqual(['hooks.json']);
  });

  it('treats an empty hooks.json as no hooks', async () => {
    const { dir, env } = fresh();
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'hooks.json'), ' \n');
    const result = await setupCodex({ env, cwd: root });
    expect(result.changed).toBe(true);
    expect(Object.keys(readHooks(dir).hooks)).toEqual(EVENTS);
  });

  it('never changes config.toml and notes inline hook tables', async () => {
    const { dir, env } = fresh();
    mkdirSync(dir, { recursive: true });
    const config = join(dir, 'config.toml');
    const stateOnly = 'notify = ["x"]\n\n[hooks.state."/h/hooks.json:stop:0:0"]\ntrusted_hash = "sha256:1"\n';
    writeFileSync(config, stateOnly);
    const first = await setupCodex({ env, cwd: root });
    expect(first.inlineHooks).toBe(false);
    expect(first.message).not.toContain('config.toml');
    expect(readFileSync(config, 'utf8')).toBe(stateOnly);

    const inline = `${stateOnly}\n  [[hooks.Stop]]\n[[hooks.Stop.hooks]]\ntype = "command"\ncommand = "agterm"\n`;
    writeFileSync(config, inline);
    const second = await setupCodex({ env, cwd: root });
    expect(second).toMatchObject({ changed: false, inlineHooks: true });
    expect(second.message).toContain(`Note: ${config} has hooks of its own: Codex warns that it loads hooks from both files; that is harmless.`);
    expect(readFileSync(config, 'utf8')).toBe(inline);
    expect(existsSync(join(dir, 'config.toml.mindal-backup'))).toBe(false);
  });

  it('names no missing shim when it exists', async () => {
    const { env } = fresh();
    const bin = join(root, 'data-shim', 'bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'mindal'), '');
    const result = await setupCodex({ env: { ...env, MINDAL_DATA_DIR: join(root, 'data-shim') }, cwd: root });
    expect(result.message).not.toContain('does not exist yet');
  });

  it('notes that Windows is not verified, only on win32', async () => {
    const { env } = fresh();
    const note = 'Note: Codex hooks on Windows are not verified; the hooks use POSIX shell syntax.';
    const windows = await setupCodex({ env, cwd: root, platform: 'win32' });
    expect(windows.message).toContain(note);
    const again = await setupCodex({ env, cwd: root, platform: 'win32' });
    expect(again.changed).toBe(false);
    expect(again.message).toContain(note);
    const linux = await setupCodex({ env, cwd: root, platform: 'linux' });
    expect(linux.message).not.toContain('Windows');
  });
});
