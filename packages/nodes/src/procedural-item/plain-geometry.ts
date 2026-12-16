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
import { acquireProceduralGeometry } from './geometry'
import type { ProceduralTier } from './recipe'

export function buildPlainProceduralGeometry(
  input: PlainGeometryInput<ProceduralItemNode> & { tier?: ProceduralTier },
): PlainGeometryResult & { evaluation: Evaluation } {
  const lease = acquireProceduralGeometry(input.node, input.tier)
  const built = lease.value
  const parts: PlainMeshPart[] = []
  const add = (
    batch: (typeof built.batches)[number],
    index: number,
    view: 'split' | 'rest' | 'motion',
  ) => {
    const geometry = view === 'motion' ? batch.motionGeometry! : batch.geometry
    const pivot =
      view === 'motion'
        ? built.evaluation.motions.find((motion) => motion.id === batch.motionGroup)?.pivot
        : undefined
    let start = 0
    parts.push({
      ...copyPlainMeshPart(geometry, `${view}-${index}`, batch.slot),
      localMatrix: pivot
        ? new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, pivot[0], pivot[1], pivot[2], 1])
        : undefined,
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
        geometry: parts.map((part) => ({
          slot: part.materialSlot,
          buffers: geometryBufferHash(part),
          pickRanges: part.pickRanges ?? null,
          matrix: part.localMatrix ? Array.from(part.localMatrix) : null,
        })),
      }),
      detail: input.detail,
      depsVersion: input.depsVersion,
      previewGeneration: input.previewGeneration,
      evaluation: built.evaluation,
    }
  } finally {
    lease.release()
  }
}
