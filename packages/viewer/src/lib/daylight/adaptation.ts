export const DAYLIGHT_EV_SETTLE_EPS = 0.01
export const DAYLIGHT_LAMP_VIEW_SETTLE_EPS = 0.005
export const DAYLIGHT_WB_SETTLE_EPS_SQ = 1e-5

/** Ease over about 300 ms of rendered time; waking an idle view never snaps the exposure. */
export function daylightAdaptationAlpha(delta: number): number {
  return 1 - Math.exp(-20 * Math.min(0.1, Math.max(0, delta)))
}

/** Finish at the exact uniform value so a settled view stops invalidating cached passes. */
export function adaptDaylightValue(current: number, target: number, gain: number, snap = 1e-4) {
  const delta = target - current
  return Math.abs(delta) < snap ? target : current + delta * gain
}

/** Ease toward target and snap post-lerp when the step crosses inside `snap` so `adapting` and uniforms settle together. */
export function adaptAndSnapDaylightValue(
  current: number,
  target: number,
  gain: number,
  snap = 1e-4,
): number {
  const next = adaptDaylightValue(current, target, gain, snap)
  return Math.abs(target - next) <= snap ? target : next
}
