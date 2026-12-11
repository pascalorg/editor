import type { z } from 'zod'
import type { AnyNode, FenceFeatureNode, FenceNode } from '../../schema'
import type { FenceFeature } from '../../schema/nodes/fence'
import {
  getFenceCenterlineFrameAt,
  getFenceCenterlineLength,
  sampleFenceCenterline,
} from './fence-centerline'

export type FenceFeatureData = z.infer<typeof FenceFeature>
export type FenceWithFeatures = FenceNode & { features?: FenceFeatureData[] }
export type ResolvedFenceFeature = FenceFeatureData & {
  startT: number
  endT: number
  centerT: number
}

export function fenceFeaturePlacementIssue(
  fence: FenceWithFeatures,
  feature: FenceFeatureData,
): 'width' | 'end' | 'overlap' | null {
  const length = getFenceCenterlineLength(fence)
  const margin = Math.max(fence.postSize / 2, 0.04)
  const start = feature.center - feature.width / 2
  const end = feature.center + feature.width / 2
  const gap = Math.max(fence.postSize, 0.05)
  if (feature.width < 0.35 || !Number.isFinite(start) || !Number.isFinite(end)) return 'width'
  if (start < margin || end > length - margin) return 'end'
  if (
    (fence.features ?? []).some(
      (other) =>
        other.id !== feature.id &&
        start < other.center + other.width / 2 + gap &&
        end > other.center - other.width / 2 - gap,
    )
  )
    return 'overlap'
  return null
}

export function canPlaceFenceFeature(fence: FenceWithFeatures, feature: FenceFeatureData): boolean {
  return fenceFeaturePlacementIssue(fence, feature) === null
}

export function resolveFenceFeatures(fence: FenceWithFeatures): ResolvedFenceFeature[] {
  const length = getFenceCenterlineLength(fence)
  if (length < 0.35) return []
  return [...(fence.features ?? [])]
    .sort((a, b) => a.center - b.center)
    .filter((feature) => canPlaceFenceFeature(fence, feature))
    .map((feature) => ({
      ...feature,
      startT: (feature.center - feature.width / 2) / length,
      endT: (feature.center + feature.width / 2) / length,
      centerT: feature.center / length,
    }))
}

export function projectPointToFence(fence: FenceNode, point: readonly [number, number]) {
  const points = sampleFenceCenterline(fence)
  let traversed = 0
  let distance = Infinity
  let center = 0
  for (let index = 1; index < points.length; index += 1) {
    const a = points[index - 1]!
    const b = points[index]!
    const dx = b.x - a.x
    const dy = b.y - a.y
    const length = Math.hypot(dx, dy)
    if (length < 1e-8) continue
    const t = Math.max(
      0,
      Math.min(1, ((point[0] - a.x) * dx + (point[1] - a.y) * dy) / (length * length)),
    )
    const nextDistance = Math.hypot(point[0] - a.x - dx * t, point[1] - a.y - dy * t)
    if (nextDistance < distance) {
      distance = nextDistance
      center = traversed + length * t
    }
    traversed += length
  }
  return { center, distance }
}

export function getFenceGateLeaves(fence: FenceNode, feature: ResolvedFenceFeature) {
  const a = getFenceCenterlineFrameAt(fence, feature.startT).point
  const b = getFenceCenterlineFrameAt(fence, feature.endT).point
  const length = Math.hypot(b.x - a.x, b.y - a.y)
  const ux = (b.x - a.x) / Math.max(length, 1e-6)
  const uz = (b.y - a.y) / Math.max(length, 1e-6)
  const gap = Math.min(Math.max(fence.postSize / 2 + 0.025, 0.06), length * 0.15)
  const usable = Math.max(0.05, length - 2 * gap)
  const double = feature.leafType === 'double'
  const split = feature.leafSplit ?? 0.5
  const outward = feature.swing === 'outward' ? -1 : 1
  const sliding = feature.operation === 'slide'
  const angle = sliding ? 0 : (((feature.openAngle ?? 0) * Math.PI) / 180) * outward
  // A sliding leaf parks beside the fence, past its hinge side, clear of the posts. It steps off the
  // fence line over the first part of its travel, so closed it sits in the opening.
  const open = sliding ? Math.min(Math.max((feature.openAngle ?? 0) / 90, 0), 1) : 0
  const offset = (fence.postSize / 2 + 0.06) * Math.min(open / 0.15, 1) * outward
  // The slide runs along the fence's own centerline, which bends away from the opening's chord on
  // an arc or spline. Its parameter is proportional to length along the fence.
  const fenceLength = sliding && open > 0 ? Math.max(getFenceCenterlineLength(fence), 1e-6) : 1
  return (double ? (['left', 'right'] as const) : [feature.hinge ?? 'left']).map((side) => {
    const sign = side === 'left' ? 1 : -1
    const width = double
      ? Math.max(0.025, usable * (side === 'left' ? split : 1 - split) - 0.015)
      : usable
    const travel = -sign * (width + gap) * open
    const hinge =
      side === 'left'
        ? { x: a.x + ux * gap, y: a.y + uz * gap }
        : { x: b.x - ux * gap, y: b.y - uz * gap }
    const closedAngle = Math.atan2(uz * sign, ux * sign)
    let rotation = closedAngle + angle * sign
    if (sliding && open > 0) {
      // Moved by the centerline's own displacement and turn between the closed hinge and the
      // travelled one, so the leaf follows the rails and does not jump as it starts to move.
      const restT = side === 'left' ? feature.startT + gap / fenceLength : feature.endT - gap / fenceLength
      const rest = getFenceCenterlineFrameAt(fence, restT)
      const moved = getFenceCenterlineFrameAt(
        fence,
        Math.min(Math.max(restT + travel / fenceLength, 0), 1),
      )
      hinge.x += moved.point.x - rest.point.x
      hinge.y += moved.point.y - rest.point.y
      rotation +=
        Math.atan2(moved.tangent.y, moved.tangent.x) - Math.atan2(rest.tangent.y, rest.tangent.x)
      const tx = Math.cos(rotation - closedAngle) * ux - Math.sin(rotation - closedAngle) * uz
      const tz = Math.sin(rotation - closedAngle) * ux + Math.cos(rotation - closedAngle) * uz
      hinge.x -= tz * offset
      hinge.y += tx * offset
    }
    return {
      hinge,
      width,
      rotation,
      closedAngle,
      end: { x: hinge.x + Math.cos(rotation) * width, y: hinge.y + Math.sin(rotation) * width },
    }
  })
}

export function isFenceFeatureNode(node: AnyNode | undefined): node is FenceFeatureNode {
  return node?.type === 'fence-gate' || node?.type === 'fence-opening'
}

export function fenceFeatureData(node: FenceFeatureNode): FenceFeatureData {
  return { ...node, kind: node.type === 'fence-gate' ? 'gate' : 'opening' }
}

export function fenceWithFeatures(
  fence: FenceWithFeatures,
  children: readonly (AnyNode | undefined)[],
): FenceWithFeatures {
  return {
    ...fence,
    features: [
      ...children
        .filter(isFenceFeatureNode)
        .filter((n) => n.visible !== false)
        .map(fenceFeatureData),
      ...(fence.features ?? []),
    ],
  }
}
