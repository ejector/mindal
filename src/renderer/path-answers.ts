// Main's answers about the paths printed in one terminal (`app.findPaths`), kept so that a row
// redrawn by busy output has its links at once: a kept answer is given whatever its age, and one
// older than `FRESH_MS` is asked for again meanwhile. No DOM (unit-tested).
import type { PathKind } from '../core/terminal-links';

/** An answer younger than this is not asked for again. */
export const FRESH_MS = 2000;
/** The most answers kept; the oldest go first. */
export const MAX_ANSWERS = 2000;

export interface PathAnswersOptions {
  /** Asks main what each path names (`app.findPaths`). */
  ask(paths: string[]): Promise<Array<PathKind | null>>;
  /** An answer came that gives other links than before: ask `get` again. */
  changed(): void;
  now(): number;
}

export class PathAnswers {
  /** In the order they came. */
  private readonly answers = new Map<string, { kind: PathKind | null; at: number }>();
  /** The paths main is being asked about. */
  private readonly asked = new Set<string>();

  constructor(private readonly options: PathAnswersOptions) {}

  /**
   * What each path names as far as it is known now (null for nothing and for not known yet);
   * missing and old answers are asked for, and `changed` tells when one of them differs.
   */
  get(paths: readonly string[]): Array<PathKind | null> {
    const now = this.options.now();
    const missing = [...new Set(paths)].filter((path) => {
      const answer = this.answers.get(path);
      return !this.asked.has(path) && (answer === undefined || now - answer.at >= FRESH_MS);
    });
    if (missing.length > 0) void this.ask(missing);
    return paths.map((path) => this.answers.get(path)?.kind ?? null);
  }

  private async ask(paths: string[]): Promise<void> {
    for (const path of paths) this.asked.add(path);
    let found: Array<PathKind | null>;
    try {
      found = await this.options.ask(paths);
    } catch {
      return; // the session closed meanwhile; else the next `get` asks again
    } finally {
      for (const path of paths) this.asked.delete(path);
    }
    const at = this.options.now();
    let changed = false;
    paths.forEach((path, i) => {
      const kind = found[i] ?? null;
      if ((this.answers.get(path)?.kind ?? null) !== kind) changed = true;
      this.answers.delete(path); // the newest answers are the last ones
      this.answers.set(path, { kind, at });
    });
    for (const path of this.answers.keys()) {
      if (this.answers.size <= MAX_ANSWERS) break;
      this.answers.delete(path);
    }
    if (changed) this.options.changed();
  }
}
