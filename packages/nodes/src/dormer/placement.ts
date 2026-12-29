import {
  type AnyNode,
  createDormerDefaultWindow,
  DormerNode,
  getDormerDefaultWindowFace,
  getRoofSegmentSurfaceY,
  defaultI18n as i18n,
  isNativeRoofSegment,
  type PlacedDefinition,
  type PlacementEditPlan,
  type Refusal,
  type RoofSegmentNode,
  validateDormerPlacement,
} from '@pascal-app/core'

/** A new dormer looks down the slope under it, and R turns it from there. */
export const landDormer: NonNullable<PlacedDefinition<DormerNode>['fit']> = (
  node,
  { surface, nodes, turned },
) => {
  const at = node.surfaceBinding
  if (!at || !surface || nodes[node.id]) return { node }
  const [x, , z] = surface.frame(at.u, at.v).axes[1]
  if (Math.hypot(x, z) < 1e-6) return { node }
  const yaw = Math.atan2(x, z)
  return { node: { ...node, rotation: turned(yaw) } }
}

const STANDARD = DormerNode.parse({})

/** Roof left showing under a new dormer's window, and wall over it. */
const UNDER_WINDOW = 0.15
const OVER_WINDOW = 0.06

/** What a dormer runs back by at a time, at each end. */
const FIT_STEP = 0.1

/**
 * A new dormer whose window nobody has placed yet, made to suit the slope it lands on: the window
 * goes midway between the roof and the eave, and the walls rise only if it does not fit there. One
 * of the standard size also runs back until its ridge meets the slope, as far as the slope goes
 * down in front of it and `steps` go.
 */
function fitDormerToSlope(
  node: DormerNode,
  host: RoofSegmentNode,
  steps = Number.POSITIVE_INFINITY,
): DormerNode {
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
    for (let step = 1; step <= steps && least > 0; step++) {
      const next = STANDARD.depth / 2 + step * FIT_STEP
      if (next > room) break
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

/** Why a dormer cannot stand on this segment where it is; undefined where it can. */
function dormerRefusal(
  dormer: DormerNode,
  host: RoofSegmentNode,
  nodes: Readonly<Record<string, AnyNode>>,
): Refusal | undefined {
  const placement = validateDormerPlacement(nodes, host, {
    ...dormer,
    parentId: host.id,
    roofSegmentId: host.id,
  })
  if (placement.ok) return undefined
  switch (placement.code) {
    case 'overlaps_dormer':
      return {
        reason: i18n._({
          id: 'node.dormer.placement.overlap',
          message: 'Another dormer is in the way.',
        }),
      }
    case 'not_on_slope':
      return {
        reason: i18n._({
          id: 'node.dormer.placement.flat',
          message: 'A dormer needs a pitched roof under it.',
        }),
      }
    case 'too_wide':
      return {
        reason: i18n._({
          id: 'node.dormer.placement.tooWide',
          message: 'The dormer would run past this slope of the roof.',
        }),
      }
    default:
      return {
        reason: i18n._({
          id: 'node.dormer.placement.noFit',
          message: 'A dormer does not fit on this roof.',
        }),
      }
  }
}

/** The most of its fit that a new dormer can stand with, or the whole of it, refused. */
function fitWhereItStands(
  placed: DormerNode,
  host: RoofSegmentNode,
  nodes: Readonly<Record<string, AnyNode>>,
): { node: DormerNode; refused?: Refusal } {
  const attempt = (steps?: number) => {
    const node = fitDormerToSlope(placed, host, steps)
    return { node, refused: dormerRefusal(node, host, nodes) }
  }
  const whole = attempt()
  let over = Math.round((whole.node.depth - placed.depth) / 2 / FIT_STEP)
  if (!whole.refused || over < 1) return whole
  let best = attempt(0)
  if (best.refused) return whole
  let stands = 0
  while (over - stands > 1) {
    const steps = (stands + over) >> 1
    const next = attempt(steps)
    if (next.refused) over = steps
    else {
      stands = steps
      best = next
    }
  }
  return best
}

/**
 * A dormer comes with its window, on the face that clears the roof. It is judged at the size it is
 * fitted to; one that stands already keeps the size it has.
 */
export function planPlacedDormer(
  placed: DormerNode,
  nodes: Readonly<Record<string, AnyNode>>,
): PlacementEditPlan<DormerNode> & { refused?: Refusal } {
  const parent = placed.parentId ? nodes[placed.parentId] : undefined
  const host = isNativeRoofSegment(parent) ? parent : undefined
  const { node, refused } =
    host && !nodes[placed.id]
      ? fitWhereItStands(placed, host, nodes)
      : { node: placed, refused: host && dormerRefusal(placed, host, nodes) }
  const window = createDormerDefaultWindow(
    node,
    `window_${node.id.replace(/^dormer_/, '')}_default`,
    getDormerDefaultWindowFace(placed, host),
  )
  return {
    node,
    creates: [{ node: window, parentId: node.id }],
    refused,
  }
}
