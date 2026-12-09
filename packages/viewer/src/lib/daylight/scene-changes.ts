import {
  type AnyNode,
  type AnyNodeId,
  changedNodeKeys,
  nodeGeometryChanged,
  queryNodes,
  ROOM_TYPES,
  sampleWallCenterline,
  sceneRegistry,
  useScene,
  type WallMiterData,
  type WallNode,
} from '@pascal-app/core'
import { Box3, type Object3D, Vector3 } from 'three'
import { hasPendingRoofMerges } from '../../systems/roof/roof-system'
import { getCachedLevelMiters, getMiterAdjacentWallIds } from '../../systems/wall/level-miter-cache'
import { pendingAdjacentByLevel } from '../../systems/wall/wall-build-lifecycle'
import { documentRoomMatrix } from './document-openings'
import { usesDocumentRoomGeometry } from './document-walls'

export { roomFields } from '@pascal-app/core'

type Node = { type: string; [key: string]: unknown }
type Nodes = Readonly<Record<string, { type: string } | undefined>>
export function nodeRoomChanged(a: Node | undefined, b: Node | undefined, lamp = false): boolean {
  if (!ROOM_TYPES.has(a?.type ?? '') && !ROOM_TYPES.has(b?.type ?? '') && !lamp) return false
  return nodeGeometryChanged(a, b, lamp ? 'lamp' : 'structure')
}
export function roomInputsChanged(
  next: Nodes,
  previous: Nodes,
  lamps: ReadonlySet<string> = new Set(),
): boolean {
  for (const id of changedNodeKeys(previous, next))
    if (nodeRoomChanged(next[id] as Node, previous[id] as Node, lamps.has(id))) return true
  return false
}

const coverTypes = new Set(['slab', 'ceiling', 'roof', 'roof-segment'])

/** Old mesh bounds and new document bounds both count while a producer is rewriting a cover. */
function planBounds(id: string): Box3 | undefined {
  const { nodes } = useScene.getState()
  const node = nodes[id as AnyNodeId]
  // A placeholder or the previous roof shape cannot bound its pending replacement.
  // Face-hosted/scripted apertures likewise have no trustworthy document bounds here.
  if (
    !node ||
    node.type === 'site' ||
    node.type === 'building' ||
    node.type === 'level' ||
    node.type === 'roof' ||
    node.type === 'roof-segment' ||
    ((node.type === 'door' || node.type === 'window') && !usesDocumentRoomGeometry(node, nodes))
  )
    return undefined
  const object = sceneRegistry.nodes.get(id)
  const box = object ? new Box3().setFromObject(object) : new Box3()
  if (node) {
    let points: readonly (readonly number[])[] = []
    let owner: AnyNode = node
    if ('polygon' in node && Array.isArray(node.polygon)) points = node.polygon
    if (node.type === 'wall' && node.start && node.end) {
      points = sampleWallCenterline(node).map((point) => [point.x, point.y])
      owner = nodes[node.parentId as AnyNodeId] ?? node
    }
    if (points.length) {
      const matrix = documentRoomMatrix(owner, nodes)
      for (const [x, z] of points) box.expandByPoint(new Vector3(x, 0, z).applyMatrix4(matrix))
      if (node.type === 'wall') box.expandByScalar(node.thickness ?? 0.15)
    }
  }
  return box.isEmpty() ? undefined : box
}

function overlaps(a: Box3, b: Box3) {
  return a.min.x <= b.max.x && a.max.x >= b.min.x && a.min.z <= b.max.z && a.max.z >= b.min.z
}

/** Rooms touched by an edit, including its previous mesh footprint until the rebuild completes. */
export function affectedRoomBounds(ids?: ReadonlySet<string>): Box3[] | undefined {
  if (!ids?.size) return undefined
  if (ids.size > 64) return undefined
  const { nodes } = useScene.getState()
  const changed: Box3[] = []
  for (const id of ids) {
    const box = planBounds(id)
    if (!box) return undefined
    changed.push(box)
  }
  const rooms: Box3[] = []
  // Readiness runs on drag ticks. Bound this work independently of document size;
  // larger edits conservatively wait on all pending covers.
  const zones = sceneRegistry.byType.zone
  if (!zones || zones.size > 256) return undefined
  for (const id of zones) {
    const node = nodes[id as AnyNodeId]
    if (node?.type !== 'zone') continue
    const box = planBounds(node.id)
    if (!box) return undefined
    if (
      ids.has(node.id) ||
      ids.has(node.parentId ?? '') ||
      changed.some((edit) => overlaps(box, edit))
    )
      rooms.push(box)
  }
  return rooms.length ? rooms : undefined
}

// The live store exposes immutable document versions. Solve each affected level once per
// version, even when a worker leaves the same wall pending over many frames/tasks.
const readinessMiters = new WeakMap<object, Map<string, WallMiterData>>()
function levelMiters(nodes: Readonly<Record<string, AnyNode>>, level: string): WallMiterData {
  let levels = readinessMiters.get(nodes)
  if (!levels) {
    levels = new Map()
    readinessMiters.set(nodes, levels)
  }
  let miters = levels.get(level)
  if (!miters) {
    const walls = queryNodes<WallNode>(nodes, { type: 'wall', parentId: level }).filter(
      (wall) => wall.start && wall.end,
    )
    miters = getCachedLevelMiters(level, walls)
    levels.set(level, miters)
  }
  return miters
}

/** Pending workers retain their dirty/adjacent entry until their output has been applied. */
export function roomGeometryBusy(rooms?: readonly Box3[]): boolean {
  const { nodes, dirtyNodes } = useScene.getState()
  const relevant = (id: string) => {
    if (!rooms?.length) return true
    const box = planBounds(id)
    return !box || rooms.some((room) => overlaps(box, room))
  }
  if (hasPendingRoofMerges(relevant)) return true
  if (!dirtyNodes.size && !pendingAdjacentByLevel.size) return false

  const wallsByLevel = new Map<string, Set<string>>()
  const check = (id: string): boolean => {
    const node = nodes[id as AnyNodeId]
    if (!node) return false
    if (coverTypes.has(node.type)) return relevant(id)
    if (node.type === 'door' || node.type === 'window')
      return !usesDocumentRoomGeometry(node, nodes) && relevant(id)
    if (node.type !== 'wall') return false
    if (!usesDocumentRoomGeometry(node, nodes) && relevant(id)) return true
    // A document wall may still change a neighbouring mesh wall's miter, even
    // before WallSystem has consumed the first worker and queued that neighbour.
    if (node.parentId && node.start && node.end) {
      let walls = wallsByLevel.get(node.parentId)
      if (!walls) {
        walls = new Set()
        wallsByLevel.set(node.parentId, walls)
      }
      walls.add(id)
    }
    return false
  }
  for (const id of dirtyNodes) if (check(id)) return true
  for (const ids of pendingAdjacentByLevel.values())
    for (const id of ids) if (!dirtyNodes.has(id as AnyNodeId) && check(id)) return true

  for (const [level, rebuilding] of wallsByLevel) {
    for (const id of getMiterAdjacentWallIds(levelMiters(nodes, level), rebuilding)) {
      const wall = nodes[id as AnyNodeId]
      if (wall?.type === 'wall' && !usesDocumentRoomGeometry(wall, nodes) && relevant(id))
        return true
    }
  }
  return false
}

export function registeredRoomObjects() {
  const objects = new Map<string, Object3D>()
  for (const type of ROOM_TYPES)
    for (const id of sceneRegistry.byType[type] ?? []) {
      const object = sceneRegistry.nodes.get(id)
      if (object) objects.set(id, object)
    }
  return objects
}
