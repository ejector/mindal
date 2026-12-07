// Renderer entry: the window's state (from `app.state` and Model events), the sidebar and the
// terminal area. Everything is asked of main; the window stores nothing.
import '@xterm/xterm/css/xterm.css';
import './styles.css';
import type { Session, SessionId, Workspace, WorkspaceId } from '../core/types';
import type { WindowState } from '../preload/messages';
import { Sidebar } from './sidebar';
import { AppState } from './state';
import { TerminalArea } from './terminal-view';

const api = window.mindal;
const sidebarElement = document.getElementById('sidebar')!;
const terminalElement = document.getElementById('terminal-area')!;
sidebarElement.dataset.platform = api.platform;

const state = new AppState();
const terminals = new TerminalArea(terminalElement);

/** A short message at the bottom of the window (a failed action). */
const errorBar = document.createElement('div');
errorBar.className = 'error-bar';
errorBar.hidden = true;
errorBar.setAttribute('role', 'alert');
document.body.appendChild(errorBar);
let errorTimer = 0;
function showError(error: unknown): void {
  errorBar.textContent = error instanceof Error ? error.message : String(error);
  errorBar.hidden = false;
  clearTimeout(errorTimer);
  errorTimer = window.setTimeout(() => (errorBar.hidden = true), 5000);
}

async function run<T>(method: string, params?: Record<string, unknown>): Promise<T | undefined> {
  try {
    return await api.invoke<T>(method, params);
  } catch (error) {
    showError(error);
    return undefined;
  }
}

const actions = {
  selectSession(id: SessionId): void {
    state.select(id);
    terminals.focus();
  },
  selectWorkspace(id: WorkspaceId): void {
    state.selectWorkspace(id);
  },
  async newSession(workspace: WorkspaceId | null = state.selectedWorkspace): Promise<void> {
    if (workspace === null) return;
    const session = await run<Session>('session.create', { workspace });
    if (!session) return;
    state.upsertSession(session);
    state.select(session.id);
  },
  async newWorkspace(): Promise<void> {
    const created = await run<{ workspace: Workspace; session: Session } | null>('workspace.new');
    if (!created) return;
    state.upsertWorkspace(created.workspace);
    state.upsertSession(created.session);
    state.select(created.session.id);
  },
  closeSession(id: SessionId): void {
    void run('session.close', { session: id });
  },
  closeWorkspace(id: WorkspaceId): void {
    void run('workspace.close', { workspace: id });
  },
  async renameSession(id: SessionId, name: string): Promise<void> {
    await run('session.rename', { session: id, name });
  },
  async renameWorkspace(id: WorkspaceId, name: string): Promise<void> {
    await run('workspace.rename', { workspace: id, name });
  },
};

const sidebar = new Sidebar(sidebarElement, state, {
  ...actions,
  newSession: (workspace) => void actions.newSession(workspace),
  newWorkspace: () => void actions.newWorkspace(),
});

state.onChange(() => {
  sidebar.render();
  terminals.retain(state.sessionIds());
  terminals.show(state.selected);
});

// Subscribe first: events that arrive before the state are applied on top of it.
api.onEvent((message) => state.apply(message));
api.onOutput((message) => terminals.receive(message));

/** Diagnostics (and E2E tests): what a session's terminal in this window shows. */
Object.defineProperty(window, 'mindalDebug', {
  value: {
    terminalText: (session: SessionId): string[] | null => terminals.view(session)?.text() ?? null,
    selected: (): SessionId | null => state.selected,
    attaches: (session: SessionId): number | null => terminals.view(session)?.attaches ?? null,
  },
});

void (async () => {
  const initial = await run<WindowState>('app.state');
  state.load(initial ?? { workspaces: [], sessions: [] });
})();
