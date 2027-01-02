// The window commands the app menu sends to the renderer, and their keyboard shortcuts per OS
// (the design doc's table), with the key matcher (`commandFor`). Shared by main (`menu.ts` builds
// the menu from it, `viewer-protocol.ts` matches a viewer frame's keys) and the renderer
// (`shortcuts.ts` lets these keys through xterm.js to the menu). No Electron or DOM here.
//
// Accelerators use Electron's syntax. macOS uses ⌘; Windows and Linux use Ctrl+Shift, Ctrl+Tab and
// Alt+N, because programs in the terminal need Ctrl+<letter> (like VS Code and Windows Terminal).

/** The command channel: main → renderer, one `AppCommand` per menu click. */
export const COMMAND_CHANNEL = 'mindal:command';

export type CommandName =
  | 'session.new'
  | 'session.close'
  | 'session.reopen'
  | 'workspace.new'
  | 'session.next'
  | 'session.previous'
  | 'session.number'
  | 'session.nextAttention'
  | 'session.split'
  | 'pane.next'
  | 'pane.previous'
  | 'view.zoomIn'
  | 'view.zoomOut'
  | 'view.zoomReset'
  | 'settings.open'
  | 'claude.search';

/** A menu command; `number` (1–9) is the session's position in the selected workspace. */
export interface AppCommand {
  command: CommandName;
  number?: number;
}

export interface Shortcut extends AppCommand {
  /** The menu item's label. */
  label: string;
  /** Accelerator on macOS. */
  mac: string;
  /** Accelerator on Windows and Linux. */
  other: string;
  /** More keys the window takes for the command (the menu shows only the first), per OS. */
  alternates?: { mac: readonly string[]; other: readonly string[] };
  /**
   * Off macOS the keys are the app's only while the window shows a split (as VS Code's split
   * terminal keys); otherwise the program in the terminal gets them (Alt+Left/Right are word
   * jumps in readline, zsh and fish).
   */
  splitOnly?: boolean;
}

export const SHORTCUTS: readonly Shortcut[] = [
  { command: 'session.new', label: 'New Session', mac: 'Cmd+T', other: 'Ctrl+Shift+T' },
  { command: 'workspace.new', label: 'New Workspace…', mac: 'Cmd+Shift+N', other: 'Ctrl+Shift+N' },
  { command: 'session.close', label: 'Close Session', mac: 'Cmd+W', other: 'Ctrl+Shift+W' },
  // The browsers' and VS Code's reopen key; off macOS Ctrl+Shift+T is New Session, so Alt is added.
  { command: 'session.reopen', label: 'Reopen Closed Session', mac: 'Cmd+Shift+T', other: 'Ctrl+Alt+Shift+T' },
  { command: 'session.next', label: 'Next Session', mac: 'Cmd+Shift+]', other: 'Ctrl+Tab' },
  { command: 'session.previous', label: 'Previous Session', mac: 'Cmd+Shift+[', other: 'Ctrl+Shift+Tab' },
  { command: 'session.nextAttention', label: 'Next Blocked or Done Session', mac: 'Cmd+J', other: 'Ctrl+Shift+J' },
  ...[1, 2, 3, 4, 5, 6, 7, 8, 9].map(
    (n): Shortcut => ({ command: 'session.number', number: n, label: `Session ${n}`, mac: `Cmd+${n}`, other: `Alt+${n}` }),
  ),
  // The terminals' text size (not the sidebar's or the session bar's). Off macOS these take
  // Ctrl+=, Ctrl+- (readline's undo) and Ctrl+0 from the programs, as the specification asks.
  // Like VS Code, Zoom In takes Shift+= ("+") and the keypad's + too, Zoom Out the keypad's -.
  {
    command: 'view.zoomIn',
    label: 'Zoom In',
    mac: 'Cmd+=',
    other: 'Ctrl+=',
    alternates: { mac: ['Cmd+Shift+=', 'Cmd+numadd'], other: ['Ctrl+Shift+=', 'Ctrl+numadd'] },
  },
  { command: 'view.zoomOut', label: 'Zoom Out', mac: 'Cmd+-', other: 'Ctrl+-', alternates: { mac: ['Cmd+numsub'], other: ['Ctrl+numsub'] } },
  { command: 'view.zoomReset', label: 'Actual Size', mac: 'Cmd+0', other: 'Ctrl+0' },
  // Splits, with VS Code's split terminal keys: a new pane right of the selected session, and
  // the focus moved to the next / previous pane (wrapping around).
  { command: 'session.split', label: 'Split Session', mac: 'Cmd+\\', other: 'Ctrl+Shift+5' },
  { command: 'pane.next', label: 'Focus Next Pane', mac: 'Alt+Cmd+Right', other: 'Alt+Right', splitOnly: true },
  { command: 'pane.previous', label: 'Focus Previous Pane', mac: 'Alt+Cmd+Left', other: 'Alt+Left', splitOnly: true },
  // The settings window, with VS Code's keys: off macOS Ctrl+, is taken from the programs, as
  // VS Code takes it. The menu item opens the window itself (`menu.ts`); the main window's page
  // runs the key as `app.openSettings`.
  { command: 'settings.open', label: 'Settings…', mac: 'Cmd+,', other: 'Ctrl+,' },
  // The search in Claude conversations, with the keys of VS Code's Find in Files.
  { command: 'claude.search', label: 'Search Claude Conversations…', mac: 'Cmd+Shift+F', other: 'Ctrl+Shift+F' },
];

/** Copy and paste (menu roles acting on the terminal's selection and the clipboard). */
export const COPY_ACCELERATOR = { mac: 'Cmd+C', other: 'Ctrl+Shift+C' } as const;
export const PASTE_ACCELERATOR = { mac: 'Cmd+V', other: 'Ctrl+Shift+V' } as const;
/** Reloading the window and its developer tools (Ctrl+R and Ctrl+I belong to the programs elsewhere). */
export const RELOAD_ACCELERATOR = { mac: 'Cmd+R', other: 'Ctrl+Shift+R' } as const;
export const DEVTOOLS_ACCELERATOR = { mac: 'Alt+Cmd+I', other: 'Ctrl+Shift+I' } as const;
/** Quitting the app (Ctrl+Q belongs to the programs on Windows and Linux, like Ctrl+W and Ctrl+M). */
export const QUIT_ACCELERATOR = { mac: 'Cmd+Q', other: 'Ctrl+Shift+Q' } as const;

/**
 * The keys of the search in the viewer's text page. They are no app shortcuts: in a terminal they
 * belong to the program.
 */
export const FIND_ACCELERATORS = {
  find: { mac: 'Cmd+F', other: 'Ctrl+F' },
  next: { mac: 'Cmd+G', other: 'F3' },
  previous: { mac: 'Shift+Cmd+G', other: 'Shift+F3' },
} as const;

/** The accelerator of `entry` on `platform` (a Node `process.platform` value). */
export function acceleratorFor(entry: { mac: string; other: string }, platform: string): string {
  return platform === 'darwin' ? entry.mac : entry.other;
}

/** Every key of a shortcut on `platform`: its accelerator (the menu's), then its alternates. */
export function shortcutAccelerators(shortcut: Shortcut, platform: string): string[] {
  const alternates = shortcut.alternates === undefined ? [] : platform === 'darwin' ? shortcut.alternates.mac : shortcut.alternates.other;
  return [acceleratorFor(shortcut, platform), ...alternates];
}

/**
 * Whether a shortcut's keys are the app's on `platform`: always, but for a `splitOnly` one off
 * macOS, which is the app's only while the window shows a split (`splitShown`).
 */
export function shortcutTaken(shortcut: Shortcut, platform: string, splitShown: boolean): boolean {
  return platform === 'darwin' || shortcut.splitOnly !== true || splitShown;
}

/**
 * Every app accelerator on `platform`: the shortcuts (alternates too), copy, paste, reload,
 * developer tools and quit. Without a split shown (`splitShown` false) the `splitOnly` keys are
 * left out off macOS; with it true, every key the menu may carry is listed.
 */
export function appAccelerators(platform: string, splitShown: boolean): string[] {
  return [
    ...SHORTCUTS.filter((shortcut) => shortcutTaken(shortcut, platform, splitShown)).flatMap((shortcut) => shortcutAccelerators(shortcut, platform)),
    ...[COPY_ACCELERATOR, PASTE_ACCELERATOR, RELOAD_ACCELERATOR, DEVTOOLS_ACCELERATOR, QUIT_ACCELERATOR].map((entry) => acceleratorFor(entry, platform)),
  ];
}

/** Checks a value received over IPC. */
export function isAppCommand(value: unknown): value is AppCommand {
  if (!value || typeof value !== 'object') return false;
  const { command, number } = value as Record<string, unknown>;
  if (!SHORTCUTS.some((s) => s.command === command)) return false;
  if (command === 'session.number') return typeof number === 'number' && Number.isInteger(number) && number >= 1 && number <= 9;
  return number === undefined;
}

/** The parts of a `KeyboardEvent` the matcher reads. */
export interface KeyLike {
  key: string;
  code: string;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  metaKey: boolean;
}

interface ParsedAccelerator {
  ctrl: boolean;
  shift: boolean;
  alt: boolean;
  meta: boolean;
  /** `KeyboardEvent.code` of the key (physical key, so Shift+] still matches `BracketRight`). */
  code: string;
  /** For a letter or `,`: the lowercase character, matched against the layout's character (`key`). */
  char?: string;
}

const NAMED_CODES: Record<string, string> = {
  '[': 'BracketLeft',
  ']': 'BracketRight',
  '=': 'Equal',
  '-': 'Minus',
  // Electron's names of the keypad's + and -.
  numadd: 'NumpadAdd',
  numsub: 'NumpadSubtract',
  '\\': 'Backslash',
  Left: 'ArrowLeft',
  Right: 'ArrowRight',
  Tab: 'Tab',
  Enter: 'Enter',
  Space: 'Space',
};

/**
 * Parses an Electron accelerator such as `Ctrl+Shift+T`, `Cmd+Shift+]`, `Alt+1`, `Cmd+=`, `Ctrl+-`,
 * `Cmd+,`, `Cmd+numadd`, `Cmd+\`, `Alt+Right` or `F2`.
 */
export function parseAccelerator(accelerator: string): ParsedAccelerator {
  const parts = accelerator.split('+');
  const key = parts.pop() ?? '';
  const mods = new Set(parts.map((p) => p.toLowerCase()));
  let code: string;
  let char: string | undefined;
  if (/^[A-Z]$/i.test(key)) {
    code = `Key${key.toUpperCase()}`;
    char = key.toLowerCase();
  } else if (key === ',') {
    code = 'Comma';
    char = key;
  } else if (/^[0-9]$/.test(key)) code = `Digit${key}`;
  else if (/^F([1-9]|1[0-9]|2[0-4])$/.test(key)) code = key;
  else code = NAMED_CODES[key] ?? key;
  return {
    ctrl: mods.has('ctrl') || mods.has('control'),
    shift: mods.has('shift'),
    alt: mods.has('alt') || mods.has('option'),
    meta: mods.has('cmd') || mods.has('command') || mods.has('super') || mods.has('meta'),
    code,
    ...(char === undefined ? {} : { char }),
  };
}

/**
 * Whether the event's key is the accelerator's key. A letter or `,` matches the character the
 * layout gives (AZERTY's Cmd+Z is on the `KeyW` key and its `,` on `KeyM`; Dvorak's `Comma` key
 * gives `w`, so that Cmd+key is Cmd+W only), and the physical key only when the layout gives a
 * letter of another script (a Cyrillic layout gives U+0446 on the `KeyW` key, so that Cmd+key is
 * Cmd+W). Digits, brackets, `=`, `-`, `\`, the arrows, the keypad's + and - and Tab match the
 * physical key (Shift changes their character).
 */
function matchesKey(event: KeyLike, a: ParsedAccelerator): boolean {
  if (a.char === undefined) return event.code === a.code;
  const key = event.key.toLowerCase();
  if (key === a.char) return true;
  return /^\p{L}$/u.test(key) && !/^[a-z]$/.test(key) && event.code === a.code;
}

/** True when the event is exactly this accelerator (same modifiers, same key). */
export function matchesAccelerator(event: KeyLike, accelerator: string): boolean {
  const a = parseAccelerator(accelerator);
  return (
    matchesKey(event, a) &&
    event.ctrlKey === a.ctrl &&
    event.shiftKey === a.shift &&
    event.altKey === a.alt &&
    event.metaKey === a.meta
  );
}

/**
 * The menu command of a key (the design doc's shortcut table), or null. Off macOS the pane keys
 * (Alt+Left/Right) are commands only while the window shows a split (`splitShown`).
 */
export function commandFor(event: KeyLike, platform: string, splitShown = false): AppCommand | null {
  const shortcut = SHORTCUTS.find(
    (s) => shortcutTaken(s, platform, splitShown) && shortcutAccelerators(s, platform).some((accelerator) => matchesAccelerator(event, accelerator)),
  );
  if (!shortcut) return null;
  return shortcut.number === undefined ? { command: shortcut.command } : { command: shortcut.command, number: shortcut.number };
}
