// The note that a session's process keeps for the next Mindal. `tests/fixtures/session-note.json` is
// one as this version writes it, with every field: programs that run for weeks hold such notes, so
// every later version must read it. Never change what is in it; a new field gets a new example, as
// `session-note-2.json` has those that say what still waits, and that the session was closed.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { encodeNote, parseNote, shortNote } from '../../src/core/session-note';

const fixture = (name: string): Record<string, unknown> => JSON.parse(readFileSync(join(import.meta.dirname, '..', 'fixtures', name), 'utf8')) as Record<string, unknown>;
const recorded = fixture('session-note.json');
const waiting = fixture('session-note-2.json');

describe('the note of a session', () => {
  it('is read as it was recorded, and written the same', () => {
    const note = parseNote(recorded);
    expect(note).toMatchObject({
      session: recorded.session,
      kept: {
        status: recorded.status, reported: 'blocked', keptMsg: 'may I run the tests?', memo: recorded.memo, userInput: 'locked',
        restoreLine: recorded.restoreLine, claudeSession: recorded.claudeSession,
      },
      claudeLine: recorded.claudeLine,
      stoppedClaude: recorded.stoppedClaude,
      job: 'foreground',
      background: recorded.background,
      commands: { running: true, hasLine: true, open: true, line: 'claude --model opus', pendingLine: null },
      shell: { file: '/bin/zsh', integrated: true },
      exited: { code: 3 },
      closing: true,
      // What a note of its time cannot say: nothing waits, and nobody knows that the session was closed.
      restoreLineWaits: false,
      reopenLine: null,
      closed: false,
      rest: {},
    });
    expect(note.kept.bar).toHaveLength(2);
    expect(JSON.parse(JSON.stringify(encodeNote(note)))).toEqual(recorded);
  });

  it('says which line still waits to be typed, and that its session was closed', () => {
    const note = parseNote(waiting);
    expect(note).toMatchObject({ restoreLineWaits: true, kept: { restoreLine: waiting.restoreLine }, reopenLine: waiting.reopenLine, closing: true, closed: true, rest: {} });
    expect(JSON.parse(JSON.stringify(encodeNote(note)))).toEqual(waiting);
    // Only a line can wait, and only a process that is to be ended belongs to a closed session.
    expect(parseNote({ restoreLineWaits: true, closed: true })).toMatchObject({ restoreLineWaits: false, closed: false });
    for (const name of Object.keys(waiting)) {
      for (const value of [null, 7, 'text', [], {}, { line: 2 }, { line: { line: 'claude' }, claudeId: 3 }]) {
        const wrong = parseNote({ ...waiting, [name]: value });
        expect(parseNote(JSON.parse(JSON.stringify(encodeNote(wrong)))), `${name}: ${JSON.stringify(value)}`).toEqual(wrong);
      }
    }
    // Without its line it does not wait either.
    expect(shortNote(note)).toEqual({ closing: true, closed: true });
  });

  it('may be missing or have any field missing or wrong', () => {
    const empty = parseNote(undefined);
    expect(encodeNote(empty)).toEqual({});
    for (const value of [null, 7, 'text', [], {}]) expect(parseNote(value)).toEqual(empty);
    for (const name of Object.keys(recorded)) {
      for (const value of [null, 7, -1.5, 'text', true, [], [null], {}, { state: 1, line: 2, code: 'x', file: [] }]) {
        const note = parseNote({ ...recorded, [name]: value });
        expect(parseNote(JSON.parse(JSON.stringify(encodeNote(note)))), `${name}: ${JSON.stringify(value)}`).toEqual(note);
      }
      const { [name]: _, ...others } = recorded;
      expect(encodeNote(parseNote(others))).toEqual(others);
    }
  });

  it('keeps what only another version knows', () => {
    const note = { later: { deep: [1] }, status: recorded.status };
    expect(encodeNote(parseNote(note))).toEqual(note);
  });

  it('has a short form without texts of any length, for a process that does not take the whole', () => {
    const line = 'x'.repeat(300_000);
    const note = parseNote({
      ...recorded, later: line, keptMsg: line, status: { state: 'done', msg: line, at: 1 }, restoreLine: { line, cwd: '/w' }, commands: { running: true, open: true, hasLine: true, line },
    });
    const short = shortNote(note);
    expect(JSON.stringify(short).length).toBeLessThan(20_000);
    expect(short).toMatchObject({ status: { state: 'done', msg: null }, reported: 'blocked', userInput: 'locked', exited: { code: 3 }, commands: { running: true, open: true } });
  });
});
