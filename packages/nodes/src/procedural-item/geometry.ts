import type { ProceduralItemNode } from '@pascal-app/core/procedural-items'
import { type Batch, type BuiltItem, buildProceduralRecipe, type ProceduralTier } from './recipe'

export type { Batch, BuiltItem } from './recipe'
export const proceduralMetrics = { builds: 0, cacheHits: 0, lastBuildMs: 0, liveEntries: 0 }
const cache = new Map<string, { value: BuiltItem; users: number }>()
export const geometrySignature = (node: ProceduralItemNode, tier: ProceduralTier = 0) =>
  JSON.stringify([
    node.recipe,
    Object.fromEntries(
      node.recipe.parameters.map((p) => [p.id, node.parameters[p.id] ?? p.default]),
    ),
    1,
    tier,
  ])
export function buildProceduralGeometry(
  node: ProceduralItemNode,
  tier: ProceduralTier = 0,
): BuiltItem {
  const built = buildProceduralRecipe(node, tier)
  proceduralMetrics.builds++
  proceduralMetrics.lastBuildMs = built.milliseconds
  return built
}
export function acquireProceduralGeometry(node: ProceduralItemNode, tier: ProceduralTier = 0) {
  const key = geometrySignature(node, tier)
  let entry = cache.get(key)
  if (entry) proceduralMetrics.cacheHits++
  else {
    entry = { value: buildProceduralGeometry(node, tier), users: 0 }
    cache.set(key, entry)
  }
  entry.users++
  proceduralMetrics.liveEntries = cache.size
  let released = false
  return {
    value: entry.value,
    release: () => {
      if (released) return
      released = true
      const current = cache.get(key)
      if (current && --current.users === 0) {
        for (const batch of [...current.value.batches, ...(current.value.rest ?? [])]) {
          batch.geometry.dispose()
          batch.motionGeometry?.dispose()
        }
        cache.delete(key)
      }
      proceduralMetrics.liveEntries = cache.size
    },
  }
}
export function partAtFace(ranges: Batch['ranges'], face: number) {
  return ranges.find((r) => face < r.end)?.partId ?? null
}
