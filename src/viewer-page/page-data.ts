// What main writes into the viewer's text page (`src/core/viewer-text.ts`) and the page reads.
// Types only: main and the page share them.

/** The terminal's look for the page: the theme's colours and the font. */
export interface TextLook {
  scheme: 'light' | 'dark';
  /** Colours (`#rrggbb`) by name; the page's CSS uses each as `--<name>`. */
  colors: Record<string, string>;
  /** A CSS font list, as the user wrote it in the settings: only ever set through the DOM. */
  fontFamily: string;
  /** In CSS pixels. */
  fontSize: number;
}

/** The page's start data: the JSON in its element `#start`. */
export interface TextPageStart {
  /** The file's base name. */
  name: string;
  /** The position it is opened at, from 1; null without one. */
  line: number | null;
  column: number | null;
  look: TextLook;
}
