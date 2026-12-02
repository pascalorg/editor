import {
  geometryBounds,
  geometryBufferHash,
  geometryHash,
  type PlainGeometryInput,
  type PlainGeometryResult,
  type PlainMeshPart,
} from '@pascal-app/core/geometry'
import type { Evaluation, ProceduralItemNode } from '@pascal-app/core/procedural-items'
import { copyPlainMeshPart } from '../shared/plain-geometry'
import { buildProceduralRecipe } from './recipe'

export function buildPlainProceduralGeometry(
  input: PlainGeometryInput<ProceduralItemNode>,
): PlainGeometryResult & { evaluation: Evaluation } {
  const built = buildProceduralRecipe(input.node)
  const parts: PlainMeshPart[] = []
  const add = (
    batch: (typeof built.batches)[number],
    index: number,
    view: 'split' | 'rest' | 'motion',
  ) => {
    const geometry = view === 'motion' ? batch.motionGeometry! : batch.geometry
    let start = 0
    parts.push({
      ...copyPlainMeshPart(geometry, `${view}-${index}`, batch.slot),
      visible: view === 'rest' || (view === 'split' && !built.rest),
      metadata: {
        view,
        batch: index,
        motionGroup: batch.motionGroup ?? null,
        ranges: batch.ranges,
      },
      pickRanges: batch.ranges.map((range) => {
        const value = { start, count: range.end * 3 - start, subId: range.partId }
        start = range.end * 3
        return value
      }),
      castShadow: true,
      receiveShadow: true,
    })
  }
  try {
    built.batches.forEach((batch, i) => {
      add(batch, i, 'split')
      if (batch.motionGeometry) add(batch, i, 'motion')
    })
    built.rest?.forEach((batch, i) => {
      add(batch, i, 'rest')
    })
    return {
      parts,
      materialSlots: input.node.recipe.slots.map((slot) => ({
        slotId: slot.id,
        materialRef: input.node.slots?.[slot.id],
        defaultRef: slot.color,
        default: { color: slot.color, metalness: 0, roughness: 0.75 },
        surfaceRole: 'furnishing',
        shader: 'default',
      })),
      bounds: geometryBounds(parts),
      geometryHash: geometryHash({
        builderId: 'procedural-item',
        builderVersion: 1,
        detail: input.detail,
        geometry: parts.map((part) => geometryBufferHash(part)),
      }),
      detail: input.detail,
      depsVersion: input.depsVersion,
      previewGeneration: input.previewGeneration,
      evaluation: built.evaluation,
    }
  } finally {
    for (const batch of [...built.batches, ...(built.rest ?? [])]) {
      batch.geometry.dispose()
      batch.motionGeometry?.dispose()
    }
  }
}
