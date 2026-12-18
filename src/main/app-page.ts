// The app's pages: the main window's (`index.html`) and the settings window's (`settings.html`),
// built, or the Vite dev server's under `npm run dev` (`ELECTRON_RENDERER_URL`, honoured only when
// not packaged). `window.ts` and `settings-window.ts` load one each and allow no other page in
// their window; `ipc.ts` answers only these pages. No Electron here (unit-tested).
import { join, posix, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { EnvVars } from '../core/shell-env';

export type AppPage = { kind: 'file'; path: string } | { kind: 'url'; url: string };

/** A page of the app: the main window's or the settings window's. */
export type AppPageName = 'index' | 'settings';

/** The page to load; `mainDir` is the folder of the built main script (`out/main`). */
export function appPage(isPackaged: boolean, env: EnvVars, mainDir: string, name: AppPageName = 'index'): AppPage {
  const devUrl = isPackaged ? undefined : env.ELECTRON_RENDERER_URL;
  if (devUrl) return { kind: 'url', url: name === 'index' ? devUrl : `${devUrl.replace(/\/+$/, '')}/${name}.html` };
  return { kind: 'file', path: join(mainDir, `../renderer/${name}.html`) };
}

/**
 * Whether `url` (a frame's URL) is the app's page: the same file (query and fragment ignored), or
 * for the dev server the same origin.
 */
export function isAppPage(page: AppPage, url: string, platform: NodeJS.Platform = process.platform): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (page.kind === 'url') {
    try {
      return parsed.origin === new URL(page.url).origin;
    } catch {
      return false;
    }
  }
  if (parsed.protocol !== 'file:') return false;
  const windows = platform === 'win32';
  const { resolve } = windows ? win32 : posix;
  let path: string;
  try {
    path = resolve(fileURLToPath(parsed, { windows }));
  } catch {
    return false; // a file URL with a host (not a local file)
  }
  const expected = resolve(page.path);
  return windows ? path.toLowerCase() === expected.toLowerCase() : path === expected;
}
