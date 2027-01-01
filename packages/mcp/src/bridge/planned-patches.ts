import { refuse } from '@pascal-app/core/agent-tools'
import { materialize } from '@pascal-app/core/runtime'
import type { Patch } from './scene-bridge'

/** What a core operation planned, while it is on its way to the bridge. */
type Plan = { spelled: string; arrived: boolean }

/** The plan under way; null in the call of any other operation, and outside of every call. */
let underWay: Plan | null = null

/** One spelling for a value and every copy of it, whatever order its keys come in. */
function spell(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(spell).join()}]`
  if (value === null || typeof value !== 'object')
    return typeof value === 'number' ? String(value) : (JSON.stringify(value) ?? 'undefined')
  const fields = Object.entries(value)
    .filter(([, field]) => field !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : 1))
  return `{${fields.map(([key, field]) => `${JSON.stringify(key)}:${spell(field)}`).join()}}`
}

/** A field that an update gives as `undefined` removes what stands there: it is part of the plan. */
const spellPatches = (patches: readonly Patch[]) =>
  patches
    .map((patch) => {
      const removed =
        patch.op === 'update'
          ? Object.entries(patch.data).flatMap(([key, field]) => (field === undefined ? [key] : []))
          : []
      return `${spell(patch)}-${spell(removed.sort())}`
    })
    .join()

const carriesReceipt = (patches: readonly Patch[]) =>
  patches.some(
    (patch) =>
      (patch.op === 'create' && 'terrainEffect' in patch.node) ||
      (patch.op === 'update' && 'terrainEffect' in patch.data),
  )

/**
 * Runs `write`, which hands `patches` to a bridge, as the one call in which that bridge takes them
 * for what a core operation planned: a ramp in them comes with the ground its receipt records. The
 * host's own bridge stands between, and may pass on a copy; what is trusted is the plan, not the
 * object that carries it. For this package's own operation runtime: no package export reaches it, and
 * a bridge tells no caller how to ask for it. Patches without a receipt need no trust.
 */
export function asPlanned<T>(patches: readonly Patch[], write: () => T): T {
  const outer = underWay
  const plan = materialize(patches)
  underWay = carriesReceipt(plan) ? { spelled: spellPatches(plan), arrived: false } : null
  try {
    return write()
  } finally {
    underWay = outer
  }
}

/**
 * Runs `write` of `patches`, as a bridge is about to write them, and tells it whether they are the
 * plan under way. Any others that come in its place are refused: with a part of it altered or left
 * out, its receipts no longer say what its ground undoes to. Once the plan is written, and outside of
 * its call, other patches are anyone's.
 */
export function takingPlan<T>(patches: readonly Patch[], write: (planned: boolean) => T): T {
  const plan = underWay
  const planned = plan !== null && plan.spelled === spellPatches(patches)
  if (plan && !planned && !plan.arrived)
    refuse('planned_patch_altered', 'A planned ramp edit was altered before it was written.')
  const result = write(planned)
  if (planned) plan.arrived = true
  return result
}
