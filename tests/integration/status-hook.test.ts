// `status set --hook` in process, outside the background supervisor (a Codex or Claude Code hook
// in a Mindal session): the `transcript_path: null` skip for every state and the report to the
// session named. Integration, not unit: the nested-agent guard reads the real process table (`ps`).
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { parseArgs, type Parsed } from '../../src/cli/main';
import { claudeEnv } from '../test-env';

const root = mkdtempSync(join(tmpdir(), 'mindal-status-hook-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function command(argv: string[]): Extract<Parsed, { kind: 'command' }> {
  const parsed = parseArgs(argv);
  if (parsed.kind !== 'command') throw new Error('expected a command');
  return parsed;
}

describe('status set --hook outside the background supervisor (a Codex or Claude Code hook in a Mindal session)', () => {
  // No CLAUDE_JOB_DIR: the report goes to the session named once the nested-agent guard lets it.
  // MINDAL_APP_PID is this process's parent, so the guard's walk ends at once (no agent above).
  const env = {
    ...claudeEnv(join(root, 'plain-hook'), { MINDAL_DATA_DIR: join(root, 'plain-hook-data'), MINDAL_SESSION_ID: 's_named', MINDAL_RUN_ID: 'run-1' }),
    MINDAL_APP_PID: String(process.ppid),
  };

  async function runHook(state: string, stdin: string, extra: string[] = []) {
    const calls: Array<[string, Record<string, unknown> | undefined]> = [];
    const parsed = command(['status', 'set', 's_named', state, '--hook', ...extra]);
    const result = await parsed.command.run({
      args: parsed.args,
      options: parsed.options,
      json: false,
      env,
      cwd: root,
      print: () => {},
      warn: () => {},
      readStdin: async () => stdin,
      call: async (method, params) => {
        calls.push([method, params]);
        return {};
      },
      connection: async () => {
        throw new Error('no connection');
      },
    });
    return { result, calls };
  }

  it('reports nothing for any state when the JSON has transcript_path null (a Codex run without a transcript)', async () => {
    for (const state of ['working', 'blocked', 'done', 'idle']) {
      const { result, calls } = await runHook(state, JSON.stringify({ session_id: 'thread-1', hook_event_name: 'Stop', transcript_path: null }));
      expect(result).toEqual({ json: { skipped: true }, text: null });
      expect(calls).toEqual([]);
    }
    const withMsg = await runHook('working', JSON.stringify({ transcript_path: null }), ['--msg', 'testing']);
    expect(withMsg.calls).toEqual([]);
  });

  it('reports to the session named, with the run id, when the JSON has a transcript path', async () => {
    for (const state of ['working', 'blocked', 'done']) {
      const { calls } = await runHook(state, JSON.stringify({ session_id: 'thread-1', transcript_path: '/t/rollout.jsonl' }));
      expect(calls).toEqual([['session.setStatus', { session: 's_named', state, keepMsg: true, hook: true, runId: 'run-1' }]]);
    }
    const idle = await runHook('idle', JSON.stringify({ session_id: 'thread-1', transcript_path: '/t/rollout.jsonl', reason: 'other' }));
    expect(idle.calls.map(([method]) => method)).toEqual(['session.setStatus', 'session.setBar']);
  });

  it('reports as before when stdin holds no JSON (a terminal, or nothing came in time)', async () => {
    const { calls } = await runHook('blocked', '');
    expect(calls).toEqual([['session.setStatus', { session: 's_named', state: 'blocked', keepMsg: true, hook: true, runId: 'run-1' }]]);
  });
});
