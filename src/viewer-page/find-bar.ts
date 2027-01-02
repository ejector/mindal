// The search field of the viewer's pages: what is typed, the count of matches, the steps and its keys
// (`findControls`, which the diff page has too), and the text page's bar with it at the page's top
// right. The keys that work wherever a page has the keyboard are matched here too.
import { FIND_ACCELERATORS, acceleratorFor, matchesAccelerator } from '../preload/commands';
import type { TextFinder } from './text-finder';
import type { TextMatch } from './text-search';
import type { TextPlace } from './text-rows';

/** The longest text the field takes, from a paste or a selection too. */
const MAX_QUERY = 1000;

export type FindKey = keyof typeof FIND_ACCELERATORS;

/** Which key of the search an event is; null for any other. */
export function findKey(event: KeyboardEvent, platform: string): FindKey | null {
  const keys = Object.keys(FIND_ACCELERATORS) as FindKey[];
  return keys.find((key) => matchesAccelerator(event, acceleratorFor(FIND_ACCELERATORS[key], platform))) ?? null;
}

export interface FindControls {
  readonly element: HTMLElement;
  readonly field: HTMLInputElement;
  /** Says the count; the tooltip has all of it where a narrow pane cuts it. */
  say(count: string): void;
}

/** The field with its count and buttons. */
export function findControls(platform: string, actions: { type(text: string): void; step(to: 'next' | 'previous'): void; close(): void }): FindControls {
  const element = document.createElement('div');
  const field = document.createElement('input');
  const count = document.createElement('span');
  element.className = 'find';
  element.setAttribute('role', 'search');
  field.type = 'text';
  field.placeholder = 'Find';
  field.spellcheck = false;
  field.autocomplete = 'off';
  field.maxLength = MAX_QUERY;
  field.setAttribute('aria-label', 'Find');
  count.className = 'count';
  count.setAttribute('role', 'status');
  const button = (text: string, title: string, act: () => void): HTMLButtonElement => {
    const made = document.createElement('button');
    made.type = 'button';
    made.textContent = text;
    made.title = title;
    made.setAttribute('aria-label', title);
    made.addEventListener('click', (event) => {
      act();
      // After a click of the mouse the keys go on in the field.
      if (event.detail > 0 && element.isConnected && !element.hidden) field.focus();
    });
    return made;
  };
  const mac = platform === 'darwin';
  element.append(
    field,
    count,
    button('↑', `Previous match (Shift+Enter, ${mac ? '⇧⌘G' : 'Shift+F3'})`, () => actions.step('previous')),
    button('↓', `Next match (Enter, ${mac ? '⌘G' : 'F3'})`, () => actions.step('next')),
    button('×', 'Close (Esc)', () => actions.close()),
  );
  field.addEventListener('input', () => actions.type(field.value));
  field.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
    event.preventDefault();
    actions.step(event.shiftKey ? 'previous' : 'next');
  });
  return {
    element,
    field,
    say: (text) => {
      if (count.textContent !== text) count.textContent = count.title = text;
    },
  };
}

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
  private readonly controls: FindControls;
  private readonly bar: HTMLElement;
  private readonly field: HTMLInputElement;

  constructor(
    parent: HTMLElement,
    private readonly platform: string,
    private readonly options: FindBarOptions,
  ) {
    this.controls = findControls(platform, {
      type: (text) => options.finder.type(text),
      step: (to) => this.step(to),
      close: () => this.close(),
    });
    this.bar = this.controls.element;
    this.field = this.controls.field;
    this.bar.hidden = true;
    parent.append(this.bar);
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

  /** Says the count again. */
  update(): void {
    this.controls.say(this.options.finder.status(this.options.inPart()));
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
    const pressed = findKey(event, this.platform);
    if (pressed === 'find') this.open();
    else if (pressed) this.step(pressed);
    else if (event.key === 'Escape' && this.isOpen) this.close();
    else return;
    event.preventDefault();
  }
}
