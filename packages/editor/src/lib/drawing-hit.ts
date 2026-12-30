import {
  type AnyNode,
  type AnyNodeId,
  cutsHost,
  type GridEvent,
  type NodeEvent,
  nodeRegistry,
  placementNeeds,
  sceneRegistry,
  surfaceHostOf,
} from '@pascal-app/core'
import { type Object3D, Vector3 } from 'three'
import type { LegSample } from './drawing-recipe'
import { toLocal, turnedIn, turnedOut } from './placement-scene'

/** An opening is hit in the frame of the surface it cuts, even on a rotated mesh. */
export function hitInHost(event: NodeEvent, node: AnyNode, object: Object3D): NodeEvent {
  object.updateWorldMatrix(true, false)
  event.object.updateWorldMatrix(true, false)
  const point = object.worldToLocal(new Vector3(...event.position))
  const normal: NodeEvent['normal'] = event.normal
    ? new Vector3(...event.normal)
        .transformDirection(event.object.matrixWorld)
        .transformDirection(object.matrixWorld.clone().invert())
        .toArray()
    : [0, 0, point.z >= 0 ? 1 : -1]
  return { ...event, node, object, localPosition: point.toArray(), normal }
}

export function drawingHost(
  event: GridEvent,
  world: [number, number, number],
  nodes: Readonly<Record<string, AnyNode>>,
): LegSample['host'] {
  const hit = 'node' in event ? (event as NodeEvent) : undefined
  const over = hit?.node.id ?? event.surfaceHit?.hostId
  if (!over) return
  const on = nodes[over]
  if (on && surfaceHostOf(on)?.ground) return
  const through = on?.parentId && cutsHost(placementNeeds(nodeRegistry.forNode(on)?.placement, on))
  const id = through ? (on.parentId as AnyNodeId) : over
  const object = through && sceneRegistry.nodes.get(id)
  if (hit?.object && object && nodes[id]) {
    const local = hitInHost(hit, nodes[id], object)
    return { id, local: local.localPosition, normal: local.normal }
  }
  const normal = hit?.normal
    ? turnedOut(hit.normal, over, nodes)
    : event.surfaceNormal && turnedOut(event.surfaceNormal, event.localFrameId, nodes)
  return {
    id,
    local: hit?.object && !through ? hit.localPosition : toLocal(world, id, nodes),
    normal: normal && turnedIn(normal, id, nodes),
  }
}

/** A ray behind the visible surface cannot replace the target, even when that target refuses. */
export function drawingTarget<T>(visible: T | null, clicked: T | null): T | null {
  return visible ?? clicked
}
