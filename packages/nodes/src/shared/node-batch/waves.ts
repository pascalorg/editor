import {
  type AnyNode,
  type AnyNodeId,
  findLevelAncestorId,
  getLevelElevations,
  sceneRegistry,
} from '@pascal-app/core'
import type { ViewerEngine } from '@pascal-app/viewer/engine'
import { type Camera, Vector3 } from 'three'
import type { BatchCandidate } from './types'

export type BatchEngine = Pick<ViewerEngine, 'frameBudget' | 'residency'>

/** The levels that `ids` stand on, in the order the frame budget should take them. */
export function orderedLevels(
  ids: string[],
  nodes: Record<AnyNodeId, AnyNode>,
  camera: Camera,
  residency: BatchEngine['residency'],
  budget: NonNullable<BatchEngine['frameBudget']>,
): { key: string; ids: string[] }[] {
  const levels = new Map<string, { key: string; ids: string[]; distanceSq: number }>()
  const eye = camera.getWorldPosition(new Vector3())
  const point = new Vector3()
  for (const id of ids) {
    const key = findLevelAncestorId(id as AnyNodeId, nodes) ?? ''
    let wave = levels.get(key)
    if (!wave) {
      wave = { key, ids: [], distanceSq: Infinity }
      levels.set(key, wave)
    }
    wave.ids.push(id)
    const source = sceneRegistry.nodes.get(id)
    if (source)
      wave.distanceSq = Math.min(
        wave.distanceSq,
        source.getWorldPosition(point).distanceToSquared(eye),
      )
  }
  const elevations = getLevelElevations(nodes)
  return budget.orderBatches(
    'node-batches',
    [...levels.values()].map((wave) => ({
      ...wave,
      priority: residency.batchPriority(wave.distanceSq, elevations.get(wave.key)),
    })),
  )
}

// Estimate the Float32/Uint32 payload plus the store's initial append
// reservation per material. Rejoins and borrowed shapes usually cost less.
export function waveBytes(wave: BatchCandidate[]) {
  const materials = new Set<string>()
  let bytes = 0
  for (const { entries } of wave) {
    for (const { geometry, material, emitter } of entries) {
      const vertices = geometry.getAttribute('position').count
      const stride = Object.values(geometry.attributes).reduce(
        (sum, a) => sum + a.itemSize * 4,
        emitter ? 16 : 0,
      )
      bytes += vertices * stride + (geometry.index?.count ?? vertices) * 4
      if (!materials.has(material.uuid)) {
        materials.add(material.uuid)
        bytes += 4096 * stride + 12288 * 4
      }
    }
  }
  return bytes
}
