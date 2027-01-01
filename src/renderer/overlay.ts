// The rules of an overlay over a session's terminal (a program that runs there for now), without
// the DOM (unit-tested); `terminal-view.ts` draws it.
import type { Overlay, OverlayId, SessionId } from '../core/types';

/** An overlay in the window, as diagnostics and E2E tests see it. */
export interface OverlayDebug {
  /** Its terminal's ID: what a session's terminal is asked by its ID is asked of it by this one. */
  id: OverlayId;
  state: Overlay['state'];
  /** Whether it is on screen (its pane is shown). */
  shown: boolean;
  /** Whether it has the keyboard focus. */
  focused: boolean;
}

/**
 * What a change of a session's overlay does to its terminal in the window: `open` (none before),
 * `close` (none after), `replace` (another overlay in the place of one that waited for a key), or
 * `keep` (the same one, or none; its state may have changed).
 */
export type OverlayChange = 'open' | 'close' | 'replace' | 'keep';

export function overlayChange(before: OverlayId | null, after: Overlay | null): OverlayChange {
  if (before === (after?.id ?? null)) return 'keep';
  if (before === null) return 'open';
  return after === null ? 'close' : 'replace';
}

/** Whether a key that types something closes the overlay: its program has ended, and its last screen waits for one. */
export function closesOnKey(overlay: Overlay | null): boolean {
  return overlay?.state === 'exited';
}

/** What the terminal area's focused pane shows. */
export interface PaneContent {
  session: SessionId;
  overlay: Overlay | null;
  /** Whether a viewer covers its terminal. */
  viewer: boolean;
}

/** What Close Session closes: what lies on top in the focused pane, else the selected session (`session`). */
export type CloseTarget = { kind: 'overlay'; session: SessionId; overlay: OverlayId } | { kind: 'viewer'; session: SessionId } | { kind: 'session' };

export function closeTarget(pane: PaneContent | null): CloseTarget {
  if (pane?.overlay) return { kind: 'overlay', session: pane.session, overlay: pane.overlay.id };
  if (pane?.viewer) return { kind: 'viewer', session: pane.session };
  return { kind: 'session' };
}

/**
 * Which terminal takes the paths of files dropped on a pane, by ID: the overlay's while its program
 * runs, else the session's; null when neither would show them (a viewer is on top, or an overlay
 * that only waits for a key).
 */
export function dropTarget(pane: PaneContent): SessionId | OverlayId | null {
  if (pane.overlay) return pane.overlay.state === 'running' ? pane.overlay.id : null;
  return pane.viewer ? null : pane.session;
}
