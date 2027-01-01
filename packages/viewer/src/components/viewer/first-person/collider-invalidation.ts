import {
  type AnyNode,
  type AnyNodeId,
  emitter,
  getLevelElevations,
  isNativeSlab,
  isNativeWall,
  nodeMechanism,
  nodeRegistry,
  onSceneDirty,
  sceneRegistry,
  useInteractive,
  useScene,
} from '@pascal-app/core'
import { Box3, Vector3 } from 'three'
import useViewer from '../../../store/use-viewer'
import { subscribeNodeGeometryRebuilds } from '../../../systems/geometry/geometry-rebuild-notifications'
import { subscribeWallRebuilds } from '../../../systems/wall/wall-rebuild-notifications'
import {
  affectsFirstPersonColliderWorld,
  hasDedicatedCollider,
  isColliderVisible,
  isGenericColliderNode,
  type SceneNodes,
} from './collider-nodes'
import { ownBounds } from './compiled-parts'

export type ColliderInvalidationKind = 'wall' | 'node' | 'viewer' | 'registry'
type Listener = (nodeId?: string, kind?: ColliderInvalidationKind, poseOnly?: boolean) => void
type ViewerState = ReturnType<typeof useViewer.getState>

/** What the colliders were taken from, as far as neither the scene nor the registry tells. */
export let colliderSourceRevision = 0

const listeners = new Set<Listener>()
const tell: Listener = (nodeId, kind, poseOnly) => {
  for (const listener of listeners) listener(nodeId, kind, poseOnly)
}

/** A swing lasts half a second. One that has not been reported at rest by now never will be. */
const MAX_SWING_MS = 3000
/** Mechanisms on their way to where their switch sent them, with the time they left. */
const swinging = new Map<string, number>()

/** A swinging gate is built again on every frame. Its collider waits until it has come to rest. */
function isSwinging(id: string) {
  const since = swinging.get(id)
  if (since === undefined) return false
  if (performance.now() - since < MAX_SWING_MS) return true
  swinging.delete(id)
  return false
}

useInteractive.subscribe(({ mechanisms }, previous) => {
  if (mechanisms === previous.mechanisms) return
  const { nodes } = useScene.getState()
  for (const id of Object.keys(mechanisms) as AnyNodeId[])
    if (mechanisms[id] !== previous.mechanisms[id] && nodeMechanism(nodes[id])?.settles)
      swinging.set(id, performance.now())
})

emitter.on('mechanism:settled', ({ nodeId }) => {
  swinging.delete(nodeId)
  colliderSourceRevision += 1
  tell(nodeId, 'node', false)
})

function colliderPresentationChanged(next: ViewerState, previous: ViewerState) {
  return (
    next.isolatedZoneId !== previous.isolatedZoneId ||
    next.hideLevelsAboveSelection !== previous.hideLevelsAboveSelection ||
    (next.levelMode === 'solo') !== (previous.levelMode === 'solo') ||
    ((next.levelMode === 'solo' || next.hideLevelsAboveSelection) &&
      (next.selection.levelId !== previous.selection.levelId ||
        next.levelsRevealing !== previous.levelsRevealing))
  )
}

/** Nodes marked for a rebuild that has not been seen to happen. */
const marked = new Set<AnyNodeId>()
onSceneDirty((id) => marked.add(id))

/** Nodes with a signal or a collider of their own, and those that will report themselves at rest. */
const isToldApart = (node: AnyNode) =>
  isNativeWall(node) ||
  hasDedicatedCollider(node) ||
  isSwinging(node.id) ||
  !affectsFirstPersonColliderWorld(node)

/**
 * `geometryRevision` counts rebuilds and does not say whose. They are the nodes that lost their mark
 * since the last one. Without this a door that comes to rest, or each frame of a gate's swing, would
 * have the whole ground taken again.
 */
function staticGeometryRebuilt() {
  const { dirtyNodes } = useScene.getState()
  const { nodes } = useScene.document.retainedView()
  let known = false
  let moved = false
  for (const id of marked) {
    if (dirtyNodes.has(id)) continue
    marked.delete(id)
    known = true
    const node = nodes[id]
    if (!node || !isToldApart(node)) moved = true
  }
  return moved || !known
}

useViewer.subscribe((next, previous) => {
  const rebuilt = next.geometryRevision !== previous.geometryRevision && staticGeometryRebuilt()
  if (!rebuilt && !colliderPresentationChanged(next, previous)) return
  colliderSourceRevision += 1
  tell(undefined, 'viewer', false)
})

// What a plugin adds to a scene is solid while the scene has the plugin.
useScene.subscribe(({ installedPlugins }, { installedPlugins: before }) => {
  if (installedPlugins === before) return
  const [now, then] = [new Set(installedPlugins), new Set(before)]
  if (now.size === then.size && [...now].every((id) => then.has(id))) return
  colliderSourceRevision += 1
  tell(undefined, 'viewer', false)
})

// A wall that came out as it was is reported too, with nothing changed.
subscribeWallRebuilds((wallId, changed) => {
  if (!changed) return
  colliderSourceRevision += 1
  tell(wallId, 'wall', false)
})

subscribeNodeGeometryRebuilds((nodeId, _roomShape, poseOnly) => {
  const node = useScene.getState().nodes[nodeId as AnyNodeId]
  if (node && isSwinging(node.id)) return
  // Doors, elevators, operable/shuttered windows, and non-collider assets (trees, rocks,
  // pool water/stairs, lights) must not blow away the cached merged static BVH.
  if (!node || (affectsFirstPersonColliderWorld(node) && !hasDedicatedCollider(node)))
    colliderSourceRevision += 1
  tell(nodeId, 'node', poseOnly)
})

sceneRegistry.subscribe((nodeId) => tell(nodeId, 'registry', false))

export function subscribeFirstPersonColliderInvalidation(listener: Listener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

const CELL_SIZE = 32
const dependencyBounds = new Box3()
const dependencyNeighborhood = new Box3()
const dependencyPoint = new Vector3()

function cellNeighborhood(position: Vector3, box: Box3) {
  const x = Math.floor(position.x / CELL_SIZE) * CELL_SIZE
  const z = Math.floor(position.z / CELL_SIZE) * CELL_SIZE
  box.min.set(x - CELL_SIZE, position.y - 4, z - CELL_SIZE)
  box.max.set(x + 2 * CELL_SIZE, position.y + 2, z + 2 * CELL_SIZE)
}

/** Whether the ground around has to wait for this node to be built. */
function holdsGround(id: AnyNodeId, nodes: SceneNodes) {
  const node = nodes[id]
  if (!node || isSwinging(id) || !isGenericColliderNode(node) || !isColliderVisible(node, nodes))
    return false
  if (isNativeSlab(node)) {
    // The mesh can still be a placeholder or have its old footprint during a rebuild.
    dependencyBounds.makeEmpty()
    for (const [x, z] of node.polygon)
      dependencyBounds.expandByPoint(dependencyPoint.set(x, node.elevation ?? 0, z))
    const level = node.parentId && sceneRegistry.nodes.get(node.parentId)
    if (level) {
      level.updateWorldMatrix(true, false)
      dependencyBounds.applyMatrix4(level.matrixWorld)
    } else if (node.parentId) {
      dependencyBounds.translate(
        dependencyPoint.set(0, getLevelElevations(nodes).get(node.parentId)?.baseY ?? 0, 0),
      )
    }
  } else if (isNativeWall(node)) {
    // Nothing is drawn, or registered, before the wall is built.
    dependencyBounds.min.set(
      Math.min(node.start[0], node.end[0]),
      0,
      Math.min(node.start[1], node.end[1]),
    )
    dependencyBounds.max.set(
      Math.max(node.start[0], node.end[0]),
      node.height ?? 3,
      Math.max(node.start[1], node.end[1]),
    )
    const level = node.parentId && sceneRegistry.nodes.get(node.parentId)
    if (level) {
      level.updateWorldMatrix(true, false)
      dependencyBounds.applyMatrix4(level.matrixWorld)
    }
  } else {
    const definition = nodeRegistry.forNode(node)
    const root = sceneRegistry.nodes.get(id)
    if (!root || !(definition?.geometry || definition?.compiledGeometry)) return false
    ownBounds(root, dependencyBounds)
    if (dependencyBounds.isEmpty())
      dependencyBounds.expandByPoint(root.getWorldPosition(dependencyPoint))
  }
  return dependencyBounds.intersectsBox(dependencyNeighborhood)
}

/** While none of the marks around clears for this long, the ones left are of nodes nothing builds. */
const MAX_BUILD_WAIT_MS = 3000
const waiting = new Map<AnyNodeId, number>()

/** The local publisher is ready once the authoritative dirty marks for its geometry have
 * drained. An opening or distant wall cannot hold the spawn floor. */
export function walkCellDependenciesReady(position: Vector3) {
  const { dirtyNodes, nodes } = useScene.getState()
  const now = performance.now()
  let cleared = false
  for (const id of waiting.keys()) if (!dirtyNodes.has(id)) cleared = waiting.delete(id)
  if (cleared)
    for (const [id, since] of waiting) if (now - since < MAX_BUILD_WAIT_MS) waiting.set(id, now)

  cellNeighborhood(position, dependencyNeighborhood)
  let ready = true
  for (const id of dirtyNodes) {
    const since = waiting.get(id)
    if (since !== undefined && now - since >= MAX_BUILD_WAIT_MS) continue
    if (!holdsGround(id, nodes)) continue
    if (since !== undefined) return false
    // Go on, so that the clocks of all of them start together.
    waiting.set(id, now)
    ready = false
  }
  return ready
}
