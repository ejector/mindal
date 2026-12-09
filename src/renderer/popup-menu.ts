// A context menu drawn by the page (Windows and Linux; on macOS with `MINDAL_TEST_PAGE_MENU=1`),
// like VS Code's custom context menus: a list at the mouse, kept inside the window, with rows
// like the page menu's (`title-bar.ts`). `PopupModel` keeps its state. It takes the keys while
// open and closes on Escape, a press outside it, the window losing the focus or being resized,
// or the focus moving elsewhere. One is open at a time: opening another closes the first.
//
// Closing gives the keyboard focus back to the element that had it before the popup opened, and
// only then runs the picked item, so an item that moves the focus (a rename field) keeps it; when
// no element had it (a press that closed the page menu's list opened the popup), `focusFallback`
// takes it (the terminal). A press outside leaves the focus to what it lands on (back to the old
// element when that is nothing focusable).
//
// A submenu row opens a second list beside it (`PopupModel` holds the state; the main list keeps
// the keyboard focus). It overlaps the parent's edge by a few pixels, so the pointer goes from the
// row into it without leaving both; hovering opens it, and leaving both or moving to another
// enabled row closes it, each after a short delay that a return to the parent or the submenu
// cancels. It opens on the parent's right, or on its left when it does not fit, and is as tall as
// ten rows at most (it scrolls).
import type { PageMenuItem } from '../preload/messages';
import { PopupModel } from './context-menu';
import { createMenuList, drawMenuRows, showActiveRow } from './menu-list';
import type { MenuAction } from './menu-model';

export interface PopupHandlers {
  /** An item was picked (the popup is closed and the focus given back already): run it. */
  run(id: string): void;
  /** The popup closed without running an item. */
  closed(): void;
  /** Gives the keyboard focus back when no element had it before the popup opened. */
  focusFallback(): void;
}

/** The keys an open popup handles (`PopupModel.key`); the others go on as usual. */
const POPUP_KEYS = new Set(['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'Enter', 'Escape']);

/** Space kept between the popup and the window's edges. */
const EDGE = 4;
/** How far a submenu overlaps its parent list's edge. */
const OVERLAP = 3;
/** The pause before hovering opens or closes a submenu. */
const HOVER_DELAY_MS = 250;

/** The open popup's way to close without running an item. */
let openPopup: { dismiss(): void } | null = null;
/**
 * The focus a popup closed by a press outside gives back once the press has settled. A popup
 * opened by that press (a right-click on another row) takes it over.
 */
let pendingFocus: Element | null = null;

/** Whether no element has the keyboard focus (the page's body has it). */
function focusIsNowhere(): boolean {
  const active = document.activeElement;
  return active === null || active === document.body;
}

function restoreFocus(element: Element | null, fallback: () => void): void {
  if (element instanceof HTMLElement && element.isConnected && element !== document.body) element.focus();
  else fallback();
}

/** Shows `items` at (`x`, `y`) (the mouse, in the window's CSS pixels); closes any open popup first. */
export function showPopupMenu(items: readonly PageMenuItem[], x: number, y: number, handlers: PopupHandlers): void {
  openPopup?.dismiss();
  const before = focusIsNowhere() && pendingFocus ? pendingFocus : document.activeElement;
  pendingFocus = null;
  const model = new PopupModel(items);

  let open = true;
  const list = createMenuList(
    'context-menu',
    POPUP_KEYS,
    (key) => apply(model.key(key)),
    // The keyboard focus moved elsewhere in the page (a shortcut's command focused a terminal): the
    // popup closes and the focus stays where it went.
    () => {
      if (!open) return;
      close('none');
      handlers.closed();
    },
  );
  // A right-click inside the list shows no other menu.
  list.addEventListener('contextmenu', (event) => event.preventDefault());

  /** Removes the popup; `focus`: give the focus back now, after a press outside, or not at all. */
  const close = (focus: 'now' | 'press' | 'none'): void => {
    if (!open) return;
    open = false;
    if (openPopup === popup) openPopup = null;
    window.removeEventListener('pointerdown', pressed, true);
    window.removeEventListener('blur', dismiss);
    window.removeEventListener('resize', dismiss);
    cancelHover();
    list.remove();
    subList?.remove();
    if (focus === 'now') restoreFocus(before, handlers.focusFallback);
    else if (focus === 'press') {
      // Checked after the press's own focus change (its mousedown runs in the same task).
      pendingFocus = before;
      setTimeout(() => {
        if (pendingFocus !== before) return; // a new popup took it over
        pendingFocus = null;
        if (focusIsNowhere()) restoreFocus(before, handlers.focusFallback);
      }, 0);
    }
  };
  const dismiss = (): void => {
    if (!open) return;
    close('now');
    handlers.closed();
  };
  const popup = { dismiss };
  const pressed = (event: PointerEvent): void => {
    const target = event.target instanceof Node ? event.target : null;
    if (target && (list.contains(target) || subList?.contains(target))) return;
    close('press');
    handlers.closed();
  };
  const apply = (action: MenuAction): void => {
    cancelHover(); // a key or click settles what a pending hover would do
    if (action.kind === 'none' || action.kind === 'submenu') {
      render();
      return;
    }
    close('now');
    if (action.kind === 'run') handlers.run(action.id);
    else handlers.closed();
  };

  // The open submenu's list and rows (null while none is shown) and the pending hover action.
  let subList: HTMLElement | null = null;
  let subRows: HTMLElement[] = [];
  let shownParent: number | null = null;
  let hover: ReturnType<typeof setTimeout> | null = null;
  let hoverKind: 'open' | 'close' | null = null;
  const cancelHover = (): void => {
    if (hover !== null) clearTimeout(hover);
    hover = null;
    hoverKind = null;
  };
  /** Cancels a pending open only: a pending close goes on. */
  const cancelPendingOpen = (): void => {
    if (hoverKind === 'open') cancelHover();
  };
  const later = (kind: 'open' | 'close', action: () => void): void => {
    cancelHover();
    hoverKind = kind;
    hover = setTimeout(() => {
      hover = null;
      hoverKind = null;
      if (open) action();
    }, HOVER_DELAY_MS);
  };

  const render = (): void => {
    showActiveRow(list, rows, model.activeItem);
    renderSubmenu();
  };
  const rows = drawMenuRows(items, 'context-menu', 'context-menu', model, { render, apply });
  list.replaceChildren(...rows);

  /** Brings the submenu's list in line with the model: drawn, placed, its active row marked. */
  const renderSubmenu = (): void => {
    const sub = model.submenu;
    if (!sub) {
      subList?.remove();
      subList = null;
      subRows = [];
      shownParent = null;
      list.removeAttribute('aria-owns');
      rows.forEach((row) => {
        if (row.classList.contains('menu-submenu')) row.setAttribute('aria-expanded', 'false');
      });
      return;
    }
    if (!subList || shownParent !== sub.parent) {
      subList?.remove();
      const parentItem = items[sub.parent];
      const created = createMenuList('context-submenu', new Set(), () => {}, () => {});
      created.addEventListener('contextmenu', (event) => event.preventDefault());
      created.setAttribute('aria-label', parentItem?.kind === 'submenu' ? parentItem.label : '');
      // The pointer inside the submenu counts as inside the parent row.
      created.addEventListener('pointerenter', () => {
        cancelHover();
        model.pointSubmenu(model.submenu?.active ?? null);
        render();
      });
      created.addEventListener('pointerleave', () => later('close', closeHovered));
      const subModel = {
        get activeItem() {
          return model.submenu?.active ?? null;
        },
        point: (index: number | null) => model.pointSubmenu(index),
        activate: (index: number) => model.activateSubmenu(index),
      };
      subRows = drawMenuRows(model.submenuItems, 'context-menu', 'context-submenu', subModel, { render, apply });
      created.replaceChildren(...subRows);
      document.body.appendChild(created);
      subList = created;
      shownParent = sub.parent;
      created.id = 'context-submenu-list';
      list.setAttribute('aria-owns', created.id);
      rows.forEach((row, index) => {
        if (row.classList.contains('menu-submenu')) row.setAttribute('aria-expanded', String(index === sub.parent));
      });
      placeSubmenu(created, rows[sub.parent]);
    }
    showActiveRow(subList, subRows, sub.active);
    // The keyboard focus stays on the main list: assistive technology follows the submenu's row.
    const activeRow = sub.active === null ? undefined : subRows[sub.active];
    if (activeRow) {
      list.setAttribute('aria-activedescendant', activeRow.id);
      activeRow.scrollIntoView({ block: 'nearest' });
    }
  };

  /** Beside `parentRow`: on its right, on its left when it does not fit, inside the window. */
  const placeSubmenu = (sub: HTMLElement, parentRow: HTMLElement | undefined): void => {
    const parentList = list.getBoundingClientRect();
    const rowTop = parentRow?.getBoundingClientRect().top ?? parentList.top;
    let left = parentList.right - OVERLAP;
    if (left + sub.offsetWidth > window.innerWidth - EDGE) left = parentList.left - sub.offsetWidth + OVERLAP;
    sub.style.left = `${Math.max(0, left)}px`;
    // Level with its row (the list's padding above it), kept inside the window.
    sub.style.top = `${Math.max(0, Math.min(rowTop - 5, window.innerHeight - sub.offsetHeight - EDGE))}px`;
  };

  /** The pointer is on neither list: the submenu closes and no row stays active. */
  const closeHovered = (): void => {
    model.closeSubmenu();
    model.point(null);
    render();
  };

  // Hovering: a submenu row opens its list after a pause, another enabled row closes it, leaving
  // both lists closes it; coming back to the parent or the submenu cancels the pause.
  list.addEventListener('pointerenter', cancelHover);
  list.addEventListener('pointerleave', () => {
    cancelHover(); // a pending open must not open a submenu with the pointer outside
    if (model.submenu) later('close', closeHovered);
  });
  rows.forEach((row, index) => {
    const item = items[index];
    row.addEventListener('pointerenter', () => {
      if (!item || item.kind === 'separator' || !item.enabled) {
        cancelPendingOpen(); // these rows leave a pending close alone
        return;
      }
      cancelHover();
      if (model.submenu?.parent === index) return;
      if (item.kind === 'submenu') {
        later('open', () => {
          if (model.submenu?.parent === index) return;
          model.openSubmenu(index, false);
          render();
        });
      } else if (model.submenu) {
        later('close', () => {
          model.closeSubmenu();
          // The pointer may have moved on to a separator or a disabled row meanwhile.
          model.point(row.matches(':hover') ? index : null);
          render();
        });
      }
    });
    if (item?.kind === 'submenu') row.addEventListener('pointerleave', cancelPendingOpen);
  });

  window.addEventListener('pointerdown', pressed, true);
  window.addEventListener('blur', dismiss);
  window.addEventListener('resize', dismiss);
  openPopup = popup;

  // At the mouse, moved left and up as far as it takes to stay inside the window.
  document.body.appendChild(list);
  list.style.left = `${Math.max(0, Math.min(x, window.innerWidth - list.offsetWidth - EDGE))}px`;
  list.style.top = `${Math.max(0, Math.min(y, window.innerHeight - list.offsetHeight - EDGE))}px`;
  list.focus();
}
