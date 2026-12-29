import { emitter } from './bus'

/**
 * The capture sessions on now (`camera-controls:capture-session`: a sheet's pictures, an agent's
 * view), counted by owner: one is on from the first owner's start to the last owner's end, however
 * the runs overlap, each kept with whether it asked to keep the scene as drawn (`preserveLod`).
 * Counted from the moment core loads, before anything can emit, so whatever draws
 * the scene reads the same answer, mounted before a session or during one: the editor's finished
 * presentation, a plugin's own finished view (Bones' X-ray).
 */
const owners = new Map<string, boolean>()
const listeners = new Set<() => void>()

emitter.on('camera-controls:capture-session', ({ owner, active, preserveLod }) => {
  if (!owner) return
  const before = owners.size > 0
  if (active) owners.set(owner, preserveLod === true)
  else owners.delete(owner)
  if (before !== owners.size > 0) for (const listener of listeners) listener()
})

/** Whether a capture session is on now: the pictures show the finished house. */
export const isCaptureSessionOn = (): boolean => owners.size > 0

/**
 * Whether a session on now wants every node drawn as itself: one that did not ask to keep the
 * scene as drawn. Batched and instanced draws stand down for it, and stay through the others.
 */
export function isFullDetailCaptureSessionOn(): boolean {
  for (const preserveLod of owners.values()) if (!preserveLod) return true
  return false
}

/** Calls `listener` when the first session starts and when the last one ends. */
export function subscribeCaptureSessions(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
