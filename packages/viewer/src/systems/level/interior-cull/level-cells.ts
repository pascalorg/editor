import {
  type AnyNode,
  enclosureOf,
  isNativeWall,
  sceneRegistry,
  useDrawnOverrides,
} from '@pascal-app/core'
import * as THREE from 'three'
import { type Aperture, EXTERIOR, type StructuralRecord } from '../../../engine/portal-graph'
import { wallPortalBounds } from '../portal-door-closure'
import { wallOpenings } from '../portal-glass-policy'
import type { InteriorCullViewerState } from './cull-view'
import { sealedWalkRoom } from './enclosing-rooms'
import { objectHasGlass } from './glazing'
import { isEntireLevelOpenFromAbove } from './level-cover'
import { _hullMatrix, computeLevelWorldHullBox } from './level-hull'
import {
  findBuildingAncestorId,
  isNodeTreeVisible,
  type LevelCullMetadata,
  pushIdToMap,
} from './level-metadata'
import { expandBoundsXZ, type LevelBoundsXZ } from './level-plan-shapes'

const _hullWorldBox = new THREE.Box3()

/**
 * A zone is a physical room only with a closed boundary. Unowned edges, separators, guard
 * rails and voids join the exterior rather than assuming a floor or ceiling seals them.
 * Merging the cells on an uncertain shared edge deliberately overestimates visibility.
 */
export function addLevelCells(
  records: StructuralRecord[],
  levelId: string,
  nodes: Readonly<Record<string, AnyNode>>,
  viewer: InteriorCullViewerState,
  meta: LevelCullMetadata,
  indoor: boolean,
  walk = false,
) {
  const rooms = meta.rooms.get(levelId)
  if (!rooms) return
  const adjacent = new Map<string, string[]>()
  for (const { id, walls } of rooms) for (const wall of walls) pushIdToMap(adjacent, wall, id)
  const openings = meta.exteriorOpeningIdsByLevel.get(levelId)
  const uncertain =
    meta.slabHolesByLevelId.has(levelId) ||
    meta.ceilingEnclosures.get(levelId)?.some((p) => p.holes.length) ||
    meta.openZones.has(levelId) ||
    isEntireLevelOpenFromAbove(levelId, nodes, viewer, meta) ||
    openings?.some((key) => {
      const wallId = nodes[key]?.parentId
      const wall = wallId ? nodes[wallId] : undefined
      return (
        wall?.type !== 'wall' ||
        !adjacent.has(wall.id) ||
        !wall.children?.some((child) => child === key)
      )
    })
  const live = useDrawnOverrides.getState().overrides
  for (const room of rooms) {
    const { id, polygon, walls } = room
    const bounds = new Map<string, LevelBoundsXZ>()
    expandBoundsXZ(bounds, id, polygon)
    const ring = bounds.get(id)
    if (!ring) continue
    const { min, max } = computeLevelWorldHullBox(
      levelId,
      ring,
      nodes,
      viewer.levelMode,
      _hullWorldBox,
    )
    // A rotated/concave room's outer AABB can include the street. Without an inner volume
    // certificate only add visibility through that box, never use it to prove containment.
    const corners = new Set(
      polygon.map(([x, z]) =>
        x === ring.minX || x === ring.maxX
          ? z === ring.minZ || z === ring.maxZ
            ? `${x},${z}`
            : ''
          : '',
      ),
    )
    const level = sceneRegistry.nodes.get(levelId)
    const building = nodes[findBuildingAncestorId(levelId, nodes) ?? '']
    const aligned = level
      ? _hullMatrix.elements.every((v, i) => i >= 12 || i % 5 === 0 || Math.abs(v) < 1e-10)
      : building?.type !== 'building' || !building.rotation?.[1]
    // A hand-authored sealed room need not own wall IDs. In Walk its deep props
    // supply polygon membership instead of relying on the outer AABB.
    const sealed = walk && sealedWalkRoom(room, levelId, nodes, meta)
    const open =
      !sealed &&
      (!aligned ||
        polygon.length !== 4 ||
        corners.size !== 4 ||
        corners.has('') ||
        live.has(id) ||
        live.has(levelId) ||
        room.open ||
        room.holes.length > 0 ||
        room.parted ||
        !room.floored ||
        !room.ceiled ||
        uncertain ||
        (walls.length < 3 && (indoor || room.fromWalls || !room.enclosed)))
    records.push({
      kind: 'cell',
      id,
      complete: true,
      open,
      bounds: [min.x, min.y, min.z, max.x, max.y, max.z],
    })
    for (const wallId of walls) {
      const wall = nodes[wallId]
      const owners = adjacent.get(wallId)!
      const mounted = sceneRegistry.nodes.get(wallId)
      let hasGlassOpening = false
      let hasDoorOpening = false
      let conservativeOpening = false
      if (isNativeWall(wall) && wall.children) {
        for (const childId of wall.children) {
          const childNode = nodes[childId]
          if (!childNode) continue
          const enc = enclosureOf(childNode, nodes)
          if (enc?.part !== 'opening') continue
          if (enc.portal === 'glass') hasGlassOpening = true
          else if (enc.portal === 'door') hasDoorOpening = true
          else if (enc.open) conservativeOpening = true
        }
      }
      const glass =
        isNativeWall(wall) &&
        (wall.wallType === 'curtain' || hasGlassOpening || (mounted && objectHasGlass(mounted)))
      const door = isNativeWall(wall) && hasDoorOpening
      const aperture =
        glass ||
        door ||
        conservativeOpening ||
        !isNativeWall(wall) ||
        !isNodeTreeVisible(wall, nodes) ||
        wall.wallType === 'railing' ||
        wall.supportOffset ||
        wall.curveOffset ||
        wall.endHeightOffset ||
        (wall.height !== undefined && wall.height < (meta.heights.get(levelId) ?? Infinity)) ||
        wall.children?.some((child) => !nodes[child]) ||
        live.has(wallId)
      if (!aperture) continue
      const portal: Omit<Aperture, 'to'> = {
        kind: conservativeOpening ? 'opening' : glass ? 'glass' : door ? 'door' : 'opening',
        from: id,
        ...(isNativeWall(wall) && {
          bounds: wallPortalBounds(wall, levelId, nodes, viewer.levelMode),
          openings:
            !conservativeOpening && isNodeTreeVisible(wall, nodes) && !live.has(wallId)
              ? wallOpenings(wall, nodes, meta.heights.get(levelId) ?? Infinity)
              : undefined,
        }),
      }
      if (owners.length !== 2) records.push({ ...portal, to: EXTERIOR })
      else if (owners[0] === id) records.push({ ...portal, to: owners[1]! })
    }
    // With no ownership proof the entire room can be exposed through the aperture.
    if (openings?.length && !walls.length) records.push({ kind: 'glass', from: id, to: EXTERIOR })
  }
}
