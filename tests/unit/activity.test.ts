// The text of a sidebar row's activity line (`src/renderer/activity.ts`).
import { describe, expect, it } from 'vitest';
import type { SessionStatus, StatusState } from '../../src/core/types';
import { activityText } from '../../src/renderer/activity';

const status = (state: StatusState, msg: string | null): SessionStatus => ({ state, msg, at: 0 });

describe('activityText', () => {
  it('is the message for every state but idle', () => {
    for (const state of ['working', 'blocked', 'done', 'error'] as const) {
      expect(activityText(status(state, 'running the tests'))).toBe('running the tests');
    }
  });

  it('is empty for idle, even with a message', () => {
    expect(activityText(status('idle', 'left over'))).toBe('');
  });

  it('is empty without a message or with a blank one', () => {
    expect(activityText(status('working', null))).toBe('');
    expect(activityText(status('working', ''))).toBe('');
    expect(activityText(status('blocked', ' \n\t '))).toBe('');
  });

  it('puts the message on one line: each run of whitespace becomes one space, trimmed', () => {
    expect(activityText(status('working', '  step 1\n\nstep\t\t2\r\n  '))).toBe('step 1 step 2');
    expect(activityText(status('working', 'a\u00a0 b'))).toBe('a b');
  });
});
