// A session's status follows what its program states (OSC 7501), with real node-pty and a clean
// bash with the shell integration: a killed, a stopped and a resumed program, and `session.wait`.
// The program is a bash script that states what the test writes into its FIFO.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { appendFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { waitForSession } from '../../src/core/api-server';
import { startCore, type Core } from '../../src/core/core';
import type { StatusState } from '../../src/core/protocol';
import { sanitizedEnv } from '../test-env';

const TIMEOUT = { timeout: 10_000, interval: 25 };

let root: string;
let script: string;
let counter = 0;
const cores: Core[] = [];

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'mindal-stated-'));
  mkdirSync(join(root, 'home'));
  script = join(root, 'agent.sh');
  // `said <n>` follows each report, so a test sees when it has been read.
  writeFileSync(
    script,
    [
      'exec 3<>"$1"',
      'echo "agent $$"',
      'n=0',
      'while IFS= read -r state <&3; do',
      '  n=$((n+1))',
      `  printf '\\033]7501;state=%s:app=claude-code\\033\\\\said %s\\n' "$state" "$n"`,
      'done',
      '',
    ].join('\n'),
  );
});
afterEach(async () => {
  for (const core of cores.splice(0)) await core.shutdown();
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** A session whose shell runs the script. */
class Agent {
  readonly fifo = join(root, `fifo-${++counter}`);
  /** The statuses of its `session.status` events. */
  readonly statuses: StatusState[] = [];
  private said = 0;
  constructor(
    readonly core: Core,
    readonly id: string,
  ) {
    execFileSync('mkfifo', [this.fifo]);
    core.model.subscribe((m) => {
      if (m.event === 'session.status') this.statuses.push(m.data.status.state);
    });
  }
  get status(): StatusState {
    return this.core.model.getSession(this.id)!.status.state;
  }
  /** Types a line as the user (an agent's `session.write` would clear `reported`). */
  type(line: string): void {
    this.core.host.get(this.id)!.input(`${line}\r`);
  }
  key(key: string): void {
    this.core.host.get(this.id)!.input(key);
  }
  async text(pattern: RegExp): Promise<RegExpExecArray> {
    return vi.waitFor(() => {
      const text = this.core.host.get(this.id)!.readText().join('\n');
      const match = pattern.exec(text);
      if (!match) throw new Error(`${String(pattern)} not in:\n${text}`);
      return match;
    }, TIMEOUT);
  }
  /** Starts the script; resolves its PID. */
  async start(): Promise<number> {
    await this.core.host.get(this.id)!.whenReady();
    this.type(`/bin/bash '${script}' '${this.fifo}'`);
    return Number((await this.text(/^agent (\d+)$/m))[1]);
  }
  /** The script states these, one after another. */
  async state(...states: string[]): Promise<void> {
    for (const state of states) {
      await appendFile(this.fifo, `${state}\n`);
      await this.text(new RegExp(`said ${++this.said}$`, 'm'));
    }
  }
  /** `session.wait` for these statuses; `settled()` says whether it has returned. */
  wait(...statuses: StatusState[]) {
    let settled = false;
    const result = waitForSession(this.core.model, { session: this.id, statuses, timeoutMs: 10_000 }).finally(() => (settled = true));
    // A test that fails first leaves the wait to its timeout or the shutdown.
    result.catch(() => {});
    return { result, settled: () => settled };
  }
}

async function setup(): Promise<Agent> {
  const env = { ...sanitizedEnv(), PS1: '$ ' };
  const core = await startCore({
    dataDir: join(root, `data-${counter}`),
    home: join(root, 'home'),
    shellOverride: '/bin/bash --noprofile --norc',
    shellEnv: env,
    loginEnv: env,
    host: { killGraceMs: 300 },
  });
  cores.push(core);
  return new Agent(core, core.model.listSessions(undefined)[0]!.id);
}

describe.runIf(process.platform !== 'win32')('the status a program states (real bash)', () => {
  it('answers the support query of a program', async () => {
    const agent = await setup();
    await agent.core.host.get(agent.id)!.whenReady();
    agent.type(`printf '\\033]7501;?\\033\\\\'; IFS= read -rs -t 5 -d '\\' reply; echo "got <\${reply:1}>"`);
    await agent.text(/^got <\]7501;\?:states=idle,working,done,blocked,error:kinds=\S+$/m);
  });

  it('a program killed while it works leaves the session idle', async () => {
    const agent = await setup();
    const pid = await agent.start();
    await agent.state('working');
    expect(agent.status).toBe('working');
    process.kill(pid, 'SIGKILL');
    await vi.waitFor(() => expect(agent.status).toBe('idle'), TIMEOUT);
    expect(agent.statuses).toEqual(['working', 'idle']);
  });

  it('Ctrl+Z keeps the status, fg brings the stated one back, also with another line in between', async () => {
    const agent = await setup();
    await agent.start();
    await agent.state('working');
    agent.key('\x1a');
    await agent.text(/Stopped/);
    agent.type('echo between-$((40+2))');
    await agent.text(/^between-42$/m);
    expect(agent.statuses).toEqual(['working']);
    // What `fg` brings back shows after another status.
    agent.core.model.setStatus({ session: agent.id, state: 'done' });
    agent.type('fg');
    await vi.waitFor(() => expect(agent.status).toBe('working'), TIMEOUT);
    await agent.state('idle');
    expect(agent.statuses).toEqual(['working', 'done', 'working', 'idle']);
  });

  it('a resumed program that is killed leaves the session idle', async () => {
    const agent = await setup();
    const pid = await agent.start();
    await agent.state('working');
    agent.key('\x1a');
    await agent.text(/Stopped/);
    agent.type('fg');
    // The status stays through the stop: the script's next statement shows that it goes on.
    await agent.state('working');
    process.kill(pid, 'SIGKILL');
    await vi.waitFor(() => expect(agent.status).toBe('idle'), TIMEOUT);
    expect(agent.statuses).toEqual(['working', 'idle']);
  });

  it('session.wait returns the stated done, also after the idle that follows it', async () => {
    const agent = await setup();
    await agent.start();
    const wait = agent.wait('done', 'blocked');
    await agent.state('idle', 'working');
    expect(wait.settled()).toBe(false);
    await agent.state('done');
    expect(await wait.result).toEqual({ status: 'done' });
    await agent.state('idle');
    expect(agent.status).toBe('idle');
    expect(await agent.wait('done', 'blocked', 'idle').result).toEqual({ status: 'done' });
  });

  it('session.wait with idle passes over a starting agent, also after its trust question, and returns for a stopped turn', async () => {
    for (const start of [['idle'], ['blocked', 'clear', 'idle']]) {
      const agent = await setup();
      await agent.start();
      const wait = agent.wait('done', 'error', 'idle');
      await agent.state(...start);
      expect(agent.status).toBe('idle');
      await agent.state('working');
      expect(wait.settled(), start.join()).toBe(false);
      await agent.state('idle');
      expect(await wait.result).toEqual({ status: 'idle' });
    }
  });

  it('session.wait with blocked returns for a trust question, and no more once it is answered', async () => {
    const agent = await setup();
    await agent.start();
    const asked = agent.wait('blocked');
    await agent.state('blocked');
    expect(await asked.result).toEqual({ status: 'blocked' });
    await agent.state('clear', 'idle');
    const wait = agent.wait('blocked', 'done');
    await agent.state('working');
    expect(wait.settled()).toBe(false);
    await agent.state('done');
    expect(await wait.result).toEqual({ status: 'done' });
  });

  it('session.wait with idle returns for a denial after the user opened the blocked session, or an agent pressed a key in it', async () => {
    for (const answer of ['markSeen', 'press'] as const) {
      const agent = await setup();
      await agent.start();
      await agent.state('idle', 'working', 'blocked');
      if (answer === 'markSeen') await agent.core.dispatch('session.markSeen', { session: agent.id });
      else await agent.core.dispatch('session.press', { session: agent.id, key: 'down' });
      expect(agent.status).toBe('idle');
      const wait = agent.wait('done', 'error', 'idle');
      await Promise.resolve();
      expect(wait.settled(), answer).toBe(false);
      await agent.state('idle');
      expect(await wait.result).toEqual({ status: 'idle' });
    }
  });

  it('a done stated first (claude attach to a finished session) is no news', async () => {
    const agent = await setup();
    await agent.start();
    const wait = agent.wait('done', 'idle');
    await agent.state('clear', 'done');
    expect(agent.statuses).toEqual([]);
    await agent.state('working');
    expect(wait.settled()).toBe(false);
    await agent.state('done');
    expect(await wait.result).toEqual({ status: 'done' });
  });
});
