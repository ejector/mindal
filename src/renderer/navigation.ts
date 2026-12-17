// Which session the navigation shortcuts select, and when the shown session counts as seen.
// No DOM here (unit-tested).
import type { Session, SessionId, StatusState } from '../core/types';

/** Statuses that ask for the user's attention: reset to `idle` once the user has seen them. */
const ATTENTION: ReadonlySet<StatusState> = new Set(['blocked', 'done']);

export function needsAttention(session: Session): boolean {
  return ATTENTION.has(session.status.state);
}

/**
 * The session `delta` steps from `selected` in sidebar order (`flat`: the visible rows), wrapping around; the first
 * (or last) session when nothing is selected; null when there are no sessions.
 */
export function stepSession(flat: readonly Session[], selected: SessionId | null, delta: 1 | -1): SessionId | null {
  if (flat.length === 0) return null;
  const index = flat.findIndex((s) => s.id === selected);
  if (index < 0) return (delta > 0 ? flat[0] : flat[flat.length - 1])!.id;
  return flat[(index + delta + flat.length) % flat.length]!.id;
}

/** The `number`th (1-based) session of a workspace's visible rows (`sessions`), or null. */
export function sessionByNumber(sessions: readonly Session[], number: number): SessionId | null {
  return sessions[number - 1]?.id ?? null;
}

/**
 * The next session after `selected` in sidebar order (`flat`: every session, also one under a
 * folded session, whose parents the caller unfolds; wrapping around, the selected one last) whose
 * status is `blocked` or `done`; null when there is none.
 */
export function nextAttention(flat: readonly Session[], selected: SessionId | null): SessionId | null {
  const start = flat.findIndex((s) => s.id === selected);
  for (let step = 1; step <= flat.length; step++) {
    const session = flat[(start + step + flat.length) % flat.length]!;
    if (needsAttention(session)) return session.id;
  }
  return null;
}

/**
 * Whether the window should mark the shown session seen: it is `blocked` or `done`, and the user
 * either just opened it (`opened`) or is looking at it (the window has the focus).
 */
export function shouldMarkSeen(session: Session | undefined, { opened, focused }: { opened: boolean; focused: boolean }): boolean {
  return session !== undefined && needsAttention(session) && (opened || focused);
}
