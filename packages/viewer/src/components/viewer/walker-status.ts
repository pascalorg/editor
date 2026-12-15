import type { CharacterAnimationStatus } from './bvh-ecctrl'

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

/**
 * Whether the walker runs, from its animation this frame: a stride walked or run says so; a jump,
 * a fall and the landing keep the gait it had, so the first stride after landing is still a run.
 */
export function walkerRuns(
  wasRunning: boolean,
  animation: CharacterAnimationStatus,
): boolean {
  if (animation === 'RUN') return true
  if (animation === 'WALK' || animation === 'IDLE') return false
  return wasRunning
}

export function resetWalkerStatus() {
  walkerStatus.active = false
  walkerStatus.paused = false
  walkerStatus.grounded = false
  walkerStatus.running = false
}
