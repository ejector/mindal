// The sidebar's context menus (no DOM, unit-tested): the items of a session's (`sessionMenu`:
// Split Session, the Split With submenu of the sessions it can be shown beside (`splitWithPick`),
// Move Out of Split for a session in a split, and the Move to Workspace submenu of the other
// workspaces (`moveToPick`)) and a workspace's right-click menu, the Claude
// Sessions submenu (`New`, then `Loading…` until main's rows arrive, then the rows)
// (`claudeSubmenu`, `claudeSubmenuItems`, `ago`, `CLAUDE_ITEM_PREFIX`), the helpers the
// sidebar uses with it (`fillClaudeSubmenu`, which puts the rows into the open menu once they
// arrive, and `claudePick`), and `PopupModel`, the state of a page-drawn popup (`popup-menu.ts`),
// whose submenu's items can be replaced while it is open (`setSubmenuItems`).
// The popup is one list: the pointer or Up/Down (skipping separators and disabled items, wrapping),
// Home and End pick the active item, Enter runs it and Escape closes, as in the page menu
// (`menu-model.ts`). A submenu row opens a second list beside it (Enter, Right or a click opens it
// with the first row active; the view opens it on hover after a delay, with no row active): while
// it is open the arrow keys, Home, End and Enter work on it, Left and Escape close it (Escape
// first, then the menu). Left and Right live here and not in `menu-model.ts`, where they switch
// the title bar's top-level menus.
import type { ClaudeSessionRow } from '../core/types';
import type { PageMenuItem, PageMenuLeaf } from '../preload/messages';
import { navigable, runnable, stepItem, type MenuAction } from './menu-model';
import type { JoinCandidate } from './split-layout';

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
  /** The disabled row the Claude Sessions submenu holds until main's rows arrive. */
  claudeLoading: 'claude.loading',
} as const;

const item = (id: string, label: string): PageMenuLeaf => ({ kind: 'item', id, label, accelerator: null, enabled: true });

/** The prefix of the ids of the Split With submenu's items: `splitWith:<session id>`. */
export const SPLIT_WITH_PREFIX = 'splitWith:';

/** The prefix of the ids of the Move to Workspace submenu's items: `moveTo:<workspace id>`. */
export const MOVE_TO_PREFIX = 'moveTo:';

/**
 * A session row's menu: the Split With submenu lists `splitWith` (the sessions it can be shown
 * beside, in sidebar order; disabled when there are none), Move Out of Split only for a session in
 * a split (`inSplit`), and the Move to Workspace submenu lists `workspaces` (the other workspaces,
 * in sidebar order; disabled when there are none).
 */
export function sessionMenu(
  inSplit: boolean,
  splitWith: readonly JoinCandidate[],
  workspaces: readonly { id: string; name: string }[],
): PageMenuItem[] {
  return [
    item(CONTEXT_ITEM.sessionRename, 'Rename…'),
    item(CONTEXT_ITEM.sessionSplit, 'Split Session'),
    {
      kind: 'submenu',
      label: 'Split With',
      enabled: splitWith.length > 0,
      items: splitWith.map((session) => item(SPLIT_WITH_PREFIX + session.id, session.name)),
    },
    ...(inSplit ? [item(CONTEXT_ITEM.sessionUnsplit, 'Move Out of Split')] : []),
    {
      kind: 'submenu',
      label: 'Move to Workspace',
      enabled: workspaces.length > 0,
      items: workspaces.map((ws) => item(MOVE_TO_PREFIX + ws.id, ws.name)),
    },
    item(CONTEXT_ITEM.sessionClose, 'Close Session'),
  ];
}

/** A workspace row's menu. */
export const WORKSPACE_MENU: readonly PageMenuItem[] = [
  item(CONTEXT_ITEM.workspaceNewSession, 'New Session'),
  item(CONTEXT_ITEM.workspaceRename, 'Rename…'),
  item(CONTEXT_ITEM.workspaceClose, 'Close Workspace'),
];

/** The session of a picked Split With item (`splitWith:<id>`); null for any other pick. */
export function splitWithPick(picked: string | null): string | null {
  return picked?.startsWith(SPLIT_WITH_PREFIX) ? picked.slice(SPLIT_WITH_PREFIX.length) : null;
}

/** The workspace of a picked Move to Workspace item (`moveTo:<id>`); null for any other pick. */
export function moveToPick(picked: string | null): string | null {
  return picked?.startsWith(MOVE_TO_PREFIX) ? picked.slice(MOVE_TO_PREFIX.length) : null;
}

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

/** The Claude session id of a picked item (`claude:<id>`); null for any other pick. */
export function claudePick(picked: string | null): string | null {
  return picked?.startsWith(CLAUDE_ITEM_PREFIX) ? picked.slice(CLAUDE_ITEM_PREFIX.length) : null;
}

/**
 * The items of the `Claude Sessions` submenu: `New`, then (only with rows) a separator and the
 * rows. `rows` null: the rows are still loading, and a disabled `Loading…` row stands in for them.
 */
export function claudeSubmenuItems(rows: readonly ClaudeSessionRow[] | null, now: number): PageMenuLeaf[] {
  const items: PageMenuLeaf[] = [item(CONTEXT_ITEM.claudeNew, 'New')];
  if (rows === null) {
    const loading: PageMenuLeaf = { kind: 'item', id: CONTEXT_ITEM.claudeLoading, label: 'Loading…', accelerator: null, enabled: false };
    items.push({ kind: 'separator' }, loading);
  } else if (rows.length > 0) {
    items.push({ kind: 'separator' });
    for (const row of rows) items.push(item(CLAUDE_ITEM_PREFIX + row.id, `${row.title} · ${ago(now, row.mtime)}`));
  }
  return items;
}

/**
 * A separator and the `Claude Sessions` submenu (`claudeSubmenuItems`). Always returned, so a
 * folder without sessions can still start one.
 */
export function claudeSubmenu(rows: readonly ClaudeSessionRow[] | null, now: number): PageMenuItem[] {
  return [{ kind: 'separator' }, { kind: 'submenu', label: 'Claude Sessions', enabled: true, items: claudeSubmenuItems(rows, now) }];
}

/** An open menu whose submenu's items can be replaced (`showPopupMenu`'s handle). */
export interface ReplaceableMenu {
  /** Whether the menu is still open. */
  readonly open: boolean;
  /** Replaces the items of the submenu at row `parent`. */
  setSubmenuItems(parent: number, items: readonly PageMenuLeaf[]): void;
}

/**
 * Puts main's Claude session rows into an open menu once `listing` settles: the submenu at row
 * `parent` (opened with `claudeSubmenu(null)`'s `Loading…`) gets `claudeSubmenuItems(rows)`;
 * a failed listing counts as no rows (`New` alone). A menu closed meanwhile is left alone. There
 * is no time limit: the rows come whenever main has them.
 */
export async function fillClaudeSubmenu(
  listing: Promise<readonly ClaudeSessionRow[]>,
  menu: ReplaceableMenu,
  parent: number,
  now: () => number,
): Promise<void> {
  const rows = await listing.catch((): readonly ClaudeSessionRow[] => []);
  if (!menu.open) return;
  menu.setSubmenuItems(parent, claudeSubmenuItems(rows, now()));
}

const NONE: MenuAction = { kind: 'none' };

type SubmenuItem = Extract<PageMenuItem, { kind: 'submenu' }>;

export class PopupModel {
  /** The active item (keyboard or pointer), or null. While a submenu is open: its parent row. */
  activeItem: number | null = null;
  /** The open submenu: its parent row's index and its active item, or null. */
  submenu: { parent: number; active: number | null } | null = null;

  /**
   * The items, a copy the model owns: `setSubmenuItems` replaces a submenu row in it with a new
   * object, so the given array and its submenus never change.
   */
  private readonly ownItems: PageMenuItem[];

  constructor(items: readonly PageMenuItem[]) {
    this.ownItems = [...items];
  }

  /** The items; only `setSubmenuItems` changes them. */
  get items(): readonly PageMenuItem[] {
    return this.ownItems;
  }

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

  /**
   * Replaces the items of the submenu at row `parent` (nothing when that row is no submenu). When
   * it is open, its active row stays only if the row at that index is the same item as before (the
   * same id) and can still run (`New` stays at 0), else none is active. The main list and its
   * active item do not change.
   */
  setSubmenuItems(parent: number, items: readonly PageMenuLeaf[]): void {
    const item = this.items[parent];
    if (item?.kind !== 'submenu') return;
    this.ownItems[parent] = { ...item, items: [...items] };
    const sub = this.submenu;
    if (sub?.parent !== parent || sub.active === null) return;
    const before = item.items[sub.active];
    const after = items[sub.active];
    const same = before?.kind === 'item' && after?.kind === 'item' && before.id === after.id;
    if (!same || !runnable(after)) sub.active = null;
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
