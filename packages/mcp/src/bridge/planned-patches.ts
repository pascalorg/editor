import type { Patch } from './scene-bridge'

/** The patch lists a core operation planned: known by identity, so no caller's data can claim it. */
const planned = new WeakSet<readonly Patch[]>()

/**
 * Marks `patches` as what a core operation planned: a ramp in them comes with the ground its
 * receipt records. For this package's own operation runtime; no package export reaches it, and a
 * bridge tells no caller how to ask for it.
 */
export function asPlanned(patches: Patch[]): Patch[] {
  planned.add(patches)
  return patches
}

export const isPlanned = (patches: readonly Patch[]) => planned.has(patches)
