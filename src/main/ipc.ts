// Bridges the window to the core over IPC: requests (`mindal:invoke`), acks, Model events and
// session output. The logic is in `bridge.ts` (no Electron); this file wires it to a window.
import { ipcMain, type BrowserWindow, type WebContents } from 'electron';
import type { Core } from '../core/core';
import { toErrorPayload } from '../core/protocol';
import type { Params } from '../core/model';
import { ACK_CHANNEL, EVENT_CHANNEL, INVOKE_CHANNEL, OUTPUT_CHANNEL, type InvokeReply } from '../preload/messages';
import { WindowBridge, type AppNotice } from './bridge';

export interface IpcOptions {
  core: Core;
  /** The native folder picker for a new workspace. */
  pickFolder: (window: BrowserWindow | null) => Promise<string | null>;
  /** The window a request came from. */
  windowOf: (contents: WebContents) => BrowserWindow | null;
  /** The app's notice for the windows (a corrupted state was reset). */
  notice?: AppNotice;
  /** Flow-control limits (tests lower them to force a resync); the bridge's defaults otherwise. */
  maxPendingChars?: number;
  maxUnackedChars?: number;
}

/** Registers the IPC handlers; one bridge per window contents. Returns the function that removes them. */
export function setupIpc(options: IpcOptions): () => void {
  const bridges = new Map<number, WindowBridge>();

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
      notice: options.notice,
      maxPendingChars: options.maxPendingChars,
      maxUnackedChars: options.maxUnackedChars,
    });
    bridges.set(contents.id, bridge);
    // A reload (or a crashed renderer) starts with nothing attached.
    contents.on('did-start-loading', () => bridge.reset());
    contents.on('render-process-gone', () => bridge.reset());
    contents.once('destroyed', () => {
      bridge.dispose();
      bridges.delete(contents.id);
    });
    return bridge;
  };

  ipcMain.handle(INVOKE_CHANNEL, async (event, method: unknown, params: unknown): Promise<InvokeReply> => {
    try {
      if (typeof method !== 'string') throw new Error('method must be a string');
      const p = params && typeof params === 'object' ? (params as Params) : undefined;
      return { result: (await bridgeFor(event.sender).invoke(method, p)) ?? null };
    } catch (error) {
      return { error: toErrorPayload(error) };
    }
  });
  ipcMain.on(ACK_CHANNEL, (event, session: unknown, chars: unknown) => {
    if (typeof session === 'string' && typeof chars === 'number') bridges.get(event.sender.id)?.ack(session, chars);
  });

  return () => {
    ipcMain.removeHandler(INVOKE_CHANNEL);
    ipcMain.removeAllListeners(ACK_CHANNEL);
    for (const bridge of bridges.values()) bridge.dispose();
    bridges.clear();
  };
}
