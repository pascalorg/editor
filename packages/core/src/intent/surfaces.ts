import { getRunSpanGroups } from '../lib/cabinet-spans'
import { surfaceHostOf } from '../registry/surface-host'
import type { RoofSegmentNode } from '../schema/nodes/roof-segment'
import { builtinSurfacePose } from './surface-pose-adapters'

export { shelfBoardSurfaces } from '../node-behaviors/shelf-surfaces'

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
import type { SurfaceBinding } from '../schema/intent'
import type { AnyNode } from '../schema/types'

type SurfaceGet = (id: string) => AnyNode | undefined
const noNode: SurfaceGet = () => undefined

export const dot = (a: Vec3, b: Vec3) => a.reduce((sum, value, i) => sum + value * b[i]!, 0)
export const cross = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
]
export const unit = (v: Vec3): Vec3 => {
  const length = Math.hypot(...v)
  return v.map((n) => n / length) as Vec3
}
export const subtract = (a: Vec3, b: Vec3): Vec3 => a.map((n, i) => n - b[i]!) as Vec3

/** Declared surfaces only. An arbitrary mesh hit never becomes a persistent reference. */
export function surfaceFeatures(node: AnyNode, get: SurfaceGet = noNode): string[] {
  return surfaceHostOf(node)?.features?.(node, get) ?? []
}

/** Host-local surface chart. u/v are metres in the chart (roof charts use plan X/Z). */
export function evaluateSurface(
  node: AnyNode,
  feature: string,
  u: number,
  v: number,
  get: SurfaceGet = noNode,
): Frame {
  if (![u, v].every(Number.isFinite) || !surfaceFeatures(node, get).includes(feature))
    throw new Error(`Unavailable surface ${node.id}#${feature}`)
  const result = surfaceHostOf(node)?.evaluate?.(node, feature, u, v, get)
  if (!result) throw new Error('Unavailable surface')
  return result
}

export function relativeSurfaceFrame(surface: Frame, parent: Frame): Frame {
  return {
    position: parent.axes.map((axis) =>
      dot(subtract(surface.position, parent.position), axis),
    ) as Vec3,
    axes: surface.axes.map((axis) => parent.axes.map((p) => dot(axis, p)) as Vec3) as Frame['axes'],
  }
}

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

/** Inverse chart used by both placement and copies; roof charts deliberately retain plan metres. */
export function surfaceCoordinates(
  node: AnyNode,
  feature: string,
  point: Vec3,
  get: SurfaceGet = noNode,
): { u: number; v: number; offset: number } {
  const custom = surfaceHostOf(node)?.coordinates?.(node, feature, point, get)
  if (custom) return custom
  const f = evaluateSurface(node, feature, 0, 0, get),
    delta = subtract(point, f.position)
  return { u: dot(delta, f.axes[0]), v: dot(delta, f.axes[2]), offset: dot(delta, f.axes[1]) }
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
  return surfaceHostOf(hit)?.hit?.(hit, point, nodes, opening) ?? { host: hit }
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
  const adapt = builtinSurfacePose(node) ?? nodeRegistry.get(node.type)?.surfacePose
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

/** Roof picks use the actual height field, including in plan where the cursor has no height. */
export function roofSurfaceFeatureAt(host: AnyNode, point: Vec3): string | undefined {
  return surfaceHostOf(host)?.featureAt?.(host, point)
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
  const boundary = surfaceHostOf(node)?.boundary?.(node, feature, get)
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

/** Countertop identities and heights share the renderer's contiguous module spans. */
export function countertopSurfaces(node: Extract<AnyNode, { type: 'cabinet' }>, get: SurfaceGet) {
  if (!node.withCountertop || node.countertopThickness <= 0) return []
  const modules = node.children.map(get).filter((child) => child?.type === 'cabinet-module')
  const groups = getRunSpanGroups(modules, { runTier: node.runTier })
  return groups
    .filter(({ span }) => span.hasCountertop)
    .flatMap(({ span, modules }, index) => {
      const minX = span.minX - node.countertopOverhang
      const maxX = span.maxX + node.countertopOverhang
      const minZ = span.minZ - (node.barLedge?.edge === 'back' ? 0 : node.countertopBackOverhang)
      const maxZ = span.maxZ + node.countertopOverhang
      const tops = modules.map((module) => ({
        feature: `countertop:${module.id}`,
        height: span.topY + node.countertopThickness,
        minX,
        maxX,
        minZ,
        maxZ,
      }))
      const bar = node.barLedge
      if (
        bar &&
        (bar.edge === 'back' ||
          (bar.edge === 'left' && index === 0) ||
          (bar.edge === 'right' && index === groups.length - 1))
      ) {
        const edgeZ = span.minZ - (node.withFinishedBack ? node.boardThickness : 0)
        tops.push({
          feature: `bar:${bar.edge}:${modules[0]!.id}`,
          height: bar.height,
          minX:
            bar.edge === 'left' ? span.minX - bar.depth : bar.edge === 'right' ? span.maxX : minX,
          maxX:
            bar.edge === 'right' ? span.maxX + bar.depth : bar.edge === 'left' ? span.minX : maxX,
          minZ: bar.edge === 'back' ? edgeZ - bar.depth : minZ,
          maxZ: bar.edge === 'back' ? edgeZ : maxZ,
        })
      }
      return tops
    })
}

export function surfaceParentHeight(node: AnyNode | undefined): number | undefined {
  return node?.type === 'level' ? node.height : 2.5
}

export function roofSurfaceMembers(
  node: Extract<AnyNode, { type: 'roof' }>,
  get: SurfaceGet,
): RoofSegmentNode[] {
  return node.children
    .map(get)
    .filter((child): child is RoofSegmentNode => child?.type === 'roof-segment')
}
