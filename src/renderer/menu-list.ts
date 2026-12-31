// A menu's list as the page draws it, shared by the page menu's open list (`title-bar.ts`) and the
// sidebar's page-drawn context menu (`popup-menu.ts`): the list element with its keyboard and
// focus handling, the rows (separators, entries with a label and an accelerator) and the active
// row. The view's model (`MenuModel`, `PopupModel`) keeps the state; the view decides what an
// action does.
import type { PageMenuItem } from '../preload/messages';
import type { MenuAction } from './menu-model';

/** The state a list's rows drive (`MenuModel`'s open list, `PopupModel`). */
export interface MenuListModel {
  readonly activeItem: number | null;
  point(index: number | null): void;
  activate(index: number): MenuAction;
}

export interface MenuListView {
  /** Shows the model's state again (the active row). */
  render(): void;
  /** Acts on what an input did. */
  apply(action: MenuAction): void;
}

/** Whether a key was the last input to the open lists: a row that comes under the resting pointer is not pointed at. */
let keyed = false;
/** Where the pointer was on the screen when it last moved in a list. */
let pointerAt: { x: number; y: number } | null = null;

/**
 * Whether the pointer itself did what `event` tells. After a key it may be the list that moved: it
 * scrolled to the active row, or a submenu opened, and Chromium tells the rows under the pointer.
 */
function pointerMoved(event: PointerEvent): boolean {
  if (keyed && pointerAt?.x === event.screenX && pointerAt.y === event.screenY) return false;
  keyed = false;
  pointerAt = { x: event.screenX, y: event.screenY };
  return true;
}

/**
 * A list element (`role="menu"`, focusable by script): presses inside it keep the focus in it,
 * `keys` go to `key` (cancelled and stopped there), and `focusLeft` runs when the keyboard focus
 * moves elsewhere in the page (not when the page loses it).
 */
export function createMenuList(
  className: string,
  keys: ReadonlySet<string>,
  key: (key: string) => void,
  focusLeft: () => void,
): HTMLElement {
  const list = document.createElement('div');
  list.className = `${className} menu-list`;
  list.setAttribute('role', 'menu');
  list.tabIndex = -1;
  list.addEventListener('mousedown', (event) => event.preventDefault());
  list.addEventListener('keydown', (event) => {
    if (!keys.has(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    keyed = true;
    key(event.key);
  });
  // A list that opens takes the focus; the wheel brings rows under the pointer on purpose.
  list.addEventListener('focus', () => (keyed = false));
  list.addEventListener('wheel', () => (keyed = false), { passive: true });
  // After the row under the pointer has heard of the move.
  list.addEventListener('pointermove', pointerMoved);
  list.addEventListener('focusout', (event) => {
    const next = event.relatedTarget instanceof Node ? event.relatedTarget : null;
    if (next !== null && !list.contains(next)) focusLeft();
  });
  return list;
}

/**
 * The rows of `items`, by item index (separators included), with the shared `menu-*` classes and
 * the view's own (`<classPrefix>-entry`, `-separator`, `-label`, `-accelerator`; a submenu row also
 * `menu-submenu` and a `\u25B8` in place of the accelerator); an entry's id is
 * `<idPrefix>-<index>`. The pointer makes an entry active, a click activates it; an entry that a key
 * brought under the resting pointer becomes active once the pointer moves.
 */
export function drawMenuRows(
  items: readonly PageMenuItem[],
  classPrefix: string,
  idPrefix: string,
  model: MenuListModel,
  view: MenuListView,
): HTMLElement[] {
  return items.map((item, index) => {
    const row = document.createElement('div');
    if (item.kind === 'separator') {
      row.className = `${classPrefix}-separator menu-separator`;
      row.setAttribute('role', 'separator');
      return row;
    }
    row.className = `${classPrefix}-entry menu-entry`;
    row.id = `${idPrefix}-${index}`;
    row.setAttribute('role', 'menuitem');
    if (item.kind === 'submenu') {
      // Opens a second list beside it (the view's model decides: `PopupModel`).
      row.classList.add('menu-submenu');
      row.setAttribute('aria-haspopup', 'menu');
      row.setAttribute('aria-expanded', 'false');
    } else {
      row.dataset.id = item.id;
    }
    if (!item.enabled) {
      row.classList.add('disabled');
      row.setAttribute('aria-disabled', 'true');
    }
    const label = document.createElement('span');
    label.className = `${classPrefix}-label menu-label`;
    label.textContent = item.label;
    const accelerator = document.createElement('span');
    accelerator.className = `${classPrefix}-accelerator menu-accelerator`;
    accelerator.textContent = item.kind === 'submenu' ? '\u25B8' : (item.accelerator ?? '');
    row.append(label, accelerator);
    // Under a pointer that has not moved since the last key.
    let resting = false;
    const point = (event: PointerEvent): void => {
      resting = !pointerMoved(event);
      if (resting) return;
      model.point(index);
      view.render();
    };
    row.addEventListener('pointerenter', point);
    row.addEventListener('pointermove', (event) => {
      if (resting) point(event);
    });
    row.addEventListener('pointerleave', (event) => {
      if (model.activeItem !== index || !pointerMoved(event)) return;
      model.point(null);
      view.render();
    });
    row.addEventListener('click', () => view.apply(model.activate(index)));
    return row;
  });
}

/** Marks the active row; assistive technology follows it while the list keeps the focus. */
export function showActiveRow(list: HTMLElement, rows: readonly HTMLElement[], active: number | null): void {
  rows.forEach((row, index) => row.classList.toggle('active', index === active));
  const activeRow = active === null ? undefined : rows[active];
  if (activeRow) list.setAttribute('aria-activedescendant', activeRow.id);
  else list.removeAttribute('aria-activedescendant');
}
