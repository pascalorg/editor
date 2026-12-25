import type { Vec3 } from '../procedural-items/recipe'
import {
  composeFrames,
  type Frame,
  frame,
  IDENTITY_FRAME,
  matrixEuler,
  transformPoint,
} from '../procedural-items/spatial'
import { worldPoses } from '../procedural-items/world-pose'
import type { PlacementSurface } from '../registry/placement'
import { nodeRegistry } from '../registry/registry'
import { surfaceHostOf } from '../registry/surface-host'
import type { SurfaceBinding } from '../schema/intent'
import type { AnyNode } from '../schema/types'
import {
  evaluateSurface,
  noNode,
  openingHostCoordinates,
  openingHostFeatures,
  roofSurfaceFeatureAt,
  type SurfaceGet,
  surfaceCoordinates,
  surfaceFeatures,
} from './surface-charts'
import { builtinSurfacePose } from './surface-pose-adapters'
import { cross, dot, relativeSurfaceFrame, unit } from './surfaces'

/** Evaluates in the follower parent's frame, without reading rendered objects or writing caches. */
export function resolveSurfacePose(
  binding: SurfaceBinding,
  parentId: string | null,
  nodes: Readonly<Record<string, AnyNode>>,
  surfaceRotation = 0,
): { position: Vec3; rotation: Vec3 } {
  const host = nodes[binding.target]
  if (!host) throw new Error('Missing surface host')
  const poses = worldPoses(nodes, { explicitParents: true, builtinOnly: true })
  const local = composeFrames(
    evaluateSurface(host, binding.feature, binding.u, binding.v, (id) => nodes[id]),
    frame([0, 0, 0], [0, surfaceRotation, 0]),
  )
  local.position = transformPoint(local, [0, binding.offset, 0])
  const world = composeFrames(poses.pose(host.id) ?? IDENTITY_FRAME, local)
  if (binding.pose === 'vertical') world.axes = IDENTITY_FRAME.axes
  const result = relativeSurfaceFrame(
    world,
    parentId ? (poses.pose(parentId) ?? IDENTITY_FRAME) : IDENTITY_FRAME,
  )
  return {
    position: result.position,
    rotation: matrixEuler([0, 1, 2].flatMap((i) => result.axes.map((axis) => axis[i]!))).map((n) =>
      n === 0 ? 0 : n,
    ) as Vec3,
  }
}

export function placementSurface(
  host: AnyNode | undefined,
  feature?: string,
  get: SurfaceGet = noNode,
): PlacementSurface {
  if (!host) return 'floor'
  const category = surfaceHostOf(host)?.category ?? 'item'
  if (category === 'item' && feature && surfaceFeatures(host, get).includes(feature)) {
    const normalY = evaluateSurface(host, feature, 0, 0, get).axes[1][1]
    if (Math.abs(normalY) < 0.1) return 'wall'
    if (normalY < -0.9) return 'ceiling'
  }
  return category
}

/** Only declared composite members promote a mesh hit to their surface owner. */
export function placementHitHost(
  hit: AnyNode,
  point: Vec3,
  nodes: Readonly<Record<string, AnyNode>>,
  opening: boolean,
): { host: AnyNode; feature?: string } {
  const select = surfaceHostOf(hit)?.hit
  if (!select) return { host: hit }
  const poses = worldPoses(nodes, { explicitParents: true, builtinOnly: true })
  return select(hit, {
    nodes,
    opening,
    localPoint: (id) =>
      relativeSurfaceFrame(frame(point), poses.pose(id) ?? IDENTITY_FRAME).position,
    surfaceFeatures,
    surfaceCoordinates,
    openingHostFeatures,
    openingHostCoordinates,
    parentHit: (parent) => placementHitHost(parent, point, nodes, opening),
  })
}

/** Scalar roof yaw remains in its legacy schema; slope tilt is supplied by its frame. */
export function resolveNodeSurfacePose(
  node: AnyNode,
  binding: SurfaceBinding,
  parentId: string | null,
  nodes: Readonly<Record<string, AnyNode>>,
  surfaceRotation = 0,
): { position: Vec3; rotation: number | Vec3 } {
  const pose = resolveSurfacePose(binding, parentId, nodes, surfaceRotation)
  const host = nodes[binding.target]!
  const surface = evaluateSurface(host, binding.feature, binding.u, binding.v, (id) => nodes[id])
  const adapt = builtinSurfacePose(node) ?? nodeRegistry.forNode(node)?.surfacePose
  const adapted = adapt?.(node, {
    binding,
    host,
    normal: surface.axes[1],
    pose,
    unturned: () => resolveSurfacePose(binding, parentId, nodes),
  })
  if (adapted) return adapted
  if (!('rotation' in node) || typeof node.rotation !== 'number') {
    if (binding.pose === 'vertical' && 'rotation' in node && Array.isArray(node.rotation))
      pose.rotation = [0, node.rotation[1], 0]
    else {
      const oriented = frame(pose.position, pose.rotation)
      if (oriented.axes[1][1] > 1 - 1e-10) pose.rotation = [0, surfaceYaw(oriented), 0]
    }
    return pose
  }
  const line = binding.feature.startsWith('ridge:') || binding.feature.startsWith('eave:')
  const yaw = line ? Math.atan2(-surface.axes[0][2], surface.axes[0][0]) : surfaceYaw(surface)
  return {
    position: pose.position,
    rotation: line ? yaw : binding.pose === 'vertical' ? node.rotation : yaw + surfaceRotation,
  }
}

/** Yaw relative to the stable projected-X frame used by scalar roof renderers. */
export function surfaceYaw(surface: Frame): number {
  const normal = surface.axes[1]
  const reference: Vec3 = Math.abs(normal[0]) > 0.999 ? [0, 0, 1] : [1, 0, 0]
  const projected = reference.map((n, i) => n - dot(reference, normal) * normal[i]!) as Vec3
  const right = unit(projected)
  const forward = cross(right, normal)
  return Math.atan2(-dot(surface.axes[0], forward), dot(surface.axes[0], right)) || 0
}

/** Analytical face boundaries for surface-family dimensions, without rendered geometry. */
export function surfaceBoundary(node: AnyNode, feature: string, get: SurfaceGet = noNode): Vec3[] {
  const boundary = surfaceHostOf(node)?.boundary?.(node, feature, get, evaluateSurface)
  if (boundary) return boundary
  if ('polygon' in node && Array.isArray(node.polygon))
    return node.polygon.map((p) => {
      const at = surfaceCoordinates(node, feature, [p[0], 0, p[1]], get)
      return evaluateSurface(node, feature, at.u, at.v, get).position
    })
  if (
    'width' in node &&
    'depth' in node &&
    typeof node.width === 'number' &&
    typeof node.depth === 'number'
  )
    return [
      [-1, -1],
      [1, -1],
      [1, 1],
      [-1, 1],
    ].map(
      ([u, v]) =>
        evaluateSurface(node, feature, (u! * node.width) / 2, (v! * node.depth) / 2, get).position,
    )
  return []
}

/** Plan picking uses the same finite surface boundary as placement and bindings. */
export function surfacePlanContains(host: AnyNode, point: Vec3, get: SurfaceGet = noNode): boolean {
  const category = placementSurface(host)
  if (category === 'roof') return !!roofSurfaceFeatureAt(host, point)
  if (category !== 'floor' && category !== 'ceiling') return true
  const features = surfaceFeatures(host, get)
  const horizontal = features.find(
    (feature) => Math.abs(evaluateSurface(host, feature, 0, 0, get).axes[1][1]) > 0.9,
  )
  if (!horizontal) return true
  const boundary = surfaceBoundary(host, horizontal, get)
  if (!boundary.length) return true
  const inside = (ring: readonly (readonly number[])[]) => {
    let result = false
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const a = ring[i]!,
        b = ring[j]!
      if (
        a[1]! > point[2] !== b[1]! > point[2] &&
        point[0] < ((b[0]! - a[0]!) * (point[2] - a[1]!)) / (b[1]! - a[1]!) + a[0]!
      )
        result = !result
    }
    return result
  }
  return inside(boundary.map((p) => [p[0], p[2]])) && !('holes' in host && host.holes?.some(inside))
}

export function surfacePlanElevation(host: AnyNode, point: Vec3, get: SurfaceGet = noNode): number {
  const feature = surfaceFeatures(host, get).find(
    (feature) => Math.abs(evaluateSurface(host, feature, 0, 0, get).axes[1][1]) > 0.9,
  )
  if (!feature) return 0
  const at = surfaceCoordinates(host, feature, point, get)
  return evaluateSurface(host, feature, at.u, at.v, get).position[1]
}

/** Composite roofs expose their authored surface members to plan picking. */
export function placementSurfaceHosts(host: AnyNode, get: SurfaceGet): AnyNode[] {
  return surfaceHostOf(host)?.members?.(host, get) ?? [host]
}
