import { describe, expect, it } from 'vitest';
import { COLUMN_CHANGE_INTERVAL_MS, ColumnPacer, type PacerClock } from '../../src/renderer/column-pacer';

/** A clock whose time moves only when the test says so; timers fire as it passes them. */
class FakeClock implements PacerClock {
  time = 1000;
  private timers = new Map<number, { at: number; callback: () => void }>();
  private next = 1;

  now(): number {
    return this.time;
  }
  setTimer(callback: () => void, ms: number): unknown {
    const id = this.next++;
    this.timers.set(id, { at: this.time + ms, callback });
    return id;
  }
  clearTimer(timer: unknown): void {
    this.timers.delete(timer as number);
  }
  get pending(): number {
    return this.timers.size;
  }
  advance(ms: number): void {
    this.time += ms;
    for (const [id, timer] of [...this.timers].sort((a, b) => a[1].at - b[1].at)) {
      if (timer.at > this.time || !this.timers.has(id)) continue;
      this.timers.delete(id);
      timer.callback();
    }
  }
}

function setup(): { clock: FakeClock; pacer: ColumnPacer; refits: number[] } {
  const clock = new FakeClock();
  const refits: number[] = [];
  const pacer = new ColumnPacer(clock, () => refits.push(clock.time));
  return { clock, pacer, refits };
}

describe('ColumnPacer', () => {
  it('lets every column change through when not pacing', () => {
    const { clock, pacer, refits } = setup();
    expect(pacer.mayChangeColumns()).toBe(true);
    expect(pacer.mayChangeColumns()).toBe(true);
    expect(clock.pending).toBe(0);
    expect(refits).toEqual([]);
  });

  it('lets the first change of a drag through at once', () => {
    const { pacer } = setup();
    pacer.setPacing(true);
    expect(pacer.mayChangeColumns()).toBe(true);
  });

  it('holds changes within the interval and refits once when it has passed', () => {
    const { clock, pacer, refits } = setup();
    pacer.setPacing(true);
    expect(pacer.mayChangeColumns()).toBe(true);
    clock.advance(16);
    expect(pacer.mayChangeColumns()).toBe(false);
    clock.advance(16);
    expect(pacer.mayChangeColumns()).toBe(false);
    expect(clock.pending).toBe(1);
    clock.advance(COLUMN_CHANGE_INTERVAL_MS - 33);
    expect(refits).toEqual([]);
    clock.advance(1);
    expect(refits).toEqual([1000 + COLUMN_CHANGE_INTERVAL_MS]);
    // The refit asks again: the interval has passed, so the change goes through.
    expect(pacer.mayChangeColumns()).toBe(true);
    expect(pacer.mayChangeColumns()).toBe(false);
  });

  it('lets a change through once the interval has passed since the last one', () => {
    const { clock, pacer } = setup();
    pacer.setPacing(true);
    expect(pacer.mayChangeColumns()).toBe(true);
    clock.advance(COLUMN_CHANGE_INTERVAL_MS);
    expect(pacer.mayChangeColumns()).toBe(true);
    expect(clock.pending).toBe(0);
  });

  it('refits at once when the drag ends and drops the held refit', () => {
    const { clock, pacer, refits } = setup();
    pacer.setPacing(true);
    pacer.mayChangeColumns();
    clock.advance(10);
    expect(pacer.mayChangeColumns()).toBe(false);
    pacer.setPacing(false);
    expect(refits).toEqual([1010]);
    expect(clock.pending).toBe(0);
    expect(pacer.mayChangeColumns()).toBe(true);
    clock.advance(1000);
    expect(refits).toEqual([1010]);
  });

  it('starts a new drag without the last drag’s wait', () => {
    const { clock, pacer } = setup();
    pacer.setPacing(true);
    pacer.mayChangeColumns();
    pacer.setPacing(false);
    clock.advance(10);
    pacer.setPacing(true);
    expect(pacer.mayChangeColumns()).toBe(true);
  });

  it('ignores a repeated start or end', () => {
    const { pacer, refits } = setup();
    pacer.setPacing(false);
    expect(refits).toEqual([]);
    pacer.setPacing(true);
    pacer.mayChangeColumns();
    pacer.setPacing(true);
    expect(pacer.mayChangeColumns()).toBe(false);
  });

  it('gives every terminal of one pass the same answer: all change together, in the same interval', () => {
    const { clock, pacer, refits } = setup();
    pacer.setPacing(true);
    const pass = (): boolean[] => {
      const answers: boolean[] = [];
      pacer.pass(() => {
        answers.push(pacer.mayChangeColumns());
        answers.push(pacer.mayChangeColumns());
      });
      return answers;
    };
    expect(pass()).toEqual([true, true]);
    clock.advance(16);
    expect(pass()).toEqual([false, false]);
    expect(clock.pending).toBe(1);
    // The held refit fits both terminals again, in one pass: both change.
    clock.advance(COLUMN_CHANGE_INTERVAL_MS);
    expect(refits).toHaveLength(1);
    expect(pass()).toEqual([true, true]);
    // A pass inside a pass is the same pass; outside a pass every ask decides again.
    clock.advance(COLUMN_CHANGE_INTERVAL_MS);
    pacer.pass(() => {
      expect(pacer.mayChangeColumns()).toBe(true);
      pacer.pass(() => expect(pacer.mayChangeColumns()).toBe(true));
    });
    expect(pacer.mayChangeColumns()).toBe(false);
  });
});
