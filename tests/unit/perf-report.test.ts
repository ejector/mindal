import { describe, expect, it } from 'vitest';
import { HEADER, cpuSeconds, formatTable, phaseRow, summarize } from '../perf/report';

const MiB = 1024 * 1024;

describe('perf report', () => {
  it('converts main\'s raw measurements', () => {
    const result = summarize('heavy', {
      delayNs: { p50: 10_500_000, p99: 25_000_000, max: 80_000_000 },
      resolutionMs: 10,
      rssBytes: [200 * MiB, 260 * MiB, 240 * MiB],
      cpuMicros: 15_000_000,
      elapsedMs: 30_000,
      appKiB: 512 * 1024,
      hosts: { cpuMicros: 6_000_000, rssKiB: 100 * 1024 },
    });
    expect(result).toEqual({
      name: 'heavy',
      seconds: 30,
      delayMs: { p50: 0.5, p99: 15, max: 70 },
      rssMiB: { start: 200, max: 260, end: 240 },
      cpuPercent: 50,
      appMiB: 512,
      hosts: { cpuPercent: 20, MiB: 100 },
    });
    expect(phaseRow(result)).toEqual(['heavy', '30.0', '0.5', '15.0', '70.0', '200/260/240', '50', '512', '20', '100']);
  });

  it('survives an empty phase', () => {
    const result = summarize('empty', { delayNs: { p50: 0, p99: 0, max: 0 }, resolutionMs: 10, rssBytes: [], cpuMicros: 0, elapsedMs: 0, appKiB: 0, hosts: { cpuMicros: 0, rssKiB: 0 } });
    expect(result.rssMiB).toEqual({ start: 0, max: 0, end: 0 });
    expect(result.cpuPercent).toBe(0);
    expect(result.delayMs).toEqual({ p50: 0, p99: 0, max: 0 });
  });

  it('reads the CPU times of ps', () => {
    expect(['0:01.25', '1:02:03', '2-00:00:01'].map(cpuSeconds)).toEqual([1.25, 3723, 172_801]);
  });

  it('pads the table\'s columns', () => {
    expect(formatTable(['a', 'long header'], [['wide cell', 'x'], ['b']])).toBe(
      ['a          long header', '---------  -----------', 'wide cell  x', 'b'].join('\n'),
    );
    expect(HEADER).toHaveLength(phaseRow(summarize('x', { delayNs: { p50: 0, p99: 0, max: 0 }, resolutionMs: 10, rssBytes: [1], cpuMicros: 0, elapsedMs: 1, appKiB: 0, hosts: { cpuMicros: 0, rssKiB: 0 } })).length);
  });
});
