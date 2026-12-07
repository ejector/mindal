// Files dropped on the terminal: their paths are typed into the shown session, quoted for its
// shell, the way VS Code's terminal does it. No DOM here (unit-tested).

/** Characters a POSIX shell takes literally in a word. */
const POSIX_PLAIN = /^[A-Za-z0-9_\/.,:@%+=-]+$/;
/** Characters PowerShell takes literally in an argument. */
const POWERSHELL_PLAIN = /^[A-Za-z0-9_\\\/.:+-]+$/;

/**
 * A path quoted for the default shell of `platform`: as is when it has only plain characters,
 * else in single quotes (POSIX: `'\''` for a quote; PowerShell on Windows: `''`).
 */
export function quotePath(path: string, platform: string): string {
  if (platform === 'win32') return POWERSHELL_PLAIN.test(path) ? path : `'${path.replace(/'/g, "''")}'`;
  return POSIX_PLAIN.test(path) ? path : `'${path.replace(/'/g, `'\\''`)}'`;
}

/** The text typed for dropped files: their quoted paths, separated by spaces; empty paths are skipped. */
export function droppedPathsText(paths: string[], platform: string): string {
  return paths
    .filter((path) => path !== '')
    .map((path) => quotePath(path, platform))
    .join(' ');
}
