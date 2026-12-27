import {
  type AnyNode,
  type AnyNodeId,
  editRecord,
  useLiveNodeOverrides,
  useLiveTransforms,
  useScene,
  type WorldPoses,
  worldPoses,
} from '@pascal-app/core'
import { Matrix4, Object3D } from 'three'
import { nodeWith } from './node-with'

let viewCache: {
  nodes: Readonly<Record<AnyNodeId, AnyNode>>
  overrides: ReadonlyMap<string, unknown>
  transforms: ReadonlyMap<string, unknown>
  view: Readonly<Record<AnyNodeId, AnyNode>>
} | null = null

/**
 * A sparse read-through view: selected nodes and their ancestors resolve without a scene scan.
 * One view per revision of the scene and its live previews (their maps are replaced on change),
 * so every frame and every handle between two changes reads the same view and its cached poses.
 */
export function handleFrameNodes(): Readonly<Record<AnyNodeId, AnyNode>> {
  const nodes = useScene.getState().nodes
  const overrides = useLiveNodeOverrides.getState().overrides
  const transforms = useLiveTransforms.getState().transforms
  if (!overrides.size && !transforms.size) return nodes
  if (
    viewCache?.nodes === nodes &&
    viewCache.overrides === overrides &&
    viewCache.transforms === transforms
  )
    return viewCache.view
  const result = editRecord(nodes)
  for (const id of new Set([...overrides.keys(), ...transforms.keys()])) {
    const node = nodes[id as AnyNodeId]
    if (!node) continue
    const effective = nodeWith(node, overrides.get(id))
    const transform = transforms.get(id)
    if (transform && 'position' in effective && 'rotation' in effective) {
      effective.position = transform.position
      effective.rotation = Array.isArray(effective.rotation)
        ? [effective.rotation[0], transform.rotation, effective.rotation[2]]
        : transform.rotation
    }
    result[id as AnyNodeId] = effective
  }
  viewCache = { nodes, overrides, transforms, view: result }
  return result
}

/** Poses resolve once per view; a view lives for one revision (see `handleFrameNodes`). */
const posesByView = new WeakMap<object, WorldPoses>()
function posesOf(nodes: Readonly<Record<AnyNodeId, AnyNode>>): WorldPoses {
  let poses = posesByView.get(nodes)
  if (!poses) {
    poses = worldPoses(nodes, { explicitParents: true })
    posesByView.set(nodes, poses)
  }
  return poses
}

/** Document-owned world frame, independent of renderer mounting and compiled stand-ins. */
export function documentFrameMatrix(
  nodeId: string | null | undefined,
  nodes: Readonly<Record<AnyNodeId, AnyNode>> = handleFrameNodes(),
): Matrix4 {
  const pose = nodeId ? posesOf(nodes).pose(nodeId) : null
  const matrix = new Matrix4()
  if (!pose) return matrix
  const [x, y, z] = pose.axes
  const p = pose.position
  return matrix.set(
    x[0],
    y[0],
    z[0],
    p[0],
    x[1],
    y[1],
    z[1],
    p[1],
    x[2],
    y[2],
    z[2],
    p[2],
    0,
    0,
    0,
    1,
  )
}

export function handleDragFrame(nodeId: AnyNodeId): Object3D {
  const frame = new Object3D()
  frame.matrixWorld.copy(documentFrameMatrix(nodeId))
  frame.matrix.copy(frame.matrixWorld)
  frame.matrix.decompose(frame.position, frame.quaternion, frame.scale)
  frame.matrixAutoUpdate = false
  return frame
}
