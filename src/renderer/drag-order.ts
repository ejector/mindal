// Where a dragged sidebar row lands (no DOM): from the dragged item, the hovered row and the
// pointer's half of it, the final 1-based position `to` that `workspace.move` / `session.move`
// take, and the row the drop indicator goes on. A workspace is dragged as a whole group: hovering
// any row inside a group targets that group's workspace. A session lands only inside its own
// workspace.
import type { SessionId, WorkspaceId } from '../core/types';

/** The mime type of a sidebar drag (no `text/plain`: a drop on the terminal inserts nothing). */
export const ROW_MIME = 'application/x-mindal-row';

export type DragItem = { kind: 'workspace'; id: WorkspaceId } | { kind: 'session'; id: SessionId };

/** The sidebar's order: workspaces with their sessions' IDs. */
export interface OrderedWorkspace {
  id: WorkspaceId;
  sessions: readonly SessionId[];
}

export interface DropPlan {
  /** The final 1-based position inside the list (workspaces) or the session's workspace. */
  to: number;
  /** The item the indicator goes on, and which side of it. */
  anchor: DragItem;
  after: boolean;
}

/**
 * `hovered` is the row under the pointer, `lowerHalf` whether the pointer is in its lower half.
 * Null where the row cannot land: on itself, on a session of another workspace, on a row of the
 * other kind (for a session drag), or where it already stands.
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
    const owner =
      hovered.kind === 'workspace' ? hovered.id : workspaces.find((w) => w.sessions.includes(hovered.id))?.id;
    if (owner === undefined) return null;
    anchor = { kind: 'workspace', id: owner };
  } else {
    if (hovered.kind !== 'session') return null;
    const own = workspaces.find((w) => w.sessions.includes(dragged.id));
    if (!own || !own.sessions.includes(hovered.id)) return null;
    ids = own.sessions;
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
