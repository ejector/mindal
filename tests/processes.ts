// Processes that a test looks at or ends by their PID. The system gives a PID out again, on this
// machine to a program of its user, so a number alone says nothing once the process may have ended.
// A test notes a process while it certainly runs (`note`): with its start time on macOS and Linux, on
// Windows with the time of the note, by which it must have been made. Whatever is asked or done here
// is about exactly that process: whoever has its PID later is let alone, and a PID that was never
// noted is refused. A child of the test itself needs this only for `isAlive` and `untilEnded`:
// `ChildProcess.kill()` never signals a child whose end was told.
import { execFile, execFileSync } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';

const windows = process.platform === 'win32';
const wait = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

// From the repository's root, where every test runner starts: Playwright and vitest name the folder
// of a file in different ways.
export const HOST_PROGRAM = resolve('out', 'host', windows ? 'mindal-host.exe' : 'mindal-host');

/** How often it is asked, while a process is waited for, whether its PID is still its own: on Windows that starts a program. */
const ASK_AGAIN_MS = windows ? 1000 : 0;

/** What the system says of a process, except on Windows. */
interface Row {
  parent: number;
  /** With the PID it tells a process from every other one. */
  start: string;
  commandLine: string;
}

interface Noted {
  pid: number;
  /** What shows that a process with this PID is this one; null: it had ended when it was to be noted. */
  proof: string | null;
}

/** What is known of a process that is noted. */
export interface Known {
  /** The PID of the process that started it and waits for it. */
  parent?: number;
  /** A part of its command line. */
  commandLine?: string | undefined;
  /** For Windows, when the PID was certainly its own (ms since 1970), if that was before the note. */
  thereAt?: number;
}

/** The processes with these PIDs that are there, also those that have ended and are not waited for yet. Not for Windows. */
function look(pids: number[]): Map<number, Row> {
  const rows = new Map<number, Row>();
  if (pids.length === 0) return rows;
  if (process.platform === 'linux') {
    for (const pid of pids) {
      try {
        // `<pid> (<name>) <state> <parent> ...`; the start is the 22nd field, in ticks since the start of the system.
        const stat = readFileSync(`/proc/${pid}/stat`, 'latin1');
        const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
        rows.set(pid, { parent: Number(fields[1]), start: fields[19]!, commandLine: readFileSync(`/proc/${pid}/cmdline`, 'utf8').replaceAll('\0', ' ') });
      } catch (error) {
        if (!['ENOENT', 'ESRCH'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      }
    }
    return rows;
  }
  let output = '';
  try {
    // By its path: some tests take PATH away.
    output = execFileSync('/bin/ps', ['-ww', '-o', 'pid=,ppid=,lstart=,args=', '-p', pids.join(',')], { encoding: 'utf8', env: { LC_ALL: 'C', TZ: 'UTC' }, stdio: 'pipe' });
  } catch (error) {
    // It ends so when there is none of them.
    const { status, stdout, stderr } = error as { status?: number; stdout?: string; stderr?: string };
    if (status !== 1 || stdout || stderr) throw error;
  }
  for (const line of output.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\w+\s+\w+\s+\d+\s+[\d:]+\s+\d+)\s*(.*)$/.exec(line);
    if (match) rows.set(Number(match[1]), { parent: Number(match[2]), start: match[3]!, commandLine: match[4]! });
  }
  return rows;
}

/** Whether there is a process with this PID, whoever it is. */
function exists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: it is there, but somebody else's.
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/** Those of the processes that are still there. */
function running(processes: readonly Noted[]): Noted[] {
  // Most have ended, and that costs nothing to find out.
  const there = processes.filter(({ pid, proof }) => proof !== null && exists(pid));
  if (there.length === 0) return [];
  if (!windows) {
    const rows = look(there.map(({ pid }) => pid));
    return there.filter(({ pid, proof }) => rows.get(pid)?.start === proof);
  }
  const output = execFileSync(HOST_PROGRAM, ['--running', ...there.map(({ pid, proof }) => `${pid}:${proof}`)], { encoding: 'utf8', windowsHide: true });
  const pids = new Set(output.split('\n').filter(Boolean).map(Number));
  return there.filter(({ pid }) => pids.has(pid));
}

/** The processes of a test, by their PIDs. */
export class TestProcesses {
  private readonly noted = new Map<number, Noted>();

  /**
   * Notes a process and returns its PID. To be called as soon as the PID is known, while the process
   * certainly runs or has just ended. Throws where the system shows one that is not as `known` says
   * (only `thereAt` counts on Windows).
   */
  note(pid: number | null | undefined, known: Known = {}): number {
    // 0 and negative numbers mean the test's own process group, or others.
    if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 1) throw new Error(`${pid} is no PID of a program`);
    let proof: string | null;
    if (windows) proof = exists(pid) ? String(Math.ceil(known.thereAt ?? Date.now())) : null;
    else {
      const row = look([pid]).get(pid);
      // One that has ended and is not waited for yet has no command line any more.
      const isOther = known.commandLine !== undefined && !['', '<defunct>'].includes(row?.commandLine.trim() ?? '') && !row!.commandLine.includes(known.commandLine);
      if (row && ((known.parent !== undefined && row.parent !== known.parent) || isOther)) {
        throw new Error(`Process ${pid} is another one by now: ${JSON.stringify(row)}, not ${JSON.stringify(known)}`);
      }
      proof = row?.start ?? null;
    }
    this.noted.set(pid, { pid, proof });
    return pid;
  }

  private of(pids: readonly number[]): Noted[] {
    return pids.map((pid) => {
      const noted = this.noted.get(pid);
      if (!noted) throw new Error(`Process ${pid} was not noted: nobody knows whether it is the one that is meant`);
      return noted;
    });
  }

  /** Those of the processes that still run. */
  alive(pids: readonly number[]): number[] {
    return running(this.of(pids)).map(({ pid }) => pid);
  }

  isAlive(pid: number): boolean {
    return this.alive([pid]).length > 0;
  }

  /** Waits until all of them have ended. */
  async untilEnded(pids: readonly number[], timeoutMs = 20_000): Promise<void> {
    let left = this.of(pids);
    let asked = Date.now();
    for (const end = asked + timeoutMs; ; await wait(20)) {
      left = left.filter(({ pid, proof }) => proof !== null && exists(pid));
      const isOver = Date.now() > end;
      if (left.length > 0 && (isOver || Date.now() - asked >= ASK_AGAIN_MS)) {
        left = running(left);
        asked = Date.now();
      }
      if (left.length === 0) return;
      if (isOver) throw new Error(`Timed out waiting until these processes have ended: ${left.map(({ pid }) => pid).join(', ')}`);
    }
  }

  /** Sends a signal; throws when the process has ended. On Windows every signal ends it. */
  signal(pid: number, signal: NodeJS.Signals): void {
    const [noted] = running(this.of([pid]));
    if (!noted) throw new Error(`Process ${pid} has ended`);
    if (windows) execFileSync(HOST_PROGRAM, ['--end', String(pid), noted.proof!], { windowsHide: true });
    else process.kill(pid, signal);
  }

  /** Ends what still runs of all that were noted, waits until it is gone, and forgets them. Rejects when one stays. */
  async endAll(): Promise<void> {
    const all = [...this.noted.values()];
    await Promise.all(
      running(all).map(({ pid, proof }) => {
        if (windows) return new Promise<void>((done) => void execFile(HOST_PROGRAM, ['--end', String(pid), proof!], { windowsHide: true }, () => done()));
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // Gone meanwhile.
        }
        return undefined;
      }),
    );
    try {
      await this.untilEnded(all.map(({ pid }) => pid));
    } finally {
      this.noted.clear();
    }
  }
}

/** Prints who has a folder open on Windows, a program whose current folder it is included: PID, parent's PID, start and command line. */
const HOLDERS = `
Add-Type -Namespace Win -Name Native -MemberDefinition '
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] public static extern Microsoft.Win32.SafeHandles.SafeFileHandle CreateFileW(string path, uint access, uint share, IntPtr security, uint how, uint flags, IntPtr like);
  [DllImport("ntdll.dll")] public static extern int NtQueryInformationFile(Microsoft.Win32.SafeHandles.SafeFileHandle file, long[] status, long[] buffer, int length, int kind);'
$file = [Win.Native]::CreateFileW($env:TEST_FOLDER, 0x80, 7, [IntPtr]::Zero, 3, 0x02000000, [IntPtr]::Zero)
$list = [long[]]::new(4096)
$result = [Win.Native]::NtQueryInformationFile($file, [long[]]::new(2), $list, 32768, 47)
if ($result -ne 0) { "nobody can tell: {0:x}" -f $result }
else {
  $all = Get-CimInstance Win32_Process
  for ($i = 1; $i -le ($list[0] -band 0xffffffffL); $i++) {
    if ($list[$i] -eq $PID) { continue }
    $one = $all | Where-Object ProcessId -eq $list[$i]
    "$($list[$i]) $($one.ParentProcessId) $($one.CreationDate.ToString('HH:mm:ss.fff')) $($one.Name) $($one.CommandLine)"
  }
}`;

/** Who holds a folder, for a message. */
function holders(folder: string): Promise<string> {
  return new Promise((done) => {
    if (!windows) return done('');
    execFile('pwsh', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(HOLDERS, 'utf16le').toString('base64')], { encoding: 'utf8', windowsHide: true, timeout: 15_000, env: { ...process.env, TEST_FOLDER: folder } }, (error, stdout, stderr) =>
      done(stdout.trim() || (error ? `cannot be told: ${stderr || error.message}` : 'nobody any more')));
  });
}

/**
 * Removes a folder of a test. Windows refuses while a process has it as its current folder, which may
 * be so for a moment after the end was told. What takes longer is printed with who holds it: nobody
 * should.
 */
export async function removeFolder(path: string, timeoutMs = 20_000): Promise<void> {
  const begin = Date.now();
  let who: Promise<string> | null = null;
  for (; ; await wait(20)) {
    try {
      rmSync(path, { recursive: true, force: true });
      break;
    } catch (error) {
      const { path: at = path, message } = error as NodeJS.ErrnoException;
      if (Date.now() - begin > timeoutMs) throw new Error(`${message}\nHeld by: ${await holders(at)}`);
      if (Date.now() - begin > 200) who ??= holders(at).then((found) => `${message}\nHeld by: ${found}`);
    }
  }
  if (Date.now() - begin > 50) console.warn(`${path} could be removed only after ${Date.now() - begin} ms. ${(await who) ?? ''}`);
}
