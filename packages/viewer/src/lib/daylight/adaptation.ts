/** Ease over about 300 ms of rendered time; waking an idle view never snaps the exposure. */
export function daylightAdaptationAlpha(delta: number): number {
  return 1 - Math.exp(-20 * Math.min(0.1, Math.max(0, delta)))
}
