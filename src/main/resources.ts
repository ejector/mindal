// Files of the app's `resources/` folder (icons), next to the built app.
import { join } from 'node:path';
import { app } from 'electron';

/** The absolute path of `resources/<name>`. */
export function resourcePath(name: string): string {
  return join(app.getAppPath(), 'resources', name);
}
