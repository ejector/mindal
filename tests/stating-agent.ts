// A program that states its status to the terminal (OSC 7501) as Claude Code, Codex and Kiro CLI do:
// a bash script that states what a test writes into its FIFO.
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { appendFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { RunCore } from './run-core-process';

/**
 * Writes the script (run it as `/bin/bash <path> <fifo> [<app>]`): it prints `agent <pid>`, then
 * states each line of the FIFO (`working`, `working:id=build`) and prints `said <n>` after it, so a
 * test sees when the report has been read.
 */
export function writeStatingScript(path: string): void {
  writeFileSync(
    path,
    [
      'exec 3<>"$1"',
      'echo "agent $$"',
      'n=0',
      'while IFS= read -r state <&3; do',
      '  n=$((n+1))',
      `  printf '\\033]7501;state=%s:app=%s\\033\\\\said %s\\n' "$state" "\${2:-claude-code}" "$n"`,
      'done',
      '',
    ].join('\n'),
  );
}

let counter = 0;

/** The script as the program of an `--exec` session of a run-core. */
export class StatingAgent {
  private said = 0;
  private constructor(
    private readonly core: RunCore,
    readonly id: string,
    private readonly fifo: string,
  ) {}

  /** Starts it in a new session; its files go into `folder`. */
  static async start(core: RunCore, folder: string, app: 'claude-code' | 'codex' | 'kiro-cli'): Promise<StatingAgent> {
    const name = `stating-${++counter}`;
    const [script, fifo] = [join(folder, `${name}.sh`), join(folder, `${name}.fifo`)];
    writeStatingScript(script);
    execFileSync('mkfifo', [fifo]);
    const made = await core.cli(['session', 'new', '--workspace', 'default', '--name', name, '--exec', `/bin/bash '${script}' '${fifo}' ${app}`]);
    if (made.code !== 0) throw new Error(made.stderr);
    const agent = new StatingAgent(core, made.stdout.trim(), fifo);
    await agent.shows(/^agent \d+$/m);
    return agent;
  }

  /** States these, one after another; resolves when Mindal has read them. */
  async state(...states: string[]): Promise<void> {
    for (const state of states) {
      await appendFile(this.fifo, `${state}\n`);
      await this.shows(new RegExp(`said ${++this.said}$`, 'm'));
    }
  }

  private async shows(pattern: RegExp): Promise<void> {
    const until = Date.now() + 15_000;
    for (;;) {
      const text = (await this.core.cli(['session', 'read', this.id])).stdout;
      if (pattern.test(text)) return;
      if (Date.now() > until) throw new Error(`${String(pattern)} not in:\n${text}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
}
