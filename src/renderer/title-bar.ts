// The window's title bar, drawn by the page (VS Code's custom title bar): the system title bar is
// hidden on every OS (`src/main/title-bar.ts`). Left to right: on macOS the traffic lights' gap
// (dropped in full screen, where macOS hides them), off macOS the app icon; the page menu; the
// selected session's name in the middle; Electron's window buttons (Windows, Linux) are drawn
// over the right end, outside the bar's content area (`styles.css`).
//
// The page menu (Windows and Linux; on macOS with `MINDAL_TEST_PAGE_MENU=1`) is the installed app
// menu as main describes it (`app.menu`); `MenuModel` keeps its state. The top-level items never
// take the focus (the terminal keeps its focus and selection until a list opens); an open list
// takes the keys. A press outside the list, the window losing the focus or a resize of the
// window closes it (as VS Code's menubar). No key opens the menu: Alt, Alt+letter and F10 stay
// the terminal program's.
import iconUrl from '../../resources/icon.png';
import type { PageMenu } from '../preload/messages';
import { createMenuList, drawMenuRows, showActiveRow } from './menu-list';
import { MenuModel, type MenuAction } from './menu-model';

export interface MenuHandlers {
  /** An item was picked (its list is closed already): run it. */
  run(id: string): void;
  /**
   * A list closed without running an item (Escape, a second click, a press outside it, the window
   * losing the focus or resized) and nothing else took the keyboard focus: give it back to the
   * terminal.
   */
  closed(): void;
}

export class TitleBar {
  /** Where the page menu goes (empty until it is drawn). */
  readonly menuSlot: HTMLElement;
  private readonly title: HTMLElement;

  constructor(
    private readonly element: HTMLElement,
    platform: string,
  ) {
    const content = document.createElement('div');
    content.className = 'titlebar-content';

    const left = document.createElement('div');
    left.className = 'titlebar-left';
    if (platform === 'darwin') {
      const lights = document.createElement('div');
      lights.className = 'titlebar-traffic-lights';
      left.appendChild(lights);
    } else {
      const icon = document.createElement('img');
      icon.className = 'titlebar-icon';
      icon.src = iconUrl;
      icon.alt = '';
      icon.draggable = false;
      left.appendChild(icon);
    }
    this.menuSlot = document.createElement('div');
    this.menuSlot.className = 'titlebar-menu';
    left.appendChild(this.menuSlot);

    this.title = document.createElement('div');
    this.title.className = 'titlebar-title';

    const right = document.createElement('div');
    right.className = 'titlebar-right';

    content.append(left, this.title, right);
    element.replaceChildren(content);
  }

  /**
   * Draws the page menu in the menu slot. Called once, when main describes a menu (on macOS it
   * does not: the app menu stays in the macOS menu bar).
   */
  setMenu(menu: PageMenu, handlers: MenuHandlers): void {
    new MenuView(this.element, this.menuSlot, menu, handlers);
  }

  /** The text in the middle of the bar. */
  setTitle(text: string): void {
    if (this.title.textContent !== text) this.title.textContent = text;
  }

  /** In full screen macOS hides the traffic lights: the bar drops their gap. */
  setFullScreen(fullScreen: boolean): void {
    this.element.toggleAttribute('data-full-screen', fullScreen);
  }
}

/** The keys an open list handles (`MenuModel.key`); the others go on as usual. */
const LIST_KEYS = new Set(['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Enter', 'Escape']);

/** The page menu's DOM: the top-level items in the bar and the open list below them. */
class MenuView {
  private readonly model: MenuModel;
  private readonly menubar: HTMLElement;
  private readonly tops: HTMLElement[];
  /** The open list (focused while open), or null when the menu is closed. */
  private list: HTMLElement | null = null;
  /** The open list's rows, by item index (separators included). */
  private rows: HTMLElement[] = [];

  constructor(
    private readonly bar: HTMLElement,
    slot: HTMLElement,
    menu: PageMenu,
    private readonly handlers: MenuHandlers,
  ) {
    this.model = new MenuModel(menu);
    this.menubar = document.createElement('div');
    this.menubar.className = 'titlebar-menubar';
    this.menubar.setAttribute('role', 'menubar');
    this.tops = menu.map((top, index) => {
      const element = document.createElement('div');
      element.className = 'titlebar-menu-top';
      element.setAttribute('role', 'menuitem');
      element.setAttribute('aria-haspopup', 'menu');
      element.setAttribute('aria-expanded', 'false');
      element.tabIndex = -1;
      element.textContent = top.label;
      // The terminal keeps its focus and its selection until a list opens.
      element.addEventListener('mousedown', (event) => event.preventDefault());
      element.addEventListener('click', () => this.apply(this.model.click(index)));
      // Only a mouse hovers: a tap (touch, pen) fires `pointerenter` before its `click`, and
      // switching here would make that click close the list it just opened.
      element.addEventListener('pointerenter', (event) => {
        if (event.pointerType !== 'mouse' || !this.model.isOpen || this.model.openIndex === index) return;
        this.model.hover(index);
        this.render();
      });
      this.menubar.appendChild(element);
      return element;
    });
    slot.replaceChildren(this.menubar);

    // A press anywhere but the open list and the top-level items closes the list. What the press
    // lands on takes the focus as any press does (the terminal, a sidebar row); a press on the bar
    // itself (its empty part, the title, the icon) takes none and gives it back to the terminal.
    window.addEventListener('pointerdown', (event) => this.pressed(event), true);
    bar.addEventListener('mousedown', (event) => event.preventDefault());
    // The window losing the focus, or a resize (the list would stay where it was drawn).
    window.addEventListener('blur', () => this.closeWithoutRun());
    window.addEventListener('resize', () => this.closeWithoutRun());
  }

  private pressed(event: PointerEvent): void {
    if (!this.model.isOpen) return;
    const target = event.target instanceof Node ? event.target : null;
    if (target && (this.list?.contains(target) || this.menubar.contains(target))) return;
    if (target && this.bar.contains(target)) {
      this.closeWithoutRun();
      return;
    }
    this.model.close();
    this.render();
    // Checked after the press's own focus change (its mousedown runs in the same task).
    setTimeout(() => {
      if (!this.model.isOpen && this.focusIsNowhere()) this.handlers.closed();
    }, 0);
  }

  /** Closes an open list without running an item; the keyboard focus goes back to the terminal. */
  private closeWithoutRun(): void {
    if (!this.model.isOpen) return;
    this.model.close();
    this.render();
    this.handlers.closed();
  }

  /** Whether no element outside the bar has the keyboard focus (the page's body has it). */
  private focusIsNowhere(): boolean {
    const active = document.activeElement;
    return active === null || active === document.body || this.bar.contains(active);
  }

  private apply(action: MenuAction): void {
    this.render();
    if (action.kind === 'close') this.handlers.closed();
    else if (action.kind === 'run') this.handlers.run(action.id);
  }

  private render(): void {
    const open = this.model.openIndex;
    this.bar.classList.toggle('menu-open', open !== null);
    this.tops.forEach((top, index) => {
      top.classList.toggle('open', index === open);
      top.setAttribute('aria-expanded', String(index === open));
    });
    if (open === null) {
      this.list?.remove();
      this.list = null;
      this.rows = [];
      return;
    }
    if (this.list?.dataset.menu !== String(open)) this.drawList(open);
    if (this.list) showActiveRow(this.list, this.rows, this.model.activeItem);
  }

  /** Draws the open menu's list below its top-level item and gives it the keyboard focus. */
  private drawList(open: number): void {
    const list = this.list ?? this.createList();
    list.dataset.menu = String(open);
    list.setAttribute('aria-label', this.model.menu[open]?.label ?? '');
    this.rows = drawMenuRows(this.model.items, 'titlebar-menu', `titlebar-menu-${open}`, this.model, {
      render: () => this.render(),
      apply: (action) => this.apply(action),
    });
    list.replaceChildren(...this.rows);

    // Below its top-level item, kept inside the window.
    const top = this.tops[open]!.getBoundingClientRect();
    list.style.top = `${this.bar.getBoundingClientRect().bottom}px`;
    list.style.left = '0px';
    const left = Math.min(top.left, window.innerWidth - list.offsetWidth - 4);
    list.style.left = `${Math.max(0, left)}px`;
    if (document.activeElement !== list) list.focus();
  }

  private createList(): HTMLElement {
    const list = createMenuList(
      'titlebar-dropdown',
      LIST_KEYS,
      (key) => this.apply(this.model.key(key)),
      // The keyboard focus moved elsewhere in the page (a shortcut's command focused a terminal):
      // the list closes and the focus stays where it went.
      () => {
        if (!this.model.isOpen) return;
        this.model.close();
        this.render();
      },
    );
    this.bar.appendChild(list);
    this.list = list;
    return list;
  }
}
