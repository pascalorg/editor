import {
  type AnyNode,
  createDormerDefaultWindow,
  DormerNode,
  evaluateSurface,
  getDormerDefaultWindowFace,
  getRoofSegmentSurfaceY,
  isNativeRoofSegment,
  type PlacementDefinition,
  type PlacementEditPlan,
  type RoofSegmentNode,
} from '@pascal-app/core'

/** A new dormer looks down the slope under it, and R turns it from there. */
export const landDormer: NonNullable<PlacementDefinition<DormerNode>['placeOnHost']> = (
  node,
  { host, nodes, turned },
) => {
  const at = node.surfaceBinding
  if (!at || nodes[node.id]) return null
  const [x, , z] = evaluateSurface(host, at.feature, at.u, at.v).axes[1]
  if (Math.hypot(x, z) < 1e-6) return null
  const yaw = Math.atan2(x, z)
  return { node: { ...node, rotation: turned?.(yaw) ?? yaw }, valid: true }
}

const STANDARD = DormerNode.parse({})

/** Roof left showing under a new dormer's window, and wall over it. */
const UNDER_WINDOW = 0.15
const OVER_WINDOW = 0.06

/**
 * A new dormer whose window nobody has placed yet, made to suit the slope it lands on: the window
 * goes midway between the roof and the eave, and the walls rise only if it does not fit there. One
 * of the standard size also runs back until its ridge meets the slope, as far as the slope goes
 * down in front of it.
 */
function fitDormerToSlope(node: DormerNode, host: RoofSegmentNode): DormerNode {
  if (node.windowOffsetY !== STANDARD.windowOffsetY) return node
  const forward = getDormerDefaultWindowFace(node, host) === 'front' ? 1 : -1
  const [dx, dz] = [Math.sin(node.rotation) * forward, Math.cos(node.rotation) * forward]
  const [x, y, z] = node.position
  /** The roof's height over the dormer's own, `out` ahead of its middle and `aside` of it. */
  const roofAt = (out: number, aside = 0) =>
    getRoofSegmentSurfaceY(host, x + dx * out + dz * aside, z + dz * out - dx * aside) - y
  const wallFrom = (half: number) =>
    Math.max(roofAt(half, -node.windowWidth / 2), roofAt(half, node.windowWidth / 2)) + UNDER_WINDOW
  const wallsFor = (half: number) =>
    Math.max(node.height, wallFrom(half) + node.windowHeight + OVER_WINDOW)
  let half = node.depth / 2
  if (node.depth === STANDARD.depth && node.height === STANDARD.height) {
    const showsBehind = (at: number) => wallsFor(at) + node.roofHeight - roofAt(-at)
    const reach = (size: number, at: number, along: number) =>
      Math.abs(along) < 1e-6
        ? Number.POSITIVE_INFINITY
        : (size / 2 - at * Math.sign(along)) / Math.abs(along)
    const room = Math.min(reach(host.width, x, dx), reach(host.depth, z, dz))
    let least = showsBehind(half)
    for (let next = half + 0.1; next <= room && least > 0; next += 0.1) {
      const shows = showsBehind(next)
      if (shows > least - 1e-6) continue
      half = next
      least = shows
    }
  }
  const height = wallsFor(half)
  return {
    ...node,
    depth: half * 2,
    height,
    windowOffsetY: (wallFrom(half) + height - OVER_WINDOW + node.wallSkirtHeight) / 2,
  }
}

/** A dormer comes with its window, on the face that clears the roof. */
export function planPlacedDormer(
  placed: DormerNode,
  nodes: Readonly<Record<string, AnyNode>>,
): PlacementEditPlan<DormerNode> {
  const parent = placed.parentId ? nodes[placed.parentId] : undefined
  const host = isNativeRoofSegment(parent) ? parent : undefined
  const node = host ? fitDormerToSlope(placed, host) : placed
  const window = createDormerDefaultWindow(
    node,
    `window_${node.id.replace(/^dormer_/, '')}_default`,
    getDormerDefaultWindowFace(placed, host),
  )
  return { node, creates: [{ node: window, parentId: node.id }] }
}
