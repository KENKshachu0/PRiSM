/**
 * How a swiped row feels. Distances are in px towards the row's start: positive uncovers its action.
 * The App Clip keeps the same numbers in `ClipSwipeRow`.
 */

/** What a short swipe leaves uncovered. */
export const SWIPE_OPEN = 88;

/** Pulled this far, letting go runs the action. */
export const swipeCommitAt = (width: number) => Math.max(width * 0.6, SWIPE_OPEN + 80);

/**
 * Where the row is drawn for a finger that has pulled it `travel`. It follows the finger up to the
 * open position, drags behind past that, and catches up once letting go would run the action. The
 * other way there is nothing to uncover, so it barely gives.
 */
export function swipeOffset(travel: number, width: number): { shown: number; armed: boolean } {
  if (travel <= 0) return { shown: Math.max(travel * 0.2, -14), armed: false };
  if (travel >= swipeCommitAt(width)) return { shown: Math.min(travel, width), armed: true };
  return { shown: travel <= SWIPE_OPEN ? travel : SWIPE_OPEN + (travel - SWIPE_OPEN) * 0.5, armed: false };
}

/** What letting go does. `velocity` is px per millisecond, towards the start. A flick never runs the action. */
export function swipeSettle(travel: number, velocity: number, width: number): "run" | "open" | "closed" {
  if (travel >= swipeCommitAt(width)) return "run";
  if (velocity < -0.4) return "closed";
  if (velocity > 0.4 && travel > 16) return "open";
  return travel > SWIPE_OPEN / 2 ? "open" : "closed";
}
