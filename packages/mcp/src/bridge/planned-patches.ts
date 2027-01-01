import { refuse } from '@pascal-app/core/agent-tools'
import { materialize } from '@pascal-app/core/runtime'
import type { Patch } from './scene-bridge'

/** What a core operation planned, as it planned it, by the patch list that carries it. */
const planned = new WeakMap<readonly Patch[], string>()

/** As JSON, but a field given as `undefined`, which removes it, is not lost. */
const spelled = (patches: readonly Patch[]) =>
  JSON.stringify(patches, (_key, value: unknown) =>
    value === undefined ? { removed: true } : value,
  )

const carriesReceipt = (patches: readonly Patch[]) =>
  patches.some(
    (patch) =>
      (patch.op === 'create' && 'terrainEffect' in patch.node) ||
      (patch.op === 'update' && 'terrainEffect' in patch.data),
  )

/**
 * Marks `patches` as what a core operation planned: a ramp in them comes with the ground its
 * receipt records. For this package's own operation runtime; no package export reaches it, and a
 * bridge tells no caller how to ask for it. Patches without a receipt need no mark.
 */
export function asPlanned(patches: Patch[]): Patch[] {
  const plan = materialize(patches)
  if (carriesReceipt(plan)) planned.set(patches, spelled(plan))
  return patches
}

/**
 * Whether `patches` came marked, `copy` being what the bridge is about to write of them. The list
 * passes through the host's own bridge on its way: one altered there is refused, as its receipts no
 * longer say what its ground undoes to.
 */
export function isPlanned(patches: readonly Patch[], copy: readonly Patch[]): boolean {
  const plan = planned.get(patches)
  if (plan === undefined) return false
  if (plan !== spelled(copy))
    refuse('planned_patch_altered', 'A planned ramp edit was altered before it was written.')
  return true
}
