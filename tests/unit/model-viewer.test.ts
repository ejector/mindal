// The Model's viewers (`openViewer`, `closeViewer`, `bumpViewer`): a page shown over a session's
// terminal, live only.
import { describe, expect, it } from 'vitest';
import { Model } from '../../src/core/model';
import { MindalError, type ErrorCode, type EventMessage, type SessionId } from '../../src/core/protocol';

function setup() {
  const model = new Model({ defaultCwd: '/home/u', now: () => 1000 });
  const events: EventMessage[] = [];
  model.subscribe((e) => events.push(e));
  const ws = model.createWorkspace({ name: 'w', cwd: '/w' });
  const add = (name: string, extra: Record<string, unknown> = {}): SessionId => model.createSession({ workspace: ws.id, name, ...extra }).id;
  const viewerEvents = (): EventMessage[] => events.filter((e) => e.event === 'session.viewer');
  return { model, events, ws, add, viewerEvents };
}

function expectError(fn: () => unknown, code: ErrorCode, message?: string): void {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(MindalError);
    expect((err as MindalError).code).toBe(code);
    if (message !== undefined) expect((err as MindalError).message).toBe(message);
    return;
  }
  throw new Error(`expected a ${code} error`);
}

describe('openViewer', () => {
  it('sets a new viewer at revision 1 and emits session.viewer with the session', () => {
    const { model, add, viewerEvents } = setup();
    const a = add('a');
    expect(model.getSession(a)!.viewer).toBeNull();
    const s = model.openViewer({ session: a, kind: 'markdown', target: '/w/plan.md' });
    expect(s.viewer).toEqual({ kind: 'markdown', target: '/w/plan.md', js: false, revision: 1, line: null, column: null });
    expect(model.getSession(a)!.viewer).toEqual(s.viewer);
    expect(viewerEvents()).toHaveLength(1);
    expect(viewerEvents()[0]!.data).toMatchObject({ id: a, viewer: s.viewer });
  });

  it('finds the session by name in its workspace', () => {
    const { model, ws, add } = setup();
    const a = add('a');
    const s = model.openViewer({ session: 'a', workspace: ws.name, kind: 'url', target: 'http://127.0.0.1:3000/' });
    expect(s.id).toBe(a);
    expect(s.viewer?.kind).toBe('url');
  });

  it('bumps the revision when the same target is opened again with the same js', () => {
    const { model, add, viewerEvents } = setup();
    const a = add('a');
    model.openViewer({ session: a, kind: 'html', target: '/w/r.html', js: true });
    const again = model.openViewer({ session: a, kind: 'html', target: '/w/r.html', js: true });
    expect(again.viewer).toEqual({ kind: 'html', target: '/w/r.html', js: true, revision: 2, line: null, column: null });
    expect(viewerEvents()).toHaveLength(2);
  });

  it('replaces the viewer for another target or another js', () => {
    const { model, add } = setup();
    const a = add('a');
    model.openViewer({ session: a, kind: 'html', target: '/w/r.html' });
    model.openViewer({ session: a, kind: 'html', target: '/w/r.html' });
    expect(model.openViewer({ session: a, kind: 'html', target: '/w/r.html', js: true }).viewer).toEqual({ kind: 'html', target: '/w/r.html', js: true, revision: 1, line: null, column: null });
    expect(model.openViewer({ session: a, kind: 'markdown', target: '/w/plan.md' }).viewer).toEqual({ kind: 'markdown', target: '/w/plan.md', js: false, revision: 1, line: null, column: null });
  });

  it('keeps the position of the last open of the same target, none included, also over a change of the file', () => {
    const { model, add } = setup();
    const a = add('a');
    const open = (extra: Record<string, unknown>) => model.openViewer({ session: a, kind: 'file', target: '/w/a.ts', ...extra }).viewer;
    expect(open({ line: 42, column: 7 })).toEqual({ kind: 'file', target: '/w/a.ts', js: false, revision: 1, line: 42, column: 7 });
    model.bumpViewer(a, '/w/a.ts');
    expect(model.getSession(a)!.viewer).toMatchObject({ revision: 2, line: 42, column: 7 });
    expect(open({ line: 5 })).toMatchObject({ revision: 3, line: 5, column: null });
    expect(open({})).toMatchObject({ revision: 4, line: null, column: null });
  });

  it('keeps the position of a text viewer, and has another kind replace it', () => {
    const { model, add } = setup();
    const a = add('a');
    const open = (extra: Record<string, unknown>) => model.openViewer({ session: a, kind: 'text', target: '/w/a.ts', ...extra }).viewer;
    expect(open({ line: 42, column: 7 })).toEqual({ kind: 'text', target: '/w/a.ts', js: false, revision: 1, line: 42, column: 7 });
    expect(open({ line: 5 })).toMatchObject({ revision: 2, line: 5, column: null });
    expect(() => open({ js: true })).toThrow('js applies to HTML files only');
    expect(open({ kind: 'file' })).toMatchObject({ kind: 'file', revision: 1, line: null });
  });

  it('keeps a diff viewer for another diff, whatever its title, and has another kind replace it', () => {
    const { model, add } = setup();
    const a = add('a');
    const open = (kind: string, target: string) => model.openViewer({ session: a, kind, target }).viewer;
    expect(open('diff', 'Changes')).toEqual({ kind: 'diff', target: 'Changes', js: false, revision: 1, line: null, column: null });
    expect(open('diff', 'Changes')).toMatchObject({ target: 'Changes', revision: 2 });
    expect(open('diff', 'Fixed')).toMatchObject({ target: 'Fixed', revision: 3 });
    expect(open('text', 'Fixed')).toMatchObject({ kind: 'text', revision: 1 });
    expect(open('diff', 'Fixed')).toMatchObject({ kind: 'diff', revision: 1 });
  });

  it('refuses a position that is not positive whole numbers, a column alone and a position in a URL', () => {
    const { model, add, viewerEvents } = setup();
    const a = add('a');
    const open = (extra: Record<string, unknown>) => () => model.openViewer({ session: a, kind: 'file', target: '/w/a.ts', ...extra });
    for (const line of [0, -1, 1.5, '4', Number.NaN]) expectError(open({ line }), 'invalid_params', 'line must be a positive whole number');
    expectError(open({ line: 1, column: 0 }), 'invalid_params', 'column must be a positive whole number');
    expectError(open({ column: 3 }), 'invalid_params', 'column needs a line');
    expectError(open({ kind: 'url', target: 'http://127.0.0.1/', line: 1 }), 'invalid_params', 'line applies to files only');
    expectError(open({ kind: 'diff', target: 'Changes', line: 1 }), 'invalid_params', 'line applies to files only');
    expect(viewerEvents()).toHaveLength(0);
  });

  it('is allowed on an exited session', () => {
    const { model, add } = setup();
    const a = add('a');
    model.setExited(a, 0);
    expect(model.openViewer({ session: a, kind: 'markdown', target: '/w/plan.md' }).viewer?.revision).toBe(1);
  });

  it('refuses a wrong kind, an empty target, a non-boolean js and js outside HTML', () => {
    const { model, add, viewerEvents } = setup();
    const a = add('a');
    expectError(() => model.openViewer({ session: a, kind: 'code', target: '/w/a.txt' }), 'invalid_params', 'kind must be one of: markdown, html, text, url, file, diff');
    expectError(() => model.openViewer({ session: a, kind: 'html', target: '' }), 'invalid_params', 'target is required');
    expectError(() => model.openViewer({ session: a, kind: 'html', target: '/w/r.html', js: 'yes' }), 'invalid_params', 'js must be true or false');
    expectError(() => model.openViewer({ session: a, kind: 'markdown', target: '/w/p.md', js: true }), 'invalid_params', 'js applies to HTML files only');
    expectError(() => model.openViewer({ session: 's_nope', kind: 'html', target: '/w/r.html' }), 'not_found');
    expect(viewerEvents()).toHaveLength(0);
    expect(model.getSession(a)!.viewer).toBeNull();
  });
});

describe('closeViewer', () => {
  it('clears the viewer and emits session.viewer', () => {
    const { model, add, viewerEvents } = setup();
    const a = add('a');
    model.openViewer({ session: a, kind: 'markdown', target: '/w/plan.md' });
    const s = model.closeViewer({ session: a });
    expect(s.viewer).toBeNull();
    expect(viewerEvents()).toHaveLength(2);
    expect(viewerEvents()[1]!.data).toMatchObject({ id: a, viewer: null });
  });

  it('returns the session unchanged, with no event, when it has no viewer', () => {
    const { model, add, events } = setup();
    const a = add('a');
    const before = events.length;
    expect(model.closeViewer({ session: a })).toEqual(model.getSession(a));
    expect(events.length).toBe(before);
  });

  it('fails for an unknown session', () => {
    const { model } = setup();
    expectError(() => model.closeViewer({ session: 's_nope' }), 'not_found');
  });
});

describe('bumpViewer', () => {
  it('bumps the revision of the viewer that shows the target', () => {
    const { model, add, viewerEvents } = setup();
    const a = add('a');
    model.openViewer({ session: a, kind: 'markdown', target: '/w/plan.md' });
    model.bumpViewer(a, '/w/plan.md');
    expect(model.getSession(a)!.viewer?.revision).toBe(2);
    expect(viewerEvents()).toHaveLength(2);
  });

  it('does nothing when the viewer changed meanwhile, is closed, or the session is gone', () => {
    const { model, add, viewerEvents } = setup();
    const a = add('a');
    model.openViewer({ session: a, kind: 'markdown', target: '/w/other.md' });
    model.bumpViewer(a, '/w/plan.md');
    expect(model.getSession(a)!.viewer?.revision).toBe(1);
    model.closeViewer({ session: a });
    model.bumpViewer(a, '/w/other.md');
    model.bumpViewer('s_gone', '/w/other.md');
    expect(viewerEvents()).toHaveLength(2);
  });
});

describe('a viewer is live only', () => {
  it('goes with its session: session.closed carries no viewer', () => {
    const { model, add, events } = setup();
    const a = add('a');
    model.openViewer({ session: a, kind: 'markdown', target: '/w/plan.md' });
    model.closeSession({ session: a });
    const closed = events.find((e) => e.event === 'session.closed');
    expect(closed?.data).toMatchObject({ id: a, viewer: null });
  });

  it('goes with the helpers closed with a session', () => {
    const { model, add, events } = setup();
    const p = add('p');
    const c = add('c', { parent: p });
    model.openViewer({ session: c, kind: 'markdown', target: '/w/plan.md' });
    model.closeSession({ session: p, withHelpers: true });
    const closed = events.filter((e) => e.event === 'session.closed').map((e) => e.data);
    expect(closed).toEqual(expect.arrayContaining([expect.objectContaining({ id: c, viewer: null })]));
  });

  it('is not saved', () => {
    const { model, add } = setup();
    const a = add('a');
    model.openViewer({ session: a, kind: 'markdown', target: '/w/plan.md' });
    const saved = model.exportState().sessions.find((s) => s.id === a)!;
    expect('viewer' in saved).toBe(false);
  });

  it('is not in the reopen record and does not come back with a reopen', () => {
    const { model, add } = setup();
    const a = add('a');
    model.openViewer({ session: a, kind: 'markdown', target: '/w/plan.md' });
    model.closeSession({ session: a });
    const entry = model.closedEntry({ session: a });
    expect('viewer' in entry.sessions[0]!).toBe(false);
    expect(model.reopenSession({ session: a }).viewer).toBeNull();
  });

  it('loaded sessions start without one', () => {
    const { model, add } = setup();
    const a = add('a');
    model.openViewer({ session: a, kind: 'markdown', target: '/w/plan.md' });
    const other = new Model({ defaultCwd: '/home/u' });
    other.load(model.exportState());
    expect(other.getSession(a)!.viewer).toBeNull();
  });
});
