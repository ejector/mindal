// Where a conversation found by the search opens (`app.openClaude`): the workspace of its folder,
// and the folders' real paths, looked up without waiting for a folder that does not answer. No
// Electron.
import { realpath, stat } from 'node:fs/promises';
import { posix, win32 } from 'node:path';
import type { Workspace, WorkspaceId } from '../core/types';

/** How long the folders of one opening may take to answer. */
const FOLDERS_WAIT_MS = 1000;

/** A path's parts from the root down, as the OS compares them (Windows ignores case). */
function partsOf(path: string, platform: NodeJS.Platform): string[] {
  const windows = platform === 'win32';
  const normal = windows ? win32.normalize(path).toLowerCase() : posix.normalize(path);
  return normal.split(windows ? '\\' : '/').filter((part) => part !== '');
}

/**
 * The workspace a conversation of `folder` (null when unknown) opens in: the one whose folder is
 * the same or the closest parent, the selected one, then the first, when several share it. Without
 * one, the selected workspace; null when none is selected. A workspace may be listed under several
 * paths of its folder (its real one and the one it was given).
 */
export function workspaceFor(
  folder: string | null,
  workspaces: readonly Pick<Workspace, 'id' | 'cwd'>[],
  selected: WorkspaceId | null,
  platform: NodeJS.Platform = process.platform,
): WorkspaceId | null {
  const current = workspaces.find((ws) => ws.id === selected)?.id ?? null;
  if (folder === null) return current;
  const wanted = partsOf(folder, platform);
  let best: WorkspaceId | null = null;
  let depth = -1;
  for (const { id, cwd } of workspaces) {
    const parts = partsOf(cwd, platform);
    if (parts.length > wanted.length || parts.some((part, i) => part !== wanted[i])) continue;
    if (parts.length > depth || (parts.length === depth && id === current)) {
      best = id;
      depth = parts.length;
    }
  }
  return best ?? current;
}

/** A folder's real path; null when there is no such folder. */
async function realFolder(folder: string): Promise<string | null> {
  try {
    const real = await realpath(folder);
    return (await stat(real)).isDirectory() ? real : null;
  } catch {
    return null;
  }
}

/**
 * Looks up folders' real paths. A folder on a dead network share answers after minutes, and each
 * lookup holds one of the few threads Node reads files with: one lookup runs at a time, for all
 * calls together, and none starts while an earlier one has no answer yet.
 */
export class FolderPaths {
  /** The lookup under way. */
  private running: { folder: string; path: Promise<string | null> } | null = null;

  constructor(
    private readonly waitMs = FOLDERS_WAIT_MS,
    private readonly lookup: (folder: string) => Promise<string | null> = realFolder,
  ) {}

  /** The real path of each folder, null for one that does not exist; those that did not answer in time are left out. */
  async resolve(folders: readonly string[]): Promise<Map<string, string | null>> {
    const paths = new Map<string, string | null>();
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<undefined>((resolve) => (timer = setTimeout(() => resolve(undefined), this.waitMs)));
    let isLate = false;
    void late.then(() => (isLate = true));
    for (const folder of new Set(folders)) {
      // A lookup of an earlier call first, unless it is of this folder.
      while (!isLate && this.running && this.running.folder !== folder) await Promise.race([this.running.path, late]);
      if (isLate) break;
      const path = await Promise.race([this.ask(folder), late]);
      if (path === undefined) break;
      paths.set(folder, path);
    }
    clearTimeout(timer);
    return paths;
  }

  private ask(folder: string): Promise<string | null> {
    this.running ??= { folder, path: this.lookup(folder).finally(() => (this.running = null)) };
    return this.running.path;
  }
}
