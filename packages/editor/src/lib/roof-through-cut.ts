import {
  type AnyNode,
  evaluateSurface,
  nodeRegistry,
  roofSurfaceFeatureAt,
  surfaceFeatures,
} from '@pascal-app/core'

type Vec3 = [number, number, number]

/** A face stops at its cut's edge; the pointer keeps to the roof this far past it. */
const CUT_MARGIN = 0.1

const sum = (a: readonly number[], b: readonly number[]) =>
  a.reduce((total, value, axis) => total + value * b[axis]!, 0)

/**
 * Where a ray meets the roof through the hole the carried node cuts in it, everything in the
 * roof's own frame. Null when the ray passes beside the node: what it hits there is what is seen.
 */
export function roofThroughCut(
  roof: AnyNode,
  carried: AnyNode,
  ray: { origin: Vec3; direction: Vec3 },
): { feature: string; point: Vec3; distance: number } | null {
  if (!('position' in carried) || !Array.isArray(carried.position)) return null
  const footprint = nodeRegistry.forNode(carried)?.capabilities?.alignmentFootprint?.(carried)
  if (!footprint) return null
  const [halfX, halfZ] =
    footprint.shape === 'aabb'
      ? [Math.max(-footprint.minX, footprint.maxX), Math.max(-footprint.minZ, footprint.maxZ)]
      : [footprint.dimensions[0] / 2, footprint.dimensions[2] / 2]
  const rotation = 'rotation' in carried ? carried.rotation : 0
  const yaw = Array.isArray(rotation) ? rotation[1] : typeof rotation === 'number' ? rotation : 0
  let nearest: { feature: string; point: Vec3; distance: number } | null = null
  for (const feature of surfaceFeatures(roof)) {
    const plane = evaluateSurface(roof, feature, 0, 0)
    const facing = sum(plane.axes[1], ray.direction)
    if (facing > -1e-8) continue
    const distance =
      sum(
        plane.axes[1],
        plane.position.map((value, axis) => value - ray.origin[axis]!),
      ) / facing
    if (distance < 0 || (nearest && distance >= nearest.distance)) continue
    const point = ray.origin.map((value, axis) => value + distance * ray.direction[axis]!) as Vec3
    if (roofSurfaceFeatureAt(roof, point) !== feature) continue
    const dx = point[0] - carried.position[0]
    const dz = point[2] - carried.position[2]
    const x = dx * Math.cos(yaw) - dz * Math.sin(yaw)
    const z = dx * Math.sin(yaw) + dz * Math.cos(yaw)
    if (Math.abs(x) > halfX + CUT_MARGIN || Math.abs(z) > halfZ + CUT_MARGIN) continue
    nearest = { feature, point, distance }
  }
  return nearest
}
