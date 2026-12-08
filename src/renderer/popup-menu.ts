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
const POPUP_KEYS = new Set(['ArrowDown', 'ArrowUp', 'Home', 'End', 'Enter', 'Escape']);

/** Space kept between the popup and the window's edges. */
const EDGE = 4;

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
    list.remove();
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
    if (target && list.contains(target)) return;
    close('press');
    handlers.closed();
  };
  const apply = (action: MenuAction): void => {
    if (action.kind === 'none') {
      render();
      return;
    }
    close('now');
    if (action.kind === 'run') handlers.run(action.id);
    else handlers.closed();
  };

  const render = (): void => showActiveRow(list, rows, model.activeItem);
  const rows = drawMenuRows(items, 'context-menu', 'context-menu', model, { render, apply });
  list.replaceChildren(...rows);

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
