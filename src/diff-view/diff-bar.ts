// The bar at the diff page's top: the files with the diff's counts, the steps between the changes,
// one or two columns, wrapping and the search. In a narrow pane its texts shorten (`page.ts`). DOM.
import { counts, element } from './file-line';

export interface DiffBarActions {
  files(): void;
  step(by: 1 | -1): void;
  columns(): void;
  wrap(): void;
  find(): void;
}

export class DiffBar {
  private readonly bar = element('header', 'controls');
  private readonly files: HTMLButtonElement;
  private readonly at = element('span', 'at');
  private readonly previous: HTMLButtonElement;
  private readonly next: HTMLButtonElement;
  private readonly columns: HTMLButtonElement;
  private readonly wrap: HTMLButtonElement;
  private readonly find: HTMLButtonElement;

  constructor(parent: HTMLElement, platform: string, actions: DiffBarActions) {
    this.files = button('show-files', '', actions.files);
    this.files.setAttribute('aria-haspopup', 'listbox');
    this.files.setAttribute('aria-expanded', 'false');
    this.at.setAttribute('role', 'status');
    this.previous = button('step', 'Previous change ([)', () => actions.step(-1), '↑');
    this.next = button('step', 'Next change (])', () => actions.step(1), '↓');
    this.columns = button('columns', 'Two columns, the old file and the new one (S)', actions.columns, element('span', 'long', 'Two columns'), element('span', 'short', '2 col'));
    this.wrap = button('wrap', 'Wrap long lines (W)', actions.wrap, 'Wrap');
    this.find = button('open-find', `Find (${platform === 'darwin' ? '⌘F' : 'Ctrl+F'})`, actions.find, 'Find');
    this.bar.append(this.files, element('span', 'steps', this.previous, this.at, this.next), element('span', 'options', this.columns, this.wrap, this.find));
    parent.prepend(this.bar);
  }

  /** Whether an element is the files button, whose click closes the open list. */
  isFilesButton(target: Node): boolean {
    return this.files.contains(target);
  }

  showFiles(count: number, added: number, removed: number): void {
    const number = count.toLocaleString('en-US');
    const word = count === 1 ? 'file' : 'files';
    this.files.replaceChildren(number, element('span', 'long', ` ${word}`), counts(added, removed), element('span', 'unfold', '▾'));
    this.files.title = `${number} ${word}, lines added: ${added.toLocaleString('en-US')}, removed: ${removed.toLocaleString('en-US')} (F)`;
  }

  showListOpen(open: boolean): void {
    this.files.setAttribute('aria-expanded', String(open));
  }

  /** `3 of 41`; before the first change how many there are. */
  showChange(number: number, count: number, steps: { previous: boolean; next: boolean }): void {
    const all = count.toLocaleString('en-US');
    const text = count === 0 ? 'No changes' : number === 0 ? `${all} ${count === 1 ? 'change' : 'changes'}` : `${number.toLocaleString('en-US')} of ${all}`;
    if (this.at.textContent !== text) this.at.textContent = this.at.title = text;
    this.previous.disabled = !steps.previous;
    this.next.disabled = !steps.next;
  }

  showChoices(twoColumns: boolean, wrapping: boolean): void {
    this.columns.setAttribute('aria-pressed', String(twoColumns));
    this.wrap.setAttribute('aria-pressed', String(wrapping));
  }

  /** The search's field stands in the bar while the search is open. */
  showFind(find: HTMLElement): void {
    this.bar.append(find);
    this.bar.classList.add('finding');
  }

  hideFind(find: HTMLElement): void {
    find.remove();
    this.bar.classList.remove('finding');
  }
}

function button(className: string, title: string, act: () => void, ...content: (Node | string)[]): HTMLButtonElement {
  const made = element('button', className, ...content);
  made.type = 'button';
  made.title = title;
  if (title !== '') made.setAttribute('aria-label', title);
  made.addEventListener('click', act);
  return made;
}
