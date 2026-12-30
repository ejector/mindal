// The title bar's text and the OS window title (`src/renderer/title.ts`) from the window's state,
// and the Split Session button's tooltip.
import { describe, expect, it } from 'vitest';
import type { Session, Workspace } from '../../src/core/types';
import { AppState } from '../../src/renderer/state';
import { barTitle, shortcutText, splitButtonTooltip, windowTitle } from '../../src/renderer/title';

const ws = (id: string, name: string, sessions: string[]): Workspace => ({ id, name, cwd: '/tmp', sessions, splits: [] });
const session = (id: string, workspace: string, name: string): Session => ({
  id,
  workspace,
  name,
  cwd: '/tmp',
  mode: 'shell',
  exec: null,
  shell: null,
  owner: 'user',
  parent: null,
  folded: false,
  userInput: 'unlocked',
  state: 'running',
  exitCode: null,
  title: 'vim notes.txt',
  status: { state: 'idle', msg: null, at: 0 },
  bar: [],
  split: null,
  splitPlace: null,
  viewer: null,
  overlay: null,
});

function loaded(): AppState {
  const state = new AppState();
  state.load({
    workspaces: [ws('ws_a', 'api', ['s_1', 's_2']), ws('ws_b', 'web', ['s_3'])],
    sessions: [session('s_1', 'ws_a', 'shell'), session('s_2', 'ws_a', 'tests'), session('s_3', 'ws_b', 'dev')],
  });
  return state;
}

describe('title', () => {
  it('shows the selected session and its workspace by their sidebar names, not the terminal title', () => {
    const state = loaded();
    expect(barTitle(state)).toBe('shell — api');
    expect(windowTitle(state)).toBe('shell — api — Mindal');
  });

  it('follows the selection', () => {
    const state = loaded();
    state.select('s_3');
    expect(barTitle(state)).toBe('dev — web');
    expect(windowTitle(state)).toBe('dev — web — Mindal');
  });

  it('follows renames of the session and of its workspace', () => {
    const state = loaded();
    state.apply({ event: 'session.updated', data: { ...state.session('s_1')!, name: 'server' } });
    expect(barTitle(state)).toBe('server — api');
    state.apply({ event: 'workspace.updated', data: { ...state.workspace('ws_a')!, name: 'backend' } });
    expect(windowTitle(state)).toBe('server — backend — Mindal');
  });

  it('is Mindal with no session selected', () => {
    const empty = new AppState();
    expect(barTitle(empty)).toBe('Mindal');
    expect(windowTitle(empty)).toBe('Mindal');

    const state = loaded();
    state.apply({ event: 'workspace.closed', data: state.workspace('ws_a')! });
    state.apply({ event: 'workspace.closed', data: state.workspace('ws_b')! });
    expect(state.selected).toBeNull();
    expect(barTitle(state)).toBe('Mindal');
    expect(windowTitle(state)).toBe('Mindal');
  });

  it('shows the session alone while its workspace is not known yet', () => {
    const state = new AppState();
    state.load({ workspaces: [], sessions: [session('s_9', 'ws_x', 'early')] });
    state.select('s_9');
    expect(barTitle(state)).toBe('early');
    expect(windowTitle(state)).toBe('early — Mindal');
  });
});

describe('shortcutText', () => {
  it('shows macOS accelerators as symbols in macOS order, with no separators', () => {
    expect(shortcutText('Cmd+\\', 'darwin')).toBe('⌘\\');
    expect(shortcutText('Alt+Cmd+Right', 'darwin')).toBe('⌥⌘→');
    expect(shortcutText('Cmd+Alt+Left', 'darwin')).toBe('⌥⌘←');
    expect(shortcutText('Cmd+Shift+Ctrl+]', 'darwin')).toBe('⌃⇧⌘]');
    expect(shortcutText('Cmd++', 'darwin')).toBe('⌘+');
  });

  it("reads the modifiers as the window's key matcher does (any case, Super and Meta as ⌘)", () => {
    expect(shortcutText('cmd+\\', 'darwin')).toBe('⌘\\');
    expect(shortcutText('Super+K', 'darwin')).toBe('⌘K');
    expect(shortcutText('Meta+Option+K', 'darwin')).toBe('⌥⌘K');
    expect(shortcutText('control+SHIFT+K', 'darwin')).toBe('⌃⇧K');
  });

  it('keeps accelerators unchanged off macOS', () => {
    expect(shortcutText('Ctrl+Shift+5', 'linux')).toBe('Ctrl+Shift+5');
    expect(shortcutText('Ctrl+Shift+5', 'win32')).toBe('Ctrl+Shift+5');
    expect(shortcutText('Alt+Right', 'linux')).toBe('Alt+Right');
  });
});

describe('splitButtonTooltip', () => {
  it("names Split Session and the OS's shortcut", () => {
    expect(splitButtonTooltip('darwin')).toBe('Split Session (⌘\\)');
    expect(splitButtonTooltip('linux')).toBe('Split Session (Ctrl+Shift+5)');
    expect(splitButtonTooltip('win32')).toBe('Split Session (Ctrl+Shift+5)');
  });
});
