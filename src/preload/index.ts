// Preload: the API the renderer sees as `window.mindal` (see `api.d.ts`).
import { contextBridge, ipcRenderer, webUtils } from 'electron';
import type { EventMessage } from '../core/types';
import type { MindalApi } from './api';
import { COMMAND_CHANNEL, isAppCommand, type AppCommand } from './commands';
import {
  ACK_CHANNEL,
  BADGE_CHANNEL,
  CLAUDE_SEARCH_CHANNEL,
  EVENT_CHANNEL,
  INVOKE_CHANNEL,
  OUTPUT_CHANNEL,
  SELECT_CHANNEL,
  terminalBackgroundArg,
  VIEWER_CHANNEL,
  viewerMessage,
  WINDOW_STATE_CHANNEL,
  type BadgeMessage,
  type ClaudeSearchMessage,
  type InvokeReply,
  type OutputMessage,
  type SelectMessage,
  type ViewerMessage,
  type WindowStateMessage,
} from './messages';

function listen<T>(channel: string, listener: (message: T) => void): () => void {
  const handler = (_event: Electron.IpcRendererEvent, message: T) => listener(message);
  ipcRenderer.on(channel, handler);
  return () => {
    ipcRenderer.removeListener(channel, handler);
  };
}

const api: MindalApi = {
  platform: process.platform,
  terminalBackground: terminalBackgroundArg(process.argv),
  async invoke<T>(method: string, params?: Record<string, unknown>): Promise<T> {
    const reply = (await ipcRenderer.invoke(INVOKE_CHANNEL, method, params)) as InvokeReply;
    if ('error' in reply) {
      const error = new Error(reply.error.message) as Error & { code: string };
      error.code = reply.error.code;
      throw error;
    }
    return reply.result as T;
  },
  onEvent: (listener) => listen<EventMessage>(EVENT_CHANNEL, listener),
  onOutput: (listener) => listen<OutputMessage>(OUTPUT_CHANNEL, listener),
  onCommand: (listener) =>
    listen<AppCommand>(COMMAND_CHANNEL, (command) => {
      if (isAppCommand(command)) listener(command);
    }),
  onWindowState: (listener) =>
    listen<WindowStateMessage>(WINDOW_STATE_CHANNEL, (state) => {
      if (state && typeof state === 'object' && typeof state.fullScreen === 'boolean') {
        listener({ fullScreen: state.fullScreen, focused: state.focused === true, viewerFocused: state.viewerFocused === true });
      }
    }),
  onSelect: (listener) =>
    listen<SelectMessage>(SELECT_CHANNEL, (message) => {
      if (message && typeof message === 'object' && typeof message.session === 'string') listener({ session: message.session, shown: message.shown === true });
    }),
  onBadge: (listener) =>
    listen<BadgeMessage>(BADGE_CHANNEL, (message) => {
      if (message && typeof message === 'object' && typeof message.count === 'number' && typeof message.text === 'string') {
        listener({ count: message.count, text: message.text });
      }
    }),
  onViewer: (listener) =>
    listen<ViewerMessage>(VIEWER_CHANNEL, (message) => {
      const checked = viewerMessage(message);
      if (checked) listener(checked);
    }),
  onClaudeSearch: (listener) =>
    listen<ClaudeSearchMessage>(CLAUDE_SEARCH_CHANNEL, (message) => {
      if (message && typeof message === 'object' && typeof message.search === 'number') listener(message);
    }),
  ack(session, chars) {
    ipcRenderer.send(ACK_CHANNEL, session, chars);
  },
  pathForFile(file) {
    try {
      return webUtils.getPathForFile(file);
    } catch {
      return '';
    }
  },
};

contextBridge.exposeInMainWorld('mindal', api);
