// Orders a session's output around its snapshot. Main numbers the output chunks of an attached
// session; a snapshot carries the number of the last chunk it already contains. While a snapshot
// is on its way, output is held back; once it arrives, batches it already contains are dropped and
// the rest are written after it. No DOM here (unit-tested).
import type { OutputMessage } from '../preload/messages';

export type OutputBatch = Extract<OutputMessage, { kind: 'data' }>;

export class OutputGate {
  /** Number of the last chunk written to the terminal; null while a snapshot is awaited. */
  private seq: number | null = null;
  private held: OutputBatch[] = [];

  /** True while a snapshot is awaited. */
  get attaching(): boolean {
    return this.seq === null;
  }

  /** A snapshot was requested: hold output back until it arrives. */
  begin(): void {
    this.seq = null;
    this.held = [];
  }

  /** The snapshot (containing chunks up to `seq`) was written: returns the held batches to write after it. */
  ready(seq: number): OutputBatch[] {
    this.seq = seq;
    const held = this.held.splice(0);
    return held.filter((batch) => this.admit(batch));
  }

  /** A batch arrived: returns the batches to write now (none while attaching or when the snapshot has it). */
  push(batch: OutputBatch): OutputBatch[] {
    if (this.seq === null) {
      this.held.push(batch);
      return [];
    }
    return this.admit(batch) ? [batch] : [];
  }

  private admit(batch: OutputBatch): boolean {
    if (this.seq === null || batch.lastSeq <= this.seq) return false;
    this.seq = batch.lastSeq;
    return true;
  }
}
