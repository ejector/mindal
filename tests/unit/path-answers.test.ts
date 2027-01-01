// Main's answers about printed paths as the window keeps them (`path-answers.ts`): given at once,
// refreshed when old, asked for once at a time, bounded.
import { describe, expect, it } from 'vitest';
import type { PathKind } from '../../src/core/terminal-links';
import { FRESH_MS, MAX_ANSWERS, PathAnswers } from '../../src/renderer/path-answers';

/** Answers over a fake main: `disk` says what exists; `answer()` lets main's answers come. */
function setup() {
  const disk = new Map<string, PathKind>();
  const asked: string[][] = [];
  const state = { now: 0, changes: 0, fail: false };
  const waiting: Array<() => void> = [];
  const answers = new PathAnswers({
    ask: (paths) => {
      asked.push(paths);
      return new Promise((resolve, reject) =>
        waiting.push(() => (state.fail ? reject(new Error('closed')) : resolve(paths.map((path) => disk.get(path) ?? null)))),
      );
    },
    changed: () => state.changes++,
    now: () => state.now,
  });
  const answer = async (): Promise<void> => {
    for (const go of waiting.splice(0)) go();
    await new Promise((resolve) => setImmediate(resolve));
  };
  return { disk, asked, state, answers, answer };
}

describe('PathAnswers', () => {
  it('knows nothing at first, tells when an answer came and then gives it at once', async () => {
    const { disk, asked, state, answers, answer } = setup();
    disk.set('a.ts', 'file');
    expect(answers.get(['a.ts', 'b.ts', 'a.ts'])).toEqual([null, null, null]);
    expect(asked).toEqual([['a.ts', 'b.ts']]);
    await answer();
    expect(state.changes).toBe(1);
    expect(answers.get(['a.ts', 'b.ts', 'a.ts'])).toEqual(['file', null, 'file']);
    expect(asked).toHaveLength(1);
  });

  it('does not tell of paths that name nothing', async () => {
    const { state, answers, answer } = setup();
    answers.get(['no.ts']);
    await answer();
    expect(state.changes).toBe(0);
  });

  it('asks about a path once at a time', async () => {
    const { asked, answers, answer } = setup();
    answers.get(['a.ts']);
    answers.get(['a.ts', 'b.ts']);
    expect(asked).toEqual([['a.ts'], ['b.ts']]);
    await answer();
  });

  it('gives an old answer and refreshes it, telling only when it differs', async () => {
    const { disk, asked, state, answers, answer } = setup();
    disk.set('a.ts', 'file');
    answers.get(['a.ts', 'new.ts']);
    await answer();
    state.now = FRESH_MS - 1;
    answers.get(['a.ts', 'new.ts']);
    expect(asked).toHaveLength(1);
    state.now = FRESH_MS;
    expect(answers.get(['a.ts', 'new.ts'])).toEqual(['file', null]);
    await answer();
    expect(asked).toHaveLength(2);
    expect(state.changes).toBe(1);
    disk.set('new.ts', 'file');
    disk.delete('a.ts');
    state.now = 2 * FRESH_MS;
    expect(answers.get(['a.ts', 'new.ts'])).toEqual(['file', null]);
    await answer();
    expect(state.changes).toBe(2);
    expect(answers.get(['a.ts', 'new.ts'])).toEqual([null, 'file']);
  });

  it('asks again after a failure', async () => {
    const { disk, state, answers, answer } = setup();
    disk.set('a.ts', 'file');
    state.fail = true;
    answers.get(['a.ts']);
    await answer();
    expect(state.changes).toBe(0);
    state.fail = false;
    answers.get(['a.ts']);
    await answer();
    expect(answers.get(['a.ts'])).toEqual(['file']);
  });

  it('keeps a bounded number of answers, the newest ones', async () => {
    const { asked, answers, answer } = setup();
    const paths = Array.from({ length: MAX_ANSWERS + 1 }, (_, i) => `f${i}`);
    answers.get(paths);
    await answer();
    answers.get([paths[1]!, paths[MAX_ANSWERS]!]);
    expect(asked).toHaveLength(1);
    answers.get([paths[0]!]);
    expect(asked[1]).toEqual([paths[0]]);
    await answer();
  });
});
