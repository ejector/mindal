// Where a dragged sidebar row lands (no DOM): from the dragged item, the hovered row and the
// pointer's half of it, the final 1-based position `to` that `workspace.move` / `session.move`
// take, and the row the drop indicator goes on. A workspace is dragged as a whole group: hovering
// any row inside a group targets that group's workspace. A session lands only among its siblings
// (the sessions of its parent, or the top-level sessions of its workspace), with its descendants;
// `to` is then its place among them.
import type { SessionId, WorkspaceId } from '../core/types';

/** The mime type of a sidebar drag (no `text/plain`: a drop on the terminal inserts nothing). */
export const ROW_MIME = 'application/x-mindal-row';

export type DragItem = { kind: 'workspace'; id: WorkspaceId } | { kind: 'session'; id: SessionId };

/** A session in the sidebar's order: its ID and its parent's (null: top level). */
export interface OrderedSession {
  id: SessionId;
  parent: SessionId | null;
}

/** The sidebar's order: workspaces with their sessions in display order. */
export interface OrderedWorkspace {
  id: WorkspaceId;
  sessions: readonly OrderedSession[];
}

export interface DropPlan {
  /** The final 1-based position inside the list (workspaces) or among the session's siblings. */
  to: number;
  /** The item the indicator goes on, and which side of it. */
  anchor: DragItem;
  after: boolean;
}

/**
 * `hovered` is the row under the pointer, `lowerHalf` whether the pointer is in its lower half.
 * Null where the row cannot land: on itself, on a session that is not its sibling (another
 * workspace's, a child's), on a row of the other kind (for a session drag), or where it already
 * stands.
 */
export function planDrop(
  workspaces: readonly OrderedWorkspace[],
  dragged: DragItem,
  hovered: DragItem,
  lowerHalf: boolean,
): DropPlan | null {
  let ids: readonly string[];
  let anchor: DragItem;
  if (dragged.kind === 'workspace') {
    ids = workspaces.map((w) => w.id);
    if (hovered.kind !== 'workspace') return null;
    anchor = hovered;
  } else {
    if (hovered.kind !== 'session') return null;
    const own = workspaces.find((w) => w.sessions.some((s) => s.id === dragged.id));
    const parent = own?.sessions.find((s) => s.id === dragged.id)?.parent;
    if (!own || parent === undefined) return null;
    ids = own.sessions.filter((s) => s.parent === parent).map((s) => s.id);
    anchor = hovered;
  }
  const from = ids.indexOf(dragged.id);
  const target = ids.indexOf(anchor.id);
  if (from < 0 || target < 0 || from === target) return null;
  const slot = lowerHalf ? target + 1 : target;
  const final = slot > from ? slot - 1 : slot;
  if (final === from) return null;
  return { to: final + 1, anchor, after: lowerHalf };
}
