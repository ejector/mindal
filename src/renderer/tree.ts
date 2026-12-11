// The session tree of a workspace (no DOM, unit-tested): from its sessions in display order
// (pre-order, each session followed by its descendants, as the Model keeps them) each row's depth,
// whether it has children, whether a folded ancestor hides it, and the status its row shows (a
// folded row shows a hidden blocked/done descendant's, blocked before done). Also the visible
// rows, a session's ancestors and descendants, and the visible row a hidden session is under.
// Every helper uses the tree `treeRows` builds: a session whose parent is not listed before it is a
// top-level session everywhere.
import type { Session, SessionId, SessionStatus } from '../core/types';

export interface TreeRow {
  session: Session;
  /** The parent row's session (null: top level, also when `session.parent` is not listed before it). */
  parent: SessionId | null;
  /** 0 for a top-level session. */
  depth: number;
  hasChildren: boolean;
  /** Under a folded ancestor. */
  hidden: boolean;
  /** The status the row shows: its own, or for a folded row a hidden blocked/done descendant's. */
  status: SessionStatus;
}

/** The attention rank of a status: blocked before done, anything else none. */
function rank(status: SessionStatus): number {
  return status.state === 'blocked' ? 2 : status.state === 'done' ? 1 : 0;
}

/** The more urgent of two statuses (`first` on a tie), or null when neither is blocked or done. */
function urgent(first: SessionStatus | null, second: SessionStatus | null): SessionStatus | null {
  const a = first === null ? 0 : rank(first);
  const b = second === null ? 0 : rank(second);
  if (a === 0 && b === 0) return null;
  return b > a ? second : first;
}

/**
 * The rows of `sessions` (one workspace, in display order). A session whose parent is not listed
 * before it is shown as a top-level session.
 */
export function treeRows(sessions: readonly Session[]): TreeRow[] {
  const rows: TreeRow[] = [];
  const index = new Map<SessionId, number>();
  /** Each row's parent row index (-1: top level). */
  const parents: number[] = [];
  for (const session of sessions) {
    const p = session.parent === null ? undefined : index.get(session.parent);
    const parent = p === undefined ? undefined : rows[p];
    parents.push(p ?? -1);
    if (parent) parent.hasChildren = true;
    index.set(session.id, rows.length);
    rows.push({
      session,
      parent: parent ? parent.session.id : null,
      depth: parent ? parent.depth + 1 : 0,
      hasChildren: false,
      hidden: parent ? parent.hidden || parent.session.folded : false,
      status: session.status,
    });
  }
  // The most urgent status among each row's descendants, children before their parents (reverse
  // display order); a tie goes to the one earlier in display order.
  const below: (SessionStatus | null)[] = rows.map(() => null);
  for (let i = rows.length - 1; i >= 0; i--) {
    const p = parents[i]!;
    if (p >= 0) below[p] = urgent(urgent(rows[i]!.session.status, below[i] ?? null), below[p] ?? null);
  }
  rows.forEach((row, i) => {
    if (row.session.folded && row.hasChildren) row.status = urgent(row.session.status, below[i] ?? null) ?? row.status;
  });
  return rows;
}

/** The sessions not hidden by a folded ancestor, in display order. */
export function visibleSessions(sessions: readonly Session[]): Session[] {
  return treeRows(sessions)
    .filter((row) => !row.hidden)
    .map((row) => row.session);
}

/** The IDs of a session's ancestors among `sessions`, nearest first (empty for a top-level or unknown session). */
export function ancestors(sessions: readonly Session[], id: SessionId): SessionId[] {
  const parents = new Map(treeRows(sessions).map((row) => [row.session.id, row.parent]));
  const result: SessionId[] = [];
  // A row's parent is always an earlier row, so the walk ends.
  for (let parent = parents.get(id) ?? null; parent !== null; parent = parents.get(parent) ?? null) result.push(parent);
  return result;
}

/** The IDs of a session's descendants, in display order (the rows after it that are deeper). */
export function descendants(sessions: readonly Session[], id: SessionId): SessionId[] {
  const rows = treeRows(sessions);
  const start = rows.findIndex((row) => row.session.id === id);
  if (start < 0) return [];
  const depth = rows[start]!.depth;
  const result: SessionId[] = [];
  for (let i = start + 1; i < rows.length && rows[i]!.depth > depth; i++) result.push(rows[i]!.session.id);
  return result;
}

/** The visible row a session shows under: itself, or its nearest ancestor that is not hidden. */
export function shownAs(sessions: readonly Session[], id: SessionId): SessionId {
  const rows = treeRows(sessions);
  const hidden = new Set(rows.filter((row) => row.hidden).map((row) => row.session.id));
  if (!hidden.has(id)) return id;
  return ancestors(sessions, id).find((a) => !hidden.has(a)) ?? id;
}

/** The folded ancestors of a session: unfolding them shows its row. */
export function foldedAncestors(sessions: readonly Session[], id: SessionId): SessionId[] {
  const byId = new Map(sessions.map((s) => [s.id, s]));
  return ancestors(sessions, id).filter((a) => byId.get(a)?.folded === true);
}
