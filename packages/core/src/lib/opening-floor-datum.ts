import { queryNodes, queryWalls } from '../runtime/node-queries'
import { nodeRecordVersion } from '../runtime/record-edits'
import type { AnyNode, DoorNode, SlabNode, WallNode, WindowNode } from '../schema'
import { hasNativeTrait } from '../schema/element-base-kinds'
import { getLevelElevations, getWallTopOver } from '../services/storey'
import {
  computeWallSlabSupport,
  type WallSlabSupport,
  type WallSlabSupportSegment,
} from '../systems/slab/slab-support'
import { getCachedLevelMiters } from '../systems/wall/level-miter-cache'
import { getWallCurveFrameAt, getWallCurveLength } from '../systems/wall/wall-curve'
import { calculateWallMiters, getWallPlanFootprint } from '../systems/wall/wall-footprint'
import { getWallBodyCenterOffset } from '../systems/wall/wall-frame'
import type { WallMiterData } from '../systems/wall/wall-mitering'
import type { WallFollower } from '../systems/wall/wall-top'
import { getDoorOpeningSize } from './door-opening'
import { liftedManualSlab } from './floor-construction-lift'
import {
  isFloorAnchoredOpening,
  openingApertureForBounds,
  wallOpeningBand,
} from './floor-opening-footprints'
import { openingHostFacing } from './opening-casing'
import { hasFlatOpeningCutoutBottom } from './opening-cutout'
import { area, intersection, type Ring, union } from './polygon-boolean'
import { levelBaseElevationAt } from './terrain-support-query'

const supportCache = new WeakMap<
  Readonly<Record<string, AnyNode>>,
  { version: number | undefined; map: Map<WallFollower, WallSlabSupport> }
>()
const childrenCache = new WeakMap<
  Readonly<Record<string, AnyNode>>,
  { version: number | undefined; map: Map<string, { walls: WallNode[]; slabs: SlabNode[] }> }
>()

function isSupportWall(n: AnyNode): n is WallNode {
  return hasNativeTrait(n, 'joins') && Array.isArray(n.start)
}
function isSupportSlab(n: AnyNode): n is SlabNode {
  return hasNativeTrait(n, 'polygon') && Array.isArray(n.polygon)
}

/** The walls and floors of a storey, ordered by id. */
function supportsOfLevel(levelId: string, nodes: Readonly<Record<string, AnyNode>>) {
  const version = nodeRecordVersion(nodes)
  let levelsEntry = childrenCache.get(nodes)
  if (!levelsEntry || levelsEntry.version !== version) {
    levelsEntry = { version, map: new Map() }
    childrenCache.set(nodes, levelsEntry)
  }
  const levels = levelsEntry.map
  let level = levels.get(levelId)
  if (!level) {
    const children = queryNodes(nodes, { type: ['wall', 'slab'], parentId: levelId }).sort((a, b) =>
      a.id.localeCompare(b.id),
    )
    level = {
      walls: children.filter(isSupportWall),
      slabs: children.filter(isSupportSlab),
    }
    levels.set(levelId, level)
  }
  return level
}

/**
 * Every elevation {@link wallSupportForNodes} may come to: the wall's own base, or the ground and the
 * floors of its storey. One held to the ground or offset stands where no floor says.
 */
export function wallSupportsForNodes(
  wall: WallNode,
  nodes: Readonly<Record<string, AnyNode>>,
): Set<number> {
  if (wall.base?.value !== undefined) return new Set([wall.base.value])
  if (wall.supportSlabId === 'ground' || wall.supportOffset)
    return new Set([wallSupportForNodes(wall, nodes).elevation])
  const { slabs } = supportsOfLevel(wall.parentId!, nodes)
  return new Set([
    levelBaseElevationAt(nodes, wall.parentId!, wall.start[0], wall.start[1]),
    ...slabs.flatMap((slab) => [slab.elevation ?? 0.05, liftedManualSlab(nodes, slab).elevation]),
  ])
}

export function wallSupportForNodes(
  wall: WallFollower,
  nodes: Readonly<Record<string, AnyNode>>,
): WallSlabSupport {
  const version = nodeRecordVersion(nodes)
  let supportEntry = supportCache.get(nodes)
  if (!supportEntry || supportEntry.version !== version) {
    supportEntry = { version, map: new Map() }
    supportCache.set(nodes, supportEntry)
  }
  const cached = supportEntry.map
  const previous = cached.get(wall)
  if (previous) return previous
  const level = supportsOfLevel(wall.parentId!, nodes)
  const ground = levelBaseElevationAt(nodes, wall.parentId!, wall.start[0], wall.start[1])
  const result = computeWallSlabSupport(
    wall,
    level.slabs,
    level.walls,
    wall.supportSlabId,
    undefined,
    ground,
    nodes,
  )
  cached.set(wall, result)
  return result
}

export function supportSegmentAt(segment: WallSlabSupportSegment, t: number): number {
  return (
    segment.elevation +
    ((t - segment.start) / (segment.end - segment.start)) *
      ((segment.endElevation ?? segment.elevation) - segment.elevation)
  )
}

export function openingDatumFromSupport(
  wall: WallNode,
  opening: Pick<DoorNode | WindowNode, 'position' | 'width' | 'height'> &
    Partial<
      Pick<
        DoorNode,
        | 'rotation'
        | 'sidelightLeft'
        | 'sidelightRight'
        | 'transomHeight'
        | 'doorType'
        | 'verticalAnchor'
      >
    >,
  support: WallSlabSupport,
): number {
  if (!isFloorAnchoredOpening(opening)) return support.elevation
  const length = getWallCurveLength(wall)
  const size = getDoorOpeningSize({ ...opening, height: opening.height ?? 0 })
  const centerX = opening.position[0] - size.leafOffsetX * openingHostFacing(opening)
  const from = Math.max(0, (centerX - size.width / 2) / length)
  const to = Math.min(1, (centerX + size.width / 2) / length)
  const heights = [...support.faceDatum.a, ...support.faceDatum.b].flatMap((segment) => {
    const start = Math.max(from, segment.start),
      end = Math.min(to, segment.end)
    return end > start ? [supportSegmentAt(segment, start), supportSegmentAt(segment, end)] : []
  })
  return heights.length ? Math.max(...heights) : support.elevation
}

/** The storey over that of its wall on whose floor an opening stands, and that floor over the wall's level. */
export function upperOpeningFloor(
  wall: WallNode,
  opening: Pick<DoorNode | WindowNode, 'position' | 'width' | 'height'> &
    Partial<Pick<DoorNode, 'verticalAnchor'>>,
  nodes: Readonly<Record<string, AnyNode>>,
) {
  if (!isFloorAnchoredOpening(opening)) return undefined
  const sill = opening.position[1] - opening.height / 2
  if (sill <= 0.01) return undefined
  const elevations = getLevelElevations(nodes)
  const base = elevations.get(wall.parentId!)
  if (!base) return undefined
  let nearest = wall.parentId!,
    distance = Math.abs(sill)
  for (const [id, datum] of elevations) {
    if (datum.buildingId !== base.buildingId || datum.baseY <= base.baseY) continue
    const delta = Math.abs(datum.baseY - base.baseY - sill)
    if (delta < distance) {
      nearest = id
      distance = delta
    }
  }
  if (nearest === wall.parentId) return undefined
  const support = wallSupportForNodes(
    { ...wall, parentId: nearest, supportSlabId: undefined },
    nodes,
  )
  const floor =
    elevations.get(nearest)!.baseY - base.baseY + openingDatumFromSupport(wall, opening, support)
  return { levelId: nearest, floor, datum: floor - sill }
}

/** Unclamped floor intent, used by authoring feasibility and legacy migration. */
export function getOpeningFloorTarget(
  wall: WallNode,
  opening: Pick<DoorNode | WindowNode, 'position' | 'width' | 'height'> &
    Partial<
      Pick<
        DoorNode,
        | 'rotation'
        | 'sidelightLeft'
        | 'sidelightRight'
        | 'transomHeight'
        | 'doorType'
        | 'verticalAnchor'
      >
    >,
  nodes: Readonly<Record<string, AnyNode>>,
): number {
  return (
    upperOpeningFloor(wall, opening, nodes)?.datum ??
    openingDatumFromSupport(wall, opening, wallSupportForNodes(wall, nodes))
  )
}

export function openingFitsAtDatum(
  wall: WallNode,
  opening: Pick<DoorNode | WindowNode, 'position' | 'width' | 'height'> &
    Partial<Pick<DoorNode, 'transomHeight' | 'doorType'>>,
  datum: number,
  nodes: Readonly<Record<string, AnyNode>>,
  support = wallSupportForNodes(wall, nodes),
): boolean {
  const top = getWallTopOver(
    wall,
    wall.parentId!,
    nodes,
    support.elevation,
    opening.position[0] - opening.width / 2,
    opening.position[0] + opening.width / 2,
  )
  return (
    datum +
      opening.position[1] -
      opening.height / 2 +
      getDoorOpeningSize({ ...opening, width: 0 }).height <=
    top + 1e-9
  )
}

/**
 * The lowest the wall reaches under the opening's span, level-local, on its centreline or either
 * face: where a face goes down beside a floor sunk under the one the wall stands on (a garage
 * beside the house), lower than that floor.
 */
export function wallBottomUnderOpening(
  wall: WallNode,
  opening: Pick<DoorNode | WindowNode, 'position' | 'width'> &
    Partial<
      Pick<
        DoorNode,
        | 'height'
        | 'rotation'
        | 'sidelightLeft'
        | 'sidelightRight'
        | 'transomHeight'
        | 'doorType'
        | 'verticalAnchor'
      >
    >,
  support: WallSlabSupport,
): number {
  const length = getWallCurveLength(wall)
  if (length < 1e-9) return support.baseElevation
  const size = getDoorOpeningSize({ ...opening, height: opening.height ?? 0 })
  const centerX = opening.position[0] - size.leafOffsetX * openingHostFacing(opening)
  const from = Math.max(0, (centerX - size.width / 2) / length)
  const to = Math.min(1, (centerX + size.width / 2) / length)
  const segments = [...support.baseSegments, ...support.faceBottom.a, ...support.faceBottom.b]
  const heights = segments.flatMap((segment) => {
    const start = Math.max(from, segment.start),
      end = Math.min(to, segment.end)
    return end > start ? [supportSegmentAt(segment, start), supportSegmentAt(segment, end)] : []
  })
  return heights.length ? Math.min(...heights) : support.baseElevation
}

export function getOpeningFloorDatum(
  wall: WallNode,
  opening: Pick<DoorNode | WindowNode, 'position' | 'width' | 'height'> &
    Partial<
      Pick<
        DoorNode,
        | 'rotation'
        | 'sidelightLeft'
        | 'sidelightRight'
        | 'transomHeight'
        | 'doorType'
        | 'verticalAnchor'
      >
    >,
  nodes: Readonly<Record<string, AnyNode>>,
  support = wallSupportForNodes(wall, nodes),
): number {
  const upper = upperOpeningFloor(wall, opening, nodes)
  if (upper) return upper.datum
  const target = openingDatumFromSupport(wall, opening, support)
  if (target === support.elevation) return target
  return openingFitsAtDatum(wall, opening, target, nodes, support) ? target : support.elevation
}

type BoundedWall = {
  wall: WallNode
  minX: number
  maxX: number
  minZ: number
  maxZ: number
}

type BoundedSlab = {
  slab: SlabNode
  poly: { outer: SlabNode['polygon']; holes: SlabNode['holes'] }
  minX: number
  maxX: number
  minZ: number
  maxZ: number
}

type LevelCutPlan = {
  walls: WallNode[]
  wallById: Map<string, WallNode>
  wallBounds: BoundedWall[]
  slabEntries: BoundedSlab[] | null
  miters: WallMiterData | null
}

const cutPlans = new WeakMap<
  Readonly<Record<string, AnyNode>>,
  { version: number | undefined; levels: Map<string, LevelCutPlan> }
>()

// Lazy per-miter footprint rings so callers that already computed `miterData` (wall rebuilds,
// plate surface preparation) only compute footprints for the host wall and nearby candidates.
const miterFootprints = new WeakMap<WallMiterData, Map<string, Ring>>()

function wallFootprintForMiter(
  wall: WallNode,
  miters: WallMiterData,
  cache: Map<string, Ring>,
): Ring {
  let ring = cache.get(wall.id)
  if (!ring) {
    const pts = getWallPlanFootprint(wall, miters)
    ring = new Array<[number, number]>(pts.length)
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i]!
      ring[i] = [p.x, p.y]
    }
    cache.set(wall.id, ring)
  }
  return ring
}

function buildWallBounds(walls: WallNode[]): BoundedWall[] {
  let maxThickness = 0.15
  for (let i = 0; i < walls.length; i++) {
    const t = walls[i]!.thickness ?? 0.15
    if (t > maxThickness) maxThickness = t
  }
  // Miter joints are capped at MITER_LIMIT (10x) half-thickness; pad conservatively so no
  // overlapping neighbour wall can be skipped regardless of justification or curve sagitta.
  const bounds = new Array<BoundedWall>(walls.length)
  for (let i = 0; i < walls.length; i++) {
    const w = walls[i]!
    const pad =
      Math.abs(w.curveOffset ?? 0) + Math.max(w.thickness ?? 0.15, maxThickness) * 11 + 0.1
    const sx = w.start[0]
    const sz = w.start[1]
    const ex = w.end[0]
    const ez = w.end[1]
    bounds[i] = {
      wall: w,
      minX: Math.min(sx, ex) - pad,
      maxX: Math.max(sx, ex) + pad,
      minZ: Math.min(sz, ez) - pad,
      maxZ: Math.max(sz, ez) + pad,
    }
  }
  return bounds
}

export function getOpeningWallCut(
  wall: WallNode,
  opening: DoorNode | WindowNode,
  nodes: Readonly<Record<string, AnyNode>>,
  support = wallSupportForNodes(wall, nodes),
  miterData?: WallMiterData,
) {
  const version = nodeRecordVersion(nodes)
  let recordEntry = cutPlans.get(nodes)
  if (!recordEntry || recordEntry.version !== version) {
    recordEntry = { version, levels: new Map() }
    cutPlans.set(nodes, recordEntry)
  }
  const levelId = wall.parentId!
  let plan = recordEntry.levels.get(levelId)
  if (!plan) {
    const walls = queryWalls(nodes, levelId).filter(isSupportWall)
    const wallById = new Map<string, WallNode>()
    for (let i = 0; i < walls.length; i++) {
      const w = walls[i]!
      wallById.set(w.id, w)
    }
    plan = {
      walls,
      wallById,
      wallBounds: buildWallBounds(walls),
      slabEntries: null,
      miters: null,
    }
    recordEntry.levels.set(levelId, plan)
  }

  let activeMiters = miterData
  if (!activeMiters) {
    if (plan.wallById.get(wall.id) === wall) {
      if (!plan.miters) plan.miters = getCachedLevelMiters(levelId, plan.walls)
      activeMiters = plan.miters
    } else {
      const wallsWithHost = plan.wallById.has(wall.id)
        ? plan.walls.map((w) => (w.id === wall.id ? wall : w))
        : [...plan.walls, wall]
      activeMiters = calculateWallMiters(wallsWithHost)
    }
  }

  let fpCache = miterFootprints.get(activeMiters)
  if (!fpCache) {
    fpCache = new Map()
    miterFootprints.set(activeMiters, fpCache)
  }

  const hostRing = wallFootprintForMiter(wall, activeMiters, fpCache)
  const aperture = openingApertureForBounds(wall, opening, hostRing, (minX, maxX, minZ, maxZ) => {
    const rings: Ring[] = []
    const wallBounds = plan.wallBounds
    for (let i = 0; i < wallBounds.length; i++) {
      const entry = wallBounds[i]!
      if (entry.wall.id === wall.id) continue
      if (entry.maxX < minX || entry.minX > maxX || entry.maxZ < minZ || entry.minZ > maxZ) continue
      rings.push(wallFootprintForMiter(entry.wall, activeMiters, fpCache))
    }
    return rings
  })

  const datum = getOpeningFloorDatum(wall, opening, nodes, support)
  const apertureArea = area(aperture)
  let covered = false
  if (apertureArea > 0) {
    if (plan.slabEntries === null) {
      const slabs = queryNodes(nodes, { type: 'slab', parentId: levelId })
        .filter((node) => hasNativeTrait(node, 'polygon'))
        .filter(isSupportSlab)
      const entries: BoundedSlab[] = []
      for (let i = 0; i < slabs.length; i++) {
        const n = slabs[i]!
        if (n.support === 'open' || n.polygon.length < 3) continue
        let sMinX = Infinity
        let sMaxX = -Infinity
        let sMinZ = Infinity
        let sMaxZ = -Infinity
        for (let j = 0; j < n.polygon.length; j++) {
          const pt = n.polygon[j]!
          if (pt[0] < sMinX) sMinX = pt[0]
          if (pt[0] > sMaxX) sMaxX = pt[0]
          if (pt[1] < sMinZ) sMinZ = pt[1]
          if (pt[1] > sMaxZ) sMaxZ = pt[1]
        }
        entries.push({
          slab: n,
          poly: { outer: n.polygon, holes: n.holes },
          minX: sMinX,
          maxX: sMaxX,
          minZ: sMinZ,
          maxZ: sMaxZ,
        })
      }
      plan.slabEntries = entries
    }
    let aMinX = Infinity
    let aMaxX = -Infinity
    let aMinZ = Infinity
    let aMaxZ = -Infinity
    for (let i = 0; i < aperture.length; i++) {
      const outer = aperture[i]!.outer
      for (let j = 0; j < outer.length; j++) {
        const pt = outer[j]!
        if (pt[0] < aMinX) aMinX = pt[0]
        if (pt[0] > aMaxX) aMaxX = pt[0]
        if (pt[1] < aMinZ) aMinZ = pt[1]
        if (pt[1] > aMaxZ) aMaxZ = pt[1]
      }
    }
    const pad = 1e-3
    const overlapping: BoundedSlab['poly'][] = []
    for (let i = 0; i < plan.slabEntries.length; i++) {
      const entry = plan.slabEntries[i]!
      if (Math.abs(entry.slab.elevation - datum) >= 0.001 - 1e-9) continue
      if (
        entry.maxX + pad < aMinX ||
        entry.minX - pad > aMaxX ||
        entry.maxZ + pad < aMinZ ||
        entry.minZ - pad > aMaxZ
      )
        continue
      overlapping.push(entry.poly)
    }
    const threshold = apertureArea - 0.00001
    if (overlapping.length === 1) {
      covered = area(intersection(aperture, overlapping[0]!)) >= threshold
    } else if (overlapping.length > 1) {
      let sumArea = 0
      for (let i = 0; i < overlapping.length; i++) {
        const partArea = area(intersection(aperture, overlapping[i]!))
        if (partArea >= threshold) {
          covered = true
          break
        }
        sumArea += partArea
      }
      if (!covered && sumArea >= threshold) {
        covered = area(intersection(aperture, union(overlapping))) >= threshold
      }
    }
  }
  const length = getWallCurveLength(wall)
  const size = getDoorOpeningSize({ ...opening, height: opening.height ?? 0 })
  const centerX = opening.position[0] - size.leafOffsetX * openingHostFacing(opening)
  const from = (centerX - size.width / 2) / length,
    to = (centerX + size.width / 2) / length
  const bottoms = [...support.faceBottom.a, ...support.faceBottom.b]
    .filter((s) => s.end > from && s.start < to)
    .map((s) => Math.min(s.elevation, s.endElevation ?? s.elevation))
  // An opening may reach below its floor (a negative sill: a garage door down to the garage floor
  // sunk beside the wall), never below the wall itself. A round one keeps its own bottom: stretched
  // down to the wall's base, its cut would leave the frame.
  const bottom =
    isFloorAnchoredOpening(opening) &&
    (!wall.top || opening.position[1] - opening.height / 2 <= 0.01) &&
    covered &&
    hasFlatOpeningCutoutBottom(opening)
      ? Math.min(support.elevation, ...bottoms)
      : Math.max(
          datum + opening.position[1] - opening.height / 2,
          Math.min(datum, wallBottomUnderOpening(wall, opening, support)),
        )
  return {
    // The floor the doorway exposes: exactly the wall's own footprint.
    aperture,
    // What the wall body loses: the same span, overshooting both faces.
    band: wallOpeningBand(wall, Math.max(0, from), Math.min(1, to)),
    datum,
    bottom,
    top: datum + opening.position[1] - opening.height / 2 + size.height,
    covered,
  }
}

type WallOpening = Pick<DoorNode | WindowNode, 'position' | 'width' | 'height' | 'rotation'> &
  Partial<
    Pick<
      DoorNode,
      'sidelightLeft' | 'sidelightRight' | 'transomHeight' | 'doorType' | 'verticalAnchor'
    >
  > & {
    metadata?: Record<string, unknown>
  }

/**
 * Where an opening stands in its wall's frame, in plan: on the wall body's mid-plane (plus its
 * `position[2]`), on the arc of a curved wall, turned with it; its height is the stored one, before
 * `getOpeningWallPlacement` seats it on its floor. Null where the stored placement is used as is.
 */
export function getOpeningWallPlanPlacement(wall: WallNode, opening: WallOpening) {
  if (opening.metadata?.curvedWindowMaster || getWallCurveLength(wall) < 1e-6) return null
  const frame = getWallCurveFrameAt(wall, opening.position[0] / getWallCurveLength(wall))
  const angle = Math.atan2(wall.end[1] - wall.start[1], wall.end[0] - wall.start[0]),
    cos = Math.cos(angle),
    sin = Math.sin(angle)
  const offset = getWallBodyCenterOffset(wall) + opening.position[2]
  const dx = frame.point.x + frame.normal.x * offset - wall.start[0],
    dz = frame.point.y + frame.normal.y * offset - wall.start[1]
  return {
    position: [dx * cos + dz * sin, opening.position[1], -dx * sin + dz * cos] as [
      number,
      number,
      number,
    ],
    rotation: [
      opening.rotation[0],
      opening.rotation[1] + angle - Math.atan2(frame.tangent.y, frame.tangent.x),
      opening.rotation[2],
    ] as [number, number, number],
  }
}

export function getOpeningWallPlacement(
  wall: WallNode,
  opening: WallOpening,
  nodes: Readonly<Record<string, AnyNode>>,
) {
  const placement = getOpeningWallPlanPlacement(wall, opening)
  if (!placement) return { position: opening.position, rotation: opening.rotation }
  const support = wallSupportForNodes(wall, nodes)
  placement.position[1] =
    opening.position[1] + getOpeningFloorDatum(wall, opening, nodes, support) - support.elevation
  return placement
}
