/**
 * Pull-to-refresh gesture logic for the mobile Chats list (pure, unit-tested).
 * A deep pull down while the list is already at the top reveals a spinner and
 * runs the same refresh as the Refresh button.
 */

export const PULL_THRESHOLD_PX = 70;
/** Finger travel before the gesture is classified as vertical or horizontal. */
export const PULL_SLOP_PX = 8;
/** Height the spinner row holds while a refresh runs. */
export const PULL_HOLD_PX = 56;
/** Cap on the damped pull distance. */
export const PULL_MAX_PX = 120;

export type PullIntent = "pending" | "pull" | "reject";

/** Damped drag: the content follows the finger with resistance that grows with distance. */
export function dampPull(dy: number): number {
  if (!(dy > 0)) return 0;
  return Math.min(PULL_MAX_PX, PULL_MAX_PX * (1 - Math.exp(-dy / (PULL_MAX_PX * 1.6))));
}

/** Raw finger travel needed to reach a damped distance (inverse of dampPull). */
export function rawForDamped(damped: number): number {
  if (damped >= PULL_MAX_PX) return Number.POSITIVE_INFINITY;
  return -PULL_MAX_PX * 1.6 * Math.log(1 - damped / PULL_MAX_PX);
}

/**
 * Classify the gesture. Only a pull that starts at scrollTop 0 and moves down,
 * clearly more vertically than horizontally, becomes a pull. Horizontal swipes
 * (the swiping tab bar) and upward drags are rejected for the rest of the touch.
 */
export function classifyPullIntent(input: {
  dx: number;
  dy: number;
  scrollTop: number;
  slop?: number;
}): PullIntent {
  const slop = input.slop ?? PULL_SLOP_PX;
  const ax = Math.abs(input.dx);
  const ay = Math.abs(input.dy);
  if (ax < slop && ay < slop) return "pending";
  if (input.scrollTop > 0) return "reject";
  if (input.dy <= 0) return "reject";
  // Require a clearly vertical drag so diagonal tab swipes never start a pull.
  if (input.dy < ax * 1.2) return "reject";
  return "pull";
}

export function pullPastThreshold(damped: number, threshold = PULL_THRESHOLD_PX): boolean {
  return damped >= threshold;
}

/** 0..1 progress toward the threshold, for the spinner fade/rotation. */
export function pullProgress(damped: number, threshold = PULL_THRESHOLD_PX): number {
  return Math.max(0, Math.min(1, damped / threshold));
}
