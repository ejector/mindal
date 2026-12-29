// The search in Claude conversations: a panel at the top centre of the window, a field with the
// found conversations and a status line below it. `ClaudeSearchModel` keeps its state.
//
// The field keeps the keyboard focus while the panel is open, and the keys that move and open rows
// act in it. Escape gives the focus back; a press outside closes the panel and leaves the focus
// where the press put it, or gives it back when that is nowhere (the title bar); the focus going
// elsewhere in the page (a shortcut's command focused a terminal, a click into a viewer's page)
// closes the panel too. The window losing the focus does not.
//
// What was said is written with `textContent` only: a conversation may hold any HTML.
import type { ClaudeSearchRow } from '../core/types';
import type { ClaudeSearchMessage } from '../preload/messages';
import { ClaudeSearchModel, type SearchRequest } from './claude-search-model';
import { ago } from './context-menu';
import { focusIsNowhere } from './popup-menu';

/** The pause after the last typed key before main is asked. */
const TYPING_MS = 80;
/** How far the pointer may move between the press and a release that is not on the pressed row. */
const CLICK_SLOP = 4;

export interface ClaudeSearchHandlers {
  /** Asks main for a search; its results come through `receive`. */
  search(request: SearchRequest): void;
  /** Finds or makes the session of a conversation; null when it cannot be opened (the message is shown). */
  open(claude: string): Promise<string | null>;
  /** The conversation is open in `session` and the panel is closed: shows it. */
  opened(session: string): void;
  /** Gives the keyboard to the selected session's terminal (or its viewer). */
  focusTerminal(): void;
}

/** The search as diagnostics and E2E tests see it. */
export interface ClaudeSearchDebug {
  open: boolean;
  /** Whether the field has the keyboard focus of the page. */
  focused: boolean;
  query: string;
  status: string;
  /** Whether the rows are an older query's (dimmed). */
  stale: boolean;
  /** The active row's conversation. */
  active: string | null;
}

interface RowView {
  element: HTMLElement;
  /** What the row was drawn from: it is drawn again only when that changed. */
  drawn: string;
}

export class ClaudeSearchView {
  private readonly model = new ClaudeSearchModel();
  private readonly panel = element('div', 'claude-search');
  private readonly field = document.createElement('input');
  private readonly list = element('div', 'claude-search-list');
  private readonly status = element('div', 'claude-search-status');
  private readonly rows = new Map<string, RowView>();
  /** What had the keyboard focus before the search opened. */
  private before: Element | null = null;
  private typing: ReturnType<typeof setTimeout> | undefined;
  /** Whether an open request is under way: another one is refused. */
  private opening = false;
  /** Bumped by every opening and closing of the panel: an answer to an earlier one shows nothing. */
  private shows = 0;
  /** The row under the last press. */
  private pressedRow: { id: string; y: number } | null = null;

  constructor(
    private readonly terminals: HTMLElement,
    private readonly handlers: ClaudeSearchHandlers,
  ) {
    this.panel.hidden = true;
    this.panel.setAttribute('role', 'dialog');
    this.panel.setAttribute('aria-label', 'Search Claude conversations');

    const { field, list } = this;
    list.id = 'claude-search-list';
    list.setAttribute('role', 'listbox');
    list.setAttribute('aria-label', 'Conversations');
    field.className = 'claude-search-field';
    field.type = 'text';
    field.placeholder = 'Search Claude conversations';
    field.spellcheck = false;
    field.setAttribute('role', 'combobox');
    field.setAttribute('aria-label', 'Search Claude conversations');
    field.setAttribute('aria-autocomplete', 'list');
    field.setAttribute('aria-controls', list.id);
    this.status.setAttribute('role', 'status');
    this.panel.append(field, list, this.status);
    document.body.appendChild(this.panel);

    field.addEventListener('input', () => this.typed());
    field.addEventListener('keydown', (event) => this.key(event));
    // A press on a row or the panel's edge leaves the focus in the field.
    this.panel.addEventListener('mousedown', (event) => {
      if (event.target !== field) event.preventDefault();
    });
    // The pressed row is opened, also when rows found meanwhile have moved it before the release.
    list.addEventListener('pointerdown', (event) => {
      const id = rowOf(event.target)?.dataset.id;
      this.pressedRow = id === undefined || event.button !== 0 ? null : { id, y: event.clientY };
    });
    list.addEventListener('click', (event) => {
      const pressed = this.pressedRow;
      this.pressedRow = null;
      if (!pressed || !this.rows.has(pressed.id)) return;
      const onIt = rowOf(event.target)?.dataset.id === pressed.id;
      if (onIt || Math.abs(event.clientY - pressed.y) <= CLICK_SLOP) void this.openRow(pressed.id);
    });
    window.addEventListener(
      'pointerdown',
      (event) => {
        if (this.isOpen && !this.holds(event.target)) this.closeByPress();
      },
      true,
    );
    document.addEventListener('focusin', (event) => {
      if (this.isOpen && !this.holds(event.target)) this.hide();
    });
    window.addEventListener('blur', () => {
      // A click into a viewer's page: the focus has moved by the next task, with no `focusin`.
      setTimeout(() => {
        if (this.isOpen && document.activeElement instanceof HTMLIFrameElement) this.hide();
      }, 0);
    });
  }

  get isOpen(): boolean {
    return !this.panel.hidden;
  }

  /** Opens the search with its last words, selected and searched anew; when it is open, selects them. */
  open(): void {
    if (!this.isOpen) {
      this.before = document.activeElement;
      this.shows++;
      this.show(true);
      this.ask(this.model.type(this.field.value));
      this.render();
      this.list.scrollTop = 0;
    }
    this.field.focus();
    this.field.select();
  }

  /** Closes the search; the keyboard goes back to where it was. */
  close(): void {
    if (!this.isOpen) return;
    const before = this.before;
    this.hide();
    this.giveBack(before);
  }

  /** Results from main. */
  receive(message: ClaudeSearchMessage): void {
    const first = this.model.stale;
    if (!this.model.receive(message)) return;
    this.render();
    // Another query's rows are read from the top.
    if (first) this.list.scrollTop = 0;
  }

  debug(): ClaudeSearchDebug {
    const { query, status, stale, activeId } = this.model;
    return {
      open: this.isOpen,
      focused: document.activeElement === this.field,
      query,
      status,
      stale,
      active: activeId,
    };
  }

  private holds(target: EventTarget | null): boolean {
    return target instanceof Node && this.panel.contains(target);
  }

  /** Shows the panel or takes it away; while it shows, the title bar does not drag (`styles.css`). */
  private show(shown: boolean): void {
    this.panel.hidden = !shown;
    document.body.classList.toggle('claude-search-open', shown);
  }

  /** Takes the panel away and ends its search; the focus is left alone (it leaves the field). */
  private hide(): void {
    this.shows++;
    this.before = null;
    this.show(false);
    this.ask(this.model.stop());
    // A hidden element loses the focus only at the next layout.
    this.field.blur();
  }

  private closeByPress(): void {
    const before = this.before;
    this.hide();
    const shows = this.shows;
    // Checked after the press's own focus change (its mousedown runs in the same task).
    setTimeout(() => {
      if (shows === this.shows && focusIsNowhere()) this.giveBack(before);
    }, 0);
  }

  /**
   * Gives the keyboard back to `before`. In the terminal area that is the selected session's pane,
   * which an agent may have changed meanwhile; so it is when `before` no longer takes the focus.
   */
  private giveBack(before: Element | null): void {
    if (before instanceof HTMLElement && before !== document.body && !this.terminals.contains(before)) {
      before.focus();
      if (document.activeElement === before) return;
    }
    this.handlers.focusTerminal();
  }

  private typed(): void {
    const request = this.model.type(this.field.value);
    if (request.query === '') this.ask(request);
    else {
      clearTimeout(this.typing);
      this.typing = setTimeout(() => this.ask(request), TYPING_MS);
    }
    this.render();
  }

  private ask(request: SearchRequest): void {
    clearTimeout(this.typing);
    this.handlers.search(request);
  }

  private key(event: KeyboardEvent): void {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) {
      // Shift+Tab would leave the field as Tab does.
      if (event.key === 'Tab') event.preventDefault();
      return;
    }
    switch (event.key) {
      case 'ArrowDown':
        this.model.move(1);
        break;
      case 'ArrowUp':
        this.model.move(-1);
        break;
      case 'PageDown':
        this.model.page(this.pageRows());
        break;
      case 'PageUp':
        this.model.page(-this.pageRows());
        break;
      case 'Enter':
        if (this.model.openable !== null) void this.openRow(this.model.openable);
        break;
      case 'Escape':
        this.close();
        break;
      case 'Tab':
        break;
      default:
        return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (!this.isOpen) return;
    this.render();
    this.activeRow()?.scrollIntoView({ block: 'nearest' });
  }

  /** How many whole rows the list shows, less one: a page keeps a row of the last one in sight. */
  private pageRows(): number {
    const row = this.list.firstElementChild;
    return row instanceof HTMLElement ? Math.max(1, Math.floor(this.list.clientHeight / row.offsetHeight) - 1) : 1;
  }

  /** Opens a conversation: the panel stays until its session is there, and stays open on an error. */
  private async openRow(id: string): Promise<void> {
    if (this.opening || this.model.stale) return;
    this.opening = true;
    const shows = this.shows;
    let session: string | null;
    try {
      session = await this.handlers.open(id);
    } finally {
      this.opening = false;
    }
    // Closed meanwhile: the user went on elsewhere, and the session waits in the sidebar.
    if (session === null || shows !== this.shows) return;
    this.hide();
    this.handlers.opened(session);
  }

  private activeRow(): HTMLElement | null {
    const id = this.model.activeId;
    return id === null ? null : (this.rows.get(id)?.element ?? null);
  }

  private render(): void {
    const { model, list } = this;
    const before = this.list.querySelector<HTMLElement>('.claude-search-row.active');
    const inSight = before !== null && isWhollyInSight(before, list);
    const now = Date.now();
    const kept = new Set(model.rows.map((row) => row.id));
    for (const [id, { element: row }] of this.rows) {
      if (kept.has(id)) continue;
      row.remove();
      this.rows.delete(id);
    }
    model.rows.forEach((row, index) => {
      const view = this.rowView(row, now);
      const active = index === model.active;
      view.classList.toggle('active', active);
      view.setAttribute('aria-selected', String(active));
      // Moved only when out of place: a row that stays put keeps the list's scroll position.
      if (list.children[index] !== view) list.insertBefore(view, list.children[index] ?? null);
    });
    list.classList.toggle('stale', model.stale);
    list.setAttribute('aria-busy', String(model.stale));
    list.hidden = model.rows.length === 0;
    this.field.setAttribute('aria-expanded', String(model.rows.length > 0));
    const active = this.activeRow();
    if (active) this.field.setAttribute('aria-activedescendant', active.id);
    else this.field.removeAttribute('aria-activedescendant');
    // The rows found above the active one push it down: it stays in sight, unless the user scrolled away.
    if (inSight) active?.scrollIntoView({ block: 'nearest' });
    if (this.status.textContent !== model.status) this.status.textContent = model.status;
  }

  /** The element of a found conversation: drawn the first time, and again when what it shows changed. */
  private rowView(row: ClaudeSearchRow, now: number): HTMLElement {
    const age = ago(now, row.mtime);
    const drawn = JSON.stringify([row, age]);
    let view = this.rows.get(row.id);
    if (!view) {
      const created = element('div', 'claude-search-row');
      created.id = `claude-search-row-${row.id}`;
      created.dataset.id = row.id;
      created.setAttribute('role', 'option');
      view = { element: created, drawn: '' };
      this.rows.set(row.id, view);
    }
    if (view.drawn !== drawn) {
      view.drawn = drawn;
      view.element.replaceChildren(...rowLines(row, age));
    }
    return view.element;
  }
}

/** A row's two lines: the title, folder and age; who said it and the text around the found words. */
function rowLines(row: ClaudeSearchRow, age: string): HTMLElement[] {
  const head = element('div', 'claude-search-head');
  head.append(element('span', 'claude-search-title', row.title));
  if (row.folder !== null) {
    // Too long, it is cut at its start (`styles.css`): its end names the project.
    const folder = element('span', 'claude-search-folder');
    const path = element('bdi', '', row.folder);
    path.dir = 'ltr';
    folder.append(path);
    folder.title = row.folder;
    head.append(folder);
  }
  if (row.deleted) head.append(element('span', 'claude-search-deleted', 'folder deleted'));
  head.append(element('span', 'claude-search-age', age));

  const said = element('div', 'claude-search-snippet');
  said.append(element('span', 'claude-search-who', row.who === 'user' ? 'You: ' : 'Claude: '));
  let end = 0;
  for (const [from, to] of row.marks) {
    said.append(row.snippet.slice(end, from), element('mark', '', row.snippet.slice(from, to)));
    end = to;
  }
  said.append(row.snippet.slice(end));
  return [head, said];
}

function element(tag: string, className: string, text = ''): HTMLElement {
  const created = document.createElement(tag);
  if (className !== '') created.className = className;
  created.textContent = text;
  return created;
}

function rowOf(target: EventTarget | null): HTMLElement | null {
  return target instanceof Element ? target.closest<HTMLElement>('.claude-search-row') : null;
}

/** Whether the list shows the whole row; positions may be fractions of a pixel, so 1 px may be missing. */
function isWhollyInSight(row: HTMLElement, list: HTMLElement): boolean {
  const { top, bottom } = row.getBoundingClientRect();
  const shown = list.getBoundingClientRect();
  return top >= shown.top - 1 && bottom <= shown.bottom + 1;
}
