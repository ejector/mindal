// Files that come with the app: its `resources/` folder (icons) and the program `mindal-host`.
import { join } from 'node:path';
import { app } from 'electron';
import { HOST_PROGRAM_NAME } from '../core/host-files';

/** The absolute path of `resources/<name>`. */
export function resourcePath(name: string): string {
  return join(app.getAppPath(), 'resources', name);
}

/** `mindal-host`: beside app.asar in a packaged app (a program inside it could not be started), else where the build puts it. */
export function hostProgram(): string {
  return app.isPackaged ? join(process.resourcesPath, HOST_PROGRAM_NAME) : join(app.getAppPath(), 'out', 'host', HOST_PROGRAM_NAME);
}
