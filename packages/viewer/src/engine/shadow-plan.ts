/** Immutable depth dependencies. A controller, an eye pose and a beauty mask are not dependencies. */
export type ShadowKey = Readonly<{
  lightIdentity: string
  assignmentGeneration: number
  transform: string
  projection: string
  mapConfig: string
  clipPolicy: string
  casterContentGeneration: number
  deviceGeneration: number
  receiverCoverage?: string
}>

export type ShadowBounds = Readonly<{
  min: { readonly x: number; readonly y: number; readonly z: number }
  max: { readonly x: number; readonly y: number; readonly z: number }
}>

export type CasterReason =
  | 'pose'
  | 'geometry'
  | 'visibility'
  | 'material'
  | 'removed'
  | 'added'
  | 'edit'
export type ShadowReason =
  | keyof ShadowKey
  | CasterReason
  | 'initial'
  | 'resource'
  | 'retry'
  | 'toggle'

function finite(box: ShadowBounds) {
  const { min, max } = box
  return (
    min.x <= max.x &&
    min.y <= max.y &&
    min.z <= max.z &&
    Number.isFinite(min.x + min.y + min.z + max.x + max.y + max.z)
  )
}

/** Null denotes a missing endpoint (addition/removal). No valid footprint means global damage. */
export function recordCasterDelta(
  before: ShadowBounds | null,
  after: ShadowBounds | null,
  reason: CasterReason,
) {
  const a = before ?? after
  const b = after ?? before
  const bounds =
    a && b && finite(a) && finite(b)
      ? {
          min: {
            x: Math.min(a.min.x, b.min.x),
            y: Math.min(a.min.y, b.min.y),
            z: Math.min(a.min.z, b.min.z),
          },
          max: {
            x: Math.max(a.max.x, b.max.x),
            y: Math.max(a.max.y, b.max.y),
            z: Math.max(a.max.z, b.max.z),
          },
        }
      : null
  return { reason, bounds }
}

export type ShadowReceipt = Readonly<{ key: ShadowKey; generation: number }>

/** The caller retains the last valid receipt on failure. Never acknowledge a superseding edit. */
export function commitShadow(
  key: ShadowKey,
  generation: number,
  outcome: { rendered: boolean; currentGeneration: number },
): ShadowReceipt | null {
  return outcome.rendered && outcome.currentGeneration === generation ? { key, generation } : null
}

type ShadowInput = {
  key: ShadowKey
  committed?: ShadowReceipt
  pending?: ShadowReceipt
  active: boolean
  /** Optional refresh of an already valid local map. A changed key always overrides a budget. */
  refreshPriority?: number
}

export type ShadowPlan = {
  generation: number
  decisions: {
    key: ShadowKey
    reasons: ShadowReason[]
    action: 'reuse' | 'draw' | 'pending' | 'paused' | 'defer'
  }[]
  overruns: number
}

const DEPENDENCIES = [
  'lightIdentity',
  'assignmentGeneration',
  'transform',
  'projection',
  'mapConfig',
  'clipPolicy',
  'casterContentGeneration',
  'deviceGeneration',
  'receiverCoverage',
] as const satisfies readonly (keyof ShadowKey)[]

/** The common resident case avoids allocating a plan, differences and a refresh queue. */
export function sameShadowKey(key: ShadowKey, previous: ShadowKey) {
  for (const field of DEPENDENCIES) if (key[field] !== previous[field]) return false
  return true
}

function differences(key: ShadowKey, previous?: ShadowReceipt): ShadowReason[] {
  if (!previous) return ['initial']
  return DEPENDENCIES.filter((field) => key[field] !== previous.key[field])
}

/** Coverage is stable across eye motion. A restricted map must be redrawn if its receiver set expands. */
export function planShadows(
  lights: readonly ShadowInput[],
  receivers: ReadonlyMap<string, string> | null,
  epoch: number,
  budget = 1,
): ShadowPlan {
  const decisions: ShadowPlan['decisions'] = []
  let local = 0
  const refresh: { index: number; priority: number }[] = []
  for (const light of lights) {
    const coverage = receivers?.get(light.key.lightIdentity)
    const key = coverage === undefined ? light.key : { ...light.key, receiverCoverage: coverage }
    const reasons = differences(key, light.committed)
    let action: ShadowPlan['decisions'][number]['action'] = 'reuse'
    if (!light.active) action = 'paused'
    else if (light.pending && sameShadowKey(key, light.pending.key)) action = 'pending'
    else if (reasons.length || light.pending) {
      // A pending write for another key may already have overwritten the old map.
      if (!reasons.length) reasons.push('retry')
      action = 'draw'
      if (light.refreshPriority !== undefined) local++
    } else if (light.refreshPriority !== undefined && light.refreshPriority > 0) {
      refresh.push({ index: decisions.length, priority: light.refreshPriority })
    }
    decisions.push({ key, reasons, action })
  }
  const overruns = Math.max(0, local - budget)
  for (const { index } of refresh.sort((a, b) => b.priority - a.priority)) {
    decisions[index]!.action = local++ < budget ? 'draw' : 'defer'
  }
  return { generation: epoch, decisions, overruns }
}

// Only used for positively identified interior decoration in the directional pass.
// Use world metres so scaled-down imports and enlarged instances follow the same cutoff.
export function isTinyDecoration(bounds: ShadowBounds) {
  const { min, max } = bounds
  return finite(bounds) && Math.max(max.x - min.x, max.y - min.y, max.z - min.z) < 0.45
}

export type ShadowImpact = {
  /** Upper bounds over the complete residency interval, including receiver slope and penumbra. */
  texels: number
  pixels: number
  protected?: boolean
  previouslySkipped?: boolean
}

/**
 * Orthographic light view coordinates, +Z toward the source. Extruding a receiver AABB toward
 * the light keeps its XY footprint and removes its upper Z limit. No eye-frustum test on casters.
 */
export function selectShadowCaster(
  caster: ShadowBounds,
  light: ShadowBounds,
  receivers: readonly ShadowBounds[],
  padding: number,
  impact?: ShadowImpact,
): 'keep' | 'outside-light' | 'outside-sweep' | 'subpixel' {
  if (!finite(caster) || !finite(light) || !(padding >= 0 && Number.isFinite(padding)))
    return 'keep'
  const { min, max } = caster
  if (
    max.x < light.min.x ||
    min.x > light.max.x ||
    max.y < light.min.y ||
    min.y > light.max.y ||
    max.z < light.min.z ||
    min.z > light.max.z
  )
    return 'outside-light'
  if (!receivers.length) return 'keep'
  let intersects = false
  for (const receiver of receivers) {
    if (!finite(receiver)) return 'keep'
    if (
      max.x + padding >= receiver.min.x &&
      min.x - padding <= receiver.max.x &&
      max.y + padding >= receiver.min.y &&
      min.y - padding <= receiver.max.y &&
      max.z + padding >= receiver.min.z
    )
      intersects = true
  }
  if (!intersects) return 'outside-sweep'
  // Only a certified maximum effect is eligible. A small caster alone says nothing about a
  // grazing shadow. Railings, foliage, contact and unknown receiver footprints keep full depth.
  if (!impact || impact.protected || !(impact.texels >= 0 && impact.pixels >= 0)) return 'keep'
  const scale = impact.previouslySkipped ? 2 : 1
  return impact.texels < scale && impact.pixels < scale * 0.5 ? 'subpixel' : 'keep'
}
