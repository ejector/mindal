// The sidebar's context menus (no DOM, unit-tested): the items of a session's (`sessionMenu`:
// Split Session, and Move Out of Split for a session in a split) and a workspace's right-click
// menu, the Claude Sessions submenu (`New`, then main's rows) (`claudeSubmenu`, `ago`,
// `CLAUDE_ITEM_PREFIX`), the helpers the sidebar uses with it (`withTimeout`, `claudePick`), and
// `PopupModel`, the state of a page-drawn popup (`popup-menu.ts`). The
// popup is one list: the pointer or Up/Down (skipping separators and disabled items, wrapping),
// Home and End pick the active item, Enter runs it and Escape closes, as in the page menu
// (`menu-model.ts`). A submenu row opens a second list beside it (Enter, Right or a click opens it
// with the first row active; the view opens it on hover after a delay, with no row active): while
// it is open the arrow keys, Home, End and Enter work on it, Left and Escape close it (Escape
// first, then the menu). Left and Right live here and not in `menu-model.ts`, where they switch
// the title bar's top-level menus.
import type { PageMenuItem, PageMenuLeaf } from '../preload/messages';
import { navigable, runnable, stepItem, type MenuAction } from './menu-model';

/** The ids of the context menus' items: the sidebar runs them. */
export const CONTEXT_ITEM = {
  sessionRename: 'session.rename',
  sessionSplit: 'session.split',
  sessionUnsplit: 'session.unsplit',
  sessionClose: 'session.close',
  workspaceNewSession: 'workspace.newSession',
  workspaceRename: 'workspace.rename',
  workspaceClose: 'workspace.close',
  claudeNew: 'claude.new',
} as const;

const item = (id: string, label: string): PageMenuLeaf => ({ kind: 'item', id, label, accelerator: null, enabled: true });

/** A session row's menu: Move Out of Split only for a session in a split (`inSplit`). */
export function sessionMenu(inSplit: boolean): PageMenuItem[] {
  return [
    item(CONTEXT_ITEM.sessionRename, 'Rename…'),
    item(CONTEXT_ITEM.sessionSplit, 'Split Session'),
    ...(inSplit ? [item(CONTEXT_ITEM.sessionUnsplit, 'Move Out of Split')] : []),
    item(CONTEXT_ITEM.sessionClose, 'Close Session'),
  ];
}

/** A workspace row's menu. */
export const WORKSPACE_MENU: readonly PageMenuItem[] = [
  item(CONTEXT_ITEM.workspaceNewSession, 'New Session'),
  item(CONTEXT_ITEM.workspaceRename, 'Rename…'),
  item(CONTEXT_ITEM.workspaceClose, 'Close Workspace'),
];

/** The prefix of the ids of the Claude sessions submenu's items: `claude:<uuid>`. */
export const CLAUDE_ITEM_PREFIX = 'claude:';

/** How long ago `mtime` was, for a menu label: `just now`, `5m ago`, `2h ago`, `3d ago`, then a date. */
export function ago(now: number, mtime: number): string {
  const seconds = Math.max(0, Math.floor((now - mtime) / 1000));
  if (seconds < 60) return 'just now';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  const date = new Date(mtime);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** The promise's value, or `fallback` on a rejection or when it takes longer than `ms`. */
export async function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
  });
  try {
    return await Promise.race([promise.catch(() => fallback), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** The Claude session id of a picked item (`claude:<id>`); null for any other pick. */
export function claudePick(picked: string | null): string | null {
  return picked?.startsWith(CLAUDE_ITEM_PREFIX) ? picked.slice(CLAUDE_ITEM_PREFIX.length) : null;
}

/**
 * A separator and the `Claude Sessions` submenu: `New`, then (only with rows) a separator and the
 * rows. Always returned, so a folder without sessions can still start one.
 */
export function claudeSubmenu(rows: readonly { id: string; title: string; mtime: number }[], now: number): PageMenuItem[] {
  const items: PageMenuLeaf[] = [item(CONTEXT_ITEM.claudeNew, 'New')];
  if (rows.length > 0) {
    items.push({ kind: 'separator' });
    for (const row of rows) items.push(item(CLAUDE_ITEM_PREFIX + row.id, `${row.title} · ${ago(now, row.mtime)}`));
  }
  return [{ kind: 'separator' }, { kind: 'submenu', label: 'Claude Sessions', enabled: true, items }];
}

const NONE: MenuAction = { kind: 'none' };

type SubmenuItem = Extract<PageMenuItem, { kind: 'submenu' }>;

export class PopupModel {
  /** The active item (keyboard or pointer), or null. While a submenu is open: its parent row. */
  activeItem: number | null = null;
  /** The open submenu: its parent row's index and its active item, or null. */
  submenu: { parent: number; active: number | null } | null = null;

  constructor(readonly items: readonly PageMenuItem[]) {}

  /** The items of the open submenu (none when closed). */
  get submenuItems(): readonly PageMenuItem[] {
    return this.submenu ? ((this.items[this.submenu.parent] as SubmenuItem).items) : [];
  }

  /**
   * The pointer over an item: it becomes active when it can run or open a submenu (null: none).
   * With a submenu open, null changes nothing: the pointer may be on its way into the submenu.
   */
  point(index: number | null): void {
    if (index === null && this.submenu && this.activeItem === this.submenu.parent) return;
    this.activeItem = index !== null && navigable(this.items[index]) ? index : null;
  }

  /**
   * A click on an item: runs it when it can run, opens it when it is an enabled submenu (with the
   * first row active); a disabled item or a separator does nothing.
   */
  activate(index: number): MenuAction {
    const item = this.items[index];
    if (item?.kind === 'submenu' && item.enabled) {
      this.openSubmenu(index, true);
      return { kind: 'submenu', index };
    }
    if (!runnable(item)) return NONE;
    this.activeItem = null;
    this.submenu = null;
    return { kind: 'run', id: item.id };
  }

  /** Opens the submenu of the row `index` (an enabled submenu), with its first row active or none. */
  openSubmenu(index: number, first: boolean): void {
    const item = this.items[index];
    if (item?.kind !== 'submenu' || !item.enabled) return;
    this.activeItem = index;
    this.submenu = { parent: index, active: first ? stepItem(item.items, null, 1) : null };
  }

  /** Closes the submenu; its parent row stays the active one. */
  closeSubmenu(): void {
    if (this.submenu) this.activeItem = this.submenu.parent;
    this.submenu = null;
  }

  /** The pointer over a row of the open submenu (null: none): it and its parent row are active. */
  pointSubmenu(index: number | null): void {
    if (!this.submenu) return;
    this.activeItem = this.submenu.parent;
    this.submenu.active = index !== null && runnable(this.submenuItems[index]) ? index : null;
  }

  /** A click on a row of the open submenu: runs it when it can run. */
  activateSubmenu(index: number): MenuAction {
    const item = this.submenuItems[index];
    if (!this.submenu || !runnable(item)) return NONE;
    this.activeItem = null;
    this.submenu = null;
    return { kind: 'run', id: item.id };
  }

  /** A key pressed while the popup is open (`KeyboardEvent.key`). */
  key(key: string): MenuAction {
    return this.submenu ? this.submenuKey(key, this.submenu) : this.listKey(key);
  }

  private listKey(key: string): MenuAction {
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
      case 'ArrowRight': {
        const item = this.activeItem === null ? undefined : this.items[this.activeItem];
        if (item?.kind === 'submenu') this.openSubmenu(this.activeItem!, true);
        return NONE;
      }
      case 'Enter':
        return this.activeItem === null ? NONE : this.activate(this.activeItem);
      case 'Escape':
        this.activeItem = null;
        return { kind: 'close' };
      default:
        return NONE;
    }
  }

  private submenuKey(key: string, sub: { parent: number; active: number | null }): MenuAction {
    const items = this.submenuItems;
    this.activeItem = sub.parent; // keys act on what is shown, whatever the pointer rested on
    switch (key) {
      case 'ArrowDown':
        sub.active = stepItem(items, sub.active, 1);
        return NONE;
      case 'ArrowUp':
        sub.active = stepItem(items, sub.active, -1);
        return NONE;
      case 'Home':
        sub.active = stepItem(items, null, 1);
        return NONE;
      case 'End':
        sub.active = stepItem(items, null, -1);
        return NONE;
      case 'ArrowRight':
      case 'Enter':
        // Hover opened it with no row active: the first key takes the first row.
        if (sub.active === null) {
          sub.active = stepItem(items, null, 1);
          return NONE;
        }
        return key === 'Enter' ? this.activateSubmenu(sub.active) : NONE;
      case 'ArrowLeft':
      case 'Escape':
        this.closeSubmenu();
        return NONE;
      default:
        return NONE;
    }
  }
}
