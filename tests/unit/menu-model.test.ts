// The page menu's state (`src/renderer/menu-model.ts`): clicks, hovers and keys.
import { describe, expect, it } from 'vitest';
import type { PageMenu, PageMenuItem, PageMenuLeaf } from '../../src/preload/messages';
import { MenuModel, navigable, runnable, stepItem } from '../../src/renderer/menu-model';

const item = (id: string, enabled = true): PageMenuLeaf => ({ kind: 'item', id, label: id, accelerator: null, enabled });
const separator: PageMenuItem = { kind: 'separator' };

// File: new, (sep), close, (sep), quit · Edit: copy, paste(disabled) · View: reload, (sep), off(disabled), full
const MENU: PageMenu = [
  { label: 'File', items: [item('new'), separator, item('close'), separator, item('quit')] },
  { label: 'Edit', items: [item('copy'), item('paste', false)] },
  { label: 'View', items: [item('reload'), separator, item('off', false), item('full')] },
];

function opened(top = 0): MenuModel {
  const model = new MenuModel(MENU);
  model.click(top);
  return model;
}

describe('MenuModel', () => {
  it('starts closed', () => {
    const model = new MenuModel(MENU);
    expect(model.isOpen).toBe(false);
    expect(model.openIndex).toBeNull();
    expect(model.activeItem).toBeNull();
    expect(model.items).toEqual([]);
  });

  it('a click opens a list; a second click on the same item closes it', () => {
    const model = new MenuModel(MENU);
    expect(model.click(1)).toEqual({ kind: 'none' });
    expect(model.openIndex).toBe(1);
    expect(model.items).toBe(MENU[1]!.items);
    expect(model.click(1)).toEqual({ kind: 'close' });
    expect(model.isOpen).toBe(false);
  });

  it('a click on another top-level item switches lists and resets the active item', () => {
    const model = opened(0);
    model.key('ArrowDown');
    expect(model.click(2)).toEqual({ kind: 'none' });
    expect(model.openIndex).toBe(2);
    expect(model.activeItem).toBeNull();
  });

  it('hovering switches lists only while one is open', () => {
    const model = new MenuModel(MENU);
    model.hover(1);
    expect(model.isOpen).toBe(false);
    model.click(0);
    model.key('ArrowDown');
    model.hover(1);
    expect(model.openIndex).toBe(1);
    expect(model.activeItem).toBeNull();
    // Hovering the open one keeps its active item.
    model.key('ArrowDown');
    model.hover(1);
    expect(model.activeItem).toBe(0);
  });

  it('ArrowDown starts at the first item and skips separators, wrapping', () => {
    const model = opened(0);
    const downs = [0, 1, 2, 3].map(() => (model.key('ArrowDown'), model.activeItem));
    expect(downs).toEqual([0, 2, 4, 0]);
  });

  it('ArrowUp starts at the last item and skips separators, wrapping', () => {
    const model = opened(0);
    const ups = [0, 1, 2, 3].map(() => (model.key('ArrowUp'), model.activeItem));
    expect(ups).toEqual([4, 2, 0, 4]);
  });

  it('Up and Down skip disabled items', () => {
    const view = opened(2);
    expect([0, 1, 2].map(() => (view.key('ArrowDown'), view.activeItem))).toEqual([0, 3, 0]);
    expect([0, 1].map(() => (view.key('ArrowUp'), view.activeItem))).toEqual([3, 0]);
    // Only one runnable item: it stays active.
    const edit = opened(1);
    edit.key('ArrowDown');
    edit.key('ArrowDown');
    expect(edit.activeItem).toBe(0);
    edit.key('ArrowUp');
    expect(edit.activeItem).toBe(0);
  });

  it('a list without a runnable item has no active item', () => {
    const model = new MenuModel([{ label: 'Empty', items: [item('a', false), separator] }]);
    model.click(0);
    model.key('ArrowDown');
    expect(model.activeItem).toBeNull();
    expect(model.key('Enter')).toEqual({ kind: 'none' });
    expect(model.isOpen).toBe(true);
  });

  it('ArrowRight and ArrowLeft switch menus, wrapping, and reset the active item', () => {
    const model = opened(0);
    model.key('ArrowDown');
    model.key('ArrowRight');
    expect(model.openIndex).toBe(1);
    expect(model.activeItem).toBeNull();
    model.key('ArrowRight');
    model.key('ArrowRight');
    expect(model.openIndex).toBe(0);
    model.key('ArrowLeft');
    expect(model.openIndex).toBe(2);
    model.key('ArrowLeft');
    expect(model.openIndex).toBe(1);
  });

  it('Enter runs the active item and closes; without an active item it does nothing', () => {
    const model = opened(0);
    expect(model.key('Enter')).toEqual({ kind: 'none' });
    expect(model.isOpen).toBe(true);
    model.key('ArrowDown');
    model.key('ArrowDown');
    expect(model.key('Enter')).toEqual({ kind: 'run', id: 'close' });
    expect(model.isOpen).toBe(false);
    expect(model.activeItem).toBeNull();
  });

  it('Escape closes', () => {
    const model = opened(1);
    expect(model.key('Escape')).toEqual({ kind: 'close' });
    expect(model.isOpen).toBe(false);
  });

  it('keys do nothing while the menu is closed: no key opens it', () => {
    const model = new MenuModel(MENU);
    for (const key of ['Alt', 'F10', 'f', 'ArrowDown', 'ArrowRight', 'Enter', 'Escape']) {
      expect(model.key(key)).toEqual({ kind: 'none' });
      expect(model.isOpen).toBe(false);
    }
  });

  it('other keys do nothing while open', () => {
    const model = opened(0);
    model.key('ArrowDown');
    expect(model.key('a')).toEqual({ kind: 'none' });
    expect(model.key('Tab')).toEqual({ kind: 'none' });
    expect(model.openIndex).toBe(0);
    expect(model.activeItem).toBe(0);
  });

  it('the pointer makes a runnable item active, not a separator or a disabled item', () => {
    const model = opened(2);
    model.point(3);
    expect(model.activeItem).toBe(3);
    model.point(1);
    expect(model.activeItem).toBeNull();
    model.point(2);
    expect(model.activeItem).toBeNull();
    model.point(0);
    model.point(null);
    expect(model.activeItem).toBeNull();
  });

  it('a click on an item runs it and closes; a disabled item or a separator does nothing', () => {
    const model = opened(2);
    expect(model.activate(2)).toEqual({ kind: 'none' });
    expect(model.activate(1)).toEqual({ kind: 'none' });
    expect(model.isOpen).toBe(true);
    expect(model.activate(3)).toEqual({ kind: 'run', id: 'full' });
    expect(model.isOpen).toBe(false);
    // Closed: nothing runs.
    expect(model.activate(0)).toEqual({ kind: 'none' });
  });

  it('close() closes', () => {
    const model = opened(0);
    model.key('ArrowDown');
    model.close();
    expect(model.isOpen).toBe(false);
    expect(model.activeItem).toBeNull();
  });
});

describe('submenu rows in a list', () => {
  const sub = (enabled: boolean): PageMenuItem => ({ kind: 'submenu', label: 's', enabled, items: [item('x')] });

  it('an enabled submenu is navigable but not runnable; a disabled one is neither', () => {
    expect(navigable(sub(true))).toBe(true);
    expect(runnable(sub(true))).toBe(false);
    expect(navigable(sub(false))).toBe(false);
    expect(navigable(item('a'))).toBe(true);
    expect(navigable(item('a', false))).toBe(false);
    expect(navigable(separator)).toBe(false);
    expect(navigable(undefined)).toBe(false);
  });

  it('stepItem lands on enabled submenus and skips disabled ones', () => {
    const items = [item('a'), sub(false), sub(true), separator];
    expect(stepItem(items, null, 1)).toBe(0);
    expect(stepItem(items, 0, 1)).toBe(2);
    expect(stepItem(items, 2, 1)).toBe(0);
    expect(stepItem(items, null, -1)).toBe(2);
  });

  it('the title bar model never runs or opens a submenu, and Left/Right still switch menus', () => {
    const model = new MenuModel([{ label: 'A', items: [sub(true), item('b')] }, { label: 'B', items: [item('c')] }]);
    model.click(0);
    model.key('ArrowDown');
    expect(model.activeItem).toBe(0);
    expect(model.key('Enter')).toEqual({ kind: 'none' });
    expect(model.activate(0)).toEqual({ kind: 'none' });
    model.point(0);
    expect(model.activeItem).toBeNull();
    model.key('ArrowRight');
    expect(model.openIndex).toBe(1);
    model.key('ArrowLeft');
    expect(model.openIndex).toBe(0);
  });
});
