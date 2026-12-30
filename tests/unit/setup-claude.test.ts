// `mindal setup claude` into temp config folders: the skill, the hooks merge, idempotence, the
// backup and the errors. Never the real ~/.claude.
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  feedingStatusLineCommand,
  HOOKS,
  hookCommand,
  isMindalHandler,
  isMindalStatusLine,
  mergeHooks,
  mergeStatusLine,
  SettingsError,
  setupClaude,
  shimPath,
  skillFile,
  statusLineCommand,
} from '../../src/cli/setup-claude';
import { claudeConfigDir, claudeHome } from '../../src/core/config-dirs';

const root = mkdtempSync(join(tmpdir(), 'mindal-setup-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

let counter = 0;
/** A fresh config folder and the env pointing at it (and at a data folder for the shim). */
function fresh(): { dir: string; env: Record<string, string> } {
  const dir = join(root, `claude-${++counter}`);
  return { dir, env: { CLAUDE_CONFIG_DIR: dir, MINDAL_DATA_DIR: join(root, 'data'), HOME: join(root, 'home') } };
}

interface Handler {
  type: string;
  command: string;
  timeout?: number;
}
type Settings = Record<string, unknown> & { hooks: Record<string, Array<{ matcher?: string; hooks: Handler[] }>> };

function readSettings(dir: string): Settings {
  return JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8'));
}

const SHIM = '/data/bin/mindal';
/** A shim path as `shimPath` gives it on this machine: forward slashes on Windows. */
const hostShim = (path: string): string => (process.platform === 'win32' ? path.replace(/\\/g, '/') : path);

describe('hookCommand', () => {
  it('guards on MINDAL_SESSION_ID, passes --hook, is silent and always exits 0', () => {
    expect(hookCommand(SHIM, 'done')).toBe(`{ [ -z "$MINDAL_SESSION_ID" ] || '/data/bin/mindal' status set "$MINDAL_SESSION_ID" done --hook; } >/dev/null 2>&1; exit 0`);
    expect(hookCommand("/it's/mindal", 'idle')).toContain(`'/it'\\''s/mindal'`);
    expect(isMindalHandler({ type: 'command', command: hookCommand(SHIM, 'working') })).toBe(true);
    expect(isMindalHandler({ type: 'command', command: hookCommand('C:/Users/u/AppData/Roaming/Mindal/bin/mindal', 'idle') })).toBe(true);
    expect(isMindalHandler({ type: 'command', command: 'echo hi' })).toBe(false);
    // The user's own status hooks (as the skill teaches) are not Mindal's.
    expect(isMindalHandler({ type: 'command', command: 'mindal status set "$MINDAL_SESSION_ID" blocked --msg "waiting"' })).toBe(false);
    expect(isMindalHandler({ type: 'command', command: `'/data/bin/mindal' status set "$MINDAL_SESSION_ID" done` })).toBe(false);
    expect(isMindalHandler('x')).toBe(false);
  });
});

describe('claudeConfigDir and shimPath', () => {
  it('uses CLAUDE_CONFIG_DIR (resolved against cwd) or ~/.claude', () => {
    expect(claudeConfigDir({ CLAUDE_CONFIG_DIR: 'conf' }, '/work')).toBe(resolve('/work', 'conf'));
    expect(claudeConfigDir({ HOME: '/home/u' }, '/work', 'linux')).toBe(join('/home/u', '.claude'));
    expect(claudeConfigDir({ HOME: '/home/u', USERPROFILE: '/profile' }, '/work', 'linux')).toBe(join('/home/u', '.claude'));
    expect(claudeConfigDir({ HOME: '/home/u', USERPROFILE: '/profile' }, '/work', 'win32')).toBe(join('/profile', '.claude'));
    expect(claudeHome({ HOME: '/home/u', USERPROFILE: '/profile' }, 'darwin')).toBe('/home/u');
    expect(claudeHome({ HOME: '/home/u', USERPROFILE: '/profile' }, 'win32')).toBe('/profile');
  });

  it('uses MINDAL_BIN inside a session, else the data folder', () => {
    expect(shimPath({ MINDAL_BIN: '/d/bin', MINDAL_DATA_DIR: '/other' }, '/', 'darwin')).toBe('/d/bin/mindal');
    // The data folder is resolved on this machine; on Windows the shim path has forward slashes.
    expect(shimPath({ MINDAL_DATA_DIR: '/data' }, '/')).toBe(hostShim(join(resolve('/', '/data'), 'bin', 'mindal')));
  });
});

describe('mergeHooks', () => {
  it('adds the six hook entries with the mapping', () => {
    const merged = mergeHooks({}, SHIM) as Settings;
    expect(Object.keys(merged.hooks)).toEqual(['UserPromptSubmit', 'PostToolUse', 'Notification', 'PermissionRequest', 'Stop', 'SessionEnd']);
    const entries = Object.entries(merged.hooks).flatMap(([event, groups]) => groups.map((g) => ({ event, matcher: g.matcher, command: g.hooks[0]!.command })));
    expect(entries).toEqual(HOOKS.map((h) => ({ event: h.event, matcher: h.matcher, command: hookCommand(SHIM, h.state) })));
    expect(merged.hooks.Notification![0]!.matcher).toBe('permission_prompt');
    expect(merged.hooks.Stop![0]!.hooks[0]).toEqual({ type: 'command', command: hookCommand(SHIM, 'done'), timeout: 10 });
    expect(mergeHooks(merged, SHIM)).toEqual(merged);
  });

  it('keeps other hooks and settings, replaces another shim path and drops duplicates', () => {
    const userHook = { type: 'command', command: 'say done' };
    const userStatus = { type: 'command', command: 'mindal status set "$MINDAL_SESSION_ID" blocked --msg "waiting"' };
    const settings = {
      model: 'opus',
      hooks: {
        Stop: [
          { hooks: [userHook, { type: 'command', command: hookCommand('/old/bin/mindal', 'done') }] },
          { hooks: [{ type: 'command', command: hookCommand(SHIM, 'done') }] },
          { hooks: [{ type: 'command', command: hookCommand(SHIM, 'done') }] },
        ],
        PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'check' }] }],
        Notification: [{ hooks: [userStatus] }],
      },
    };
    const merged = mergeHooks(settings, SHIM) as typeof settings;
    expect(merged.model).toBe('opus');
    expect(merged.hooks.PreToolUse).toEqual(settings.hooks.PreToolUse);
    expect(merged.hooks.Stop).toEqual([{ hooks: [userHook] }, { hooks: [{ type: 'command', command: hookCommand(SHIM, 'done') }] }]);
    expect(settings.hooks.Stop).toHaveLength(3); // the input is not changed
    expect(merged.hooks.Notification![0]).toEqual({ hooks: [userStatus] });
  });

  it('rejects shapes it cannot merge', () => {
    expect(() => mergeHooks({ hooks: [] }, SHIM)).toThrow(SettingsError);
    expect(() => mergeHooks({ hooks: { Stop: {} } }, SHIM)).toThrow(SettingsError);
  });
});

describe('setupClaude', () => {
  it('writes the skill and the hooks, and a second run changes nothing', async () => {
    const { dir, env } = fresh();
    const first = await setupClaude({ env, cwd: root });
    expect(first).toMatchObject({ installed: true, changed: true, configDir: dir, shim: hostShim(join(root, 'data', 'bin', 'mindal')) });
    expect(first.settings.backup).toBeNull();
    const skill = readFileSync(join(dir, 'skills', 'mindal', 'SKILL.md'), 'utf8');
    expect(skill).toBe(skillFile(first.shim));
    expect(skill).toMatch(/^---\nname: mindal\ndescription: .+\n/);
    expect(skill).toMatch(/^description: .*start other Claude Code \(or Codex\) agents in them/m);
    // Claude Code loads the skill by its description: it names showing pages over the session.
    const description = /^description: (.*)$/m.exec(skill)?.[1] ?? '';
    expect(description).toContain("show the user a markdown file, an HTML report, a plan, a diff or a dev server's page over the session's terminal (`mindal view open`)");
    expect(description).toContain('run a program over it that the user uses and closes (`mindal overlay open`)');
    expect(description).toContain('or the user should see a report, a plan, a diff or a page rendered');
    // A plain YAML scalar of at most 1024 characters (the skill format's limit).
    expect(description.length).toBeLessThanOrEqual(1024);
    expect(description).not.toMatch(/: | #/);
    expect(skill).toContain('mindal skill show');
    expect(skill).toContain(
      `allowed-tools:\n  - Bash(mindal skill show)\n  - "Bash('${first.shim}' skill show)"\n  - Bash(mindal status set:*)\n  - "Bash('${first.shim}' status set:*)"\n---\n`,
    );
    expect(skill).toContain(`run \`'${first.shim}' skill show\``);
    const settings = readSettings(dir);
    expect(Object.keys(settings.hooks)).toHaveLength(6);
    expect(settings.hooks.SessionEnd![0]!.hooks[0]!.command).toBe(hookCommand(first.shim, 'idle'));
    if (process.platform !== 'win32') expect(statSync(join(dir, 'settings.json')).mode & 0o777).toBe(0o600);
    expect(first.message).toContain('Installed Mindal');
    expect(first.message).toContain('does not exist yet');

    const before = readFileSync(join(dir, 'settings.json'), 'utf8');
    const second = await setupClaude({ env, cwd: root });
    expect(second).toMatchObject({ changed: false, skill: { changed: false }, settings: { changed: false, backup: null } });
    expect(second.message).toContain('already set up');
    expect(readFileSync(join(dir, 'settings.json'), 'utf8')).toBe(before);
  });

  it('keeps existing settings and hooks and backs the original up once', async () => {
    const { dir, env } = fresh();
    mkdirSync(dir, { recursive: true });
    const original = { theme: 'dark', permissions: { allow: ['Bash(ls)'] }, hooks: { Stop: [{ hooks: [{ type: 'command', command: 'afplay done.aiff' }] }] } };
    const originalText = `${JSON.stringify(original, null, 4)}\n`;
    writeFileSync(join(dir, 'settings.json'), originalText, { mode: 0o644 });
    const result = await setupClaude({ env, cwd: root });
    expect(result.settings.backup).toBe(join(dir, 'settings.json.mindal-backup'));
    expect(readFileSync(result.settings.backup!, 'utf8')).toBe(originalText);
    const settings = readSettings(dir);
    expect(settings.theme).toBe('dark');
    expect(settings.permissions).toEqual(original.permissions);
    expect(settings.hooks.Stop![0]).toEqual(original.hooks.Stop[0]);
    expect(settings.hooks.Stop![1]!.hooks[0]!.command).toBe(hookCommand(result.shim, 'done'));
    if (process.platform !== 'win32') expect(statSync(join(dir, 'settings.json')).mode & 0o777).toBe(0o644);

    // A later change (another shim) does not overwrite the first backup.
    const moved = await setupClaude({ env: { ...env, MINDAL_DATA_DIR: join(root, 'data2') }, cwd: root });
    expect(moved.settings).toMatchObject({ changed: true, backup: null });
    expect(readFileSync(join(dir, 'settings.json.mindal-backup'), 'utf8')).toBe(originalText);
    const commands = Object.values(readSettings(dir).hooks).flatMap((groups) => groups.flatMap((g) => g.hooks.map((h) => h.command)));
    expect(commands.filter((c) => c.includes('data2'))).toHaveLength(6);
    expect(commands.filter((c) => c.includes(`${join(root, 'data')}/`))).toHaveLength(0);
    expect(commands).toContain('afplay done.aiff');
  });

  it('writes a symlinked settings file at its target and keeps the symlink', async () => {
    if (process.platform === 'win32') return;
    const { dir, env } = fresh();
    mkdirSync(dir, { recursive: true });
    const dotfiles = join(root, `dotfiles-${counter}`);
    mkdirSync(dotfiles);
    const target = join(dotfiles, 'settings.json');
    writeFileSync(target, '{"theme": "dark"}\n', { mode: 0o644 });
    symlinkSync(target, join(dir, 'settings.json'));
    const result = await setupClaude({ env, cwd: root });
    expect(lstatSync(join(dir, 'settings.json')).isSymbolicLink()).toBe(true);
    expect(JSON.parse(readFileSync(target, 'utf8'))).toMatchObject({ theme: 'dark', hooks: { Stop: [{ hooks: [{ command: hookCommand(result.shim, 'done') }] }] } });
    expect(statSync(target).mode & 0o777).toBe(0o644);
    expect(readFileSync(result.settings.backup!, 'utf8')).toBe('{"theme": "dark"}\n');
    expect(lstatSync(result.settings.backup!).isSymbolicLink()).toBe(false);
    expect(readdirSync(dotfiles)).toEqual(['settings.json']);
  });

  it('writes a dangling symlinked settings file at its target (relative to the link) and keeps the symlink', async () => {
    if (process.platform === 'win32') return;
    const { dir, env } = fresh();
    mkdirSync(dir, { recursive: true });
    const dotfiles = join(root, `dotfiles-${counter}`);
    // The target and its folder do not exist yet; the link is relative to the link's folder.
    symlinkSync(join('..', `dotfiles-${counter}`, 'claude', 'settings.json'), join(dir, 'settings.json'));
    const result = await setupClaude({ env, cwd: root });
    expect(lstatSync(join(dir, 'settings.json')).isSymbolicLink()).toBe(true);
    const target = join(dotfiles, 'claude', 'settings.json');
    expect(JSON.parse(readFileSync(target, 'utf8'))).toMatchObject({ hooks: { Stop: [{ hooks: [{ command: hookCommand(result.shim, 'done') }] }] } });
    expect(statSync(target).mode & 0o777).toBe(0o600);
    expect(result.settings.backup).toBeNull();
    expect(existsSync(join(dir, 'settings.json.mindal-backup'))).toBe(false);
  });

  it('does not write the backup through a symlink at the backup path', async () => {
    if (process.platform === 'win32') return;
    const { dir, env } = fresh();
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'settings.json'), '{"theme": "dark"}\n');
    const elsewhere = join(root, `elsewhere-${counter}`);
    symlinkSync(elsewhere, join(dir, 'settings.json.mindal-backup'));
    const result = await setupClaude({ env, cwd: root });
    expect(result.settings).toMatchObject({ changed: true, backup: null });
    expect(existsSync(elsewhere)).toBe(false);
  });

  it('refuses a settings file that is not a JSON object and writes nothing', async () => {
    const { dir, env } = fresh();
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'settings.json'), '{ "hooks": ');
    await expect(setupClaude({ env, cwd: root })).rejects.toThrow(/not valid JSON.*nothing was changed/);
    writeFileSync(join(dir, 'settings.json'), '[1]');
    await expect(setupClaude({ env, cwd: root })).rejects.toThrow(/not hold a JSON object/);
    writeFileSync(join(dir, 'settings.json'), '{"hooks": {"Stop": 1}}');
    await expect(setupClaude({ env, cwd: root })).rejects.toThrow(/hooks\.Stop.*nothing was changed/);
    expect(existsSync(join(dir, 'skills'))).toBe(false);
    expect(existsSync(join(dir, 'settings.json.mindal-backup'))).toBe(false);
  });

  it('treats an empty settings file as empty settings', async () => {
    const { dir, env } = fresh();
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'settings.json'), '');
    const result = await setupClaude({ env, cwd: root });
    expect(result.settings.changed).toBe(true);
    expect(Object.keys(readSettings(dir).hooks)).toHaveLength(6);
  });
});

describe('the status line', () => {
  it('is silent, always exits 0, starts nothing outside Mindal and is recognized for any shim path', () => {
    expect(statusLineCommand(SHIM)).toBe(`{ [ -z "$MINDAL_SESSION_ID" ] || '${SHIM}' bar report; } >/dev/null 2>&1; exit 0`);
    expect(isMindalStatusLine({ type: 'command', command: statusLineCommand('/other/bin/mindal') })).toBe(true);
    // The older forms without the guard.
    expect(isMindalStatusLine({ type: 'command', command: `'${SHIM}' bar report >/dev/null 2>&1; exit 0` })).toBe(true);
    expect(isMindalStatusLine({ type: 'command', command: `'${SHIM}' usage report >/dev/null 2>&1; exit 0` })).toBe(true);
    expect(isMindalStatusLine({ type: 'command', command: feedingStatusLineCommand(SHIM, 'my-line') })).toBe(false);
    expect(isMindalStatusLine({ type: 'command', command: 'mindal usage report' })).toBe(false);
    expect(isMindalStatusLine({ type: 'command', command: 'mindal bar report' })).toBe(false);
    expect(isMindalStatusLine('x')).toBe(false);
    expect(isMindalStatusLine({ type: 'command', command: statusLineCommand("/it's/mindal") })).toBe(true);
  });

  it("does not take a command of the user's own that ends like Mindal's for Mindal's", () => {
    const endings = [
      `{ [ -z "$MINDAL_SESSION_ID" ] || printf '%s' "$input" | '/x/mindal' bar report; } >/dev/null 2>&1; exit 0`,
      `printf '%s' "$input" | '${SHIM}' bar report >/dev/null 2>&1; exit 0`,
      statusLineCommand(SHIM),
      `'${SHIM}' usage report >/dev/null 2>&1; exit 0`,
    ];
    for (const ending of endings) {
      const command = `input=$(cat); printf '%s' "$input" | ~/bin/statusline.sh; ${ending}`;
      expect(isMindalStatusLine({ type: 'command', command })).toBe(false);
      const own = { statusLine: { type: 'command', command } };
      expect(mergeStatusLine(own, SHIM)).toEqual({ settings: own, outcome: 'kept' });
    }
  });

  it('is added when there is none, rewritten for another shim, and the user\'s own is kept', () => {
    const ours = { type: 'command', command: statusLineCommand(SHIM) };
    expect(mergeStatusLine({ a: 1 }, SHIM)).toEqual({ settings: { a: 1, statusLine: ours }, outcome: 'installed' });
    const old = { statusLine: { type: 'command', command: statusLineCommand('/old/bin/mindal'), padding: 1 } };
    expect(mergeStatusLine(old, SHIM)).toEqual({ settings: { statusLine: { ...ours, padding: 1 } }, outcome: 'installed' });
    const same = { statusLine: ours };
    expect(mergeStatusLine(same, SHIM).settings).toBe(same);
    // The older `bar report` without the guard and PR #1's `usage report` become the current command.
    const unguarded = { statusLine: { type: 'command', command: `'${SHIM}' bar report >/dev/null 2>&1; exit 0` } };
    expect(mergeStatusLine(unguarded, SHIM)).toEqual({ settings: { statusLine: ours }, outcome: 'installed' });
    const usage = { statusLine: { type: 'command', command: `'${SHIM}' usage report >/dev/null 2>&1; exit 0` } };
    expect(mergeStatusLine(usage, SHIM)).toEqual({ settings: { statusLine: ours }, outcome: 'installed' });
    const own = { statusLine: { type: 'command', command: '~/.claude/statusline.sh' } };
    expect(mergeStatusLine(own, SHIM)).toEqual({ settings: own, outcome: 'kept' });
  });

  it('is installed by setupClaude once; a status line of the user\'s own is kept and reported', async () => {
    const { dir, env } = fresh();
    const first = await setupClaude({ env });
    expect(first.statusLine).toBe('installed');
    expect(readSettings(dir).statusLine).toEqual({ type: 'command', command: statusLineCommand(first.shim) });
    expect((await setupClaude({ env })).changed).toBe(false);

    const other = fresh();
    mkdirSync(other.dir, { recursive: true });
    writeFileSync(join(other.dir, 'settings.json'), JSON.stringify({ statusLine: { type: 'command', command: 'my-line' } }));
    const result = await setupClaude({ env: other.env });
    expect(result.statusLine).toBe('kept');
    expect(result.message).toContain('has a status line of its own, which was kept, so the session bar stays empty.');
    expect(result.message).toContain(`\n  "command": ${JSON.stringify(feedingStatusLineCommand(result.shim, 'my-line'))}`);
    expect(readSettings(other.dir).statusLine).toEqual({ type: 'command', command: 'my-line' });
    expect(result.message).toContain('Claude Code sessions started from now on report their status to Mindal.');
    expect(result.message).not.toContain('their session bar to Mindal');

    // Once the user's own status line runs `bar report`, the note only says it feeds the bar.
    writeFileSync(join(other.dir, 'settings.json'), JSON.stringify({ statusLine: { type: 'command', command: feedingStatusLineCommand(result.shim, 'my-line') } }));
    const fed = await setupClaude({ env: other.env });
    expect(fed.message).toContain('has a status line of its own, which was kept; it feeds the session bar.');
    expect(fed.message).not.toContain('make this its "command"');
    expect(fed.message).toContain('Claude Code sessions started from now on report their status and their session bar to Mindal.');

    // A recipe pasted for another shim does not feed this Mindal's bar: the note gives it again
    // for this shim, around the same own command.
    writeFileSync(join(other.dir, 'settings.json'), JSON.stringify({ statusLine: { type: 'command', command: feedingStatusLineCommand('/moved/bin/mindal', 'my-line') } }));
    const moved = await setupClaude({ env: other.env });
    expect(moved.message).toContain('which was kept, so the session bar stays empty.');
    expect(moved.message).toContain(`\n  "command": ${JSON.stringify(feedingStatusLineCommand(moved.shim, 'my-line'))}`);
    expect(moved.message).toContain('Claude Code sessions started from now on report their status to Mindal.');
  });

  it("gives a command that feeds the session bar and keeps the user's own output", () => {
    expect(feedingStatusLineCommand(SHIM, '~/.claude/statusline.sh')).toBe(
      `input=$(cat); { [ -z "$MINDAL_SESSION_ID" ] || printf '%s' "$input" | '${SHIM}' bar report; } >/dev/null 2>&1; printf '%s' "$input" | { ~/.claude/statusline.sh\n}`,
    );
    expect(feedingStatusLineCommand(SHIM, 'a && b ;  ')).toMatch(/\| \{ a && b ;\n\}$/);
    expect(feedingStatusLineCommand(SHIM, 'statusline.sh # mine')).toMatch(/\| \{ statusline\.sh # mine\n\}$/);
    expect(feedingStatusLineCommand(SHIM, 'statusline.sh &')).toMatch(/\| \{ statusline\.sh &\n\}$/);
    expect(feedingStatusLineCommand("/it's/mindal", 'x')).toContain(`| '/it'\\''s/mindal' bar report`);
  });
});
