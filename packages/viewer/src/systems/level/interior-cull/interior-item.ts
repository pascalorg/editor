import { type AnyNode, sceneRegistry } from '@pascal-app/core'
import * as THREE from 'three'
import { heldReasons } from '../../../lib/scene-visibility'
import {
  type InteriorCullEligibilityOptions,
  isEligibleInteriorCullNodeInternal,
} from './eligibility'
import { enclosedFloorRoom, interiorDecorRoom } from './enclosing-rooms'
import { isDecorAsset } from './furnishings'
import { type CachedItemMetrics, measureObject } from './item-draws'
import { getLevelCullMetadata, type LevelRoom } from './level-metadata'
import { type RingProp, ringProp } from './ring-fades'
import { INTERIOR_CULL_MAX_EXTENT_M } from './thresholds'

export type CachedInteriorItem = {
  origin: THREE.Vector3
  resolvedLevelPosition?: readonly [number, number]
  sigA: number
  sigB: number
  metrics?: CachedItemMetrics
  floorBox?: THREE.Box3
  belowOnly?: boolean
  floorOnly?: boolean
  room?: LevelRoom | false
  ring?: RingProp
}

const slabInverse = new THREE.Matrix4()
const slabBox = new THREE.Box3()

/** Fills in what a mounted item can be held by. Without `metrics` nothing may hold it. */
export function measureInteriorItem(
  entry: CachedInteriorItem,
  obj: THREE.Object3D,
  node: AnyNode,
  levelId: string,
  nodes: Readonly<Record<string, AnyNode>>,
  {
    viewer,
    allowPrototype,
    floorCandidate,
    decorCandidate,
  }: {
    viewer: InteriorCullEligibilityOptions['viewer']
    allowPrototype: boolean
    floorCandidate: boolean
    decorCandidate: boolean | undefined
  },
) {
  const { resolvedLevelPosition } = entry
  const eligible = isEligibleInteriorCullNodeInternal(
    node,
    nodes,
    { resolvedLevelPosition, viewer },
    { levelId, allowPrototype },
  )
  if (!eligible && !floorCandidate) return
  const measured = measureObject(obj)
  const meta = getLevelCullMetadata(nodes)
  if (floorCandidate && measured.bounds) {
    const level = sceneRegistry.nodes.get(levelId)
    if (level?.matrixWorld.determinant()) {
      slabBox.min.fromArray(measured.bounds)
      slabBox.max.fromArray(measured.bounds, 3)
      slabBox.applyMatrix4(slabInverse.copy(level.matrixWorld).invert())
      const enclosed = measured.maxExtent <= 5 && enclosedFloorRoom(slabBox, levelId, nodes)
      // A pick-only leaf cannot prove what a mixed batch will draw.
      // New admission needs the whole page or a measured loose item.
      if (
        enclosed ||
        (!heldReasons(obj)?.has('batched') &&
          meta.floorPlates.get(levelId)?.some((plate) => plate.type === 'slab'))
      ) {
        entry.floorBox = slabBox.clone()
        entry.belowOnly = !enclosed
      }
    }
  }
  if (!entry.belowOnly && measured.maxExtent > INTERIOR_CULL_MAX_EXTENT_M) return
  entry.metrics = measured
  entry.floorOnly = !eligible || entry.belowOnly
  if (
    eligible &&
    !entry.belowOnly &&
    decorCandidate &&
    measured.bounds &&
    measured.radius > 0 &&
    measured.maxExtent <= 3.5 &&
    isDecorAsset(node, levelId, nodes, true)
  ) {
    const room = interiorDecorRoom(node, levelId, nodes, resolvedLevelPosition, measured.radius)
    if (measured.maxExtent <= 3.2 && isDecorAsset(node, levelId, nodes)) entry.room = room
    if (room && !meta.linkedPrototypeLevelIds.has(levelId))
      entry.ring = ringProp(node, obj, measured, room, levelId, nodes, resolvedLevelPosition)
  }
}

// A sphere's projected diameter as a fraction of viewport height is bounded
// using the depth of its near side. Leave well before a window approach.
export function decorMargin(camera: THREE.Camera, metrics: CachedItemMetrics, held: boolean) {
  const view = camera.matrixWorldInverse.elements
  const { x, y, z } = metrics.center
  const depth = -(view[2] * x + view[6] * y + view[10] * z + view[14]) - metrics.radius
  const focal = camera.projectionMatrix.elements[5]
  if (!(focal > 0) || !Number.isFinite(depth)) return -Infinity
  return depth - Math.max(held ? 125 : 150, (metrics.radius * focal) / (held ? 0.02 : 0.016))
}
