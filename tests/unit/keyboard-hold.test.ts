import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { KEYBOARD_CHECKS_MS, KeyboardHold } from '../../src/renderer/keyboard-hold';

const total = KEYBOARD_CHECKS_MS.reduce((sum, ms) => sum + ms, 0);

describe('KeyboardHold', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  /** A frame that is the active element, with or without the keyboard. */
  function frame(state: { wanted?: boolean; held?: boolean } = {}) {
    const s = { wanted: true, held: true, asked: 0, taken: 0, ...state };
    const hold = new KeyboardHold({
      wanted: () => s.wanted,
      has: () => {
        s.asked++;
        return Promise.resolve(s.held);
      },
      take: () => {
        s.taken++;
        s.held = true;
      },
    });
    return { s, hold };
  }

  it('leaves a frame that has the keyboard alone', async () => {
    const { s, hold } = frame();
    void hold.start();
    await vi.advanceTimersByTimeAsync(total);
    expect(s).toMatchObject({ asked: KEYBOARD_CHECKS_MS.length, taken: 0 });
  });

  it('takes the keyboard lost before a check, also after an earlier check found it', async () => {
    const { s, hold } = frame({ held: false });
    void hold.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(s.taken).toBe(1);
    s.held = false;
    await vi.advanceTimersByTimeAsync(total);
    expect(s).toMatchObject({ taken: 2, held: true });
  });

  it('tries again when taking it had no effect', async () => {
    const s = { taken: 0 };
    const hold = new KeyboardHold({ wanted: () => true, has: () => Promise.resolve(s.taken >= 3), take: () => void s.taken++ });
    void hold.start();
    await vi.advanceTimersByTimeAsync(total);
    expect(s.taken).toBe(3);
  });

  it('ends once the focus went elsewhere, also while main is asked', async () => {
    const { s, hold } = frame({ held: false, wanted: false });
    void hold.start();
    await vi.advanceTimersByTimeAsync(total);
    expect(s).toMatchObject({ asked: 0, taken: 0 });

    let answer = (_: boolean) => {};
    let wanted = true;
    let taken = 0;
    const slow = new KeyboardHold({ wanted: () => wanted, has: () => new Promise((resolve) => (answer = resolve)), take: () => void taken++ });
    void slow.start();
    await vi.advanceTimersByTimeAsync(0);
    wanted = false;
    answer(false);
    await vi.advanceTimersByTimeAsync(total);
    expect(taken).toBe(0);
  });

  it('a new start replaces the one under way; stop ends it', async () => {
    const { s, hold } = frame();
    void hold.start();
    void hold.start();
    await vi.advanceTimersByTimeAsync(total);
    expect(s.asked).toBe(KEYBOARD_CHECKS_MS.length);
    void hold.start();
    hold.stop();
    await vi.advanceTimersByTimeAsync(total);
    expect(s.asked).toBe(KEYBOARD_CHECKS_MS.length);
  });
});
