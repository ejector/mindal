// The Claude usage rules (src/core/usage.ts): status line parsing, the merge of reports, the
// countdown format and what the usage bar shows.
import { describe, expect, it } from 'vitest';
import { filledSegments, formatRemaining, mergeWindow, SAME_WINDOW_SECONDS, toUsageWindow, usageFromStatusLine, windowView } from '../../src/core/usage';

const NOW = 1_800_000_000;

describe('formatRemaining', () => {
  it('shows the two largest units, from the largest that is not zero', () => {
    expect(formatRemaining(86_400 + 4 * 3600 + 15 * 60)).toBe('1d 4h');
    expect(formatRemaining(2 * 86_400)).toBe('2d 0h');
    expect(formatRemaining(2 * 3600 + 15 * 60 + 59)).toBe('2h 15m');
    expect(formatRemaining(3600)).toBe('1h 0m');
    expect(formatRemaining(15 * 60 + 30)).toBe('15m 30s');
    expect(formatRemaining(60)).toBe('1m 0s');
    expect(formatRemaining(59.9)).toBe('59s');
    expect(formatRemaining(0)).toBe('0s');
    expect(formatRemaining(-5)).toBe('0s');
  });
});

describe('toUsageWindow', () => {
  it('takes numbers, clamps the percentage and rejects anything else', () => {
    expect(toUsageWindow({ usedPercentage: 23.5, resetsAt: NOW })).toEqual({ usedPercentage: 23.5, resetsAt: NOW });
    expect(toUsageWindow({ usedPercentage: 140, resetsAt: NOW })).toEqual({ usedPercentage: 100, resetsAt: NOW });
    expect(toUsageWindow({ usedPercentage: -1, resetsAt: NOW })).toEqual({ usedPercentage: 0, resetsAt: NOW });
    expect(toUsageWindow({ usedPercentage: '23', resetsAt: NOW })).toBeNull();
    expect(toUsageWindow({ usedPercentage: 1, resetsAt: 0 })).toBeNull();
    expect(toUsageWindow({ usedPercentage: Number.NaN, resetsAt: NOW })).toBeNull();
    expect(toUsageWindow(null)).toBeNull();
  });
});

describe('usageFromStatusLine', () => {
  it("reads Claude Code's rate_limits", () => {
    const input = {
      model: { id: 'x' },
      rate_limits: {
        five_hour: { used_percentage: 23.5, resets_at: NOW + 100 },
        seven_day: { used_percentage: 41.2, resets_at: NOW + 1000 },
      },
    };
    expect(usageFromStatusLine(input)).toEqual({
      fiveHour: { usedPercentage: 23.5, resetsAt: NOW + 100 },
      sevenDay: { usedPercentage: 41.2, resetsAt: NOW + 1000 },
    });
  });

  it('keeps a window that is there without the one that is not', () => {
    expect(usageFromStatusLine({ rate_limits: { seven_day: { used_percentage: 5, resets_at: NOW } } })).toEqual({ sevenDay: { usedPercentage: 5, resetsAt: NOW } });
  });

  it('is null without rate_limits or usable windows', () => {
    expect(usageFromStatusLine({ model: {} })).toBeNull();
    expect(usageFromStatusLine({ rate_limits: {} })).toBeNull();
    expect(usageFromStatusLine({ rate_limits: { five_hour: { used_percentage: 'a', resets_at: 1 } } })).toBeNull();
    expect(usageFromStatusLine('text')).toBeNull();
    expect(usageFromStatusLine(null)).toBeNull();
  });
});

describe('mergeWindow', () => {
  const kept = { usedPercentage: 40, resetsAt: NOW + 3600 };

  it('takes the first report and replaces a window that is over', () => {
    const incoming = { usedPercentage: 10, resetsAt: NOW + 100 };
    expect(mergeWindow(null, incoming, NOW)).toEqual(incoming);
    expect(mergeWindow({ usedPercentage: 90, resetsAt: NOW - 1 }, incoming, NOW)).toEqual(incoming);
  });

  it('ignores a report of a window that is already over', () => {
    expect(mergeWindow(kept, { usedPercentage: 99, resetsAt: NOW }, NOW)).toBe(kept);
    expect(mergeWindow(null, { usedPercentage: 99, resetsAt: NOW - 5 }, NOW)).toBeNull();
  });

  it('keeps the higher usage of the same window: an idle session reports what it saw earlier', () => {
    expect(mergeWindow(kept, { usedPercentage: 30, resetsAt: NOW + 3600 }, NOW)).toEqual(kept);
    expect(mergeWindow(kept, { usedPercentage: 55, resetsAt: NOW + 3610 }, NOW)).toEqual({ usedPercentage: 55, resetsAt: NOW + 3610 });
  });

  it('takes a later window and ignores an earlier one', () => {
    const later = { usedPercentage: 2, resetsAt: kept.resetsAt + SAME_WINDOW_SECONDS + 1 };
    expect(mergeWindow(kept, later, NOW)).toEqual(later);
    const earlier = { usedPercentage: 2, resetsAt: kept.resetsAt + 5 * 3600 };
    expect(mergeWindow(earlier, kept, NOW)).toBe(earlier);
  });
});

describe('windowView', () => {
  it('is empty without a report', () => {
    expect(windowView(null, NOW)).toEqual({ state: 'none', left: 0, label: '—' });
  });

  it('shows the part left, its level and the countdown', () => {
    expect(windowView({ usedPercentage: 42, resetsAt: NOW + 2 * 3600 + 15 * 60 }, NOW)).toMatchObject({ state: 'active', left: expect.closeTo(0.58), label: '2h 15m', level: 'ok' });
    expect(windowView({ usedPercentage: 75, resetsAt: NOW + 59 }, NOW)).toMatchObject({ left: 0.25, label: '59s', level: 'low' });
    expect(windowView({ usedPercentage: 90, resetsAt: NOW + 60 }, NOW)).toMatchObject({ label: '1m 0s', level: 'critical' });
  });

  it('is full with no countdown once the reset time has passed', () => {
    expect(windowView({ usedPercentage: 90, resetsAt: NOW }, NOW)).toMatchObject({ state: 'reset', left: 1, label: '—', level: 'ok' });
  });
});

describe('filledSegments', () => {
  it('rounds, and shows anything left as at least one segment', () => {
    expect(filledSegments(1, 20)).toBe(20);
    expect(filledSegments(0.58, 20)).toBe(12);
    expect(filledSegments(0.01, 20)).toBe(1);
    expect(filledSegments(0, 20)).toBe(0);
  });
});
