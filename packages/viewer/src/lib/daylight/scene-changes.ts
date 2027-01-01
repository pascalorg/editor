import {
  type AnyNode,
  type AnyNodeId,
  changedNodeKeys,
  getDoorOpeningSize,
  getLevelBelow,
  getWallThickness,
  isNativeDoor,
  isNativeSlab,
  isNativeWall,
  isNativeWindow,
  nodeGeometryChanged,
  PlanBoundsIndex,
  queryNodes,
  queryWalls,
  ROOM_TYPES,
  resolveLevelId,
  resolveOpeningFrameDepth,
  sampleWallCenterline,
  sceneRegistry,
  useScene,
  verticalLevelIndexes,
  type WallMiterData,
} from '@pascal-app/core'
import { Box3, type Object3D, Vector3 } from 'three'
import { hasPendingRoofMerges } from '../../systems/roof/roof-system'
import { getCachedLevelMiters, getMiterAdjacentWallIds } from '../../systems/wall/level-miter-cache'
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

type Records = Readonly<Record<string, AnyNode>>
function planBounds(id: string, nodes: Records): Box3 | undefined {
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
    ((isNativeDoor(node) || isNativeWindow(node)) && !usesDocumentRoomGeometry(node, nodes))
  )
    return undefined
  if (isNativeWindow(node) || isNativeDoor(node)) {
    const parent = nodes[node.parentId ?? '']
    if (!isNativeWall(parent)) return
    const size = isNativeDoor(node)
      ? getDoorOpeningSize(node)
      : { width: node.width, height: node.height, leafOffsetX: 0 }
    const depth = Math.max(
      getWallThickness(parent),
      resolveOpeningFrameDepth(node, getWallThickness(parent)),
    )
    // The leaf is off-centre for asymmetric sidelights.
    return new Box3(
      new Vector3(-size.width / 2 - size.leafOffsetX, -node.height / 2, -depth / 2),
      new Vector3(size.width / 2 - size.leafOffsetX, size.height - node.height / 2, depth / 2),
    ).applyMatrix4(documentRoomMatrix(node, nodes))
  }
  const box = new Box3()
  {
    let points: readonly (readonly number[])[] = []
    let owner: AnyNode = node
    if ('polygon' in node && Array.isArray(node.polygon)) points = node.polygon
    if (isNativeWall(node) && node.start && node.end) {
      points = sampleWallCenterline(node).map((point) => [point.x, point.y])
      owner = nodes[node.parentId as AnyNodeId] ?? node
    }
    if (points.length) {
      const matrix = documentRoomMatrix(owner, nodes)
      for (const [x, z] of points) box.expandByPoint(new Vector3(x, 0, z).applyMatrix4(matrix))
      if (isNativeWall(node)) box.expandByScalar(node.thickness ?? 0.15)
    }
  }
  return box.isEmpty() ? undefined : box
}

function overlaps(a: Box3, b: Box3) {
  return a.min.x <= b.max.x && a.max.x >= b.min.x && a.min.z <= b.max.z && a.max.z >= b.min.z
}

const extent = (box: Box3) => ({
  minX: box.min.x,
  maxX: box.max.x,
  minZ: box.min.z,
  maxZ: box.max.z,
})
const levelRooms = new Map<string, PlanBoundsIndex<Box3>>()
let indexed: Records | undefined
let epoch: string | undefined

/** The old and new analytic footprints both invalidate, even after a delete or reparent. */
export function affectedRoomBounds(
  ids?: ReadonlySet<string>,
  previous?: Records,
): Box3[] | undefined {
  if (!ids?.size || ids.size > 64) return
  const { nodes } = useScene.document.retainedView()
  const revision = useScene.document.revision()
  const levels = new Set<string>()
  const changed: { level: string; box: Box3 }[] = []
  for (const id of ids) {
    if (!previous?.[id] && !nodes[id as AnyNodeId]) return
    for (const source of previous && previous[id] !== nodes[id as AnyNodeId]
      ? [previous, nodes]
      : [nodes]) {
      const node = (source as Records)[id]
      if (!node) continue
      const box = planBounds(id, source)
      if (!box) return
      const level = resolveLevelId(node, source)
      const affected = new Set([level])
      if (isNativeSlab(node)) {
        const below = getLevelBelow(level, source)
        if (below) affected.add(below.id)
      }
      const host =
        isNativeDoor(node) || isNativeWindow(node) ? source[node.parentId as AnyNodeId] : node
      if (isNativeWall(host) && host.top) {
        const membership = verticalLevelIndexes(source).members.get(host.id)
        if (!membership) return
        for (const id of membership.crossed) affected.add(id)
      }
      for (const id of affected) {
        changed.push({ level: id, box })
        levels.add(id)
      }
    }
  }
  if (epoch !== revision.epoch) {
    levelRooms.clear()
    epoch = revision.epoch
  } else if (indexed && indexed !== nodes) {
    for (const id of changedNodeKeys(indexed, nodes)) {
      const before = indexed[id]
      const node = nodes[id as AnyNodeId]
      if (before?.type === 'zone') levelRooms.get(before.parentId ?? '')?.delete(id)
      if (node?.type === 'zone') {
        const index = levelRooms.get(node.parentId ?? '')
        const box = index && planBounds(id, nodes)
        if (index && box) index.set(id, box, extent(box))
      } else if (
        node?.type === 'building' ||
        before?.type === 'building' ||
        node?.type === 'site' ||
        before?.type === 'site'
      ) {
        levelRooms.clear()
        break
      }
    }
  }
  indexed = nodes
  for (const level of levels) {
    if (levelRooms.has(level)) continue
    const index = new PlanBoundsIndex<Box3>()
    for (const zone of queryNodes(nodes, { type: 'zone', parentId: level })) {
      const box = planBounds(zone.id, nodes)
      if (box) index.set(zone.id, box, extent(box))
    }
    levelRooms.set(level, index)
  }
  const rooms = new Set<Box3>()
  for (const { level, box } of changed) {
    for (const room of levelRooms.get(level)!.query(extent(box))) rooms.add(room)
  }
  return rooms.size ? [...rooms] : undefined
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
    const walls = queryWalls(nodes, level).filter((wall) => wall.start && wall.end)
    miters = getCachedLevelMiters(level, walls)
    levels.set(level, miters)
  }
  return miters
}

/** Pending workers retain their dirty/adjacent entry until their output has been applied. */
export function roomGeometryBusy(rooms?: readonly Box3[]): boolean {
  const { dirtyNodes } = useScene.getState()
  const { nodes } = useScene.document.retainedView()
  const relevant = (id: string) => {
    if (!rooms?.length) return true
    const box = planBounds(id, nodes)
    return !box || rooms.some((room) => overlaps(box, room))
  }
  if (hasPendingRoofMerges(relevant)) return true
  if (!dirtyNodes.size) return false

  const wallsByLevel = new Map<string, Set<string>>()
  const check = (id: string): boolean => {
    const node = nodes[id as AnyNodeId]
    if (!node) return false
    if (coverTypes.has(node.type)) return relevant(id)
    if (isNativeDoor(node) || isNativeWindow(node))
      return !usesDocumentRoomGeometry(node, nodes) && relevant(id)
    if (!isNativeWall(node)) return false
    if (!usesDocumentRoomGeometry(node, nodes) && relevant(id)) return true
    // A document wall may still change a neighbouring mesh wall's miter, even
    // before the wall compiler has consumed the first worker and queued that neighbour.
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
  for (const [level, rebuilding] of wallsByLevel) {
    for (const id of getMiterAdjacentWallIds(levelMiters(nodes, level), rebuilding)) {
      const wall = nodes[id as AnyNodeId]
      if (isNativeWall(wall) && !usesDocumentRoomGeometry(wall, nodes) && relevant(id)) return true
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
