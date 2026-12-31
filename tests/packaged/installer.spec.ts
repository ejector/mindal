// The Windows installer, run over an installed app while a `mindal-host` holds a program: the
// installation succeeds and the program goes on. The host runs from its copy in the data folder,
// as Mindal will start it, and was started by the installed app. Runs only in CI: it installs
// Mindal for the user of this machine.
import { execFile } from 'node:child_process';
import { copyFileSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, test } from '@playwright/test';
import { repoRoot, tempDir } from '../e2e/helpers';
import { HOST_PROGRAM, HostClient, startHostFrom, TO } from '../host-process';
import { removeFolder, TestProcesses } from '../processes';
import { sanitizedEnv } from '../test-env';

const run = promisify(execFile);

test.skip(process.platform !== 'win32' || !process.env.CI, 'the installer changes the machine: only in CI on Windows');

test('the Windows installer replaces the app while a host runs, and the host goes on', async () => {
  test.setTimeout(300_000);
  const release = join(repoRoot, 'release');
  const installer = join(release, readdirSync(release).find((name) => /^Mindal-Setup-.*\.exe$/.test(name))!);
  const folder = tempDir('mindal-installer-');
  const installed = join(folder, 'app');
  const install = (...options: string[]): Promise<unknown> =>
    // NSIS wants `/D` last and without quotes.
    run(installer, ['/S', '/currentuser', ...options, `/D=${installed}`], { env: sanitizedEnv(), windowsVerbatimArguments: true, timeout: 120_000 });
  await install();
  const app = join(installed, 'Mindal.exe');
  const archive = join(installed, 'resources', 'app.asar');
  const { size } = statSync(archive);

  const dataDir = join(folder, 'data');
  const program = join(dataDir, 'host', 'test', 'mindal-host.exe');
  mkdirSync(join(program, '..'), { recursive: true });
  copyFileSync(HOST_PROGRAM, program);
  const request = { program: process.execPath, args: [join(repoRoot, 'tests', 'integration', 'fixtures', 'host-program.mjs')], cwd: folder, env: sanitizedEnv() };
  const { starter, file } = await startHostFrom(app, dataDir, 's_test', request, program);
  const processes = new TestProcesses();
  const starterPid = processes.note(starter.pid);
  processes.note(file.pid);
  const { client, hello } = await HostClient.connect(file);
  const programPid = processes.note(hello.programPid as number);
  try {
    await client.printed(/ready/);
    client.input('count\r');
    await client.printed(/tick 10\b/);

    // An older version is installed: the installer has something to replace. The starter, which
    // is a process of the app, still runs, and the installer must close it.
    writeFileSync(archive, 'old');
    await install('--updated');
    expect(statSync(archive).size).toBe(size);
    expect((await run(app, ['-e', "process.stdout.write('it runs')"], { env: { ...sanitizedEnv(), ELECTRON_RUN_AS_NODE: '1' } })).stdout).toBe('it runs');
    expect(processes.isAlive(starterPid), 'the installer closed the app').toBe(false);

    expect(processes.isAlive(file.pid), 'the host goes on').toBe(true);
    expect(processes.isAlive(programPid), 'the program goes on').toBe(true);
    client.close();
    const later = (await HostClient.connect(file)).client;
    later.send(TO.WATCH, { on: true });
    const last = Number([...(await later.text()).matchAll(/tick (\d+)/g)].at(-1)![1]);
    await later.printed(new RegExp(`tick ${last + 5}\\b`));
    const ticks = [...(await later.text()).matchAll(/^tick (\d+)$/gm)].map((match) => Number(match[1]));
    expect(ticks).toEqual(ticks.map((_, n) => n + 1));
    later.input('\x03');
    await later.printed(/interrupted/);
    later.send(TO.END);
    await processes.untilEnded([file.pid, programPid]);
    expect(readdirSync(join(dataDir, 'hosts'))).toEqual([]);
  } finally {
    client.close();
    await processes.endAll();
    const uninstaller = readdirSync(installed).find((name) => /^Uninstall.*\.exe$/.test(name));
    // `_?=` makes it wait until it is done instead of going on from a copy of itself.
    if (uninstaller) await run(join(installed, uninstaller), ['/S', '/currentuser', `_?=${installed}`], { windowsVerbatimArguments: true }).catch(console.error);
    await removeFolder(folder);
  }
});
