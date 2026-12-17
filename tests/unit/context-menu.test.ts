// The sidebar's context menus (`src/renderer/context-menu.ts`): the item lists and the popup's state.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PageMenuItem, PageMenuLeaf } from '../../src/preload/messages';
import { CONTEXT_ITEM, PopupModel, ago, claudePick, claudeSubmenu, withTimeout, sessionMenu, WORKSPACE_MENU } from '../../src/renderer/context-menu';

const item = (id: string, enabled = true): PageMenuLeaf => ({ kind: 'item', id, label: id, accelerator: null, enabled });
const separator: PageMenuLeaf = { kind: 'separator' };

// a, (sep), b(disabled), c, (sep), d
const ITEMS: PageMenuItem[] = [item('a'), separator, item('b', false), item('c'), separator, item('d')];

const labels = (items: readonly PageMenuItem[]) => items.map((i) => (i.kind === 'item' ? [i.id, i.label] : '-'));

describe('context menu items', () => {
  it("a session's menu renames, splits and closes it", () => {
    expect(labels(sessionMenu(false))).toEqual([
      [CONTEXT_ITEM.sessionRename, 'Rename…'],
      [CONTEXT_ITEM.sessionSplit, 'Split Session'],
      [CONTEXT_ITEM.sessionClose, 'Close Session'],
    ]);
  });

  it("a session in a split also moves out of it", () => {
    expect(labels(sessionMenu(true))).toEqual([
      [CONTEXT_ITEM.sessionRename, 'Rename…'],
      [CONTEXT_ITEM.sessionSplit, 'Split Session'],
      [CONTEXT_ITEM.sessionUnsplit, 'Move Out of Split'],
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
    for (const i of [...sessionMenu(true), ...WORKSPACE_MENU]) expect(i).toMatchObject({ kind: 'item', enabled: true, accelerator: null });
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

describe('PopupModel submenus', () => {
  const sub = (id: string, items: PageMenuLeaf[], enabled = true): PageMenuItem => ({ kind: 'submenu', label: id, enabled, items });
  // 0 a, 1 sub(x, -, y(disabled), z), 2 off(disabled submenu), 3 b
  const MENU: PageMenuItem[] = [
    item('a'),
    sub('more', [item('x'), separator, item('y', false), item('z')]),
    sub('off', [item('q')], false),
    item('b'),
  ];

  it('the pointer activates an enabled submenu row, not a disabled one', () => {
    const model = new PopupModel(MENU);
    model.point(1);
    expect(model.activeItem).toBe(1);
    model.point(2);
    expect(model.activeItem).toBeNull();
  });

  it('Down lands on the enabled submenu and skips the disabled one', () => {
    const model = new PopupModel(MENU);
    expect([0, 1, 2, 3].map(() => (model.key('ArrowDown'), model.activeItem))).toEqual([0, 1, 3, 0]);
  });

  it('Enter on a submenu row opens it with the first row active and never runs', () => {
    const model = new PopupModel(MENU);
    model.point(1);
    expect(model.key('Enter')).toEqual({ kind: 'submenu', index: 1 });
    expect(model.submenu).toEqual({ parent: 1, active: 0 });
  });

  it('a click on a submenu row opens it; a disabled submenu does nothing', () => {
    const model = new PopupModel(MENU);
    expect(model.activate(2)).toEqual({ kind: 'none' });
    expect(model.submenu).toBeNull();
    expect(model.activate(1)).toEqual({ kind: 'submenu', index: 1 });
    expect(model.submenu).toEqual({ parent: 1, active: 0 });
  });

  it('Right opens the active submenu row and does nothing on other rows', () => {
    const model = new PopupModel(MENU);
    model.point(0);
    expect(model.key('ArrowRight')).toEqual({ kind: 'none' });
    expect(model.submenu).toBeNull();
    model.point(1);
    model.key('ArrowRight');
    expect(model.submenu).toEqual({ parent: 1, active: 0 });
  });

  it('a key with the pointer on another row acts on the open submenu', () => {
    const model = new PopupModel(MENU);
    model.openSubmenu(1, false);
    model.point(3);
    expect(model.key('ArrowDown')).toEqual({ kind: 'none' });
    expect(model.activeItem).toBe(1);
    expect(model.submenu).toEqual({ parent: 1, active: 0 });
    expect(model.key('Enter')).toEqual({ kind: 'run', id: 'x' });
  });

  it('the pointer leaving another row clears it while a submenu is open', () => {
    const model = new PopupModel(MENU);
    model.openSubmenu(1, false);
    model.point(null);
    expect(model.activeItem).toBe(1);
    model.point(3);
    model.point(null);
    expect(model.activeItem).toBeNull();
  });

  it('hover opens a submenu with no row active; disabled and plain rows do not open', () => {
    const model = new PopupModel(MENU);
    model.openSubmenu(1, false);
    expect(model.submenu).toEqual({ parent: 1, active: null });
    expect(model.activeItem).toBe(1);
    model.openSubmenu(2, false);
    expect(model.submenu?.parent).toBe(1);
    model.openSubmenu(0, false);
    expect(model.submenu?.parent).toBe(1);
  });

  it('while open, the arrows move inside the submenu, skipping separators and disabled rows', () => {
    const model = new PopupModel(MENU);
    model.openSubmenu(1, false);
    expect([0, 1, 2].map(() => (model.key('ArrowDown'), model.submenu?.active))).toEqual([0, 3, 0]);
    expect([0, 1].map(() => (model.key('ArrowUp'), model.submenu?.active))).toEqual([3, 0]);
    model.key('End');
    expect(model.submenu?.active).toBe(3);
    model.key('Home');
    expect(model.submenu?.active).toBe(0);
    expect(model.activeItem).toBe(1);
  });

  it('Enter in the submenu runs its active row; with none active it does nothing', () => {
    const model = new PopupModel(MENU);
    model.openSubmenu(1, false);
    expect(model.key('Enter')).toEqual({ kind: 'none' });
    model.key('End');
    expect(model.key('Enter')).toEqual({ kind: 'run', id: 'z' });
    expect(model.submenu).toBeNull();
  });

  it('a click on a submenu row runs it; a disabled row or a separator does nothing', () => {
    const model = new PopupModel(MENU);
    model.openSubmenu(1, true);
    expect(model.activateSubmenu(2)).toEqual({ kind: 'none' });
    expect(model.activateSubmenu(1)).toEqual({ kind: 'none' });
    expect(model.submenu).not.toBeNull();
    expect(model.activateSubmenu(3)).toEqual({ kind: 'run', id: 'z' });
    expect(model.submenu).toBeNull();
  });

  it('Left returns to the parent row; Escape closes the submenu first, then the menu', () => {
    const model = new PopupModel(MENU);
    model.activate(1);
    expect(model.key('ArrowLeft')).toEqual({ kind: 'none' });
    expect(model.submenu).toBeNull();
    expect(model.activeItem).toBe(1);
    model.activate(1);
    expect(model.key('Escape')).toEqual({ kind: 'none' });
    expect(model.submenu).toBeNull();
    expect(model.key('Escape')).toEqual({ kind: 'close' });
  });

  it('the pointer in the submenu keeps its parent row active, and leaving the parent row keeps it too', () => {
    const model = new PopupModel(MENU);
    model.openSubmenu(1, false);
    model.point(null);
    expect(model.activeItem).toBe(1);
    model.pointSubmenu(3);
    expect(model.submenu?.active).toBe(3);
    expect(model.activeItem).toBe(1);
    model.pointSubmenu(2);
    expect(model.submenu?.active).toBeNull();
    model.pointSubmenu(1);
    expect(model.submenu?.active).toBeNull();
  });

  it('closing the submenu keeps its parent row active, and the pointer can then clear it', () => {
    const model = new PopupModel(MENU);
    model.openSubmenu(1, true);
    model.closeSubmenu();
    expect(model.activeItem).toBe(1);
    model.point(null);
    expect(model.activeItem).toBeNull();
  });

  it('plain lists behave as before: Left and Right do nothing', () => {
    const model = new PopupModel(ITEMS);
    model.key('ArrowDown');
    expect(model.key('ArrowRight')).toEqual({ kind: 'none' });
    expect(model.key('ArrowLeft')).toEqual({ kind: 'none' });
    expect(model.activeItem).toBe(0);
  });

  it('Right and Enter in a hover-opened submenu with no row active take the first row', () => {
    for (const key of ['ArrowRight', 'Enter']) {
      const model = new PopupModel(MENU);
      model.openSubmenu(1, false);
      expect(model.submenu).toEqual({ parent: 1, active: null });
      expect(model.key(key)).toEqual({ kind: 'none' });
      expect(model.submenu).toEqual({ parent: 1, active: 0 });
    }
  });

  it('the pointer closing the submenu for another row leaves that row active', () => {
    const model = new PopupModel(MENU);
    model.openSubmenu(1, false);
    model.point(3);
    model.closeSubmenu();
    model.point(3);
    expect(model.submenu).toBeNull();
    expect(model.activeItem).toBe(3);
  });
});

describe('Claude sessions submenu', () => {
  const now = Date.UTC(2026, 11, 9, 12, 0, 0);
  it('ago gives short relative times, then a date', () => {
    expect(ago(now, now - 10_000)).toBe('just now');
    expect(ago(now, now + 5_000)).toBe('just now');
    expect(ago(now, now - 5 * 60_000)).toBe('5m ago');
    expect(ago(now, now - 2 * 3600_000)).toBe('2h ago');
    expect(ago(now, now - 3 * 86400_000)).toBe('3d ago');
    expect(ago(now, now - 6 * 86400_000)).toBe('6d ago');
    const pad = (n: number): string => String(n).padStart(2, '0');
    for (const days of [7, 10]) {
      const d = new Date(now - days * 86400_000);
      expect(ago(now, now - days * 86400_000)).toBe(`${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`);
    }
  });
  it('builds a separator and the Claude Sessions submenu: New, a separator, the rows', () => {
    const newItem = { kind: 'item', id: CONTEXT_ITEM.claudeNew, label: 'New', accelerator: null, enabled: true };
    const [sep, sub] = claudeSubmenu([{ id: 'abc', title: 'Fix bug', mtime: now - 2 * 3600_000 }], now);
    expect(sep).toEqual({ kind: 'separator' });
    expect(sub).toEqual({
      kind: 'submenu',
      label: 'Claude Sessions',
      enabled: true,
      items: [
        newItem,
        { kind: 'separator' },
        { kind: 'item', id: 'claude:abc', label: 'Fix bug · 2h ago', accelerator: null, enabled: true },
      ],
    });
  });
  it('without rows the submenu holds only New, and its id is not a Claude pick', () => {
    expect(claudeSubmenu([], now)).toEqual([
      { kind: 'separator' },
      {
        kind: 'submenu',
        label: 'Claude Sessions',
        enabled: true,
        items: [{ kind: 'item', id: 'claude.new', label: 'New', accelerator: null, enabled: true }],
      },
    ]);
    expect(claudePick(CONTEXT_ITEM.claudeNew)).toBeNull();
  });
});

describe('withTimeout and claudePick', () => {
  afterEach(() => vi.useRealTimers());
  it('a fast answer wins and the timer is cleared', async () => {
    vi.useFakeTimers();
    expect(await withTimeout(Promise.resolve(['x']), 1500, [])).toEqual(['x']);
    expect(vi.getTimerCount()).toBe(0);
  });
  it('a rejection gives the fallback', async () => {
    vi.useFakeTimers();
    expect(await withTimeout(Promise.reject(new Error('no')), 1500, ['f'])).toEqual(['f']);
    expect(vi.getTimerCount()).toBe(0);
  });
  it('a slow answer gives the fallback', async () => {
    vi.useFakeTimers();
    const slow = new Promise<string[]>((resolve) => setTimeout(() => resolve(['late']), 5000));
    const result = withTimeout(slow, 1500, []);
    await vi.advanceTimersByTimeAsync(1500);
    expect(await result).toEqual([]);
  });
  it('claudePick extracts the id of a Claude pick only', () => {
    expect(claudePick('claude:abc')).toBe('abc');
    expect(claudePick(CONTEXT_ITEM.sessionRename)).toBeNull();
    expect(claudePick(null)).toBeNull();
  });
});
