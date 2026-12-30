import { describe, expect, it } from 'vitest';
import { captureLoginEnv, isStrippedVariable, parseEnvNul, sanitizeEnv, sessionEnv } from '../../src/core/shell-env';

describe('sanitizeEnv', () => {
  it('removes Claude Code, Mindal and Electron variables and undefined values', () => {
    const env = sanitizeEnv({
      HOME: '/home/u',
      CLAUDECODE: '1',
      CLAUDE_CODE_ENTRYPOINT: 'cli',
      CLAUDE_JOB_DIR: '/home/u/.claude/jobs/9cb27d19',
      CLAUDE_CONFIG_DIR: '/keep',
      MINDAL_SOCKET: '/old.sock',
      MINDAL_SESSION_ID: 's_old',
      ELECTRON_RUN_AS_NODE: '1',
      ELECTRON_RENDERER_URL: 'http://localhost',
      EMPTY: undefined,
    });
    expect(env).toEqual({ HOME: '/home/u', CLAUDE_CONFIG_DIR: '/keep' });
  });

  it('takes out what the start of an AppImage adds, and leaves the rest', () => {
    const mounted = '/tmp/.mount_MindalAbC123';
    const user = { PATH: '/usr/bin:/home/u/bin', LD_LIBRARY_PATH: '/opt/cuda', HOME: '/home/u', XDG_DATA_DIRS: '/usr/share' };
    const env = sanitizeEnv({
      ...user,
      APPDIR: mounted,
      APPIMAGE: '/home/u/Mindal.AppImage',
      ARGV0: './Mindal.AppImage',
      OWD: '/home/u',
      PATH: `${mounted}:${mounted}/usr/sbin:${user.PATH}`,
      LD_LIBRARY_PATH: `${mounted}/usr/lib:/opt/cuda`,
      XDG_DATA_DIRS: `${mounted}/usr/share/:/usr/share`,
      GSETTINGS_SCHEMA_DIR: `${mounted}/usr/share/glib-2.0/schemas`,
      OTHER: `${mounted}Other:x`,
    });
    expect(env).toEqual({ ...user, OTHER: `${mounted}Other:x` });
    expect(sanitizeEnv({ APPDIR: '/work/dir', PATH: '/work/dir/bin' })).toEqual({ APPDIR: '/work/dir', PATH: '/work/dir/bin' });
  });

  it('isStrippedVariable', () => {
    expect(isStrippedVariable('CLAUDECODE')).toBe(true);
    expect(isStrippedVariable('CLAUDE_CODE_X')).toBe(true);
    expect(isStrippedVariable('MINDAL_ANYTHING')).toBe(true);
    expect(isStrippedVariable('CLAUDE_JOB_DIR')).toBe(true);
    expect(isStrippedVariable('CLAUDE_JOB_DIRS')).toBe(false);
    expect(isStrippedVariable('CLAUDE')).toBe(false);
    expect(isStrippedVariable('PATH')).toBe(false);
  });
});

describe('sessionEnv', () => {
  const ids = { sessionId: 's_ab12', workspaceId: 'ws_cd34', socket: '/data/mindal.sock', binDir: '/data/bin' };

  it('adds the Mindal variables, terminal type and the bin folder first on PATH', () => {
    const env = sessionEnv({ ...ids, base: { PATH: '/usr/bin:/data/bin:/bin', CLAUDECODE: '1', MINDAL_SOCKET: '/x' }, platform: 'darwin' });
    expect(env).toMatchObject({
      MINDAL_SOCKET: '/data/mindal.sock',
      MINDAL_SESSION_ID: 's_ab12',
      MINDAL_WORKSPACE_ID: 'ws_cd34',
      MINDAL_BIN: '/data/bin',
      TERM: 'xterm-256color',
      COLORTERM: 'truecolor',
      PATH: '/data/bin:/usr/bin:/bin',
    });
    expect(env.CLAUDECODE).toBeUndefined();
    // The process that holds the session sets its own.
    expect(sessionEnv({ ...ids, base: { MINDAL_APP_PID: '42' } }).MINDAL_APP_PID).toBeUndefined();
  });

  it('sets MINDAL_RUN_ID only when a run id is given', () => {
    expect(sessionEnv({ ...ids, base: {}, runId: 'abc123' }).MINDAL_RUN_ID).toBe('abc123');
    expect(sessionEnv({ ...ids, base: {} }).MINDAL_RUN_ID).toBeUndefined();
    // An inherited run id (a session started from another Mindal) is never passed on.
    expect(sessionEnv({ ...ids, base: { MINDAL_RUN_ID: 'old' } }).MINDAL_RUN_ID).toBeUndefined();
    expect(sessionEnv({ ...ids, base: { MINDAL_RUN_ID: 'old' }, runId: 'new' }).MINDAL_RUN_ID).toBe('new');
  });

  it('works without a PATH and keeps the Windows spelling of Path', () => {
    expect(sessionEnv({ ...ids, base: {}, platform: 'linux' }).PATH).toBe('/data/bin');
    const win = sessionEnv({ ...ids, binDir: 'C:\\data\\bin', base: { Path: 'C:\\Windows' }, platform: 'win32' });
    expect(win.Path).toBe('C:\\data\\bin;C:\\Windows');
    expect(win.PATH).toBeUndefined();
  });
});

describe('parseEnvNul', () => {
  it('parses NUL-separated entries, values may contain = and newlines', () => {
    expect(parseEnvNul('A=1\0B=x=y\0C=line1\nline2\0')).toEqual({ A: '1', B: 'x=y', C: 'line1\nline2' });
  });

  it('returns null for output without entries', () => {
    expect(parseEnvNul('')).toBeNull();
    expect(parseEnvNul('garbage')).toBeNull();
  });
});

describe('captureLoginEnv', () => {
  it('falls back instead of rejecting when spawn throws synchronously', async () => {
    // A NUL in the path makes child_process.spawn throw before starting anything.
    const env = await captureLoginEnv({ shell: '/bin/sh\0bad', env: { PATH: '/bin', CLAUDECODE: '1' }, platform: 'linux' });
    expect(env).toEqual({ PATH: '/bin' });
  });
});
