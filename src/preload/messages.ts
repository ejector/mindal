// The messages between main and the window (IPC): channel names and payload shapes. Shared by
// main (`src/main/ipc.ts`, `src/main/bridge.ts`), the preload and the renderer (types only).
import type { ClaudeSearchUpdate, ErrorPayload, Session, SessionId, SettingsProblem, SettingsState, Workspace } from '../core/types';

/** Renderer → main request (`ipcRenderer.invoke`): `(method, params)` → `InvokeReply`. */
export const INVOKE_CHANNEL = 'mindal:invoke';
/** Main → renderer: one Model event (`EventMessage`). */
export const EVENT_CHANNEL = 'mindal:event';
/** Main → renderer: an `OutputMessage`. */
export const OUTPUT_CHANNEL = 'mindal:output';
/** Renderer → main (`ipcRenderer.send`): `(session, chars)` of output the terminal has parsed. */
export const ACK_CHANNEL = 'mindal:ack';

/**
 * Main → renderer: a `SelectMessage` (`mindal session select`): the window unfolds the sessions
 * above the session and selects it.
 */
export const SELECT_CHANNEL = 'mindal:select';

/** The session `SELECT_CHANNEL` asks the window to select. */
export interface SelectMessage {
  session: SessionId;
  /**
   * Main has just shown the hidden or minimized window (`showInactive`), which moved the page's
   * focus to its first button: the terminal takes the keyboard back.
   */
  shown: boolean;
}

/**
 * Main → renderer (Windows): a `BadgeMessage`. The page draws the badge and returns it as a PNG
 * data URL (`app.badgeImage`), which main shows as the taskbar button's overlay icon.
 */
export const BADGE_CHANNEL = 'mindal:badge';

/** The badge `BADGE_CHANNEL` asks the page to draw: the count and its text (`9+` above 9). */
export interface BadgeMessage {
  count: number;
  text: string;
}

/** What the window sends for Enter (`session.input`): in a locked session it unlocks it and is not sent. */
export const UNLOCK_KEY = '\r';

/**
 * Focus reports (`ESC[I`, `ESC[O`, mode 1004): the terminal sends them, the user does not type
 * them. A locked session still gets them, and they do not flash the lock line.
 */
export const FOCUS_REPORTS: readonly string[] = ['\x1b[I', '\x1b[O'];

/** A reply to `invoke`: errors travel as data, so their code survives IPC. */
export type InvokeReply = { result: unknown } | { error: ErrorPayload };

/**
 * Output of an attached session: chunks `firstSeq`..`lastSeq` joined, or `resync` (output was
 * dropped: fetch a new snapshot).
 */
export type OutputMessage =
  | { kind: 'data'; session: SessionId; data: string; firstSeq: number; lastSeq: number }
  | { kind: 'resync'; session: SessionId };

/** `session.snapshot`: the serialized terminal and the number of the last output chunk it contains. */
export interface SnapshotResult {
  data: string;
  seq: number;
  cols: number;
  rows: number;
}

/**
 * `app.state`: everything the sidebar shows, in order, the app's notice to show (or null) and the
 * app settings in use (`settings.changed` brings their changes).
 */
export interface WindowState {
  workspaces: Workspace[];
  sessions: Session[];
  notice: string | null;
  settings: SettingsState;
}

/** `app.settings`: what the settings window shows. */
export interface SettingsPageState {
  /** The settings file (`<dataDir>/settings.yaml`). */
  path: string;
  /** The settings in use and the file's problems (as `settings.changed` carries them). */
  state: SettingsState;
  /** The same problems, each with the setting it is about. */
  problems: SettingsProblem[];
  /** The theme files `terminal.theme` can name (`themes/<name>.json`), besides `dark` and `light`. */
  themes: string[];
}

/** The title bar's height in CSS pixels: the page's bar and `titleBarOverlay.height` (one source). */
export const TITLE_BAR_HEIGHT = 35;

/**
 * The title bar's background, the sidebar's (`--sidebar-bg` in `src/renderer/styles.css`): the
 * page's bar and `titleBarOverlay.color` (one source).
 */
export const TITLE_BAR_COLOR = '#252526';

/** macOS: the traffic lights' distance from the window's left edge (`trafficLightPosition.x`). */
export const TRAFFIC_LIGHT_X = 12;

/**
 * macOS: the width of the bar's gap for the traffic lights (`--traffic-light-gap` in
 * `src/renderer/styles.css`): their x, the three lights (52 px) and 14 px after them. The page's
 * gap and the lights' position come from here, so they cannot drift.
 */
export const TRAFFIC_LIGHT_GAP = TRAFFIC_LIGHT_X + 52 + 14;

/**
 * The app menu as the page draws it (`app.menu`, Windows and Linux): built in main from the
 * installed menu (`pageMenu()` in `src/main/menu.ts`), so the two cannot drift.
 */
export type PageMenu = PageMenuTop[];

/** A top-level menu: `File`, `Edit`… */
export interface PageMenuTop {
  label: string;
  items: PageMenuItem[];
}

/**
 * An item of a top-level menu. `id` is the installed item's own id, or a path id
 * `"<top>/<index>"` (indexes into the installed menu) for an item without one; `app.runMenuItem`
 * takes it. `accelerator` is in Electron's text (`Ctrl+Shift+T`), or null. A disabled item
 * (`enabled: false`) is drawn greyed out and does not run.
 */
export type PageMenuItem =
  | { kind: 'item'; id: string; label: string; accelerator: string | null; enabled: boolean }
  | { kind: 'separator' }
  /** A context menu's submenu (one level: its items are items and separators). */
  | { kind: 'submenu'; label: string; enabled: boolean; items: PageMenuLeaf[] };

/** An item of a submenu: an item or a separator (a submenu holds no submenu). */
export type PageMenuLeaf = Exclude<PageMenuItem, { kind: 'submenu' }>;

/**
 * The renderer's command-line switch that carries the terminal theme's background when the window
 * is made (`--mindal-terminal-bg=#rrggbb`): the page paints it before `app.state` answers.
 */
export const TERMINAL_BG_SWITCH = '--mindal-terminal-bg=';

/** The background a `TERMINAL_BG_SWITCH` in `argv` names (`#rrggbb`), or null. */
export function terminalBackgroundArg(argv: readonly string[]): string | null {
  const value = argv.find((arg) => arg.startsWith(TERMINAL_BG_SWITCH))?.slice(TERMINAL_BG_SWITCH.length);
  return value !== undefined && /^#[0-9a-f]{6}$/i.test(value) ? value : null;
}

/**
 * Main → renderer: a `WindowStateMessage` when the window enters or leaves full screen, or gains
 * or loses the focus.
 */
export const WINDOW_STATE_CHANNEL = 'mindal:window-state';

/** The window's state the title bar and the seen rule follow (`app.windowState`, `WINDOW_STATE_CHANNEL`). */
export interface WindowStateMessage {
  /** macOS hides the traffic lights in full screen: the bar drops its left gap. */
  fullScreen: boolean;
  /**
   * Whether the window has the focus (`BrowserWindow.isFocused()`). While a viewer's frame has the
   * keyboard focus, the page's own `focus` event does not come when the window comes back to the
   * front: the page re-checks what the user sees on this message.
   */
  focused: boolean;
  /**
   * Whether a viewer's frame (or a frame nested in it) has the keyboard focus: a frame that is the
   * page's active element without it takes it back (`KeyboardHold`). Only main can tell.
   */
  viewerFocused: boolean;
}

/**
 * Main → renderer: a `ViewerMessage` about a session's viewer frame (`mindal view open`), which
 * the page cannot see itself across the frame's origin.
 */
export const VIEWER_CHANNEL = 'mindal:viewer';

/**
 * - `{session, url}`: a local `target="_blank"` link or `window.open` in the viewer's page to one
 *   of its own `mindal-view:` URLs: the viewer shows that page.
 * - `{session, failed: {url, error}}`: the viewer's page could not be loaded (nothing listens at
 *   a URL, a server refuses to be framed): the viewer shows Mindal's error panel until its next load.
 * - `{session, focused: true}`: a mouse press gave the viewer's frame the keyboard focus, or a
 *   key came to it while another session is selected (its page's script took the focus). A press
 *   in a viewer's frame sends the page no `mousedown`, and when the focus goes from one viewer's
 *   frame straight into another's no `blur` either: the page selects the viewer's pane, or takes
 *   the keyboard back from a hidden one.
 */
export type ViewerMessage =
  | { session: SessionId; url: string }
  | { session: SessionId; failed: { url: string; error: string } }
  | { session: SessionId; focused: true };

/** Main → renderer: a `ClaudeSearchMessage`, results of the search `app.searchClaude` started. */
export const CLAUDE_SEARCH_CHANNEL = 'mindal:claude-search';

/** How far the search with the number `search` is, or that it could not be done. */
export type ClaudeSearchMessage = ({ search: number } & ClaudeSearchUpdate) | { search: number; failed: true };

const VIEWER_FRAME_PREFIX = 'mindal-viewer:';

/**
 * A viewer frame's `name`: its session's ID (no secret: `session list` shows it). Main reads it
 * once, at the frame's first navigation, before any page runs in it (`ViewerFrameSessions`); a
 * page's own script may rename its frame later, which main ignores.
 */
export function viewerFrameName(session: SessionId): string {
  return `${VIEWER_FRAME_PREFIX}${session}`;
}

/**
 * What the window posts to a page of Mindal's own in a viewer's frame (a text page): the search's key
 * was pressed in the viewer's strip; its pane is about to be hidden; its pane is shown again, which
 * the page cannot tell reliably itself. Nothing secret: the frame's origin has no name to post to.
 */
export type ViewerPageMessage = 'find' | 'hidden' | 'shown';

/** The session a viewer frame's name names (`viewerFrameName`), or null for any other name. */
export function sessionOfFrameName(name: string): SessionId | null {
  return name.startsWith(VIEWER_FRAME_PREFIX) && name.length > VIEWER_FRAME_PREFIX.length ? name.slice(VIEWER_FRAME_PREFIX.length) : null;
}

/** A `ViewerMessage` from untrusted data (IPC), or null when it is not one. */
export function viewerMessage(value: unknown): ViewerMessage | null {
  if (!value || typeof value !== 'object') return null;
  const message = value as Record<string, unknown>;
  if (typeof message.session !== 'string') return null;
  if (message.focused === true) return { session: message.session, focused: true };
  if (typeof message.url === 'string') return { session: message.session, url: message.url };
  const failed = message.failed as Record<string, unknown> | null | undefined;
  if (failed && typeof failed === 'object' && typeof failed.url === 'string' && typeof failed.error === 'string') {
    return { session: message.session, failed: { url: failed.url, error: failed.error } };
  }
  return null;
}
