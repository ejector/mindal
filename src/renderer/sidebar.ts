// Sidebar: workspaces (name, add-session and close buttons) and their sessions (name, title as
// secondary text, close button; exited sessions dimmed). Click selects; double-click renames
// inline (Enter or leaving the field saves, Esc cancels).
import type { Session, SessionId, Workspace, WorkspaceId } from '../core/types';
import type { AppState } from './state';

export interface SidebarActions {
  selectSession(id: SessionId): void;
  selectWorkspace(id: WorkspaceId): void;
  newSession(workspace: WorkspaceId): void;
  newWorkspace(): void;
  closeSession(id: SessionId): void;
  closeWorkspace(id: WorkspaceId): void;
  /** Settles once main answered (a rejected name keeps the old one). */
  renameSession(id: SessionId, name: string): Promise<void>;
  renameWorkspace(id: WorkspaceId, name: string): Promise<void>;
}

type Editing = { kind: 'workspace' | 'session'; id: string };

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
}

/** Puts `children` into `parent` in this order, moving only what is out of place. */
function arrange(parent: HTMLElement, children: HTMLElement[]): void {
  children.forEach((child, index) => {
    if (parent.children[index] !== child) parent.insertBefore(child, parent.children[index] ?? null);
  });
  while (parent.children.length > children.length) parent.lastElementChild!.remove();
}

export class Sidebar {
  private editing: Editing | null = null;
  /** A render requested while a name was being edited (the field must survive it). */
  private deferred = false;
  private readonly list: HTMLDivElement;
  /**
   * The elements of every item, kept across renders: a render only changes their text, classes
   * and order, so a click is never lost to a row replaced between mousedown and mouseup (titles
   * change several times a second while a program animates its title).
   */
  private readonly workspaceItems = new Map<WorkspaceId, WorkspaceItem>();
  private readonly sessionItems = new Map<SessionId, SessionItem>();

  constructor(
    private readonly root: HTMLElement,
    private readonly state: AppState,
    private readonly actions: SidebarActions,
  ) {
    const header = document.createElement('div');
    header.className = 'sidebar-header';
    const title = document.createElement('span');
    title.className = 'sidebar-title';
    title.textContent = 'Workspaces';
    header.append(title, button('new-workspace', '+', 'New workspace', () => actions.newWorkspace()));
    this.list = document.createElement('div');
    this.list.className = 'sidebar-list';
    root.replaceChildren(header, this.list);
  }

  render(): void {
    if (this.editing) {
      this.deferred = true;
      return;
    }
    this.deferred = false;
    const workspaces = this.state.workspaceList();
    const liveWorkspaces = new Set<WorkspaceId>();
    const liveSessions = new Set<SessionId>();
    const groups = workspaces.map((ws) => {
      liveWorkspaces.add(ws.id);
      const item = this.renderWorkspace(ws);
      const rows = this.state.sessionsOf(ws.id).map((session) => {
        liveSessions.add(session.id);
        return this.renderSession(session);
      });
      arrange(item.group, [item.row, ...rows]);
      return item.group;
    });
    arrange(this.list, groups);
    for (const id of this.workspaceItems.keys()) if (!liveWorkspaces.has(id)) this.workspaceItems.delete(id);
    for (const id of this.sessionItems.keys()) if (!liveSessions.has(id)) this.sessionItems.delete(id);
  }

  private renderWorkspace(ws: Workspace): WorkspaceItem {
    let item = this.workspaceItems.get(ws.id);
    if (!item) {
      const group = document.createElement('div');
      group.className = 'workspace';
      group.dataset.id = ws.id;
      const row = document.createElement('div');
      row.className = 'workspace-row';
      const name = document.createElement('span');
      name.className = 'workspace-name';
      row.append(
        name,
        button('add-session', '+', 'New session', () => this.actions.newSession(ws.id)),
        button('close', '×', 'Close workspace', () => this.actions.closeWorkspace(ws.id)),
      );
      row.addEventListener('click', () => this.actions.selectWorkspace(ws.id));
      row.addEventListener('dblclick', () => this.startRename('workspace', ws.id));
      item = { group, row, name };
      this.workspaceItems.set(ws.id, item);
    }
    item.group.classList.toggle('selected-workspace', ws.id === this.state.selectedWorkspace);
    if (item.row.title !== ws.cwd) item.row.title = ws.cwd;
    if (item.name.textContent !== ws.name) item.name.textContent = ws.name;
    return item;
  }

  private renderSession(session: Session): HTMLElement {
    let item = this.sessionItems.get(session.id);
    if (!item) {
      const row = document.createElement('div');
      row.className = 'session';
      row.dataset.id = session.id;
      const text = document.createElement('div');
      text.className = 'session-text';
      const name = document.createElement('span');
      name.className = 'session-name';
      const title = document.createElement('span');
      title.className = 'session-title';
      text.append(name, title);
      row.append(text, button('close', '×', 'Close session', () => this.actions.closeSession(session.id)));
      row.addEventListener('click', () => this.actions.selectSession(session.id));
      row.addEventListener('dblclick', () => this.startRename('session', session.id));
      item = { row, name, title };
      this.sessionItems.set(session.id, item);
    }
    const { row, name, title } = item;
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

  /** Replaces the item's name with a text field (double-click; Task 9's Enter/F2 shortcut too). */
  startRename(kind: Editing['kind'], id: string): void {
    if (this.editing) return;
    const current = kind === 'workspace' ? this.state.workspace(id)?.name : this.state.session(id)?.name;
    const label = kind === 'workspace' ? this.workspaceItems.get(id)?.name : this.sessionItems.get(id)?.name;
    if (current === undefined || !label || !label.isConnected) return;

    this.editing = { kind, id };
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
      input.replaceWith(label);
      this.editing = null;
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
