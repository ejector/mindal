// The script of the viewer's text page: it runs in the viewer's sandboxed frame, in an origin and a
// process of its own, and reads the opened file from the page's own URL. It asks every 500 ms
// whether the file or the terminal's look changed. A log opens at its end and follows it; the line
// at the page's bottom says so and has the buttons for wrapping and the search.
import { matchesAccelerator } from '../preload/commands';
import type { ViewerPageMessage } from '../preload/messages';
import { bottomLine } from './bottom-line';
import { FindBar } from './find-bar';
import type { TextLook, TextPageStart } from './page-data';
import { RowView } from './row-view';
import { TextFile, type FileInfo, type TextRequests } from './text-file';
import { TextFinder } from './text-finder';
import { highlight, MAX_HIGHLIGHT_BYTES, PacedWork, type HighlightedText } from './text-highlight';
import { isLogName, languageOf } from './text-names';

/** How often the page asks whether the file changed. */
const POLL_MS = 500;

/** Asks the page's own URL; null when main has nothing to give (the viewer is closed, the file is gone). */
async function ask(query: string): Promise<Response | null> {
  const response = await fetch(`?${query}`, { cache: 'no-store' });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`${response.status}`);
  return response;
}

const requests: TextRequests = {
  // `null` is a missing file; no answer at all is a closed viewer.
  info: async () => {
    const response = await ask('info');
    if (!response) return 'closed';
    const info = (await response.json()) as (FileInfo & { look: TextLook }) | null;
    if (info) applyLook(info.look);
    return info;
  },
  bytes: async (from, to) => {
    const response = await ask(`from=${from}&to=${to}`);
    return response && new Uint8Array(await response.arrayBuffer());
  },
  lineAt: async (byte) => ((await (await ask(`lineAt=${byte}`))?.json()) as number | undefined) ?? null,
  offsetOf: async (line) => ((await (await ask(`offsetOf=${line}`))?.json()) as { line: number; offset: number } | undefined) ?? null,
};

const start = JSON.parse(document.getElementById('start')!.textContent!) as TextPageStart;

// -------------------------------------------------------------------------------------------
// The look: the terminal's colours and font

let look = '';

function applyLook(next: TextLook): void {
  const key = JSON.stringify(next);
  if (key === look) return;
  look = key;
  const { style } = document.documentElement;
  style.colorScheme = next.scheme;
  for (const [name, value] of Object.entries(next.colors)) style.setProperty(`--${name}`, value);
  view.setFont(next.fontFamily, next.fontSize);
}

// -------------------------------------------------------------------------------------------
// The file and its rows

/** The highlighted text, its first line's index in the rows it was made from. */
let highlighted: { text: HighlightedText; firstLine: number } | null = null;

const view = new RowView(document.body, {
  numberOf: (line) => file.numberOf(line),
  runs: (line, column, text) => {
    if (!highlighted) return [];
    const at = line - highlighted.firstLine;
    return highlighted.text.has(at, column, text) ? highlighted.text.runs(at, column, column + text.length) : [];
  },
  matches: (line, from, to) => finder.matchesIn(line, from, to),
  current: () => finder.current,
  covered: () => ({ top: findBar.height, bottom: footer.offsetHeight }),
  // Until its real end is read, a part's end is not the file's.
  staysAtEnd: () => file.following && file.holdsEnd,
  userScrolled: (to) => {
    finder.moved();
    if (to === 'end') void file.reachedEnd();
    // Down is no wish to stay: the page may still be on its way to the end of a large file.
    else if (to === 'up') file.pause();
  },
});

const finder = new TextFinder({
  rows: () => file.rows,
  origin: () => (file.following && file.holdsEnd ? 'end' : view.top),
  show: (match) => {
    file.pause();
    view.reveal(match);
  },
  changed: () => {
    view.drawMatches();
    findBar.update();
  },
});

const platform = navigator.platform.startsWith('Mac') ? 'darwin' : 'other';
const findBar: FindBar = new FindBar(document.body, platform, {
  finder,
  selection: () => view.selection,
  inPart: () => !file.holdsStart || !file.holdsEnd,
  toggled: () => view.layoutChanged(),
  left: (match) => view.select(match),
});
window.addEventListener('message', (event) => {
  if (event.source !== window.parent) return;
  const message = event.data as ViewerPageMessage;
  // The keyboard was in the viewer's strip: the window sends the key on.
  if (message === 'find') findBar.open();
  else view.setHidden(message === 'hidden');
});

const footer = document.createElement('footer');
footer.className = 'controls';
const says = document.createElement('span');
says.className = 'says';
const toEnd = footerButton('', () => goToEnd());
const wrap = footerButton('Wrap', () => toggleWrap());
wrap.className = 'wrap';
wrap.title = 'Wrap long lines (W)';
wrap.setAttribute('aria-pressed', 'false');
const find = footerButton('Find', () => findBar.open());
find.title = `Find (${platform === 'darwin' ? '⌘F' : 'Ctrl+F'})`;
footer.append(says, toEnd, wrap, find);
document.body.append(footer);

function footerButton(text: string, act: () => void): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = text;
  button.addEventListener('click', () => {
    // The keys go on scrolling the text.
    button.blur();
    act();
  });
  return button;
}

function goToEnd(): void {
  finder.moved();
  void file.goToEnd();
}

function toggleWrap(): void {
  view.setWrapping(!view.wrapping);
  wrap.setAttribute('aria-pressed', String(view.wrapping));
}

const log = isLogName(start.name);

/** Says at the page's bottom what the file does, if there is anything to say. */
function showBottomLine(): void {
  const { missing, following, holdsStart, holdsEnd, pausedAtLimit, newLines, fileSize, rows } = file;
  const line = bottomLine({ log, empty: rows.length === 0, missing, following, holdsStart, holdsEnd, pausedAtLimit, newLines, fileSize });
  const text = line?.text ?? '';
  if (says.textContent !== text) says.textContent = says.title = text;
  toEnd.hidden = !line?.button;
  toEnd.textContent = line?.button ?? '';
}

/** Whether the page has gone to the line it was opened at. */
let arrived = start.line === null;
/** The number and the column of the marked place; null when nothing is marked. */
let marked: { number: number; column: number | null } | null = null;

const file: TextFile = new TextFile({
  requests,
  log,
  line: start.line,
  changed: (change) => {
    showBottomLine();
    placeMark();
    if (change.kind === 'replaced') {
      view.replace(file.rows, change.shift);
      finder.replaced(change.shift);
      // Highlighted files are small and held from their start.
      colours.request();
    } else if (change.kind === 'grown') {
      view.grown(change.dropped);
      finder.grown();
      colours.request();
    } else view.refresh();
    findBar.update();
    // Text that came into an empty file is appended; `state` follows once all of it is in.
    if (!arrived && change.kind !== 'grown' && file.rows.length > 0) goToStart();
  },
});

/** Has the mark at its line, wherever that is in the held part now; none while the numbers are not known. */
function placeMark(): void {
  const found = marked && file.findLine(marked.number);
  view.setMark(found?.exact ? { line: found.line, column: marked!.column } : null);
}

function goToStart(): void {
  arrived = true;
  const found = file.findLine(start.line!);
  // Past the end: the last line, with nothing marked.
  if (!found) return;
  if (found.exact) marked = { number: start.line!, column: start.column === null ? null : start.column - 1 };
  view.goTo({ line: found.line, column: marked?.column ?? null }, found.exact);
}

const colours = new PacedWork(() => {
  const { rows } = file;
  const language = rows.length === 0 || rows.byteLength > MAX_HIGHLIGHT_BYTES ? null : languageOf(start.name, rows.text(0));
  const text = language === null ? null : highlight(rows.all(), language);
  if (!text && !highlighted) return;
  highlighted = text && { text, firstLine: rows.firstLine };
  view.refresh();
});

document.addEventListener('keydown', (event) => {
  const { key, altKey, ctrlKey, metaKey, shiftKey } = event;
  // In the search field the keys are the field's.
  if (event.target instanceof HTMLInputElement) return;
  if (matchesAccelerator(event, 'W')) {
    if (!event.repeat) toggleWrap();
    return;
  }
  // Cmd+Down is a Mac's other End; Shift selects.
  if (altKey || shiftKey || !(key === 'End' ? !metaKey : key === 'ArrowDown' && metaKey && !ctrlKey)) return;
  event.preventDefault();
  goToEnd();
});

// The page is at its own place at every load.
history.scrollRestoration = 'manual';
applyLook(start.look);
void file.poll();
const timer = setInterval(() => {
  if (file.closed) clearInterval(timer);
  else void file.poll();
}, POLL_MS);
