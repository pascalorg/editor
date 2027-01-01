import {
  type AnyNode,
  type AnyNodeId,
  containsPoint,
  getRegistryVersion,
  resolveLinkedLevelPrototype,
  sceneRegistry,
  transformLinkedLevelPoint,
  useDrawnOverrides,
  useScene,
} from '@pascal-app/core'
import type * as THREE from 'three'
import { WALK_STOREY_BAND_M } from '../../../engine/visibility-plan'
import { isIsolationActive } from '../../../lib/isolation'
import { liveTransformEdits } from '../../../lib/live-edits'
import { sectionActive } from '../../../lib/section'
import { boundsInView } from '../../../lib/visual-lod'
import { xrayActive } from '../../../lib/xray'
import useViewer from '../../../store/use-viewer'
import { enclosedFloorRoom, interiorDecorRoom, sealedWalkRoom } from './enclosing-rooms'
import { behindFloor, FLOOR_OCCLUSION_BAND_M, type FloorOccluders } from './floor-occlusion'
import {
  anyFurnishingMoving,
  isBelowSlabFurnishing,
  isDecorAsset,
  isSilhouetteLevel,
  isStaticFurnishing,
} from './furnishings'
import { isPositionOpenFromAbove } from './level-cover'
import { getLevelCullMetadata } from './level-metadata'
import { resolveNodeLevelXZ } from './level-position'
import type { FloorPlate } from './plate-coverage'
import { capturing, distanceCullSuspendDepth } from './suspension'

type LinkedWalkCheck = {
  nodes: Readonly<Record<string, AnyNode>>
  kinds: number
  ids: ReadonlySet<string>
  levelId: string
  ceilingTops: boolean
  geometryRevision: number
  registryRevision: number
  checkRooms: boolean
  sealed: boolean
  covered: boolean
  belowOnly: boolean
  staticFurniture: boolean
  eligible: boolean
  plates?: FloorPlate[]
}
const linkedWalkChecks = new WeakMap<THREE.Matrix4, WeakMap<THREE.Box3, LinkedWalkCheck>>()

/**
 * Loose furniture on a linked storey. Cache polygon membership per
 * occurrence, never visibility or camera depth. Packed pages already carry
 * their room proofs and only need the physical projection.
 */
export function shouldCullLinkedWalkFurniture(
  camera: THREE.PerspectiveCamera,
  levelId: string,
  matrix: THREE.Matrix4,
  ids: ReadonlySet<string>,
  bounds: THREE.Box3,
  planes: FloorOccluders = new Map(),
  floorOnly = false,
): boolean {
  const viewer = useViewer.getState()
  if (
    liveTransformEdits() ||
    (camera as THREE.ArrayCamera).isArrayCamera ||
    viewer.levelMode !== 'stacked' ||
    viewer.wallMode !== 'up' ||
    viewer.hideLevelsAboveSelection ||
    viewer.isolatedZoneId !== null ||
    isIsolationActive() ||
    sectionActive(viewer) ||
    xrayActive(viewer) ||
    distanceCullSuspendDepth ||
    capturing() ||
    !ids.size ||
    bounds.isEmpty() ||
    viewer.selection.selectedIds.some((id) => ids.has(id)) ||
    ids.has(viewer.hoveredId ?? '') ||
    useDrawnOverrides.getState().overrides.size
  )
    return false
  const eyeY = camera.matrixWorld.elements[13]
  const base = matrix.elements[13]
  const separation = Math.abs(eyeY - base)
  if (!(separation > FLOOR_OCCLUSION_BAND_M)) return false
  const nodes = useScene.getState().nodes
  let clusters = linkedWalkChecks.get(matrix)
  if (!clusters) {
    clusters = new WeakMap()
    linkedWalkChecks.set(matrix, clusters)
  }
  const checkRooms = !!viewer.walkthroughMode && !floorOnly
  let check = clusters.get(bounds)
  if (
    !check ||
    check.nodes !== nodes ||
    check.kinds !== getRegistryVersion() ||
    check.ids !== ids ||
    check.checkRooms !== checkRooms ||
    check.levelId !== levelId ||
    check.ceilingTops !== viewer.showCeilingTops ||
    check.geometryRevision !== viewer.geometryRevision ||
    check.registryRevision !== sceneRegistry.revision
  ) {
    const level = nodes[levelId as AnyNodeId]
    if (level?.type !== 'level' || !level.instanceOf) return false
    const resolved = resolveLinkedLevelPrototype(nodes, level)
    if (!resolved) return false
    const { prototype, rotationDeg, mirrorAxis } = resolved
    const meta = getLevelCullMetadata(nodes)
    const plates = meta.floorPlates.get(prototype.id)
    const hasSlab = !!plates?.some((plate) => plate.type === 'slab')
    const staticFurniture =
      hasSlab &&
      [...ids].every((id) => isStaticFurnishing(nodes[id as AnyNodeId], prototype.id, nodes))
    const belowOnly =
      hasSlab &&
      !staticFurniture &&
      [...ids].every((id) => isBelowSlabFurnishing(nodes[id as AnyNodeId], prototype.id, nodes))
    let sealed = checkRooms
    let eligible = !isSilhouetteLevel(level)
    if (checkRooms && eligible) {
      for (const id of ids) {
        const node = nodes[id as AnyNodeId]
        if (!isDecorAsset(node, prototype.id, nodes)) {
          eligible = false
          break
        }
        const pos = resolveNodeLevelXZ(node, prototype.id, nodes)
        const room = pos && interiorDecorRoom(node, prototype.id, nodes, pos)
        if (!pos || !room) {
          eligible = false
          break
        }
        const physical = transformLinkedLevelPoint(pos[0], pos[1], rotationDeg, mirrorAxis)
        const capped =
          viewer.showCeilingTops &&
          containsPoint(meta.ceilingEnclosures.get(prototype.id) ?? [], [pos[0], pos[1]])
        if (!capped && isPositionOpenFromAbove(levelId, physical, nodes, viewer, meta)) {
          eligible = false
          break
        }
        sealed &&= sealedWalkRoom(room, prototype.id, nodes, meta)
      }
    }
    check = {
      nodes,
      kinds: getRegistryVersion(),
      ids,
      levelId,
      ceilingTops: viewer.showCeilingTops,
      geometryRevision: viewer.geometryRevision,
      registryRevision: sceneRegistry.revision,
      eligible,
      checkRooms,
      staticFurniture,
      belowOnly,
      covered: !isSilhouetteLevel(level) && !!enclosedFloorRoom(bounds, prototype.id, nodes),
      sealed,
      plates,
    }
    clusters.set(bounds, check)
  }
  if (check.belowOnly)
    return (
      !!viewer.walkthroughMode &&
      base > eyeY &&
      !anyFurnishingMoving(ids) &&
      behindFloor(camera, matrix, bounds, check.plates, planes, false)
    )
  if (viewer.walkthroughMode && base > eyeY && check.staticFurniture)
    return behindFloor(camera, matrix, bounds, check.plates, planes, false)
  return (
    (checkRooms &&
      check.eligible &&
      separation > WALK_STOREY_BAND_M &&
      (check.sealed || !boundsInView(bounds, matrix, camera))) ||
    (check.covered &&
      behindFloor(camera, matrix, bounds, check.plates, planes, viewer.showCeilingTops))
  )
}
