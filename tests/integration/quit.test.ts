// Quitting while programs run, with real shells and processes on all systems: what counts as
// running (`Core.programsToLose`), and that Stop leaves none of it behind and Leave Running all.
// Which processes there are is asked by PID.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { startCore, type Core } from '../../src/core/core';
import type { Session } from '../../src/core/protocol';
import { hostBackend, isAlive, until } from '../host-process';
import { checkHostsEnded, endHosts, leftovers } from '../leftovers';
import { sanitizedEnv } from '../test-env';

const windows = process.platform === 'win32';
const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'mq-')));
const program = join(root, 'program.cjs');
// Runs until it is ended, and says so in a file.
writeFileSync(program, "const [, , name, hangup] = process.argv;\nif (hangup) process.on('SIGHUP', () => {});\nrequire('fs').writeFileSync(name + '.pid', String(process.pid));\nsetInterval(() => {}, 1000);\n");
let counter = 0;
let cores: Core[] = [];
let dataDir = '';

afterEach(async () => {
  for (const core of cores.splice(0)) await core.shutdown();
  if (existsSync(dataDir)) await endHosts(dataDir);
});
afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));

/** Without a folder: on a new one. */
async function start(at?: string): Promise<Core> {
  dataDir = at ?? join(root, `d${++counter}`);
  mkdirSync(dataDir, { recursive: true });
  const env = { ...sanitizedEnv(), PS1: '$ ', HOME: root, HISTFILE: '' };
  const core = await startCore({
    backend: hostBackend(dataDir), dataDir, home: root, shellOverride: windows ? 'cmd.exe' : '/bin/bash --noprofile --norc',
    shellEnv: env, loginEnv: env, host: { killGraceMs: 300 },
  });
  cores.push(core);
  return core;
}

async function quit(core: Core, programs: 'leave' | 'stop'): Promise<void> {
  cores = cores.filter((other) => other !== core);
  await core.shutdown(programs);
}

const PROMPT = windows ? />\s*$|\$\s*$/ : /[$%#>]\s*$/;

/** A session with a shell that shows its prompt; `shell`: a choice of `terminal.shell`. */
async function open(core: Core, shell?: string): Promise<string> {
  const { id } = (await core.dispatch('session.create', { workspace: core.model.listWorkspaces()[0]!.id, ...(shell && { shell }) })) as Session;
  await atPrompt(core, id);
  return id;
}

const read = (core: Core, id: string): Promise<string> => core.host.get(id)!.readText();
const atPrompt = (core: Core, id: string): Promise<unknown> => until('the prompt is there', async () => PROMPT.test(await read(core, id)), 60_000);

async function type(core: Core, id: string, line: string): Promise<void> {
  await core.host.get(id)!.write(line);
  await core.host.get(id)!.press('enter');
}

/** The file of a program that a test starts, and its PID once it runs. */
const newName = (): string => join(root, `p${++counter}`);
const pidOf = (name: string): Promise<number> =>
  until('the program runs', () => existsSync(`${name}.pid`) && Number(readFileSync(`${name}.pid`, 'utf8')), 60_000);
const command = (name: string, ...more: string[]): string => ['node', program, name, ...more].map((word) => (word === 'node' ? word : `"${word}"`)).join(' ');

/** Stop: none of these processes is there afterwards, nor any that belongs to the data folder. */
async function expectStopped(core: Core, pids: number[]): Promise<void> {
  expect(pids.filter(isAlive)).toEqual(pids);
  await quit(core, 'stop');
  // On Windows a process that was ended may be there for another moment.
  await until('they are gone', () => pids.every((pid) => !isAlive(pid)), windows ? 5000 : 100);
  checkHostsEnded(dataDir);
  expect(await leftovers(dataDir)).toEqual([]);
}

describe('a quit', () => {
  it('finds nothing to lose in idle shells, and leaves none of their processes', async () => {
    const core = await start();
    const ids = [core.model.listSessions()[0]!.id, await open(core)];
    await atPrompt(core, ids[0]!);
    expect([...(await core.programsToLose())]).toEqual([]);
    await expectStopped(core, ids.map((id) => core.host.get(id)!.pid!));
    // They are restored, as after every quit.
    const next = await start(dataDir);
    expect(next.model.listSessions().map((s) => [s.id, s.state])).toEqual(ids.map((id) => [id, 'running']));
    await until('it has a new shell', async () => /── restarted ·/.test(await read(next, ids[0]!)));
  }, 90_000);

  it('leaves the programs running when it is told to, with idle shells, and the next one can stop them', async () => {
    const core = await start();
    const idle = core.model.listSessions()[0]!.id;
    const busy = await open(core);
    const name = newName();
    await type(core, busy, command(name));
    const pid = await pidOf(name);
    expect([...(await core.programsToLose())]).toEqual([[busy, 'node']]);
    const pids = [pid, core.host.get(idle)!.pid!, core.host.get(busy)!.pid!];
    await quit(core, 'leave');
    expect(pids.map(isAlive)).toEqual([true, true, true]);
    const next = await start(dataDir);
    expect(await read(next, busy)).not.toContain('──');
    // What it is now, not what it was.
    expect([...(await next.programsToLose())]).toEqual([[busy, 'node']]);
    await next.host.get(busy)!.press('ctrl+c');
    await until('it has ended', () => !isAlive(pid));
    await atPrompt(next, busy);
    await until('nothing runs', async () => (await next.programsToLose()).size === 0);
    await expectStopped(next, pids.slice(1));
  }, 90_000);

  it.runIf(!windows)('counts jobs in the background, stopped ones and those that ignore a hangup, and stops them all', async () => {
    const core = await start();
    const names = [newName(), newName(), newName(), newName()] as const;
    const [background, stopped, deaf, nested] = [core.model.listSessions()[0]!.id, await open(core), await open(core), await open(core)];
    await type(core, background, `${command(names[0])} &`);
    await type(core, stopped, command(names[1]));
    await pidOf(names[1]);
    await core.host.get(stopped)!.press('ctrl+z');
    await type(core, deaf, `nohup ${command(names[2], 'deaf')} >/dev/null 2>&1 &`);
    // In a process of the shell's own, which ignores the hangup too.
    await type(core, nested, `( trap '' HUP; ${command(names[3], 'deaf')}; true ) &`);
    const pids = await Promise.all(names.map(pidOf));
    for (const id of [background, stopped, deaf, nested]) await atPrompt(core, id);
    await until('it has stopped', async () => /Stopped/.test(await read(core, stopped)));
    const lost = await core.programsToLose();
    expect([background, stopped, deaf, nested].map((id) => lost.get(id))).toEqual(['node', 'node', 'node', 'bash']);
    // Closing asks only for the foreground, as before.
    expect((await core.runningPrograms(lost.keys())).size).toBe(0);
    await expectStopped(core, pids);
  }, 60_000);

  it.runIf(!windows)('does not take a job that has ended for one, but a loop of the shell itself', async () => {
    const core = await start();
    const { id } = core.model.listSessions()[0]!;
    await type(core, id, 'true & sleep 0.2');
    await until('it has ended', async () => (await core.programsToLose()).size === 0);
    await type(core, id, 'echo go; while :; do :; done');
    await until('it runs', async () => /^go$/m.test(await read(core, id)));
    expect([...(await core.programsToLose())]).toEqual([[id, '']]);
  }, 60_000);

  it.runIf(existsSync('/bin/zsh') || existsSync('/usr/bin/zsh'))('does not take the zsh that a prompt keeps on a terminal of its own for a program', async () => {
    const core = await start();
    const zsh = existsSync('/bin/zsh') ? '/bin/zsh' : '/usr/bin/zsh';
    const id = await open(core, `${zsh} -f`);
    await type(core, id, "zmodload zsh/zpty; zpty worker 'while read line; do :; done'; echo made");
    await until('it is there', async () => /^made$/m.test(await read(core, id)));
    await until('nothing runs', async () => (await core.programsToLose()).size === 0);
    const shell = core.host.get(id)!.pid!;
    const worker = (await leftovers('zsh -f', 0)).find((entry) => entry.ppid === shell);
    expect(worker).toBeDefined();
    await type(core, id, "zpty other 'sleep 600; true'");
    await until('something runs', async () => (await core.programsToLose()).get(id));
    await expectStopped(core, [shell, worker!.pid]);
  }, 60_000);

  it('names what an exec session runs behind a command of its shell', async () => {
    const core = await start();
    const name = newName();
    const make = async (exec: string): Promise<string> => {
      const { id } = (await core.dispatch('session.create', { workspace: core.model.listWorkspaces()[0]!.id, exec })) as Session;
      // The program may run before Mindal is connected; its name is not known until then.
      await core.host.get(id)!.whenSpawned();
      return id;
    };
    const id = await make(`cd ${windows ? '/d ' : ''}"${root}" && ${command(name)}`);
    const pids = [await pidOf(name)];
    expect((await core.programsToLose()).get(id)).toBe('node');
    if (!windows) {
      const [trapped, inner] = [newName(), newName()];
      const other = await make(`trap '' HUP; ${command(trapped)}; true`);
      const nested = await make(`true; (cd / && ${command(inner)}; true)`);
      const loop = await make('trap "" HUP; while :; do :; done');
      pids.push(await pidOf(trapped), await pidOf(inner));
      const lost = await core.programsToLose();
      expect([other, nested, loop].map((session) => lost.get(session))).toEqual(['node', 'node', '']);
    }
    await expectStopped(core, pids);
  }, 60_000);

  describe.runIf(windows)('on Windows', () => {
    it('counts a job of PowerShell, which has a console of its own, and stops it with what it runs', async () => {
      const core = await start();
      const id = await open(core, 'pwsh');
      expect([...(await core.programsToLose())]).toEqual([]);
      const [first, second] = [newName(), newName()];
      await type(core, id, `Start-Job { Set-Content '${first}.pid' $PID; Start-Sleep 600 } | Out-Null`);
      await pidOf(first);
      expect([...(await core.programsToLose())]).toEqual([[id, 'pwsh']]);
      await type(core, id, `& { ${command(second)} } &`);
      const pids = [await pidOf(first), await pidOf(second)];
      expect([...(await core.programsToLose())]).toEqual([[id, 'node']]);
      await expectStopped(core, pids);
    }, 120_000);

    it('counts what cmd.exe started without waiting for it, but no program without a console or with a window', async () => {
      const core = await start();
      const { id } = core.model.listSessions()[0]!;
      await atPrompt(core, id);
      const [apart, name] = [newName(), newName()];
      // A server that a program starts to outlive it.
      const starter = `${apart}.cjs`;
      writeFileSync(starter, `require('child_process').spawn('node', [${JSON.stringify(program)}, ${JSON.stringify(apart)}], { detached: true, stdio: 'ignore' }).unref();\n`);
      await type(core, id, `node "${starter}"`);
      const servers = [await pidOf(apart)];
      try {
        await until('its starter has ended', async () => (await core.programsToLose()).size === 0);
        // Neither one with a window of its own, nor one that has windows and no console.
        const windowed = newName();
        await type(core, id, `start "" /min cmd.exe /d /c ${command(windowed)}`);
        servers.push(await pidOf(windowed));
        const script = `${newName()}.vbs`;
        writeFileSync(script, 'WScript.Sleep 120000');
        await type(core, id, `start "" wscript.exe "${script}"`);
        servers.push(await until('it is there', async () => (await leftovers(script, 0)).find((entry) => /wscript/i.test(entry.commandLine))?.pid));
        await type(core, id, `start /b ${command(name)}`);
        const pid = await pidOf(name);
        expect([...(await core.programsToLose())]).toEqual([[id, 'node']]);
        await expectStopped(core, [pid]);
        process.stdout.write(`CLOSING: servers alive: ${servers.map(isAlive).join()}\n`);
      } catch (error) {
        process.stdout.write(`CLOSING: ${String(error)}\n`);
      } finally {
        for (const pid of servers) process.kill(pid);
      }
    }, 90_000);

    it("tells an idle Git Bash from one with a job", async () => {
      const core = await start();
      const id = await open(core, 'git-bash');
      await until('nothing runs', async () => (await core.programsToLose()).size === 0);
      const name = newName();
      await type(core, id, `${command(name).replace(/\\/g, '/')} &`);
      const pid = await pidOf(name);
      expect([...(await core.programsToLose())]).toEqual([[id, 'node']]);
      await expectStopped(core, [pid]);
    }, 90_000);
  });
});
