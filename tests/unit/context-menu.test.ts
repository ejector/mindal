// The sidebar's context menus (`src/renderer/context-menu.ts`): the item lists and the popup's state.
import { describe, expect, it } from 'vitest';
import type { PageMenuItem } from '../../src/preload/messages';
import { CONTEXT_ITEM, PopupModel, SESSION_MENU, WORKSPACE_MENU } from '../../src/renderer/context-menu';

const item = (id: string, enabled = true): PageMenuItem => ({ kind: 'item', id, label: id, accelerator: null, enabled });
const separator: PageMenuItem = { kind: 'separator' };

// a, (sep), b(disabled), c, (sep), d
const ITEMS: PageMenuItem[] = [item('a'), separator, item('b', false), item('c'), separator, item('d')];

const labels = (items: readonly PageMenuItem[]) => items.map((i) => (i.kind === 'item' ? [i.id, i.label] : '-'));

describe('context menu items', () => {
  it("a session's menu renames and closes it", () => {
    expect(labels(SESSION_MENU)).toEqual([
      [CONTEXT_ITEM.sessionRename, 'Rename…'],
      [CONTEXT_ITEM.sessionClose, 'Close Session'],
    ]);
  });

  it("a workspace's menu adds a session, renames and closes it", () => {
    expect(labels(WORKSPACE_MENU)).toEqual([
      [CONTEXT_ITEM.workspaceNewSession, 'New Session'],
      [CONTEXT_ITEM.workspaceRename, 'Rename…'],
      [CONTEXT_ITEM.workspaceClose, 'Close Workspace'],
    ]);
  });

  it('every item is enabled and has no shortcut', () => {
    for (const i of [...SESSION_MENU, ...WORKSPACE_MENU]) expect(i).toMatchObject({ kind: 'item', enabled: true, accelerator: null });
  });
});

describe('PopupModel', () => {
  it('opens with no active item', () => {
    expect(new PopupModel(ITEMS).activeItem).toBeNull();
  });

  it('the pointer activates items that can run, not separators or disabled ones', () => {
    const model = new PopupModel(ITEMS);
    model.point(3);
    expect(model.activeItem).toBe(3);
    model.point(1);
    expect(model.activeItem).toBeNull();
    model.point(2);
    expect(model.activeItem).toBeNull();
    model.point(5);
    model.point(null);
    expect(model.activeItem).toBeNull();
    model.point(42);
    expect(model.activeItem).toBeNull();
  });

  it('a click runs an item that can run; a disabled item or a separator does nothing', () => {
    const model = new PopupModel(ITEMS);
    expect(model.activate(2)).toEqual({ kind: 'none' });
    expect(model.activate(1)).toEqual({ kind: 'none' });
    expect(model.activate(3)).toEqual({ kind: 'run', id: 'c' });
  });

  it('Down and Up move over the items that can run and wrap', () => {
    const model = new PopupModel(ITEMS);
    const down = () => (model.key('ArrowDown'), model.activeItem);
    const up = () => (model.key('ArrowUp'), model.activeItem);
    expect(down()).toBe(0);
    expect(down()).toBe(3);
    expect(down()).toBe(5);
    expect(down()).toBe(0);
    expect(up()).toBe(5);
    expect(up()).toBe(3);
    expect(up()).toBe(0);
    // Up with nothing active starts from the last one.
    const fresh = new PopupModel(ITEMS);
    fresh.key('ArrowUp');
    expect(fresh.activeItem).toBe(5);
  });

  it('Home and End go to the first and the last item that can run', () => {
    const model = new PopupModel([separator, item('x', false), item('a'), item('b'), item('y', false)]);
    expect(model.key('End')).toEqual({ kind: 'none' });
    expect(model.activeItem).toBe(3);
    expect(model.key('Home')).toEqual({ kind: 'none' });
    expect(model.activeItem).toBe(2);
  });

  it('Enter runs the active item, and does nothing without one', () => {
    const model = new PopupModel(ITEMS);
    expect(model.key('Enter')).toEqual({ kind: 'none' });
    model.key('ArrowDown');
    model.key('ArrowDown');
    expect(model.key('Enter')).toEqual({ kind: 'run', id: 'c' });
  });

  it('Escape closes; other keys do nothing', () => {
    const model = new PopupModel(ITEMS);
    expect(model.key('a')).toEqual({ kind: 'none' });
    expect(model.key('ArrowLeft')).toEqual({ kind: 'none' });
    expect(model.key('Escape')).toEqual({ kind: 'close' });
  });

  it('a list with nothing that can run has no active item', () => {
    const model = new PopupModel([separator, item('x', false)]);
    model.key('ArrowDown');
    expect(model.activeItem).toBeNull();
    model.key('End');
    expect(model.activeItem).toBeNull();
    expect(model.key('Enter')).toEqual({ kind: 'none' });
  });
});
