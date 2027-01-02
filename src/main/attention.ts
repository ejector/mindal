// When Mindal tells the user that a session needs them, without Electron values (unit-tested):
// a system notification each time a session's status becomes one `notifications.statuses` lists
// while the user does not look at that session, and the dock / taskbar badge with the number of
// sessions that are blocked or done (the ones ⌘J visits; the window's seen rule clears them).
// `index.ts` gives `AttentionWatch` Electron's `Notification` and badge calls.
import type { AppSettings, EventMessage, Session, SessionId, StatusState, WorkspaceId } from '../core/types';

/** What the renderer reports the user looks at (`app.viewState`). */
export interface ViewState {
  /** The session the window shows, or null. */
  selected: SessionId | null;
  /** Whether the page has the focus. */
  focused: boolean;
}

/** What the user looks at: the window's own state (main) and the page's (`ViewState`). */
export interface LookState extends ViewState {
  /** The window is shown: not hidden and not minimized. */
  visible: boolean;
}

/** Statuses the badge counts: the ones ⌘J visits. */
const BADGE_STATUSES: ReadonlySet<StatusState> = new Set(['blocked', 'done']);

/** No second notification about the same status of a session within this time of the last one shown. */
export const REPEAT_NOTICE_MS = 1000;

/** The notification's body per status. */
const BODIES: Record<'blocked' | 'done', string> = { blocked: 'Waiting for you', done: 'Done' };

/** Whether the user looks at `session`: the window is shown and focused and shows it. */
export function lookedAt(session: SessionId, look: LookState): boolean {
  return look.visible && look.focused && look.selected === session;
}

/**
 * Whether a `session.status` event raises a notification: the status became one
 * `notifications.statuses` lists (a change from another status; the same status reported again
 * raises none) while the user does not look at the session.
 */
export function shouldNotify(session: Session, previous: StatusState | undefined, settings: AppSettings, look: LookState): boolean {
  const state = session.status.state;
  if (state === previous) return false;
  if (!(settings.notifications.statuses as readonly StatusState[]).includes(state)) return false;
  return !lookedAt(session.id, look);
}

/** The badge's number: sessions blocked or done while notifications are on (a status is listed), else 0. */
export function badgeCount(sessions: Iterable<Session>, settings: AppSettings): number {
  if (settings.notifications.statuses.length === 0) return 0;
  let count = 0;
  for (const session of sessions) if (BADGE_STATUSES.has(session.status.state)) count++;
  return count;
}

/** The badge's text where Mindal draws it (the Windows overlay icon): the count, `9+` above 9. */
export function badgeText(count: number): string {
  return count > 9 ? '9+' : String(count);
}

/** The Windows overlay icon's description (screen readers). */
export function badgeDescription(count: number): string {
  return count === 1 ? '1 session needs you' : `${count} sessions need you`;
}

/** A notification to show. */
export interface Notice {
  session: SessionId;
  /** `<workspace> / <session>`. */
  title: string;
  /** `Waiting for you` (blocked) or `Done`. */
  body: string;
  /** No sound unless `notifications.sound` is true. */
  silent: boolean;
}

/** The notification for a session that became blocked or done. */
export function notice(session: Session, workspaceName: string | undefined, settings: AppSettings): Notice {
  const state = session.status.state === 'blocked' ? 'blocked' : 'done';
  return {
    session: session.id,
    title: `${workspaceName ?? session.workspace} / ${session.name}`,
    body: BODIES[state],
    silent: !settings.notifications.sound,
  };
}

export interface AttentionOptions<N> {
  /** The sessions now (at the start). */
  sessions: () => Session[];
  /** A workspace's name. */
  workspaceName: (id: WorkspaceId) => string | undefined;
  /** The settings in use. */
  settings: () => AppSettings;
  /** What the user looks at now. */
  look: () => LookState;
  /**
   * Shows a notification; returns its handle, which is kept referenced until `release` is called
   * (its click, close or failure), the next notification about the same status of its session
   * takes its place, or the session closes. A throw counts as released.
   */
  show: (notice: Notice, release: () => void) => N;
  /** Sets the badge (0: none); called when the number changes. */
  setBadge: (count: number) => void;
  /** A clock in ms that never goes back; default `performance.now`. */
  now?: () => number;
}

/**
 * Follows the Model's events: shows the notifications, keeps them referenced (Electron drops the
 * click of a garbage-collected Notification) and keeps the badge current.
 */
export class AttentionWatch<N> {
  private readonly options: AttentionOptions<N>;
  /** Each session as its last event had it: a notification needs a change into a listed status. */
  private readonly sessions = new Map<SessionId, Session>();
  /** The notifications about each session's status now, until clicked or closed. */
  private readonly shown = new Map<SessionId, Set<N>>();
  /**
   * The last notification shown per session and status, and when: a program's output can change
   * the status any number of times a second (OSC 7501). It stays referenced here after the status
   * changed, for a return of that status: at most one per session and status.
   */
  private readonly last = new Map<SessionId, Map<StatusState, { at: number; kept: Set<N> }>>();
  private readonly now: () => number;
  private badge = 0;

  constructor(options: AttentionOptions<N>) {
    this.options = options;
    this.now = options.now ?? (() => performance.now());
    for (const session of options.sessions()) this.sessions.set(session.id, session);
    this.updateBadge();
  }

  /** The badge's number now. */
  get badgeCount(): number {
    return this.badge;
  }

  /** The notifications about the sessions' statuses now (tests); `last` may reference earlier ones too. */
  keptCount(): number {
    let count = 0;
    for (const set of this.shown.values()) count += set.size;
    return count;
  }

  /** A Model event. */
  onEvent(message: EventMessage): void {
    switch (message.event) {
      case 'settings.changed':
        this.updateBadge();
        return;
      case 'session.closed':
        this.sessions.delete(message.data.id);
        this.shown.delete(message.data.id);
        this.last.delete(message.data.id);
        this.updateBadge();
        return;
      case 'session.status':
        this.onStatus(message.data);
        this.updateBadge();
        return;
      case 'session.created':
      case 'session.updated':
      case 'session.exited':
      case 'session.bar':
        this.sessions.set(message.data.id, message.data);
        return;
      default:
        return;
    }
  }

  private onStatus(session: Session): void {
    const previous = this.sessions.get(session.id)?.status.state;
    this.sessions.set(session.id, session);
    if (session.status.state === previous) return;
    // What was shown for the old status is outdated (`last` keeps it for a return of that status).
    this.shown.delete(session.id);
    const settings = this.options.settings();
    if (!shouldNotify(session, previous, settings, this.options.look())) return;
    const state = session.status.state;
    const at = this.now();
    let lastOf = this.last.get(session.id);
    const last = lastOf?.get(state);
    if (last && at - last.at < REPEAT_NOTICE_MS) {
      // The one shown a moment ago says the same: it is current again.
      this.shown.set(session.id, last.kept);
      return;
    }
    const set = new Set<N>();
    this.shown.set(session.id, set);
    let released = false;
    let handle: N | undefined;
    const release = (): void => {
      released = true;
      if (handle !== undefined) set.delete(handle);
    };
    try {
      handle = this.options.show(notice(session, this.options.workspaceName(session.workspace), settings), release);
    } catch {
      // A notification that could not be shown is not kept; the badge still follows the status.
      return;
    }
    if (!lastOf) this.last.set(session.id, (lastOf = new Map()));
    lastOf.set(state, { at, kept: set });
    // A handle released while it was shown (a failure reported at once) is not kept.
    if (!released) set.add(handle);
  }

  private updateBadge(): void {
    const count = badgeCount(this.sessions.values(), this.options.settings());
    if (count === this.badge) return;
    this.badge = count;
    this.options.setBadge(count);
  }
}
