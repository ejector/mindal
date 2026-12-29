// Where a dragged sidebar row lands (no DOM): from the dragged item, the hovered row and the
// pointer's half of it, the row it lands next to (and which side), for a workspace the final
// 1-based position `to` that `workspace.move` takes, and the row the drop indicator goes on. A
// workspace is dragged as a whole group: hovering any row inside a group targets that group's
// workspace. In its own workspace a session lands only among its siblings (the sessions of its
// parent, or the top-level sessions of its workspace), with its descendants: `session.move` takes `before`/`after` the
// anchor sibling. Landing after a sibling's block draws the line under the
// block's last visible row, and the lower half of that row (a descendant of the sibling) is a
// target too: after the sibling.
// Over another workspace a session lands among that workspace's top-level sessions, with the same
// rows and halves, or, over the workspace's own row, last in it (`into`).
import type { SessionId, WorkspaceId } from '../core/types';

/** The mime type of a sidebar drag (no `text/plain`: a drop on the terminal inserts nothing). */
export const ROW_MIME = 'application/x-mindal-row';

export type DragItem = { kind: 'workspace'; id: WorkspaceId } | { kind: 'session'; id: SessionId };

/** A session in the sidebar's order: its ID, its parent's (null: top level) and whether a folded ancestor hides it. */
export interface OrderedSession {
  id: SessionId;
  parent: SessionId | null;
  hidden?: boolean;
}

/** The sidebar's order: workspaces with their sessions in display order. */
export interface OrderedWorkspace {
  id: WorkspaceId;
  sessions: readonly OrderedSession[];
}

export interface DropPlan {
  /** Sessions only: the workspace the session moves to, when it is another one than its own. */
  workspace?: WorkspaceId;
  /** A session over another workspace's own row: it goes last there (`anchor` is that workspace, `after` means nothing). */
  into?: true;
  /** Workspaces only: the final 1-based position in the list. A session moves next to `anchor` (or `into` it). */
  to?: number;
  /** The item the dragged one lands next to, and which side of it. */
  anchor: DragItem;
  after: boolean;
  /** The row the drop line goes on (at `after`'s side): the anchor, or after a session's block its last visible row. */
  indicator: DragItem;
}

/** The last visible row of a session's block (itself and its descendants; `sessions` in display order). */
function lastVisibleOfBlock(sessions: readonly OrderedSession[], id: SessionId): SessionId {
  const start = sessions.findIndex((s) => s.id === id);
  const inBlock = new Set([id]);
  let last = id;
  for (let i = start + 1; i < sessions.length; i++) {
    const s = sessions[i]!;
    if (s.parent === null || !inBlock.has(s.parent)) break;
    inBlock.add(s.id);
    if (!s.hidden) last = s.id;
  }
  return last;
}

/**
 * `hovered` is the row under the pointer, `lowerHalf` whether the pointer is in its lower half.
 * A session hovering the lower half of the last visible row of a sibling's block lands after that
 * sibling. Over another workspace the "siblings" are its top-level sessions, and that workspace's
 * own row takes the session as its last one. Null where the row cannot land: on itself or its
 * descendants, on any other session that is not such a sibling, on its own workspace's row, on a
 * session row for a workspace drag, or where it already stands.
 */
export function planDrop(
  workspaces: readonly OrderedWorkspace[],
  dragged: DragItem,
  hovered: DragItem,
  lowerHalf: boolean,
): DropPlan | null {
  let ids: readonly string[];
  let anchor: DragItem;
  let indicator: DragItem;
  if (dragged.kind === 'workspace') {
    ids = workspaces.map((w) => w.id);
    if (hovered.kind !== 'workspace') return null;
    anchor = hovered;
    indicator = hovered;
  } else {
    const own = workspaces.find((w) => w.sessions.some((s) => s.id === dragged.id));
    const parent = own?.sessions.find((s) => s.id === dragged.id)?.parent;
    if (!own || parent === undefined) return null;
    if (hovered.kind === 'workspace') {
      if (hovered.id === own.id || !workspaces.some((w) => w.id === hovered.id)) return null;
      return { workspace: hovered.id, into: true, anchor: hovered, after: false, indicator: hovered };
    }
    const over = workspaces.find((w) => w.sessions.some((s) => s.id === hovered.id));
    if (!over) return null;
    const elsewhere = over !== own;
    ids = over.sessions.filter((s) => s.parent === (elsewhere ? null : parent)).map((s) => s.id);
    // The hovered row itself, or the sibling whose block it is in (its nearest ancestor among the siblings).
    const parents = new Map(over.sessions.map((s) => [s.id, s.parent]));
    // (At most one step per session: a malformed parent loop ends too.)
    let sibling: SessionId | null = hovered.id;
    for (let steps = 0; sibling !== null && !ids.includes(sibling); steps++) {
      sibling = steps < over.sessions.length ? (parents.get(sibling) ?? null) : null;
    }
    if (sibling === null || sibling === dragged.id) return null; // itself, its descendants, no sibling's block
    const last = lastVisibleOfBlock(over.sessions, sibling);
    // Inside a sibling's block only the lower half of its last visible row is a target.
    if (sibling !== hovered.id && !(lowerHalf && hovered.id === last)) return null;
    anchor = { kind: 'session', id: sibling };
    indicator = { kind: 'session', id: lowerHalf ? last : sibling };
    // Any place in another workspace is a move.
    if (elsewhere) return { workspace: over.id, anchor, after: lowerHalf, indicator };
  }
  const from = ids.indexOf(dragged.id);
  const target = ids.indexOf(anchor.id);
  if (from < 0 || target < 0 || from === target) return null;
  const slot = lowerHalf ? target + 1 : target;
  const final = slot > from ? slot - 1 : slot;
  if (final === from) return null;
  return dragged.kind === 'workspace' ? { to: final + 1, anchor, after: lowerHalf, indicator } : { anchor, after: lowerHalf, indicator };
}
