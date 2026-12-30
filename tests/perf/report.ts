// Numbers and the printed table of the performance check (`npm run perf`, perf.spec.ts). Kept
// free of Playwright and Electron so the unit tests can check it.

/** What main measured during one phase (raw units, as `measurePhase` in perf.spec.ts returns them). */
export interface PhaseSample {
  /**
   * Event-loop delay percentiles and maximum from `monitorEventLoopDelay`, in nanoseconds. Its
   * timer fires every `resolutionMs`, and it records the whole interval between two firings.
   */
  delayNs: { p50: number; p99: number; max: number };
  resolutionMs: number;
  /** Main's RSS in bytes, sampled every second (the first sample at the phase's start). */
  rssBytes: number[];
  /** Main's CPU time during the phase (`process.cpuUsage` delta), in microseconds. */
  cpuMicros: number;
  /** The phase's length in milliseconds. */
  elapsedMs: number;
  /** Working-set size of all the app's processes at the end (`app.getAppMetrics`), in KiB. */
  appKiB: number;
  /** The sessions' `mindal-host` processes: CPU time during the phase, in microseconds, and RSS at the end, in KiB. */
  hosts: { cpuMicros: number; rssKiB: number };
}

export interface PhaseResult {
  name: string;
  seconds: number;
  /** How late main's event loop ran a timer (the histogram's values minus its interval). */
  delayMs: { p50: number; p99: number; max: number };
  rssMiB: { start: number; max: number; end: number };
  /** Main's CPU use, in percent of one core. */
  cpuPercent: number;
  appMiB: number;
  /** All `mindal-host` processes together; CPU in percent of one core. */
  hosts: { cpuPercent: number; MiB: number };
}

const MiB = 1024 * 1024;

export function summarize(name: string, sample: PhaseSample): PhaseResult {
  const late = (ns: number) => Math.max(0, ns / 1e6 - sample.resolutionMs);
  const percent = (micros: number) => (sample.elapsedMs > 0 ? (micros / 1000 / sample.elapsedMs) * 100 : 0);
  const rss = sample.rssBytes.length > 0 ? sample.rssBytes : [0];
  return {
    name,
    seconds: sample.elapsedMs / 1000,
    delayMs: { p50: late(sample.delayNs.p50), p99: late(sample.delayNs.p99), max: late(sample.delayNs.max) },
    rssMiB: { start: rss[0]! / MiB, max: Math.max(...rss) / MiB, end: rss[rss.length - 1]! / MiB },
    cpuPercent: percent(sample.cpuMicros),
    appMiB: sample.appKiB / 1024,
    hosts: { cpuPercent: percent(sample.hosts.cpuMicros), MiB: sample.hosts.rssKiB / 1024 },
  };
}

/** The seconds of a CPU time as `ps` prints it: `[[dd-]hh:]mm:ss[.cc]`. */
export function cpuSeconds(time: string): number {
  const [clock = '', days = '0'] = time.split('-').reverse();
  return clock.split(':').reduce((sum, part) => sum * 60 + Number(part), 0) + Number(days) * 86_400;
}

export const HEADER = ['phase', 'seconds', 'loop delay p50 ms', 'p99 ms', 'max ms', 'main RSS MiB (start/max/end)', 'main CPU %', 'app MiB', 'hosts CPU %', 'hosts MiB'];

export function phaseRow(result: PhaseResult): string[] {
  const { rssMiB: rss } = result;
  return [
    result.name,
    result.seconds.toFixed(1),
    result.delayMs.p50.toFixed(1),
    result.delayMs.p99.toFixed(1),
    result.delayMs.max.toFixed(1),
    `${rss.start.toFixed(0)}/${rss.max.toFixed(0)}/${rss.end.toFixed(0)}`,
    result.cpuPercent.toFixed(0),
    result.appMiB.toFixed(0),
    result.hosts.cpuPercent.toFixed(0),
    result.hosts.MiB.toFixed(0),
  ];
}

/** A plain-text table: columns padded to their widest cell, a rule under the header. */
export function formatTable(header: string[], rows: string[][]): string {
  const widths = header.map((cell, i) => Math.max(cell.length, ...rows.map((row) => (row[i] ?? '').length)));
  const line = (cells: string[]) => widths.map((w, i) => (cells[i] ?? '').padEnd(w)).join('  ').trimEnd();
  return [line(header), widths.map((w) => '-'.repeat(w)).join('  '), ...rows.map(line)].join('\n');
}
