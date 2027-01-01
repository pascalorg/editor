import {
  type AnyNode,
  type AnyNodeId,
  commitTerrainField,
  editRecord,
  findLevelAncestorId,
  getDrawnNode,
  getFloorPlacedElevation,
  isNativeWall,
  type LiveTransform,
  nodeParentFrame,
  nodeRegistry,
  type TerrainField,
  useDrawnOverrides,
  useDrawnTerrain,
  useDrawnTransforms,
  useScene,
  wallSupportForNodes,
  withSpatialGrid,
} from '@pascal-app/core'
import { frame as poseFrame } from '@pascal-app/core/procedural-items'
import { Euler, type Group, Matrix4 } from 'three'
import type { DocumentSupport } from './document-support'

export function withLiveTransform(node: AnyNode, pose?: LiveTransform): AnyNode {
  if (!pose || !('position' in node)) return node
  const rotation = 'rotation' in node ? node.rotation : undefined
  return {
    ...node,
    position: pose.position,
    rotation: Array.isArray(rotation) ? [rotation[0], pose.rotation, rotation[2]] : pose.rotation,
  } as AnyNode
}

/** Live overrides are sparse. In particular a drag never copies the scene to resolve its hosts. */
const terrainSnapshots = new WeakMap<TerrainField, ReturnType<typeof commitTerrainField>>()
// A frame, its chart and the neighbouring wall solves consume the same sparse view.
const liveViews = new WeakMap<
  object,
  {
    overrides: object
    terrain: object
    added: object | undefined
    nodes: ReturnType<typeof useScene.getState>['nodes']
  }
>()
/** The nodes a preview shows otherwise than they are stored, and those it adds. */
export function shownIds(): string[] {
  const { transforms = {}, added = {} } = useScene.document.transient.shown()
  const { overrides } = useDrawnOverrides.getState()
  return [...new Set([...overrides.keys(), ...Object.keys(transforms), ...Object.keys(added)])]
}
export function liveFrameNodes(): Record<AnyNodeId, AnyNode> {
  const nodes = useScene.document.retainedView().nodes
  const overrides = useDrawnOverrides.getState().overrides
  const terrain = useDrawnTerrain.getState()
  const { added } = useScene.document.transient.shown()
  if (!added && !overrides.size && !terrain.strokes.size && !terrain.remoteStrokes.size)
    return nodes
  const cached = liveViews.get(nodes)
  if (cached?.overrides === overrides && cached.terrain === terrain && cached.added === added)
    return cached.nodes
  const edited = editRecord(nodes)
  for (const [id, node] of Object.entries(added ?? {}))
    if (!nodes[id as AnyNodeId]) edited[node.id] = getDrawnNode(node)
  for (const id of overrides.keys()) {
    const node = nodes[id as AnyNodeId]
    if (node) edited[node.id] = getDrawnNode(node)
  }
  for (const id of new Set([...terrain.strokes.keys(), ...terrain.remoteStrokes.keys()])) {
    const site = edited[id as AnyNodeId]
    const field = terrain.fieldOf(id)
    if (site?.type !== 'site' || !field) continue
    let snapshot = terrainSnapshots.get(field)
    if (!snapshot) {
      snapshot = commitTerrainField(field)
      terrainSnapshots.set(field, snapshot)
    }
    edited[site.id] = { ...site, terrain: snapshot }
  }
  liveViews.set(nodes, { overrides, terrain, added, nodes: edited })
  return edited
}

/** One parent-frame dispatch for compiled pages, semantic groups and mixed subtrees. */
export function documentMatrix(
  id: AnyNodeId,
  live = false,
  relative = false,
  includePose = live,
  support?: DocumentSupport,
): Matrix4 {
  const nodes = live ? liveFrameNodes() : useScene.document.retainedView().nodes
  const seen = new Set<string>()
  const resolve = (key: string, localOnly: boolean): Matrix4 => {
    const stored = nodes[key as AnyNodeId]
    if (!stored) return new Matrix4()
    if (seen.has(key) || seen.size > 32) throw new Error('Cyclic or excessively deep hosting graph')
    seen.add(key)
    const parent = stored.parentId ? (nodes[stored.parentId as AnyNodeId] ?? null) : null
    const pose = includePose ? useDrawnTransforms.getState().get(key) : undefined
    const node = withLiveTransform(stored, pose)
    // Movers give level coordinates. A rigid gesture gives the actual parent-local pose.
    if (pose && !pose.hostLocal && parent && parent.type !== 'level' && 'position' in stored) {
      const level = findLevelAncestorId(stored.id, nodes)
      if (level) {
        const rotation = 'rotation' in stored ? stored.rotation : undefined
        const matrix = new Matrix4()
          .makeRotationFromEuler(
            new Euler(
              Array.isArray(rotation) ? rotation[0] : 0,
              pose.rotation,
              Array.isArray(rotation) ? rotation[2] : 0,
            ),
          )
          .setPosition(...pose.position)
        const world = documentMatrix(
          level as AnyNodeId,
          live,
          false,
          includePose,
          support,
        ).multiply(matrix)
        return localOnly ? resolve(parent.id, false).invert().multiply(world) : world
      }
    }
    const frame = isNativeWall(node)
      ? poseFrame(
          [node.start[0], wallSupportForNodes(node, nodes).elevation, node.start[1]],
          [0, -Math.atan2(node.end[1] - node.start[1], node.end[0] - node.start[0]), 0],
        )
      : nodeParentFrame(node, {
          nodes,
          parent,
          floorLift: (candidate) => {
            if (
              parent?.type !== 'level' ||
              !('position' in candidate) ||
              !nodeRegistry.forNode(candidate)?.capabilities?.floorPlaced
            )
              return 0
            const lift = () =>
              getFloorPlacedElevation({
                node: candidate,
                nodes,
                position: candidate.position as [number, number, number],
                maxElevation: pose?.supportElevationCap,
              })
            return support ? withSpatialGrid(() => support.grid, lift) : lift()
          },
        })
    const local = new Matrix4()
    if (frame)
      local.fromArray([
        ...frame.axes[0],
        0,
        ...frame.axes[1],
        0,
        ...frame.axes[2],
        0,
        ...frame.position,
        1,
      ])
    // A committed rotation on a semantic container must match its live pose.
    if (!pose && stored.type === 'level' && !('position' in stored)) {
      const rotation = (stored as { rotation?: number[] }).rotation
      if (rotation?.[1]) local.multiply(new Matrix4().makeRotationY(rotation[1]))
    }
    // Polygon tools publish translation deltas. Their level coordinates already live in the buffers.
    if (pose && !('position' in stored))
      local.premultiply(new Matrix4().makeRotationY(pose.rotation).setPosition(...pose.position))
    return !localOnly && parent ? resolve(parent.id, false).multiply(local) : local
  }
  return resolve(id, relative)
}

export function applyElementGroupTransform(group: Group, id: AnyNodeId, support?: DocumentSupport) {
  // A group outlives its node by a commit: it stays where it was instead of jumping to the origin.
  if (!liveFrameNodes()[id]) return
  documentMatrix(id, true, true, true, support).decompose(
    group.position,
    group.quaternion,
    group.scale,
  )
  group.updateMatrix()
}
