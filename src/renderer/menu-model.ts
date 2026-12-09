// The page menu's state (no DOM, unit-tested): which top-level menu is open and which of its
// items is active, and what clicks, hovers and keys do to them. The title bar (`title-bar.ts`)
// draws it. Like VS Code's custom menu: a click opens a list and a second click closes it, hovering
// another top-level item switches lists while one is open, Up/Down move over the items that can
// run (skipping separators and disabled items, wrapping), Left/Right switch menus (wrapping),
// Enter runs the active item and Escape closes. No key opens the menu.
import type { PageMenu, PageMenuItem } from '../preload/messages';

/**
 * What the view does after an input: nothing more, close the list, close it and run an item, or
 * (only `PopupModel` gives this one) open the submenu of the item at `index`.
 */
export type MenuAction = { kind: 'none' } | { kind: 'close' } | { kind: 'run'; id: string } | { kind: 'submenu'; index: number };

const NONE: MenuAction = { kind: 'none' };

/** An item that can run: not a separator, not disabled. */
export const runnable = (item: PageMenuItem | undefined): item is Extract<PageMenuItem, { kind: 'item' }> =>
  item?.kind === 'item' && item.enabled;

/** A row the keys can land on: an item that can run, or an enabled submenu. */
export const navigable = (item: PageMenuItem | undefined): boolean =>
  runnable(item) || (item?.kind === 'submenu' && item.enabled);

/**
 * The next navigable item of `items` from `active` in `direction`, wrapping; with none active, the
 * first (down) or the last (up). Null when the list has none.
 */
export function stepItem(items: readonly PageMenuItem[], active: number | null, direction: 1 | -1): number | null {
  const count = items.length;
  let index = active ?? (direction === 1 ? -1 : count);
  for (let i = 0; i < count; i++) {
    index = (index + direction + count) % count;
    if (navigable(items[index])) return index;
  }
  return null;
}

export class MenuModel {
  /** The open top-level menu, or null when the menu is closed. */
  openIndex: number | null = null;
  /** The active item of the open menu (keyboard or pointer), or null. */
  activeItem: number | null = null;

  constructor(readonly menu: PageMenu) {}

  get isOpen(): boolean {
    return this.openIndex !== null;
  }

  /** The items of the open menu (none when closed). */
  get items(): readonly PageMenuItem[] {
    return this.openIndex === null ? [] : (this.menu[this.openIndex]?.items ?? []);
  }

  /** A click on a top-level item: opens its list, or closes it when it is the open one. */
  click(top: number): MenuAction {
    if (this.openIndex === top) {
      this.close();
      return { kind: 'close' };
    }
    this.open(top);
    return NONE;
  }

  /** The pointer over a top-level item: switches to its list only while another one is open. */
  hover(top: number): void {
    if (this.openIndex !== null && this.openIndex !== top) this.open(top);
  }

  /** The pointer over an item of the open list: it becomes active when it can run (null: none). */
  point(index: number | null): void {
    this.activeItem = index !== null && runnable(this.items[index]) ? index : null;
  }

  /** A click on an item of the open list: runs it when it can run (a disabled item does nothing). */
  activate(index: number): MenuAction {
    const item = this.items[index];
    if (!runnable(item)) return NONE;
    this.close();
    return { kind: 'run', id: item.id };
  }

  /** A key pressed while a list is open (`KeyboardEvent.key`). */
  key(key: string): MenuAction {
    if (this.openIndex === null) return NONE;
    switch (key) {
      case 'ArrowDown':
        this.activeItem = stepItem(this.items, this.activeItem, 1);
        return NONE;
      case 'ArrowUp':
        this.activeItem = stepItem(this.items, this.activeItem, -1);
        return NONE;
      case 'ArrowRight':
      case 'ArrowLeft': {
        const count = this.menu.length;
        this.open((this.openIndex + (key === 'ArrowRight' ? 1 : -1) + count) % count);
        return NONE;
      }
      case 'Enter':
        return this.activeItem === null ? NONE : this.activate(this.activeItem);
      case 'Escape':
        this.close();
        return { kind: 'close' };
      default:
        return NONE;
    }
  }

  close(): void {
    this.openIndex = null;
    this.activeItem = null;
  }

  private open(top: number): void {
    this.openIndex = top;
    this.activeItem = null;
  }
}
