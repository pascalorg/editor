import { queryNodes } from '../runtime/node-queries'
import { nodeRecordVersion } from '../runtime/record-edits'
import type { AnyNode, DoorNode, SlabNode, WallNode, WindowNode } from '../schema'
import { getWallTopOver } from '../services/storey'
import {
  computeWallSlabSupport,
  type WallSlabSupport,
  type WallSlabSupportSegment,
} from '../systems/slab/slab-support'
import { getWallCurveFrameAt, getWallCurveLength } from '../systems/wall/wall-curve'
import { calculateLevelMiters, getWallPlanFootprint } from '../systems/wall/wall-footprint'
import { getWallBodyCenterOffset } from '../systems/wall/wall-frame'
import type { WallMiterData } from '../systems/wall/wall-mitering'
import { getDoorOpeningSize } from './door-opening'
import {
  isFloorAnchoredOpening,
  openingApertureForBounds,
  wallOpeningBand,
} from './floor-opening-footprints'
import { openingHostFacing } from './opening-casing'
import { area, intersection, type Ring, union } from './polygon-boolean'
import { levelBaseElevationAt } from './terrain-support-query'

const supportCache = new WeakMap<
  Readonly<Record<string, AnyNode>>,
  { version: number | undefined; map: Map<WallNode, WallSlabSupport> }
>()
const childrenCache = new WeakMap<
  Readonly<Record<string, AnyNode>>,
  { version: number | undefined; map: Map<string, { walls: WallNode[]; slabs: SlabNode[] }> }
>()

export function wallSupportForNodes(
  wall: WallNode,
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
  let levelsEntry = childrenCache.get(nodes)
  if (!levelsEntry || levelsEntry.version !== version) {
    levelsEntry = { version, map: new Map() }
    childrenCache.set(nodes, levelsEntry)
  }
  const levels = levelsEntry.map
  let level = levels.get(wall.parentId!)
  if (!level) {
    const children = queryNodes(nodes, { type: ['wall', 'slab'], parentId: wall.parentId }).sort(
      (a, b) => a.id.localeCompare(b.id),
    )
    level = {
      walls: children.filter((n): n is WallNode => n.type === 'wall'),
      slabs: children.filter((n): n is SlabNode => n.type === 'slab'),
    }
    levels.set(wall.parentId!, level)
  }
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
      Pick<DoorNode, 'rotation' | 'sidelightLeft' | 'sidelightRight' | 'transomHeight' | 'doorType'>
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

/** Unclamped floor intent, used by authoring feasibility and legacy migration. */
export function getOpeningFloorTarget(
  wall: WallNode,
  opening: Pick<DoorNode | WindowNode, 'position' | 'width' | 'height'> &
    Partial<
      Pick<DoorNode, 'rotation' | 'sidelightLeft' | 'sidelightRight' | 'transomHeight' | 'doorType'>
    >,
  nodes: Readonly<Record<string, AnyNode>>,
): number {
  return openingDatumFromSupport(wall, opening, wallSupportForNodes(wall, nodes))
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
        'height' | 'rotation' | 'sidelightLeft' | 'sidelightRight' | 'transomHeight' | 'doorType'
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
      Pick<DoorNode, 'rotation' | 'sidelightLeft' | 'sidelightRight' | 'transomHeight' | 'doorType'>
    >,
  nodes: Readonly<Record<string, AnyNode>>,
  support = wallSupportForNodes(wall, nodes),
): number {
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

type LevelCutPlan = {
  walls: WallNode[]
  wallById: Map<string, WallNode>
  wallBounds: BoundedWall[]
  slabs: SlabNode[] | null
  miters: WallMiterData | null
  covers: Map<number, ReturnType<typeof union>>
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
      minX: (sx < ex ? sx : ex) - pad,
      maxX: (sx < ex ? ex : sx) + pad,
      minZ: (sz < ez ? sz : ez) - pad,
      maxZ: (sz < ez ? ez : sz) + pad,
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
    const walls = queryNodes(nodes, { type: 'wall', parentId: levelId }) as WallNode[]
    const wallById = new Map<string, WallNode>()
    for (let i = 0; i < walls.length; i++) {
      const w = walls[i]!
      wallById.set(w.id, w)
    }
    plan = {
      walls,
      wallById,
      wallBounds: buildWallBounds(walls),
      slabs: null,
      miters: null,
      covers: new Map(),
    }
    recordEntry.levels.set(levelId, plan)
  }

  let activeMiters = miterData
  if (!activeMiters) {
    if (plan.wallById.get(wall.id) === wall) {
      if (!plan.miters) plan.miters = calculateLevelMiters(plan.walls)
      activeMiters = plan.miters
    } else {
      const wallsWithHost = plan.wallById.has(wall.id)
        ? plan.walls.map((w) => (w.id === wall.id ? wall : w))
        : [...plan.walls, wall]
      activeMiters = calculateLevelMiters(wallsWithHost)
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
  let cover = plan.covers.get(datum)
  if (cover === undefined) {
    if (plan.slabs === null) {
      plan.slabs = queryNodes(nodes, { type: 'slab', parentId: levelId }) as SlabNode[]
    }
    const matchingSlabs: Array<{ outer: SlabNode['polygon']; holes: SlabNode['holes'] }> = []
    for (let i = 0; i < plan.slabs.length; i++) {
      const n = plan.slabs[i]!
      if (n.support !== 'open' && Math.abs(n.elevation - datum) < 0.001 - 1e-9) {
        matchingSlabs.push({ outer: n.polygon, holes: n.holes })
      }
    }
    cover = union(matchingSlabs)
    plan.covers.set(datum, cover)
  }
  const covered =
    area(aperture) > 0 && area(intersection(aperture, cover)) >= area(aperture) - 0.00001
  const length = getWallCurveLength(wall)
  const size = getDoorOpeningSize({ ...opening, height: opening.height ?? 0 })
  const centerX = opening.position[0] - size.leafOffsetX * openingHostFacing(opening)
  const from = (centerX - size.width / 2) / length,
    to = (centerX + size.width / 2) / length
  const bottoms = [...support.faceBottom.a, ...support.faceBottom.b]
    .filter((s) => s.end > from && s.start < to)
    .map((s) => Math.min(s.elevation, s.endElevation ?? s.elevation))
  // An opening may reach below its floor (a negative sill: a garage door down to the garage floor
  // sunk beside the wall), never below the wall itself.
  const bottom =
    isFloorAnchoredOpening(opening) && covered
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
  Partial<Pick<DoorNode, 'sidelightLeft' | 'sidelightRight' | 'transomHeight' | 'doorType'>> & {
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
    opening.position[1] +
    getOpeningFloorDatum(wall, opening, nodes, support) -
    support.elevation
  return placement
}
