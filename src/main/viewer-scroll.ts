// The scroll position of a file viewer's page kept over the reload after its file changed
// (`app.reloadViewer`). Chromium restores no scroll position on a reload of a page with an opaque
// origin, and a file page has one (its sandbox has no `allow-same-origin`), so main reads the
// position before the reload and sets it again once the new document is there, and once more when
// the page has loaded, unless the reader has given the page input by then. A file page may run no
// scripts at all (no `--js`), and a page that runs them must neither see nor change this: both
// steps run through the DevTools protocol (`webContents.debugger`) in an isolated world of the
// viewer frame's target (an out-of-process frame, found by its URL). The debugger is attached only
// for a step and detached after it. No Electron values here (unit-tested over a fake debugger).

/** The parts of Electron's `Debugger` (`webContents.debugger`) used here. */
export interface DebuggerLike {
  isAttached(): boolean;
  attach(protocolVersion?: string): void;
  detach(): void;
  sendCommand(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<unknown>;
  on(event: 'message', listener: DebuggerMessageListener): unknown;
  removeListener(event: 'message', listener: DebuggerMessageListener): unknown;
}

export type DebuggerMessageListener = (event: unknown, method: string, params: unknown, sessionId: string) => void;

/** A page's scroll position in CSS pixels. */
export interface ScrollPosition {
  x: number;
  y: number;
}

/** The isolated world main's steps run in (the page's own scripts never see it). */
const WORLD_NAME = 'mindal-viewer-scroll';

/** The variable of that world with the place a page still loading is to be put back to. */
const PENDING_PLACE = 'mindalPlace';

/** How long one step may take before it gives up (a frame that never answers). */
const STEP_TIMEOUT_MS = 3000;

interface AttachedTarget {
  sessionId: string;
  targetInfo: { targetId: string; type: string; url: string };
}

function isAttachedTarget(value: unknown): value is AttachedTarget {
  const v = value as Partial<AttachedTarget> | null;
  return (
    !!v &&
    typeof v.sessionId === 'string' &&
    !!v.targetInfo &&
    typeof v.targetInfo.targetId === 'string' &&
    typeof v.targetInfo.type === 'string' &&
    typeof v.targetInfo.url === 'string'
  );
}

/**
 * Reads and sets the scroll position of the window's viewer frames through one webContents'
 * debugger. Steps run one at a time; a step that fails (no such frame, the debugger taken, a
 * timeout) answers null or false and never throws.
 */
export class FrameScroll {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly debug: DebuggerLike,
    private readonly timeoutMs = STEP_TIMEOUT_MS,
  ) {}

  /**
   * The reader's place in the viewer frame showing `url`, or null: its scroll position, or the place a
   * page still loading is to be put back to (`restoreExpression`).
   */
  read(url: string): Promise<ScrollPosition | null> {
    return this.step(url, async (evaluate) => {
      const value = await evaluate(`globalThis.${PENDING_PLACE} ?? [window.scrollX, window.scrollY]`);
      if (!Array.isArray(value) || value.length !== 2) return null;
      const [x, y] = value as unknown[];
      return typeof x === 'number' && typeof y === 'number' && Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
    }).then((result) => result ?? null);
  }

  /**
   * Puts the page of the viewer frame showing `url` back to `position`, now and once more when it
   * has loaded (`restoreExpression`); false when it could not.
   */
  write(url: string, position: ScrollPosition): Promise<boolean> {
    return this.step(url, async (evaluate) => {
      await evaluate(restoreExpression(position));
      return true;
    }).then((result) => result ?? false);
  }

  /** Runs `run` in an isolated world of the frame showing `url`, after the steps before it. */
  private step<T>(url: string, run: (evaluate: (expression: string) => Promise<unknown>) => Promise<T>): Promise<T | null> {
    // The next step waits for this one to end: its answer, its failure or its timeout, after which
    // its debugger is detached (a frame that never answers never holds the steps after it).
    const work = this.queue.then(() => this.bounded(url, run));
    this.queue = work.catch(() => null);
    return work.catch(() => null);
  }

  /** `inFrame` given `timeoutMs`: on a timeout it ends (null), its debugger detached at once. */
  private bounded<T>(url: string, run: (evaluate: (expression: string) => Promise<unknown>) => Promise<T>): Promise<T | null> {
    return new Promise<T | null>((resolve, reject) => {
      let end: () => void = () => undefined;
      const timer = setTimeout(() => {
        // Detaching makes Chromium reject the commands still pending; the step answers now anyway.
        end();
        resolve(null);
      }, this.timeoutMs);
      this.inFrame(url, run, (release) => (end = release)).then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        (error: unknown) => {
          clearTimeout(timer);
          reject(error instanceof Error ? error : new Error(String(error)));
        },
      );
    });
  }

  /**
   * Runs `run` in the frame showing `url`. `onRelease` gets the step's cleanup (the listener
   * removed, the debugger detached when this step attached it): it runs once, at the step's end or
   * at its timeout, so a timed-out step never detaches the debugger of a step after it.
   */
  private async inFrame<T>(
    url: string,
    run: (evaluate: (expression: string) => Promise<unknown>) => Promise<T>,
    onRelease: (release: () => void) => void,
  ): Promise<T | null> {
    const debug = this.debug;
    const targets: AttachedTarget[] = [];
    const listener: DebuggerMessageListener = (_event, method, params) => {
      if (method === 'Target.attachedToTarget' && isAttachedTarget(params)) targets.push(params);
    };
    const attachedHere = !debug.isAttached();
    if (attachedHere) debug.attach('1.3');
    debug.on('message', listener);
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      debug.removeListener('message', listener);
      if (attachedHere) {
        try {
          debug.detach();
        } catch {
          // already detached (the window closed)
        }
      }
    };
    onRelease(release);
    try {
      // The frames already out of process are attached at once (their events come before the answer).
      await debug.sendCommand('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
      const target = targets.find((t) => t.targetInfo.type === 'iframe' && t.targetInfo.url === url);
      if (!target) return null;
      const world = (await debug.sendCommand('Page.createIsolatedWorld', { frameId: target.targetInfo.targetId, worldName: WORLD_NAME }, target.sessionId)) as {
        executionContextId?: unknown;
      };
      if (typeof world?.executionContextId !== 'number') return null;
      const contextId = world.executionContextId;
      const evaluate = async (expression: string): Promise<unknown> => {
        const answer = (await debug.sendCommand('Runtime.evaluate', { expression, contextId, returnByValue: true }, target.sessionId)) as {
          result?: { value?: unknown };
          exceptionDetails?: unknown;
        };
        if (answer?.exceptionDetails !== undefined) throw new Error('the expression threw');
        return answer?.result?.value;
      };
      return await run(evaluate);
    } finally {
      release();
    }
  }
}

/**
 * What `FrameScroll.write` runs in the page: scrolls to `position` at once (never gliding, whatever
 * the page's `scroll-behavior`) and, in a page that still loads, again at its `load`: what comes late
 * above the place, such as a picture without a height, moves it. Any input of the reader's before
 * that ends it: the page is theirs then (not a modifier key alone: it may begin a shortcut of the
 * app's, such as Next Session). The listeners stay after the debugger is detached, also in
 * a page that runs no scripts of its own. Until the load or the reader's input the
 * place stands in `PENDING_PLACE`, where the next reload reads it: when the file changes again, the
 * page may have been moved by what has come, or be too short for it.
 */
function restoreExpression({ x, y }: ScrollPosition): string {
  return `(() => {
    const scroll = () => window.scrollTo({ left: ${x}, top: ${y}, behavior: 'instant' });
    scroll();
    if (document.readyState === 'complete') return;
    globalThis.${PENDING_PLACE} = [${x}, ${y}];
    const inputs = ['wheel', 'touchstart', 'pointerdown', 'keydown'];
    const end = (event) => {
      if (['Meta', 'Control', 'Shift', 'Alt'].includes(event.key)) return;
      for (const type of inputs) window.removeEventListener(type, end, true);
      window.removeEventListener('load', loaded);
      delete globalThis.${PENDING_PLACE};
    };
    const loaded = (event) => {
      end(event);
      scroll();
    };
    for (const type of inputs) window.addEventListener(type, end, { capture: true, passive: true });
    window.addEventListener('load', loaded);
  })()`;
}

/** A wait for a frame's next document, started before its reload (`waitForDocument`). */
export interface DocumentWait {
  /** True once the new document is parsed (`dom-ready`), false when the load failed or took too long. */
  ready: Promise<boolean>;
  /** Stops waiting (the reload did not start). */
  cancel(): void;
}

export interface ReloadKeepingScroll {
  scroll: Pick<FrameScroll, 'read' | 'write'>;
  /** The URL the frame shows (the opened file's viewer URL). */
  url: string;
  /** Reloads the frame; false when it could not. */
  reload(): boolean;
  /** Starts waiting for the frame's next document (before `reload`, so it is never missed). */
  waitForDocument(): DocumentWait;
}

/**
 * Reloads a viewer frame and puts its page back where it was scrolled: the position read before
 * the reload is set again once the new document is there (`FrameScroll.write`; in the background:
 * the answer is the reload's). A page at its top, or whose position could not be read, is only reloaded.
 */
export async function reloadKeepingScroll(options: ReloadKeepingScroll): Promise<boolean> {
  const position = await options.scroll.read(options.url).catch(() => null);
  const wait = options.waitForDocument();
  let reloaded = false;
  try {
    reloaded = options.reload();
  } catch {
    reloaded = false;
  }
  if (!reloaded || position === null || (position.x === 0 && position.y === 0)) {
    wait.cancel();
    return reloaded;
  }
  void wait.ready.then((ready) => (ready ? options.scroll.write(options.url, position) : false)).catch(() => false);
  return true;
}
