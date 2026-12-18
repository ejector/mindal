// Bridges the window to the core over IPC: requests (`mindal:invoke`), acks, Model events and
// session output. The logic is in `bridge.ts` (no Electron); this file wires it to a window.
// Only the app's own pages (the main window's and the settings window's) are answered: requests
// and acks from any other page or frame are ignored.
import { ipcMain, shell, type BrowserWindow, type IpcMainEvent, type IpcMainInvokeEvent, type WebContents } from 'electron';
import type { Core } from '../core/core';
import { toErrorPayload } from '../core/protocol';
import type { Params } from '../core/model';
import {
  ACK_CHANNEL,
  EVENT_CHANNEL,
  INVOKE_CHANNEL,
  OUTPUT_CHANNEL,
  type InvokeReply,
  type PageMenu,
  type WindowStateMessage,
} from '../preload/messages';
import { isAppPage, type AppPage } from './app-page';
import type { ViewState } from './attention';
import { WindowBridge, type AppNotice } from './bridge';
import type { CloseQuestion } from './lifecycle';

export interface IpcOptions {
  core: Core;
  /** The app's pages (the main window's and the settings window's): the only ones whose messages are answered. */
  pages: AppPage[];
  /** The native folder picker for a new workspace. */
  pickFolder: (window: BrowserWindow | null) => Promise<string | null>;
  /** The window a request came from. */
  windowOf: (contents: WebContents) => BrowserWindow | null;
  /** The app's notice for the windows (a corrupted state was reset). */
  notice?: AppNotice;
  /** The data folder: its `settings.yaml` and `themes/` (the settings window). */
  dataDir?: string;
  /** Opens the settings window, or brings it forward (`app.openSettings`). */
  openSettings?: () => void;
  /** The app menu as the page draws it, or null when the page draws none. */
  appMenu?: () => PageMenu | null;
  /** Runs the app menu item with a page id for `contents` and its window (`windowOf`); false when there is none. */
  runMenuItem?: (id: string, contents: WebContents, window: BrowserWindow | null) => boolean;
  /** The state of a request's window (`windowOf`) for its title bar. */
  windowState?: (window: BrowserWindow | null) => WindowStateMessage;
  /** Holds `app.claudeSessions` back until it settles (tests only, `BridgeOptions.claudeSessionsGate`). */
  claudeSessionsGate?: () => Promise<void>;
  /** The close confirmation over a request's window (`windowOf`): true closes; `signal` takes it away. */
  confirmClose?: (question: CloseQuestion, signal: AbortSignal, window: BrowserWindow | null) => Promise<boolean>;
  /** What a request's window (`windowOf`) shows and whether its page has the focus (`app.viewState`). */
  onViewState?: (view: ViewState, window: BrowserWindow | null) => void;
  /** The badge image a request's window (`windowOf`) drew for `count` (`app.badgeImage`). */
  badgeImage?: (count: number, image: string, window: BrowserWindow | null) => void;
  /** Flow-control limits (tests lower them to force a resync); the bridge's defaults otherwise. */
  maxPendingChars?: number;
  maxUnackedChars?: number;
}

/** Registers the IPC handlers; one bridge per window contents. Returns the function that removes them. */
export function setupIpc(options: IpcOptions): () => void {
  const bridges = new Map<number, WindowBridge>();
  const { runMenuItem, windowState, confirmClose, onViewState, badgeImage } = options;
  const isPage = (url: string): boolean => options.pages.some((page) => isAppPage(page, url));

  const bridgeFor = (contents: WebContents): WindowBridge => {
    const existing = bridges.get(contents.id);
    if (existing) return existing;
    const send = (channel: string, message: unknown): void => {
      if (!contents.isDestroyed()) contents.send(channel, message);
    };
    const bridge = new WindowBridge({
      core: options.core,
      sendEvent: (message) => send(EVENT_CHANNEL, message),
      sendOutput: (message) => send(OUTPUT_CHANNEL, message),
      pickFolder: () => options.pickFolder(options.windowOf(contents)),
      openExternal: (url) => shell.openExternal(url),
      dataDir: options.dataDir,
      openSettings: options.openSettings,
      openPath: (path) => shell.openPath(path),
      showItemInFolder: (path) => shell.showItemInFolder(path),
      notice: options.notice,
      appMenu: options.appMenu,
      runMenuItem: runMenuItem && ((id) => runMenuItem(id, contents, options.windowOf(contents))),
      windowState: windowState && (() => windowState(options.windowOf(contents))),
      claudeSessionsGate: options.claudeSessionsGate,
      confirmClose: confirmClose && ((question, signal) => confirmClose(question, signal, options.windowOf(contents))),
      onViewState: onViewState && ((view) => onViewState(view, options.windowOf(contents))),
      badgeImage: badgeImage && ((count, image) => badgeImage(count, image, options.windowOf(contents))),
      maxPendingChars: options.maxPendingChars,
      maxUnackedChars: options.maxUnackedChars,
    });
    bridges.set(contents.id, bridge);
    // A reload (or a crashed renderer) starts with nothing attached. Navigation to another page
    // is cancelled (`window.ts`) and keeps the page and what it attached, so it resets nothing.
    contents.on('did-start-navigation', (details) => {
      if (details.isMainFrame && !details.isSameDocument && isPage(details.url)) bridge.reset();
    });
    contents.on('render-process-gone', () => bridge.reset());
    contents.once('destroyed', () => {
      bridge.dispose();
      bridges.delete(contents.id);
    });
    return bridge;
  };

  /** Whether a message comes from one of the app's pages (a destroyed or navigated-away frame does not). */
  const fromAppPage = (event: IpcMainEvent | IpcMainInvokeEvent): boolean => {
    const url = event.senderFrame?.url;
    return url !== undefined && isPage(url);
  };

  ipcMain.handle(INVOKE_CHANNEL, async (event, method: unknown, params: unknown): Promise<InvokeReply> => {
    try {
      if (!fromAppPage(event)) throw new Error('Not the Mindal window');
      if (typeof method !== 'string') throw new Error('method must be a string');
      const p = params && typeof params === 'object' ? (params as Params) : undefined;
      return { result: (await bridgeFor(event.sender).invoke(method, p)) ?? null };
    } catch (error) {
      return { error: toErrorPayload(error) };
    }
  });
  ipcMain.on(ACK_CHANNEL, (event, session: unknown, chars: unknown) => {
    if (!fromAppPage(event)) return;
    if (typeof session === 'string' && typeof chars === 'number') bridges.get(event.sender.id)?.ack(session, chars);
  });

  return () => {
    ipcMain.removeHandler(INVOKE_CHANNEL);
    ipcMain.removeAllListeners(ACK_CHANNEL);
    for (const bridge of bridges.values()) bridge.dispose();
    bridges.clear();
  };
}
