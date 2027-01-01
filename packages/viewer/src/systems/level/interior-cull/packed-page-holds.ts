import type { AnyNode } from '@pascal-app/core'
import * as THREE from 'three'
import type { InteriorStructure } from '../interior-structure-build'
import { behindFloor, FLOOR_OCCLUSION_BAND_M, type FloorOccluders } from './floor-occlusion'
import { anyFurnishingMoving } from './furnishings'
import { packedFloorDetail } from './packed-floor-detail'
import { INTERIOR_CULL_HULL_ENTER_M, INTERIOR_CULL_HULL_EXIT_M } from './thresholds'

const slabBox = new THREE.Box3()

/** Adds the pages to hold to `nextHeld`. Returns how far the eye may move before one changes. */
export function holdPackedPages({
  draws,
  lens,
  cameraPos,
  nodes,
  walk,
  orbit,
  ceilingTops,
  protectedIds,
  heldObjects,
  planes,
  nextHeld,
}: {
  draws: InteriorStructure['draws']
  lens: THREE.PerspectiveCamera
  cameraPos: THREE.Vector3
  nodes: Readonly<Record<string, AnyNode>>
  walk: boolean
  orbit: boolean
  ceilingTops: boolean
  protectedIds: ReadonlySet<string>
  heldObjects: ReadonlySet<THREE.Object3D>
  planes: FloorOccluders
  nextHeld: Set<THREE.Object3D>
}) {
  // NodeBatch lives under the physical storey, outside the semantic
  // item roots. Hold only complete compatible draws. Linked copies read
  // the canonical layer mask and decide using their own floor transform.
  let movementMargin = Infinity
  let updated: THREE.Object3D | undefined
  for (const { levelId, level, child } of draws.batches.values()) {
    if (!level.visible || !child.visible || child.parent !== level) continue
    if (updated !== level) {
      level.updateWorldMatrix(true, false)
      updated = level
    }
    const detail = packedFloorDetail(child, levelId, nodes)
    if (!detail || (protectedIds.size && [...protectedIds].some((id) => detail.ids.has(id))))
      continue
    const separation = level.matrixWorld.elements[13] - cameraPos.y
    if (detail.belowOnly && (!walk || anyFurnishingMoving(detail.ids))) continue
    const delta = Math.abs(separation)
    movementMargin = Math.min(movementMargin, Math.max(0, FLOOR_OCCLUSION_BAND_M - delta))
    if (
      delta > FLOOR_OCCLUSION_BAND_M &&
      (!detail.belowOnly || separation > 0) &&
      behindFloor(
        lens,
        level.matrixWorld,
        detail.bounds,
        detail.plates,
        planes,
        !detail.belowOnly && ceilingTops,
        detail.regions,
      )
    )
      nextHeld.add(child)
    else if (orbit && !detail.floorOnly) {
      const held = heldObjects.has(child)
      const distance = slabBox
        .copy(detail.bounds)
        .applyMatrix4(level.matrixWorld)
        .distanceToPoint(cameraPos)
      const depth = -slabBox.applyMatrix4(lens.matrixWorldInverse).max.z
      const slack = Math.min(
        distance - (held ? INTERIOR_CULL_HULL_EXIT_M : INTERIOR_CULL_HULL_ENTER_M),
        depth - (detail.radius * lens.projectionMatrix.elements[5]) / (held ? 0.02 : 0.016),
      )
      movementMargin = Math.min(movementMargin, Math.abs(slack))
      if (slack > 0) nextHeld.add(child)
    }
  }
  return movementMargin
}
