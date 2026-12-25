import { resolveBuildingForLevel, resolveLevelId } from '../../lib/node-ancestry'
import { area, difference, union } from '../../lib/polygon-boolean'
import { type Point2D, polygonContainsPolygon, polygonsOverlap } from '../../lib/polygon-relations'
import { queryNodes } from '../../runtime/node-queries'
import type {
  AnyNode,
  AnyNodeId,
  CeilingNode,
  SlabNode,
  StairNode,
  SurfaceHoleMetadata,
} from '../../schema'
import { hasNativeTrait, isNativeStair } from '../../schema/element-base-kinds'
import { resolveCeilingHeight } from '../../services/level-height'
import { getLevelElevations } from '../../services/storey'
import { stairClearanceOpening } from './stair-clearance'
import { resolveStairTotalRise } from './stair-rise-query'

const buildingLevelsMemo = new WeakMap<object, Map<string, Extract<AnyNode, { type: 'level' }>[]>>()
const stairLevelsMemo = new WeakMap<
  object,
  WeakMap<StairNode, { fromLevelId: string | null; toLevelId: string | null }>
>()

function pointsEqual(a: Point2D, b: Point2D, tolerance = 1e-5) {
  const dx = a[0] - b[0]
  const dz = a[1] - b[1]
  return dx * dx + dz * dz <= tolerance * tolerance
}

function polygonsEqual(left: Point2D[][], right: Point2D[][]) {
  if (left.length !== right.length) return false
  return left.every((polygon, polygonIndex) => {
    const other = right[polygonIndex]
    if (!(other && polygon.length === other.length)) return false
    return polygon.every((point, pointIndex) => {
      const otherPoint = other[pointIndex]
      if (!otherPoint) return false
      return pointsEqual(point, otherPoint)
    })
  })
}

function metadataEqual(left: SurfaceHoleMetadata[], right: SurfaceHoleMetadata[]) {
  if (left.length !== right.length) return false
  return left.every(
    (entry, index) =>
      entry.source === right[index]?.source &&
      (entry.elevatorId ?? null) === (right[index]?.elevatorId ?? null) &&
      (entry.stairId ?? null) === (right[index]?.stairId ?? null) &&
      (entry.openingId ?? null) === (right[index]?.openingId ?? null),
  )
}

function normalizeExistingMetadata(
  holes: Point2D[][],
  metadata: SurfaceHoleMetadata[] | undefined,
): SurfaceHoleMetadata[] {
  return holes.map((_, index) => metadata?.[index] ?? { source: 'manual' })
}

function getLevelNumber(levelId: string | null, nodes: Record<string, AnyNode>) {
  if (!levelId) return
  const node = nodes[levelId as AnyNodeId]
  return node?.type === 'level' ? node.level : undefined
}

function getLevelBuildingId(levelId: string | null, nodes: Record<string, AnyNode>) {
  if (!levelId) return null
  return resolveBuildingForLevel(levelId as AnyNodeId, nodes as Record<AnyNodeId, AnyNode>)
}

function normalizeLevelId(levelId: string | null | undefined, nodes: Record<string, AnyNode>) {
  if (!levelId) return null
  return nodes[levelId as AnyNodeId]?.type === 'level' ? levelId : null
}

function getBuildingLevels(buildingId: string | null, nodes: Record<string, AnyNode>) {
  const building = buildingId ? nodes[buildingId as AnyNodeId] : null
  if (building?.type !== 'building') return []

  let cache = buildingLevelsMemo.get(nodes)
  if (!cache) {
    cache = new Map()
    buildingLevelsMemo.set(nodes, cache)
  }
  const cached = cache.get(building.id)
  if (cached) return cached

  const levels = new Map<string, Extract<AnyNode, { type: 'level' }>>()
  for (const childId of building.children ?? []) {
    const child = nodes[childId as AnyNodeId]
    if (child?.type === 'level') levels.set(child.id, child)
  }
  for (const candidate of queryNodes(nodes, { type: 'level' })) {
    if (candidate?.type === 'level' && candidate.parentId === building.id) {
      levels.set(candidate.id, candidate)
    }
  }

  const sorted = Array.from(levels.values()).sort((left, right) => left.level - right.level)
  cache.set(building.id, sorted)
  return sorted
}

function inferSourceLevelForDestination(
  destinationLevelId: string | null,
  nodes: Record<string, AnyNode>,
) {
  if (!destinationLevelId) return null
  const destination = nodes[destinationLevelId as AnyNodeId]
  if (destination?.type !== 'level') return null

  const buildingId = getLevelBuildingId(destinationLevelId, nodes)
  return (
    getBuildingLevels(buildingId, nodes)
      .filter((level) => level.level < destination.level)
      .at(-1)?.id ?? null
  )
}

function inferDestinationLevelForSource(
  sourceLevelId: string | null,
  nodes: Record<string, AnyNode>,
) {
  if (!sourceLevelId) return null
  const source = nodes[sourceLevelId as AnyNodeId]
  if (source?.type !== 'level') return null

  const buildingId = getLevelBuildingId(sourceLevelId, nodes)
  return (
    getBuildingLevels(buildingId, nodes).find((level) => level.level > source.level)?.id ?? null
  )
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
  let cache = stairLevelsMemo.get(nodes)
  if (!cache) {
    cache = new WeakMap()
    stairLevelsMemo.set(nodes, cache)
  }
  const cached = cache.get(stair)
  if (cached) return cached
  const parentLevelId = normalizeLevelId(resolveLevelId(stair, nodes), nodes)
  const explicitToLevelId = normalizeLevelId(stair.toLevelId, nodes)
  const fromLevelId =
    normalizeLevelId(stair.fromLevelId, nodes) ??
    parentLevelId ??
    inferSourceLevelForDestination(explicitToLevelId, nodes)
  const explicitToLevelIsUsable =
    explicitToLevelId &&
    explicitToLevelId !== fromLevelId &&
    levelsShareBuilding(fromLevelId, explicitToLevelId, nodes)
  const toLevelId = explicitToLevelIsUsable
    ? explicitToLevelId
    : inferDestinationLevelForSource(fromLevelId, nodes)
  const resolved = { fromLevelId, toLevelId }
  cache.set(stair, resolved)
  return resolved
}

/** Existing cuts are user data: only an edit to the stair itself or the levels it spans re-cuts them. */
export function changedStairOpeningOwners(
  before: Record<string, AnyNode>,
  after: Record<string, AnyNode>,
): Set<string> {
  const owners = new Set<string>()
  for (const cut of queryNodes(after, { type: 'floor-opening' })) {
    if (
      'ownerId' in cut &&
      cut.ownerId &&
      !('surfaceId' in cut && cut.surfaceId) &&
      before[cut.id] !== cut
    )
      owners.add(cut.ownerId)
  }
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
  for (const id of new Set(
    [...queryNodes(before, { type: 'stair' }), ...queryNodes(after, { type: 'stair' })].map(
      (node) => node.id,
    ),
  )) {
    const previous = before[id]
    const current = after[id]
    if (!isNativeStair(previous) && !isNativeStair(current)) continue
    if (
      !isNativeStair(previous) ||
      !isNativeStair(current) ||
      previous !== current ||
      current.children.some((childId) => before[childId] !== after[childId]) ||
      span(previous, before, beforeElevations) !== span(current, after, afterElevations) ||
      resolveStairTotalRise(previous, before) !== resolveStairTotalRise(current, after)
    ) {
      owners.add(id)
    }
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
  const stairs = queryNodes(nodes, { type: 'stair' }).filter(
    (node): node is StairNode => isNativeStair(node) && node.visible !== false,
  )
  const slabs = queryNodes(nodes, { type: 'slab' })
    .filter((node) => hasNativeTrait(node, 'polygon'))
    .filter((node): node is SlabNode => hasNativeTrait(node, 'polygon'))
  const ceilings = queryNodes(nodes, { type: 'ceiling' }).filter(
    (node): node is CeilingNode => node.type === 'ceiling',
  )
  const updates: Array<{ id: AnyNodeId; data: Partial<SlabNode | CeilingNode> }> = []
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

  for (const slab of slabs) {
    const slabLevelId = resolveLevelId(slab, nodes)
    const existingHoles = slab.holes ?? []
    const existingMetadata = normalizeExistingMetadata(existingHoles, slab.holeMetadata)
    const preservedHoles = existingHoles
      .map((polygon, index) => ({ metadata: existingMetadata[index]!, polygon }))
      .filter((entry) => entry.metadata.source !== 'stair')
    const preservedHolePolygons = preservedHoles.map((entry) => entry.polygon)

    const unresolved = new Set<string>()
    const stairHoles = stairsFor(slabLevelId, false)
      .flatMap((stair) => {
        const polygons = getApplicableStairOpeningPolygons(
          stair,
          nodes,
          getTargetSlabElevationForStair(stair, slab, slabLevelId, nodes),
          slab.polygon,
          slab.thickness,
          resolveOpening,
        )
        if (polygons === null) {
          unresolved.add(stair.id)
          return existingHoles
            .map((polygon, index) => ({ polygon, metadata: existingMetadata[index]! }))
            .filter(
              (hole) => hole.metadata.source === 'stair' && hole.metadata.stairId === stair.id,
            )
        }
        return polygons.map((polygon) => ({
          polygon,
          metadata: { source: 'stair' as const, stairId: stair.id },
        }))
      })
      .filter(
        (hole) =>
          unresolved.has(hole.metadata.stairId ?? '') ||
          !isCoveredByExistingHole(preservedHolePolygons, hole.polygon),
      )

    const nextHoles = [
      ...preservedHoles.map((hole) => hole.polygon),
      ...stairHoles.map((hole) => hole.polygon),
    ]
    const nextMetadata = [
      ...preservedHoles.map((hole) => ({ ...hole.metadata })),
      ...stairHoles.map((hole) => hole.metadata),
    ]

    if (
      !(polygonsEqual(existingHoles, nextHoles) && metadataEqual(existingMetadata, nextMetadata))
    ) {
      updates.push({
        id: slab.id,
        data: {
          holes: nextHoles,
          holeMetadata: nextMetadata,
        },
      })
    }
  }

  for (const ceiling of ceilings) {
    const ceilingLevelId = resolveLevelId(ceiling, nodes)
    const existingHoles = ceiling.holes ?? []
    const existingMetadata = normalizeExistingMetadata(existingHoles, ceiling.holeMetadata)
    const preservedHoles = existingHoles
      .map((polygon, index) => ({ metadata: existingMetadata[index]!, polygon }))
      .filter((entry) => entry.metadata.source !== 'stair')
    const preservedHolePolygons = preservedHoles.map((entry) => entry.polygon)

    const unresolved = new Set<string>()
    const stairHoles = stairsFor(ceilingLevelId, true)
      .flatMap((stair) => {
        const polygons = getApplicableStairOpeningPolygons(
          stair,
          nodes,
          getTargetCeilingElevationForStair(stair, ceiling, ceilingLevelId, nodes),
          ceiling.polygon,
          0,
          resolveOpening,
        )
        if (polygons === null) {
          unresolved.add(stair.id)
          return existingHoles
            .map((polygon, index) => ({ polygon, metadata: existingMetadata[index]! }))
            .filter(
              (hole) => hole.metadata.source === 'stair' && hole.metadata.stairId === stair.id,
            )
        }
        return polygons.map((polygon) => ({
          polygon,
          metadata: { source: 'stair' as const, stairId: stair.id },
        }))
      })
      .filter(
        (hole) =>
          unresolved.has(hole.metadata.stairId ?? '') ||
          !isCoveredByExistingHole(preservedHolePolygons, hole.polygon),
      )

    const nextHoles = [
      ...preservedHoles.map((hole) => hole.polygon),
      ...stairHoles.map((hole) => hole.polygon),
    ]
    const nextMetadata = [
      ...preservedHoles.map((hole) => ({ ...hole.metadata })),
      ...stairHoles.map((hole) => hole.metadata),
    ]

    if (
      !(polygonsEqual(existingHoles, nextHoles) && metadataEqual(existingMetadata, nextMetadata))
    ) {
      updates.push({
        id: ceiling.id,
        data: {
          holes: nextHoles,
          holeMetadata: nextMetadata,
        },
      })
    }
  }

  return updates
}
