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

export class Sidebar {
  private editing: Editing | null = null;
  /** A render requested while a name was being edited (the field must survive it). */
  private deferred = false;
  private readonly list: HTMLDivElement;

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
    const items = this.state.workspaceList().map((ws) => this.renderWorkspace(ws));
    this.list.replaceChildren(...items);
  }

  private renderWorkspace(ws: Workspace): HTMLElement {
    const group = document.createElement('div');
    group.className = 'workspace';
    group.dataset.id = ws.id;
    if (ws.id === this.state.selectedWorkspace) group.classList.add('selected-workspace');

    const row = document.createElement('div');
    row.className = 'workspace-row';
    row.title = ws.cwd;
    const name = document.createElement('span');
    name.className = 'workspace-name';
    name.textContent = ws.name;
    row.append(
      name,
      button('add-session', '+', 'New session', () => this.actions.newSession(ws.id)),
      button('close', '×', 'Close workspace', () => this.actions.closeWorkspace(ws.id)),
    );
    row.addEventListener('click', () => this.actions.selectWorkspace(ws.id));
    row.addEventListener('dblclick', () => this.startRename('workspace', ws.id));
    group.appendChild(row);

    for (const session of this.state.sessionsOf(ws.id)) group.appendChild(this.renderSession(session));
    return group;
  }

  private renderSession(session: Session): HTMLElement {
    const row = document.createElement('div');
    row.className = 'session';
    row.dataset.id = session.id;
    row.dataset.state = session.state;
    if (session.state === 'exited') row.classList.add('exited');
    if (session.id === this.state.selected) {
      row.classList.add('selected');
      row.setAttribute('aria-current', 'true');
    }

    const text = document.createElement('div');
    text.className = 'session-text';
    const name = document.createElement('span');
    name.className = 'session-name';
    name.textContent = session.name;
    const title = document.createElement('span');
    title.className = 'session-title';
    title.textContent = session.title;
    text.append(name, title);
    row.title = session.title ? `${session.name} — ${session.title}` : session.name;

    row.append(text, button('close', '×', 'Close session', () => this.actions.closeSession(session.id)));
    row.addEventListener('click', () => this.actions.selectSession(session.id));
    row.addEventListener('dblclick', () => this.startRename('session', session.id));
    return row;
  }

  /** Replaces the item's name with a text field (double-click; Tasks 9's Enter/F2 shortcut too). */
  startRename(kind: Editing['kind'], id: string): void {
    if (this.editing) return;
    const current = kind === 'workspace' ? this.state.workspace(id)?.name : this.state.session(id)?.name;
    const selector = kind === 'workspace' ? `.workspace[data-id="${id}"] .workspace-name` : `.session[data-id="${id}"] .session-name`;
    const label = this.list.querySelector<HTMLElement>(selector);
    if (current === undefined || !label) return;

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

  /** True while a name is being edited. */
  get isEditing(): boolean {
    return this.editing !== null;
  }
}
