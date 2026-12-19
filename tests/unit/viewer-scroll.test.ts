// A file viewer's scroll position kept over a reload (src/main/viewer-scroll.ts): read and set in an
// isolated world of the viewer frame's target through a fake DevTools protocol debugger.
import { describe, expect, it } from 'vitest';
import { FrameScroll, reloadKeepingScroll, type DebuggerLike, type DebuggerMessageListener, type ScrollPosition } from '../../src/main/viewer-scroll';

const PAGE = 'mindal-view://abc/docs/plan.md';

/** A debugger over one window: its out-of-process frames by URL, each scrolled somewhere. */
class FakeDebugger implements DebuggerLike {
  attached = false;
  attaches = 0;
  readonly commands: Array<{ method: string; params?: Record<string, unknown>; sessionId?: string }> = [];
  private readonly listeners = new Set<DebuggerMessageListener>();

  constructor(readonly frames: Array<{ url: string; scroll: ScrollPosition; throws?: boolean }>) {}

  isAttached(): boolean {
    return this.attached;
  }

  attach(): void {
    if (this.attached) throw new Error('already attached');
    this.attached = true;
    this.attaches++;
  }

  detach(): void {
    this.attached = false;
  }

  on(_event: 'message', listener: DebuggerMessageListener): this {
    this.listeners.add(listener);
    return this;
  }

  removeListener(_event: 'message', listener: DebuggerMessageListener): this {
    this.listeners.delete(listener);
    return this;
  }

  async sendCommand(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<unknown> {
    if (!this.attached) throw new Error('not attached');
    this.commands.push({ method, params, sessionId });
    if (method === 'Target.setAutoAttach') {
      this.frames.forEach((frame, i) => {
        const event = { sessionId: `session-${i}`, targetInfo: { targetId: `frame-${i}`, type: 'iframe', url: frame.url } };
        for (const listener of this.listeners) listener({}, 'Target.attachedToTarget', event, '');
      });
      return {};
    }
    const frame = this.frames[Number(sessionId?.slice('session-'.length))];
    if (!frame) throw new Error('no such session');
    if (method === 'Page.createIsolatedWorld') return { executionContextId: 7 };
    if (method === 'Runtime.evaluate') {
      if (frame.throws) return { result: {}, exceptionDetails: { text: 'threw' } };
      const expression = String(params?.expression);
      const scrollTo = /^window\.scrollTo\((-?\d+), (-?\d+)\)$/.exec(expression);
      if (scrollTo) {
        frame.scroll = { x: Number(scrollTo[1]), y: Number(scrollTo[2]) };
        return { result: { type: 'undefined' } };
      }
      return { result: { type: 'object', value: [frame.scroll.x, frame.scroll.y] } };
    }
    throw new Error(`unexpected ${method}`);
  }
}

describe('FrameScroll', () => {
  it("reads and sets the scroll position of the frame showing a URL, in an isolated world, the debugger attached only meanwhile", async () => {
    const debug = new FakeDebugger([
      { url: 'mindal-view://other/x.md', scroll: { x: 0, y: 99 } },
      { url: PAGE, scroll: { x: 3, y: 1500 } },
    ]);
    const scroll = new FrameScroll(debug);
    expect(await scroll.read(PAGE)).toEqual({ x: 3, y: 1500 });
    expect(debug.attached).toBe(false);
    expect(await scroll.write(PAGE, { x: 0, y: 420.4 })).toBe(true);
    expect(debug.frames[1]!.scroll).toEqual({ x: 0, y: 420 });
    expect(debug.frames[0]!.scroll).toEqual({ x: 0, y: 99 });
    expect(debug.attached).toBe(false);
    // Every evaluation ran in the isolated world made for it, in the frame's own session.
    const evaluations = debug.commands.filter((c) => c.method === 'Runtime.evaluate');
    expect(evaluations.map((c) => [c.sessionId, c.params?.contextId])).toEqual([
      ['session-1', 7],
      ['session-1', 7],
    ]);
    expect(debug.commands.find((c) => c.method === 'Page.createIsolatedWorld')?.params).toMatchObject({ frameId: 'frame-1' });
  });

  it('answers null or false, never throws: no such frame, a failing evaluation, the debugger already in use', async () => {
    const debug = new FakeDebugger([{ url: PAGE, scroll: { x: 0, y: 10 }, throws: true }]);
    const scroll = new FrameScroll(debug);
    expect(await scroll.read('mindal-view://abc/none.md')).toBeNull();
    expect(await scroll.read(PAGE)).toBeNull();
    expect(await scroll.write(PAGE, { x: 0, y: 5 })).toBe(false);
    // Attached by someone else: used, and left attached.
    debug.frames[0]!.throws = false;
    debug.attach();
    expect(await scroll.read(PAGE)).toEqual({ x: 0, y: 10 });
    expect(debug.attached).toBe(true);
  });

  it('runs one step at a time', async () => {
    const debug = new FakeDebugger([{ url: PAGE, scroll: { x: 0, y: 10 } }]);
    const scroll = new FrameScroll(debug);
    // Two steps at once would attach twice (the fake throws on that).
    const answers = await Promise.all([scroll.read(PAGE), scroll.write(PAGE, { x: 0, y: 20 }), scroll.read(PAGE)]);
    expect(answers).toEqual([{ x: 0, y: 10 }, true, { x: 0, y: 20 }]);
    expect(debug.attaches).toBe(3);
  });
});

describe('reloadKeepingScroll', () => {
  function setup(position: ScrollPosition | null, reloads = true) {
    const steps: string[] = [];
    let settle: (loaded: boolean) => void = () => undefined;
    const loaded = new Promise<boolean>((resolve) => (settle = resolve));
    const written: ScrollPosition[] = [];
    const options = {
      url: PAGE,
      scroll: {
        read: async () => (steps.push('read'), position),
        write: async (_url: string, at: ScrollPosition) => (steps.push('write'), written.push(at), true),
      },
      reload: () => (steps.push('reload'), reloads),
      waitForLoad: () => (steps.push('wait'), { loaded, cancel: () => (steps.push('cancel'), settle(false)) }),
    };
    return { options, steps, written, settle };
  }

  it('reads the position, waits for the load from before the reload, then sets it again', async () => {
    const { options, steps, written, settle } = setup({ x: 0, y: 1500 });
    expect(await reloadKeepingScroll(options)).toBe(true);
    expect(steps).toEqual(['read', 'wait', 'reload']);
    settle(true);
    await expect.poll(() => written).toEqual([{ x: 0, y: 1500 }]);
  });

  it('only reloads a page at its top or whose position could not be read; sets nothing after a failed load', async () => {
    for (const position of [{ x: 0, y: 0 }, null]) {
      const { options, steps } = setup(position);
      expect(await reloadKeepingScroll(options)).toBe(true);
      expect(steps).toEqual(['read', 'wait', 'reload', 'cancel']);
    }
    const failed = setup({ x: 0, y: 30 });
    expect(await reloadKeepingScroll(failed.options)).toBe(true);
    failed.settle(false);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(failed.written).toEqual([]);
    // A frame that could not reload.
    const refused = setup({ x: 0, y: 30 }, false);
    expect(await reloadKeepingScroll(refused.options)).toBe(false);
    expect(refused.steps).toEqual(['read', 'wait', 'reload', 'cancel']);
  });
});
