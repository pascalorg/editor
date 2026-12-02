import type { ProceduralItemNode } from '@pascal-app/core/procedural-items'
import { plainToGroupedGeometry } from '@pascal-app/viewer/geometry'
import { buildPlainProceduralGeometry } from './plain-geometry'
import type { Batch, BuiltItem } from './recipe'

export type { Batch, BuiltItem } from './recipe'
export const proceduralMetrics = { builds: 0, cacheHits: 0, lastBuildMs: 0, liveEntries: 0 }
const cache = new Map<string, { value: BuiltItem; users: number }>()
export const geometrySignature = (node: ProceduralItemNode) =>
  JSON.stringify([node.recipe, node.parameters])
export function buildProceduralGeometry(node: ProceduralItemNode): BuiltItem {
  const start = performance.now()
  const plain = buildPlainProceduralGeometry({
    node,
    deps: {},
    detail: 'high',
    depsVersion: 'inline',
  })
  const batches: Batch[] = [],
    rest: Batch[] = []
  for (const part of plain.parts) {
    const geometry = plainToGroupedGeometry({
      ...plain,
      parts: [part],
      materialSlots: [{ slotId: part.materialSlot }],
    })
    geometry.clearGroups()
    const metadata = part.metadata!
    const batch: Batch = {
      geometry,
      slot: part.materialSlot,
      motionGroup: (metadata.motionGroup as string | null) ?? undefined,
      ranges: metadata.ranges as Batch['ranges'],
    }
    if (metadata.view === 'motion') batches[metadata.batch as number]!.motionGeometry = geometry
    else if (metadata.view === 'rest') rest.push(batch)
    else batches.push(batch)
  }
  const milliseconds = performance.now() - start
  proceduralMetrics.builds++
  proceduralMetrics.lastBuildMs = milliseconds
  return {
    batches,
    ...(rest.length ? { rest } : {}),
    evaluation: plain.evaluation,
    milliseconds,
    triangles: batches.reduce(
      (sum, batch) => sum + batch.geometry.getAttribute('position').count / 3,
      0,
    ),
  }
}
export function acquireProceduralGeometry(node: ProceduralItemNode) {
  const key = geometrySignature(node)
  let entry = cache.get(key)
  if (entry) proceduralMetrics.cacheHits++
  else {
    entry = { value: buildProceduralGeometry(node), users: 0 }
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
