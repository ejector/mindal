// Preload: the API the renderer sees as `window.mindal`.
// `invoke`, `onEvent` and `onOutput` are added in Task 8.
import { contextBridge } from 'electron';
import type { MindalApi } from './api';

const api: MindalApi = {
  platform: process.platform,
};

contextBridge.exposeInMainWorld('mindal', api);
