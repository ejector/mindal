// Where a Claude Code hook or status line report goes (`src/core/report-target.ts`), with a fake
// core call and nested-claude guard.
import { describe, expect, it } from 'vitest';
import { backgroundJobId, claudeSessionOf, routeReport } from '../../src/core/report-target';

const UUID = '9cb27d19-0cfd-4a2b-8c3d-1234567890ab';
const JOB_DIR = '/Users/u/.claude/jobs/9cb27d19';

describe('claudeSessionOf', () => {
  it('reads session_id from JSON text or a parsed value', () => {
    expect(claudeSessionOf(JSON.stringify({ session_id: UUID, hook_event_name: 'Stop' }))).toBe(UUID);
    expect(claudeSessionOf({ session_id: UUID })).toBe(UUID);
    expect(claudeSessionOf('')).toBeUndefined();
    expect(claudeSessionOf('{"session_id":')).toBeUndefined();
    expect(claudeSessionOf({ session_id: 7 })).toBeUndefined();
    expect(claudeSessionOf({ session_id: '' })).toBeUndefined();
    expect(claudeSessionOf('"x"')).toBeUndefined();
  });
});

describe('backgroundJobId', () => {
  it('is the job folder name when it is the first 8 characters of the Claude session, lower case', () => {
    expect(backgroundJobId({ CLAUDE_JOB_DIR: JOB_DIR }, UUID)).toBe('9cb27d19');
    expect(backgroundJobId({ CLAUDE_JOB_DIR: `${JOB_DIR}/` }, UUID)).toBe('9cb27d19');
    expect(backgroundJobId({ CLAUDE_JOB_DIR: 'C:\\Users\\u\\.claude\\jobs\\9cb27d19' }, UUID)).toBe('9cb27d19');
    expect(backgroundJobId({ CLAUDE_JOB_DIR: JOB_DIR }, UUID.toUpperCase())).toBe('9cb27d19');
    expect(backgroundJobId({ CLAUDE_JOB_DIR: '/x/jobs/9CB27D19' }, UUID)).toBe('9cb27d19');
  });

  it('is null for any other report', () => {
    expect(backgroundJobId({}, UUID)).toBeNull();
    expect(backgroundJobId({ CLAUDE_JOB_DIR: '' }, UUID)).toBeNull();
    expect(backgroundJobId({ CLAUDE_JOB_DIR: JOB_DIR }, undefined)).toBeNull();
    // A nested claude inside a background session: it inherits the folder, its session id differs.
    expect(backgroundJobId({ CLAUDE_JOB_DIR: JOB_DIR }, 'aaaaaaaa-0000-0000-0000-000000000000')).toBeNull();
    expect(backgroundJobId({ CLAUDE_JOB_DIR: '/x/jobs/9cb27d1' }, '9cb27d1')).toBeNull();
    // Not a valid job id (the rule `backgroundClaudeJobs` uses): no leading '-'.
    expect(backgroundJobId({ CLAUDE_JOB_DIR: '/x/jobs/-cb27d19' }, '-cb27d19-0cfd-4a2b-8c3d-1234567890ab')).toBeNull();
  });
});

describe('routeReport', () => {
  function fake(result: unknown = { sessions: ['s_b'] }, guard = true) {
    const calls: Array<[string, Record<string, unknown> | undefined]> = [];
    let guarded = 0;
    return {
      calls,
      guarded: () => guarded,
      options: (env: Record<string, string>) => ({
        env,
        call: async (method: string, params?: Record<string, unknown>) => {
          calls.push([method, params]);
          return result;
        },
        guard: () => (guarded++, guard),
      }),
    };
  }

  it('routes a background report by its Claude session, without the guard or the session it names', async () => {
    const f = fake({ sessions: ['s_b', 's_c'] }, false);
    const env = { CLAUDE_JOB_DIR: JOB_DIR, MINDAL_SESSION_ID: 's_a', MINDAL_RUN_ID: 'stale' };
    expect(await routeReport({ claudeSession: UUID, session: 's_a' }, f.options(env))).toEqual({ sessions: ['s_b', 's_c'], background: true, params: { background: true, jobId: '9cb27d19' } });
    expect(f.calls).toEqual([['session.route', { background: true, claudeSession: UUID, jobId: '9cb27d19' }]]);
    expect(f.guarded()).toBe(0);
    // Also without a session (a supervisor started outside Mindal). The installed hook and status
    // line commands never get here (they run only with MINDAL_SESSION_ID); a hand-written one could.
    expect(await routeReport({ claudeSession: UUID }, f.options({ CLAUDE_JOB_DIR: JOB_DIR }))).toMatchObject({ background: true });
  });

  it('drops a nested claude inside a background session without the guard (it runs under the supervisor)', async () => {
    const f = fake({ sessions: ['s_a'] }, true);
    const nested = 'aaaaaaaa-0000-0000-0000-000000000000';
    const env = { CLAUDE_JOB_DIR: JOB_DIR, MINDAL_SESSION_ID: 's_a', MINDAL_RUN_ID: 'r1' };
    expect(await routeReport({ claudeSession: nested, session: 's_a' }, f.options(env))).toEqual({ sessions: [], background: false, params: {} });
    expect(await routeReport({ session: 's_a' }, f.options(env))).toEqual({ sessions: [], background: false, params: {} });
    expect(f.calls).toEqual([]);
    expect(f.guarded()).toBe(0);
  });

  it('gives any other report its session with the run id as a param, after the guard, without connecting', async () => {
    const f = fake({ sessions: ['s_b'] });
    const env = { MINDAL_RUN_ID: 'r1' };
    const nested = 'aaaaaaaa-0000-0000-0000-000000000000';
    expect(await routeReport({ claudeSession: nested, session: 's_a', workspace: 'w' }, f.options(env))).toEqual({
      sessions: ['s_a'],
      background: false,
      params: { workspace: 'w', runId: 'r1' },
    });
    expect(f.guarded()).toBe(1);
    expect(await routeReport({ session: 's_a' }, f.options({}))).toEqual({ sessions: ['s_a'], background: false, params: {} });
    expect(f.calls).toEqual([]);
  });

  it('goes nowhere without connecting when the guard stops it or there is no session', async () => {
    const stopped = fake(undefined, false);
    expect(await routeReport({ session: 's_a' }, stopped.options({}))).toEqual({ sessions: [], background: false, params: {} });
    expect(await routeReport({ claudeSession: UUID }, stopped.options({}))).toEqual({ sessions: [], background: false, params: {} });
    expect(stopped.calls).toEqual([]);
  });

  it('takes only session ids from the answer of a background route', async () => {
    const env = { CLAUDE_JOB_DIR: JOB_DIR };
    const f = fake({ sessions: ['s_a', 7, null] });
    expect((await routeReport({ claudeSession: UUID }, f.options(env))).sessions).toEqual(['s_a']);
    expect((await routeReport({ claudeSession: UUID }, fake('nope').options(env))).sessions).toEqual([]);
  });
});
