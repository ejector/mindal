// Sidebar: workspaces (name, add-session and close buttons) and their sessions (name, title as
// secondary text, status indicator, close button; exited sessions dimmed). Click selects;
// double-click renames inline (Enter or leaving the field saves, Esc cancels). Right-click opens
// a row's context menu (`context-menu.ts`: rename, close, and a new session for a workspace)
// without selecting the row or moving the focus; the row is outlined while the menu is open. The
// menu first asks main for the folder's recent Claude sessions (it opens without them after about
// 1.5 s or on a failure); picking one from the `Claude Sessions` submenu resumes it and
// selects it; its `New` item starts a new Claude session.
//
// Keyboard: clicking a workspace row (or the list's empty space) gives the sidebar the focus;
// Up/Down then move through workspaces and sessions (a session is selected as it is reached),
// Enter on macOS / F2 on Windows and Linux renames the item, Esc goes back to the terminal (as
// does Enter on Windows and Linux). Clicking a session puts the focus into its terminal.
//
// Dragging: rows are draggable (not while renamed). A workspace row drags its whole group within
// the workspace list, a session row within its own workspace only. HTML5 drag and drop with the
// custom mime type `ROW_MIME` (no `text/plain`, so a drop on the terminal inserts nothing, and a
// document-level guard refuses every drag that is neither a file drag nor a sidebar drag over
// the list; it stays here, next to the drag state it needs). The dragged item
// is dimmed, a line shows where it lands (`drop-before` / `drop-after`), and the "not allowed"
// cursor shows where it cannot. `drag-order.ts` computes the final position; the Model orders.
import type { ClaudeSessionOffer, Session, SessionId, StatusState, Workspace, WorkspaceId } from '../core/types';
import type { PageMenuItem } from '../preload/messages';
import { planDrop, ROW_MIME, type DragItem, type DropPlan } from './drag-order';
import { CONTEXT_ITEM, SESSION_MENU, WORKSPACE_MENU, claudePick, claudeSubmenu, type ClaudeRow } from './context-menu';
import { isRenameKey } from './shortcuts';
import type { AppState } from './state';

export interface SidebarActions {
  /** The user picked a session (`focusTerminal`: by mouse; the keyboard keeps the focus in the sidebar). */
  selectSession(id: SessionId, focusTerminal: boolean): void;
  /** Gives the keyboard focus to the shown terminal. */
  focusTerminal(): void;
  selectWorkspace(id: WorkspaceId): void;
  newSession(workspace: WorkspaceId): void;
  newWorkspace(): void;
  closeSession(id: SessionId): void;
  closeWorkspace(id: WorkspaceId): void;
  /** Settles once main answered (a rejected name keeps the old one). */
  renameSession(id: SessionId, name: string): Promise<void>;
  renameWorkspace(id: WorkspaceId, name: string): Promise<void>;
  /** Moves a workspace / a session of its workspace to the final 1-based position `to`. */
  moveWorkspace(id: WorkspaceId, to: number): void;
  moveSession(id: SessionId, to: number): void;
  /** Shows a context menu at (`x`, `y`): the picked item's id once it has closed, or null. */
  contextMenu(items: readonly PageMenuItem[], x: number, y: number): Promise<string | null>;
  /** The recent Claude sessions of a workspace's or a session's folder (rejects on failure). */
  claudeSessions(target: ClaudeTarget): Promise<ClaudeSessionOffer[]>;
  /** Resumes a Claude session from the menu: selects the session it runs in and focuses its terminal. */
  resumeClaude(target: ClaudeTarget, claude: string): Promise<void>;
  /** Starts a new Claude session from the menu: selects the session it runs in and focuses its terminal. */
  newClaude(target: ClaudeTarget): Promise<void>;
}

/** What a Claude sessions menu belongs to. */
export type ClaudeTarget = { workspace: WorkspaceId } | { session: SessionId };

/** How long the menu waits for the Claude sessions before it shows without them. */
const CLAUDE_ROWS_TIMEOUT_MS = 1500;

/** The rows, or none on a failure or when main takes longer than `CLAUDE_ROWS_TIMEOUT_MS`. */
function claudeRowsInTime(listing: Promise<readonly ClaudeRow[]>): Promise<readonly ClaudeRow[]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<readonly ClaudeRow[]>((resolve) => {
    timer = setTimeout(() => resolve([]), CLAUDE_ROWS_TIMEOUT_MS);
  });
  return Promise.race([listing.catch(() => []), timeout]).finally(() => clearTimeout(timer));
}

type Editing = { kind: 'workspace' | 'session'; id: string };
/** A sidebar item: a workspace row or a session row. */
type Item = Editing;

/** The indicator per status: text of the badge (none for the animated `working` and for `idle`). */
const STATUS_BADGES: Record<StatusState, string> = {
  working: '',
  blocked: 'blocked',
  done: 'done',
  error: 'error',
  idle: '',
};

function button(className: string, label: string, title: string, onClick: () => void): HTMLButtonElement {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = className;
  b.textContent = label;
  b.title = title;
  b.setAttribute('aria-label', title);
  b.addEventListener('click', (event) => {
    event.stopPropagation();
    onClick();
  });
  // Buttons must not start a rename or select on double-click.
  b.addEventListener('dblclick', (event) => event.stopPropagation());
  return b;
}

interface WorkspaceItem {
  group: HTMLDivElement;
  row: HTMLDivElement;
  name: HTMLSpanElement;
}

interface SessionItem {
  row: HTMLDivElement;
  name: HTMLSpanElement;
  title: HTMLSpanElement;
  status: HTMLSpanElement;
}

/** Puts `children` into `parent` in this order, moving only what is out of place. */
function arrange(parent: HTMLElement, children: HTMLElement[]): void {
  children.forEach((child, index) => {
    if (parent.children[index] !== child) parent.insertBefore(child, parent.children[index] ?? null);
  });
  while (parent.children.length > children.length) parent.lastElementChild!.remove();
}

export class Sidebar {
  /** A name being edited: renders wait until it is done (the field must survive them). */
  private editing: Editing | null = null;
  /** Counts the context menu opens: a menu waiting for its Claude sessions gives way to a newer one. */
  private contextOpens = 0;
  /** The row outlined by the latest context menu open. */
  private contextRow: HTMLElement | null = null;
  private readonly list: HTMLDivElement;
  /**
   * The elements of every item, kept across renders: a render only changes their text, classes
   * and order, so a click is never lost to a row replaced between mousedown and mouseup (titles
   * change several times a second while a program animates its title).
   */
  private readonly workspaceItems = new Map<WorkspaceId, WorkspaceItem>();
  private readonly sessionItems = new Map<SessionId, SessionItem>();
  /** The item the keyboard acts on while the sidebar has the focus (the selected session otherwise). */
  private cursor: Item | null = null;
  /** The drag in progress (started in this sidebar) and where it would land now. */
  private drag: { item: DragItem; element: HTMLElement } | null = null;
  private indicator: HTMLElement | null = null;

  constructor(
    private readonly root: HTMLElement,
    private readonly state: AppState,
    private readonly actions: SidebarActions,
    private readonly platform: string,
  ) {
    const header = document.createElement('div');
    header.className = 'sidebar-header';
    const title = document.createElement('span');
    title.className = 'sidebar-title';
    title.textContent = 'Workspaces';
    header.append(title, button('new-workspace', '+', 'New workspace', () => actions.newWorkspace()));
    this.list = document.createElement('div');
    this.list.className = 'sidebar-list';
    this.list.tabIndex = 0;
    this.list.setAttribute('role', 'tree');
    this.list.setAttribute('aria-label', 'Workspaces and sessions');
    this.list.addEventListener('keydown', (event) => this.onKeyDown(event));
    this.list.addEventListener('focus', () => this.render());
    this.list.addEventListener('blur', () => this.render());
    // A click on the list's empty space focuses the sidebar (rows decide for themselves).
    this.list.addEventListener('click', (event) => {
      if (event.target === this.list) this.focusList(null);
    });
    root.replaceChildren(header, this.list);
    this.listenForDrag();
  }

  /** The element of an item for the drag: a workspace's whole group, a session's row. */
  private elementOf(item: DragItem): HTMLElement | undefined {
    return item.kind === 'workspace' ? this.workspaceItems.get(item.id)?.group : this.sessionItems.get(item.id)?.row;
  }

  private clearDrag(): void {
    this.drag?.element.classList.remove('dragging');
    this.clearIndicator();
    this.drag = null;
  }

  private clearIndicator(): void {
    this.indicator?.classList.remove('drop-before', 'drop-after');
    this.indicator = null;
  }

  /** Where the drag would land at the event's pointer, against the current state (null: nowhere). */
  private planFor(event: DragEvent): DropPlan | null {
    const drag = this.drag;
    if (!drag || !(event.target instanceof Element)) return null;
    // A workspace's group (any row inside it counts for a workspace drag) or a session row.
    const element = event.target.closest<HTMLElement>(drag.item.kind === 'workspace' ? '.workspace' : '.session');
    const id = element?.dataset.id;
    if (!element || !id) return null;
    const rect = element.getBoundingClientRect();
    const workspaces = this.state.workspaceList().map((w) => ({
      id: w.id,
      sessions: this.state.sessionsOf(w.id).map((s) => s.id),
    }));
    // A session drag hovering a workspace row's group finds no session row: no plan.
    const over = { kind: drag.item.kind, id } as DragItem;
    return planDrop(workspaces, drag.item, over, event.clientY >= rect.top + rect.height / 2);
  }

  private listenForDrag(): void {
    const list = this.list;
    list.addEventListener('dragstart', (event) => {
      const target = event.target instanceof Element ? event.target : null;
      const row = target?.closest<HTMLElement>('.workspace-row, .session');
      const id = (row?.classList.contains('session') ? row : row?.parentElement)?.dataset.id;
      if (!row || !id || this.editing || !event.dataTransfer) {
        event.preventDefault();
        return;
      }
      const item: DragItem = row.classList.contains('session') ? { kind: 'session', id } : { kind: 'workspace', id };
      const element = this.elementOf(item);
      if (!element) {
        event.preventDefault();
        return;
      }
      event.dataTransfer.setData(ROW_MIME, id);
      event.dataTransfer.effectAllowed = 'move';
      this.drag = { item, element };
      // After the browser took the drag image, so the image itself is not dimmed.
      setTimeout(() => this.drag?.element === element && element.classList.add('dragging'), 0);
    });
    list.addEventListener('dragover', (event) => {
      const drag = this.drag;
      if (!drag || !event.dataTransfer) return;
      const plan = this.planFor(event);
      const anchor = plan ? this.elementOf(plan.anchor) : undefined;
      if (this.indicator !== anchor) this.clearIndicator();
      if (!plan || !anchor) {
        event.dataTransfer.dropEffect = 'none';
        return;
      }
      event.preventDefault(); // a drop is allowed here
      event.dataTransfer.dropEffect = 'move';
      anchor.classList.toggle('drop-before', !plan.after);
      anchor.classList.toggle('drop-after', plan.after);
      this.indicator = anchor;
    });
    list.addEventListener('drop', (event) => {
      const drag = this.drag;
      if (!drag) return;
      // Against the current order: it may have changed since the last dragover.
      const plan = this.planFor(event);
      event.preventDefault();
      this.clearDrag();
      if (!plan) return;
      if (drag.item.kind === 'workspace') this.actions.moveWorkspace(drag.item.id, plan.to);
      else this.actions.moveSession(drag.item.id, plan.to);
    });
    // Esc, a drop outside the list or a refused drop all end here: nothing is moved.
    // On the document, so a dragend that bubbles past the list is caught too (a source removed
    // during the drag is cleared by render()).
    document.addEventListener('dragend', () => this.clearDrag(), true);
    list.addEventListener('dragleave', (event) => {
      if (!(event.relatedTarget instanceof Node && list.contains(event.relatedTarget))) {
        this.clearIndicator();
      }
    });

    // The guard: apart from files (the terminal's own drop handling) and this sidebar's drags
    // over its list, nothing may be dropped anywhere, so no text lands in a terminal.
    const guard = (event: DragEvent): boolean => {
      if (event.dataTransfer?.types.includes('Files')) return false;
      return !(this.drag && event.target instanceof Node && list.contains(event.target));
    };
    document.addEventListener(
      'dragover',
      (event) => {
        if (!guard(event) || !event.dataTransfer) return;
        event.preventDefault(); // an uncancelled dragover ignores dropEffect
        event.dataTransfer.dropEffect = 'none';
      },
      true,
    );
    document.addEventListener(
      'drop',
      (event) => {
        if (!guard(event)) return;
        event.preventDefault();
        event.stopPropagation();
      },
      true,
    );
  }

  /** Whether the keyboard focus is in the sidebar (its list or a rename field). */
  hasFocus(): boolean {
    return this.root.contains(document.activeElement);
  }

  /** Focuses the list with the keyboard on `item` (the selected session when null). */
  private focusList(item: Item | null): void {
    this.cursor = item;
    this.list.focus();
    this.render();
  }

  /** Every item in sidebar order. */
  private items(): Item[] {
    return this.state.workspaceList().flatMap((ws): Item[] => [
      { kind: 'workspace', id: ws.id },
      ...this.state.sessionsOf(ws.id).map((s): Item => ({ kind: 'session', id: s.id })),
    ]);
  }

  /** The item the keyboard acts on: the cursor if it still exists, else the selected session. */
  private current(): Item | null {
    const items = this.items();
    const cursor = this.cursor;
    if (cursor && items.some((i) => i.kind === cursor.kind && i.id === cursor.id)) return cursor;
    const selected = this.state.selected;
    if (selected !== null && this.state.session(selected)) return { kind: 'session', id: selected };
    return items[0] ?? null;
  }

  private onKeyDown(event: KeyboardEvent): void {
    if (event.target !== this.list || this.editing) return;
    const current = this.current();
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const items = this.items();
      if (items.length === 0) return;
      const index = current ? items.findIndex((i) => i.kind === current.kind && i.id === current.id) : -1;
      const delta = event.key === 'ArrowDown' ? 1 : -1;
      const next = items[Math.min(Math.max(index + delta, 0), items.length - 1)]!;
      this.cursor = next;
      if (next.kind === 'session') this.actions.selectSession(next.id, false);
      else this.actions.selectWorkspace(next.id);
      this.render();
    } else if (isRenameKey(event, this.platform)) {
      event.preventDefault();
      if (current) this.startRename(current.kind, current.id);
    } else if (event.key === 'Escape' || event.key === 'Enter') {
      event.preventDefault();
      this.actions.focusTerminal();
    }
  }

  render(): void {
    if (this.editing) return; // the edit's end renders
    const workspaces = this.state.workspaceList();
    const liveWorkspaces = new Set<WorkspaceId>();
    const liveSessions = new Set<SessionId>();
    // The keyboard cursor shows only while the list has the focus (computed once per render).
    const cursor = document.activeElement === this.list ? this.current() : null;
    const isCursor = (kind: Item['kind'], id: string): boolean => cursor !== null && cursor.kind === kind && cursor.id === id;
    const groups = workspaces.map((ws) => {
      liveWorkspaces.add(ws.id);
      const item = this.renderWorkspace(ws, isCursor('workspace', ws.id));
      const rows = this.state.sessionsOf(ws.id).map((session) => {
        liveSessions.add(session.id);
        return this.renderSession(session, isCursor('session', session.id));
      });
      arrange(item.group, [item.row, ...rows]);
      return item.group;
    });
    arrange(this.list, groups);
    if (this.drag && !(this.drag.item.kind === 'workspace' ? liveWorkspaces : liveSessions).has(this.drag.item.id)) {
      this.clearDrag(); // the dragged row was closed mid-drag
    }
    for (const id of this.workspaceItems.keys()) if (!liveWorkspaces.has(id)) this.workspaceItems.delete(id);
    for (const id of this.sessionItems.keys()) if (!liveSessions.has(id)) this.sessionItems.delete(id);
  }

  private renderWorkspace(ws: Workspace, cursor: boolean): WorkspaceItem {
    let item = this.workspaceItems.get(ws.id);
    if (!item) {
      const group = document.createElement('div');
      group.className = 'workspace';
      group.dataset.id = ws.id;
      const row = document.createElement('div');
      row.className = 'workspace-row';
      const name = document.createElement('span');
      name.className = 'workspace-name';
      row.draggable = true;
      row.append(
        name,
        button('add-session', '+', 'New session', () => this.actions.newSession(ws.id)),
        button('close', '×', 'Close workspace', () => this.actions.closeWorkspace(ws.id)),
      );
      row.addEventListener('click', () => {
        this.actions.selectWorkspace(ws.id);
        this.focusList({ kind: 'workspace', id: ws.id });
      });
      row.addEventListener('dblclick', () => this.startRename('workspace', ws.id));
      this.listenForContextMenu(row, 'workspace', ws.id);
      item = { group, row, name };
      this.workspaceItems.set(ws.id, item);
    }
    item.group.classList.toggle('selected-workspace', ws.id === this.state.selectedWorkspace);
    item.row.classList.toggle('cursor', cursor);
    if (item.row.title !== ws.cwd) item.row.title = ws.cwd;
    if (item.name.textContent !== ws.name) item.name.textContent = ws.name;
    return item;
  }

  private renderSession(session: Session, cursor: boolean): HTMLElement {
    let item = this.sessionItems.get(session.id);
    if (!item) {
      const row = document.createElement('div');
      row.className = 'session';
      row.draggable = true;
      row.dataset.id = session.id;
      const text = document.createElement('div');
      text.className = 'session-text';
      const name = document.createElement('span');
      name.className = 'session-name';
      const title = document.createElement('span');
      title.className = 'session-title';
      text.append(name, title);
      const status = document.createElement('span');
      status.className = 'status';
      row.append(text, status, button('close', '×', 'Close session', () => this.actions.closeSession(session.id)));
      row.addEventListener('click', () => {
        this.cursor = null;
        this.actions.selectSession(session.id, true);
      });
      row.addEventListener('dblclick', () => this.startRename('session', session.id));
      this.listenForContextMenu(row, 'session', session.id);
      item = { row, name, title, status };
      this.sessionItems.set(session.id, item);
    }
    const { row, name, title } = item;
    this.renderStatus(item, session);
    row.classList.toggle('cursor', cursor);
    if (row.dataset.state !== session.state) row.dataset.state = session.state;
    row.classList.toggle('exited', session.state === 'exited');
    const selected = session.id === this.state.selected;
    row.classList.toggle('selected', selected);
    if (selected) row.setAttribute('aria-current', 'true');
    else row.removeAttribute('aria-current');
    if (name.textContent !== session.name) name.textContent = session.name;
    if (title.textContent !== session.title) title.textContent = session.title;
    const tooltip = session.title ? `${session.name} — ${session.title}` : session.name;
    if (row.title !== tooltip) row.title = tooltip;
    return row;
  }

  /**
   * Right-click on an item's row (on macOS Ctrl+click as well) opens its context menu. The
   * secondary press does not move the focus (the terminal keeps it), and no menu opens while a
   * name is being edited.
   */
  private listenForContextMenu(row: HTMLElement, kind: Item['kind'], id: string): void {
    row.addEventListener('mousedown', (event) => {
      const secondary = event.button === 2 || (this.platform === 'darwin' && event.button === 0 && event.ctrlKey);
      if (secondary && !this.editing) event.preventDefault();
    });
    row.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      if (this.editing) return;
      void this.openContextMenu(row, kind, id, event.clientX, event.clientY);
    });
  }

  private async openContextMenu(row: HTMLElement, kind: Item['kind'], id: string, x: number, y: number): Promise<void> {
    const open = ++this.contextOpens;
    const exists = (): boolean => (kind === 'session' ? !!this.state.session(id) : !!this.state.workspace(id));
    const target: ClaudeTarget = kind === 'session' ? { session: id } : { workspace: id };
    this.contextRow?.classList.remove('context-target');
    this.contextRow = row;
    row.classList.add('context-target');
    let picked: string | null;
    try {
      const rows = await claudeRowsInTime(this.actions.claudeSessions(target));
      // A newer menu opened, the item is being renamed or an agent closed it while main answered.
      if (open !== this.contextOpens || this.editing || !exists()) return;
      const base = kind === 'session' ? SESSION_MENU : WORKSPACE_MENU;
      picked = await this.actions.contextMenu([...base, ...claudeSubmenu(rows, Date.now())], x, y);
    } finally {
      // Only the latest open owns the outline; a newer one has moved it to its own row.
      if (open === this.contextOpens) {
        row.classList.remove('context-target');
        this.contextRow = null;
      }
    }
    // An agent may have closed the item while the menu was open: its items have nothing to act on.
    if (!exists()) return;
    const claude = claudePick(picked);
    if (claude !== null) {
      void this.actions.resumeClaude(target, claude).catch(() => {});
      return;
    }
    switch (picked) {
      case CONTEXT_ITEM.claudeNew:
        void this.actions.newClaude(target).catch(() => {});
        break;
      case CONTEXT_ITEM.sessionRename:
        this.startRename('session', id);
        break;
      case CONTEXT_ITEM.sessionClose:
        this.actions.closeSession(id);
        break;
      case CONTEXT_ITEM.workspaceNewSession:
        this.actions.newSession(id);
        break;
      case CONTEXT_ITEM.workspaceRename:
        this.startRename('workspace', id);
        break;
      case CONTEXT_ITEM.workspaceClose:
        this.actions.closeWorkspace(id);
        break;
    }
  }

  /** The status indicator: animated for `working`, a badge for `blocked`, `done` and `error`, nothing for `idle`. */
  private renderStatus(item: SessionItem, session: Session): void {
    const { state, msg } = session.status;
    const { row, status } = item;
    if (row.dataset.status !== state) row.dataset.status = state;
    if (status.dataset.state !== state) status.dataset.state = state;
    const badge = STATUS_BADGES[state];
    if (status.textContent !== badge) status.textContent = badge;
    const label = state === 'idle' ? '' : msg ? `${state}: ${msg}` : state;
    if (status.title !== label) status.title = label;
    if (label) status.setAttribute('aria-label', label);
    else status.removeAttribute('aria-label');
  }

  /** Replaces the item's name with a text field (double-click, or Enter / F2 in the focused sidebar). */
  startRename(kind: Editing['kind'], id: string): void {
    if (this.editing) return;
    const current = kind === 'workspace' ? this.state.workspace(id)?.name : this.state.session(id)?.name;
    const label = kind === 'workspace' ? this.workspaceItems.get(id)?.name : this.sessionItems.get(id)?.name;
    if (current === undefined || !label || !label.isConnected) return;

    this.editing = { kind, id };
    // A text field inside a draggable row would drag the row instead of selecting text.
    const row = label.closest<HTMLElement>('.workspace-row, .session');
    if (row) row.draggable = false;
    const input = document.createElement('input');
    input.className = 'rename-input';
    input.value = current;
    input.setAttribute('aria-label', kind === 'workspace' ? 'Workspace name' : 'Session name');
    label.replaceWith(input);
    input.focus();
    input.select();

    let finished = false;
    const finish = async (save: boolean): Promise<void> => {
      if (finished) return;
      finished = true;
      const name = input.value.trim();
      if (save && name !== '' && name !== current) {
        await (kind === 'workspace' ? this.actions.renameWorkspace(id, name) : this.actions.renameSession(id, name));
      }
      // The label is kept across renders: put it back, and the render brings its text up to date.
      const hadFocus = document.activeElement === input;
      input.replaceWith(label);
      this.editing = null;
      if (row) row.draggable = true;
      // A rename started from the keyboard goes back to the list; from a double-click as well.
      if (hadFocus) this.list.focus();
      this.render();
    };
    input.addEventListener('keydown', (event) => {
      event.stopPropagation();
      if (event.key === 'Enter') {
        event.preventDefault();
        void finish(true);
      } else if (event.key === 'Escape') {
        event.preventDefault();
        void finish(false);
      }
    });
    input.addEventListener('blur', () => void finish(true));
    input.addEventListener('click', (event) => event.stopPropagation());
    input.addEventListener('dblclick', (event) => event.stopPropagation());
  }
}
