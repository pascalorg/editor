import { resolveLevelId } from '../../lib/node-ancestry'
import { area, difference, union } from '../../lib/polygon-boolean'
import { type Point2D, polygonContainsPolygon, polygonsOverlap } from '../../lib/polygon-relations'
import { queryNodes } from '../../runtime/node-queries'
import { nodeRecordVersion } from '../../runtime/record-edits'
import type {
  AnyNode,
  AnyNodeId,
  BuildingNode,
  CeilingNode,
  LevelNode,
  SlabNode,
  StairNode,
} from '../../schema'
import { isNativeSlab, isNativeStair } from '../../schema/element-base-kinds'
import { resolveCeilingHeight } from '../../services/level-height'
import { getLevelElevations } from '../../services/storey'
import { automaticOpenings } from '../automatic-openings'
import { stairClearanceOpening } from './stair-clearance'
import { resolveStairTotalRise } from './stair-rise-query'

// Resolve both directions from the same ordered storeys, including older scenes
// that recorded only one side of a building-child relation.
const storeysByScene = new WeakMap<object, ReturnType<typeof indexStoreys>>()
function indexStoreys(nodes: Record<string, AnyNode>) {
  const levels = new Map<string, LevelNode>(
    queryNodes<LevelNode>(nodes, { type: 'level' }).map((n) => [n.id, n]),
  )
  const buildings = queryNodes<BuildingNode>(nodes, { type: 'building' })
  const owners = new Map<string, string>()
  const groups = new Map<string, Set<LevelNode>>()
  for (const building of buildings) {
    const stack = new Set<LevelNode>()
    for (const id of building.children ?? []) {
      const level = levels.get(id)
      if (level) {
        stack.add(level)
        if (!owners.has(id)) owners.set(id, building.id)
      }
    }
    groups.set(building.id, stack)
  }
  for (const level of levels.values()) {
    const stack = groups.get(level.parentId ?? '')
    if (stack && level.parentId) {
      stack.add(level)
      owners.set(level.id, level.parentId)
    }
  }
  const stacks = new Map(
    [...groups].map(([id, set]) => [id, [...set].sort((a, b) => a.level - b.level)]),
  )
  return {
    levels,
    owners,
    stacks,
    stairs: new WeakMap<StairNode, { fromLevelId: string | null; toLevelId: string | null }>(),
    version: nodeRecordVersion(nodes),
  }
}
function storeys(nodes: Record<string, AnyNode>) {
  const cached = storeysByScene.get(nodes)
  if (cached && cached.version === nodeRecordVersion(nodes)) return cached
  const next = indexStoreys(nodes)
  storeysByScene.set(nodes, next)
  return next
}
function getLevelNumber(id: string | null, nodes: Record<string, AnyNode>) {
  return storeys(nodes).levels.get(id ?? '')?.level
}
function getLevelBuildingId(id: string | null, nodes: Record<string, AnyNode>) {
  return storeys(nodes).owners.get(id ?? '') ?? null
}

function levelsShareBuilding(
  leftLevelId: string | null,
  rightLevelId: string | null,
  nodes: Record<string, AnyNode>,
) {
  if (!(leftLevelId && rightLevelId)) return true
  const leftBuildingId = getLevelBuildingId(leftLevelId, nodes)
  const rightBuildingId = getLevelBuildingId(rightLevelId, nodes)
  return !(leftBuildingId && rightBuildingId && leftBuildingId !== rightBuildingId)
}

function isInStairBuildingScope(
  stair: StairNode,
  surfaceLevelId: string,
  nodes: Record<string, AnyNode>,
) {
  const { fromLevelId, toLevelId } = getResolvedStairLevelIds(stair, nodes)
  const fromBuildingId = getLevelBuildingId(fromLevelId, nodes)
  const toBuildingId = getLevelBuildingId(toLevelId, nodes)
  const surfaceBuildingId = getLevelBuildingId(surfaceLevelId, nodes)

  if (fromBuildingId && toBuildingId && fromBuildingId !== toBuildingId) return false
  if (fromBuildingId && surfaceBuildingId && fromBuildingId !== surfaceBuildingId) return false
  if (toBuildingId && surfaceBuildingId && toBuildingId !== surfaceBuildingId) return false

  return true
}

function getResolvedStairLevelIds(stair: StairNode, nodes: Record<string, AnyNode>) {
  const { stairs: cache, levels, stacks, owners } = storeys(nodes)
  const cached = cache.get(stair)
  if (cached) return cached
  const neighbor = (id: string | null, up: boolean) => {
    const level = levels.get(id ?? '')
    if (!level) return null
    const stack = stacks.get(owners.get(level.id) ?? '') ?? []
    return (
      (up
        ? stack.find((l) => l.level > level.level)
        : stack.filter((l) => l.level < level.level).at(-1)
      )?.id ?? null
    )
  }
  const explicitToLevelId = levels.get(stair.toLevelId ?? '')?.id ?? null
  const fromLevelId =
    levels.get(stair.fromLevelId ?? '')?.id ??
    levels.get(resolveLevelId(stair, nodes))?.id ??
    neighbor(explicitToLevelId, false)
  const explicitToLevelIsUsable =
    explicitToLevelId &&
    explicitToLevelId !== fromLevelId &&
    levelsShareBuilding(fromLevelId, explicitToLevelId, nodes)
  const toLevelId = explicitToLevelIsUsable ? explicitToLevelId : neighbor(fromLevelId, true)
  const resolved = { fromLevelId, toLevelId }
  cache.set(stair, resolved)
  return resolved
}

const stairsOf = (nodes: Record<string, AnyNode>) =>
  queryNodes<StairNode>(nodes, { type: 'stair' }).filter((node) => isNativeStair(node))

/** Existing cuts are user data: only an edit to the stair itself or the levels it spans re-cuts them. */
export function changedStairOpeningOwners(
  before: Record<string, AnyNode>,
  after: Record<string, AnyNode>,
): Set<string> {
  const owners = new Set<string>()
  const beforeElevations = getLevelElevations(before)
  const afterElevations = getLevelElevations(after)
  const span = (
    stair: StairNode,
    nodes: Record<string, AnyNode>,
    elevations: typeof beforeElevations,
  ) => {
    const { fromLevelId, toLevelId } = getResolvedStairLevelIds(stair, nodes)
    const from = elevations.get(fromLevelId ?? '')
    const to = elevations.get(toLevelId ?? '')
    return JSON.stringify([
      fromLevelId,
      toLevelId,
      from?.height,
      to?.height,
      from && to
        ? [...elevations]
            .filter(
              ([, level]) =>
                level.buildingId === from.buildingId &&
                level.ordinal >= Math.min(from.ordinal, to.ordinal) &&
                level.ordinal <= Math.max(from.ordinal, to.ordinal),
            )
            .map(([id, level]) => [id, level.height, level.baseY - from.baseY])
        : null,
    ])
  }
  const [was, now] = [before, after].map(
    (nodes) => new Map(stairsOf(nodes).map((stair) => [stair.id, stair])),
  ) as [Map<string, StairNode>, Map<string, StairNode>]
  for (const id of new Set([...was.keys(), ...now.keys()])) {
    const [previous, current] = [was.get(id), now.get(id)]
    if (
      !previous ||
      previous !== current ||
      current.children.some((childId) => before[childId] !== after[childId]) ||
      span(previous, before, beforeElevations) !== span(current, after, afterElevations) ||
      resolveStairTotalRise(previous, before) !== resolveStairTotalRise(current, after)
    )
      owners.add(id)
  }
  return owners
}

function isCoveredByExistingHole(existingHoles: Point2D[][], autoHole: Point2D[]) {
  if (existingHoles.some((existingHole) => polygonContainsPolygon(existingHole, autoHole)))
    return true
  return area(difference(autoHole, union(existingHoles))) <= 1e-6
}

function getStairOpeningPolygons(
  stair: StairNode,
  nodes: Record<string, AnyNode>,
  targetElevation: number,
  openingOffset: number,
  thickness: number,
) {
  if ((stair.slabOpeningMode ?? 'none') !== 'destination') return []
  const { fromLevelId } = getResolvedStairLevelIds(stair, nodes)
  const source = fromLevelId
    ? getLevelElevations(nodes as Record<AnyNodeId, AnyNode>).get(fromLevelId)
    : undefined
  // The target is measured from the same placement datum here and below.
  // stairClearanceOpening applies the slab support to the treads, never to the ceiling.
  const underside = (source?.baseY ?? 0) + stair.position[1] + targetElevation - thickness
  return stairClearanceOpening(stair, nodes, underside, openingOffset, underside + thickness)
}

type OpeningResolver = typeof getStairOpeningPolygons

function getApplicableStairOpeningPolygons(
  stair: StairNode,
  nodes: Record<string, AnyNode>,
  targetElevation: number,
  surfacePolygon: Point2D[],
  thickness = 0,
  resolveOpening: OpeningResolver = getStairOpeningPolygons,
) {
  const configuredOffset = Math.max(stair.openingOffset ?? 0, 0)
  const polygons = resolveOpening(stair, nodes, targetElevation, configuredOffset, thickness)
  if (polygons === null) return null
  const overlappingPolygons = polygons.filter((polygon) => polygonsOverlap(surfacePolygon, polygon))

  if (overlappingPolygons.length === polygons.length || configuredOffset <= 1e-6) {
    return overlappingPolygons
  }

  const fallbackPolygons = resolveOpening(stair, nodes, targetElevation, 0, thickness)
  if (fallbackPolygons === null) return null
  const overlappingFallbackPolygons = fallbackPolygons.filter((polygon) =>
    polygonsOverlap(surfacePolygon, polygon),
  )

  return overlappingFallbackPolygons.length === fallbackPolygons.length
    ? overlappingFallbackPolygons
    : overlappingPolygons
}

function getTargetSlabElevationForStair(
  stair: StairNode,
  slab: SlabNode,
  slabLevelId: string,
  nodes: Record<string, AnyNode>,
) {
  const { fromLevelId } = getResolvedStairLevelIds(stair, nodes)
  const elevations = getLevelElevations(nodes as Record<AnyNodeId, AnyNode>)
  const fromElevation = fromLevelId ? elevations.get(fromLevelId) : undefined
  const slabElevation = elevations.get(slabLevelId)

  if (!(fromElevation && slabElevation) || fromElevation.buildingId !== slabElevation.buildingId) {
    return slab.elevation ?? 0.05
  }

  return slabElevation.baseY - fromElevation.baseY + (slab.elevation ?? 0.05) - stair.position[1]
}

function getTargetCeilingElevationForStair(
  stair: StairNode,
  ceiling: CeilingNode,
  ceilingLevelId: string,
  nodes: Record<string, AnyNode>,
) {
  const { fromLevelId } = getResolvedStairLevelIds(stair, nodes)
  const elevations = getLevelElevations(nodes as Record<AnyNodeId, AnyNode>)
  const fromElevation = fromLevelId ? elevations.get(fromLevelId) : undefined
  const ceilingElevation = elevations.get(ceilingLevelId)

  const ceilingHeight = resolveCeilingHeight(ceiling, nodes as Record<AnyNodeId, AnyNode>)

  if (
    !(fromElevation && ceilingElevation) ||
    fromElevation.buildingId !== ceilingElevation.buildingId
  ) {
    return ceilingHeight
  }

  return ceilingElevation.baseY - fromElevation.baseY + ceilingHeight - stair.position[1]
}

function shouldApplyStairToSlab(
  stair: StairNode,
  slabLevelId: string,
  nodes: Record<string, AnyNode>,
) {
  const { fromLevelId, toLevelId } = getResolvedStairLevelIds(stair, nodes)
  const fromLevel = getLevelNumber(fromLevelId, nodes)
  const toLevel = getLevelNumber(toLevelId, nodes)
  const slabLevel = getLevelNumber(slabLevelId, nodes)

  if (!isInStairBuildingScope(stair, slabLevelId, nodes)) return false

  if (slabLevel === undefined) {
    return toLevelId === slabLevelId
  }

  if (fromLevel === undefined || toLevel === undefined) {
    return toLevelId === slabLevelId
  }

  const minLevel = Math.min(fromLevel, toLevel)
  const maxLevel = Math.max(fromLevel, toLevel)
  return slabLevel > minLevel && slabLevel <= maxLevel
}

function shouldApplyStairToCeiling(
  stair: StairNode,
  ceilingLevelId: string,
  nodes: Record<string, AnyNode>,
) {
  const { fromLevelId, toLevelId } = getResolvedStairLevelIds(stair, nodes)
  const fromLevel = getLevelNumber(fromLevelId, nodes)
  const toLevel = getLevelNumber(toLevelId, nodes)
  const ceilingLevel = getLevelNumber(ceilingLevelId, nodes)

  if (!isInStairBuildingScope(stair, ceilingLevelId, nodes)) return false

  if (ceilingLevel === undefined) {
    return fromLevelId === ceilingLevelId
  }

  if (fromLevel === undefined || toLevel === undefined) {
    return fromLevelId === ceilingLevelId
  }

  const minLevel = Math.min(fromLevel, toLevel)
  const maxLevel = Math.max(fromLevel, toLevel)
  return ceilingLevel >= minLevel && ceilingLevel < maxLevel
}

/**
 * Which end of the stair a surface of a level belongs to: the ceiling it leaves through, the floor
 * it arrives on, or one of a storey it passes between them. Null for a surface it does not cut.
 */
export function stairSurfaceEnd(
  stair: StairNode,
  levelId: string,
  surface: 'floor' | 'ceiling',
  nodes: Record<string, AnyNode>,
): 'source' | 'destination' | 'between' | null {
  const { fromLevelId, toLevelId } = getResolvedStairLevelIds(stair, nodes)
  if (surface === 'ceiling')
    return !shouldApplyStairToCeiling(stair, levelId, nodes)
      ? null
      : levelId === fromLevelId
        ? 'source'
        : 'between'
  return !shouldApplyStairToSlab(stair, levelId, nodes)
    ? null
    : levelId === toLevelId
      ? 'destination'
      : 'between'
}

/** A load migration supplies its historical resolver; live edits use clearance geometry. */
export function syncAutoStairOpenings(
  nodes: Record<string, AnyNode>,
  openingOf: OpeningResolver = getStairOpeningPolygons,
) {
  // A storey's floors and ceilings mostly lie at one height: a stair opens them all alike.
  const resolved = new Map<string, ReturnType<OpeningResolver>>()
  const resolveOpening: OpeningResolver = (stair, record, elevation, offset, thickness) => {
    const key = `${stair.id} ${elevation} ${offset} ${thickness}`
    let polygons = resolved.get(key)
    if (polygons === undefined) {
      polygons = openingOf(stair, record, elevation, offset, thickness)
      resolved.set(key, polygons)
    }
    return polygons
  }
  const stairs = stairsOf(nodes).filter((stair) => stair.visible !== false)
  const slabStairsByLevel = new Map<string, StairNode[]>()
  const ceilingStairsByLevel = new Map<string, StairNode[]>()
  const stairsFor = (levelId: string, ceiling: boolean) => {
    const cache = ceiling ? ceilingStairsByLevel : slabStairsByLevel
    let selected = cache.get(levelId)
    if (!selected) {
      selected = stairs.filter((stair) =>
        ceiling
          ? shouldApplyStairToCeiling(stair, levelId, nodes)
          : shouldApplyStairToSlab(stair, levelId, nodes),
      )
      cache.set(levelId, selected)
    }
    return selected
  }

  return automaticOpenings(
    nodes,
    'stair',
    stairsFor,
    (stair, host, levelId) => {
      const floor = isNativeSlab(host)
      return getApplicableStairOpeningPolygons(
        stair,
        nodes,
        floor
          ? getTargetSlabElevationForStair(stair, host, levelId, nodes)
          : getTargetCeilingElevationForStair(stair, host, levelId, nodes),
        host.polygon,
        floor ? host.thickness : 0,
        resolveOpening,
      )
    },
    isCoveredByExistingHole,
  )
}
