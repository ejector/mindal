// The window's side of the core, without Electron: the IPC layer (`ipc.ts`) feeds it the
// renderer's requests and acks and sends its messages to the window. One bridge per window.
//
// - Requests: the core's dispatch (the same methods as the agent API) plus the window-only
//   methods `app.state`, `app.dismissNotice`, `app.openLink`, `session.snapshot`,
//   `session.resize`, `session.input`, `workspace.new` (folder picker), `app.claudeSessions`
//   (the folder's recent Claude sessions and where each is open), `app.resumeClaude` (switch,
//   or type `claude --resume` / `claude attach` in the background after the session is chosen),
//   `app.newClaude` (type `claude` the same way) and `app.splitSession` (a shell session beside a
//   session, in a split with it). `session.input` honours the agent lock: a locked session drops
//   the user's input (focus reports aside), and Enter unlocks it. `app.state` carries the app's
//   notice (a corrupted state was reset) until the user dismisses it in any window, and the app
//   settings in use. `app.openLink` opens an http(s) or mailto link (a terminal hyperlink) with
//   the system's handler. `app.findPaths` tells which paths printed in a session's terminal exist,
//   `app.openPath` opens a clicked one: in the viewer over the session, else shown in the file
//   manager. For the title bar: `app.menu` (the page's description of the app menu,
//   or null when the page draws none), `app.runMenuItem` (runs one of its items as the native
//   menu does) and `app.windowState` (full screen, the focus). For notifications and the badge:
//   `app.viewState` (the session the window shows and whether the page has the focus) and
//   `app.badgeImage` (the badge the page drew for the Windows overlay icon). The sidebar's
//   context menu is drawn by the page on every OS (no request). The window closes sessions and
//   workspaces through `app.closeSession` / `app.closeWorkspace`, which ask the user first
//   (`confirmClose`): a session with helpers (child sessions) always, whether to close them too;
//   another session when a program runs in it; a workspace always. The agent API's
//   `session.close` / `workspace.close` never ask. The window's closes are recorded as `window`
//   closes (`Model.closeSession(params, 'window')`); `app.reopenSession` brings back the newest
//   of them (`session.reopen` with `by: window`), null when there is none. `app.viewerFrame`
//   gives the URL a session's viewer frame loads (`core.viewerFrameUrl`), `app.reloadViewer`
//   reloads a file viewer's frame that shows its opened file (its file changed), `app.openViewer`
//   opens the page a viewer shows in the default browser (Open in Browser) and `app.splitShown`
//   tells main whether a split is shown (the pane keys of a viewer frame's `before-input-event`).
//   For the settings window: `app.settings` (the file's path, the settings in use, their problems
//   by setting and the theme files), `app.setSetting` (writes one setting as `mindal settings set`
//   does; the core's watcher then sends `settings.changed`), `app.openSettingsFile` (opens
//   `settings.yaml` in the default app, else shows it in its folder) and `app.openSettings`
//   (opens the settings window). For the search in Claude conversations: `app.searchClaude`
//   (starts a search in place of the window's previous one; its results follow as messages with
//   its number, `sendClaudeSearch`) and `app.openClaude` (switches to a found conversation, or
//   resumes it in its own folder and that folder's workspace).
// - Events: every Model event is forwarded as it happens (`settings.changed` too; a new terminal
//   theme first reloads the file viewers' frames in place, `reloadForTheme`).
// - Output: a session's output is sent once the window has attached it (`session.snapshot`).
//   Chunks are numbered; the snapshot carries the number of the last chunk it contains, so the
//   renderer drops what the snapshot already shows and never misses a chunk after it. Output is
//   collected per session and flushed at most every ~16 ms while the window has acknowledged
//   enough of what it was sent; output after a quiet period goes out after ~2 ms instead, so an
//   echo or a program's redraw (a TUI scrolled with the wheel) reaches the window at once and not
//   a random part of a frame later. Output the window cannot keep up with piles up, and past 4 MiB
//   it is dropped and the window gets `resync` (it fetches a new snapshot). The PTY is never
//   throttled.
import { existsSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { basename, isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Core } from '../core/core';
import { ensureSettingsFile, settingsPath, settingsProblems, themeNames, writeSetting } from '../core/settings';
import { isClaudeSessionId } from '../core/claude-id';
import type { Params } from '../core/model';
import { filePosition, nameProblem } from '../core/model';
import {
  MindalError,
  type ClaudeSessionOffer,
  type EventMessage,
  type EventName,
  type Session,
  type SessionId,
  type Workspace,
  type WorkspaceId,
} from '../core/protocol';
import type { HostedSession } from '../core/session-host';
import { MAX_PATH_CANDIDATES, MAX_PATH_LENGTH, type PathKind } from '../core/terminal-links';
import type { TerminalTheme } from '../core/terminal-theme';
import { sameViewerPage, viewerUrlToken } from '../core/viewer';
import { viewerKind } from '../core/viewer-target';
import type { ViewState } from './attention';
import { FolderPaths, workspaceFor } from './claude-workspace';
import {
  closeHelpersQuestion,
  closeSessionQuestion,
  closeWorkspaceQuestion,
  type CloseQuestion,
  type RunningProgram,
} from './lifecycle';
import {
  FOCUS_REPORTS,
  UNLOCK_KEY,
  type ClaudeSearchMessage,
  type OutputMessage,
  type PageMenu,
  type SettingsPageState,
  type SnapshotResult,
  type WindowState,
  type WindowStateMessage,
} from '../preload/messages';
import { isWebUrl, viewerFramesOf, type OpenSessionViewer, type ViewerFrameLike } from './viewer-protocol';

/** Output is flushed to the window at most this often. */
export const OUTPUT_FLUSH_MS = 16;
/**
 * Output after a quiet period (no flush for `OUTPUT_FLUSH_MS`) is flushed this soon: long enough
 * for the PTY reads of one program write to go out together, short enough not to delay a frame.
 */
export const OUTPUT_QUIET_FLUSH_MS = 2;
/** A session's pending output above this many characters is dropped and the window resyncs. */
export const MAX_PENDING_CHARS = 4 * 1024 * 1024;
/** Output sent but not yet acknowledged (parsed by the window's terminal) above which sending pauses. */
export const MAX_UNACKED_CHARS = 1024 * 1024;

export interface BridgeOptions {
  core: Pick<
    Core,
    'model' | 'host' | 'dispatch' | 'runningPrograms' | 'claudeSessions' | 'backgroundClaudeJobs' | 'claudeAttachSessions' | 'typeLine' | 'viewerFrameUrl' | 'viewerPath' | 'findPaths' | 'openPath' | 'dataDir' | 'searchClaude' | 'claudeFolder'
  >;
  /** Model events to the window. */
  sendEvent: (message: EventMessage) => void;
  /** The Model events the window gets (the settings window: `settings.changed`); every event when absent. */
  events?: readonly EventName[];
  /** Output batches and resyncs to the window. */
  sendOutput: (message: OutputMessage) => void;
  /** Results of the window's search in Claude conversations (`app.searchClaude`). Must not throw. */
  sendClaudeSearch?: (message: ClaudeSearchMessage) => void;
  /** The native folder picker: an absolute folder, or null when cancelled. */
  pickFolder: () => Promise<string | null>;
  /** Opens a link with the system's handler (Electron's `shell.openExternal`); checked before. */
  openExternal?: (url: string) => Promise<void> | void;
  /** The app's notice for the window (shared by every window), if any. */
  notice?: AppNotice;
  /** Opens the settings window, or brings it forward (`app.openSettings`). */
  openSettings?: () => void;
  /** Opens a file in its default app (Electron's `shell.openPath`): an error message, or '' when it opened. */
  openPath?: (path: string) => Promise<string> | string;
  /** Shows a file in its folder (Electron's `shell.showItemInFolder`). */
  showItemInFolder?: (path: string) => void;
  /** The app menu as the page draws it, or null when the page draws no menu (macOS). */
  appMenu?: () => PageMenu | null;
  /** Runs the app menu item with a page id; false when there is no such item. */
  runMenuItem?: (id: string) => boolean;
  /** The window's state for the title bar. */
  windowState?: () => WindowStateMessage;
  /**
   * Settles when `app.claudeSessions` may answer (tests only: `MINDAL_TEST_CLAUDE_SESSIONS_GATE`
   * holds the listing back, so the menu's `Loading…` is seen) and `app.openClaude` may look for its
   * conversation (so the search is closed meanwhile). Absent: answers at once.
   */
  claudeSessionsGate?: () => Promise<void>;
  /**
   * Asks the user whether to close a session or workspace: resolves with the index of the chosen
   * button of `question.buttons` (0 is the default, the last one is Cancel). `signal` aborts the
   * question (an agent closed the target meanwhile). Absent: the default button, without asking.
   */
  confirmClose?: (question: CloseQuestion, signal: AbortSignal) => Promise<number>;
  /** What the window shows and whether it has the focus (`app.viewState`), for the notifications. */
  onViewState?: (view: ViewState) => void;
  /** The badge for `count` the page drew (`app.badgeImage`: a PNG data URL), for the Windows overlay icon. */
  badgeImage?: (count: number, image: string) => void;
  /** Whether the window shows a split now (`app.splitShown`): main's key matcher for viewer frames needs it. */
  splitShown?: (shown: boolean) => void;
  /** The window's viewer frames now (the app page's child frames): `app.reloadViewer`, `app.openViewer`. */
  viewerFrames?: () => ViewerFrameHandle[];
  flushMs?: number;
  quietFlushMs?: number;
  maxPendingChars?: number;
  maxUnackedChars?: number;
}

interface Chunk {
  seq: number;
  data: string;
}

/** A session the window has attached: its output is numbered and sent. */
interface Attachment {
  hosted: HostedSession;
  unsubscribe: () => void;
  /** Number of the last chunk received. */
  seq: number;
  pending: Chunk[];
  pendingChars: number;
  unacked: number;
  /** A resync was sent and no new snapshot was taken since. */
  resyncing: boolean;
  /** Rejects the snapshots still being taken (the session closed or the window reloaded). */
  cancels: Set<() => void>;
}

/** A message the window shows until the user dismisses it (e.g. a corrupted state was reset). */
export interface AppNotice {
  text(): string | null;
  dismiss(): void;
}

function requiredNumber(params: Params, key: string): number {
  const value = params?.[key];
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) {
    throw new MindalError('invalid_params', `${key} must be a positive number`);
  }
  return value;
}

/** The longest badge image (`app.badgeImage`) taken: a small icon's PNG data URL. */
const MAX_BADGE_IMAGE_CHARS = 256 * 1024;
/** The pause between Esc and the text when a Windows PowerShell line is cleared. */
const ESC_PAUSE_MS = 50;

/**
 * A gate that opens once the file `path` exists, checked every `intervalMs` (the tests' slow
 * Claude sessions listing, `claudeSessionsGate`). The first call starts the one check that
 * every call waits for, so a gate never runs more than one timer.
 */
export function fileGate(path: string, intervalMs = 50): () => Promise<void> {
  let opened: Promise<void> | null = null;
  return () =>
    (opened ??= new Promise((resolve) => {
      const check = (): void => {
        if (existsSync(path)) resolve();
        else setTimeout(check, intervalMs);
      };
      check();
    }));
}

/** Whether `value` is a path text of a terminal that main looks up. */
function isPathText(value: unknown): value is string {
  return typeof value === 'string' && value !== '' && value.length <= MAX_PATH_LENGTH;
}

/** The link schemes `app.openLink` opens (as VS Code's terminal: web pages and mail). */
const LINK_SCHEMES = new Set(['http:', 'https:', 'mailto:']);

/** Whether `url` is a link the window may open: an http, https or mailto URL. */
export function isOpenableLink(url: string): boolean {
  try {
    return LINK_SCHEMES.has(new URL(url).protocol);
  } catch {
    return false;
  }
}

/** Name of a workspace made from a folder whose name cannot be used at all. */
const FALLBACK_WORKSPACE_NAME = 'folder';

/**
 * The name of a workspace made from a folder: its basename (the path itself for a root), with
 * control characters (line breaks, tabs, escapes) replaced by spaces. Never a name the Model rejects.
 */
export function workspaceNameFor(folder: string): string {
  const name = (basename(folder) || folder).replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').trim();
  if (name === '') return FALLBACK_WORKSPACE_NAME;
  // A folder named like an ID (`s_ab12`) would never resolve by name.
  return nameProblem(name) ? `${name} folder` : name;
}

/** The link schemes Open in Browser (`app.openViewer`) opens: a file by its own address, or a web page. */
const VIEWER_BROWSER_SCHEMES = new Set(['file:', 'http:', 'https:']);

/** One of the window's viewer frames as main sees it (`WebFrameMain`): its URL and session. */
export interface ViewerFrameHandle extends ViewerFrameLike {
  /**
   * Loads the frame's page again, its scroll position kept (`viewer-scroll.ts`); false when it
   * could not.
   */
  reload(): Promise<boolean>;
}

/** The answer of `app.viewerFrame`: the URL the session's viewer frame loads, null without a viewer. */
export interface ViewerFrame {
  url: string | null;
}

/** The answer of `app.closeSession` / `app.closeWorkspace`: false when the user kept it. */
export interface CloseResult {
  closed: boolean;
}

/** The close question on screen: what it is about, and how to take it away. */
interface OpenQuestion {
  /** The session or workspace the question would close. */
  target: SessionId | WorkspaceId;
  abort: AbortController;
}

/** Stops an attachment's output and rejects the snapshots it is still taking. */
function detach(a: Attachment): void {
  a.unsubscribe();
  for (const cancel of [...a.cancels]) cancel();
}

/**
 * Whether Open in Browser may open a local file by its address: a regular file (symbolic links
 * resolved: `path` is the real path) whose name is an HTML file's (`viewerKind`). Never a markdown
 * file (the system opens it in its editor, and a browser shows it as text), a folder (an `.app`
 * bundle), a script or a program, which the system would run.
 */
async function browserPage(path: string): Promise<boolean> {
  if (viewerKind(path) !== 'html') return false;
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

export class WindowBridge {
  private readonly core: BridgeOptions['core'];
  private readonly options: BridgeOptions;
  private readonly attached = new Map<SessionId, Attachment>();
  private readonly unsubscribeModel: () => void;
  private flushTimer: NodeJS.Timeout | null = null;
  /** When output was last sent (`performance.now()`). */
  private lastFlushAt = -Infinity;
  private disposed = false;
  /** The close question this window shows, if any (one at a time). */
  private question: OpenQuestion | null = null;
  /** Ends the window's search in Claude conversations, if one runs. */
  private claudeSearch: AbortController | null = null;
  private readonly folders = new FolderPaths();
  private readonly flushMs: number;
  private readonly quietFlushMs: number;
  private readonly maxPendingChars: number;
  private readonly maxUnackedChars: number;
  /** The terminal theme the window's viewer pages were last drawn in (`reloadForTheme`), as JSON. */
  private theme: string;

  constructor(options: BridgeOptions) {
    this.options = options;
    this.core = options.core;
    this.flushMs = options.flushMs ?? OUTPUT_FLUSH_MS;
    this.quietFlushMs = options.quietFlushMs ?? OUTPUT_QUIET_FLUSH_MS;
    this.maxPendingChars = options.maxPendingChars ?? MAX_PENDING_CHARS;
    this.maxUnackedChars = options.maxUnackedChars ?? MAX_UNACKED_CHARS;
    this.theme = JSON.stringify(this.core.model.getSettings().terminalTheme);
    this.unsubscribeModel = this.core.model.subscribe((message) => this.onModelEvent(message));
  }

  /** A request from the window. Rejects with a `MindalError`. */
  async invoke(method: string, params: Params): Promise<unknown> {
    if (this.disposed) throw new MindalError('internal', 'Mindal is shutting down');
    switch (method) {
      case 'app.state':
        return this.state();
      case 'app.dismissNotice':
        this.options.notice?.dismiss();
        return { ok: true };
      case 'app.openLink':
        return this.openLink(params);
      case 'app.findPaths':
        return this.findPaths(params);
      case 'app.openPath':
        return this.openPath(params);
      case 'app.menu':
        return this.options.appMenu?.() ?? null;
      case 'app.runMenuItem':
        return this.runMenuItem(params);
      case 'app.windowState':
        return this.options.windowState?.() ?? { fullScreen: false, focused: false, viewerFocused: false };
      case 'app.viewState':
        return this.viewState(params);
      case 'app.badgeImage':
        return this.badgeImage(params);
      case 'app.claudeSessions':
        return this.claudeSessions(params);
      case 'app.resumeClaude':
        return this.resumeClaude(params);
      case 'app.newClaude':
        return this.newClaude(params);
      case 'app.searchClaude':
        return this.searchClaude(params);
      case 'app.openClaude':
        return this.openClaude(params);
      case 'app.splitSession':
        return this.splitSession(params);
      case 'session.snapshot':
        return this.snapshot(params);
      case 'session.resize':
        return this.resize(params);
      case 'session.input':
        return this.input(params);
      case 'workspace.new':
        return this.newWorkspace();
      case 'app.closeSession':
        return this.closeSession(params);
      case 'app.closeWorkspace':
        return this.closeWorkspace(params);
      case 'app.reopenSession':
        return this.reopenSession();
      case 'app.viewerFrame':
        return this.viewerFrame(params);
      case 'app.reloadViewer':
        return this.reloadViewer(params);
      case 'app.openViewer':
        return this.openViewer(params);
      case 'app.splitShown':
        return this.splitShown(params);
      case 'app.settings':
        return this.settings();
      case 'app.setSetting':
        return this.setSetting(params);
      case 'app.openSettingsFile':
        return this.openSettingsFile();
      case 'app.openSettings':
        if (!this.options.openSettings) throw new MindalError('internal', 'The settings window cannot be opened here');
        this.options.openSettings();
        return { ok: true };
      default:
        return this.core.dispatch(method, params);
    }
  }

  /**
   * The window parsed `chars` characters of a session's output. The window acknowledges only
   * batches written since its latest snapshot request, and IPC delivers an ack sent before that
   * request ahead of it, so a snapshot can restart the count at 0.
   */
  ack(session: SessionId, chars: number): void {
    const a = this.attached.get(session);
    if (!a || !Number.isFinite(chars) || chars <= 0) return;
    a.unacked = Math.max(0, a.unacked - chars);
    if (a.pending.length > 0) this.scheduleFlush();
  }

  /** The window (re)loaded: it has attached nothing and shows no search. */
  reset(): void {
    this.claudeSearch?.abort();
    for (const a of this.attached.values()) detach(a);
    this.attached.clear();
    this.clearFlushTimer();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.question?.abort.abort();
    this.reset();
    this.unsubscribeModel();
  }

  /** Attached sessions (tests). */
  attachedSessions(): SessionId[] {
    return [...this.attached.keys()];
  }

  private state(): WindowState {
    return {
      workspaces: this.core.model.listWorkspaces(),
      sessions: this.core.model.listSessions(),
      notice: this.options.notice?.text() ?? null,
      settings: this.core.model.getSettings(),
    };
  }

  private hostedSession(session: Session): HostedSession {
    const hosted = this.core.host.get(session.id);
    if (!hosted) throw new MindalError('not_found', `Session ${session.id} has no terminal`);
    return hosted;
  }

  /**
   * The session's terminal serialized, with the number of the last output chunk it contains.
   * Starts sending the session's output to the window.
   */
  private snapshot(params: Params): Promise<SnapshotResult> {
    const session = this.core.model.resolveSession(params);
    const hosted = this.hostedSession(session);
    let a = this.attached.get(session.id);
    if (!a || a.hosted !== hosted) {
      if (a) detach(a);
      const attachment: Attachment = {
        hosted,
        unsubscribe: () => {},
        seq: 0,
        pending: [],
        pendingChars: 0,
        unacked: 0,
        resyncing: false,
        cancels: new Set(),
      };
      attachment.unsubscribe = hosted.onOutput((data) => this.onOutput(attachment, data));
      this.attached.set(session.id, attachment);
      a = attachment;
    }
    // Everything received so far is in the snapshot: drop it instead of sending it.
    const seq = a.seq;
    a.pending = [];
    a.pendingChars = 0;
    a.unacked = 0;
    a.resyncing = false;
    const attachment = a;
    return new Promise((resolve, reject) => {
      // A session closed (its terminal disposed) or a window reloaded before the write callback
      // ran: the callback may never run, so the request fails instead of hanging.
      const cancel = (): void => {
        attachment.cancels.delete(cancel);
        reject(new MindalError('not_found', `Session ${session.id} was closed or detached`));
      };
      attachment.cancels.add(cancel);
      // The write callback runs right after the headless terminal parsed every chunk written
      // before it, and before it parses any later one: serializing here gives exactly `seq`.
      hosted.terminal.write('', () => {
        if (!attachment.cancels.delete(cancel)) return; // cancelled
        // The colours the program set come first: the serialized terminal does not hold them.
        resolve({ data: hosted.colorSequences() + hosted.serialize(), seq, cols: hosted.cols, rows: hosted.rows });
        if (this.attached.get(session.id) === attachment && attachment.pending.length > 0) this.scheduleFlush();
      });
    });
  }

  /**
   * The URL a session's viewer frame loads (`core.viewerFrameUrl`): a file viewer's
   * `mindal-view:` URL, a URL viewer's target; null when the session shows no viewer (it was
   * closed meanwhile).
   */
  private viewerFrame(params: Params): ViewerFrame {
    const session = this.core.model.resolveSession(params);
    return { url: this.core.viewerFrameUrl(session.id) };
  }

  /** The window's frames that show a session's viewer (`viewerFramesOf`). */
  private framesOf(session: Session): ViewerFrameHandle[] {
    return session.viewer ? this.framesOfViewer({ session: session.id, kind: session.viewer.kind, target: session.viewer.target }) : [];
  }

  private framesOfViewer(viewer: OpenSessionViewer, frames = this.options.viewerFrames?.() ?? []): ViewerFrameHandle[] {
    const token = viewer.kind === 'url' ? null : viewerUrlToken(this.core.viewerFrameUrl(viewer.session) ?? '');
    return viewerFramesOf({ ...viewer, token }, frames);
  }

  /**
   * Rendered markdown and the viewer's helper pages are drawn in the terminal theme's colours: a new
   * theme reloads every file viewer's frame in place, whatever page of the viewer it shows, its
   * scroll position kept. No revision bump: that would send a frame showing a linked page back to
   * the opened file. A text page and a diff page take the new theme themselves.
   */
  private reloadForTheme(theme: TerminalTheme): void {
    const key = JSON.stringify(theme);
    if (key === this.theme) return;
    this.theme = key;
    const frames = this.options.viewerFrames?.() ?? [];
    for (const viewer of this.core.model.openViewers()) {
      if (viewer.kind === 'url' || viewer.kind === 'text' || viewer.kind === 'diff') continue;
      for (const frame of this.framesOfViewer(viewer, frames)) void frame.reload().catch(() => false);
    }
  }

  /**
   * A file viewer's file changed (a revision bump): its frame is reloaded when it shows the opened
   * file (`sameViewerPage`, also with the window's `?r=` query), its scroll position kept,
   * `{reloaded: true}`. `{reloaded: false}` when it shows another page (after a link), nothing yet,
   * or the viewer is a URL viewer: the window then loads the opened page itself.
   */
  private async reloadViewer(params: Params): Promise<{ reloaded: boolean }> {
    const session = this.core.model.resolveSession(params);
    if (!session.viewer || session.viewer.kind === 'url') return { reloaded: false };
    const opened = this.core.viewerFrameUrl(session.id);
    if (opened === null) return { reloaded: false };
    const frames = this.framesOf(session).filter((frame) => sameViewerPage(frame.url, opened));
    const reloads = await Promise.all(frames.map((frame) => frame.reload().catch(() => false)));
    return { reloaded: reloads.includes(true) };
  }

  /**
   * Open in Browser: the page the session's viewer shows now, in the default browser. A file by
   * its own `file://` address (never a viewer URL, which stops working when the viewer closes) when
   * it is a page the viewer opens itself (`browserPage`), a web page by its current address; the
   * opened file or URL when the frame shows nothing yet, a helper page (a file outside the scope, a
   * missing file) or any other file (a linked script, an app bundle, a folder: opening those by
   * their address would run them). Refused for a `text` or `file` viewer (a script, a picture) for
   * the same reason, and for a `diff` viewer, which has no file.
   */
  private async openViewer(params: Params): Promise<{ ok: true }> {
    const session = this.core.model.resolveSession(params);
    const viewer = session.viewer;
    if (!viewer) throw new MindalError('invalid_params', `Session ${session.id} shows no viewer`);
    if (viewer.kind === 'file' || viewer.kind === 'text' || viewer.kind === 'diff') throw new MindalError('invalid_params', `${viewer.target} cannot be opened in the browser`);
    const current = this.framesOf(session)[0]?.url ?? '';
    let url: string | null = null;
    if (viewerUrlToken(current) !== null) {
      const path = await this.core.viewerPath(current);
      if (path !== null && (await browserPage(path))) url = pathToFileURL(path).href;
    } else if (isWebUrl(current)) {
      url = current;
    }
    url ??= viewer.kind === 'url' ? viewer.target : pathToFileURL(viewer.target).href;
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new MindalError('invalid_params', `${url} cannot be opened in the browser`);
    }
    if (!VIEWER_BROWSER_SCHEMES.has(parsed.protocol)) throw new MindalError('invalid_params', `${url} cannot be opened in the browser`);
    if (!this.options.openExternal) throw new MindalError('internal', 'Links cannot be opened here');
    await this.options.openExternal(parsed.href);
    return { ok: true };
  }

  /** The window shows a split or not (`before-input-event` matches the pane keys by it). */
  private splitShown(params: Params): { ok: true } {
    const shown = params?.shown;
    if (typeof shown !== 'boolean') throw new MindalError('invalid_params', 'shown must be a boolean');
    this.options.splitShown?.(shown);
    return { ok: true };
  }

  private resize(params: Params): { ok: true } {
    const session = this.core.model.resolveSession(params);
    this.hostedSession(session).resize(requiredNumber(params, 'cols'), requiredNumber(params, 'rows'));
    return { ok: true };
  }

  /**
   * User keystrokes: straight to the program, unless an agent locked the session. In a locked
   * session the input is dropped, except Enter, which unlocks the session and is not sent either,
   * and focus reports, which the terminal sends (a program tracking focus stays right). `binary`
   * input (xterm.js `onBinary`: X10 mouse reports) is one byte per character, written as such.
   */
  private input(params: Params): { ok: true } {
    const session = this.core.model.resolveSession(params);
    const data = params?.data;
    if (typeof data !== 'string') throw new MindalError('invalid_params', 'data must be a string');
    const binary = params?.binary ?? false;
    if (typeof binary !== 'boolean') throw new MindalError('invalid_params', 'binary must be a boolean');
    if (session.userInput === 'locked') {
      if (binary) return { ok: true };
      if (data === UNLOCK_KEY) this.core.model.setUserInput({ session: session.id, userInput: 'unlocked' });
      else if (FOCUS_REPORTS.includes(data)) this.hostedSession(session).input(data);
      return { ok: true };
    }
    // Like VS Code: the bytes of a binary string are its characters' low bytes. Binary input
    // (mouse reports) and focus reports are no typing.
    const typed = !binary && !FOCUS_REPORTS.includes(data);
    this.hostedSession(session).input(binary ? Buffer.from(data, 'latin1') : data, typed);
    return { ok: true };
  }

  /** A terminal hyperlink the user opened: http(s) and mailto only. */
  private async openLink(params: Params): Promise<{ ok: true }> {
    const url = params?.url;
    if (typeof url !== 'string' || !isOpenableLink(url)) {
      throw new MindalError('invalid_params', 'url must be an http, https or mailto link');
    }
    if (!this.options.openExternal) throw new MindalError('internal', 'Links cannot be opened here');
    // The parsed form, the one the check saw: the raw text may hold characters URL parsing drops.
    await this.options.openExternal(new URL(url).href);
    return { ok: true };
  }

  /** `app.findPaths {session, paths}`: what each path printed in the session's terminal names. */
  private async findPaths(params: Params): Promise<{ found: Array<PathKind | null> }> {
    const session = this.core.model.resolveSession(params);
    const paths = params?.paths;
    if (!Array.isArray(paths) || paths.length > MAX_PATH_CANDIDATES || !paths.every(isPathText)) {
      throw new MindalError('invalid_params', `paths must be at most ${MAX_PATH_CANDIDATES} strings of 1 to ${MAX_PATH_LENGTH} characters`);
    }
    return { found: await this.core.findPaths(session.id, paths) };
  }

  /**
   * `app.openPath {session, path, line?, column?}`: a path clicked in the session's terminal. What
   * the viewer cannot show is only shown in its folder, never opened: that could run it.
   */
  private async openPath(params: Params): Promise<{ ok: true }> {
    const session = this.core.model.resolveSession(params);
    const path = params?.path;
    if (!isPathText(path)) throw new MindalError('invalid_params', `path must be a string of 1 to ${MAX_PATH_LENGTH} characters`);
    const opened = await this.core.openPath(session.id, path, filePosition(params));
    if (opened.shown === 'folder') {
      if (!this.options.showItemInFolder) throw new MindalError('internal', 'Files cannot be shown here');
      this.options.showItemInFolder(opened.path);
    }
    return { ok: true };
  }

  /** What the settings window shows: the file, the settings in use, their problems and the theme files. */
  private settings(): SettingsPageState {
    const dataDir = this.core.dataDir;
    const state = this.core.model.getSettings();
    return { path: settingsPath(dataDir), state, problems: settingsProblems(state), themes: themeNames(dataDir) };
  }

  /**
   * One setting from the settings window, written as `mindal settings set` writes it: a wrong key
   * or value, or a file that does not parse, is refused (`invalid_params`) and the file is left.
   * The core's watcher applies the new file and sends `settings.changed`.
   */
  private setSetting(params: Params): { ok: true } {
    const key = params?.key;
    const value = params?.value;
    if (typeof key !== 'string' || typeof value !== 'string') throw new MindalError('invalid_params', 'key and value must be strings');
    writeSetting(this.core.dataDir, key, value);
    return { ok: true };
  }

  /**
   * Opens `settings.yaml` (written with the defaults when missing) in the default app. When no
   * app opens it (`.yaml` often has none on macOS and Windows), the file is shown in its folder
   * and the request fails with the reason, which the window shows.
   */
  private async openSettingsFile(): Promise<{ ok: true }> {
    const dataDir = this.core.dataDir;
    const { openPath, showItemInFolder } = this.options;
    if (!openPath) throw new MindalError('internal', 'Files cannot be opened here');
    ensureSettingsFile(dataDir);
    const path = settingsPath(dataDir);
    const error = await openPath(path);
    if (error) {
      showItemInFolder?.(path);
      throw new MindalError('internal', showItemInFolder ? `${error}; the file is shown in its folder instead` : error);
    }
    return { ok: true };
  }

  /** The window reports what it shows and whether it has the focus. */
  private viewState(params: Params): { ok: true } {
    const selected = params?.selected ?? null;
    const focused = params?.focused;
    if (!(selected === null || typeof selected === 'string') || typeof focused !== 'boolean') {
      throw new MindalError('invalid_params', 'selected must be a session ID or null, focused true or false');
    }
    this.options.onViewState?.({ selected, focused });
    return { ok: true };
  }

  /** The badge the window drew for a count: a PNG data URL. */
  private badgeImage(params: Params): { ok: true } {
    const count = params?.count;
    const image = params?.image;
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 1) {
      throw new MindalError('invalid_params', 'count must be a positive whole number');
    }
    if (typeof image !== 'string' || !image.startsWith('data:image/png;base64,') || image.length > MAX_BADGE_IMAGE_CHARS) {
      throw new MindalError('invalid_params', 'image must be a PNG data URL');
    }
    this.options.badgeImage?.(count, image);
    return { ok: true };
  }

  /** An item of the page menu: run as the native menu runs it. */
  private runMenuItem(params: Params): { ok: true } {
    const id = params?.id;
    if (typeof id !== 'string' || id === '') throw new MindalError('invalid_params', 'id must be a non-empty string');
    if (!this.options.runMenuItem?.(id)) throw new MindalError('not_found', `No menu item ${id}`);
    return { ok: true };
  }

  /** The folder and workspace a Claude menu is about: a session's (its workspace's when empty) or a workspace's. */
  private claudeTarget(params: Params): { workspace: Workspace; session: Session | null; cwd: string } {
    if (params?.session !== undefined && params.session !== null && params.session !== '') {
      const session = this.core.model.resolveSession(params);
      const workspace = this.core.model.getWorkspace(session.workspace);
      if (!workspace) throw new MindalError('not_found', `Workspace not found: ${session.workspace}`);
      return { workspace, session, cwd: session.cwd || workspace.cwd };
    }
    const workspace = this.core.model.resolveWorkspace(params?.workspace);
    return { workspace, session: null, cwd: workspace.cwd };
  }

  /**
   * For each Claude session id: where it is open, else null. A Claude session that runs under
   * Claude's background supervisor is open in the most recently started Mindal session with a
   * `claude attach` client of it (it runs nowhere else); any other in the most recent Mindal
   * session that holds it and still runs a program. Also gives the job id of each background
   * session (for `claude attach`). Best effort: when the process table cannot be read, a background
   * session counts as open nowhere (resuming it types another `claude attach`).
   */
  private async openClaudes(claudeIds: string[]): Promise<{ open: Map<string, SessionId | null>; jobs: Map<string, string> }> {
    const wanted = new Set(claudeIds);
    const jobs = new Map<string, string>();
    for (const job of await this.core.backgroundClaudeJobs()) if (wanted.has(job.sessionId)) jobs.set(job.sessionId, job.jobId);
    // All jobs matched in the one table `backgroundClaudeJobs` read (no fresh read for the menu).
    const attachSessions = jobs.size === 0 ? new Map<string, SessionId[]>() : await this.core.claudeAttachSessions([...jobs].map(([sessionId, jobId]) => ({ sessionId, jobId })));
    const attached = new Map([...jobs.keys()].map((id) => [id, attachSessions.get(id)?.at(-1) ?? null] as const));
    const others = claudeIds.filter((id) => !jobs.has(id));
    const holders = new Map(others.map((id) => [id, this.core.model.findClaudeSessions(id)] as const));
    const all = [...new Set([...holders.values()].flat())];
    const running = all.length === 0 ? new Map<SessionId, string>() : await this.core.runningPrograms(all);
    const open = new Map(
      claudeIds.map((id) => [id, jobs.has(id) ? (attached.get(id) ?? null) : (holders.get(id)!.findLast((sid) => running.has(sid)) ?? null)] as const),
    );
    return { open, jobs };
  }

  /** `app.claudeSessions {workspace?|session?}`: the folder's recent Claude sessions, each with where it is open. */
  private async claudeSessions(params: Params): Promise<{ rows: ClaudeSessionOffer[] }> {
    const { cwd } = this.claudeTarget(params);
    await this.options.claudeSessionsGate?.();
    const rows = await this.core.claudeSessions(cwd);
    const { open } = await this.openClaudes(rows.map((row) => row.id));
    return { rows: rows.map((row) => ({ ...row, open: open.get(row.id) ?? null })) };
  }

  /**
   * `app.resumeClaude {claude, workspace?|session?}`: switches to the Mindal session that runs that
   * Claude session; else runs `claude --resume <id>` (`claude attach <jobId>` for a session that
   * runs under Claude's background supervisor, which `--resume` refuses) in a new session of the
   * workspace, in the target session when it is an idle shell, or in a new session with its folder
   * when a program runs there.
   */
  private async resumeClaude(params: Params): Promise<{ session: SessionId }> {
    const claude = this.claudeId(params);
    const { workspace, session, cwd } = this.claudeTarget(params);
    const found = await this.openClaudes([claude]);
    const open = found.open.get(claude) ?? null;
    if (open !== null) return { session: open };
    const { target, clear } = await this.claudePlacement(workspace, session, cwd);
    this.typeResume(target, claude, found.jobs.get(claude), clear);
    return { session: target };
  }

  /** The Claude session id a request names, as it is typed into a shell. */
  private claudeId(params: Params): string {
    const given = params?.claude;
    if (!isClaudeSessionId(given)) throw new MindalError('invalid_params', 'claude must be a Claude session id (a UUID)');
    // Claude's session files are lowercase; a case-sensitive file system needs the same spelling.
    return given.toLowerCase();
  }

  /**
   * Types the command that opens a Claude session, `jobId` its background job if it has one. The
   * window selects the session at once; the typing follows in the background (a new shell may take
   * a while to be ready).
   */
  private typeResume(session: SessionId, claude: string, jobId: string | undefined, clear: boolean): void {
    const command = jobId === undefined ? `claude --resume ${claude}` : `claude attach ${jobId}`;
    void this.typeCommand(session, command, clear).catch((error) => console.error(`Mindal: typing ${command} failed:`, error));
  }

  /**
   * `app.searchClaude {search, query}`: ends the window's search under way and starts this one,
   * whose updates go to the window with its number `search`. An empty query only ends the old one.
   */
  private searchClaude(params: Params): { ok: true } {
    const search = requiredNumber(params, 'search');
    const query = params?.query;
    if (typeof query !== 'string') throw new MindalError('invalid_params', 'query must be a string');
    this.claudeSearch?.abort();
    this.claudeSearch = null;
    if (query.trim() === '') return { ok: true };
    const abort = new AbortController();
    this.claudeSearch = abort;
    const send = (message: ClaudeSearchMessage): void => {
      if (!abort.signal.aborted) this.options.sendClaudeSearch?.(message);
    };
    this.core
      .searchClaude(query, (update) => send({ search, ...update }), abort.signal)
      // The error is not logged: its text may hold the query.
      .catch(() => send({ search, failed: true }));
    return { ok: true };
  }

  /**
   * `app.openClaude {claude, workspace}`: switches to the Mindal session that runs that Claude
   * session; else opens it in a new session of its folder's workspace (`workspaceFor`; `workspace`
   * is the selected one; when that is gone, the first; without any workspace, a new one named after
   * the folder), in its folder, or in the workspace's when that is gone or unknown.
   */
  private async openClaude(params: Params): Promise<{ session: SessionId }> {
    const claude = this.claudeId(params);
    const selected = params?.workspace ?? null;
    if (selected !== null && typeof selected !== 'string') throw new MindalError('invalid_params', 'workspace must be a workspace ID or null');
    await this.options.claudeSessionsGate?.();
    const { open, jobs } = await this.openClaudes([claude]);
    const running = open.get(claude) ?? null;
    if (running !== null) return { session: running };
    const found = await this.core.claudeFolder(claude);
    if (!found) throw new MindalError('not_found', 'This conversation no longer exists');
    const folder = found.cwd !== null && isAbsolute(found.cwd) ? found.cwd : null;
    const { model } = this.core;
    const paths = await this.folders.resolve([...(folder === null ? [] : [folder]), ...model.listWorkspaces().map((ws) => ws.cwd)]);
    const real = folder === null ? null : paths.get(folder);
    // By the path as given too: a deleted folder has no real path to compare with the real ones.
    const workspaces = model.listWorkspaces().flatMap(({ id, cwd }) => [{ id, cwd: paths.get(cwd) ?? cwd }, { id, cwd }]);
    // A folder that does not answer (undefined) counts as unknown, and no session starts in it: that
    // would hold main. The selected workspace's folder is not checked: when it does not answer
    // either, the session holds main as New Session there does.
    const target = workspaceFor(real === undefined ? null : (real ?? folder), workspaces, selected) ?? workspaces[0]?.id;
    const cwd = folder !== null && real ? folder : undefined;
    const workspace = target ?? model.createWorkspace({ name: folder === null ? 'default' : workspaceNameFor(folder), cwd }).id;
    const session = model.createSession({ workspace, cwd });
    this.typeResume(session.id, claude, jobs.get(claude), false);
    return { session: session.id };
  }

  /** `app.newClaude {workspace?|session?}`: runs plain `claude` where a resume would run (see `claudePlacement`). */
  private async newClaude(params: Params): Promise<{ session: SessionId }> {
    const { workspace, session, cwd } = this.claudeTarget(params);
    const { target, clear } = await this.claudePlacement(workspace, session, cwd);
    void this.typeCommand(target, 'claude', clear).catch((error) => console.error('Mindal: typing claude failed:', error));
    return { session: target };
  }

  /**
   * Where a Claude command runs: a workspace's menu gets a new session; a session's menu reuses an
   * idle unlocked shell (its line is cleared first), else a new session with the session's folder,
   * in the workspace the session is in by then (it may be moved while the programs are looked up).
   */
  private async claudePlacement(workspace: Workspace, session: Session | null, cwd: string): Promise<{ target: SessionId; clear: boolean }> {
    if (session === null) return { target: this.core.model.createSession({ workspace: workspace.id }).id, clear: false };
    const running = await this.core.runningPrograms([session.id]);
    // Checked again: the session may have closed while the programs were looked up.
    const current = this.core.model.getSession(session.id);
    if (!current) throw new MindalError('not_found', `Session not found: ${session.id}`);
    // A locked session belongs to an agent: never typed into, a new session opens beside it.
    if (running.has(session.id) || current.state !== 'running' || current.userInput === 'locked') {
      return { target: this.core.model.createSession({ workspace: current.workspace, cwd }).id, clear: false };
    }
    return { target: session.id, clear: true };
  }

  /**
   * Once the shell is ready: clears the input line (an existing session only), types the command
   * and presses Enter (`Core.typeLine`: the user's own typing, not an agent's input).
   */
  private async typeCommand(session: SessionId, text: string, clear: boolean): Promise<void> {
    await this.core.host.get(session)?.whenReady();
    if (clear) await this.clearLine(session);
    await this.core.typeLine(session, text);
  }

  /**
   * Empties an idle shell's input line: Ctrl+E, Ctrl+U (bash, zsh, fish, PowerShell off Windows),
   * Esc (PowerShell on Windows: its edit mode), nothing for a shell without Mindal's integration
   * (an unknown shell, a known one with other arguments). Esc goes alone and the text follows after
   * a pause, so ConPTY cannot read Esc and the next letter as Alt+letter.
   */
  private async clearLine(session: SessionId): Promise<void> {
    const hosted = this.core.host.get(session);
    const kind = hosted?.integrated ? hosted.shellKind : null;
    const windowsPwsh = kind === 'pwsh' && this.core.host.platform === 'win32';
    const keys = windowsPwsh ? ['esc'] : kind === null ? [] : ['ctrl+e', 'ctrl+u'];
    for (const key of keys) await this.core.host.get(session)?.press(key);
    if (windowsPwsh) await new Promise((resolve) => setTimeout(resolve, ESC_PAUSE_MS));
  }

  /**
   * `app.splitSession {session}`: a new shell session in that session's current folder (its
   * workspace's when it has none), right after it in the sidebar with the same parent (`after`)
   * and right after it in its split, or in a new split with it (`splitOf`). The window selects it.
   */
  private splitSession(params: Params): Session {
    const session = this.core.model.resolveSession(params);
    const workspace = this.core.model.getWorkspace(session.workspace);
    if (!workspace) throw new MindalError('not_found', `Workspace not found: ${session.workspace}`);
    const cwd = session.cwd || workspace.cwd;
    return this.core.model.createSession({ workspace: workspace.id, cwd, after: session.id, splitOf: session.id });
  }

  /** Folder picker → a workspace named after the folder, with one shell session. Null when cancelled. */
  private async newWorkspace(): Promise<{ workspace: Workspace; session: Session } | null> {
    const folder = await this.options.pickFolder();
    if (!folder) return null;
    const workspace = this.core.model.createWorkspace({ name: workspaceNameFor(folder), cwd: folder });
    const session = this.core.model.createSession({ workspace: workspace.id });
    return { workspace: this.core.model.getWorkspace(workspace.id) ?? workspace, session };
  }

  /**
   * A session closed from the window. With helpers (descendants in the sidebar tree) it always
   * asks: Close All closes its whole subtree, Close Only This Session closes it alone (the helpers
   * move up a level). Without helpers it asks only when a program runs in it.
   */
  private async closeSession(params: Params): Promise<CloseResult> {
    const session = this.core.model.resolveSession(params);
    if (this.core.model.descendants(session.id).length > 0) return this.closeWithHelpers(session);
    const running = await this.core.runningPrograms([session.id]);
    const program = running.get(session.id);
    const question = program === undefined ? null : closeSessionQuestion(session.name, program);
    return this.closeAfter(session.id, question, () => this.closeFromWindow({ session: session.id }));
  }

  /**
   * Closes a session as the window's close: through the Model with `window`, so `Reopen Closed
   * Session` brings it back (the agent API's `session.close` always records `agent`).
   */
  private async closeFromWindow(params: Params): Promise<unknown> {
    return this.core.model.closeSession(params, 'window');
  }

  /**
   * The window's `Reopen Closed Session`: the newest close made from the window comes back
   * (`session.reopen` with `by: window`), or null when there is none.
   */
  private async reopenSession(): Promise<Session | null> {
    try {
      return (await this.core.dispatch('session.reopen', { by: 'window' })) as Session;
    } catch (error) {
      if (error instanceof MindalError && error.code === 'not_found') return null;
      throw error;
    }
  }

  /**
   * Asks whether to close session `session`'s helpers too, naming the programs that run in it and
   * in them, then closes what the answer says. The subtree closed is the one at answer time. Its
   * helpers all closed during the check: the plain close of a session without helpers.
   */
  private async closeWithHelpers(session: Session): Promise<CloseResult> {
    const ids = [session.id, ...this.core.model.descendants(session.id)];
    const running = await this.core.runningPrograms(ids);
    const programs: RunningProgram[] = ids.flatMap((id) => {
      const program = running.get(id);
      const name = this.core.model.getSession(id)?.name;
      return program === undefined || name === undefined ? [] : [{ session: name, program }];
    });
    // Closed while its programs were being checked: nothing to ask about.
    if (!this.exists(session.id)) return { closed: true };
    const helpers = this.core.model.descendants(session.id).length;
    const name = this.core.model.getSession(session.id)?.name ?? session.name;
    // Its helpers closed meanwhile (by an agent): the plain close, asked only when its program runs.
    if (helpers === 0) {
      const program = running.get(session.id);
      const question = program === undefined ? null : closeSessionQuestion(name, program);
      return this.closeAfter(session.id, question, () => this.closeFromWindow({ session: session.id }));
    }
    const answer = await this.ask(session.id, closeHelpersQuestion(name, helpers, programs));
    if (typeof answer !== 'number') return { closed: answer === 'gone' };
    const withHelpers = answer === 0; // Close All; 1 is Close Only This Session
    return this.close(() => this.closeFromWindow(withHelpers ? { session: session.id, withHelpers: true } : { session: session.id }));
  }

  /**
   * A workspace closed from the window: always asks first, also when it is empty or nothing runs
   * in it. After Close is confirmed its programs are checked again: one the question did not name
   * (an agent added a session or started a program meanwhile) asks again with the new list.
   */
  private async closeWorkspace(params: Params): Promise<CloseResult> {
    const workspace = this.core.model.resolveWorkspace(params?.workspace);
    const close = (): Promise<CloseResult> => this.close(() => this.core.dispatch('workspace.close', { workspace: workspace.id }));
    let asked = false; // not asked yet
    let named = new Set<string>();
    for (;;) {
      const sessions = this.core.model.listSessions({ workspace: workspace.id });
      const running = await this.core.runningPrograms(sessions.map((s) => s.id));
      const programs = sessions.flatMap((s) => {
        const program = running.get(s.id);
        return program === undefined ? [] : [{ id: s.id, session: s.name, program }];
      });
      const keys = programs.map((p) => `${p.id}\0${p.program}`);
      // Asked already, and nothing runs but what the user confirmed (closed meanwhile: `close` finds nothing).
      if (asked && keys.every((key) => named.has(key))) return close();
      const name = this.core.model.getWorkspace(workspace.id)?.name ?? workspace.name;
      const answer = await this.ask(workspace.id, closeWorkspaceQuestion(name, programs, sessions.length));
      if (typeof answer !== 'number') return { closed: answer === 'gone' };
      if (!this.options.confirmClose) return close();
      asked = true;
      named = new Set(keys);
    }
  }

  /**
   * Closes `target` with `close`, after the user confirmed `question` (none: at once). The target
   * closed meanwhile (by an agent) counts as closed.
   */
  private async closeAfter(
    target: SessionId | WorkspaceId,
    question: CloseQuestion | null,
    close: () => Promise<unknown>,
  ): Promise<CloseResult> {
    // Closed while its programs were being checked: nothing to ask about.
    if (!this.exists(target)) return { closed: true };
    if (question) {
      const answer = await this.ask(target, question);
      if (typeof answer !== 'number') return { closed: answer === 'gone' };
    }
    return this.close(close);
  }

  /** Whether `target` (a session or a workspace) still exists. */
  private exists(target: SessionId | WorkspaceId): boolean {
    return this.core.model.getSession(target) !== undefined || this.core.model.getWorkspace(target) !== undefined;
  }

  /**
   * Asks the user `question` about closing `target`: the index of the chosen button other than
   * Cancel (the default, 0, when there is no `confirmClose`), `keep` when cancelled, when another
   * question from this window is open (no stacked dialogs) or when the window went away, `gone`
   * when the target no longer exists or closed meanwhile (an agent closed it: the question is
   * taken away).
   */
  private async ask(target: SessionId | WorkspaceId, question: CloseQuestion): Promise<number | 'keep' | 'gone'> {
    if (!this.exists(target)) return 'gone';
    if (!this.options.confirmClose) return 0;
    if (this.question) return 'keep';
    const open: OpenQuestion = { target, abort: new AbortController() };
    this.question = open;
    let response: number;
    try {
      response = await this.options.confirmClose(question, open.abort.signal);
    } finally {
      this.question = null;
    }
    if (this.disposed) return 'keep';
    if (open.abort.signal.aborted) return 'gone';
    // The last button is Cancel; anything outside the buttons counts as Cancel too.
    return Number.isInteger(response) && response >= 0 && response < question.buttons.length - 1 ? response : 'keep';
  }

  /** Runs `close`; a `not_found` (closed meanwhile) counts as closed. */
  private async close(close: () => Promise<unknown>): Promise<CloseResult> {
    try {
      await close();
    } catch (error) {
      if (!(error instanceof MindalError && error.code === 'not_found')) throw error;
    }
    return { closed: true };
  }

  private onModelEvent(message: EventMessage): void {
    // An agent closed what the open question is about: take the question away.
    const closed = message.event === 'session.closed' || message.event === 'workspace.closed';
    if (closed && message.data.id === this.question?.target) this.question.abort.abort();
    if (message.event === 'session.closed') {
      const a = this.attached.get(message.data.id);
      if (a) {
        detach(a);
        this.attached.delete(message.data.id);
      }
    }
    if (message.event === 'settings.changed') this.reloadForTheme(message.data.terminalTheme);
    const events = this.options.events;
    if (!events || events.includes(message.event)) this.options.sendEvent(message);
  }

  private onOutput(a: Attachment, data: string): void {
    a.seq += 1;
    if (a.resyncing) return; // the window fetches a new snapshot, which will contain this
    a.pending.push({ seq: a.seq, data });
    a.pendingChars += data.length;
    if (a.pendingChars > this.maxPendingChars) {
      a.pending = [];
      a.pendingChars = 0;
      a.resyncing = true;
      const id = a.hosted.id;
      this.options.sendOutput({ kind: 'resync', session: id });
      return;
    }
    this.scheduleFlush();
  }

  private scheduleFlush(): void {
    if (this.flushTimer || this.disposed) return;
    // Busy: the rest of the flush period. Quiet: almost at once (see `OUTPUT_QUIET_FLUSH_MS`).
    const delay = Math.max(this.quietFlushMs, this.flushMs - (performance.now() - this.lastFlushAt));
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.flush();
    }, delay);
  }

  private clearFlushTimer(): void {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = null;
  }

  /** Sends each attached session's pending output (as far as its unacknowledged window allows). */
  flush(): void {
    for (const [id, a] of this.attached) {
      if (a.pending.length === 0 || a.unacked >= this.maxUnackedChars) continue;
      const first = a.pending[0]!.seq;
      const last = a.pending[a.pending.length - 1]!.seq;
      const data = a.pending.length === 1 ? a.pending[0]!.data : a.pending.map((c) => c.data).join('');
      a.pending = [];
      a.pendingChars = 0;
      a.unacked += data.length;
      this.lastFlushAt = performance.now();
      this.options.sendOutput({ kind: 'data', session: id, data, firstSeq: first, lastSeq: last });
    }
  }
}
