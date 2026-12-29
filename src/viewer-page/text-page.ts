// The script of the viewer's text page: it runs in the viewer's sandboxed frame, in an origin and a
// process of its own, and reads the opened file from the page's own URL. Drawing comes with the
// feature's third task (docs/plans/2026-12-30-viewer-code.md); nothing opens this page yet.
import { TextFile, type FileInfo, type TextRequests } from './text-file';
import { highlight, MAX_HIGHLIGHT_BYTES, PacedWork, type HighlightedText } from './text-highlight';
import { isLogName, languageOf } from './text-names';
import { TextSearch } from './text-search';

/** How often the page asks whether the file changed. */
const POLL_MS = 500;

/** What main writes into the page (`#start`, JSON). */
interface StartData {
  name: string;
  line: number | null;
  column: number | null;
}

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
    return response ? ((await response.json()) as FileInfo | null) : 'closed';
  },
  bytes: async (from, to) => {
    const response = await ask(`from=${from}&to=${to}`);
    return response && new Uint8Array(await response.arrayBuffer());
  },
  lineAt: async (byte) => ((await (await ask(`lineAt=${byte}`))?.json()) as number | undefined) ?? null,
  offsetOf: async (line) => ((await (await ask(`offsetOf=${line}`))?.json()) as { line: number; offset: number } | undefined) ?? null,
};

const start = JSON.parse(document.getElementById('start')!.textContent!) as StartData;
let highlighted: HighlightedText | null = null;

const file: TextFile = new TextFile({
  requests,
  log: isLogName(start.name),
  line: start.line,
  changed: (change) => {
    if (change.kind === 'state') return;
    void (change.kind === 'replaced' ? search.restart() : search.grown());
    colours.request();
  },
});

const search = new TextSearch({ rows: () => file.rows, changed: () => undefined });

const colours = new PacedWork(() => {
  const { rows } = file;
  const language = rows.length === 0 || rows.byteLength > MAX_HIGHLIGHT_BYTES ? null : languageOf(start.name, rows.text(0));
  highlighted = language === null ? null : highlight(rows.all(), language);
  document.documentElement.dataset.highlighted = String(highlighted !== null);
});

void file.poll();
const timer = setInterval(() => {
  if (file.closed) clearInterval(timer);
  else void file.poll();
}, POLL_MS);
