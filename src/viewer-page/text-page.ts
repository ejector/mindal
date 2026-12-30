// The script of the viewer's text page: it runs in the viewer's sandboxed frame, in an origin and a
// process of its own, and reads the opened file from the page's own URL. It asks every 500 ms
// whether the file or the terminal's look changed.
import type { TextLook, TextPageStart } from './page-data';
import { RowView } from './row-view';
import { TextFile, type FileInfo, type TextRequests } from './text-file';
import { highlight, MAX_HIGHLIGHT_BYTES, PacedWork, type HighlightedText } from './text-highlight';
import { languageOf } from './text-names';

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
  covered: () => note.offsetHeight,
});

const note = document.createElement('footer');
note.hidden = true;
document.body.append(note);

/** Whether the page has gone to the line it was opened at. */
let arrived = start.line === null;
/** The number of the rows' line 0, from 1. */
let firstNumber = 1;

const file: TextFile = new TextFile({
  requests,
  // A log opens as any other text for now: following it is the feature's next task.
  log: false,
  line: start.line,
  changed: (change) => {
    // The view measures it with every change it draws.
    note.hidden = !file.missing;
    if (file.missing) note.textContent = file.rows.length === 0 ? 'File not found' : 'File not found: this is the text last read';
    if (change.kind === 'replaced') {
      const first = file.numberOf(0) ?? firstNumber;
      view.replace(file.rows, firstNumber - first);
      firstNumber = first;
      // Highlighted files are small and held from their start.
      colours.request();
    } else if (change.kind === 'grown') {
      view.grown(change.dropped);
      colours.request();
    } else view.refresh();
    // Text that came into an empty file is appended; `state` follows once all of it is in.
    if (!arrived && change.kind !== 'grown' && file.rows.length > 0) goToStart();
  },
});

function goToStart(): void {
  arrived = true;
  const found = file.findLine(start.line!);
  // Past the end: the last line, with nothing marked.
  if (found) view.goTo({ line: found.line, column: found.exact && start.column !== null ? start.column - 1 : null }, found.exact);
}

const colours = new PacedWork(() => {
  const { rows } = file;
  const language = rows.length === 0 || rows.byteLength > MAX_HIGHLIGHT_BYTES ? null : languageOf(start.name, rows.text(0));
  const text = language === null ? null : highlight(rows.all(), language);
  if (!text && !highlighted) return;
  highlighted = text && { text, firstLine: rows.firstLine };
  view.refresh();
});

// The page is at its own place at every load.
history.scrollRestoration = 'manual';
applyLook(start.look);
void file.poll();
const timer = setInterval(() => {
  if (file.closed) clearInterval(timer);
  else void file.poll();
}, POLL_MS);
