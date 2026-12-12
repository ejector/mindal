// The layout of the terminal area's panes: which sessions a selected session shows (its split's
// sessions left to right, or itself alone) and their widths, the pane a next/previous command
// moves to, the selection after a pane's session closes, and the widths a divider drag gives.
// No DOM: unit-tested.
import type { SessionId, Split, SplitId } from '../core/types';

/** The narrowest pane a divider drag leaves, in CSS px (less when the area is too narrow for the panes). */
export const MIN_PANE_WIDTH = 100;

export interface Pane {
  session: SessionId;
  /** Its share of the area's width: above 0, the shown panes' sizes sum to 1. */
  size: number;
}

export interface PaneLayout {
  /** The split shown, or null for a session shown alone. */
  split: SplitId | null;
  /** The panes left to right: one (size 1) for a session shown alone. */
  panes: Pane[];
}

/** The split `id` is a pane of, among one workspace's splits. */
export function splitOf(splits: readonly Split[], id: SessionId): Split | undefined {
  return splits.find((split) => split.sessions.includes(id));
}

/** `sizes` scaled to sum to 1, or equal sizes when any is not a number above 0. */
export function normalized(sizes: readonly number[]): number[] {
  const valid = sizes.every((x) => Number.isFinite(x) && x > 0);
  const sum = valid ? sizes.reduce((a, b) => a + b, 0) : 0;
  if (!valid || !(sum > 0) || !Number.isFinite(sum)) return sizes.map(() => 1 / sizes.length);
  return sizes.map((x) => x / sum);
}

/**
 * The panes shown for the selected session: its split's sessions that `known` accepts (the window
 * may learn of a pane's session after the split, or forget one before the split does), with their
 * sizes scaled to sum to 1; the session alone when it is in no split or fewer than 2 of its panes
 * are known. Nothing for no selection.
 */
export function panesFor(splits: readonly Split[], selected: SessionId | null, known: (id: SessionId) => boolean = () => true): PaneLayout {
  if (selected === null) return { split: null, panes: [] };
  const split = splitOf(splits, selected);
  if (split) {
    const kept = split.sessions.map((session, i) => ({ session, size: split.sizes[i] ?? 0 })).filter((pane) => known(pane.session));
    if (kept.length >= 2 && kept.some((pane) => pane.session === selected)) {
      const sizes = normalized(kept.map((pane) => pane.size));
      return { split: split.id, panes: kept.map((pane, i) => ({ session: pane.session, size: sizes[i]! })) };
    }
  }
  return { split: null, panes: [{ session: selected, size: 1 }] };
}

/**
 * The pane `step` places from `current` (1: the next to the right, -1: the previous), wrapping
 * around as VS Code does; null when fewer than 2 panes are shown or `current` is not one of them.
 */
export function stepPane(panes: readonly SessionId[], current: SessionId | null, step: 1 | -1): SessionId | null {
  if (panes.length < 2 || current === null) return null;
  const index = panes.indexOf(current);
  if (index < 0) return null;
  return panes[(index + step + panes.length) % panes.length] ?? null;
}

/**
 * The pane that takes the selection when the session of pane `closed` closes: its right
 * neighbour, else its left one (as VS Code); null when no other pane is left. `panes` is the split
 * before the close; panes `known` rejects (already gone) are skipped.
 */
export function paneAfterClose(panes: readonly SessionId[], closed: SessionId, known: (id: SessionId) => boolean = () => true): SessionId | null {
  const index = panes.indexOf(closed);
  if (index < 0) return null;
  const right = panes.slice(index + 1).find((id) => id !== closed && known(id));
  if (right !== undefined) return right;
  return [...panes.slice(0, index)].reverse().find((id) => id !== closed && known(id)) ?? null;
}

/**
 * The sizes after dragging the divider right of pane `divider` (0-based) by `deltaPx` CSS px
 * from where it was at the press, when the panes share `widthPx`: only the two panes beside it
 * change, each kept at least the minimum pane width. That minimum is capped at half of `widthPx` /
 * the number of panes, so any number of panes can be dragged (a cap of a whole equal share would
 * freeze equal panes once they are all narrower than the minimum). A pane that starts narrower
 * than the minimum (a shrunk window, small sizes from `split.resize`) is not pushed up to it: it
 * only cannot get narrower, so a press with no movement changes nothing. `startSizes` are the
 * sizes at the press. Returns fractions summing to 1; the start sizes (normalised) when nothing
 * can move.
 */
export function dragSizes(startSizes: readonly number[], divider: number, deltaPx: number, widthPx: number, minPanePx = MIN_PANE_WIDTH): number[] {
  const sizes = normalized(startSizes);
  const left = sizes[divider];
  const right = sizes[divider + 1];
  if (left === undefined || right === undefined || !(widthPx > 0) || !Number.isFinite(deltaPx)) return sizes;
  const min = Math.min(minPanePx, widthPx / sizes.length / 2);
  const leftStartPx = left * widthPx;
  const rightStartPx = right * widthPx;
  const pair = leftStartPx + rightStartPx;
  const leftMin = Math.min(min, leftStartPx);
  const rightMin = Math.min(min, rightStartPx);
  const leftPx = Math.min(Math.max(leftStartPx + deltaPx, leftMin), pair - rightMin);
  const out = [...sizes];
  out[divider] = leftPx / widthPx;
  out[divider + 1] = (pair - leftPx) / widthPx;
  return normalized(out);
}

/**
 * The sidebar's split numbers: each session of a split mapped to its split's 1-based place in
 * its workspace's `splits`, so the members of each split can be told apart wherever their rows
 * are.
 */
export function splitNumbers(splits: readonly Split[]): Map<SessionId, number> {
  const numbers = new Map<SessionId, number>();
  splits.forEach((split, i) => {
    for (const id of split.sessions) if (!numbers.has(id)) numbers.set(id, i + 1);
  });
  return numbers;
}
