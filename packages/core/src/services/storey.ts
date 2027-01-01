import { liftedManualSlab } from '../lib/floor-construction-lift'
import { footprintLift } from '../lib/floor-foundation-datum'
import {
  levelConstructionDisplacements,
  upperStoreyFootprints,
} from '../lib/floor-foundation-stack'
import { resolveLinkedLevelPrototype } from '../lib/level-instance'
import { area, intersection } from '../lib/polygon-boolean'
import { isSiteFlatwork } from '../lib/site-flatwork'
import { levelById, queryNodes } from '../runtime/node-queries'
import {
  hasImmutableNodeBase,
  nodeRecordVersion,
  recordBase,
  recordEdits,
} from '../runtime/record-edits'
import type { BuildingNode, CeilingNode, LevelNode, SlabNode, WallNode } from '../schema'
import { isNativeSlab } from '../schema/element-base-kinds'
import type { AnyNode, AnyNodeId } from '../schema/types'
import {
  pointInPolygon,
  pointOnPolygonBoundary,
  wallOverlapsSlabFootprint,
} from '../systems/slab/slab-support'
import { getWallChordFractionAt } from '../systems/wall/wall-curve'
import {
  highestWallTop,
  lowestWallTop,
  resolveWallTop,
  resolveWallTopLine,
  type WallTopLine,
  wallFollowsStorey,
} from '../systems/wall/wall-top'
import { CoveringSlabIndex } from './covering-slab-index'
import { DEFAULT_LEVEL_HEIGHT } from './level-height'

/**
 * Gap kept between a ceiling's stored height and its clamp bound (storey
 * plane or covering-slab underside), so the ceiling surface never
 * coincides with the solid above it.
 */
export const CEILING_CLAMP_MARGIN = 0.01

/** Metres added per level ordinal in Exploded view, also used to frame agent captures. */
export const EXPLODED_GAP = 5

/**
 * Stored storey height in meters (floor-to-floor). Falls back to
 * {@link DEFAULT_LEVEL_HEIGHT} for unmigrated legacy levels whose `height`
 * field is absent.
 */
export function getStoredLevelHeight(level: Pick<LevelNode, 'height'>): number {
  return level.height ?? DEFAULT_LEVEL_HEIGHT
}

export type LevelElevation = {
  /** World Y of the level's floor: cumulative heights and level offsets through this level. */
  baseY: number
  /** Stored storey height of this level (fallback applied). */
  height: number
  buildingId: string | null
  ordinal: number
}

/**
 * Resolves the owning building: explicit `parentId` pointing at a building
 * wins; legacy levels that only appear in a building's `children` array
 * resolve through that membership.
 */
function resolveLevelBuildingId(
  levelId: LevelNode['id'],
  parentId: string | null,
  buildings: readonly BuildingNode[],
): string | null {
  const directParent = parentId ? buildings.find((building) => building.id === parentId) : undefined
  if (directParent) return directParent.id

  return buildings.find((building) => building.children.includes(levelId))?.id ?? null
}

/**
 * Per-building stacked elevations from stored storey heights and additive
 * base-elevation offsets: levels are sorted by ordinal ascending within each
 * building, and each offset shifts its level plus every higher level in the
 * same stack. Levels with no resolvable building share one legacy stack.
 *
 * Pure — operates on the serialized nodes record only.
 */
// Versioned memo: plain load/reconciliation records may change in place.
// Hot callers ask once per wall per frame (WallCutout), which rebuilt an identical
// Map 1000+ times a frame. Weakly keyed so a closed project's graph is not pinned.
const elevationMemo = new WeakMap<
  object,
  { version: number | undefined; elevations: Map<string, LevelElevation> }
>()
const authoredElevationMemo = new WeakMap<
  object,
  { version: number | undefined; elevations: Map<string, LevelElevation> }
>()

/**
 * Kinds the stack reads: storeys, their base plates and everything a plate's footprint support or
 * resting height is decided from (`levelConstructionDisplacements`, `supportDerivedFloorHeight`).
 */
const STACK_KINDS = new Set<string>([
  'site',
  'building',
  'level',
  'slab',
  'zone',
  'wall',
  'separator',
  'ceiling',
  'roof',
  'roof-segment',
])

/** Whether a change to this node can move a storey's elevation. */
export const isStackInput = (node: AnyNode | undefined): boolean =>
  node !== undefined && STACK_KINDS.has(node.type)

/** Stack kinds whose `children` the stack reads: a building's storeys, a roof's segments. */
const STACK_CHILDREN_KINDS = new Set<string>(['building', 'roof'])

/** Whether replacing `before` by `after` leaves every storey elevation as it was. */
function stackNeutral(before: AnyNode | undefined, after: AnyNode | undefined): boolean {
  if (!isStackInput(before) && !isStackInput(after)) return true
  // Hosted children (a wall's openings and items, a ceiling's fixtures) never enter the stack:
  // a live opening preview rewrites only its host wall's `children`.
  if (!(before && after) || before.type !== after.type || STACK_CHILDREN_KINDS.has(before.type))
    return false
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)]))
    if (key !== 'children' && before[key as keyof AnyNode] !== after[key as keyof AnyNode])
      return false
  return true
}

export function getLevelElevations(nodes: Record<AnyNodeId, AnyNode>): Map<string, LevelElevation> {
  const version = nodeRecordVersion(nodes)
  const hit = elevationMemo.get(nodes)
  if (hit && version !== undefined && hit.version === version) return hit.elevations
  // A preview overlay (a draft door, a moved item) shares its source's stack unless it edits
  // something the stack reads; rebuilding it costs polygon clipping across every storey.
  const base = recordBase(nodes)
  const edits = base && recordEdits(nodes, base)
  if (
    base &&
    edits &&
    [...edits.keys()].every((id) =>
      stackNeutral((base as Record<string, AnyNode>)[id], nodes[id as AnyNodeId]),
    )
  ) {
    const elevations = getLevelElevations(base as Record<AnyNodeId, AnyNode>)
    elevationMemo.set(nodes, { version, elevations })
    return elevations
  }
  const elevations = new Map(getAuthoredLevelElevations(nodes))
  if (
    queryNodes(nodes, { type: 'slab' })
      .filter((node) => isNativeSlab(node))
      .some((node) => node.plateRole === 'base')
  )
    for (const [id, lift] of levelConstructionDisplacements(nodes)) {
      const entry = elevations.get(id)!
      if (lift) elevations.set(id, { ...entry, baseY: entry.baseY + lift })
    }
  elevationMemo.set(nodes, { version, elevations })
  return elevations
}

export function getAuthoredLevelElevations(
  nodes: Readonly<Record<string, AnyNode>>,
): Map<string, LevelElevation> {
  const version = nodeRecordVersion(nodes)
  const memoized = authoredElevationMemo.get(nodes)
  if (memoized && memoized.version === version) return memoized.elevations

  const buildings = queryNodes<BuildingNode>(nodes, { type: 'building' })

  const entries: Array<{ baseElevation: number; levelId: string } & LevelElevation> = []
  for (const level of queryNodes<LevelNode>(nodes, { type: 'level' })) {
    const linked = level.instanceOf ? resolveLinkedLevelPrototype(nodes, level) : null
    const effectiveHeight = level.height ?? linked?.prototype.height ?? DEFAULT_LEVEL_HEIGHT
    entries.push({
      levelId: level.id,
      baseElevation: level.baseElevation ?? 0,
      baseY: 0,
      height: effectiveHeight,
      buildingId: resolveLevelBuildingId(level.id, level.parentId, buildings),
      ordinal: level.level,
    })
  }

  const elevations = new Map<string, LevelElevation>()
  const cumulativeYByBuilding = new Map<string | null, number>()
  for (const entry of entries.sort((a, b) => a.ordinal - b.ordinal)) {
    const baseY = (cumulativeYByBuilding.get(entry.buildingId) ?? 0) + entry.baseElevation
    elevations.set(entry.levelId, {
      baseY,
      height: entry.height,
      buildingId: entry.buildingId,
      ordinal: entry.ordinal,
    })
    cumulativeYByBuilding.set(entry.buildingId, baseY + entry.height)
  }

  authoredElevationMemo.set(nodes, { version, elevations })
  return elevations
}

/**
 * How far under the ground a floor has to sit to be below grade. A ground floor a few centimetres
 * under the lawn (a basement deeper than it is tall pushes the stack down) stays a ground floor.
 */
export const BELOW_GRADE_TOLERANCE = 0.3

/**
 * The world Y of `levelId`'s own plane, the one its slabs' `elevation`s are measured from: the
 * stacked base and the building's height on the site. A floor slab's top is this plus its
 * elevation. `null` for an id that is no level.
 */
export function levelPlaneWorldY(
  nodes: Record<AnyNodeId, AnyNode>,
  levelId: string,
): number | null {
  const elevation = getLevelElevations(nodes).get(levelId)
  const level = levelById(nodes, levelId)
  if (!elevation || !level) return null
  const building = elevation.buildingId ? nodes[elevation.buildingId as AnyNodeId] : undefined
  const siteY = (building?.type === 'building' ? building : undefined)?.position[1] ?? 0
  return siteY + elevation.baseY
}

/**
 * `levelId`'s world floor: the stacked base, the building's height on the site and the top of
 * the highest slab it stands on. `null` for an id that is no level. A level with floors at
 * several heights (a split level) has no single floor: this is the highest, and what asks where
 * the ground stands over a floor asks per slab ({@link levelPlaneWorldY} plus the slab's
 * elevation).
 */
export function levelFloorWorldY(
  nodes: Record<AnyNodeId, AnyNode>,
  levelId: string,
): number | null {
  const plane = levelPlaneWorldY(nodes, levelId)
  const level = levelById(nodes, levelId)
  if (plane === null || !level) return null
  return plane + standingSlabTop(nodes, level)
}

/**
 * The world Y of the top of the lowest floor slab `levelId` stands on: the floor a pit under the
 * level has to go down to, the sunken room of a split level included ({@link levelFloorWorldY} is
 * the highest). The same as `levelFloorWorldY` for a level with one floor, or none. `null` for an
 * id that is no level.
 */
export function levelLowestFloorWorldY(
  nodes: Record<AnyNodeId, AnyNode>,
  levelId: string,
): number | null {
  const plane = levelPlaneWorldY(nodes, levelId)
  const level = levelById(nodes, levelId)
  if (plane === null || !level) return null
  let lowest: number | null = null
  for (const childId of level.children) {
    const child = nodes[childId as AnyNodeId]
    if (!isFloorSlab(child)) continue
    lowest = Math.min(lowest ?? child.elevation, child.elevation)
  }
  return plane + (lowest ?? 0)
}

/**
 * The world Y of the underside of `levelId`'s lowest floor plate, never above the walls' base: the
 * plane the foundation under the level tops out at, and the one the pit under the hole keeps its
 * own floor clear of. `null` for an id that is no level.
 */
export function levelPlateUndersideWorldY(
  nodes: Record<AnyNodeId, AnyNode>,
  levelId: string,
): number | null {
  const baseY = levelPlaneWorldY(nodes, levelId)
  const level = levelById(nodes, levelId)
  if (baseY === null || !level) return null
  let underside = baseY
  for (const childId of level.children) {
    const child = nodes[childId as AnyNodeId]
    if (!isFloorSlab(child)) continue
    underside = Math.min(underside, baseY + child.elevation - child.thickness)
  }
  return underside
}

/**
 * Whether `levelId` lies wholly below the flat site's grade (Y 0): its standing floor, the highest
 * of its floor slabs, is under it by more than {@link BELOW_GRADE_TOLERANCE}. The level as a
 * whole, which is what deriving a building's ground level asks. Sculpted terrain is not consulted,
 * and neither is a lower floor of a split level: ask `levelGradeStanding`, which judges each floor
 * against the datum or the terrain. `false` for an id that is no level.
 */
export function isLevelBelowGrade(nodes: Record<AnyNodeId, AnyNode>, levelId: string): boolean {
  const floorY = levelFloorWorldY(nodes, levelId)
  return floorY !== null && floorY < -BELOW_GRADE_TOLERANCE
}

/**
 * Whether a node is a floor slab of the house a level stands on: not a recessed one (a pit or a
 * basin, drawn down into the floor) and not site flatwork (a lawn, a driveway: outdoors, laid on the
 * level for its elevation only). Where a level's floors are, how high and how deep, is read off
 * these alone.
 */
function isFloorSlab(node: AnyNode | undefined): node is SlabNode {
  return isNativeSlab(node) && node.recessed !== true && !isSiteFlatwork(node)
}

/** The top of the highest floor slab a level stands on, in its own Y; 0 for a level with none. */
function standingSlabTop(nodes: Record<AnyNodeId, AnyNode>, level: LevelNode): number {
  let top: number | null = null
  for (const childId of level.children ?? []) {
    const child = nodes[childId as AnyNodeId]
    if (!isFloorSlab(child)) continue
    top = Math.max(top ?? child.elevation, child.elevation)
  }
  return top ?? 0
}

function resolveLevelFloorToFloorHeight(
  levelId: string,
  elevations: Map<string, LevelElevation>,
): number | null {
  const current = elevations.get(levelId)
  if (!current) return null

  const aboveId = findLevelAboveId(levelId, elevations)
  if (!aboveId) return current.height
  const above = elevations.get(aboveId)
  return above ? above.baseY - current.baseY : current.height
}

export function getLevelFloorToFloorHeight(
  levelId: string,
  nodes: Record<AnyNodeId, AnyNode>,
): number {
  return resolveLevelFloorToFloorHeight(levelId, getLevelElevations(nodes)) ?? DEFAULT_LEVEL_HEIGHT
}

/**
 * The id of the level directly above `levelId` in its own stack (same
 * resolved building, or the shared legacy stack for building-less levels):
 * the level with the lowest ordinal strictly greater than the queried
 * level's. `null` when the level is topmost or unresolvable.
 */
export function findLevelAboveId(
  levelId: string,
  elevations: Map<string, LevelElevation>,
): string | null {
  const entry = elevations.get(levelId)
  if (!entry) return null

  let aboveId: string | null = null
  let aboveOrdinal = Number.POSITIVE_INFINITY
  for (const [candidateId, candidate] of elevations) {
    if (candidateId === levelId) continue
    if (candidate.buildingId !== entry.buildingId) continue
    if (candidate.ordinal > entry.ordinal && candidate.ordinal < aboveOrdinal) {
      aboveOrdinal = candidate.ordinal
      aboveId = candidateId
    }
  }
  return aboveId
}

/**
 * The level directly above `levelId` — see {@link findLevelAboveId}.
 * `null` when topmost or unresolvable. Pure.
 */
export function getLevelAbove(
  levelId: string,
  nodes: Record<AnyNodeId, AnyNode>,
): LevelNode | null {
  const aboveId = findLevelAboveId(levelId, getLevelElevations(nodes))
  if (!aboveId) return null
  const above = nodes[aboveId as LevelNode['id']]
  return above?.type === 'level' ? above : null
}

/**
 * The id of the level directly below `levelId` in its own stack — mirror of
 * {@link findLevelAboveId}: the level with the highest ordinal strictly less
 * than the queried level's. `null` when the level is lowest or unresolvable.
 */
export function findLevelBelowId(
  levelId: string,
  elevations: Map<string, LevelElevation>,
): string | null {
  const entry = elevations.get(levelId)
  if (!entry) return null

  let belowId: string | null = null
  let belowOrdinal = Number.NEGATIVE_INFINITY
  for (const [candidateId, candidate] of elevations) {
    if (candidateId === levelId) continue
    if (candidate.buildingId !== entry.buildingId) continue
    if (candidate.ordinal < entry.ordinal && candidate.ordinal > belowOrdinal) {
      belowOrdinal = candidate.ordinal
      belowId = candidateId
    }
  }
  return belowId
}

/**
 * The level directly below `levelId` — see {@link findLevelBelowId}.
 * `null` when lowest or unresolvable. Pure.
 */
export function getLevelBelow(
  levelId: string,
  nodes: Record<AnyNodeId, AnyNode>,
): LevelNode | null {
  const belowId = findLevelBelowId(levelId, getLevelElevations(nodes))
  if (!belowId) return null
  const below = nodes[belowId as LevelNode['id']]
  return below?.type === 'level' ? below : null
}

type CoveringSlabContext = {
  /** Offset-aware distance from the queried floor to the floor above. */
  floorToFloorHeight: number
  /** Non-recessed slab children of the level above. */
  slabs: SlabNode[]
  slabIndex: CoveringSlabIndex
  slabBounds: Array<readonly [number, number, number, number]>
  planeHeight: number
  footprintPlanes: Array<{ slab: SlabNode; top: number }>
  /** Whether a storey stands on this one. */
  hasAbove: boolean
}

const coveringMemo = new WeakMap<
  object,
  Map<string, { version?: number; sources?: AnyNode[]; context: CoveringSlabContext }>
>()

function slabPolygonBounds(
  polygon: ReadonlyArray<[number, number]>,
): readonly [number, number, number, number] {
  let minX = Number.POSITIVE_INFINITY
  let minZ = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let maxZ = Number.NEGATIVE_INFINITY
  for (const [x, z] of polygon) {
    if (x < minX) minX = x
    if (x > maxX) maxX = x
    if (z < minZ) minZ = z
    if (z > maxZ) maxZ = z
  }
  return [minX, minZ, maxX, maxZ]
}

const prevCoveringByLevel = new Map<string, CoveringSlabContext>()
const clampUndersideCache = new WeakMap<CoveringSlabContext, WeakMap<object, number>>()

function sameCoveringContext(
  prev: CoveringSlabContext,
  floorToFloorHeight: number,
  planeHeight: number,
  slabs: readonly SlabNode[],
  footprintPlanes: ReadonlyArray<{ slab: SlabNode; top: number }>,
): boolean {
  if (
    prev.floorToFloorHeight !== floorToFloorHeight ||
    prev.planeHeight !== planeHeight ||
    prev.slabs.length !== slabs.length ||
    prev.footprintPlanes.length !== footprintPlanes.length
  )
    return false
  for (let i = 0; i < slabs.length; i++) {
    if (prev.slabs[i] !== slabs[i]) return false
  }
  for (let i = 0; i < footprintPlanes.length; i++) {
    if (
      prev.footprintPlanes[i]!.slab !== footprintPlanes[i]!.slab ||
      prev.footprintPlanes[i]!.top !== footprintPlanes[i]!.top
    )
      return false
  }
  return true
}

/**
 * Storey height of the queried level plus the level-above's covering
 * (non-recessed) slabs. `null` when `levelId` doesn't resolve to a level.
 * A missing level above yields an empty slab list, not `null` — the
 * storey height is still meaningful for the clamp bound.
 */
function resolveCoveringSlabContext(
  levelId: string,
  nodes: Record<AnyNodeId, AnyNode>,
  coveringLevelId?: string,
): CoveringSlabContext | null {
  const version = nodeRecordVersion(nodes)
  let memo = coveringMemo.get(nodes)
  if (!memo) {
    memo = new Map()
    coveringMemo.set(nodes, memo)
  }
  const cacheKey = coveringLevelId ? `${levelId}:${coveringLevelId}` : levelId
  const cached = memo.get(cacheKey)
  if (cached && version !== undefined && cached.version === version) return cached.context
  let sources: AnyNode[] | undefined
  if (version === undefined) {
    sources = queryNodes(nodes, {
      type: ['building', 'level', 'slab', 'zone', 'wall', 'ceiling', 'site'],
    })
    // Reconciliation replaces entries in its working graph before returning it.
    if (
      cached?.sources &&
      sources.length === cached.sources.length &&
      sources.every((node, i) => node === cached.sources![i])
    )
      return cached.context
  }
  const level = levelById(nodes, levelId)
  if (!level) return null

  const elevations = getLevelElevations(nodes)
  const aboveId = coveringLevelId ?? findLevelAboveId(levelId, elevations)
  const aboveNode = aboveId ? nodes[aboveId as LevelNode['id']] : null
  const above = aboveNode?.type === 'level' ? aboveNode : null
  const slabs: SlabNode[] = []
  for (const childId of above?.children ?? []) {
    const child = nodes[childId as keyof typeof nodes]
    if (!isNativeSlab(child)) continue
    const slab = child as SlabNode
    // Recessed slabs (pools) are open shells, not covering solids.
    if (slab.recessed === true) continue
    if (slab.polygon.length < 3) continue
    slabs.push(slab)
  }

  const floorToFloorHeight =
    resolveLevelFloorToFloorHeight(levelId, elevations) ?? getStoredLevelHeight(level)
  const footprints = queryNodes(nodes, { type: 'slab', parentId: levelId })
    .filter((node) => isNativeSlab(node))
    .flatMap((slab) =>
      slab.parentId === levelId && slab.plateRole === 'base'
        ? [{ slab, lift: footprintLift(nodes, slab) }]
        : [],
    )
  const authoredHeight =
    resolveLevelFloorToFloorHeight(levelId, getAuthoredLevelElevations(nodes)) ??
    getStoredLevelHeight(level)
  // A plate carrying the storey above rises to that storey's floor: when a
  // neighbouring plate's foundation lifted the storey, this plate's walls grow
  // taller to meet it instead of stopping short. A plate with nothing above
  // keeps its own storey height.
  const carriesStoreyAbove = new Set(
    (aboveId ? (upperStoreyFootprints(nodes).get(aboveId) ?? []) : []).map((base) => base.id),
  )
  const footprintPlanes = footprints.map(({ slab, lift }) => ({
    slab,
    top: carriesStoreyAbove.has(slab.id)
      ? Math.max(authoredHeight + lift, floorToFloorHeight)
      : authoredHeight + lift,
  }))

  const coveringHeight = coveringLevelId
    ? (elevations.get(coveringLevelId)?.baseY ?? 0) - (elevations.get(levelId)?.baseY ?? 0)
    : floorToFloorHeight
  const immutable =
    hasImmutableNodeBase(nodes) &&
    slabs.every((slab) => Object.isFrozen(slab)) &&
    footprintPlanes.every(({ slab }) => Object.isFrozen(slab))
  if (immutable) {
    const prev = prevCoveringByLevel.get(cacheKey)
    if (
      prev &&
      prev.hasAbove === !!above &&
      sameCoveringContext(prev, coveringHeight, authoredHeight, slabs, footprintPlanes)
    ) {
      memo.set(cacheKey, { version, context: prev })
      return prev
    }
  }

  const slabBounds: Array<readonly [number, number, number, number]> = slabs.map((slab) =>
    slabPolygonBounds(slab.polygon),
  )
  const context: CoveringSlabContext = {
    floorToFloorHeight: coveringHeight,
    planeHeight: authoredHeight,
    slabs,
    slabIndex: new CoveringSlabIndex(slabs),
    slabBounds,
    footprintPlanes,
    hasAbove: !!above,
  }

  if (immutable) {
    prevCoveringByLevel.set(cacheKey, context)
    if (prevCoveringByLevel.size > 64) {
      prevCoveringByLevel.delete(prevCoveringByLevel.keys().next().value!)
    }
  }
  memo.set(cacheKey, version !== undefined ? { version, context } : { sources, context })
  return context
}

/**
 * Underside of `slab`'s solid in the QUERIED level's local Y. The solid
 * occupies `[elevation - thickness, elevation]` in ITS level's local Y,
 * which sits `floorToFloorHeight` above the queried level's floor.
 */
function coveringUndersideY(floorToFloorHeight: number, slab: SlabNode): number {
  return floorToFloorHeight + ((slab.elevation ?? 0.05) - (slab.thickness ?? 0.05))
}

/**
 * Whether `slab`'s stored footprint (polygon minus holes) covers `[x, z]`.
 * Ray-cast pointInPolygon flips arbitrarily for points exactly ON the
 * boundary (min-side edges read inside, max-side edges outside), so
 * boundary contact counts as covered explicitly — the same convention as
 * the slab-support interval classification. A point on a hole's rim keeps
 * coverage (mirrors the support election's hole handling).
 *
 * Raw stored polygon + holes on purpose (mirrors getCeilingAt): the
 * clamp bound doesn't need the rendered footprint's junction trims,
 * and staying off the render path keeps this query cheap and pure.
 */
function slabCoversPoint(slab: SlabNode, x: number, z: number): boolean {
  if (!pointInPolygon(x, z, slab.polygon) && !pointOnPolygonBoundary(x, z, slab.polygon)) {
    return false
  }
  for (const hole of slab.holes ?? []) {
    if (hole.length < 3) continue
    if (pointInPolygon(x, z, hole) && !pointOnPolygonBoundary(x, z, hole)) return false
  }
  return true
}

/**
 * Lowest underside among `slabs` covering `[x, z]`, in the queried
 * level's local Y, or `null` when none covers the point.
 */
function lowestCoveringUndersideAt(
  context: CoveringSlabContext,
  x: number,
  z: number,
): number | null {
  let lowest: number | null = null
  const margin = 1e-4
  for (let i = 0; i < context.slabs.length; i += 1) {
    const bounds = context.slabBounds[i]!
    if (
      x < bounds[0] - margin ||
      x > bounds[2] + margin ||
      z < bounds[1] - margin ||
      z > bounds[3] + margin
    )
      continue
    const slab = context.slabs[i]!
    if (!slabCoversPoint(slab, x, z)) continue
    const underside = coveringUndersideY(context.floorToFloorHeight, slab)
    if (lowest === null || underside < lowest) lowest = underside
  }
  return lowest
}

/**
 * Underside of the LOWEST slab from the level above that covers
 * level-local point `[x, z]`, expressed in the queried level's local Y:
 * `floorToFloorHeight + (slab.elevation - slab.thickness)`. `recessed` slabs
 * (pools) never cover. `null` when no covering slab (or no level above).
 *
 * Coordinate spaces: levels stack in Y only (`LevelNode` carries no XZ
 * transform and the viewer's LevelSystem writes only `position.y`), so a
 * level-local `[x, z]` is valid in every level of the stack unchanged.
 */
export function getCoveringSlabUndersideAt(
  levelId: string,
  nodes: Record<AnyNodeId, AnyNode>,
  x: number,
  z: number,
): number | null {
  const context = resolveCoveringSlabContext(levelId, nodes)
  if (!context) return null
  return lowestCoveringUndersideAt(context, x, z)
}

/** Opaque identity token for the level's covering-slab and footprint-plane context. */
export function getCoveringSlabContextToken(
  levelId: string,
  nodes: Record<AnyNodeId, AnyNode>,
): object | null {
  return resolveCoveringSlabContext(levelId, nodes)
}

/**
 * Top plane for a plane-bound wall on `levelId`, in level-local Y:
 * `min(stored storey height, lowest covering-slab underside over the wall's
 * span)` — a thick or flush slab on the level above SHORTENS the walls below
 * instead of colliding with them (Revit-style automatic attach).
 *
 * Coverage: the wall's thickness band (centerline + face lines, arc-aware)
 * is clipped against each covering slab's stored polygon minus holes via
 * {@link wallOverlapsSlabFootprint} — the same overlap machinery as the
 * support election. Point sampling is deliberately avoided: auto-slab
 * polygons derive from wall CENTERLINES, so perimeter walls sit exactly ON
 * the polygon boundary, where ray-cast point-in-polygon flips with the
 * edge's orientation (one wall clamped, its neighbor didn't). Boundary
 * contact counts as covered on every side of the slab.
 *
 * Use {@link getWallTop} to resolve a wall's top with its elected base and
 * raw authored storey height, independently of this plane. Falls back to
 * {@link DEFAULT_LEVEL_HEIGHT} when `levelId` doesn't resolve to a level.
 */
export function wallEndingLevels(
  top: number,
  buildingId: string | null,
  elevations: ReadonlyMap<string, LevelElevation>,
): string[] {
  const levels = [...elevations]
    .filter(([, datum]) => datum.buildingId === buildingId)
    .sort((a, b) => a[1].baseY - b[1].baseY)
  const below = levels.filter(([, datum]) => datum.baseY <= top + 0.001).at(-1)
  const above = levels.find(([, datum]) => datum.baseY > top + 0.001)
  return [below?.[0], above?.[0]].filter((id): id is string => id !== undefined)
}

export function getWallPlaneTop(
  wall: Pick<WallNode, 'start' | 'end'> &
    Partial<Pick<WallNode, 'thickness' | 'curveOffset' | 'top'>>,
  levelId: string,
  nodes: Record<AnyNodeId, AnyNode>,
): number {
  if (wall.top) {
    if (wall.top.value === undefined) return Number.POSITIVE_INFINITY
    const top = wall.top.value
    let plane = top
    const elevations = getLevelElevations(nodes)
    const base = elevations.get(levelId)
    for (const id of wallEndingLevels(
      top + (base?.baseY ?? 0),
      base?.buildingId ?? null,
      elevations,
    )) {
      if (id === levelId) continue
      const context = resolveCoveringSlabContext(levelId, nodes, id)
      if (!context) continue
      for (const stored of context.slabIndex.query(wall)) {
        const slab = liftedManualSlab(nodes, stored)
        const underside = coveringUndersideY(context.floorToFloorHeight, slab)
        const slabTop = context.floorToFloorHeight + slab.elevation
        if (
          top >= underside - 1e-6 &&
          top <= slabTop + 1e-6 &&
          wallOverlapsSlabFootprint(wall, slab.polygon, slab.holes)
        )
          plane = Math.min(plane, underside)
      }
    }
    return plane
  }
  return wallPlaneTop(wall, resolveCoveringSlabContext(levelId, nodes))
}

/**
 * Whether a wall is meant to rise to the storey plane of `levelId`, which it bounds from its own
 * storey or from one below. A linked top decides by where it ends: its `height` is only resolved
 * from the link, and says nothing.
 */
export function wallReachesStorey(
  wall: Pick<WallNode, 'height' | 'top' | 'parentId'>,
  levelId: string,
  nodes: Record<AnyNodeId, AnyNode>,
): boolean {
  if (!wall.top) return wall.height == null
  const level = levelById(nodes, levelId)
  const elevations = getLevelElevations(nodes)
  const own = elevations.get(wall.parentId ?? '')
  const bounded = elevations.get(levelId)
  if (wall.top.value === undefined || !level || !own || !bounded) return false
  return own.baseY + wall.top.value >= bounded.baseY + getStoredLevelHeight(level) - 1e-6
}

export function getWallTop(
  wall: WallNode,
  levelId: string,
  nodes: Record<AnyNodeId, AnyNode>,
  electedBase: number,
  t: number,
): number {
  const { plane, authored } = wallTopPlane(wall, levelId, nodes)
  return resolveWallTop(wall, plane, electedBase, authored, t, plane)
}

/** {@link getWallTop} all along the wall, as heights over the elected base. */
export function getWallTopLine(
  wall: WallNode,
  levelId: string,
  nodes: Record<AnyNodeId, AnyNode>,
  electedBase: number,
): WallTopLine {
  const { plane, authored } = wallTopPlane(wall, levelId, nodes)
  return resolveWallTopLine(wall, plane, electedBase, authored, plane)
}

/** The storey height a level stores, null where it stores none (or is no level). */
export const authoredStoreyHeight = (
  levelId: string,
  nodes: Readonly<Record<string, AnyNode>>,
): number | null => levelById(nodes, levelId)?.height ?? null

function wallTopPlane(wall: WallNode, levelId: string, nodes: Record<AnyNodeId, AnyNode>) {
  const authored = authoredStoreyHeight(levelId, nodes)
  // A fixed body rises from its support. Only a bound top or a storey follower reads covers.
  const plane =
    wall.top || wallFollowsStorey(wall, authored)
      ? getWallPlaneTop(wall, levelId, nodes)
      : Number.POSITIVE_INFINITY
  return { plane, authored }
}

/** The lowest and the highest {@link getWallTop} anywhere along the wall. */
export function getWallTopRange(
  wall: WallNode,
  levelId: string,
  nodes: Record<AnyNodeId, AnyNode>,
  electedBase: number,
): { low: number; high: number } {
  if (wall.topProfile) {
    const line = getWallTopLine(wall, levelId, nodes, electedBase)
    return { low: electedBase + lowestWallTop(line), high: electedBase + highestWallTop(line) }
  }
  const start = getWallTop(wall, levelId, nodes, electedBase, 0)
  const end = wall.endHeightOffset ? getWallTop(wall, levelId, nodes, electedBase, 1) : start
  return { low: Math.min(start, end), high: Math.max(start, end) }
}

/** The lowest point of {@link getWallTop} over arc-length stations `[left, right]`. */
export function getWallTopOver(
  wall: WallNode,
  levelId: string,
  nodes: Record<AnyNodeId, AnyNode>,
  electedBase: number,
  left: number,
  right: number,
): number {
  const from = getWallChordFractionAt(wall, Math.min(left, right))
  const to = getWallChordFractionAt(wall, Math.max(left, right))
  // A plain top is straight along the chord, so it is lowest at one end.
  if (!wall.topProfile)
    return Math.min(
      getWallTop(wall, levelId, nodes, electedBase, from),
      getWallTop(wall, levelId, nodes, electedBase, to),
    )
  return electedBase + lowestWallTop(getWallTopLine(wall, levelId, nodes, electedBase), from, to)
}

export function getWallCoveringSlabUnderside(
  wall: Pick<WallNode, 'start' | 'end'> & Partial<Pick<WallNode, 'thickness' | 'curveOffset'>>,
  levelId: string,
  nodes: Record<AnyNodeId, AnyNode>,
): number | null {
  const undersides = getWallCoveringSlabs(wall, levelId, nodes).map(({ underside }) => underside)
  return undersides.length ? Math.min(...undersides) : null
}

export function getWallCoveringSlabs(
  wall: Pick<WallNode, 'start' | 'end'> & Partial<Pick<WallNode, 'thickness' | 'curveOffset'>>,
  levelId: string,
  nodes: Record<AnyNodeId, AnyNode>,
): Array<{ slab: SlabNode; underside: number; top: number }> {
  const context = resolveCoveringSlabContext(levelId, nodes)
  if (!context) return []
  return context.slabIndex
    .query(wall)
    .filter((slab) => wallOverlapsSlabFootprint(wall, slab.polygon, slab.holes))
    .map((slab) => ({
      slab,
      underside: coveringUndersideY(context.floorToFloorHeight, slab),
      top: context.floorToFloorHeight + slab.elevation,
    }))
}

export function getWallPlaneTops(
  walls: readonly WallNode[],
  levelId: string,
  nodes: Record<AnyNodeId, AnyNode>,
): Map<string, number> {
  const context = resolveCoveringSlabContext(levelId, nodes)
  return new Map(
    walls.map((wall) => [
      wall.id,
      wall.top ? getWallPlaneTop(wall, levelId, nodes) : wallPlaneTop(wall, context),
    ]),
  )
}

function wallPlaneTop(
  wall: Pick<WallNode, 'start' | 'end'> & Partial<Pick<WallNode, 'thickness' | 'curveOffset'>>,
  context: CoveringSlabContext | null,
): number {
  if (!context) return DEFAULT_LEVEL_HEIGHT

  const footprints = context.footprintPlanes.filter(({ slab }) =>
    wallOverlapsSlabFootprint(wall, slab.polygon),
  )
  let plane = footprints.length
    ? Math.max(...footprints.map(({ top }) => top))
    : context.planeHeight
  for (const slab of context.slabIndex.query(wall)) {
    const underside = coveringUndersideY(context.floorToFloorHeight, slab)
    if (underside >= plane) continue
    if (!wallOverlapsSlabFootprint(wall, slab.polygon, slab.holes)) continue
    plane = underside
  }
  return plane
}

/**
 * Upper bound for a ceiling's stored height over `polygon` on `levelId`:
 * `min(storey plane, lowest covering-slab underside) - CEILING_CLAMP_MARGIN`.
 * The covering underside is sampled at every polygon vertex plus the
 * centroid — cheap, and a slab overlapping a convex-ish ceiling almost
 * always covers one of those points; exact polygon-vs-polygon overlap is
 * not worth its cost for a clamp bound. Ceiling outlines share footprint
 * edges with the slabs above them the same way walls do, so vertices
 * sitting exactly on a slab's boundary count as covered on every side
 * (see `slabCoversPoint`) instead of flipping with the edge orientation.
 *
 * Returns `Infinity` when `levelId` doesn't resolve, so callers clamp
 * against nothing rather than a garbage plane.
 */
export function getCeilingClampBound(
  levelId: string,
  nodes: Record<AnyNodeId, AnyNode>,
  polygon: ReadonlyArray<[number, number]>,
  wallTop?: number,
): number {
  return ceilingClampBounds(levelId, nodes)(polygon, wallTop)
}

/**
 * {@link getCeilingClampBound} for many ceilings of one level over an unchanged `nodes`. On a
 * plain record (no version) each lookup validates its memo with a scan of every node, so a
 * loop over ceilings settles the covering context once instead (a 50k scene spent ~20 s).
 */
export function ceilingClampBounds(
  levelId: string,
  nodes: Record<AnyNodeId, AnyNode>,
): (polygon: ReadonlyArray<[number, number]>, wallTop?: number) => number {
  const context = resolveCoveringSlabContext(levelId, nodes)
  if (!context) return () => Number.POSITIVE_INFINITY
  return (polygon, wallTop) => clampBound(context, polygon, wallTop)
}

/**
 * How high a ceiling with a height of its own is built: as high as it says, but never into a floor
 * of any storey above that lies over any of it, nor out of a building's top storey. Under a storey with no floor over it
 * a ceiling may stand above its own.
 */
export function builtCeilingHeight(
  ceiling: Pick<CeilingNode, 'polygon'> &
    Partial<Pick<CeilingNode, 'holes' | 'metadata'>> & { height: number; parentId: string },
  nodes: Record<AnyNodeId, AnyNode>,
): number {
  const { height, polygon } = ceiling
  const context = resolveCoveringSlabContext(ceiling.parentId, nodes)
  if (!context || polygon.length < 3) return height
  // One that ends right under the storey or the floor above stays there.
  let bound = Number.POSITIVE_INFINITY
  // A floor reassignment pins the height a ceiling has in the world.
  if (!context.hasAbove && ceiling.metadata?.floorReassignmentHeight !== true) {
    const planes = context.footprintPlanes.filter(
      ({ slab }) => area(intersection(slab.polygon, polygon)) > 1e-6,
    )
    bound = planes.length ? Math.min(...planes.map(({ top }) => top)) : context.planeHeight
  }
  const own = { outer: polygon, holes: ceiling.holes ?? [] }
  // Through a void it may pass the next storey, and come to a floor further up.
  const elevations = getLevelElevations(nodes)
  const storey = elevations.get(ceiling.parentId)
  const further = [...elevations].flatMap(([id, one]) =>
    storey && one.buildingId === storey.buildingId && one.ordinal > storey.ordinal
      ? (resolveCoveringSlabContext(ceiling.parentId, nodes, id) ?? [])
      : [],
  )
  for (const { slabs, floorToFloorHeight } of [context, ...further])
    for (const slab of slabs) {
      const underside = coveringUndersideY(floorToFloorHeight, slab)
      if (underside >= bound || height <= underside) continue
      if (area(intersection(own, { outer: slab.polygon, holes: slab.holes ?? [] })) > 1e-3)
        bound = underside
    }
  return height > bound ? bound - CEILING_CLAMP_MARGIN : height
}

function isDeeplyFrozenRing(polygon: ReadonlyArray<[number, number]>): boolean {
  if (!Object.isFrozen(polygon)) return false
  for (let i = 0; i < polygon.length; i += 1) {
    if (!Object.isFrozen(polygon[i])) return false
  }
  return true
}

function clampBound(
  context: CoveringSlabContext,
  polygon: ReadonlyArray<[number, number]>,
  wallTop?: number,
): number {
  const footprints = context.footprintPlanes.length
    ? context.footprintPlanes.filter(
        ({ slab }) => area(intersection(slab.polygon, [...polygon])) > 1e-6,
      )
    : []
  let bound = footprints.length
    ? Math.min(...footprints.map(({ top }) => top))
    : context.planeHeight
  if (wallTop !== undefined) bound = Math.max(bound, wallTop)
  if (polygon.length > 0 && context.slabs.length > 0) {
    const frozen = isDeeplyFrozenRing(polygon)
    let minUnderside: number | undefined
    if (frozen) {
      minUnderside = clampUndersideCache.get(context)?.get(polygon)
    }
    if (minUnderside === undefined) {
      let lowest = Number.POSITIVE_INFINITY
      let cx = 0
      let cz = 0
      for (let i = 0; i < polygon.length; i++) {
        const pt = polygon[i]!
        cx += pt[0]
        cz += pt[1]
        const underside = lowestCoveringUndersideAt(context, pt[0], pt[1])
        if (underside !== null && underside < lowest) lowest = underside
      }
      const centroidUnderside = lowestCoveringUndersideAt(
        context,
        cx / polygon.length,
        cz / polygon.length,
      )
      if (centroidUnderside !== null && centroidUnderside < lowest) lowest = centroidUnderside
      minUnderside = lowest
      if (frozen) {
        let byPoly = clampUndersideCache.get(context)
        if (!byPoly) {
          byPoly = new WeakMap()
          clampUndersideCache.set(context, byPoly)
        }
        byPoly.set(polygon, minUnderside)
      }
    }
    if (minUnderside < bound) bound = minUnderside
  }

  return bound - CEILING_CLAMP_MARGIN
}

/**
 * Lowest height a ceiling on `levelId` may be stored at, in level-local Y.
 *
 * A ceiling on a level above grade may hang below that level's floor, down
 * to grade (world Y 0, the building's lowest floor): eave soffits and porch
 * ceilings that belong to a roof level explode with it, so they live there
 * with negative heights. The bound is `-baseY + CEILING_DRAW_OFFSET`, so the
 * drawn surface lands at grade, or `atGrade` when that is lower. On a level at grade, or one that doesn't resolve, the caller's
 * `atGrade` floor applies unchanged.
 */
/**
 * The ceiling renderers draw the surface this far under the stored height
 * (so it never z-fights the slab above); height bounds that promise a drawn
 * position must add it back.
 */
export const CEILING_DRAW_OFFSET = 0.01

export function getCeilingMinHeight(
  levelId: string,
  nodes: Record<AnyNodeId, AnyNode>,
  atGrade: number,
): number {
  const baseY = getLevelElevations(nodes).get(levelId)?.baseY ?? 0
  return baseY > 0 ? Math.min(atGrade, -baseY + CEILING_DRAW_OFFSET) : atGrade
}

export function isLevelNode(node: { type?: unknown } | null | undefined): node is LevelNode {
  return node?.type === 'level'
}
