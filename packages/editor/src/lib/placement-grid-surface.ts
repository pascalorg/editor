import {
  type AnyNode,
  editRecord,
  evaluateSurface,
  openingHostFeatures,
  openingHostFrame,
  surfaceFeatures,
  worldPoses,
} from '@pascal-app/core'
import { composeFrames } from '@pascal-app/core/procedural-items'
import { Vector3 } from 'three'
import { clearPlacementSurface, publishPlacementSurface } from './active-placement-surface'

export type PlacementGridSurface = {
  point: [number, number, number]
  normal: [number, number, number]
  anchor?: [number, number, number]
  tangentU?: [number, number, number]
  tangentV?: [number, number, number]
}

export type PlacementGridContactSurface = {
  target: string
  feature: string
  u: number
  v: number
}

const scratchPoint = new Vector3()
const scratchNormal = new Vector3()
const scratchAnchor = new Vector3()
const scratchTangentU = new Vector3()
const scratchTangentV = new Vector3()

function openingFeatureForNode(node: AnyNode, features: readonly string[]): string | undefined {
  if ('roofFace' in node && typeof node.roofFace === 'string' && features.includes(node.roofFace))
    return node.roofFace
  if (
    'dormerFace' in node &&
    typeof node.dormerFace === 'string' &&
    features.includes(node.dormerFace)
  )
    return node.dormerFace
  if (features.includes('a') && features.includes('b'))
    return 'side' in node && node.side === 'back' ? 'b' : 'a'
  return features[0]
}

/**
 * Derive the construction grid plane for any bound, transiently snapped, or hosted node
 * purely from its surface chart (no per-kind switch, no scene-graph reads).
 */
export function resolvePlacementGridSurface(
  node: AnyNode,
  nodes: Readonly<Record<string, AnyNode>>,
  poses?: ReturnType<typeof worldPoses>,
  contactSurface?: PlacementGridContactSurface,
  fallbackPoint?: [number, number, number],
): PlacementGridSurface | null {
  const get = (id: string) => nodes[id]
  const resolvedPoses =
    poses ??
    (() => {
      const overlay = editRecord(nodes)
      overlay[node.id] = node
      return worldPoses(overlay, { explicitParents: true })
    })()

  const binding = contactSurface ?? ('surfaceBinding' in node ? node.surfaceBinding : undefined)
  if (binding) {
    const host = nodes[binding.target]
    if (host && surfaceFeatures(host, get).includes(binding.feature)) {
      const hostPose = resolvedPoses.pose(host.id)
      const localAt = evaluateSurface(host, binding.feature, binding.u, binding.v, get)
      const localOrigin = evaluateSurface(host, binding.feature, 0, 0, get)
      const worldAt = hostPose ? composeFrames(hostPose, localAt) : localAt
      const worldOrigin = hostPose ? composeFrames(hostPose, localOrigin) : localOrigin
      return {
        point: worldAt.position,
        normal: worldAt.axes[1],
        anchor: worldOrigin.position,
        tangentU: worldAt.axes[0],
        tangentV: worldAt.axes[2],
      }
    }
  }

  const parent = node.parentId ? nodes[node.parentId] : undefined
  if (parent) {
    const features = openingHostFeatures(parent)
    const feature = features.length ? openingFeatureForNode(node, features) : undefined
    if (feature) {
      const u =
        'center' in node && typeof node.center === 'number'
          ? node.center
          : 'position' in node && Array.isArray(node.position)
            ? node.position[0]
            : 0
      const v =
        'center' in node && typeof node.center === 'number'
          ? 0
          : 'position' in node && Array.isArray(node.position)
            ? node.position[1]
            : 0
      const localAt = openingHostFrame(parent, feature, u, v, get)
      const localOrigin = openingHostFrame(parent, feature, 0, 0, get)
      if (localAt && localOrigin) {
        const hostPose = resolvedPoses.pose(parent.id)
        const worldAt = hostPose ? composeFrames(hostPose, localAt) : localAt
        const worldOrigin = hostPose ? composeFrames(hostPose, localOrigin) : localOrigin
        return {
          point: worldAt.position,
          normal: worldAt.axes[1],
          anchor: worldOrigin.position,
          tangentU: worldAt.axes[0],
          tangentV: worldAt.axes[2],
        }
      }
    }
  }

  if (fallbackPoint) return { point: fallbackPoint, normal: [0, 1, 0] }
  const nodePose = !node.parentId || nodes[node.parentId] ? resolvedPoses.pose(node.id) : null
  if (!nodePose) return null
  return { point: nodePose.position, normal: [0, 1, 0] }
}

/** Publish the resolved surface to the shared grid channel, or clear it when inactive. */
export function syncPlacementGridSurface(
  node: AnyNode | null,
  nodes: Readonly<Record<string, AnyNode>>,
  poses?: ReturnType<typeof worldPoses>,
  contactSurface?: PlacementGridContactSurface,
  fallbackPoint?: [number, number, number],
): void {
  if (!node) {
    clearPlacementSurface()
    return
  }
  const surface = resolvePlacementGridSurface(node, nodes, poses, contactSurface, fallbackPoint)
  if (!surface) {
    clearPlacementSurface()
    return
  }
  scratchPoint.set(...surface.point)
  scratchNormal.set(...surface.normal)
  const anchor = surface.anchor ? scratchAnchor.set(...surface.anchor) : undefined
  const tangentU = surface.tangentU ? scratchTangentU.set(...surface.tangentU) : undefined
  const tangentV = surface.tangentV ? scratchTangentV.set(...surface.tangentV) : undefined
  publishPlacementSurface(scratchPoint, scratchNormal, 'surface', anchor, tangentU, tangentV)
}
