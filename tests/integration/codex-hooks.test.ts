// The Codex hook commands `mindal setup codex` installs, read back from the `hooks.json` it wrote
// under a temp CODEX_HOME and run as Codex runs them: `/bin/sh -c <command>` as a child of the
// `codex` process (a fake one: bash under the name `codex`), with Codex's hook JSON on stdin. Each
// event sets its status, every run is silent and exits 0, a run without a transcript reports
// nothing, and an agent started by another agent (claude or codex) leaves the status alone. Also
// the bundled CLI's `mindal setup codex`. Never the real ~/.codex.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hookCommand } from '../../src/cli/setup-claude';
import { setupCodex } from '../../src/cli/setup-codex';
import { writeCliShim } from '../../src/core/cli-shim';
import type { Session } from '../../src/core/protocol';
import { CLI, runProcess, startRunCore, type ProcessResult, type RunCore } from '../run-core-process';
import { StatingAgent } from '../stating-agent';
import { claudeEnv } from '../test-env';

const posix = process.platform !== 'win32';
const root = realpathSync(mkdtempSync(join(tmpdir(), 'mindal-cx-')));
const fake = join(root, 'fake');
const codex = join(fake, 'codex');
const claude = join(fake, 'claude');
let core: RunCore;
/** The installed command per Codex event, read back from the written hooks.json. */
let commands: Record<string, string>;

const SILENT: ProcessResult = { code: 0, stdout: '', stderr: '' };

/** A script in the fake folder. */
function script(name: string, lines: string[]): string {
  const path = join(fake, name);
  writeFileSync(path, `${lines.join('\n')}\n`);
  chmodSync(path, 0o755);
  return path;
}

beforeAll(async () => {
  if (!posix) return;
  core = await startRunCore(root);
  mkdirSync(fake);
  // `ps` shows these processes as …/codex and …/claude.
  symlinkSync('/bin/bash', codex);
  symlinkSync('/bin/bash', claude);
  // What Codex does for a hook: a POSIX shell running the command, its stdin the hook JSON. The
  // script runs it as a child (no exec), so the shell's parent is the `codex` process.
  script('hook.sh', ['/bin/sh -c "$HOOK_COMMAND"', 'exit $?']);
  // An agent's tool running another agent through a shell (a compound command, so the shell stays).
  script('codex-in-shell.sh', [`/bin/sh -c '${codex} ${join(fake, 'hook.sh')}; exit $?'`, 'exit $?']);
  script('claude-in-shell.sh', [`/bin/sh -c '${claude} ${join(fake, 'hook.sh')}; exit $?'`, 'exit $?']);

  const codexHome = join(root, 'codex-home');
  const result = await setupCodex({ env: { CODEX_HOME: codexHome, MINDAL_DATA_DIR: core.dataDir, HOME: core.home }, cwd: root });
  expect(result.shim).toBe(core.shim);
  const file = JSON.parse(readFileSync(join(codexHome, 'hooks.json'), 'utf8')) as { hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>> };
  commands = Object.fromEntries(Object.entries(file.hooks).map(([event, groups]) => [event, groups[0]!.hooks[0]!.command]));
});

afterAll(async () => {
  await core?.stop();
  rmSync(root, { recursive: true, force: true });
});

/** Codex's hook JSON for `event` (the fields it sends; `transcript_path` null without a transcript). */
function hookJson(event: string, transcript: string | null = '/tmp/rollout-2026-12-19T06-00-00-019b.jsonl'): string {
  const base: Record<string, unknown> = {
    session_id: '019b3c2e-7a10-7c42-9d1e-5f6a7b8c9d0e',
    transcript_path: transcript,
    cwd: root,
    hook_event_name: event,
    model: 'gpt-5.5-codex',
  };
  if (event !== 'SessionEnd') Object.assign(base, { turn_id: '019b3c2e-7b00-7000-8000-000000000001', permission_mode: 'default' });
  if (event === 'UserPromptSubmit') base.prompt = 'run the tests';
  if (['PreToolUse', 'PermissionRequest', 'PostToolUse'].includes(event)) {
    Object.assign(base, { tool_name: 'Bash', tool_input: { command: 'npm test', description: 'Run the tests' }, tool_use_id: 'call_1' });
  }
  if (event === 'PostToolUse') base.tool_response = { output: 'ok', exit_code: 0 };
  if (event === 'Stop') Object.assign(base, { stop_hook_active: false, last_assistant_message: 'The tests pass.' });
  if (event === 'SessionEnd') base.reason = 'other';
  return JSON.stringify(base);
}

/**
 * Runs `command` as Codex runs a hook, under `agent` (`codex <script>`; the script decides what
 * sits between), with `claudeEnv()` (temp Claude config, Codex home and home; `MINDAL_APP_PID`
 * stops the parent walk at this test).
 */
function runHook(command: string, env: Record<string, string>, input: string, agent = codex, between = 'hook.sh'): Promise<ProcessResult> {
  return runProcess(agent, [join(fake, between)], claudeEnv(join(root, 'env'), { ...env, HOOK_COMMAND: command }), undefined, input);
}

/** Runs the installed command of Codex's `event` under a single fake `codex`. */
function codexEvent(event: string, env: Record<string, string>, transcript?: string | null): Promise<ProcessResult> {
  return runHook(commands[event]!, env, hookJson(event, transcript));
}

async function sessionStatus(id: string): Promise<string> {
  const result = await core.cli(['session', 'list', '--json']);
  return (JSON.parse(result.stdout) as Session[]).find((s) => s.id === id)?.status.state ?? 'missing';
}

async function newSession(name: string): Promise<{ id: string; env: Record<string, string> }> {
  const result = await core.cli(['session', 'new', '--workspace', 'default', '--name', name]);
  expect(result, result.stderr).toMatchObject({ code: 0 });
  const id = result.stdout.trim();
  return { id, env: { MINDAL_SOCKET: core.socket, MINDAL_SESSION_ID: id } };
}

describe.runIf(posix)('Codex hook commands', () => {
  it('are the seven commands of setup codex', () => {
    expect(Object.keys(commands)).toEqual(['UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PermissionRequest', 'Stop', 'Interrupt', 'SessionEnd']);
    expect(commands.Stop).toBe(hookCommand(core.shim, 'done'));
  });

  it('set the status of each event, silently', async () => {
    const { id, env } = await newSession('codex');
    for (const [event, state] of [
      ['UserPromptSubmit', 'working'],
      ['PreToolUse', 'working'],
      ['PermissionRequest', 'blocked'],
      ['PostToolUse', 'working'],
      ['Stop', 'done'],
      ['UserPromptSubmit', 'working'],
      ['Interrupt', 'idle'],
      ['PreToolUse', 'working'],
      ['SessionEnd', 'idle'],
    ] as const) {
      expect(await codexEvent(event, env), event).toEqual(SILENT);
      expect(await sessionStatus(id), event).toBe(state);
    }
    expect((await core.cli(['session', 'close', id])).code).toBe(0);
  });

  it('change nothing that contradicts what Codex states itself', async () => {
    const agent = await StatingAgent.start(core, root, 'codex');
    const { id } = agent;
    const env = { MINDAL_SOCKET: core.socket, MINDAL_SESSION_ID: id };
    for (const [stated, event, state] of [
      ['working', 'UserPromptSubmit', 'working'],
      // The auto review decides the request, not the user.
      ['working', 'PermissionRequest', 'working'],
      ['working', 'Stop', 'working'],
      // Esc sends a queued prompt on.
      ['working', 'Interrupt', 'working'],
      ['blocked', 'PermissionRequest', 'blocked'],
      ['blocked', 'PreToolUse', 'blocked'],
      ['idle', 'PermissionRequest', 'idle'],
      ['idle', 'PostToolUse', 'idle'],
      ['idle', 'Interrupt', 'idle'],
      ['working', 'PostToolUse', 'working'],
      ['done', 'PostToolUse', 'done'],
      ['done', 'Stop', 'done'],
      // Codex ends.
      ['clear', 'SessionEnd', 'idle'],
    ] as const) {
      await agent.state(stated);
      expect(await codexEvent(event, env), event).toEqual(SILENT);
      expect(await sessionStatus(id), `${stated}, then ${event}`).toBe(state);
    }
    expect((await core.cli(['session', 'close', id])).code).toBe(0);
  }, 60_000);

  it('do nothing, silently, without MINDAL_SESSION_ID', async () => {
    const { id } = await newSession('outside');
    expect(await codexEvent('UserPromptSubmit', { MINDAL_SOCKET: core.socket })).toEqual(SILENT);
    expect(await codexEvent('Stop', { MINDAL_SOCKET: core.socket })).toEqual(SILENT);
    expect(await sessionStatus(id)).toBe('idle');
    expect((await core.cli(['session', 'close', id])).code).toBe(0);
  });

  it('are silent and exit 0 when Mindal is not running', async () => {
    const dataDir = join(root, 'stopped');
    const shim = writeCliShim({ binDir: join(dataDir, 'bin'), dataDir, runtime: process.execPath, script: CLI });
    const env = { MINDAL_SESSION_ID: 's_abcd', MINDAL_SOCKET: join(dataDir, 'gone.sock') };
    for (const state of ['working', 'blocked', 'done', 'idle'] as const) {
      expect(await runHook(hookCommand(shim, state), env, hookJson('Stop'))).toEqual(SILENT);
    }
  });

  it('report nothing for a run without a transcript (transcript_path null), whatever the state', async () => {
    const { id, env } = await newSession('ephemeral');
    expect(await codexEvent('UserPromptSubmit', env)).toEqual(SILENT);
    expect(await sessionStatus(id)).toBe('working');
    for (const event of ['PermissionRequest', 'Stop', 'Interrupt', 'SessionEnd']) {
      expect(await codexEvent(event, env, null), event).toEqual(SILENT);
      expect(await sessionStatus(id), event).toBe('working');
    }
    expect(await codexEvent('Stop', env)).toEqual(SILENT);
    expect(await sessionStatus(id)).toBe('done');
    expect(await codexEvent('UserPromptSubmit', env, null)).toEqual(SILENT);
    expect(await sessionStatus(id)).toBe('done');
    expect((await core.cli(['session', 'close', id])).code).toBe(0);
  });

  it('leave the status alone for a codex started by a claude, and for a claude started by a codex', async () => {
    const { id, env } = await newSession('nested');
    expect(await codexEvent('UserPromptSubmit', env)).toEqual(SILENT);
    expect(await sessionStatus(id)).toBe('working');
    // claude → shell → codex → sh: the inner codex's Stop.
    expect(await runHook(commands.Stop!, env, hookJson('Stop'), claude, 'codex-in-shell.sh')).toEqual(SILENT);
    expect(await sessionStatus(id)).toBe('working');
    // codex → shell → claude → sh: the inner claude's Stop hook (`setup claude`'s command).
    const claudeStop = JSON.stringify({ session_id: '9cb27d19-0cfd-4a2b-8c3d-1234567890ab', transcript_path: '/tmp/t.jsonl', hook_event_name: 'Stop' });
    expect(await runHook(hookCommand(core.shim, 'done'), env, claudeStop, codex, 'claude-in-shell.sh')).toEqual(SILENT);
    expect(await sessionStatus(id)).toBe('working');
    // The outer codex's own hook still reports.
    expect(await codexEvent('PermissionRequest', env)).toEqual(SILENT);
    expect(await sessionStatus(id)).toBe('blocked');
    expect((await core.cli(['session', 'close', id])).code).toBe(0);
  });
});

describe.runIf(posix)('mindal setup codex (bundled CLI)', () => {
  it('installs the hooks with the trust step, reports nothing changed the second time, and gives --json', async () => {
    const codexHome = join(root, 'cli-codex');
    const env = { CODEX_HOME: codexHome };
    const first = await core.cli(['setup', 'codex'], env);
    expect(first).toMatchObject({ code: 0, stderr: '' });
    expect(first.stdout).toContain(`Installed Mindal's status hooks into Codex (${codexHome}):`);
    expect(first.stdout).toContain(`  hooks: ${join(codexHome, 'hooks.json')}`);
    expect(first.stdout).toContain('start codex, open /hooks and');
    expect(first.stdout).toContain("trust Mindal's 7 hooks (they are among those Codex lists as needing review).");
    expect(first.stdout).not.toContain('does not exist yet');
    const text = readFileSync(join(codexHome, 'hooks.json'), 'utf8');
    expect(text).toContain(JSON.stringify(hookCommand(core.shim, 'blocked')));

    const second = await core.cli(['setup', 'codex', '--json'], env);
    expect(second.code).toBe(0);
    expect(JSON.parse(second.stdout)).toEqual({
      installed: true,
      changed: false,
      codexHome,
      shim: core.shim,
      hooks: { path: join(codexHome, 'hooks.json'), changed: false, backup: null },
      inlineHooks: false,
      message: expect.stringContaining('nothing was changed'),
    });
    expect(readFileSync(join(codexHome, 'hooks.json'), 'utf8')).toBe(text);
  });

  it('exits 1 and writes nothing for a hooks.json that is not valid JSON', async () => {
    const codexHome = join(root, 'cli-bad');
    mkdirSync(codexHome);
    writeFileSync(join(codexHome, 'hooks.json'), '{"hooks": {');
    const result = await core.cli(['setup', 'codex'], { CODEX_HOME: codexHome });
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/^mindal: .*hooks\.json is not valid JSON .*nothing was changed/);
    expect(readFileSync(join(codexHome, 'hooks.json'), 'utf8')).toBe('{"hooks": {');
    expect(readdirSync(codexHome)).toEqual(['hooks.json']);
    expect(existsSync(join(codexHome, 'hooks.json.mindal-backup'))).toBe(false);
  });
});
