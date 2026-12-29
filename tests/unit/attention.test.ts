// When Mindal tells the user that a session needs them (`src/main/attention.ts`): which status
// changes raise a notification, its text, the badge's number and the notifications kept referenced.
import { describe, expect, it } from 'vitest';
import { defaultSettings } from '../../src/core/settings-table';
import type { AppSettings, EventMessage, Session, StatusState } from '../../src/core/types';
import {
  AttentionWatch,
  REPEAT_NOTICE_MS,
  badgeCount,
  badgeDescription,
  badgeText,
  lookedAt,
  notice,
  shouldNotify,
  type LookState,
  type Notice,
} from '../../src/main/attention';

const session = (id: string, state: StatusState = 'idle', extra: Partial<Session> = {}): Session => ({
  id,
  workspace: 'ws_a',
  name: id,
  cwd: '/tmp',
  mode: 'shell',
  exec: null,
  shell: null,
  owner: 'user',
  parent: null,
  folded: false,
  userInput: 'unlocked',
  state: 'running',
  exitCode: null,
  title: '',
  status: { state, msg: null, at: 0 },
  bar: [],
  split: null,
  splitPlace: null,
  viewer: null,
  ...extra,
});

function settings(statuses: AppSettings['notifications']['statuses'], sound = false): AppSettings {
  const values = defaultSettings();
  values.notifications = { statuses, sound };
  return values;
}

const away: LookState = { selected: null, focused: false, visible: true };
const looking = (id: string): LookState => ({ selected: id, focused: true, visible: true });

describe('attention rules', () => {
  it('counts a session as looked at only when the shown, focused window shows it', () => {
    expect(lookedAt('s_1', looking('s_1'))).toBe(true);
    expect(lookedAt('s_1', looking('s_2'))).toBe(false);
    expect(lookedAt('s_1', { ...looking('s_1'), focused: false })).toBe(false);
    expect(lookedAt('s_1', { ...looking('s_1'), visible: false })).toBe(false);
  });

  it('notifies a change into a listed status while the user does not look at the session', () => {
    const blocked = settings(['blocked']);
    expect(shouldNotify(session('s_1', 'blocked'), 'working', blocked, away)).toBe(true);
    expect(shouldNotify(session('s_1', 'blocked'), undefined, blocked, away)).toBe(true);
    // The same status again, a status not listed, nothing listed, the user looking at it.
    expect(shouldNotify(session('s_1', 'blocked'), 'blocked', blocked, away)).toBe(false);
    expect(shouldNotify(session('s_1', 'done'), 'working', blocked, away)).toBe(false);
    expect(shouldNotify(session('s_1', 'working'), 'idle', settings(['blocked', 'done']), away)).toBe(false);
    expect(shouldNotify(session('s_1', 'blocked'), 'working', settings([]), away)).toBe(false);
    expect(shouldNotify(session('s_1', 'blocked'), 'working', blocked, looking('s_1'))).toBe(false);
    // Another session shown, the window not focused or hidden: notified.
    expect(shouldNotify(session('s_1', 'blocked'), 'working', blocked, looking('s_2'))).toBe(true);
    expect(shouldNotify(session('s_1', 'blocked'), 'working', blocked, { ...looking('s_1'), focused: false })).toBe(true);
    expect(shouldNotify(session('s_1', 'blocked'), 'working', blocked, { ...looking('s_1'), visible: false })).toBe(true);
    expect(shouldNotify(session('s_1', 'done'), 'working', settings(['blocked', 'done']), away)).toBe(true);
  });

  it('counts blocked and done sessions on the badge while notifications are on', () => {
    const sessions = [session('s_1', 'blocked'), session('s_2', 'done'), session('s_3', 'working'), session('s_4', 'idle'), session('s_5', 'error')];
    expect(badgeCount(sessions, settings(['blocked']))).toBe(2);
    expect(badgeCount(sessions, settings(['done']))).toBe(2);
    expect(badgeCount(sessions, settings([]))).toBe(0);
    expect(badgeCount([], settings(['blocked']))).toBe(0);
  });

  it('writes the badge text and description', () => {
    expect(badgeText(1)).toBe('1');
    expect(badgeText(9)).toBe('9');
    expect(badgeText(10)).toBe('9+');
    expect(badgeDescription(1)).toBe('1 session needs you');
    expect(badgeDescription(4)).toBe('4 sessions need you');
  });

  it('titles a notification with the workspace and the session, silent unless sound is on', () => {
    const agent = session('s_1', 'blocked', { name: 'agent' });
    expect(notice(agent, 'main', settings(['blocked']))).toEqual({ session: 's_1', title: 'main / agent', body: 'Waiting for you', silent: true });
    expect(notice(session('s_2', 'done', { name: 'build' }), 'main', settings(['done'], true))).toEqual({
      session: 's_2',
      title: 'main / build',
      body: 'Done',
      silent: false,
    });
  });
});

describe('AttentionWatch', () => {
  function watch(initial: Session[], options: { statuses?: AppSettings['notifications']['statuses']; look?: LookState } = {}) {
    let current = settings(options.statuses ?? ['blocked']);
    let look = options.look ?? away;
    let time = 0;
    const shown: Array<{ notice: Notice; release: () => void }> = [];
    const badges: number[] = [];
    const attention = new AttentionWatch<Notice>({
      sessions: () => initial,
      workspaceName: (id) => (id === 'ws_a' ? 'main' : undefined),
      settings: () => current,
      look: () => look,
      show: (n, release) => {
        shown.push({ notice: n, release });
        return n;
      },
      setBadge: (count) => badges.push(count),
      now: () => time,
    });
    const status = (id: string, state: StatusState): void => attention.onEvent({ event: 'session.status', data: session(id, state) });
    return {
      attention,
      shown,
      badges,
      status,
      setSettings: (next: AppSettings) => {
        current = next;
        attention.onEvent({ event: 'settings.changed', data: { values: next, errors: [], terminalTheme: {} } } as unknown as EventMessage);
      },
      setLook: (next: LookState) => (look = next),
      pass: (ms: number) => (time += ms),
    };
  }

  it('notifies once per change into a listed status', () => {
    const { shown, status, pass } = watch([session('s_1', 'working'), session('s_2')]);
    status('s_1', 'blocked');
    status('s_1', 'blocked');
    status('s_2', 'done');
    expect(shown.map((s) => s.notice)).toEqual([{ session: 's_1', title: 'main / s_1', body: 'Waiting for you', silent: true }]);
    status('s_1', 'working');
    pass(REPEAT_NOTICE_MS);
    status('s_1', 'blocked');
    expect(shown).toHaveLength(2);
  });

  it('notifies the same status of a session once a second, another status or session at once', () => {
    const { attention, shown, badges, status, pass } = watch([session('s_1'), session('s_2')], { statuses: ['blocked', 'done'] });
    const seen = (): string[] => shown.map((s) => `${s.notice.session} ${s.notice.body}`);
    for (let i = 0; i < 100; i++) {
      status('s_1', 'blocked');
      status('s_1', 'working');
    }
    expect(seen()).toEqual(['s_1 Waiting for you']);
    expect(badges).toHaveLength(200); // the badge follows every change
    status('s_1', 'done');
    status('s_2', 'blocked');
    expect(seen()).toEqual(['s_1 Waiting for you', 's_1 Done', 's_2 Waiting for you']);
    // The second counts from the last one shown, not from the last change.
    pass(REPEAT_NOTICE_MS - 1);
    status('s_1', 'blocked');
    expect(shown).toHaveLength(3);
    status('s_1', 'working');
    pass(1);
    status('s_1', 'blocked');
    expect(shown).toHaveLength(4);
    // A closed session is forgotten.
    attention.onEvent({ event: 'session.closed', data: session('s_1', 'blocked') });
    status('s_1', 'blocked');
    expect(shown).toHaveLength(5);
  });

  it('keeps the notification shown a moment ago when its status comes back', () => {
    const { attention, shown, status } = watch([session('s_1')]);
    status('s_1', 'blocked');
    status('s_1', 'working');
    expect(attention.keptCount()).toBe(0);
    status('s_1', 'blocked');
    expect(shown).toHaveLength(1);
    expect(attention.keptCount()).toBe(1);
    shown[0]!.release();
    expect(attention.keptCount()).toBe(0);
  });

  it('does not notify a session the user looks at', () => {
    const { shown, status, setLook } = watch([session('s_1', 'working')], { look: looking('s_1') });
    status('s_1', 'blocked');
    expect(shown).toHaveLength(0);
    setLook(looking('s_2'));
    status('s_1', 'idle');
    status('s_1', 'blocked');
    expect(shown).toHaveLength(1);
  });

  it('keeps a notification referenced until it is released or its session moves on', () => {
    const { attention, shown, status, pass } = watch([session('s_1', 'working'), session('s_2', 'working')]);
    status('s_1', 'blocked');
    status('s_2', 'blocked');
    expect(attention.keptCount()).toBe(2);
    shown[0]!.release(); // clicked, closed or failed
    expect(attention.keptCount()).toBe(1);
    status('s_2', 'blocked'); // the same status: still kept
    expect(attention.keptCount()).toBe(1);
    status('s_2', 'idle'); // outdated
    expect(attention.keptCount()).toBe(0);
    status('s_1', 'working');
    pass(REPEAT_NOTICE_MS);
    status('s_1', 'blocked');
    expect(attention.keptCount()).toBe(1);
    attention.onEvent({ event: 'session.closed', data: session('s_1', 'blocked') });
    expect(attention.keptCount()).toBe(0);
  });

  it('does not keep a notification released while it was shown', () => {
    let shownCount = 0;
    const attention = new AttentionWatch<object>({
      sessions: () => [session('s_1')],
      workspaceName: () => 'main',
      settings: () => settings(['blocked']),
      look: () => away,
      show: (_notice, release) => {
        shownCount++;
        release();
        return {};
      },
      setBadge: () => {},
    });
    attention.onEvent({ event: 'session.status', data: session('s_1', 'blocked') });
    expect(shownCount).toBe(1);
    expect(attention.keptCount()).toBe(0);
  });

  it('keeps the badge current when showing a notification throws', () => {
    const badges: number[] = [];
    const attention = new AttentionWatch<object>({
      sessions: () => [session('s_1')],
      workspaceName: () => 'main',
      settings: () => settings(['blocked']),
      look: () => away,
      show: () => {
        throw new Error('no notification server');
      },
      setBadge: (count) => badges.push(count),
    });
    attention.onEvent({ event: 'session.status', data: session('s_1', 'blocked') });
    expect(attention.keptCount()).toBe(0);
    expect(badges).toEqual([1]);
  });

  it('keeps the badge at the number of blocked and done sessions, set when it changes', () => {
    const { attention, badges, status, setSettings } = watch([session('s_1', 'done'), session('s_2'), session('s_3')]);
    expect(badges).toEqual([1]);
    status('s_2', 'blocked');
    status('s_2', 'blocked');
    status('s_3', 'working');
    expect(badges).toEqual([1, 2]);
    status('s_1', 'idle'); // seen
    expect(badges).toEqual([1, 2, 1]);
    attention.onEvent({ event: 'session.created', data: session('s_4', 'idle') });
    attention.onEvent({ event: 'session.closed', data: session('s_2', 'blocked') });
    expect(badges).toEqual([1, 2, 1, 0]);
    expect(attention.badgeCount).toBe(0);
    status('s_3', 'done');
    expect(badges).toEqual([1, 2, 1, 0, 1]);
    // Notifications off: no badge; on again: the count comes back.
    setSettings(settings([]));
    setSettings(settings([]));
    expect(badges).toEqual([1, 2, 1, 0, 1, 0]);
    setSettings(settings(['done']));
    expect(badges).toEqual([1, 2, 1, 0, 1, 0, 1]);
  });

  it('shows no badge at the start without notifications', () => {
    const { badges } = watch([session('s_1', 'blocked')], { statuses: [] });
    expect(badges).toEqual([]);
  });
});
