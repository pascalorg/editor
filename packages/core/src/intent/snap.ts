import { spatialAncestry } from '../registry/element-host'
import { resolveParamBounds, resolveParamHost } from '../registry/param-bounds'
import { nodeRegistry } from '../registry/registry'
import type { IntentTopConfig } from '../registry/types'
import { queryNodes } from '../runtime/node-queries'
import { isElementNode, isGeneralElement } from '../schema/element-classes'
import type { Binding, PlanBinding } from '../schema/intent'
import type { StructuralGridNode } from '../schema/nodes/structural-grid'
import type { AnyNode } from '../schema/types'
import { getLevelElevations, getStoredLevelHeight } from '../services/storey'
import { TUNING } from '../tuning'
import {
  type AxisDatum,
  axisAlong,
  axisDatum,
  axisOffset,
  DATUM_REGISTRY,
  gridAxisShownOnLevel,
  MIN_AXIS_SINE,
} from './datums'
import { heightParameter, type IntentGet } from './derived'
import { elementParamSchema } from './parameters'
import { wouldCycle } from './resolver'
import { topFollowOf } from './top-follow'

export const DEFAULT_INTENT_HEIGHT_MIN_M = 0.1
export const DEFAULT_INTENT_HEIGHT_MAX_M = 1000

const EPSILON = 1e-9
const ROUND_FACTOR = 1e6

function round6(value: number): number {
  const rounded = Math.round(value * ROUND_FACTOR) / ROUND_FACTOR
  return Object.is(rounded, -0) ? 0 : rounded
}

export type SnapDatum = {
  target: string
  feature: string
}

export type VerticalDatumOption = {
  target: string
  feature: string
  /** Elevation relative to the follower's own level baseY (meters). */
  localElevation: number
  /** Building-local elevation (meters). */
  buildingElevation: number
  targetType: string
  targetNode: AnyNode
}

export type AxisDatumOption = {
  target: string
  feature: 'axis'
  axis: AxisDatum
  node: StructuralGridNode
}

export type PlanBindingSnapResult = {
  point: [number, number]
  datums: SnapDatum[]
  axes: StructuralGridNode[]
  planBinding: PlanBinding | undefined
  kind: 'crossing' | 'axis' | 'unbind'
  willUnbind: boolean
  distance: number
}

export type TopBindingSnapResult = {
  height: number
  elevation: number
  datum: SnapDatum
  top: Binding
  targetNode: AnyNode
  distance: number
}

export type PhysicalHeightRange = {
  min: number
  max: number
}

export type TopHeightEditResult = {
  patch: Partial<AnyNode>
  value: number
  clamped: boolean
  clampedLimit: 'min' | 'max' | null
  min: number
  max: number
}

const readerFromRecord =
  (nodes: Readonly<Record<string, AnyNode | undefined>>): IntentGet =>
  (id) =>
    nodes[id]

/**
 * A datum's height in the building; a roof's is where it stands highest over the follower, whatever
 * top that one shows.
 */
function verticalDatumElevation(
  follower: AnyNode,
  target: AnyNode,
  feature: string,
  elevations: ReturnType<typeof getLevelElevations>,
  nodes: Readonly<Record<string, AnyNode | undefined>>,
): number | null {
  const get = readerFromRecord(nodes)
  const baseOf = (node: AnyNode) => elevations.get(spatialAncestry(get, node).storey ?? '')?.baseY
  const follow = topFollowOf(follower)
  if (follow && !follow.datum(follower, target, feature)) return null
  if (feature === 'underside') {
    const height = follow?.roofHeight(follower, target, nodes as Record<string, AnyNode>)
    return height == null ? null : height + (baseOf(follower) ?? 0)
  }
  const baseY = baseOf(target) ?? 0
  if (target.type === 'level') {
    if (feature === 'top') return baseY + getStoredLevelHeight(target)
    if (feature === 'elevation') return baseY
  }
  return null
}

/**
 * Lists vertical datums from `DATUM_REGISTRY` available in the follower's building,
 * excluding targets that would create a cycle. A roof is one for a top it stands over.
 */
export function collectVerticalDatums(
  nodes: Readonly<Record<string, AnyNode | undefined>>,
  followerId: string,
  options?: { forField?: 'top' | 'base' },
): VerticalDatumOption[] {
  const get = readerFromRecord(nodes)
  const follower = get(followerId)
  if (!follower) return []
  const { building: buildingId, storey: ownLevelId } = spatialAncestry(get, follower)
  const elevations = getLevelElevations(nodes as Record<string, AnyNode>)
  const ownBaseY = ownLevelId ? (elevations.get(ownLevelId)?.baseY ?? 0) : 0
  const containedIn =
    options?.forField === 'base' && isElementNode(follower) ? follower.containedIn : undefined

  const optionsList: VerticalDatumOption[] = []
  for (const candidate of queryNodes(nodes as Record<string, AnyNode>, {
    type: Object.keys(DATUM_REGISTRY),
  })) {
    if (!candidate || candidate.id === followerId) continue
    const features = DATUM_REGISTRY[candidate.type]
    if (!features) continue
    const verticalFeatures = features.filter((feature) => feature !== 'axis')
    if (verticalFeatures.length === 0) continue
    if (containedIn && candidate.id !== containedIn) continue
    if (spatialAncestry(get, candidate).building !== buildingId) continue
    if (wouldCycle(get, followerId, candidate.id)) continue
    for (const feature of verticalFeatures) {
      if (feature === 'underside' && options?.forField !== 'top') continue
      const buildingElevation = verticalDatumElevation(
        follower,
        candidate,
        feature,
        elevations,
        nodes,
      )
      if (buildingElevation === null) continue
      optionsList.push({
        target: candidate.id,
        feature,
        buildingElevation,
        localElevation: round6(buildingElevation - ownBaseY),
        targetType: candidate.type,
        targetNode: candidate,
      })
    }
  }

  optionsList.sort((left, right) => {
    if (Math.abs(left.buildingElevation - right.buildingElevation) > 1e-6) {
      return left.buildingElevation - right.buildingElevation
    }
    if (left.feature !== right.feature) {
      // When snapping/binding a `top`, prefer the lower storey's `top` over the upper storey's `elevation` at the same Y.
      if (options?.forField === 'top') return left.feature === 'top' ? -1 : 1
      return left.feature === 'elevation' ? -1 : 1
    }
    return left.target.localeCompare(right.target)
  })
  return optionsList
}

/**
 * Lists axis datums from `DATUM_REGISTRY` available in the follower's building
 * (and shown on `levelId` when provided), excluding cycle targets.
 */
export function collectAxisDatums(
  nodes: Readonly<Record<string, AnyNode | undefined>>,
  followerId: string,
  levelId?: string | null,
): AxisDatumOption[] {
  const get = readerFromRecord(nodes)
  const follower = get(followerId)
  const path = spatialAncestry(get, follower)
  const effectiveLevelId = levelId ?? path.storey
  const buildingId =
    path.building ?? (effectiveLevelId && spatialAncestry(get, get(effectiveLevelId)).building)
  if (!buildingId) return []

  const results: AxisDatumOption[] = []
  for (const candidate of queryNodes(nodes as Record<string, AnyNode>, {
    type: Object.keys(DATUM_REGISTRY),
  })) {
    if (!candidate || candidate.id === followerId) continue
    const features = DATUM_REGISTRY[candidate.type]
    if (!features?.includes('axis')) continue
    if (candidate.type !== 'structural-grid') continue
    if (spatialAncestry(get, candidate).building !== buildingId) continue
    if (effectiveLevelId && !gridAxisShownOnLevel(candidate, effectiveLevelId)) continue
    if (wouldCycle(get, followerId, candidate.id)) continue
    const length = Math.hypot(
      candidate.end[0] - candidate.start[0],
      candidate.end[1] - candidate.start[1],
    )
    if (length < EPSILON) continue
    results.push({
      target: candidate.id,
      feature: 'axis',
      axis: axisDatum(candidate),
      node: candidate,
    })
  }
  return results
}

function labelSortFamily(label: string): number {
  if (/^[A-Za-z]+$/.test(label)) return 0
  if (/^\d+$/.test(label)) return 1
  return 2
}

function compareAxisOptions(
  left: AxisDatumOption,
  right: AxisDatumOption,
  preferredPrimaryId?: string,
): number {
  if (preferredPrimaryId) {
    if (left.target === preferredPrimaryId && right.target !== preferredPrimaryId) return -1
    if (right.target === preferredPrimaryId && left.target !== preferredPrimaryId) return 1
  }
  const leftLabel = left.node.label.trim()
  const rightLabel = right.node.label.trim()
  const leftFamily = labelSortFamily(leftLabel)
  const rightFamily = labelSortFamily(rightLabel)
  if (leftFamily !== rightFamily) return leftFamily - rightFamily
  const byLabel = leftLabel.localeCompare(rightLabel, undefined, {
    numeric: true,
    sensitivity: 'base',
  })
  if (byLabel !== 0) return byLabel
  return left.target.localeCompare(right.target)
}

function segmentIntersectionWithSineGuard(
  first: AxisDatumOption,
  second: AxisDatumOption,
): [number, number] | null {
  const det = first.axis.n[0] * second.axis.n[1] - first.axis.n[1] * second.axis.n[0]
  if (Math.abs(det) < MIN_AXIS_SINE) return null
  const firstStart = first.node.start
  const firstEnd = first.node.end
  const secondStart = second.node.start
  const secondEnd = second.node.end
  const firstDx = firstEnd[0] - firstStart[0]
  const firstDz = firstEnd[1] - firstStart[1]
  const secondDx = secondEnd[0] - secondStart[0]
  const secondDz = secondEnd[1] - secondStart[1]
  const denom = firstDx * secondDz - firstDz * secondDx
  if (Math.abs(denom) <= EPSILON) return null
  const ox = secondStart[0] - firstStart[0]
  const oz = secondStart[1] - firstStart[1]
  const t1 = (ox * secondDz - oz * secondDx) / denom
  const t2 = (ox * firstDz - oz * firstDx) / denom
  if (t1 < -EPSILON || t1 > 1 + EPSILON || t2 < -EPSILON || t2 > 1 + EPSILON) return null
  return [round6(firstStart[0] + firstDx * t1), round6(firstStart[1] + firstDz * t1)]
}

function closestPointOnAxisSegment(
  point: readonly [number, number],
  axis: AxisDatumOption,
): { point: [number, number]; distance: number; along: number } {
  const [sx, sz] = axis.node.start
  const [ex, ez] = axis.node.end
  const dx = ex - sx
  const dz = ez - sz
  const lenSq = dx * dx + dz * dz
  if (lenSq <= EPSILON) {
    return {
      point: [sx, sz],
      distance: Math.hypot(point[0] - sx, point[1] - sz),
      along: 0,
    }
  }
  const t = Math.max(0, Math.min(1, ((point[0] - sx) * dx + (point[1] - sz) * dz) / lenSq))
  const px = round6(sx + dx * t)
  const pz = round6(sz + dz * t)
  return {
    point: [px, pz],
    distance: Math.hypot(point[0] - px, point[1] - pz),
    along: round6(axisAlong(axis.axis, [px, 0, pz])),
  }
}

/**
 * Resolves a plan-binding snap during an XZ move drag for any kind declaring `intent.plan`.
 *
 * - Near two crossing axes (`|det| >= MIN_AXIS_SINE`) -> binds `primary` + `secondary` (no `along`).
 * - Sliding along an existing single-axis binding's offset line -> preserves `primary.offset` and updates `along`.
 * - Near a single axis -> binds `primary` (offset 0) + `along`.
 * - Dragging a bound node off all axes -> returns `willUnbind: true` with `planBinding: undefined`.
 * - Dragging an unbound node off all axes -> returns `null`.
 */
export function resolvePlanBindingSnap({
  node,
  nodes,
  point,
  levelId,
  threshold = TUNING.line.intentAxis,
}: {
  node: AnyNode
  nodes: Readonly<Record<string, AnyNode | undefined>>
  point: readonly [number, number]
  levelId?: string | null
  threshold?: number
}): PlanBindingSnapResult | null {
  const existingPlan = 'planBinding' in node ? node.planBinding : undefined
  const axes = collectAxisDatums(nodes, node.id, levelId)

  let bestCrossing: {
    point: [number, number]
    distance: number
    first: AxisDatumOption
    second: AxisDatumOption
  } | null = null

  for (let i = 0; i < axes.length; i += 1) {
    const a = axes[i]!
    for (let j = i + 1; j < axes.length; j += 1) {
      const b = axes[j]!
      const crossing = segmentIntersectionWithSineGuard(a, b)
      if (!crossing) continue
      const distance = Math.hypot(point[0] - crossing[0], point[1] - crossing[1])
      if (distance > threshold) continue
      if (bestCrossing && distance >= bestCrossing.distance) continue
      const ordered = compareAxisOptions(a, b, existingPlan?.primary.target) <= 0 ? [a, b] : [b, a]
      bestCrossing = {
        point: crossing,
        distance,
        first: ordered[0]!,
        second: ordered[1]!,
      }
    }
  }

  if (bestCrossing) {
    return {
      point: bestCrossing.point,
      distance: bestCrossing.distance,
      kind: 'crossing',
      willUnbind: false,
      axes: [bestCrossing.first.node, bestCrossing.second.node],
      datums: [
        { target: bestCrossing.first.target, feature: 'axis' },
        { target: bestCrossing.second.target, feature: 'axis' },
      ],
      planBinding: {
        primary: { target: bestCrossing.first.target, feature: 'axis', offset: 0 },
        secondary: { target: bestCrossing.second.target, feature: 'axis', offset: 0 },
      },
    }
  }

  // Sliding a single-axis-bound node along its existing offset line keeps its offset and updates `along`.
  if (existingPlan && !existingPlan.secondary && Math.abs(existingPlan.primary.offset) > 1e-6) {
    const primaryOption = axes.find((item) => item.target === existingPlan.primary.target)
    if (primaryOption) {
      const currentOffset = axisOffset(primaryOption.axis, [point[0], 0, point[1]])
      const offsetDistance = Math.abs(currentOffset - existingPlan.primary.offset)
      const axisLength = Math.hypot(
        primaryOption.node.end[0] - primaryOption.node.start[0],
        primaryOption.node.end[1] - primaryOption.node.start[1],
      )
      const alongRaw = axisAlong(primaryOption.axis, [point[0], 0, point[1]])
      if (
        offsetDistance <= threshold &&
        alongRaw >= -threshold &&
        alongRaw <= axisLength + threshold
      ) {
        const along = round6(Math.max(0, Math.min(axisLength, alongRaw)))
        const snappedPoint: [number, number] = [
          round6(
            primaryOption.axis.p[0] +
              along * primaryOption.axis.d[0] +
              existingPlan.primary.offset * primaryOption.axis.n[0],
          ),
          round6(
            primaryOption.axis.p[1] +
              along * primaryOption.axis.d[1] +
              existingPlan.primary.offset * primaryOption.axis.n[1],
          ),
        ]
        return {
          point: snappedPoint,
          distance: offsetDistance,
          kind: 'axis',
          willUnbind: false,
          axes: [primaryOption.node],
          datums: [{ target: primaryOption.target, feature: 'axis' }],
          planBinding: {
            primary: {
              target: primaryOption.target,
              feature: 'axis',
              offset: existingPlan.primary.offset,
            },
            along,
          },
        }
      }
    }
  }

  let bestAxis: {
    option: AxisDatumOption
    point: [number, number]
    distance: number
    along: number
  } | null = null
  for (const option of axes) {
    const projected = closestPointOnAxisSegment(point, option)
    if (projected.distance > threshold) continue
    if (bestAxis && projected.distance >= bestAxis.distance) continue
    bestAxis = { option, ...projected }
  }

  if (bestAxis) {
    return {
      point: bestAxis.point,
      distance: bestAxis.distance,
      kind: 'axis',
      willUnbind: false,
      axes: [bestAxis.option.node],
      datums: [{ target: bestAxis.option.target, feature: 'axis' }],
      planBinding: {
        primary: { target: bestAxis.option.target, feature: 'axis', offset: 0 },
        along: bestAxis.along,
      },
    }
  }

  if (existingPlan) {
    return {
      point: [point[0], point[1]],
      distance: Number.POSITIVE_INFINITY,
      kind: 'unbind',
      willUnbind: true,
      axes: [],
      datums: [],
      planBinding: undefined,
    }
  }

  return null
}

/** Returns the normalized `intent.top` config for a registered node kind, or null if unsupported. */
export function getIntentTopConfig(node: AnyNode): IntentTopConfig<AnyNode> | null {
  const top = nodeRegistry.forNode(node)?.intent?.top
  const declared = topFollowOf(node)
  if (!top) return declared ?? null
  return { ...declared, ...(top === true ? {} : (top as IntentTopConfig<AnyNode>)) }
}

/** Reads `node.top` generically for any node carrying a top binding. */
export function getNodeTopBinding(node: AnyNode): Binding | undefined {
  if (!('top' in node)) return undefined
  const top = (node as { top?: Binding }).top
  return top?.target ? top : undefined
}

/** Reads a node's base elevation from its definition `intent.top` metadata (default `position[1] ?? 0`). */
export function getNodeIntentBaseElevation(
  node: AnyNode,
  nodes: Readonly<Record<string, AnyNode | undefined>>,
): number {
  const topConfig = getIntentTopConfig(node)
  if (topConfig?.baseElevation) return topConfig.baseElevation(node, nodes)
  if ('position' in node && Array.isArray(node.position)) {
    return typeof node.position[1] === 'number' ? node.position[1] : 0
  }
  return 0
}

/** Reads a node's plan anchor + direction from its definition `intent.top` metadata. */
export function getNodeIntentPlanAnchor(
  node: AnyNode,
  nodes: Readonly<Record<string, AnyNode | undefined>>,
): { center: readonly [number, number]; direction: readonly [number, number] } {
  const topConfig = getIntentTopConfig(node)
  if (topConfig?.planAnchor) return topConfig.planAnchor(node, nodes)
  if ('position' in node && Array.isArray(node.position)) {
    return {
      center: [node.position[0] ?? 0, node.position[2] ?? 0],
      direction: [1, 0],
    }
  }
  return { center: [0, 0], direction: [1, 0] }
}

/** Resolves the field key representing height on a node declaring `intent.top`. */
export function getNodeIntentHeightFieldKey(
  node: AnyNode,
  nodes: Readonly<Record<string, AnyNode | undefined>>,
): string | undefined {
  const topConfig = getIntentTopConfig(node)
  if (topConfig?.heightFieldKey) return topConfig.heightFieldKey
  if (isGeneralElement(node)) return heightParameter(node, readerFromRecord(nodes))
  return 'height'
}

/** Reads the current resolved height of a node declaring `intent.top` from its definition metadata. */
export function getNodeIntentCurrentHeight(
  node: AnyNode,
  nodes: Readonly<Record<string, AnyNode | undefined>>,
): number {
  const topConfig = getIntentTopConfig(node)
  if (topConfig?.currentHeight) return topConfig.currentHeight(node, nodes)
  if (isGeneralElement(node)) {
    const get = readerFromRecord(nodes)
    const key = heightParameter(node, get)
    if (key) {
      const type = node.typeId ? get(node.typeId) : undefined
      const definition = type?.type === 'element-type' ? type : undefined
      const spec = elementParamSchema(definition, node.shapeSource ?? definition?.shapeSource).find(
        (entry) => entry.id === key,
      )
      const val = node.params?.[key] ?? definition?.params?.[key] ?? spec?.default
      if (typeof val === 'number') return val
    }
  }
  const fieldKey = topConfig?.heightFieldKey ?? 'height'
  const raw = (node as Record<string, unknown>)[fieldKey]
  if (typeof raw === 'number') return raw
  const top = getNodeTopBinding(node)
  if (top?.value !== undefined) {
    return Math.max(0, round6(top.value - getNodeIntentBaseElevation(node, nodes)))
  }
  return 0
}

/** Returns physical min/max height bounds for a node declaring `intent.top`. */
export function getNodeIntentHeightRange(
  node: AnyNode,
  nodes: Readonly<Record<string, AnyNode | undefined>>,
  options?: { surface?: 'inspector' | 'handle' },
): PhysicalHeightRange {
  const topConfig = getIntentTopConfig(node)
  if (options?.surface === 'handle' && topConfig?.handleHeightRange) {
    return topConfig.handleHeightRange(node, nodes)
  }
  if (topConfig?.heightRange) {
    return topConfig.heightRange(node, nodes)
  }
  if (isGeneralElement(node)) {
    const get = readerFromRecord(nodes)
    const type = node.typeId ? get(node.typeId) : undefined
    const definition = type?.type === 'element-type' ? type : undefined
    const spec = elementParamSchema(definition, node.shapeSource ?? definition?.shapeSource).find(
      (entry) => entry.axis === 'y' && entry.kind === 'number',
    )
    return {
      min: spec?.min ?? 0.05,
      max: spec?.max ?? DEFAULT_INTENT_HEIGHT_MAX_M,
    }
  }
  const def = nodeRegistry.forNode(node)
  const fieldKey = topConfig?.heightFieldKey ?? 'height'
  const field = def?.parametrics?.groups
    .flatMap((group) => group.fields)
    .find((entry) => entry.key === fieldKey && entry.kind === 'number')
  if (field && field.kind === 'number') {
    const host = resolveParamHost(node, nodes)
    const { min, max } = resolveParamBounds(field, node, host)
    return {
      min: min ?? DEFAULT_INTENT_HEIGHT_MIN_M,
      max: max ?? DEFAULT_INTENT_HEIGHT_MAX_M,
    }
  }
  return { min: DEFAULT_INTENT_HEIGHT_MIN_M, max: DEFAULT_INTENT_HEIGHT_MAX_M }
}

/**
 * Resolves a vertical datum snap for a top-handle drag on any kind declaring `intent.top`.
 */
export function resolveTopBindingSnap({
  node,
  nodes,
  proposedHeight,
  baseElevation = 0,
  threshold = TUNING.line.intentTop,
  minHeight,
}: {
  node: AnyNode
  nodes: Readonly<Record<string, AnyNode | undefined>>
  proposedHeight: number
  baseElevation?: number
  threshold?: number
  minHeight?: number
}): TopBindingSnapResult | null {
  const range = getNodeIntentHeightRange(node, nodes, { surface: 'handle' })
  const effectiveMin = minHeight ?? range.min
  const proposedTop = baseElevation + proposedHeight
  const datums = collectVerticalDatums(nodes, node.id, { forField: 'top' })

  let best: { datum: VerticalDatumOption; distance: number; height: number } | null = null
  for (const datum of datums) {
    const height = round6(datum.localElevation - baseElevation)
    if (height < effectiveMin - 1e-6 || height > range.max + 1e-6) continue
    const distance = Math.abs(datum.localElevation - proposedTop)
    if (distance > threshold) continue
    if (best && distance >= best.distance) continue
    best = { datum, distance, height }
  }
  if (!best) return null

  return {
    height: best.height,
    elevation: best.datum.localElevation,
    distance: best.distance,
    datum: { target: best.datum.target, feature: best.datum.feature },
    top: { target: best.datum.target, feature: best.datum.feature, offset: 0 },
    targetNode: best.datum.targetNode,
  }
}

export function resolveDatumLocalElevation(
  nodes: Readonly<Record<string, AnyNode | undefined>>,
  followerId: string,
  datum: SnapDatum,
): number | null {
  const get = readerFromRecord(nodes)
  const follower = get(followerId)
  const target = get(datum.target)
  if (!(follower && target)) return null
  const elevations = getLevelElevations(nodes as Record<string, AnyNode>)
  const ownLevelId = spatialAncestry(get, follower).storey
  const ownBaseY = ownLevelId ? (elevations.get(ownLevelId)?.baseY ?? 0) : 0
  const buildingElevation = verticalDatumElevation(
    follower,
    target,
    datum.feature,
    elevations,
    nodes,
  )
  if (buildingElevation === null) return null
  return round6(buildingElevation - ownBaseY)
}

/** Builds the authored height patch for any node declaring `intent.top`. */
export function buildNodeIntentHeightPatch(
  node: AnyNode,
  nodes: Readonly<Record<string, AnyNode | undefined>>,
  height: number,
): Partial<AnyNode> {
  const topConfig = getIntentTopConfig(node)
  if (topConfig?.patchHeight) return topConfig.patchHeight(node, height, nodes)
  if (isGeneralElement(node)) {
    const key = heightParameter(node, readerFromRecord(nodes))
    if (key) {
      return {
        params: { ...(node.params ?? {}), [key]: height },
      } as Partial<AnyNode>
    }
  }
  const fieldKey = topConfig?.heightFieldKey ?? 'height'
  return { [fieldKey]: height } as Partial<AnyNode>
}

/**
 * Computes the clamped patch when the user types or drags a Height value in the inspector.
 * When `node.top` is bound, edits `top.offset` (while keeping the preview height synchronized).
 */
export function buildTopHeightEdit({
  node,
  nodes,
  requestedHeight,
  baseElevation = 0,
}: {
  node: AnyNode
  nodes: Readonly<Record<string, AnyNode | undefined>>
  requestedHeight: number
  baseElevation?: number
}): TopHeightEditResult {
  const { min, max } = getNodeIntentHeightRange(node, nodes, { surface: 'inspector' })
  let value = requestedHeight
  let clamped = false
  let clampedLimit: 'min' | 'max' | null = null
  if (value < min) {
    value = min
    clamped = true
    clampedLimit = 'min'
  } else if (value > max) {
    value = max
    clamped = true
    clampedLimit = 'max'
  }
  value = round6(value)
  const resolvedPatch = buildNodeIntentHeightPatch(node, nodes, value)
  const top = getNodeTopBinding(node)
  if (top) {
    const datumElevation = resolveDatumLocalElevation(nodes, node.id, {
      target: top.target,
      feature: top.feature ?? 'top',
    })
    if (datumElevation !== null) {
      const offset = round6(value + baseElevation - datumElevation)
      return {
        patch: {
          ...resolvedPatch,
          top: { target: top.target, feature: top.feature ?? 'top', offset },
        } as Partial<AnyNode>,
        value,
        clamped,
        clampedLimit,
        min,
        max,
      }
    }
  }
  return { patch: resolvedPatch, value, clamped, clampedLimit, min, max }
}

/**
 * Builds the patch to bind `node.top` to a datum selected from the registry menu.
 * Clamps offset upward if the datum sits below `baseElevation + minHeight`.
 */
export function buildBindTopPatch({
  node,
  nodes,
  datum,
  baseElevation = 0,
}: {
  node: AnyNode
  nodes: Readonly<Record<string, AnyNode | undefined>>
  datum: SnapDatum
  baseElevation?: number
}): Partial<AnyNode> | null {
  const datumElevation = resolveDatumLocalElevation(nodes, node.id, datum)
  if (datumElevation === null) return null
  const { min, max } = getNodeIntentHeightRange(node, nodes, { surface: 'inspector' })
  const rawHeight = datumElevation - baseElevation
  const clampedHeight = round6(Math.min(max, Math.max(min, rawHeight)))
  const offset = round6(clampedHeight + baseElevation - datumElevation)
  return {
    // A roof gives the whole top, height and shape.
    ...(datum.feature !== 'underside' && buildNodeIntentHeightPatch(node, nodes, clampedHeight)),
    top: { target: datum.target, feature: datum.feature, offset },
  } as Partial<AnyNode>
}

/** Removes `top` while freezing the resolved height on the node exactly. */
export function buildUnbindTopPatch({
  node,
  nodes,
  resolvedHeight,
}: {
  node: AnyNode
  nodes: Readonly<Record<string, AnyNode | undefined>>
  resolvedHeight: number
}): Partial<AnyNode> {
  const released = topFollowOf(node)?.release(node, nodes as Record<string, AnyNode>)
  if (released && Object.hasOwn(released, 'top') && (released as { top?: unknown }).top)
    return released
  return {
    top: undefined,
    ...released,
    ...buildNodeIntentHeightPatch(node, nodes, round6(resolvedHeight)),
  } as Partial<AnyNode>
}

/** Removes `base` while preserving the node's resolved position. */
export function buildUnbindBasePatch(
  node: AnyNode & { position?: readonly [number, number, number] },
): Partial<AnyNode> {
  return {
    base: undefined,
    ...(node.position ? { position: [...node.position] } : {}),
  } as Partial<AnyNode>
}

/** Removes `planBinding` while preserving the node's resolved position. */
export function buildUnbindPlanPatch(
  node: AnyNode & { position?: readonly [number, number, number] },
): Partial<AnyNode> {
  return {
    planBinding: undefined,
    ...(node.position ? { position: [...node.position] } : {}),
  } as Partial<AnyNode>
}

/** Builds a patch editing `planBinding` offset or `along` without unbinding. */
export function buildPlanBindingEdit({
  planBinding,
  slot,
  value,
}: {
  planBinding: PlanBinding
  slot: 'primary' | 'secondary' | 'along'
  value: number
}): Partial<AnyNode> {
  const rounded = round6(value)
  if (slot === 'along') {
    return {
      planBinding: {
        ...planBinding,
        along: rounded,
      },
    } as Partial<AnyNode>
  }
  if (slot === 'secondary' && planBinding.secondary) {
    return {
      planBinding: {
        ...planBinding,
        secondary: {
          ...planBinding.secondary,
          offset: rounded,
        },
      },
    } as Partial<AnyNode>
  }
  return {
    planBinding: {
      ...planBinding,
      primary: {
        ...planBinding.primary,
        offset: rounded,
      },
    },
  } as Partial<AnyNode>
}
