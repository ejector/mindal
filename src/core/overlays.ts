// Overlays: programs that run over a session's terminal for now, one per session. Each has a
// process and a terminal of its own in the `SessionHost`, under an ID of its own (`ov_…`), and is no
// session: the Model knows only what is shown (`Session.overlay`, never saved), and the reports of
// its terminal (title, folder, command marks) go nowhere. It goes when its program ends, when it is
// closed, and with its session. Mindal never leaves one behind: a quit ends them all, and the next
// start ends what a killed Mindal left (`core.ts`).
import { newId } from './ids';
import { optionalCwd, optionalString, requiredString, type Model, type Params } from './model';
import { MindalError, SHUTTING_DOWN, type Overlay, type OverlayEnd, type OverlayId, type Session, type SessionId } from './protocol';
import { isDirectory, type SessionHost, type SessionHostEvents } from './session-host';

/** Who waits for the end of an overlay (`block`). */
interface Waiter {
  resolve(end: OverlayEnd): void;
  reject(error: Error): void;
}

interface OpenOverlay {
  readonly session: SessionId;
  overlay: Overlay;
  waiter: Waiter | null;
}

function optionalFlag(params: Params, key: string): boolean {
  const value = params?.[key] ?? false;
  if (typeof value !== 'boolean') throw new MindalError('invalid_params', `${key} must be true or false`);
  return value;
}

export class Overlays {
  /** By the session that each covers. */
  private readonly opened = new Map<SessionId, OpenOverlay>();
  /** IDs of this run: a late key press names the overlay that it was meant for, never a newer one. */
  private readonly usedIds = new Set<OverlayId>();
  private readonly events: SessionHostEvents = {
    onExit: (id, exitCode) => this.exited(id, exitCode),
    onLetAlone: (id) => this.lost(id),
  };

  constructor(
    private readonly model: Model,
    private readonly host: SessionHost,
    private readonly isStopping: () => boolean,
  ) {}

  /**
   * `{session, workspace?, command, cwd?, wait?, name?}`: runs a command line over a session, by
   * default in the session's present folder; a `cwd` that is no existing folder is refused. `busy`
   * while another one runs there; one that waits for a key is replaced.
   */
  open(params: Params): Session {
    // Only `true` gets to `openAndWait`: anything else that is no flag is refused here.
    optionalFlag(params, 'block');
    this.start(params, null);
    return this.model.resolveSession(params);
  }

  /**
   * The same with `block`: resolves when that program ends, or the overlay is closed before. An
   * aborted `signal` gives up the wait, not the overlay.
   */
  openAndWait(params: Params, signal?: AbortSignal): Promise<OverlayEnd> {
    return new Promise((resolve, reject) => {
      if (optionalFlag(params, 'wait')) throw new MindalError('invalid_params', 'Give either wait or block, not both');
      const giveUp = (): void => {
        opened.waiter = null;
        reject(signal?.reason instanceof Error ? signal.reason : new MindalError('internal', 'The wait was cancelled'));
      };
      const opened = this.start(params, {
        resolve: (end) => {
          signal?.removeEventListener('abort', giveUp);
          resolve(end);
        },
        reject,
      });
      if (signal?.aborted) giveUp();
      else signal?.addEventListener('abort', giveUp, { once: true });
    });
  }

  private start(params: Params, waiter: Waiter | null): OpenOverlay {
    const session = this.model.resolveSession(params);
    const command = requiredString(params, 'command');
    const wait = optionalFlag(params, 'wait');
    const name = optionalString(params, 'name') ?? null;
    const given = optionalCwd(params);
    // The home folder instead, as for a session's folder that is gone, would be a place nobody meant.
    if (given !== undefined && !isDirectory(given)) throw new MindalError('invalid_params', `cwd is not an existing folder: ${given}`);
    const cwd = given ?? session.cwd;
    if (this.isStopping()) throw new MindalError('internal', SHUTTING_DOWN);
    const present = this.opened.get(session.id);
    if (present?.overlay.state === 'running') {
      throw new MindalError('busy', `Session ${session.id} has an overlay already: ${present.overlay.name ?? present.overlay.command}`);
    }
    if (present) this.drop(present);

    const id = newId('ov', (candidate) => this.usedIds.has(candidate));
    this.usedIds.add(id);
    const opened: OpenOverlay = { session: session.id, overlay: { id, command, name, wait, state: 'running', exitCode: null }, waiter };
    this.opened.set(session.id, opened);
    const covered = this.host.get(session.id);
    this.host.start({
      id,
      workspace: session.workspace,
      cwd,
      mode: 'exec',
      exec: command,
      shell: null,
      covers: { session: session.id, events: this.events, size: covered && { cols: covered.cols, rows: covered.rows } },
    });
    // Whoever hears of it finds its terminal.
    this.model.setOverlay(session.id, opened.overlay);
    return opened;
  }

  /**
   * `{session, workspace?, overlay?}`: closes a session's overlay with its program and everything it
   * started; with an ID (`overlay`) only that one. Without one nothing happens, as for `view.close`.
   */
  close(params: Params): Session {
    const { id } = this.model.resolveSession(params);
    const only = optionalString(params, 'overlay');
    const opened = this.opened.get(id);
    if (opened && (only === undefined || opened.overlay.id === only)) this.remove(opened, { exitCode: null, closed: true });
    return this.model.resolveSession({ session: id });
  }

  /** The covered session was closed. */
  sessionClosed(id: SessionId): void {
    const opened = this.opened.get(id);
    if (opened) this.remove(opened, { exitCode: null, closed: true });
  }

  /** Mindal goes: every overlay ends, whatever becomes of the sessions. */
  end(): void {
    for (const opened of [...this.opened.values()]) {
      opened.waiter?.reject(new MindalError('internal', SHUTTING_DOWN));
      opened.waiter = null;
      this.remove(opened, { exitCode: null, closed: true });
    }
  }

  private find(id: OverlayId): OpenOverlay | undefined {
    return [...this.opened.values()].find((opened) => opened.overlay.id === id);
  }

  /** Its program has ended. One that never ran stays too: a mistyped command would only flash. */
  private exited(id: OverlayId, exitCode: number): void {
    const opened = this.find(id);
    if (!opened) return;
    const program = this.host.get(id);
    if (program?.isLost) return this.lost(id);
    const stays = opened.overlay.wait || program?.hasRun === false;
    if (stays && !opened.waiter) this.waitForKey(opened, exitCode);
    else this.remove(opened, { exitCode, closed: false });
  }

  /**
   * Its process is gone, or cannot be used any more, and the terminal says so. Nobody knows how its
   * program ended; one that may still run is ended once the overlay is closed.
   */
  private lost(id: OverlayId): void {
    const opened = this.find(id);
    if (!opened) return;
    if (opened.overlay.wait) this.waitForKey(opened, null);
    else this.remove(opened, { exitCode: null, closed: true });
  }

  private waitForKey(opened: OpenOverlay, exitCode: number | null): void {
    const { id } = opened.overlay;
    const ended = exitCode === null ? 'Program lost' : `Program exited (code ${exitCode})`;
    this.host.get(id)?.notice(`\r\n[${ended}. Press any key to close]`);
    opened.overlay = { ...opened.overlay, state: 'exited', exitCode };
    this.model.setOverlay(opened.session, opened.overlay);
  }

  private remove(opened: OpenOverlay, end: OverlayEnd): void {
    this.drop(opened);
    this.model.setOverlay(opened.session, null);
    opened.waiter?.resolve(end);
  }

  private drop({ session, overlay }: OpenOverlay): void {
    this.opened.delete(session);
    void this.host.close(overlay.id);
  }
}
