// The list of the diff's files under the bar: a click or Enter goes to a file. DOM.
import type { DiffFile } from './diff-files';
import { element, fileLine } from './file-line';

export interface FileListOptions {
  /** A file was chosen, by its index. */
  chosen(file: number): void;
  /** The list came or went. */
  toggled(open: boolean): void;
}

export class FileList {
  private readonly list = element('div', 'files');
  private active = 0;

  constructor(
    parent: HTMLElement,
    private readonly options: FileListOptions,
  ) {
    const { list } = this;
    list.id = 'files';
    list.hidden = true;
    list.tabIndex = -1;
    list.setAttribute('role', 'listbox');
    list.setAttribute('aria-label', 'Files');
    list.addEventListener('click', (event) => {
      const row = (event.target as Element).closest('.row');
      if (row) this.choose([...list.children].indexOf(row));
    });
    parent.append(list);
  }

  get isOpen(): boolean {
    return !this.list.hidden;
  }

  /** Opens the list, which takes the keyboard, at a file. */
  open(files: readonly DiffFile[], at: number): void {
    this.list.hidden = false;
    this.show(files, at);
    this.list.focus({ preventScroll: true });
    this.options.toggled(true);
  }

  /** Lists other files in the open list, with the chosen place at the same file where it still is. */
  replace(before: readonly DiffFile[], files: readonly DiffFile[]): void {
    if (this.isOpen) this.show(files, Math.max(0, files.findIndex(({ id }) => id === before[this.active]?.id)));
  }

  close(): void {
    if (!this.isOpen) return;
    this.list.hidden = true;
    this.list.replaceChildren();
    this.options.toggled(false);
  }

  /** Whether the list took the key. */
  key({ key, altKey, ctrlKey, metaKey, shiftKey }: KeyboardEvent): boolean {
    if (!this.isOpen || altKey || ctrlKey || metaKey || shiftKey) return false;
    const last = this.list.children.length - 1;
    if (key === 'Enter') this.choose(this.active);
    else if (key === 'ArrowDown') this.activate(Math.min(last, this.active + 1));
    else if (key === 'ArrowUp') this.activate(Math.max(0, this.active - 1));
    else if (key === 'Home') this.activate(0);
    else if (key === 'End') this.activate(last);
    else return false;
    return true;
  }

  private show(files: readonly DiffFile[], at: number): void {
    this.list.replaceChildren(
      ...files.map((file, index) => {
        const row = element('div', 'row', ...fileLine(file));
        row.id = `file-${index}`;
        row.setAttribute('role', 'option');
        return row;
      }),
    );
    this.activate(at);
  }

  private activate(index: number): void {
    this.list.querySelector('[aria-selected="true"]')?.removeAttribute('aria-selected');
    const row = this.list.children[index];
    if (!row) return;
    this.active = index;
    row.setAttribute('aria-selected', 'true');
    row.scrollIntoView({ block: 'nearest' });
    this.list.setAttribute('aria-activedescendant', row.id);
  }

  private choose(file: number): void {
    this.close();
    this.options.chosen(file);
  }
}
