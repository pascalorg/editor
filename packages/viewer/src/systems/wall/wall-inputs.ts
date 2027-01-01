import {
  type AnyNode,
  type AnyNodeId,
  areSemanticValuesEqual,
  changedNodeKeys,
  getDrawnNode,
  isNativeDoor,
  isNativeWall,
  isNativeWindow,
  queryNodes,
  resolveCutterHost,
  sceneRegistry,
  useDrawnOverrides,
  useDrawnTransforms,
  useScene,
  type WallNode,
  type WallTopProfile,
  wallsBelow,
  wallTopProfileIn,
  type ZoneNode,
  zoneHasWallFinish,
} from '@pascal-app/core'
import { type Matrix4, type Mesh, type Object3D, Vector3 } from 'three'
import type { CompilerStandIn } from '../../engine/compiler/stand-in'
import { pendingCompiledFrameCount } from '../../lib/compiled-frame-sync'
import { documentMatrix } from '../../lib/element-group-transform'
import { isRevealWaiting } from '../../lib/reveal-pending'
import { wallCompilerHooks } from './compiler-hooks'
import { getMiterAdjacentWallIds, sameMiterInputs } from './level-miter-cache'
import type { WallCutter } from './wall-geometry'

/** Asset geometry is read only when the host is invalidated, never by a worker or a camera move. */
export function wallAssetCutters(
  wall: WallNode,
  child: AnyNode,
  root: Object3D | undefined = sceneRegistry.nodes.get(child.id),
  local?: Matrix4,
): WallCutter[] {
  if (!root) return []
  const cutters: WallCutter[] = []
  // A mounted item may still be under yesterday's host frame, or the host
  // may not have published at all. Resolve the placement from this build.
  if (!local && useScene.document.get(child.id)) local = documentMatrix(child.id, true, true)
  if (root.userData.compilerStandIn) {
    const { compiler, nodeId } = root as CompilerStandIn
    const key = compiler.identity.nodes.get(nodeId)?.values().next().value
    const entry = key ? compiler.identity.slots.get(key)?.primitive : undefined
    if (!entry?.cutterModel) return []
    root = entry.cutterModel
    if (entry.cutterScale) local?.scale(new Vector3(...entry.cutterScale))
  }
  root.updateWorldMatrix(true, true)
  const inverse = (local ?? root.matrix).clone().multiply(root.matrixWorld.clone().invert())
  const point = new Vector3()
  root.traverse((object) => {
    const mesh = object as Mesh
    const name = typeof object.userData.name === 'string' ? object.userData.name : object.name
    if (!mesh.isMesh || resolveCutterHost(child, name, { [wall.id]: wall })?.id !== wall.id) return
    const attribute = mesh.geometry.getAttribute('position')
    if (!attribute?.count) return
    const positions: number[] = []
    const matrix = inverse.clone().multiply(mesh.matrixWorld)
    for (let i = 0; i < attribute.count; i++) {
      point.fromBufferAttribute(attribute, i).applyMatrix4(matrix)
      positions.push(point.x, point.y, point.z)
    }
    cutters.push({
      positions,
      indices: mesh.geometry.index ? Array.from(mesh.geometry.index.array) : undefined,
    })
  })
  return cutters
}

/**
 * The children a wall builds around, as they stand live: an opening still waiting for its
 * construction reveal is left out, so the wall rises whole and is cut at the opening's turn.
 */
export function wallGeometryChildren(
  node: WallNode,
  nodes: Readonly<Record<string, AnyNode>>,
): AnyNode[] {
  return (node.children ?? [])
    .map((childId) => {
      const child = nodes[childId]
      if (child) return child
      const draft = useDrawnOverrides.getState().get(childId)
      return draft?.id === childId && typeof draft.type === 'string'
        ? (draft as AnyNode)
        : undefined
    })
    .filter((child): child is AnyNode => child !== undefined && !isRevealWaiting(child.id))
    .map((child) => {
      if (!isNativeDoor(child) && !isNativeWindow(child)) return child
      const effective = getDrawnNode(child)
      const live = useDrawnTransforms.getState().get(child.id)
      return live?.position ? { ...effective, position: live.position } : effective
    })
}

/** Everything the compilers still owe, walls or not. */
export { pendingCompiledFrameCount as getPendingWallRebuildCount }

const pendingNodeReaders = new Set<(id: AnyNodeId) => boolean>()

/** Each compiler tells here whether it still owes a node its geometry. */
export function registerPendingNodeReader(reader: (id: AnyNodeId) => boolean): () => void {
  pendingNodeReaders.add(reader)
  return () => {
    pendingNodeReaders.delete(reader)
  }
}

/** Whether a compiler still owes a node its geometry. */
export function isGeometryPending(id: AnyNodeId): boolean {
  for (const isPending of pendingNodeReaders) if (isPending(id)) return true
  return false
}

/** The walls alone, of one level when it is given, whose geometry the compilers still owe. */
export function getPendingWallCount(levelId?: string): number {
  if (!pendingCompiledFrameCount()) return 0
  let count = 0
  const walls = queryNodes(useScene.getState().nodes, {
    type: 'wall',
    ...(levelId === undefined ? {} : { parentId: levelId }),
  })
  for (const { id } of walls) if (isGeometryPending(id)) count++
  return count
}

let zoneFinishEpoch: string | undefined
let zoneFinishNodes: Record<AnyNodeId, AnyNode> | null = null

function zoneFinishInputs(zone: ZoneNode) {
  const painted = zoneHasWallFinish(zone)
  if (!painted && zone.floor?.elevation === undefined) return null
  return [
    zone.parentId,
    zone.floor?.elevation,
    zone.wallMaterial,
    zone.wallOverrides,
    // A floor-only room reshape does not change the datum of every boundary wall.
    // Endpoint edits already invalidate their walls and queue adjacent miters.
    painted ? zone.polygon : undefined,
    painted ? zone.holes : undefined,
    zone.boundaryWallIds,
  ]
}

/**
 * A room's wall finish lives on its zone, so a zone edit must rebuild the walls
 * bounding it — the old boundary and the new one. Zones without a wall finish
 * never touch their walls, so ordinary room edits cost nothing here.
 */
export function markWallsForZoneFinishChanges(): void {
  const state = useScene.getState()
  const nodes = useScene.document.retainedView().nodes
  if (nodes === zoneFinishNodes) return
  const previous = zoneFinishNodes
  const epoch = useScene.document.revision().epoch
  const changed =
    previous && epoch === zoneFinishEpoch
      ? changedNodeKeys(previous, nodes)
      : new Set([
          ...queryNodes(nodes, { type: 'zone' }).map((zone) => zone.id),
          ...(previous ? queryNodes(previous, { type: 'zone' }).map((zone) => zone.id) : []),
        ])
  zoneFinishNodes = nodes
  zoneFinishEpoch = epoch
  const walls = new Set<string>()
  const collect = (zone: ZoneNode) => {
    for (const id of zone.boundaryWallIds ?? []) walls.add(id)
    for (const entry of zone.wallOverrides ?? []) walls.add(entry.wallId)
  }
  for (const id of changed) {
    const old = previous?.[id as AnyNodeId],
      next = nodes[id as AnyNodeId]
    if (old?.type !== 'zone' && next?.type !== 'zone') continue
    const before = old?.type === 'zone' ? zoneFinishInputs(old) : null
    const after = next?.type === 'zone' ? zoneFinishInputs(next) : null
    if (areSemanticValuesEqual(before, after)) continue
    if (old?.type === 'zone') collect(old)
    if (next?.type === 'zone') collect(next)
  }
  for (const id of walls) {
    const wall = nodes[id as AnyNodeId]
    if (isNativeWall(wall)) {
      state.markDirty(wall.id)
      for (const child of wall.children) state.markDirty(child)
    }
  }
}

/** Keep joints one hop wide. Linking walls as ordinary reverse dependencies
 * would rebuild the entire connected component on every endpoint move. */
export class WallNeighbours {
  private readonly previous = new Map<
    string,
    { wall: WallNode; adjacent: Set<string>; topProfile: WallTopProfile | null }
  >()
  private previewAdjacent = new Set<string>()
  clear() {
    this.previous.clear()
    this.previewAdjacent.clear()
  }
  private adjacent(wall: WallNode, nodes: Readonly<Record<string, AnyNode>>) {
    const extension = wallCompilerHooks(wall.type)
    const data = extension?.resolveLevelSolution?.(wall, nodes, nodes).miters.get(0)
    return data ? getMiterAdjacentWallIds(data, new Set([wall.id])) : new Set<string>()
  }
  track(id: string, node: AnyNode | undefined, nodes: Readonly<Record<string, AnyNode>>) {
    if (isNativeWall(node))
      this.previous.set(id, {
        wall: node,
        adjacent: this.adjacent(node, nodes),
        topProfile: wallTopProfileIn(node, nodes),
      })
    else this.previous.delete(id)
  }
  /** The walls under one that came, went or moved, whose tops no longer reach the same runs of it. */
  private *under(walls: (WallNode | undefined)[], nodes: Readonly<Record<string, AnyNode>>) {
    for (const wall of walls)
      if (wall)
        for (const lower of wallsBelow(wall, nodes)) {
          const built = this.previous.get(lower.id)
          if (built && !areSemanticValuesEqual(built.topProfile, wallTopProfileIn(lower, nodes)))
            yield lower.id
        }
  }
  related(ids: Iterable<string>, nodes: Readonly<Record<string, AnyNode>>) {
    const result = new Set<string>()
    for (const id of ids) {
      const node = nodes[id],
        previous = this.previous.get(id)
      if (
        previous &&
        isNativeWall(node) &&
        previous.wall.parentId === node.parentId &&
        sameMiterInputs([previous.wall], [node])
      )
        continue
      for (const other of previous?.adjacent ?? []) if (nodes[other]) result.add(other)
      if (isNativeWall(node)) for (const other of this.adjacent(node, nodes)) result.add(other)
      const now = isNativeWall(node) ? node : undefined
      for (const lower of this.under([previous?.wall, now], nodes)) result.add(lower)
    }
    return result
  }
  preview(ids: Iterable<string>, nodes: Readonly<Record<string, AnyNode>>) {
    // Moving off a joint (including cancel) must also undo the previous preview's miter.
    const last = this.previewAdjacent
    this.previewAdjacent = this.related(ids, nodes)
    return new Set([...last, ...this.previewAdjacent])
  }
}
