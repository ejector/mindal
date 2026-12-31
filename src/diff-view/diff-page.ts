// The script of the viewer's diff page: it runs in the viewer's sandboxed frame, in an origin and a
// process of its own, and asks the page's own URL for the diff. `@pierre/diffs` draws it, only the
// rows in view. Every 500 ms the page asks whether there is another diff or the terminal's look
// changed; it takes a new diff in place, with the reader's place and choices kept.
import { CodeView, registerCustomCSSVariableTheme, type CodeViewDiffItem, type CodeViewOptions, type CodeViewScrollTarget, type SearchPanelView, type SearchSession } from '@pierre/diffs';
import { matchesAccelerator } from '../preload/commands';
import { findControls, findKey } from '../viewer-page/find-bar';
import { rowHeightOf } from '../viewer-page/row-geometry';
import type { TextLook } from '../viewer-page/page-data';
import { ChangeSteps, DIFF_START, diffEnd, nearestLine, placeBelowTop, placeWithoutFile, startOf, type Change, type LinePlace } from './changes';
import { DiffBar } from './diff-bar';
import { diffFiles, type DiffFile } from './diff-files';
import { DiffSelection } from './diff-selection';
import { element, fileLine } from './file-line';
import { FileList } from './file-list';
import type { DiffInfo } from './page-data';

/** How often the page asks whether something changed. */
const POLL_MS = 500;

/** How many lines above a change stay in view when a step goes to it. */
const LINES_ABOVE = 3;

/** The space between two files, and below the last one. */
const FILE_GAP = 10;

/** The library's theme whose colours are CSS variables: `page.ts` sets them from the terminal's. */
const THEME = 'mindal';
registerCustomCSSVariableTheme(THEME, {});

/** The page's look inside the library's shadow roots, where the page's own CSS does not reach. */
const SHADOW_CSS = `
:host { color-scheme: inherit; font-family: inherit; }
pre, code, [data-diffs-header], [data-separator] { font-family: inherit; font-variant-ligatures: none; }
[data-separator] { height: 1lh; }
[data-overflow=wrap] [data-separator-wrapper] { min-width: 0; max-width: calc(100cqi - 100%); }
[data-overflow=wrap][data-diff-type=split] [data-separator-wrapper] { max-width: calc(50cqi - 100%); }
[data-line] ~ [data-no-newline] { padding-inline-start: 2ch; }
[data-line] ~ [data-no-newline]::before { content: none; }
[data-column-number], [data-separator] { cursor: default; }
[data-line] { cursor: text; }
[data-no-newline] { user-select: none; }
[data-deletions] [data-content] { user-select: var(--select-old); }
[data-additions] [data-content] { user-select: var(--select-new); }
[data-selected-line] { --diffs-computed-selected-line-bg: var(--diffs-computed-diff-line-bg); }
[data-column-number][data-selected-line] { box-shadow: inset 3px 0 var(--yellow); color: var(--foreground); }
::selection { background: var(--selection); }
`;

type Item = CodeViewDiffItem<undefined>;

const platform = navigator.platform.startsWith('Mac') ? 'darwin' : 'other';
const root = document.getElementById('diff')!;

let text = '';
let files: DiffFile[] = [];
/** The files' ids. */
const collapsed = new Set<string>();
let twoColumns = false;
let wrapping = false;
/** Grows with every change of an item: the library draws an item again when its number is another one. */
let version = 0;
const steps = new ChangeSteps();

// -------------------------------------------------------------------------------------------
// The look: the terminal's colours and font

let look = '';
let lineHeight = 0;
let headerHeight = 0;

function applyLook(next: TextLook): void {
  const key = JSON.stringify(next);
  if (key === look) return;
  look = key;
  const { style } = document.documentElement;
  style.colorScheme = next.scheme;
  for (const [name, value] of Object.entries(next.colors)) style.setProperty(`--${name}`, value);
  document.body.style.fontFamily = next.fontFamily;
  document.body.style.fontSize = `${next.fontSize}px`;
  const height = rowHeightOf(next.fontSize);
  if (height === lineHeight && style.getPropertyValue('--diffs-font-size') === `${next.fontSize}px`) return;
  lineHeight = height;
  headerHeight = Math.round(height * 1.6);
  style.setProperty('--diffs-font-size', `${next.fontSize}px`);
  style.setProperty('--diffs-line-height', `${lineHeight}px`);
  style.setProperty('--header-height', `${headerHeight}px`);
  applyOptions();
}

// -------------------------------------------------------------------------------------------
// The text

function options(): CodeViewOptions<undefined, undefined> {
  return {
    theme: THEME,
    // Shiki's JavaScript engine and jsdiff: the page's policy runs no WebAssembly, and the bundle has none.
    preferredHighlighter: 'shiki-js',
    parseDiffOptions: { preferredDiffLib: 'jsdiff' },
    diffStyle: twoColumns ? 'split' : 'unified',
    overflow: wrapping ? 'wrap' : 'scroll',
    diffIndicators: 'classic',
    hunkSeparators: 'metadata',
    stickyHeaders: true,
    unsafeCSS: SHADOW_CSS,
    // Else a click soon after the wheel would land on no line.
    pointerEventsOnScroll: true,
    onPostRender: () => selection.drawn(),
    layout: { paddingTop: 0, paddingBottom: FILE_GAP, gap: FILE_GAP },
    itemMetrics: { lineHeight, diffHeaderHeight: headerHeight, hunkSeparatorHeight: lineHeight },
    renderCustomHeader: (_diff, { item }) => header(item.id),
    searchOptions: { disableShortcuts: true, renderSearchPanel: searchPanel },
    // A step of the search went into a collapsed file.
    onItemCollapsedChange: (_before, after) => {
      collapsed.delete(after.id);
      // The library gave the item a number of its own: the page's next one has to be another.
      version = Math.max(version, after.version ?? 0);
      collapsedChanged();
    },
  };
}

const view = new CodeView<undefined, undefined>();

/**
 * What the library's search has no public call for: to close without going back to where the search
 * began, to mark the matches without going to one (`select`), and to go to the current one. The E2E
 * sees when a new version of the library changes them.
 */
interface LibrarySearch {
  closeInPlace(): void;
  revealCurrentMatch(): void;
  readonly state: { pendingNavigation?: 'jump' | 'select' | 'reveal'; readonly current?: object };
}
const { search } = view as unknown as { search: LibrarySearch };

const selection: DiffSelection = new DiffSelection(root, view, { headerHeight: () => headerHeight, lineHeight: () => lineHeight, focus: focusText });

/** Where to scroll once the page has a size: the library ignores a scroll while its session is hidden. */
let wanted: CodeViewScrollTarget | null = null;
let awaitsFrame = false;

function scrollWhenShown(target: CodeViewScrollTarget): void {
  if (root.clientHeight > 0) {
    view.scrollTo(target);
    return;
  }
  wanted = target;
  if (!awaitsFrame) requestAnimationFrame(scrollInFrame);
  awaitsFrame = true;
}

/**
 * A hidden page draws no frames: the next one comes when the session is shown. A `ResizeObserver`
 * would not tell, as it compares the sizes of drawn frames, which are the same before and after.
 */
function scrollInFrame(): void {
  awaitsFrame = false;
  const target = wanted;
  wanted = null;
  if (!target) return;
  scrollWhenShown(target);
  if (wanted) return;
  movedByPage = true;
  // The library may have drawn in this frame already, at another place.
  view.render(true);
}

/** Has the library lay the text out by the page's choices and font; it keeps the line at the view's top. */
function applyOptions(): void {
  movedByPage = true;
  view.setOptions(options());
}

function itemOf({ id, diff }: DiffFile): Item {
  return { id, type: 'diff', fileDiff: diff, collapsed: collapsed.has(id), version };
}

function header(id: string): HTMLElement {
  const file = files.find((candidate) => candidate.id === id)!;
  const line = element('div', 'file', ...fileLine(file));
  const folds = file.diff.hunks.length > 0;
  line.prepend(element('span', 'fold', !folds ? '' : collapsed.has(id) ? '▸' : '▾'));
  if (folds) {
    line.setAttribute('role', 'button');
    line.setAttribute('aria-expanded', String(!collapsed.has(id)));
    line.addEventListener('click', () => toggleFile(file));
  }
  return line;
}

function toggleFile(file: DiffFile): void {
  if (!collapsed.delete(file.id)) collapsed.add(file.id);
  movedByPage = true;
  // Its header may be the one that sticks at the top: the file's start is above the view then.
  const above = view.getTopForItem(file.id)! < view.getScrollTop();
  version++;
  view.updateItem(itemOf(file));
  if (above) view.scrollTo({ type: 'item', id: file.id, align: 'start' });
  collapsedChanged();
}

function collapsedChanged(): void {
  steps.show(files, collapsed);
  showChange();
}

/** Where the view goes when the reader's file is gone: to a file's start, behind the last file, or to the diff's start. */
function targetWithoutFile({ file, line }: LinePlace): CodeViewScrollTarget {
  if (file === 0 && line === 0) return { type: 'position', position: 0 };
  // By the file and not as the diff's end, which another diff may move before the session is shown.
  const { id } = files[file]!;
  return line === 0 ? { type: 'item', id, align: 'start' } : { type: 'item', id, align: 'end', offset: FILE_GAP };
}

/** Shows a diff, the first one or another one in its place. */
function show(next: string): void {
  if (next === text) return;
  const taken = diffFiles(next);
  const before = files;
  // The library keeps its line while the session is hidden, but has no place once the reader's file
  // was gone with none after it: where the page has yet to go is the reader's place then.
  const postponed = wanted?.type === 'item' || wanted?.type === 'position' ? wanted : null;
  const anchor = postponed ?? view.captureScrollAnchor();
  wanted = null;
  files = taken;
  const ids = new Set(files.map(({ id }) => id));
  for (const id of collapsed) if (!ids.has(id)) collapsed.delete(id);
  movedByPage = true;
  version++;
  selection.show(files);
  view.setItems(files.map(itemOf));
  // The library keeps the view at its line or, when the file is gone, at the next one that is left.
  // For the page to find are a line that the file no longer has, and the place when no file is next.
  const file = anchor.type === 'line' ? files.find(({ id }) => id === anchor.id) : undefined;
  if (anchor.type === 'line' && file && !collapsed.has(file.id)) {
    const side = anchor.side ?? 'additions';
    const near = nearestLine(file, side, anchor.lineNumber);
    if (near && (near.line !== anchor.lineNumber || near.side !== side)) {
      scrollWhenShown({ type: 'line', id: file.id, lineNumber: near.line, side: near.side, align: 'start', offset: anchor.viewportOffset - headerHeight });
    }
  }
  if (anchor.type !== 'position' && !ids.has(anchor.id)) {
    const gone = before.findIndex(({ id }) => id === anchor.id);
    if (postponed || !before.slice(gone).some(({ id }) => ids.has(id))) scrollWhenShown(targetWithoutFile(placeWithoutFile(before, gone, files)));
  } else if (postponed) scrollWhenShown(postponed);
  const sum = (count: (file: DiffFile) => number): number => files.reduce((total, each) => total + count(each), 0);
  bar.showFiles(files.length, sum(({ added }) => added), sum(({ removed }) => removed));
  list.replace(before, files);
  markChange(null);
  steps.show(files, collapsed);
  // At the diff's top the reader stays at its top, whatever file comes first now.
  if (anchor.type === 'position' && anchor.position === 0 && files[0]?.id !== before[0]?.id) steps.moved(DIFF_START);
  showChange();
  text = next;
}

/** Shows a diff or, when that fails, says so in its place: the one before would stand under the new title. */
function showOrSay(next: string): void {
  const { classList } = document.body;
  const failed = classList.contains('failed');
  classList.remove('failed');
  try {
    show(next);
    // What is hidden loses the keyboard.
    if (failed && document.hasFocus()) focusText();
  } catch (error) {
    console.error(error);
    // Whatever diff comes next is shown, also the one before.
    text = '';
    document.getElementById('failure')!.textContent = `This diff could not be shown: ${error instanceof Error ? error.message : String(error)}`;
    classList.add('failed');
  }
}

// -------------------------------------------------------------------------------------------
// The changes, and where the reader is

/** Whether the page itself moved the view last: the reader's place is known then and not read from the view. */
let movedByPage = false;
for (const input of ['wheel', 'pointerdown', 'keydown', 'input']) {
  document.addEventListener(input, () => (movedByPage = false), { capture: true, passive: true });
}

/** The place in the diff that is `below` the bottom of the stuck file name. */
function placeAt(below: number): LinePlace {
  const top = view.getScrollTop();
  if (top <= 0) return DIFF_START;
  const anchor = view.getScrollAnchor(top + below);
  if (!anchor) return diffEnd(files);
  const file = files.findIndex(({ id }) => id === anchor.id);
  return anchor.type === 'item' ? { file, side: 'additions', line: 0 } : { file, side: anchor.side ?? 'additions', line: anchor.lineNumber };
}

/** The place that counts as the reader's: the diff's ends at the view's ends, else some lines below the top. */
function readerPlace(): LinePlace {
  const height = view.getHeight();
  const furthest = view.getItemTopOffset() + view.getScrollHeight() + FILE_GAP - height;
  return placeAt(LINES_ABOVE * lineHeight + placeBelowTop(view.getScrollTop(), furthest, height));
}

let scrolled = false;
view.subscribeToScroll(() => {
  if (scrolled) return;
  scrolled = true;
  // The library draws in the frame; the place is read from what it drew.
  requestAnimationFrame(() => setTimeout(() => {
    scrolled = false;
    if (movedByPage) return;
    readerAt(readerPlace());
  }));
});

/** The reader is at a place that no step led to. */
function readerAt(place: LinePlace): void {
  steps.moved(place);
  markChange(null);
  showChange();
}

/** The page took the reader to a place that no step led to. */
function wentTo(place: LinePlace): void {
  movedByPage = true;
  readerAt(place);
}

/** Scrolls a file back to its left edge; one that is not drawn has no other place. */
function toLeftEdge({ id }: DiffFile): void {
  const drawn = view.getRenderedItems().find((item) => item.id === id);
  drawn?.instance.setCodeScrollLeft(0);
}

function step(by: 1 | -1): void {
  const change = steps.step(by);
  if (!change) return;
  const { file, side, line } = startOf(change);
  movedByPage = true;
  toLeftEdge(files[file]!);
  view.scrollTo({ type: 'line', id: files[file]!.id, lineNumber: line, side, align: 'start', offset: LINES_ABOVE * lineHeight });
  markChange(change);
  showChange();
}

/** Marks the lines of the change that a step went to. */
function markChange(change: Change | null): void {
  if (!change) {
    view.clearSelectedLines();
    return;
  }
  const { file, oldLine, removed, newLine, added } = change;
  const first = startOf(change);
  const end = added > 0 ? newLine + added - 1 : oldLine + removed - 1;
  view.setSelectedLines({ id: files[file]!.id, range: { start: first.line, side: first.side, end, endSide: added > 0 ? 'additions' : 'deletions' } });
}

function showChange(): void {
  bar.showChange(steps.number, steps.count, { previous: steps.next(-1) !== null, next: steps.next(1) !== null });
}

// -------------------------------------------------------------------------------------------
// The bar, the list of files and the search

/** Gives the text the keyboard: the keys scroll it. */
function focusText(): void {
  root.focus({ preventScroll: true });
}

const andFocusText = (act: () => void) => () => {
  act();
  focusText();
};

function toggleColumns(): void {
  twoColumns = !twoColumns;
  selection.setColumns(twoColumns);
  choicesChanged();
}

function toggleWrapping(): void {
  wrapping = !wrapping;
  choicesChanged();
}

function choicesChanged(): void {
  applyOptions();
  bar.showChoices(twoColumns, wrapping);
}

function toggleList(): void {
  if (list.isOpen) {
    list.close();
    focusText();
  } else list.open(files, Math.min(placeAt(0).file, files.length - 1));
}

const bar: DiffBar = new DiffBar(document.body, platform, {
  files: toggleList,
  step: (by) => andFocusText(() => step(by))(),
  columns: andFocusText(toggleColumns),
  wrap: andFocusText(toggleWrapping),
  find: () => openSearch(),
});

const list: FileList = new FileList(document.body, {
  chosen: (index) => {
    const file = files[index]!;
    if (collapsed.has(file.id)) toggleFile(file);
    toLeftEdge(file);
    view.scrollTo({ type: 'item', id: file.id, align: 'start' });
    wentTo({ file: index, side: 'additions', line: 0 });
    focusText();
  },
  toggled: (open) => bar.showListOpen(open),
});
document.addEventListener(
  'pointerdown',
  ({ target }) => {
    if (target instanceof Element && !target.closest('#files') && !bar.isFilesButton(target)) list.close();
  },
  true,
);

/** The text searched for last: the field starts with it when nothing is selected. */
let query = '';
/** Whether the search began with a text selected in the diff, which is its first match. */
let fromSelection = false;
/** Whether the matches are only marked: the current one, the first from the view's top on, was not gone to. */
let onlyMarked = false;

/** Gives the search's field the keyboard, and takes a step when `to` says so. */
function openSearch(to?: 'next' | 'previous'): void {
  list.close();
  const wasOpen = view.isSearchOpen();
  view.openSearch({ mode: 'find', scope: 'all' });
  if (!wasOpen && !fromSelection) {
    // The last text's matches are marked and the view stays. Without that the library goes to the
    // first one from the view's top on, which is the step to the next.
    if (!to) {
      search.state.pendingNavigation = 'select';
      onlyMarked = true;
    }
    if (to === 'next') return;
  }
  if (to) stepMatch(to);
}

function stepMatch(to: 'next' | 'previous'): void {
  const toCurrent = onlyMarked && search.state.current !== undefined;
  onlyMarked = false;
  if (toCurrent && to === 'next') {
    search.revealCurrentMatch();
    return;
  }
  // The one before is meant, though the library has not gone to the current one yet.
  if (toCurrent) search.state.pendingNavigation = undefined;
  view.navigateSearch(to);
}

/** Closes the search; the view stays at the match, and the text has the keyboard. */
function closeSearch(): void {
  search.closeInPlace();
  focusText();
}

/** The library's search with the field of the viewer's pages, which stands in the bar. */
function searchPanel(session: SearchSession): SearchPanelView {
  const { element: controls, field, say } = findControls(platform, {
    type: (typed) => {
      onlyMarked = false;
      session.setState({ text: (query = typed) });
    },
    step: stepMatch,
    close: closeSearch,
  });
  const selected = session.getSnapshot().text;
  fromSelection = selected !== '';
  onlyMarked = false;
  query = selected || query;
  field.value = query;
  session.setState({ text: query });
  bar.showFind(controls);
  session.panelRef(controls);
  return {
    // The library asks for something to put over the text; the field is in the bar.
    element: element('span', ''),
    update: ({ text: searched, matchCount, currentMatchIndex, searching }) => {
      const count = matchCount.toLocaleString('en-US');
      if (searched === '' || (matchCount === 0 && searching)) say('');
      else if (matchCount === 0) say('No matches');
      else if (currentMatchIndex === undefined) say(`${count} ${matchCount === 1 ? 'match' : 'matches'}`);
      else say(`${(currentMatchIndex + 1).toLocaleString('en-US')} of ${count}`);
    },
    focus: () => {
      field.focus();
      field.select();
    },
    cleanup: () => bar.hideFind(controls),
  };
}

// The keyboard was in the viewer's strip: the window sends the search's key on. The message says nothing else.
window.addEventListener('message', (event) => {
  if (event.source === window.parent) openSearch();
});

// -------------------------------------------------------------------------------------------
// The keys

/** Whether a bracket was pressed: the character, or its place on a layout that has another one there. */
function isBracket(event: KeyboardEvent, bracket: '[' | ']'): boolean {
  return (event.key === bracket && !event.metaKey) || matchesAccelerator(event, bracket);
}

/** Does what a key says; false for a key that is not the page's. */
function takeKey(event: KeyboardEvent): boolean {
  const { key, altKey, ctrlKey, metaKey, shiftKey, repeat } = event;
  const find = findKey(event, platform);
  if (find) {
    if (find === 'find') openSearch();
    else if (view.isSearchOpen()) stepMatch(find);
    else openSearch(find);
    return true;
  }
  if (key === 'Escape') {
    if (list.isOpen) toggleList();
    else if (view.isSearchOpen()) closeSearch();
    else return false;
    return true;
  }
  // In the search's field the keys are the field's.
  if (event.composedPath()[0] instanceof HTMLInputElement) return false;
  if (list.key(event)) return true;
  if (isBracket(event, ']')) step(1);
  else if (isBracket(event, '[')) step(-1);
  else if (matchesAccelerator(event, 'F')) repeat || toggleList();
  else if (matchesAccelerator(event, 'S')) repeat || toggleColumns();
  else if (matchesAccelerator(event, 'W')) repeat || toggleWrapping();
  else {
    // The library holds a long diff in a part of its height: the element's ends are not the diff's.
    const mac = platform === 'darwin' && metaKey && !ctrlKey;
    if (altKey || shiftKey) return false;
    if (mac ? key === 'ArrowUp' : key === 'Home' && !metaKey) goToEnd('start');
    else if (mac ? key === 'ArrowDown' : key === 'End' && !metaKey) goToEnd('end');
    else return false;
  }
  return true;
}

function goToEnd(end: 'start' | 'end'): void {
  const top = end === 'start';
  view.scrollTo({ type: 'position', position: top ? 0 : Infinity });
  wentTo(top ? DIFF_START : diffEnd(files));
}

document.addEventListener(
  'keydown',
  (event) => {
    if (event.isComposing || !takeKey(event)) return;
    event.preventDefault();
    event.stopPropagation();
  },
  true,
);

// A button of the page has the keyboard only for its click. The frame never takes it from the window.
window.addEventListener('focus', () => {
  if (document.activeElement === document.body) focusText();
});

// -------------------------------------------------------------------------------------------
// The start, and what follows

/** The diff that the page shows; null before the first. */
let revision: number | null = null;

async function follow(info: DiffInfo): Promise<void> {
  applyLook(info.look);
  if (info.revision === revision) return;
  const response = await fetch('?diff', { cache: 'no-store' });
  if (!response.ok) return;
  const next = await response.text();
  // One try for each run of the command: the same text would fail again.
  revision = info.revision;
  showOrSay(next);
}

let asking = false;

async function poll(): Promise<void> {
  if (asking) return;
  asking = true;
  try {
    const response = await fetch('?info', { cache: 'no-store' });
    // The viewer is closed.
    if (response.status === 404) clearInterval(timer);
    else if (response.ok) await follow((await response.json()) as DiffInfo);
  } catch (error) {
    // The next poll asks again.
    console.error(error);
  } finally {
    asking = false;
  }
}

const start = JSON.parse(document.getElementById('start')!.textContent!) as DiffInfo;
applyLook(start.look);
bar.showChoices(twoColumns, wrapping);
view.setup(root);
if (document.hasFocus()) focusText();
// A poll asks again for what did not come.
follow(start).catch(console.error);
const timer = setInterval(() => void poll(), POLL_MS);
