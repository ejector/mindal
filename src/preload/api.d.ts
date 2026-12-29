// Shape of `window.mindal`, shared by the preload and the renderer.
import type { EventMessage, SessionId } from '../core/types';
import type { AppCommand } from './commands';
import type { BadgeMessage, ClaudeSearchMessage, OutputMessage, SelectMessage, ViewerMessage, WindowStateMessage } from './messages';

export interface MindalApi {
  readonly platform: string;
  /** The terminal theme's background when the window was made (`#rrggbb`), or null; `app.state` brings the current one. */
  readonly terminalBackground: string | null;
  /**
   * Runs a method in main: the core's methods (as the agent API) and the window's own
   * (`app.state`, `app.dismissNotice`, `app.openLink`, `app.findPaths`, `app.openPath`,
   * `app.menu`, `app.runMenuItem`, `app.windowState`, `app.viewState`, `app.badgeImage`, `app.closeSession`, `app.closeWorkspace`,
   * `app.reopenSession`, `app.claudeSessions`, `app.resumeClaude`, `app.newClaude`, `app.splitSession`,
   * `app.searchClaude`, `app.openClaude`, `app.viewerFrame`, `app.reloadViewer`, `app.openViewer`, `app.splitShown`,
   * `session.snapshot`, `session.resize`, `session.input`, `workspace.new`; for the settings window `app.settings`,
   * `app.setSetting`, `app.openSettingsFile`, `app.openSettings`).
   * Rejects with an `Error` whose `code` is the protocol error code.
   */
  invoke<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
  /** Model events; returns the unsubscribe function. */
  onEvent(listener: (message: EventMessage) => void): () => void;
  /** Output of attached sessions; returns the unsubscribe function. */
  onOutput(listener: (message: OutputMessage) => void): () => void;
  /** Commands from the app menu (its keyboard shortcuts); returns the unsubscribe function. */
  onCommand(listener: (command: AppCommand) => void): () => void;
  /** The window entered or left full screen, or gained or lost the focus; returns the unsubscribe function. */
  onWindowState(listener: (state: WindowStateMessage) => void): () => void;
  /** `mindal session select`: select this session (unfolding its parents); returns the unsubscribe function. */
  onSelect(listener: (message: SelectMessage) => void): () => void;
  /** Windows: draw the taskbar badge and send it back (`app.badgeImage`); returns the unsubscribe function. */
  onBadge(listener: (message: BadgeMessage) => void): () => void;
  /** A viewer frame's link to one of its own pages, or its failed load (`VIEWER_CHANNEL`); returns the unsubscribe function. */
  onViewer(listener: (message: ViewerMessage) => void): () => void;
  /** Results of the search in Claude conversations (`app.searchClaude`); returns the unsubscribe function. */
  onClaudeSearch(listener: (message: ClaudeSearchMessage) => void): () => void;
  /** Tells main the terminal has parsed `chars` characters of a session's output (flow control). */
  ack(session: SessionId, chars: number): void;
  /** The path of a dropped file on disk; empty for a file that is not on disk. */
  pathForFile(file: File): string;
}

declare global {
  interface Window {
    readonly mindal: MindalApi;
  }
}
