// An update of the installed app while programs run in its sessions, with the installers themselves:
// the version in `release/` and then the next one from `release/next/` (`npm run dist:next`). The
// programs go on, every `mindal status set` that one of them calls meanwhile ends well, and the last
// one is shown. Both versions have a `mindal-host` of their own: a session that goes on keeps the
// old one, and it is removed when no session needs it any more.
// The Windows installer and the .deb change the machine: they run only in CI.
import { execFile, spawn } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, test } from '@playwright/test';
import { createProcessTableReader } from '../../src/core/process-table';
import { askedQuestions, removeTempDir, screenshot, sessionRow, stubMessageBox, tempDir, type LaunchedApp } from '../e2e/helpers';
import { until, wait } from '../host-process';
import { endHosts } from '../leftovers';
import { sanitizedEnv } from '../test-env';
import { Agent, checkCopies, copies, launchPackaged, leave, mindal, processes, quarantine, release, sessions, stop } from './helpers';

const run = promisify(execFile);
const isCi = !!process.env.CI;
const nextRelease = join(release, 'next');

interface Installation {
  executable: string;
  /** Installs what is in this folder over what is there. */
  install: (from: string) => Promise<void>;
  /** The installer runs while the app does. */
  isOverRunning?: boolean;
  /** Runs when the app has quit and is about to be replaced. */
  checkClosed?: (agent: Agent) => Promise<void>;
  remove?: () => Promise<void>;
}

const fileIn = (folder: string, name: RegExp): string => join(folder, readdirSync(folder).find((file) => name.test(file))!);

/** The ways of installing on this system; each gets a folder of its own. */
const ways: Record<string, (folder: string) => Installation> = {
  darwin: {
    'the .dmg': (folder: string): Installation => {
      const app = join(folder, 'Mindal.app');
      return {
        executable: join(app, 'Contents', 'MacOS', 'Mindal'),
        install: async (from) => {
          const mounted = join(folder, 'mounted');
          await run('hdiutil', ['attach', '-nobrowse', '-readonly', '-mountpoint', mounted, fileIn(from, /\.dmg$/)]);
          try {
            rmSync(app, { recursive: true, force: true });
            await run('ditto', [join(mounted, 'Mindal.app'), app]);
          } finally {
            await run('hdiutil', ['detach', mounted, '-force']);
          }
          // A marked program that is started brings up a question of macOS: only where nobody sees it.
          quarantine(isCi ? app : join(app, 'Contents', 'Resources'));
        },
      };
    },
  },
  linux: {
    'the AppImage': (folder: string): Installation => {
      const image = join(folder, 'Mindal.AppImage');
      const isMounted = (): boolean => /\.mount_Mindal/.test(readFileSync('/proc/mounts', 'utf8'));
      return {
        executable: image,
        install: async (from) => {
          copyFileSync(fileIn(from, /\.AppImage$/), `${image}.new`);
          chmodSync(`${image}.new`, 0o755);
          renameSync(`${image}.new`, image);
        },
        checkClosed: async (agent) => {
          await until('its disk image is gone', () => !isMounted());
          for (const pid of [agent.pid, agent.hostPid]) {
            for (const name of ['environ', 'maps']) expect(readFileSync(`/proc/${pid}/${name}`, 'latin1'), name).not.toContain('.mount_');
          }
          const list = await mindal(agent.dataDir, ['session', 'list']);
          expect(list).toMatchObject({ code: 4, stderr: expect.stringContaining('Mindal is not running') });
        },
      };
    },
    'the .deb': (): Installation => ({
      executable: '/opt/Mindal/mindal',
      install: async (from) => {
        await run('sudo', ['apt-get', 'install', '-y', '--reinstall', '--allow-downgrades', fileIn(from, /\.deb$/)]);
      },
      isOverRunning: true,
      remove: async () => {
        await run('sudo', ['apt-get', 'remove', '-y', 'mindal']);
      },
    }),
  },
  win32: {
    'the installer': (folder: string): Installation => {
      const installed = join(folder, 'app');
      const options = { env: sanitizedEnv(), windowsVerbatimArguments: true };
      return {
        executable: join(installed, 'Mindal.exe'),
        install: async (from) => {
          // As a user starts it, without `--updated`; NSIS wants `/D` last and without quotes.
          await run(fileIn(from, /^Mindal-Setup-.*\.exe$/), ['/S', '/currentuser', `/D=${installed}`], { ...options, timeout: 180_000 });
        },
        isOverRunning: true,
        remove: async () => {
          const uninstaller = readdirSync(installed).find((name) => /^Uninstall.*\.exe$/.test(name))!;
          // `_?=` makes it wait until it is done instead of going on from a copy of itself.
          await run(join(installed, uninstaller), ['/S', '/currentuser', `_?=${installed}`], options);
        },
      };
    },
  },
}[process.platform as 'darwin' | 'linux' | 'win32'];

const versionIn = ({ app }: LaunchedApp): Promise<string> => app.evaluate(({ app: electronApp }) => electronApp.getVersion());

/** The command line of a process. */
async function commandLine(pid: number): Promise<string> {
  const table = await createProcessTableReader().read();
  return table!.find((entry) => entry.pid === pid)!.commandLine;
}

/**
 * How the installer closes the app on Windows: it ends the processes that run from the app's folder,
 * and where PowerShell cannot be used it first asks the windows of `Mindal.exe` to close. That hides
 * the window as ever: a question would keep the installer waiting for somebody to answer it.
 */
async function askToClose({ app }: LaunchedApp): Promise<void> {
  await stubMessageBox(app, null);
  await run('taskkill', ['/IM', 'Mindal.exe']);
  await until('the window is hidden', () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().every((window) => !window.isVisible())));
  await wait(1000);
  expect(await askedQuestions(app)).toEqual([]);
}

for (const [way, make] of Object.entries(ways)) {
  test(`an update with ${way} while programs run`, async () => {
    test.setTimeout(600_000);
    test.skip(!isCi && !existsSync(nextRelease), 'there is no second version: npm run dist:next');
    const folder = tempDir('mindal-update-');
    const dataDir = join(folder, 'data');
    const installation = make(folder);
    test.skip(!isCi && !!installation.isOverRunning, 'it changes the machine: only in CI');
    let launched: LaunchedApp | null = null;
    const launch = async (): Promise<LaunchedApp> => (launched = await launchPackaged(installation.executable, dataDir));
    try {
      await installation.install(release);
      await launch();
      const version = await versionIn(launched!);
      const first = await Agent.start(launched!, dataDir, 'first', true);
      const { hostPid } = first;
      const [old] = copies(dataDir);
      expect(copies(dataDir)).toEqual([old]);
      await first.callsMore(3);

      if (process.platform === 'win32') {
        await askToClose(launched!);
        const closed = launched!.app.waitForEvent('close');
        // The app's program without a window, as the shims start it for the CLI: it would keep its file in use.
        const env = { ...sanitizedEnv(), ELECTRON_RUN_AS_NODE: '1' };
        const other = spawn(installation.executable, ['-e', 'setInterval(() => {}, 1000)'], { env, stdio: 'ignore' });
        const otherClosed = new Promise((resolve) => other.once('exit', resolve));
        try {
          await installation.install(nextRelease);
          await closed;
          await Promise.race([otherClosed, wait(5_000)]);
          expect(other.exitCode !== null || other.signalCode !== null, 'the installer ends every process of the app').toBe(true);
        } finally {
          other.kill();
        }
      } else {
        // The files of an app that runs can be replaced here; it goes on until the user quits it.
        if (installation.isOverRunning) await installation.install(nextRelease);
        await leave(launched!);
      }
      launched = null;
      expect(processes.alive([first.pid, hostPid]), 'the program and its host go on').toEqual([first.pid, hostPid]);
      // Mindal is closed.
      await first.callsMore(3);
      if (!installation.isOverRunning) {
        await installation.checkClosed?.(first);
        await installation.install(nextRelease);
      }

      await launch();
      expect(await versionIn(launched!)).not.toBe(version);
      const second = await Agent.start(launched!, dataDir, 'second');
      await first.callsMore(3);
      expect(processes.alive([first.pid, hostPid])).toEqual([first.pid, hostPid]);
      expect(first.hostPid).toBe(hostPid);
      const [fresh, ...others] = copies(dataDir).filter((name) => name !== old);
      expect([copies(dataDir).includes(old!), others]).toEqual([true, []]);
      expect(await commandLine(hostPid)).toContain(old);
      expect(await commandLine(second.hostPid)).toContain(fresh);
      checkCopies(dataDir);

      const calls = await first.endCalls();
      test.info().annotations.push({ type: 'calls', description: `${calls.length}, the longest ${Math.max(...calls.map(({ ms }) => ms))} ms` });
      expect(calls.filter(({ code, output }) => code !== 0 || output !== '')).toEqual([]);
      const shown = (await sessions(dataDir)).find(({ id }) => id === first.id)!.status;
      expect(shown).toMatchObject({ state: 'working', msg: `step ${calls.length}` });
      await expect(sessionRow(launched!.window, 'first')).toContainText(`step ${calls.length}`);
      await first.expectNoGap(launched!);
      await screenshot(launched!.window, `packaged-update-${way.replace(/\W+/g, '-')}`);

      // The shell that the first start made goes on in an old host too: Leave Running keeps every session.
      for (const { id } of await sessions(dataDir)) if (id !== second.id) expect((await mindal(dataDir, ['session', 'close', id])).code).toBe(0);
      await processes.untilEnded([first.pid, hostPid]);
      await until('the old hosts are gone', () => readdirSync(join(dataDir, 'hosts')).filter((name) => name.endsWith('.json')).length === 1);
      await leave(launched!);
      launched = null;
      await launch();
      await second.expectNoGap(launched!);
      expect(copies(dataDir)).toEqual([fresh]);
      const { pid } = second;
      await stop(launched!);
      launched = null;
      await processes.untilEnded([pid]);
    } finally {
      // Where the test failed.
      if (launched) await stop(launched).catch(console.error);
      await endHosts(dataDir).catch(console.error);
      await installation.remove?.().catch(console.error);
      removeTempDir(folder);
    }
  });
}
