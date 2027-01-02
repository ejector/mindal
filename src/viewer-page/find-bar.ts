// The text page's search field, at its top right: what is typed, the count of matches, the steps
// and its keys. The keys that work wherever the page has the keyboard are matched here too.
import { FIND_ACCELERATORS, acceleratorFor, matchesAccelerator } from '../preload/commands';
import type { TextFinder } from './text-finder';
import type { TextMatch } from './text-search';
import type { TextPlace } from './text-rows';

/** The longest text the field takes, from a paste or a selection too. */
const MAX_QUERY = 1000;

export interface FindBarOptions {
  finder: TextFinder;
  /** The selected text of the page and its start. */
  selection(): { text: string; from: TextPlace } | null;
  /** Whether only a part of the file is held, and so searched. */
  inPart(): boolean;
  /** The bar came or went. */
  toggled(): void;
  /** The bar was closed at a match: it is selected in the text, which has the keyboard now. */
  left(match: TextMatch): void;
}

export class FindBar {
  private readonly bar = document.createElement('div');
  private readonly field = document.createElement('input');
  private readonly count = document.createElement('span');

  constructor(
    parent: HTMLElement,
    private readonly platform: string,
    private readonly options: FindBarOptions,
  ) {
    const { bar, field, count } = this;
    bar.className = 'find';
    bar.hidden = true;
    bar.setAttribute('role', 'search');
    field.type = 'text';
    field.placeholder = 'Find';
    field.spellcheck = false;
    field.autocomplete = 'off';
    field.maxLength = MAX_QUERY;
    field.setAttribute('aria-label', 'Find');
    count.className = 'count';
    count.setAttribute('role', 'status');
    const mac = platform === 'darwin';
    bar.append(
      field,
      count,
      this.button('↑', `Previous match (Shift+Enter, ${mac ? '⇧⌘G' : 'Shift+F3'})`, () => this.step('previous')),
      this.button('↓', `Next match (Enter, ${mac ? '⌘G' : 'F3'})`, () => this.step('next')),
      this.button('×', 'Close (Esc)', () => this.close()),
    );
    parent.append(bar);

    field.addEventListener('input', () => options.finder.type(field.value));
    field.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' || event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
      event.preventDefault();
      this.step(event.shiftKey ? 'previous' : 'next');
    });
    document.addEventListener('keydown', (event) => this.key(event));
  }

  /** The height of the page's top that the bar covers. */
  get height(): number {
    return this.bar.offsetHeight;
  }

  get isOpen(): boolean {
    return !this.bar.hidden;
  }

  /**
   * Gives the field the keyboard. It starts from the text selected on one line, else from the last
   * search, whose matches are marked without moving the view; a step then goes to one.
   */
  open(to?: 'next' | 'previous'): void {
    let selected = this.options.selection();
    if (selected && (selected.text === '' || selected.text.length > MAX_QUERY || selected.text.includes('\n'))) selected = null;
    const wasOpen = this.isOpen;
    this.bar.hidden = false;
    if (!wasOpen) this.options.toggled();
    if (selected || !wasOpen) this.field.value = this.options.finder.open(this.field.value, selected, to);
    this.field.focus();
    this.field.select();
  }

  /** Says the count again; the tooltip has all of it where a narrow pane cuts it. */
  update(): void {
    const status = this.options.finder.status(this.options.inPart());
    if (this.count.textContent !== status) this.count.textContent = this.count.title = status;
  }

  private close(): void {
    this.field.blur();
    this.bar.hidden = true;
    const match = this.options.finder.close();
    this.options.toggled();
    if (match) this.options.left(match);
  }

  private step(to: 'next' | 'previous'): void {
    if (this.isOpen) this.options.finder.step(to);
    else this.open(to);
  }

  private key(event: KeyboardEvent): void {
    if (event.isComposing) return;
    const pressed = (entry: { mac: string; other: string }): boolean => matchesAccelerator(event, acceleratorFor(entry, this.platform));
    if (pressed(FIND_ACCELERATORS.find)) this.open();
    else if (pressed(FIND_ACCELERATORS.next)) this.step('next');
    else if (pressed(FIND_ACCELERATORS.previous)) this.step('previous');
    else if (event.key === 'Escape' && this.isOpen) this.close();
    else return;
    event.preventDefault();
  }

  private button(text: string, title: string, act: () => void): HTMLButtonElement {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = text;
    button.title = title;
    button.setAttribute('aria-label', title);
    button.addEventListener('click', (event) => {
      act();
      // After a click of the mouse the keys go on in the field.
      if (event.detail > 0 && this.isOpen) this.field.focus();
    });
    return button;
  }
}
