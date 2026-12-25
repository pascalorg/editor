import {
  type AnyNode,
  type AnyNodeId,
  areSemanticValuesEqual,
  changedNodeKeys,
  getDoorOpeningSize,
  getEffectiveNode,
  getOpeningWallPlacement,
  getWallThickness,
  isNativeDoor,
  isNativeWall,
  isNativeWindow,
  queryNodes,
  resolveCutterHost,
  sceneRegistry,
  useLiveNodeOverrides,
  useLiveTransforms,
  useScene,
  type WallNode,
  type ZoneNode,
  zoneHasWallFinish,
} from '@pascal-app/core'
import { Euler, Matrix4, type Mesh, type Object3D, type Ray, Vector3 } from 'three'
import type { CompilerStandIn } from '../../engine/compiler/stand-in'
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
      const draft = useLiveNodeOverrides.getState().get(childId)
      return draft?.id === childId && typeof draft.type === 'string'
        ? (draft as AnyNode)
        : undefined
    })
    .filter((child): child is AnyNode => child !== undefined && !isRevealWaiting(child.id))
    .map((child) => {
      if (!isNativeDoor(child) && !isNativeWindow(child)) return child
      const effective = getEffectiveNode(child)
      const live = useLiveTransforms.getState().get(child.id)
      return live?.position ? { ...effective, position: live.position } : effective
    })
}
export { pendingCompiledFrameCount as getPendingWallRebuildCount } from '../../lib/compiled-frame-sync'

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
  private readonly previous = new Map<string, { wall: WallNode; adjacent: Set<string> }>()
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
      this.previous.set(id, { wall: node, adjacent: this.adjacent(node, nodes) })
    else this.previous.delete(id)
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

/** The live opening removes the face under the pointer. Intersect just that
 * opening's host plane, clipped to its chart, without rebuilding a solid wall. */
export function draftOpeningFace(root: Object3D, draft: AnyNode | null, ray: Ray) {
  if (!draft || (!isNativeDoor(draft) && !isNativeWindow(draft)) || !draft.parentId) return
  const nodes = useScene.document.retainedView().nodes
  const host = nodes[draft.parentId]
  if (!isNativeWall(host)) return
  const wall = getEffectiveNode(host)
  const { position, rotation } = getOpeningWallPlacement(wall, draft, nodes)
  const { width, height, leafOffsetX } = getDoorOpeningSize(draft)
  const matrix = new Matrix4()
    .makeRotationFromEuler(new Euler(...rotation))
    .setPosition(...position)
    .premultiply(root.matrixWorld)
  const local = ray.clone().applyMatrix4(matrix.clone().invert())
  const sign = -Math.sign(local.direction.z)
  if (!sign) return
  const distance =
    ((sign * getWallThickness(wall)) / 2 - draft.position[2] - local.origin.z) / local.direction.z
  if (distance < 0) return
  const point = local.at(distance, new Vector3())
  if (
    Math.abs(point.x + leafOffsetX) > width / 2 ||
    point.y < -draft.height / 2 ||
    point.y > height - draft.height / 2
  )
    return
  const worldNormal = new Vector3(0, 0, sign).transformDirection(matrix)
  return { point: point.applyMatrix4(matrix), worldNormal }
}
