// Sidebar: workspaces (name, add-session and close buttons) and their sessions (name, title as
// secondary text or, while the session has a status message, that message in its place
// (`activity.ts`), status indicator, close button; exited sessions dimmed). Click selects;
// double-click renames inline (Enter or leaving the field saves, Esc cancels). Right-click opens
// a row's context menu (`context-menu.ts`: rename, close, and a new session for a workspace)
// without selecting the row or moving the focus; the row is outlined while the menu is open. The
// menu (drawn by the page on every OS) opens at once, its `Claude Sessions` submenu showing
// `Loading…` until main has listed the folder's recent Claude sessions, which then replace it,
// also while the submenu is open (none on a failure); picking one resumes it and selects it; its
// `New` item starts a new Claude session.
//
// Splits: a session in a split carries a split mark with its split's number in its workspace
// (1, 2, … in the order of `Workspace.splits`), so the members of each split can be told apart
// wherever their rows are; the rows of the shown split get a light highlight (the selected row
// keeps the strong one).
//
// Tree: a session started under another one shows under it, indented by its depth (`tree.ts`); a
// session with children has a fold arrow (`session.fold`, saved by the Model). A folded session
// hides its descendants and shows the status of a hidden blocked/done one. Folding a session
// whose descendant is selected selects the folded session; a hidden selected session (folded by
// an API client) marks the visible row it is under as selected.
//
// Keyboard: clicking a workspace row (or the list's empty space) gives the sidebar the focus;
// Up/Down then move through workspaces and the visible sessions (a session is selected as it is
// reached), Left folds a session or goes to its parent, Right unfolds it or goes to its first child,
// Enter on macOS / F2 on Windows and Linux renames the item, Esc goes back to the terminal (as
// does Enter on Windows and Linux). Clicking a session puts the focus into its terminal.
//
// Dragging: rows are draggable (not while renamed). A workspace row drags its whole group within
// the workspace list, a session row among its siblings, or to another workspace (beside a top-level
// session there, or onto the workspace's row: last in it), with its descendants. HTML5 drag and drop with the
// custom mime type `ROW_MIME` (no `text/plain`, so a drop on the terminal inserts nothing, and a
// document-level guard refuses every drag that is neither a file drag nor a sidebar drag over
// the list; it stays here, next to the drag state it needs). The dragged item
// is dimmed, a line shows where it lands (`drop-before` / `drop-after`; after a sibling's last
// visible descendant when it lands after the sibling's block, where the lower half of that row
// lands it too), a workspace row that takes a session is outlined (`drop-into`), and the "not allowed"
// cursor shows where it cannot. `drag-order.ts` computes the final position; the Model orders.
import type { ClaudeSessionOffer, SessionId, SessionStatus, StatusState, Workspace, WorkspaceId } from '../core/types';
import type { PageMenuItem } from '../preload/messages';
import { activityText } from './activity';
import { planDrop, ROW_MIME, type DragItem, type DropPlan } from './drag-order';
import {
  CONTEXT_ITEM,
  WORKSPACE_MENU,
  claudePick,
  claudeSubmenu,
  fillClaudeSubmenu,
  moveToPick,
  sessionMenu,
  splitWithPick,
  type ReplaceableMenu,
} from './context-menu';
import { isRenameKey } from './shortcuts';
import { joinCandidates, splitNumbers, splitOf } from './split-layout';
import type { AppState } from './state';
import { descendants, shownAs, treeRows, visibleSessions, type TreeRow } from './tree';

export interface SidebarActions {
  /** The user picked a session (`focusTerminal`: by mouse; the keyboard keeps the focus in the sidebar). */
  selectSession(id: SessionId, focusTerminal: boolean): void;
  /** Gives the keyboard focus to the shown terminal. */
  focusTerminal(): void;
  selectWorkspace(id: WorkspaceId): void;
  newSession(workspace: WorkspaceId): void;
  newWorkspace(): void;
  closeSession(id: SessionId): void;
  /** A new shell pane right of the session, in a split with it: selected and focused. */
  splitSession(id: SessionId): void;
  /** Takes the session out of its split (it keeps running). */
  unsplitSession(id: SessionId): void;
  /**
   * Split With: shows session `withSession` beside `id` (one joins the other's split, `menuJoin`),
   * then selects `id` and focuses its pane.
   */
  joinFromMenu(id: SessionId, withSession: SessionId): void;
  closeWorkspace(id: WorkspaceId): void;
  /** Settles once main answered (a rejected name keeps the old one). */
  renameSession(id: SessionId, name: string): Promise<void>;
  renameWorkspace(id: WorkspaceId, name: string): Promise<void>;
  /** Moves a workspace to the final 1-based position `to`. */
  moveWorkspace(id: WorkspaceId, to: number): void;
  /**
   * Moves a session just before / after `anchor`: a sibling, or a top-level session of another
   * workspace, named by `workspace` (any other anchor is refused).
   */
  moveSession(id: SessionId, anchor: SessionId, after: boolean, workspace?: WorkspaceId): void;
  /** Moves a session to another workspace, last there. */
  moveSessionToWorkspace(id: SessionId, workspace: WorkspaceId): void;
  /** Folds (hides its descendants) or unfolds a session. */
  foldSession(id: SessionId, folded: boolean): void;
  /** Shows a context menu at (`x`, `y`) at once (a newer one closes it). */
  contextMenu(items: readonly PageMenuItem[], x: number, y: number): ContextMenu;
  /** The recent Claude sessions of a workspace's or a session's folder (rejects on failure). */
  claudeSessions(target: ClaudeTarget): Promise<ClaudeSessionOffer[]>;
  /** Resumes a Claude session from the menu: selects the session it runs in and focuses its terminal. */
  resumeClaude(target: ClaudeTarget, claude: string): Promise<void>;
  /** Starts a new Claude session from the menu: selects the session it runs in and focuses its terminal. */
  newClaude(target: ClaudeTarget): Promise<void>;
}

/** What a Claude sessions menu belongs to. */
export type ClaudeTarget = { workspace: WorkspaceId } | { session: SessionId };

/**
 * An open context menu: the picked item's id once it has closed (null without a pick), and a
 * way to fill a submenu while it is open.
 */
export interface ContextMenu extends ReplaceableMenu {
  readonly picked: Promise<string | null>;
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
  /** The fold arrow, shown on a session with children. */
  fold: HTMLButtonElement;
  name: HTMLSpanElement;
  title: HTMLSpanElement;
  /** The activity line: the session's own status message, in the place of the title while shown. */
  activity: HTMLSpanElement;
  /** The split mark: the number of the session's split in its workspace (hidden outside a split). */
  split: HTMLSpanElement;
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
  /** Counts the context menu opens: the latest one owns the row's outline. */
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
  /** The drag in progress (started in this sidebar): the item and its dimmed elements (a session's descendants too). */
  private drag: { item: DragItem; elements: HTMLElement[] } | null = null;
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

  /** The rows a session's drag dims: its own and its descendants'. */
  private blockRows(id: SessionId): HTMLElement[] {
    const session = this.state.session(id);
    if (!session) return [];
    return [id, ...descendants(this.state.sessionsOf(session.workspace), id)]
      .map((s) => this.sessionItems.get(s)?.row)
      .filter((row): row is HTMLDivElement => row !== undefined);
  }

  private clearDrag(): void {
    for (const element of this.drag?.elements ?? []) element.classList.remove('dragging');
    this.clearIndicator();
    this.drag = null;
  }

  private clearIndicator(): void {
    this.indicator?.classList.remove('drop-before', 'drop-after', 'drop-into');
    this.indicator = null;
  }

  /** Where the drag would land at the event's pointer, against the current state (null: nowhere). */
  private planFor(event: DragEvent): DropPlan | null {
    const drag = this.drag;
    if (!drag || !(event.target instanceof Element)) return null;
    // A workspace drag: the group (any row inside it counts). A session drag: a session's row or a
    // workspace's own row (whose ID is on its group).
    const element = event.target.closest<HTMLElement>(drag.item.kind === 'workspace' ? '.workspace' : '.session, .workspace-row');
    const session = element?.classList.contains('session') ?? false;
    const id = (element?.classList.contains('workspace-row') ? element.parentElement : element)?.dataset.id;
    if (!element || !id) return null;
    const rect = element.getBoundingClientRect();
    const workspaces = this.state.workspaceList().map((w) => ({
      id: w.id,
      sessions: treeRows(this.state.sessionsOf(w.id)).map((row) => ({ id: row.session.id, parent: row.parent, hidden: row.hidden })),
    }));
    const over: DragItem = { kind: session ? 'session' : 'workspace', id };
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
      const elements = item.kind === 'session' ? this.blockRows(item.id) : [element];
      this.drag = { item, elements };
      // After the browser took the drag image, so the image itself is not dimmed.
      setTimeout(() => {
        if (this.drag?.elements === elements) for (const e of elements) e.classList.add('dragging');
      }, 0);
    });
    list.addEventListener('dragover', (event) => {
      const drag = this.drag;
      if (!drag || !event.dataTransfer) return;
      const plan = this.planFor(event);
      const anchor = plan ? this.elementOf(plan.indicator) : undefined;
      if (this.indicator !== anchor) this.clearIndicator();
      if (!plan || !anchor) {
        event.dataTransfer.dropEffect = 'none';
        return;
      }
      event.preventDefault(); // a drop is allowed here
      event.dataTransfer.dropEffect = 'move';
      const into = plan.into === true;
      anchor.classList.toggle('drop-into', into);
      anchor.classList.toggle('drop-before', !into && !plan.after);
      anchor.classList.toggle('drop-after', !into && plan.after);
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
      if (drag.item.kind === 'workspace') {
        if (plan.to !== undefined) this.actions.moveWorkspace(drag.item.id, plan.to);
      } else if (plan.anchor.kind === 'session') this.actions.moveSession(drag.item.id, plan.anchor.id, plan.after, plan.workspace);
      else this.actions.moveSessionToWorkspace(drag.item.id, plan.anchor.id);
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

  /** Every visible item in sidebar order. */
  private items(): Item[] {
    return this.state.workspaceList().flatMap((ws): Item[] => [
      { kind: 'workspace', id: ws.id },
      ...visibleSessions(this.state.sessionsOf(ws.id)).map((s): Item => ({ kind: 'session', id: s.id })),
    ]);
  }

  /**
   * The item the keyboard acts on: the cursor if it is still shown, else the selected session's
   * row (a hidden one's visible ancestor).
   */
  private current(): Item | null {
    const items = this.items();
    const cursor = this.cursor;
    if (cursor && items.some((i) => i.kind === cursor.kind && i.id === cursor.id)) return cursor;
    const selected = this.state.selected === null ? undefined : this.state.session(this.state.selected);
    if (selected) return { kind: 'session', id: shownAs(this.state.sessionsOf(selected.workspace), selected.id) };
    return items[0] ?? null;
  }

  /** Moves the keyboard cursor to `item`; a session is selected as it is reached. */
  private moveCursor(item: Item): void {
    this.cursor = item;
    if (item.kind === 'session') this.actions.selectSession(item.id, false);
    else this.actions.selectWorkspace(item.id);
    this.render();
  }

  /**
   * Folds or unfolds a session. A fold that hides the selected session (or the keyboard cursor)
   * moves it to the folded session.
   */
  private setFolded(id: SessionId, folded: boolean): void {
    const session = this.state.session(id);
    if (!session) return;
    if (folded) {
      const hidden = new Set(descendants(this.state.sessionsOf(session.workspace), id));
      if (this.state.selected !== null && hidden.has(this.state.selected)) this.actions.selectSession(id, false);
      if (this.cursor?.kind === 'session' && hidden.has(this.cursor.id)) this.cursor = { kind: 'session', id };
    }
    this.actions.foldSession(id, folded);
  }

  /** Left / Right on a session: fold or go to its parent, unfold or go to its first child (as VS Code's trees). */
  private foldKey(item: Item | null, right: boolean): void {
    if (item?.kind !== 'session') return;
    const session = this.state.session(item.id);
    if (!session) return;
    const rows = treeRows(this.state.sessionsOf(session.workspace));
    const index = rows.findIndex((r) => r.session.id === session.id);
    const row = rows[index];
    if (!row) return;
    if (!right) {
      if (row.hasChildren && !session.folded) this.setFolded(session.id, true);
      else if (row.parent !== null) this.moveCursor({ kind: 'session', id: row.parent });
    } else if (row.hasChildren) {
      const child = rows[index + 1];
      if (session.folded) this.setFolded(session.id, false);
      else if (child) this.moveCursor({ kind: 'session', id: child.session.id });
    }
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
      this.moveCursor(items[Math.min(Math.max(index + delta, 0), items.length - 1)]!);
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault();
      this.foldKey(current, event.key === 'ArrowRight');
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
    // The panes of the shown split (none while a session shows alone).
    const shown = this.state.panes();
    const shownSplit = new Set(shown.split === null ? [] : shown.panes.map((pane) => pane.session));
    const groups = workspaces.map((ws) => {
      liveWorkspaces.add(ws.id);
      const item = this.renderWorkspace(ws, isCursor('workspace', ws.id));
      const sessions = this.state.sessionsOf(ws.id);
      // A hidden selected session marks the visible row it is under.
      const selected = this.state.selected;
      const shownSelected = selected !== null && sessions.some((s) => s.id === selected) ? shownAs(sessions, selected) : null;
      const numbers = splitNumbers(ws.splits);
      // While a session of the workspace is in a split, rows outside one keep the mark's place.
      const reserveMark = numbers.size > 0;
      const rows = treeRows(sessions).map((row) => {
        const id = row.session.id;
        liveSessions.add(id);
        return this.renderSession(row, isCursor('session', id), id === shownSelected, numbers.get(id) ?? null, shownSplit.has(id), reserveMark);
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

  /**
   * A session's row. `split`: the number of the session's split in its workspace (null outside a
   * split); `inShownSplit`: whether it is a pane of the split the terminal area shows;
   * `reserveMark`: whether a row outside a split keeps the mark's width (a session of the
   * workspace is in a split).
   */
  private renderSession(
    tree: TreeRow,
    cursor: boolean,
    selected: boolean,
    split: number | null,
    inShownSplit: boolean,
    reserveMark: boolean,
  ): HTMLElement {
    const session = tree.session;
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
      const activity = document.createElement('span');
      activity.className = 'session-activity';
      text.append(name, title, activity);
      const splitMark = document.createElement('span');
      splitMark.className = 'split-mark';
      // A role, so screen readers read its label ("Split n") rather than the bare number.
      splitMark.setAttribute('role', 'img');
      splitMark.hidden = true;
      const status = document.createElement('span');
      status.className = 'status';
      const fold = button('fold', '', '', () => {
        const folded = this.state.session(session.id)?.folded;
        if (folded !== undefined) this.setFolded(session.id, !folded);
      });
      // The arrow is not a drag handle: a press on it never starts the row's drag.
      fold.draggable = false;
      row.append(fold, text, status, splitMark, button('close', '×', 'Close session', () => this.actions.closeSession(session.id)));
      row.addEventListener('click', () => {
        this.cursor = null;
        this.actions.selectSession(session.id, true);
      });
      row.addEventListener('dblclick', () => this.startRename('session', session.id));
      this.listenForContextMenu(row, 'session', session.id);
      item = { row, fold, name, title, activity, split: splitMark, status };
      this.sessionItems.set(session.id, item);
    }
    const { row, fold, name, title, activity } = item;
    this.renderStatus(item, tree.status);
    if (row.hidden !== tree.hidden) row.hidden = tree.hidden;
    const depth = String(tree.depth);
    if (row.style.getPropertyValue('--depth') !== depth) row.style.setProperty('--depth', depth);
    if (fold.hidden !== !tree.hasChildren) fold.hidden = !tree.hasChildren;
    const arrow = session.folded ? '▸' : '▾';
    if (fold.textContent !== arrow) fold.textContent = arrow;
    const foldLabel = session.folded ? 'Unfold' : 'Fold';
    if (fold.title !== foldLabel) {
      fold.title = foldLabel;
      fold.setAttribute('aria-label', foldLabel);
    }
    if (tree.hasChildren) row.setAttribute('aria-expanded', String(!session.folded));
    else row.removeAttribute('aria-expanded');
    row.classList.toggle('cursor', cursor);
    if (row.dataset.state !== session.state) row.dataset.state = session.state;
    row.classList.toggle('exited', session.state === 'exited');
    row.classList.toggle('selected', selected);
    row.classList.toggle('in-shown-split', inShownSplit);
    this.renderSplitMark(item.split, split, reserveMark);
    if (selected) row.setAttribute('aria-current', 'true');
    else row.removeAttribute('aria-current');
    if (name.textContent !== session.name) name.textContent = session.name;
    if (title.textContent !== session.title) title.textContent = session.title;
    // The session's own message, never a folded row's hidden descendant's (the badge shows that).
    const doing = activityText(session.status);
    if (activity.textContent !== doing) activity.textContent = doing;
    row.classList.toggle('has-activity', doing !== '');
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

  /**
   * A session row's menu: Split With lists its workspace's sessions not in its split, Move to
   * Workspace the other workspaces, both in sidebar order.
   */
  private sessionMenuFor(id: SessionId): PageMenuItem[] {
    const session = this.state.session(id);
    const splits = session ? (this.state.workspace(session.workspace)?.splits ?? []) : [];
    const candidates = session ? joinCandidates(this.state.sessionsOf(session.workspace), splits, id) : [];
    const others = this.state.workspaceList().filter((ws) => ws.id !== session?.workspace);
    return sessionMenu(splitOf(splits, id) !== undefined, candidates, others);
  }

  private async openContextMenu(row: HTMLElement, kind: Item['kind'], id: string, x: number, y: number): Promise<void> {
    const exists = (): boolean => (kind === 'session' ? !!this.state.session(id) : !!this.state.workspace(id));
    if (this.editing || !exists()) return;
    const open = ++this.contextOpens;
    const target: ClaudeTarget = kind === 'session' ? { session: id } : { workspace: id };
    this.contextRow?.classList.remove('context-target');
    this.contextRow = row;
    row.classList.add('context-target');
    let picked: string | null;
    try {
      // The menu opens with `Loading…` in its Claude Sessions submenu; main's rows replace it
      // whenever they arrive while it is open.
      const base = kind === 'session' ? this.sessionMenuFor(id) : WORKSPACE_MENU;
      const claude = claudeSubmenu(null, Date.now());
      const submenu = base.length + claude.findIndex((item) => item.kind === 'submenu');
      const menu = this.actions.contextMenu([...base, ...claude], x, y);
      void fillClaudeSubmenu(this.actions.claudeSessions(target), menu, submenu, Date.now);
      picked = await menu.picked;
    } finally {
      // Only the latest open owns the outline; a newer one has moved it to its own row.
      if (open === this.contextOpens) {
        row.classList.remove('context-target');
        this.contextRow = null;
      }
    }
    // An agent may have closed the item while the menu was open: its items have nothing to act on.
    if (!exists()) return;
    const splitWith = splitWithPick(picked);
    if (splitWith !== null) {
      this.actions.joinFromMenu(id, splitWith);
      return;
    }
    const moveTo = moveToPick(picked);
    if (moveTo !== null) {
      this.actions.moveSessionToWorkspace(id, moveTo);
      return;
    }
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
      case CONTEXT_ITEM.sessionSplit:
        this.actions.splitSession(id);
        break;
      case CONTEXT_ITEM.sessionUnsplit:
        this.actions.unsplitSession(id);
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

  /**
   * The split mark: the split's number. Outside a split it is invisible but keeps its width while
   * `reserve` (a session of the workspace is in a split), so the status badges of all rows line
   * up; otherwise it is hidden.
   */
  private renderSplitMark(mark: HTMLSpanElement, split: number | null, reserve: boolean): void {
    const hidden = split === null && !reserve;
    if (mark.hidden !== hidden) mark.hidden = hidden;
    mark.classList.toggle('reserved', split === null && reserve);
    // A reserved mark holds one digit, as wide as any (tabular numbers).
    const text = split !== null ? String(split) : reserve ? '0' : '';
    if (mark.textContent !== text) mark.textContent = text;
    const label = split === null ? '' : `Split ${split}`;
    if (mark.title !== label) mark.title = label;
    if ((mark.getAttribute('aria-label') ?? '') !== label) {
      if (label) mark.setAttribute('aria-label', label);
      else mark.removeAttribute('aria-label');
    }
  }

  /**
   * The status indicator: animated for `working`, a badge for `blocked`, `done` and `error`,
   * nothing for `idle`. A folded row shows a hidden descendant's blocked/done (`tree.ts`).
   */
  private renderStatus(item: SessionItem, shown: SessionStatus): void {
    const { state, msg } = shown;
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
