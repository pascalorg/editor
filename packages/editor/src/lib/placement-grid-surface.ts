import {
  type AnyNode,
  cutsHost,
  editRecord,
  nodeRegistry,
  placementNeeds,
  surfaceOf,
  worldPoses,
} from '@pascal-app/core'
import { composeFrames, type Frame } from '@pascal-app/core/procedural-items'
import { Vector3 } from 'three'
import { clearPlacementSurface, publishPlacementSurface } from './active-placement-surface'
import { faceOf } from './placement-grip'
import { placementPresentationOffset } from './placement-presentation'

type Point = [number, number, number]
type PlacementGridSurface = {
  point: Point
  normal: Point
  anchor?: Point
  tangentU?: Point
  tangentV?: Point
}

/** The plane the construction grid lies on for a node: the face it is on, else level under it. */
export function resolvePlacementGridSurface(
  node: AnyNode,
  nodes: Readonly<Record<string, AnyNode>>,
  poses?: ReturnType<typeof worldPoses>,
  fallbackPoint?: Point,
): PlacementGridSurface | null {
  const scene = editRecord(nodes)
  scene[node.id] = node
  poses ??= worldPoses(scene, { explicitParents: true })
  const { placement } = nodeRegistry.forNode(node) ?? {}
  const bound = 'surfaceBinding' in node && node.surfaceBinding
  const face =
    (bound || cutsHost(placementNeeds(placement, node))) && !placement?.family
      ? faceOf(node, placement, scene)
      : undefined
  if (face && !face.surface.endless) {
    const { host, at } = face
    const surface = ('side' in node && node.side === 'back' && surfaceOf(host, 'b')) || face.surface
    const pose = poses.pose(host.id)
    const inWorld = (frame: Frame) => (pose ? composeFrames(pose, frame) : frame)
    const { position, axes } = inWorld(surface.frame(at.u, at.v))
    return {
      point: position,
      normal: axes[1],
      anchor: inWorld(surface.frame(0, 0)).position,
      tangentU: axes[0],
      tangentV: axes[2],
    }
  }
  if (fallbackPoint) return { point: fallbackPoint, normal: [0, 1, 0] }
  const pose = !node.parentId || nodes[node.parentId] ? poses.pose(node.id) : null
  return pose && { point: pose.position, normal: [0, 1, 0] }
}

/** Publish the resolved surface to the shared grid channel, or clear it when inactive. */
export function syncPlacementGridSurface(
  node: AnyNode | null,
  nodes: Readonly<Record<string, AnyNode>>,
  poses?: ReturnType<typeof worldPoses>,
  fallbackPoint?: Point,
  presentationParentId = node?.parentId,
): void {
  const surface = node && resolvePlacementGridSurface(node, nodes, poses, fallbackPoint)
  if (!surface) {
    clearPlacementSurface()
    return
  }
  const offset = new Vector3(...placementPresentationOffset(presentationParentId, nodes))
  const { point, normal, anchor, tangentU, tangentV } = surface
  publishPlacementSurface(
    new Vector3(...point).add(offset),
    new Vector3(...normal),
    'surface',
    anchor && new Vector3(...anchor).add(offset),
    tangentU && new Vector3(...tangentU),
    tangentV && new Vector3(...tangentV),
  )
}
