// The settings window's page: the app settings, grouped, with a control per setting. A
// placeholder until the page is drawn (the plan's Task 4): it shows where the settings live.
import type { SettingsPageState } from '../preload/messages';

const api = window.mindal;
const root = document.getElementById('settings')!;

void api.invoke<SettingsPageState>('app.settings').then(
  (settings) => {
    root.textContent = settings.path;
  },
  (error: unknown) => {
    root.textContent = error instanceof Error ? error.message : String(error);
  },
);
