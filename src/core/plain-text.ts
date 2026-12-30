// The text of what a terminal was given, without a terminal: for a session whose process cannot be
// started or is gone, so that its history can still be read. Only for what Mindal saved and wrote
// itself (`history/<id>.snap`, notices): lines, colours and skipped columns, no program's drawing.

/** OSC, CSI (its last parameter and its final character are kept) and other escape sequences. */
const SEQUENCES = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[(?:[\d:;<=>?]*?)(\d*)[ -/]*([@-~])|\x1b[ -/]*[0-~]/g;

/** The text, without spaces at the ends of lines and empty lines at the end; only its last `lines` lines when given. */
export function plainText(output: string, lines?: number): string {
  // A saved history skips empty cells (`CSI n C`) instead of printing spaces.
  const text = output.replace(SEQUENCES, (_all, count?: string, final?: string) => (final === 'C' ? ' '.repeat(Number(count) || 1) : ''));
  const rows = text.split(/\r*\n/).map((row) => row.replace(/\r/g, '').trimEnd());
  while (rows.at(-1) === '') rows.pop();
  return (lines === undefined ? rows : lines > 0 ? rows.slice(-lines) : []).join('\n');
}
