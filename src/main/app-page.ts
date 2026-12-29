// The window's own page: the built `index.html`, or the Vite dev server's page under `npm run dev`
// (`ELECTRON_RENDERER_URL`, honoured only when not packaged). `window.ts` loads it and allows no
// other page in the window; `ipc.ts` answers only this page. No Electron here (unit-tested).
import { join, posix, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { EnvVars } from '../core/shell-env';

export type AppPage = { kind: 'file'; path: string } | { kind: 'url'; url: string };

/** The page to load; `mainDir` is the folder of the built main script (`out/main`). */
export function appPage(isPackaged: boolean, env: EnvVars, mainDir: string): AppPage {
  const devUrl = isPackaged ? undefined : env.ELECTRON_RENDERER_URL;
  return devUrl ? { kind: 'url', url: devUrl } : { kind: 'file', path: join(mainDir, '../renderer/index.html') };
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

/**
 * The permissions the app's page may be granted (none: it shows notifications, reads the clipboard
 * and goes full screen through main, never through a web permission).
 */
export const APP_PAGE_PERMISSIONS: ReadonlySet<string> = new Set<string>();

/**
 * Whether a permission request or check (`session.setPermissionRequestHandler`,
 * `setPermissionCheckHandler`) is granted: only to the app's page and only one it needs
 * (`APP_PAGE_PERMISSIONS`). Every other frame (a viewer's page, a frame nested in it) gets none:
 * Electron grants every request without a handler.
 */
export function permissionGranted(page: AppPage, permission: string, requestingUrl: string | undefined): boolean {
  return requestingUrl !== undefined && isAppPage(page, requestingUrl) && APP_PAGE_PERMISSIONS.has(permission);
}
