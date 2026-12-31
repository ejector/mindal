// A file of the diff in one line, as its header and the list of files show it: its path, what
// happened to it, and how many lines were added and removed. DOM.
import { fileMarks, type DiffFile } from './diff-files';

/** An element with a class; every text on the page goes in as a text node. */
export function element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, ...content: (Node | string)[]): HTMLElementTagNameMap[K] {
  const made = document.createElement(tag);
  made.className = className;
  made.append(...content);
  return made;
}

/** `+340 −57`, without a part that is zero. */
export function counts(added: number, removed: number): HTMLElement {
  const parts = element('span', 'counts');
  if (added > 0) parts.append(element('span', 'added', `+${added.toLocaleString('en-US')}`));
  if (removed > 0) parts.append(element('span', 'removed', `−${removed.toLocaleString('en-US')}`));
  return parts;
}

/**
 * The path, its marks and its counts. In a narrow pane the old path goes first, then the folder: each
 * is cut, and left out whole when only a few letters of it would stay. The tooltip has all of it.
 */
export function fileLine(file: DiffFile): Node[] {
  const { path, oldPath, added, removed } = file;
  const slash = path.lastIndexOf('/') + 1;
  let name = element('span', 'path', element('span', 'folder', path.slice(0, slash)), element('span', 'name', path.slice(slash)));
  if (oldPath !== null) name = element('span', 'path', element('span', 'folder', `${oldPath} `), element('span', 'new', element('span', 'arrow', '→ '), name));
  const marks = fileMarks(file);
  name.title = [oldPath === null ? path : `${oldPath} → ${path}`, ...marks].join('\n');
  return [name, ...marks.map((mark) => element('span', 'mark', mark)), counts(added, removed)];
}
