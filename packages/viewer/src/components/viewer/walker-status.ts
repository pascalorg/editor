/**
 * What the walkthrough's walker is doing, for hosts that follow it (footsteps, nearby sounds). The
 * live walkthrough controller writes it every frame while it walks and resets it when it stops.
 */
export type WalkerStatus = {
  /** The walker is on foot in a live walkthrough (not flying a drone, not stopped). */
  active: boolean
  /** The walkthrough is frozen: a host renders a still, owns the pointer, or lost pointer lock. */
  paused: boolean
  /** Feet on the ground: not jumping, falling or riding a lift. */
  grounded: boolean
  /** Moving at running speed. */
  running: boolean
}

export const walkerStatus: WalkerStatus = {
  active: false,
  paused: false,
  grounded: false,
  running: false,
}

export function resetWalkerStatus() {
  walkerStatus.active = false
  walkerStatus.paused = false
  walkerStatus.grounded = false
  walkerStatus.running = false
}
