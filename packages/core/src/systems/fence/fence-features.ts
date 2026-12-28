import type { z } from 'zod'
import type { AnyNode, FenceFeatureNode, FenceNode } from '../../schema'
import type { FenceFeature } from '../../schema/nodes/fence'
import type { Point2D } from '../wall/wall-mitering'
import {
  getFenceCenterlineFrameAt,
  getFenceCenterlineLength,
  sampleFenceCenterline,
} from './fence-centerline'

export type FenceFeatureData = z.infer<typeof FenceFeature>
export type FenceWithFeatures = FenceNode & {
  features?: FenceFeatureData[]
  /**
   * The fence's other features, when `features` holds only the ones being built: a sliding gate
   * parks its leaves clear of them.
   */
  neighborFeatures?: FenceFeatureData[]
}
export type ResolvedFenceFeature = FenceFeatureData & {
  startT: number
  endT: number
  centerT: number
}

/** A gate that just fits does: the last digits of a length do not take it away. */
const EPSILON = 1e-6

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
  if (start < margin - EPSILON || end > length - margin + EPSILON) return 'end'
  if (
    (fence.features ?? []).some(
      (other) =>
        other.id !== feature.id &&
        start < other.center + other.width / 2 + gap - EPSILON &&
        end > other.center - other.width / 2 - gap + EPSILON,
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
  return (
    [...(fence.features ?? [])]
      .sort((a, b) => a.center - a.width / 2 - (b.center - b.width / 2))
      // Two that overlap both stand: Alt lets a person place them so.
      .filter((feature) => ['overlap', null].includes(fenceFeaturePlacementIssue(fence, feature)))
      .map((feature) => ({
        ...feature,
        startT: (feature.center - feature.width / 2) / length,
        endT: (feature.center + feature.width / 2) / length,
        centerT: feature.center / length,
      }))
  )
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

type GateLeafSide = 'left' | 'right'

function gateLeafLayout(fence: FenceNode, feature: ResolvedFenceFeature) {
  const a = getFenceCenterlineFrameAt(fence, feature.startT).point
  const b = getFenceCenterlineFrameAt(fence, feature.endT).point
  const length = Math.hypot(b.x - a.x, b.y - a.y)
  const gap = Math.min(Math.max(fence.postSize / 2 + 0.025, 0.06), length * 0.15)
  const usable = Math.max(0.05, length - 2 * gap)
  const double = feature.leafType === 'double'
  const split = feature.leafSplit ?? 0.5
  const sides: GateLeafSide[] = double ? ['left', 'right'] : [feature.hinge ?? 'left']
  const leafWidth = (side: GateLeafSide) =>
    double ? Math.max(0.025, usable * (side === 'left' ? split : 1 - split) - 0.015) : usable
  return { a, b, length, gap, usable, double, sides, leafWidth }
}

/**
 * The fence's centerline as a polyline measured by length, the rail a sliding leaf runs along.
 * Sampled once per plan: a spline's frame lookup resamples the whole spline on every call.
 */
type FenceRail = { points: Point2D[]; distances: number[]; length: number }

function fenceRail(fence: FenceNode): FenceRail {
  const points = sampleFenceCenterline(fence)
  const distances = [0]
  for (let index = 1; index < points.length; index += 1) {
    const a = points[index - 1]!
    const b = points[index]!
    distances.push(distances[index - 1]! + Math.hypot(b.x - a.x, b.y - a.y))
  }
  return { points, distances, length: distances[distances.length - 1] ?? 0 }
}

function railPoint(rail: FenceRail, distance: number): Point2D {
  const { points, distances } = rail
  if (points.length < 2) return points[0] ?? { x: 0, y: 0 }
  const s = Math.min(Math.max(distance, 0), rail.length)
  let low = 0
  let high = distances.length - 1
  while (high - low > 1) {
    const middle = (low + high) >> 1
    if (distances[middle]! <= s) low = middle
    else high = middle
  }
  const span = distances[high]! - distances[low]!
  const t = span > 1e-9 ? (s - distances[low]!) / span : 0
  const a = points[low]!
  const b = points[high]!
  return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t }
}

/**
 * How far a sliding leaf may stand off its rail to pass a fence that curves out toward it. Past
 * this a rigid leaf would run visibly clear of the fence it hangs on, so the gate swings instead.
 */
const MAX_SLIDE_BULGE = 0.15
/** Poses checked along a leaf's run for the fence curving toward it. */
const SLIDE_CHECK_STEPS = 24

type SlideLeafPlan = {
  /** Distance along the fence the leaf runs to open fully, signed toward the fence's end. */
  travel: number
  /** The leaf's closed hinge and free end as distances along the rail. */
  hingeAt: number
  endAt: number
  /** How far the fence curves out toward the leaf, past its rail chord, anywhere on its run. */
  bulge: number
}

type SlideGeometry = {
  layout: ReturnType<typeof gateLeafLayout>
  rail: FenceRail
  /** Rail distances of the opening's jambs. */
  startAt: number
  endAt: number
  /** Rail distance per unit of the opening's chord. */
  scale: number
  ux: number
  uz: number
  /** Which side of the fence the leaves run on: +1 left of the chord a→b, −1 right of it. */
  side: number
}

function slideGeometry(fence: FenceNode, feature: ResolvedFenceFeature, rail: FenceRail) {
  const layout = gateLeafLayout(fence, feature)
  const { a, b, length } = layout
  const startAt = feature.startT * rail.length
  const endAt = feature.endT * rail.length
  return {
    layout,
    rail,
    startAt,
    endAt,
    scale: (endAt - startAt) / Math.max(length, 1e-6),
    ux: (b.x - a.x) / Math.max(length, 1e-6),
    uz: (b.y - a.y) / Math.max(length, 1e-6),
    side: feature.swing === 'outward' ? -1 : 1,
  } satisfies SlideGeometry
}

function leafClosedHinge(geometry: SlideGeometry, leafSide: GateLeafSide) {
  const { a, b, gap } = geometry.layout
  const { ux, uz } = geometry
  return leafSide === 'left'
    ? { x: a.x + ux * gap, y: a.y + uz * gap }
    : { x: b.x - ux * gap, y: b.y - uz * gap }
}

/**
 * A leaf moved rigidly along the rail by `shift`: the transform that carries the rail chord under
 * its closed span (hinge to free end) onto the rail chord under the travelled span. On a straight
 * run the two chords are parallel, so the leaf stays parallel to the fence.
 */
function railPose(
  geometry: SlideGeometry,
  plan: Pick<SlideLeafPlan, 'hingeAt' | 'endAt'>,
  shift: number,
) {
  const { rail } = geometry
  const c0 = railPoint(rail, plan.hingeAt)
  const c1 = railPoint(rail, plan.endAt)
  const t0 = railPoint(rail, plan.hingeAt + shift)
  const t1 = railPoint(rail, plan.endAt + shift)
  const turn = Math.atan2(t1.y - t0.y, t1.x - t0.x) - Math.atan2(c1.y - c0.y, c1.x - c0.x)
  const cos = Math.cos(turn)
  const sin = Math.sin(turn)
  const from = { x: (c0.x + c1.x) / 2, y: (c0.y + c1.y) / 2 }
  const to = { x: (t0.x + t1.x) / 2, y: (t0.y + t1.y) / 2 }
  const apply = (point: Point2D) => {
    const dx = point.x - from.x
    const dy = point.y - from.y
    return { x: to.x + cos * dx - sin * dy, y: to.y + sin * dx + cos * dy }
  }
  // The side the leaf stands off toward, turned with it.
  const nx = -geometry.uz * geometry.side
  const ny = geometry.ux * geometry.side
  return { turn, apply, normal: { x: cos * nx - sin * ny, y: sin * nx + cos * ny } }
}

/**
 * How far the fence comes out toward a leaf moved by `shift`, past the line of the leaf itself:
 * the fence's own centerline beside the leaf (its jamb posts included, the open span between
 * them not), measured along the side it stands off toward.
 */
function railBulge(
  geometry: SlideGeometry,
  plan: Pick<SlideLeafPlan, 'hingeAt' | 'endAt'>,
  leafSide: GateLeafSide,
  shift: number,
) {
  const { rail, startAt, endAt } = geometry
  const pose = railPose(geometry, plan, shift)
  const hinge = pose.apply(leafClosedHinge(geometry, leafSide))
  const from = Math.min(plan.hingeAt, plan.endAt) + shift
  const to = Math.max(plan.hingeAt, plan.endAt) + shift
  const distances = [from, to, startAt, endAt]
  for (const distance of rail.distances) distances.push(distance)
  let bulge = 0
  for (const distance of distances) {
    if (distance < from - 1e-9 || distance > to + 1e-9) continue
    if (distance > startAt + 1e-6 && distance < endAt - 1e-6) continue
    const point = railPoint(rail, distance)
    bulge = Math.max(
      bulge,
      (point.x - hinge.x) * pose.normal.x + (point.y - hinge.y) * pose.normal.y,
    )
  }
  return bulge
}

type ParkingZone = { from: number; to: number; side: number }

/**
 * How far past its hinge jamb a swinging gate's leaf on `leafSide` folds back along the fence, on
 * the side it swings to: past 90° it swings out over the fence beside its opening.
 */
function swingFoldBack(
  fence: FenceNode,
  other: ResolvedFenceFeature,
  leafSide: GateLeafSide,
  swings: boolean,
) {
  if (other.kind !== 'gate' || !swings) return 0
  const angle = Math.min(Math.max(other.openAngle ?? 0, 0), 180)
  if (angle <= 90) return 0
  const { sides, leafWidth } = gateLeafLayout(fence, other)
  if (!sides.includes(leafSide)) return 0
  return leafWidth(leafSide) * -Math.cos((angle * Math.PI) / 180)
}

/**
 * Why a gate cannot slide: no free run of fence long enough for a leaf on a side it may use
 * (`room`), or a fence that curves out toward the leaf too far for a rigid leaf to pass (`curve`).
 */
export type FenceGateSlideRefusal = 'room' | 'curve'

type SlidePlan = { geometry: SlideGeometry; leaves: SlideLeafPlan[] }

/**
 * Plans each leaf of one sliding gate, given the parking zones gates before it already hold.
 * A leaf parks on the fence between this opening and the next feature (or the fence's end),
 * clear of other gates' leaves parked on the same side. Refused when a leaf has no such room
 * or the fence curves out too far for a rigid leaf to pass it, so the gate swings instead.
 */
function planGateLeaves(
  fence: FenceNode,
  feature: ResolvedFenceFeature,
  others: readonly ResolvedFenceFeature[],
  zones: readonly ParkingZone[],
  rail: FenceRail,
  /** Gates set to slide that have no room, so swing instead. */
  fallback: ReadonlySet<string> = new Set(),
): SlidePlan | { refused: FenceGateSlideRefusal } {
  const geometry = slideGeometry(fence, feature, rail)
  const { startAt, endAt, scale, side } = geometry
  const { gap, double, sides, leafWidth } = geometry.layout
  // The free run of fence on each side of the opening: to the nearest other opening's jamb, or a
  // leaf another gate parks there on this side, or the fence's end, short of the post and rail a
  // fence joined there (at a corner, across the leaf's path) stands on.
  const endStop = Math.max(fence.thickness, fence.postSize * 1.4, 0.04) / 2 + 0.02
  let lower = endStop
  let upper = rail.length - endStop
  for (const other of others) {
    const otherStart = other.startT * rail.length
    const otherEnd = other.endT * rail.length
    // A swinging gate opened past 90° on this side holds the fence its leaf folds back over.
    const sameSide = (other.swing === 'outward' ? -1 : 1) === side
    const foldBack = (leafSide: GateLeafSide) =>
      sameSide
        ? swingFoldBack(
            fence,
            other,
            leafSide,
            other.operation !== 'slide' || fallback.has(other.id),
          )
        : 0
    if (otherEnd <= startAt + 1e-9) lower = Math.max(lower, otherEnd + foldBack('right'))
    else if (otherStart >= endAt - 1e-9) upper = Math.min(upper, otherStart - foldBack('left'))
  }
  for (const zone of zones) {
    if (zone.side !== side) continue
    if (zone.to <= startAt + 1e-9) lower = Math.max(lower, zone.to)
    else if (zone.from >= endAt - 1e-9) upper = Math.min(upper, zone.from)
  }
  const leaves: SlideLeafPlan[] = []
  for (const leafSide of sides) {
    const width = leafWidth(leafSide) * scale
    const inset = gap * scale
    const hingeAt = leafSide === 'left' ? startAt + inset : endAt - inset
    const endAtLeaf = leafSide === 'left' ? hingeAt + width : hingeAt - width
    const ownRoom = leafSide === 'left' ? startAt - lower : upper - endAt
    const farRoom = leafSide === 'left' ? upper - endAt : startAt - lower
    const toOwnSide = leafSide === 'left' ? -1 : 1
    let travel: number
    if (ownRoom >= width - 1e-9) travel = toOwnSide * (width + inset)
    // A single leaf may instead run across the opening and park past the far jamb.
    else if (!double && farRoom >= width + inset - 1e-9) travel = -toOwnSide * (width + 2 * inset)
    else return { refused: 'room' }
    const plan = { hingeAt, endAt: endAtLeaf }
    let bulge = 0
    for (let step = 1; step <= SLIDE_CHECK_STEPS; step += 1)
      bulge = Math.max(
        bulge,
        railBulge(geometry, plan, leafSide, (travel * step) / SLIDE_CHECK_STEPS),
      )
    if (bulge > MAX_SLIDE_BULGE) return { refused: 'curve' }
    leaves.push({ travel, hingeAt, endAt: endAtLeaf, bulge })
  }
  return { geometry, leaves }
}

/**
 * Plans a sliding gate among the fence's other features. Gates claim parking room in order along
 * the fence, so two gates facing the same free run never park their leaves in the same place.
 */
function planFenceGateSlide(
  fence: FenceWithFeatures,
  feature: ResolvedFenceFeature,
): SlidePlan | { refused: FenceGateSlideRefusal } | null {
  if (feature.operation !== 'slide' || feature.kind !== 'gate') return null
  const rail = fenceRail(fence)
  if (rail.length < 1e-6) return { refused: 'room' }
  const listed = resolveFenceFeatures({
    ...fence,
    features: [...(fence.features ?? []), ...(fence.neighborFeatures ?? [])],
  })
  const byId = new Map<string, ResolvedFenceFeature>()
  for (const other of listed) if (!byId.has(other.id)) byId.set(other.id, other)
  byId.set(feature.id, feature)
  const ordered = [...byId.values()].sort(
    (first, second) => first.centerT - second.centerT || first.id.localeCompare(second.id),
  )
  // Gates claim parking room in order along the fence. One set to slide with no room swings
  // instead, and folds back like any swinging gate, which can take room from another gate, or give
  // some back. So the fence is planned again, from scratch, with the gates the last pass refused
  // swinging, until a pass refuses the same gates it assumed. Should passes repeat without
  // settling, every gate any of them refused swings (one more pass, with those held), which keeps
  // all parked leaves clear. Every gate's plan comes from the same final pass, whichever gate asks.
  const slides = (gate: ResolvedFenceFeature) => gate.kind === 'gate' && gate.operation === 'slide'
  // Why each gate was last refused, so a held gate keeps its own reason (room, or the curve).
  const reasons = new Map<string, { refused: FenceGateSlideRefusal }>()
  const planPass = (swinging: ReadonlySet<string>, held: boolean) => {
    const zones: ParkingZone[] = []
    const plans = new Map<string, SlidePlan>()
    const refusals = new Map<string, { refused: FenceGateSlideRefusal }>()
    for (const gate of ordered) {
      if (!slides(gate)) continue
      if (held && swinging.has(gate.id)) {
        refusals.set(gate.id, reasons.get(gate.id) ?? { refused: 'room' })
        continue
      }
      const others = ordered.filter((other) => other !== gate)
      const plan = planGateLeaves(fence, gate, others, zones, rail, swinging)
      if ('refused' in plan) {
        refusals.set(gate.id, plan)
        reasons.set(gate.id, plan)
        continue
      }
      plans.set(gate.id, plan)
      for (const leaf of plan.leaves) {
        const from = Math.min(leaf.hingeAt, leaf.endAt) + leaf.travel
        const to = Math.max(leaf.hingeAt, leaf.endAt) + leaf.travel
        zones.push({ from, to, side: plan.geometry.side })
      }
    }
    return { plans, refusals }
  }
  const key = (ids: Iterable<string>) => [...ids].sort().join('\n')
  const seen = new Set<string>()
  const everRefused = new Set<string>()
  let swinging = new Set<string>()
  let result = planPass(swinging, false)
  for (let pass = 0; pass <= ordered.length; pass += 1) {
    const refused = new Set(result.refusals.keys())
    for (const id of refused) everRefused.add(id)
    if (key(refused) === key(swinging)) break
    seen.add(key(swinging))
    if (seen.has(key(refused)) || pass === ordered.length) {
      result = planPass(everRefused, true)
      break
    }
    swinging = refused
    result = planPass(swinging, false)
  }
  return result.plans.get(feature.id) ?? result.refusals.get(feature.id) ?? null
}

/** A gate's slide plan, or null when it does not slide (or cannot). */
function fenceGateSlidePlan(fence: FenceWithFeatures, feature: ResolvedFenceFeature) {
  const plan = planFenceGateSlide(fence, feature)
  return plan && 'leaves' in plan ? plan : null
}

/** Why `feature` could not slide if it were set to: null when it could. */
export function getFenceGateSlideRefusal(
  fence: FenceWithFeatures,
  feature: ResolvedFenceFeature,
): FenceGateSlideRefusal | null {
  const plan = planFenceGateSlide(fence, { ...feature, operation: 'slide' })
  return plan && 'refused' in plan ? plan.refused : null
}

/**
 * How far, and which way along the fence, each leaf of a sliding gate runs to open fully:
 * toward its hinge side, or for a single leaf across the opening when that side lacks the room.
 * Null when it cannot slide: no free run of fence long enough for a leaf on a side it may use
 * (other openings and other gates' parked leaves taken into account), or a fence that curves out
 * too far for a rigid leaf to pass.
 */
export function getFenceGateSlideTravel(
  fence: FenceWithFeatures,
  feature: ResolvedFenceFeature,
): number[] | null {
  return fenceGateSlidePlan(fence, feature)?.leaves.map((leaf) => leaf.travel) ?? null
}

/**
 * A conservative stand-off for a sliding leaf when the caller cannot measure the rendered fence:
 * half the deepest post or panel plus the leaf with its hardware.
 */
function defaultSlideClearance(fence: FenceNode, feature: ResolvedFenceFeature) {
  const fenceHalf = Math.max(fence.thickness, fence.postSize * 1.4, 0.04) / 2
  const leafHalf = Math.max(feature.thickness ?? 0.06, fence.thickness, 0.03) * 1.1
  return fenceHalf + leafHalf + 0.02
}

export type FenceGateLeaf = {
  hinge: Point2D
  width: number
  rotation: number
  closedAngle: number
  end: Point2D
}

/**
 * A gate's motion, planned once: where each leaf stands at any `openAngle`, and whether it slides.
 *
 * A sliding gate opens in two phases, split by distance so its speed is even: each leaf first
 * steps straight off the fence by its full stand-off (`clearance`, plus however far the fence
 * curves out toward it), and only then runs along the fence, so it never sweeps through a jamb
 * post. `clearance` is the distance between the fence's line and a leaf's that keeps the two apart:
 * half the rendered fence or jamb post, half the leaf with its hardware, and a margin. A gate that
 * has no room to slide (see `getFenceGateSlideTravel`) swings instead of half-opening.
 */
export function getFenceGateMotion(
  fence: FenceWithFeatures,
  feature: ResolvedFenceFeature,
  clearance?: number,
) {
  const { a, b, length, gap, sides, leafWidth } = gateLeafLayout(fence, feature)
  const ux = (b.x - a.x) / Math.max(length, 1e-6)
  const uz = (b.y - a.y) / Math.max(length, 1e-6)
  const outward = feature.swing === 'outward' ? -1 : 1
  const slide = feature.operation === 'slide' ? fenceGateSlidePlan(fence, feature) : null
  const clear = clearance ?? (slide ? defaultSlideClearance(fence, feature) : 0)
  const leaves = sides.map((side, leafIndex) => {
    const plan = slide?.leaves[leafIndex]
    const standOff = clear + (plan?.bulge ?? 0)
    const run = Math.abs(plan?.travel ?? 0)
    return { side, plan, standOff, run, width: leafWidth(side) }
  })

  const at = (openAngle: number): FenceGateLeaf[] => {
    const angle = slide ? 0 : ((openAngle * Math.PI) / 180) * outward
    const open = slide ? Math.min(Math.max(openAngle / 90, 0), 1) : 0
    return leaves.map(({ side, plan, standOff, run, width }) => {
      const sign = side === 'left' ? 1 : -1
      let hinge =
        side === 'left'
          ? { x: a.x + ux * gap, y: a.y + uz * gap }
          : { x: b.x - ux * gap, y: b.y - uz * gap }
      const closedAngle = Math.atan2(uz * sign, ux * sign)
      let rotation = closedAngle + angle * sign
      if (slide && plan && open > 0) {
        const moved = open * (standOff + run)
        const along = Math.max(moved - standOff, 0)
        const stepped = Math.min(moved, standOff)
        const pose = railPose(slide.geometry, plan, run > 0 ? (plan.travel * along) / run : 0)
        const placed = pose.apply(hinge)
        hinge = {
          x: placed.x + pose.normal.x * stepped,
          y: placed.y + pose.normal.y * stepped,
        }
        rotation += pose.turn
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

  /**
   * Opening times (`openAngle` / 90) at which a sliding gate's path turns, for an exported clip:
   * the moment each leaf has stepped off the fence, then even steps along a run that bends (a
   * straight run needs only its end). Empty when the gate does not slide.
   */
  const slideTimes = (): number[] => {
    if (!slide) return []
    const times = new Set<number>([0, 1])
    for (const { plan, standOff, run } of leaves) {
      if (!plan) continue
      const stepEnd = standOff / (standOff + run)
      times.add(stepEnd)
      let straight = true
      for (let step = 1; step <= SLIDE_CHECK_STEPS && straight; step += 1)
        straight =
          Math.abs(railPose(slide.geometry, plan, (plan.travel * step) / SLIDE_CHECK_STEPS).turn) <
          1e-6
      const steps = straight ? 1 : 12
      for (let step = 1; step < steps; step += 1)
        times.add(stepEnd + ((1 - stepEnd) * step) / steps)
    }
    return [...times].sort((first, second) => first - second)
  }

  return { sliding: slide !== null, at, slideTimes }
}

export function getFenceGateLeaves(
  fence: FenceWithFeatures,
  feature: ResolvedFenceFeature,
  clearance?: number,
): FenceGateLeaf[] {
  return getFenceGateMotion(fence, feature, clearance).at(feature.openAngle ?? 0)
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
