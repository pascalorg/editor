import { roofFaceShapes } from '../registry/roofs'
import { levelById, queryNodes, queryWalls, roomById } from '../runtime/node-queries'
import { hasImmutableNodeBase, nodeRecordVersion } from '../runtime/record-edits'
import type { AnyNode, BuildingNode, SlabNode } from '../schema'
import {
  isNativeRoof,
  isNativeRoofSegment,
  isNativeSlab,
  isNativeWall,
} from '../schema/element-base-kinds'
import {
  DEFAULT_SLAB_ELEVATION,
  DEFAULT_SLAB_THICKNESS,
  MIN_SLAB_THICKNESS,
} from '../schema/nodes/slab'
import { wallOverlapsSlabFootprint } from '../systems/slab/slab-support'
import { getWallArcData } from '../systems/wall/wall-curve'
import { wallOpeningBand } from './floor-opening-footprints'
import { area, containsPoint, difference, intersection, union } from './polygon-boolean'
import { automaticRoomBaseElevations } from './room-floor-feasibility'
import { isLevelAtSiteDatum } from './terrain-support-query'

/** A level's automatic room floors, for a pass that lifts many plates and reads them once. */
export type LevelPlacementsReader = (levelId: string) => ReadonlyMap<string, number>

const heights = new WeakMap<
  object,
  Map<string, { version?: number; sources?: AnyNode[]; zoneIds: string; height: number }>
>()

export function automaticFloorHeight(
  nodes: Readonly<Record<string, AnyNode>>,
  plate: SlabNode,
  placementsForLevel?: LevelPlacementsReader,
): number {
  return (
    plate.referenceFloorElevation ?? supportDerivedFloorHeight(nodes, plate, placementsForLevel)
  )
}

function highestPlacement(
  zoneIds: readonly string[],
  placements: ReadonlyMap<string, number>,
): number {
  return Math.max(...zoneIds.map((id) => placements.get(id) ?? DEFAULT_SLAB_ELEVATION))
}

export function supportDerivedFloorHeight(
  nodes: Readonly<Record<string, AnyNode>>,
  plate: SlabNode,
  placementsForLevel?: LevelPlacementsReader,
): number {
  if (!plate.zoneIds?.length) return DEFAULT_SLAB_ELEVATION
  if (placementsForLevel && plate.parentId)
    return highestPlacement(plate.zoneIds, placementsForLevel(plate.parentId))
  const version = nodeRecordVersion(nodes)
  const zoneIds = JSON.stringify(plate.zoneIds)
  let memo = heights.get(nodes)
  if (!memo) {
    memo = new Map()
    heights.set(nodes, memo)
  }
  const hit = memo.get(plate.id)
  if (hit && version !== undefined && hit.version === version && hit.zoneIds === zoneIds)
    return hit.height
  let sources: AnyNode[] | undefined
  if (version === undefined) {
    sources = [
      ...queryNodes(nodes, { type: ['site', 'building', 'level'] }),
      ...queryNodes(nodes, {
        type: ['wall', 'separator', 'zone', 'slab'],
        parentId: plate.parentId,
      }).filter((node) => !isNativeSlab(node) || (!node.autoFromWalls && node.boundary !== 'auto')),
    ]
    if (
      hit?.sources &&
      hit.zoneIds === zoneIds &&
      hit.sources.length === sources.length &&
      sources.every((node, i) => node === hit.sources![i])
    )
      return hit.height
  }
  const height = highestPlacement(
    plate.zoneIds,
    automaticRoomBaseElevations(nodes, plate.parentId!),
  )
  memo.set(
    plate.id,
    version !== undefined ? { version, zoneIds, height } : { sources, zoneIds, height },
  )
  return height
}

export function floorFootprintSupportClass(
  nodes: Readonly<Record<string, AnyNode>>,
  plate: SlabNode,
): 'supported' | 'ground-bearing' {
  const level = levelById(nodes, plate.parentId!)
  if (!level) return 'ground-bearing'
  const buildingId = (levelId: string, parentId: string | null) =>
    (parentId && (nodes[parentId]?.type === 'building' ? nodes[parentId] : undefined)
      ? parentId
      : undefined) ??
    queryNodes<BuildingNode>(nodes, { type: 'building' }).find((node) =>
      node.children.includes(levelId as never),
    )?.id ??
    null
  const owner = buildingId(level.id, level.parentId)
  const required = Math.max(1.5, area([{ outer: plate.polygon, holes: plate.holes ?? [] }]) * 0.5)
  const overlaps: ReturnType<typeof intersection> = []
  for (const candidate of queryNodes(nodes, { type: 'slab' }).filter((node) =>
    isNativeSlab(node),
  )) {
    if (candidate.plateRole !== 'base' || candidate.id === plate.id) continue
    const lower = levelById(nodes, candidate.parentId!)
    if (
      lower &&
      buildingId(lower.id, lower.parentId) === owner &&
      lower.level < level.level &&
      candidate.zoneIds?.some((id) => roomById(nodes, id)?.spaceRole === 'room')
    ) {
      overlaps.push(
        ...intersection(
          { outer: candidate.polygon, holes: candidate.holes ?? [] },
          { outer: plate.polygon, holes: plate.holes ?? [] },
        ),
      )
    }
  }
  return overlaps.length && area(union(overlaps)) >= required ? 'supported' : 'ground-bearing'
}

export function floorPlateAtGroundContact(
  nodes: Readonly<Record<string, AnyNode>>,
  plate: SlabNode,
): boolean {
  return (
    !!plate.parentId &&
    isLevelAtSiteDatum(nodes as Record<string, AnyNode>, plate.parentId) &&
    floorFootprintSupportClass(nodes, plate) === 'ground-bearing'
  )
}

export function floorPlateHoldsUnderside(
  nodes: Readonly<Record<string, AnyNode>>,
  plate: SlabNode,
): boolean {
  return !floorPlateAtGroundContact(nodes, plate)
}

/**
 * A ground-bearing footprint's construction, bottom up: the grade, the
 * foundation on it, the slab on the foundation, so the top is always
 * grade + foundationHeight + thickness. The foundation height is derived from
 * the stored top; a legacy plate whose slab reaches below grade reads 0.
 */
export function groundFloorConstruction(
  nodes: Readonly<Record<string, AnyNode>>,
  plate: SlabNode,
): { grade: number; top: number; thickness: number; foundationHeight: number } {
  const grade = supportDerivedFloorHeight(nodes, plate) - DEFAULT_SLAB_ELEVATION
  const top = plate.floorHeight ?? plate.elevation
  const foundationHeight = Math.round((top - grade - plate.thickness) * 1e6) / 1e6
  return { grade, top, thickness: plate.thickness, foundationHeight: Math.max(0, foundationHeight) }
}

export function floorPlateGestureMinimum(
  nodes: Readonly<Record<string, AnyNode>>,
  plate: SlabNode,
): number {
  return upperFloorHeightControl(nodes, plate)?.minimumTop ?? Number.NEGATIVE_INFINITY
}

export function footprintLift(
  nodes: Readonly<Record<string, AnyNode>>,
  plate: SlabNode,
  placementsForLevel?: LevelPlacementsReader,
): number {
  if (plate.floorHeight !== undefined)
    return plate.floorHeight - automaticFloorHeight(nodes, plate, placementsForLevel)
  return floorPlateHoldsUnderside(nodes, plate)
    ? plate.elevation - automaticFloorHeight(nodes, plate, placementsForLevel)
    : 0
}

/**
 * A plate that holds its underside, given a new top: a thicker or a thinner floor. A top put under
 * the underside leaves no floor to thin, so the plate moves whole, as thick as it was (a stored
 * plate thinner than a slab can be takes a slab's thickness): no write stores a floor with no
 * thickness.
 */
export function upperFloorTopWrite(
  plate: Pick<SlabNode, 'elevation' | 'floorHeight' | 'thickness'>,
  nextTop: number,
): { elevation: number; thickness: number } {
  const round = (value: number) => Math.round(value * 1e6) / 1e6
  const thinned = round(plate.thickness + nextTop - (plate.floorHeight ?? plate.elevation))
  const whole = plate.thickness >= MIN_SLAB_THICKNESS ? plate.thickness : DEFAULT_SLAB_THICKNESS
  return { elevation: round(nextTop), thickness: thinned >= MIN_SLAB_THICKNESS ? thinned : whole }
}

/**
 * A plate that holds its underside, given a new thickness: its top moves with it. A thickness under
 * a slab's minimum is raised to that minimum, and the floor people walk on stays where it is.
 */
export function upperFloorThicknessWrite(
  plate: Pick<SlabNode, 'elevation' | 'floorHeight' | 'thickness'>,
  thickness: number,
): { elevation: number; thickness: number } {
  const top = plate.floorHeight ?? plate.elevation
  // As asked, not as it is stored: 19.9999 mm stores as 20 mm and is still under the minimum.
  if (thickness < MIN_SLAB_THICKNESS) return { elevation: top, thickness: MIN_SLAB_THICKNESS }
  return upperFloorTopWrite(plate, top + thickness - plate.thickness)
}

/** Whether a top and a thickness are what one of the two writes above gives: safe to read again. */
export function isUpperFloorWrite(
  plate: Pick<SlabNode, 'elevation' | 'floorHeight' | 'thickness'>,
  { elevation, thickness }: { elevation: number; thickness: number },
): boolean {
  const same = (a: number, b: number) => Math.abs(a - b) <= 1e-6
  const raisedToMinimum =
    same(elevation, plate.floorHeight ?? plate.elevation) && same(thickness, MIN_SLAB_THICKNESS)
  return raisedToMinimum || same(thickness, upperFloorTopWrite(plate, elevation).thickness)
}

export function upperFloorHeightControl(
  nodes: Readonly<Record<string, AnyNode>>,
  plate: SlabNode,
  targetTop: number = plate.floorHeight ?? plate.elevation,
): {
  currentTop: number
  minimumTop: number
  write: { thickness: number }
  advice?: 'thick-floor'
} | null {
  if (!floorPlateHoldsUnderside(nodes, plate)) return null
  const currentTop = plate.floorHeight ?? plate.elevation
  const underside = currentTop - plate.thickness
  // A top on the lowest it may be is 20 mm over the underside: a subtraction's last digit does not
  // make it less.
  const thickness = Math.round((targetTop - underside) * 1e9) / 1e9
  const restingUnderside = automaticFloorHeight(nodes, plate) - DEFAULT_SLAB_ELEVATION
  return {
    currentTop,
    minimumTop: underside < restingUnderside - 0.001 ? currentTop : underside + MIN_SLAB_THICKNESS,
    write: { thickness },
    ...(thickness > 0.4 ? { advice: 'thick-floor' as const } : {}),
  }
}

export function resolvedFootprintPlane(
  nodes: Readonly<Record<string, AnyNode>>,
  node: AnyNode,
  storedHeight: number,
): number {
  const lifts = queryNodes(nodes, { type: 'slab', parentId: node.parentId })
    .filter((node) => isNativeSlab(node))
    .flatMap((plate) =>
      plate.plateRole === 'base' &&
      plate.parentId === node.parentId &&
      footprintSupportsNode(plate, node, nodes)
        ? [footprintLift(nodes, plate)]
        : [],
    )
  return storedHeight + (lifts.length ? Math.max(...lifts) : 0)
}

const overlaps = new WeakMap<object, WeakMap<object, WeakMap<object, boolean>>>()

export function footprintSupportsNode(
  base: SlabNode,
  node: AnyNode,
  nodes: Readonly<Record<string, AnyNode>>,
): boolean {
  // What stands on it is read from the scene only for a roof and for a ceiling of its own storey:
  // anything else is worked out once for as long as both nodes stand.
  const scene =
    Object.isFrozen(base) &&
    Object.isFrozen(node) &&
    hasImmutableNodeBase(nodes) &&
    (isNativeWall(node) ||
      isNativeSlab(node) ||
      node?.type === 'zone' ||
      (node.type === 'ceiling' && node.parentId !== base.parentId))
      ? overlaps
      : nodes
  let byBase = overlaps.get(scene)
  if (!byBase) {
    byBase = new WeakMap()
    overlaps.set(scene, byBase)
  }
  let byNode = byBase.get(base)
  if (!byNode) {
    byNode = new WeakMap()
    byBase.set(base, byNode)
  }
  const hit = byNode.get(node)
  if (hit !== undefined) return hit
  const result = computeFootprintSupport(base, node, nodes)
  byNode.set(node, result)
  return result
}

const boundsMemo = new WeakMap<object, number[]>()
const ceilingWallBands = new WeakMap<object, Map<string, ReturnType<typeof union>>>()

function ceilingSupportInterior(
  base: SlabNode,
  node: AnyNode,
  nodes: Readonly<Record<string, AnyNode>>,
) {
  if (node.type !== 'ceiling') return false
  let levels = ceilingWallBands.get(nodes)
  if (!levels) {
    levels = new Map()
    ceilingWallBands.set(nodes, levels)
  }
  let bands = levels.get(base.parentId!)
  if (!bands) {
    bands = union(
      queryWalls(nodes, base.parentId).flatMap((wall) =>
        wall.parentId === base.parentId ? [wallOpeningBand(wall, 0, 1)] : [],
      ),
    )
    levels.set(base.parentId!, bands)
  }
  // Captured ceilings can cross a party wall by a wall-thickness sliver.
  // Only overlap extending into the room carries that ceiling with the floor.
  return (
    area(
      difference(
        intersection(
          { outer: base.polygon, holes: base.holes },
          { outer: node.polygon, holes: node.holes },
        ),
        bands,
      ),
    ) > 1e-6
  )
}
function polygonBounds(polygon: [number, number][]) {
  const cached = boundsMemo.get(polygon)
  if (cached) return cached
  const result = [
    Math.min(...polygon.map(([x]) => x)),
    Math.min(...polygon.map(([, z]) => z)),
    Math.max(...polygon.map(([x]) => x)),
    Math.max(...polygon.map(([, z]) => z)),
  ]
  boundsMemo.set(polygon, result)
  return result
}

function polygonsOverlap(base: SlabNode, polygon: [number, number][]) {
  const a = polygonBounds(base.polygon),
    b = polygonBounds(polygon)
  return (
    a[0]! < b[2]! &&
    b[0]! < a[2]! &&
    a[1]! < b[3]! &&
    b[1]! < a[3]! &&
    area(intersection({ outer: base.polygon, holes: base.holes ?? [] }, polygon)) > 1e-6
  )
}

function computeFootprintSupport(
  base: SlabNode,
  node: AnyNode,
  nodes: Readonly<Record<string, AnyNode>>,
): boolean {
  if (isNativeWall(node)) {
    const bounds = polygonBounds(base.polygon)
    const margin = node.thickness ?? 0.15
    const arc = getWallArcData(node)
    const xs = arc
      ? [arc.center.x - arc.radius, arc.center.x + arc.radius]
      : [node.start[0], node.end[0]]
    const zs = arc
      ? [arc.center.y - arc.radius, arc.center.y + arc.radius]
      : [node.start[1], node.end[1]]
    if (
      Math.max(...xs) + margin < bounds[0]! ||
      Math.min(...xs) - margin > bounds[2]! ||
      Math.max(...zs) + margin < bounds[1]! ||
      Math.min(...zs) - margin > bounds[3]!
    )
      return false
    return wallOverlapsSlabFootprint(node, base.polygon, base.holes)
  }
  if (node.type === 'ceiling' && node.parentId === base.parentId)
    return polygonsOverlap(base, node.polygon) && ceilingSupportInterior(base, node, nodes)
  const surface =
    isNativeSlab(node) || node.type === 'ceiling' ? node : node?.type === 'zone' ? node : undefined
  if (surface) return polygonsOverlap(base, surface.polygon)
  if (isNativeRoof(node)) {
    const segments = node.children
      .map((id) => nodes[id])
      .filter((segment) => isNativeRoofSegment(segment))
    const faces = roofFaceShapes(node, nodes)
    if (!segments.length && !faces.length)
      return containsPoint(
        [{ outer: base.polygon, holes: base.holes ?? [] }],
        [node.position[0], node.position[2]],
      )
    if (faces.some((face) => polygonsOverlap(base, face.outline))) return true
    return segments.some((segment) => {
      const corners: [number, number][] = [
        [-1, -1],
        [1, -1],
        [1, 1],
        [-1, 1],
      ]
      const polygon = corners.map(([sx, sz]): [number, number] => {
        const x = (sx * segment.width) / 2,
          z = (sz * segment.depth) / 2
        const rx =
          segment.position[0] + x * Math.cos(segment.rotation) + z * Math.sin(segment.rotation)
        const rz =
          segment.position[2] - x * Math.sin(segment.rotation) + z * Math.cos(segment.rotation)
        return [
          node.position[0] + rx * Math.cos(node.rotation) + rz * Math.sin(node.rotation),
          node.position[2] - rx * Math.sin(node.rotation) + rz * Math.cos(node.rotation),
        ]
      })
      return polygonsOverlap(base, polygon)
    })
  }
  return false
}
