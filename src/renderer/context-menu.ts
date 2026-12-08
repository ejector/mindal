// The sidebar's context menus (no DOM, unit-tested): the items of a session's and a workspace's
// right-click menu, and `PopupModel`, the state of a page-drawn popup (`popup-menu.ts`). The
// popup is one list: the pointer or Up/Down (skipping separators and disabled items, wrapping),
// Home and End pick the active item, Enter runs it and Escape closes, as in the page menu
// (`menu-model.ts`).
import type { PageMenuItem } from '../preload/messages';
import { runnable, stepItem, type MenuAction } from './menu-model';

/** The ids of the context menus' items: the sidebar runs them. */
export const CONTEXT_ITEM = {
  sessionRename: 'session.rename',
  sessionClose: 'session.close',
  workspaceNewSession: 'workspace.newSession',
  workspaceRename: 'workspace.rename',
  workspaceClose: 'workspace.close',
} as const;

const item = (id: string, label: string): PageMenuItem => ({ kind: 'item', id, label, accelerator: null, enabled: true });

/** A session row's menu. */
export const SESSION_MENU: readonly PageMenuItem[] = [
  item(CONTEXT_ITEM.sessionRename, 'Rename…'),
  item(CONTEXT_ITEM.sessionClose, 'Close Session'),
];

/** A workspace row's menu. */
export const WORKSPACE_MENU: readonly PageMenuItem[] = [
  item(CONTEXT_ITEM.workspaceNewSession, 'New Session'),
  item(CONTEXT_ITEM.workspaceRename, 'Rename…'),
  item(CONTEXT_ITEM.workspaceClose, 'Close Workspace'),
];

const NONE: MenuAction = { kind: 'none' };

export class PopupModel {
  /** The active item (keyboard or pointer), or null. */
  activeItem: number | null = null;

  constructor(readonly items: readonly PageMenuItem[]) {}

  /** The pointer over an item: it becomes active when it can run (null: none). */
  point(index: number | null): void {
    this.activeItem = index !== null && runnable(this.items[index]) ? index : null;
  }

  /** A click on an item: runs it when it can run (a disabled item or a separator does nothing). */
  activate(index: number): MenuAction {
    const item = this.items[index];
    if (!runnable(item)) return NONE;
    this.activeItem = null;
    return { kind: 'run', id: item.id };
  }

  /** A key pressed while the popup is open (`KeyboardEvent.key`). */
  key(key: string): MenuAction {
    switch (key) {
      case 'ArrowDown':
        this.activeItem = stepItem(this.items, this.activeItem, 1);
        return NONE;
      case 'ArrowUp':
        this.activeItem = stepItem(this.items, this.activeItem, -1);
        return NONE;
      case 'Home':
        this.activeItem = stepItem(this.items, null, 1);
        return NONE;
      case 'End':
        this.activeItem = stepItem(this.items, null, -1);
        return NONE;
      case 'Enter':
        return this.activeItem === null ? NONE : this.activate(this.activeItem);
      case 'Escape':
        this.activeItem = null;
        return { kind: 'close' };
      default:
        return NONE;
    }
  }
}
