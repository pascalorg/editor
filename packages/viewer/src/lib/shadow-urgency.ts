import type { ShadowReason } from '../engine/shadow-plan'

/**
 * - `authoring`: someone changed the scene and is looking for the result. Draws at once.
 * - `derived`: the scene caught up with itself (tiers, hydration, bakes, textures). Waits for a
 *   still view.
 * - `required`: the map is absent or was lost. Never waits.
 * - `near`: something the eye follows is under way, like the car it drives. Draws at once where that
 *   can be told: in the nearest cascade, by day, and in the maps of the lamps it passes. The others
 *   wait for a still view.
 */
export type ShadowUrgency = 'authoring' | 'derived' | 'required' | 'near'

/** What producers say; the ledger and the planner only know `ShadowReason`. */
export type ShadowRequestTag =
  | ShadowReason
  | 'document'
  | 'hydration'
  | 'linked-publish'
  | 'presentation'
  | 'storey'
  | 'tier'

const producerReasons: Partial<Record<ShadowRequestTag, ShadowReason>> = {
  document: 'edit',
  hydration: 'geometry',
  'linked-publish': 'geometry',
  presentation: 'casterContentGeneration',
  storey: 'pose',
  tier: 'visibility',
}

const urgencies: Partial<Record<ShadowRequestTag, ShadowUrgency>> = {
  hydration: 'derived',
  material: 'derived',
  tier: 'derived',
  visibility: 'derived',
  initial: 'required',
  resource: 'required',
  retry: 'required',
}

/** Untagged producers predate the distinction, so they keep drawing at once. */
export function resolveShadowRequest(
  tag: ShadowRequestTag = 'edit',
  urgency?: ShadowUrgency,
): { reason: ShadowReason; urgency: ShadowUrgency } {
  const known = urgencies[tag] ?? 'authoring'
  return {
    reason: producerReasons[tag] ?? (tag as ShadowReason),
    urgency: known === 'required' ? known : (urgency ?? known),
  }
}

const unannounced: ReadonlySet<ShadowReason> = new Set([
  'added',
  'removed',
  'visibility',
  'material',
])

/**
 * The frame walk reports what it saw, not who did it. An edit also announces itself through
 * `requestShadowUpdate`, so meshes that merely come, go, hide or change paint can wait. Moved or
 * reshaped casters cannot: a door in motion has no other announcement. A mesh that just came or
 * went brings its own geometry with it.
 */
export function isDerivedCasterChange(reasons: ReadonlySet<ShadowReason>): boolean {
  const turnover = reasons.has('added') || reasons.has('removed')
  for (const reason of reasons)
    if (!unannounced.has(reason) && !(turnover && reason === 'geometry')) return false
  return true
}

const MAX_DERIVED_REVISIONS = 256
const derivedRevisions = new Set<number>()

/** Hydration and tier publications share the counter of real geometry edits. */
export function markDerivedGeometryRevision(revision: number): void {
  derivedRevisions.add(revision)
  if (derivedRevisions.size > MAX_DERIVED_REVISIONS)
    derivedRevisions.delete(derivedRevisions.values().next().value!)
}

/** True only when every publication in the span is known to be derived. */
export function isDerivedGeometryChange(from: number | undefined, to: number): boolean {
  if (from === undefined || to < from || to - from > MAX_DERIVED_REVISIONS) return false
  for (let revision = from + 1; revision <= to; revision++)
    if (!derivedRevisions.has(revision)) return false
  return true
}
