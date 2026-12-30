// What main tells the viewer's diff page (`page.ts`), when it starts and at `?info`. Types only:
// main and the page share them.
import type { TextLook } from '../viewer-page/page-data';

/** What the page follows: the number of the diff it should show, and the terminal's look. */
export interface DiffInfo {
  /** Grows with every new diff in the same page. */
  revision: number;
  look: TextLook;
}
