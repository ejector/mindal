// A program's terminal queries (device attributes, cursor position, modes, colours) are answered
// once by the process that holds the session (`mindal-host`), whether or not the window shows it.
// The window's xterm.js, which gets the same output, must stay silent.
// No Node APIs and no xterm imports: the renderer imports this module.

/** The part of an xterm.js parser this module uses. */
export interface QueryParser {
  registerCsiHandler(
    id: { prefix?: string; intermediates?: string; final: string },
    callback: (params: (number | number[])[]) => boolean,
  ): unknown;
  registerDcsHandler(
    id: { prefix?: string; intermediates?: string; final: string },
    callback: (data: string, params: (number | number[])[]) => boolean,
  ): unknown;
  registerOscHandler(ident: number, callback: (data: string) => boolean): unknown;
}

/** The CSI queries xterm.js answers. */
const CSI_QUERIES = [
  { final: 'c' }, // DA1
  { prefix: '>', final: 'c' }, // DA2
  { final: 'n' }, // DSR: status, cursor position
  { prefix: '?', final: 'n' }, // DEC DSR: cursor position
  { intermediates: '$', final: 'p' }, // DECRQM, ANSI modes
  { prefix: '?', intermediates: '$', final: 'p' }, // DECRQM, DEC modes
];

/** The DCS queries xterm.js answers. */
const DCS_QUERIES = [{ intermediates: '$', final: 'q' }]; // DECRQSS

/** Whether an OSC 4/10/11/12 sequence queries a colour (a `?` spec). */
function isColorQuery(ident: number, data: string): boolean {
  const slots = data.split(';');
  if (ident === 4) return slots.some((spec, i) => i % 2 === 1 && spec === '?');
  return slots.slice(0, 3 - (ident - 10)).includes('?');
}

/**
 * The window: its xterm.js answers no query (see above). A colour sequence that queries
 * is dropped whole, so a set in the same sequence (`OSC 10;?;#000000`, rare) does not change the
 * window's colours; other colour sets still do.
 */
export function swallowQueries(parser: QueryParser): void {
  for (const id of CSI_QUERIES) parser.registerCsiHandler(id, () => true);
  for (const id of DCS_QUERIES) parser.registerDcsHandler(id, () => true);
  for (const ident of [4, 10, 11, 12]) parser.registerOscHandler(ident, (data) => isColorQuery(ident, data));
}
