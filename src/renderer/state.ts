// The window's copy of the Model (workspaces with their splits, and sessions in sidebar order) and
// its selection. Filled from `app.state` and kept current by Model events. No DOM here
// (unit-tested).
import type { EventMessage, Session, SessionId, Split, Workspace, WorkspaceId } from '../core/types';
import type { WindowState } from '../preload/messages';
import { paneAfterClose, panesFor, splitOf as findSplit, type PaneLayout } from './split-layout';
import { shownAs, visibleSessions } from './tree';

export class AppState {
  private workspaces = new Map<WorkspaceId, Workspace>();
  private workspaceOrder: WorkspaceId[] = [];
  private sessions = new Map<SessionId, Session>();
  private _selected: SessionId | null = null;
  private _selectedWorkspace: WorkspaceId | null = null;
  private loaded = false;
  /** Events that arrived before the first `load`: applied on top of it, in order. */
  private early: EventMessage[] = [];
  private readonly listeners = new Set<() => void>();

  /** The selected session (its terminal is shown), or null. */
  get selected(): SessionId | null {
    return this._selected;
  }

  /** The workspace new sessions go to: the selected session's, or the one picked in the sidebar. */
  get selectedWorkspace(): WorkspaceId | null {
    return this._selectedWorkspace;
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private changed(): void {
    for (const listener of [...this.listeners]) listener();
  }

  /** Replaces everything with `state` (startup, reload); keeps the selection if it still exists. */
  load(state: Pick<WindowState, 'workspaces' | 'sessions'>): void {
    this.workspaces = new Map(state.workspaces.map((ws) => [ws.id, ws]));
    this.workspaceOrder = state.workspaces.map((ws) => ws.id);
    this.sessions = new Map(state.sessions.map((s) => [s.id, s]));
    this.loaded = true;
    for (const message of this.early.splice(0)) this.applyEvent(message);
    this.fixSelection();
    this.changed();
  }

  /** A Model event. */
  apply(message: EventMessage): void {
    if (!this.loaded) {
      this.early.push(message);
      return;
    }
    this.applyEvent(message);
    this.changed();
  }

  private applyEvent(message: EventMessage): void {
    switch (message.event) {
      case 'workspace.created':
      case 'workspace.updated': {
        const ws = message.data;
        if (!this.workspaces.has(ws.id)) this.workspaceOrder.push(ws.id);
        this.workspaces.set(ws.id, ws);
        break;
      }
      case 'workspace.closed': {
        const ws = message.data;
        for (const id of ws.sessions) this.removeSession(id);
        this.workspaces.delete(ws.id);
        this.workspaceOrder = this.workspaceOrder.filter((id) => id !== ws.id);
        break;
      }
      case 'session.closed':
        this.removeSession(message.data.id);
        break;
      case 'workspaces.reordered': {
        // The full list: known workspaces in its order, any it does not name stay at the end.
        const known = new Set(this.workspaces.keys());
        const order = message.data.order;
        this.workspaceOrder = [...order.filter((id) => known.has(id)), ...this.workspaceOrder.filter((id) => !order.includes(id))];
        break;
      }
      case 'settings.changed':
        // Not part of the sidebar's state: the window applies the settings itself (`main.ts`).
        break;
      default: {
        const session = message.data;
        const before = this.sessions.get(session.id);
        this.sessions.set(session.id, session);
        // The selected session moved to another workspace: the selected workspace goes with it,
        // unless another one was picked.
        if (session.id === this._selected && before && before.workspace !== session.workspace && this._selectedWorkspace === before.workspace) {
          this._selectedWorkspace = session.workspace;
        }
      }
    }
    this.fixSelection();
  }

  /**
   * Removes a session. A selected one in a split that keeps other panes passes the selection to
   * its neighbour pane (right, else left), so the rest of the split stays shown, even when that
   * pane's row is under a folded session. The Model sends `session.closed` before the
   * `workspace.updated` that drops the session from its split, so the split is still known here.
   * Otherwise the selection passes to the session that takes its place, or, when that one is
   * hidden under a folded session, to the visible row it is under.
   */
  private removeSession(id: SessionId): void {
    const removed = this.sessions.get(id);
    if (!removed) return;
    const before = this.flat();
    const index = before.findIndex((s) => s.id === id);
    const split = findSplit(this.workspaces.get(removed.workspace)?.splits ?? [], id);
    this.sessions.delete(id);
    const pane = this._selected === id && split ? paneAfterClose(split.sessions, id, this.known) : null;
    if (pane !== null) {
      this._selected = pane;
      this._selectedWorkspace = removed.workspace;
    } else if (this._selected === id) {
      const after = before.filter((s) => s.id !== id);
      const next = after[Math.min(Math.max(index, 0), after.length - 1)];
      this._selected = next ? shownAs(this.sessionsOf(next.workspace), next.id) : null;
      if (next) this._selectedWorkspace = next.workspace;
    }
  }

  /**
   * With no (or a vanished) selected session the first session is selected, so a window with
   * sessions always shows one; the selected workspace follows.
   */
  private fixSelection(): void {
    if (this._selected === null || !this.sessions.has(this._selected)) this._selected = this.flat()[0]?.id ?? null;
    const selected = this._selected === null ? undefined : this.sessions.get(this._selected);
    if (selected && this.workspaces.has(selected.workspace) && this._selectedWorkspace === null) {
      this._selectedWorkspace = selected.workspace;
    }
    if (this._selectedWorkspace === null || !this.workspaces.has(this._selectedWorkspace)) {
      this._selectedWorkspace = selected?.workspace ?? this.workspaceOrder[0] ?? null;
    }
  }

  /** Selects a session (and its workspace); an unknown ID changes nothing. */
  select(id: SessionId): void {
    const session = this.sessions.get(id);
    if (!session || (this._selected === id && this._selectedWorkspace === session.workspace)) return;
    this._selected = id;
    this._selectedWorkspace = session.workspace;
    this.changed();
  }

  /** Picks the workspace new sessions go to (the selected session stays). */
  selectWorkspace(id: WorkspaceId): void {
    if (!this.workspaces.has(id) || this._selectedWorkspace === id) return;
    this._selectedWorkspace = id;
    this.changed();
  }

  /** Adds or updates a session known from a reply before its event arrives. */
  upsertSession(session: Session): void {
    this.sessions.set(session.id, session);
  }

  /** Adds or updates a workspace known from a reply before its event arrives. */
  upsertWorkspace(ws: Workspace): void {
    if (!this.workspaces.has(ws.id)) this.workspaceOrder.push(ws.id);
    this.workspaces.set(ws.id, ws);
  }

  workspaceList(): Workspace[] {
    return this.workspaceOrder.map((id) => this.workspaces.get(id)!).filter(Boolean);
  }

  workspace(id: WorkspaceId): Workspace | undefined {
    return this.workspaces.get(id);
  }

  session(id: SessionId): Session | undefined {
    return this.sessions.get(id);
  }

  /** The split a session is a pane of (from its workspace's `splits`), or undefined. */
  splitOf(id: SessionId): Split | undefined {
    const session = this.sessions.get(id);
    if (!session) return undefined;
    return findSplit(this.workspaces.get(session.workspace)?.splits ?? [], id);
  }

  /**
   * Whether a split's pane counts as present: the window knows its session, in any workspace. While
   * the events of a split's move to another workspace arrive, its sessions are in two workspaces
   * for a moment, and the split must stay shown whole.
   */
  private readonly known = (id: SessionId): boolean => this.sessions.has(id);

  /**
   * The panes the terminal area shows for a session (by default the selected one): its split's
   * known sessions left to right with their widths, or the session alone; nothing without one.
   */
  panes(id: SessionId | null = this._selected): PaneLayout {
    const session = id === null ? undefined : this.sessions.get(id);
    if (!session) return { split: null, panes: [] };
    const splits = this.workspaces.get(session.workspace)?.splits ?? [];
    return panesFor(splits, session.id, this.known);
  }

  /**
   * A workspace's sessions in sidebar order. A listed session whose own `workspace` is another one
   * is left out: during a move both workspaces list it for a moment (the target's
   * `workspace.updated` comes first, the old one's last), and it shows only under its own.
   */
  sessionsOf(id: WorkspaceId): Session[] {
    const ws = this.workspaces.get(id);
    if (!ws) return [];
    return ws.sessions.map((sid) => this.sessions.get(sid)).filter((s): s is Session => s?.workspace === id);
  }

  /** The IDs of every known session (also one a reply told about before its workspace lists it). */
  sessionIds(): Set<SessionId> {
    return new Set(this.sessions.keys());
  }

  /** Every session in sidebar order. */
  flat(): Session[] {
    return this.workspaceOrder.flatMap((id) => this.sessionsOf(id));
  }

  /** Every session the sidebar shows (none under a folded session), in sidebar order. */
  visibleFlat(): Session[] {
    return this.workspaceOrder.flatMap((id) => visibleSessions(this.sessionsOf(id)));
  }
}
