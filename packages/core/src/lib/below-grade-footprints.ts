import { queryNodes } from '../runtime/node-queries'
import type { AnyNode, AnyNodeId, LevelNode, SlabNode } from '../schema'
import { isNativeSlab } from '../schema/element-base-kinds'
import {
  BELOW_GRADE_TOLERANCE,
  getLevelElevations,
  levelLowestFloorWorldY,
  levelPlaneWorldY,
  levelPlateUndersideWorldY,
} from '../services/storey'
import { earthOverStorey } from './earth-cover'
import {
  floorBuriedOnFlatSite,
  type LevelGradeStanding,
  levelGradeStanding,
  slabGradeElevation,
  terrainFieldOverLevel,
} from './grade-standing'
import { groundOverPart } from './ground-over-part'
import {
  area,
  difference,
  distanceToBoundary,
  intersection,
  type MultiPolygon,
  union,
} from './polygon-boolean'
import { type Point2D, unionPolygons } from './polygon-union'
import { isSiteFlatwork } from './site-flatwork'
import { levelLocalToWorldXZ } from './terrain-support-query'

type LevelPlates = {
  buildingId: string | null | undefined
  index: number
  visible: boolean
  standing: LevelGradeStanding
  /** Every floor slab of the level (a recessed one is a pit, not a floor), placed on the site. */
  plates: Point2D[][]
  /**
   * The part of those below grade: the whole plates of a fully buried level; for a floor only
   * partly below grade (a walk-out on a hillside) the part the ground stands over, not its whole
   * plate, the valley side staying closed; nothing at grade.
   */
  buried: Point2D[][]
}

// Identity-keyed memo (`nodes` is an immutable store slice): the standing of every level is worked
// out once per scene state, however many sets the callers ask for (the hole and the ring ask for
// the shown stack, the materials for whether any level is buried at all, the ground for what the
// house covers).
const platesMemo = new WeakMap<object, LevelPlates[]>()

/** The slabs a level lists as its own, in its order, without looking up its other children. */
function levelSlabs(nodes: Record<AnyNodeId, AnyNode>, level: LevelNode): SlabNode[] {
  const slabs = new Map(
    queryNodes(nodes, { type: 'slab', parentId: level.id })
      .filter(isNativeSlab)
      .map((slab) => [slab.id, slab]),
  )
  if (!slabs.size) return []
  return level.children.flatMap((id) => slabs.get(id as SlabNode['id']) ?? [])
}

function levelPlates(nodes: Record<AnyNodeId, AnyNode>): LevelPlates[] {
  const hit = platesMemo.get(nodes)
  if (hit) return hit
  const elevations = getLevelElevations(nodes)
  const levels: LevelPlates[] = []
  for (const level of queryNodes<LevelNode>(nodes, { type: 'level' })) {
    const standing = levelGradeStanding(nodes, level.id)
    const buildingId = elevations.get(level.id)?.buildingId
    const building = buildingId ? nodes[buildingId as AnyNodeId] : undefined
    const placed = building?.type === 'building' ? building : null
    // A partly buried level is cut slab by slab, each over the ground that stands above its own
    // floor: a split level's sunken room is buried by ground the raised part's top is above.
    const plane = standing === 'partly-below-grade' ? levelPlaneWorldY(nodes, level.id) : null
    const field = plane === null ? null : terrainFieldOverLevel(nodes, level)
    const plates: Point2D[][] = []
    const buried: Point2D[][] = []
    for (const slab of levelSlabs(nodes, level)) {
      if (slab.recessed === true || isSiteFlatwork(slab)) continue
      const plate = slab.polygon.map(([x, z]) => levelLocalToWorldXZ(placed, x, z))
      plates.push(plate)
      if (standing === 'at-grade') continue
      const floorY = plane === null ? null : plane + slabGradeElevation(nodes, level, slab)
      if (field && floorY !== null)
        buried.push(...groundOverPart(plate, field, floorY + BELOW_GRADE_TOLERANCE))
      else if (floorY !== null) {
        // A flat site, a level of floors at different heights: a floor is buried or it is not.
        if (floorBuriedOnFlatSite(floorY)) buried.push(plate)
      } else buried.push(plate)
    }
    levels.push({
      buildingId,
      index: level.level,
      visible: level.visible !== false,
      standing,
      plates,
      buried,
    })
  }
  platesMemo.set(nodes, levels)
  return levels
}

/**
 * Where the ground meets the levels below grade, in the site's plan: each such level's floor slabs
 * placed where its building stands and joined into outlines, the levels' together as one set (a
 * deeper level wider than the one over it, or under part of it, gives one outline, not overlapping
 * ones). The 3D view cuts its hole in the ground over them while the ground is veiled. An automatic floor follows the walls' centrelines, so an outline runs half a
 * wall inside the outer faces. A level only partly below grade (a walk-out on a hillside) gives
 * the part of its floor the ground stands over by more than {@link BELOW_GRADE_TOLERANCE}, the
 * edge following the slope; fully buried levels give their whole floor.
 *
 * With `shownLevelId`, only what the level display needs open over that level: the level itself and
 * the levels between it and grade (the ones the display hides above it: `level` index at or over
 * its own, in every building, as the display decides from the index alone), the levels the author
 * has hidden left out. The levels deeper than the one shown stay under the ground. Without it,
 * every level below grade.
 */
export function belowGradeFootprints(
  nodes: Record<AnyNodeId, AnyNode>,
  shownLevelId?: string | null,
): Point2D[][] {
  const shown = shownLevelId ? nodes[shownLevelId as AnyNodeId] : undefined
  const fromIndex = (shown?.type === 'level' ? shown : undefined)?.level ?? Number.NEGATIVE_INFINITY
  const floors: Point2D[][] = []
  for (const level of levelPlates(nodes)) {
    if (level.standing === 'at-grade') continue
    if (level.index < fromIndex || (shown && !level.visible)) continue
    floors.push(...level.buried)
  }
  return unionPolygons(floors)
}

const coveredMemo = new WeakMap<object, Point2D[][]>()

/**
 * The part of the ground that lies over the house itself: what is below grade under the footprint
 * of the levels above it, in the site's plan. The house covers it, so the ground can stand open
 * there whatever level is shown: from outside nothing changes (the storeys are over it), and the
 * stairwells and floor openings of the stacked view, and the walkthrough on a stair, meet the
 * basement and not a sheet of ground across it. A below-grade level reaching out under the garden
 * gives only the part the house stands over; the rest stays closed, no pit in the garden.
 *
 * Per building, a level below grade is covered by the floor slabs of the visible levels over it
 * (`level` index above its own) that are not themselves fully buried: the ones at grade, and the
 * part of a floor only partly below grade that stands out of the hill. A hidden level covers
 * nothing and is covered by nothing. Of a level only partly below grade, only the part the ground
 * stands over is open. A slab's own openings do not count: the stairwell is where the ground
 * should be open.
 *
 * Outlines with an inner outline (a courtyard the house wraps round) are left out: the ground
 * cannot be cut around an island of itself, and closed is the safe side.
 */
export function coveredBelowGradeFootprints(nodes: Record<AnyNodeId, AnyNode>): Point2D[][] {
  const hit = coveredMemo.get(nodes)
  if (hit) return hit
  const levels = levelPlates(nodes)
  const covered: MultiPolygon[] = []
  for (const level of levels) {
    if (level.standing === 'at-grade' || !level.visible || level.buried.length === 0) continue
    if (!level.buildingId) continue
    const over: MultiPolygon[] = []
    for (const upper of levels) {
      if (
        upper === level ||
        upper.buildingId !== level.buildingId ||
        !upper.visible ||
        upper.index <= level.index ||
        upper.standing === 'below-grade' ||
        upper.plates.length === 0
      )
        continue
      const plates = union(upper.plates)
      over.push(upper.standing === 'at-grade' ? plates : difference(plates, union(upper.buried)))
    }
    if (over.length === 0) continue
    covered.push(intersection(union(level.buried), union(over)))
  }
  const rings = union(covered.flat().map((polygon) => [polygon]))
    .filter((polygon) => polygon.holes.length === 0)
    .map((polygon) => polygon.outer)
  coveredMemo.set(nodes, rings)
  return rings
}

/** Ground this little over a floor counts as level with it, not over it: the terrain's centimetre steps. */
const OVER_FLOOR_EPSILON = 0.005
const overFloorsMemo = new WeakMap<object, Point2D[][]>()
const overFloorCutsMemo = new WeakMap<object, TerrainOverFloorCut[]>()

/**
 * One terrain-over-floor cut outline paired with its slab identity and world-space floor elevation.
 * Used to close the exposed vertical earth/rock rim down to the supported floor surface in both
 * the renderer and the first-person collider.
 */
export type TerrainOverFloorCut = {
  slabId: SlabNode['id']
  ring: Point2D[]
  floorY: number
  /**
   * Whether the rim meets the building's own buried roof at a point: the ground goes on over the
   * roof there, so nothing closes the rim down to the floor. Absent when no earth lies over the
   * storey, and every rim is closed.
   */
  meetsRoof?: (x: number, z: number) => boolean
}

/** A rim point this close to the edge of the earth over a roof (m) is on it. */
const ON_COVER_EDGE = 1e-3
/** Width (m) of the ground kept across a cut that would close round the earth over a roof. */
const COVER_BRIDGE_WIDTH = 0.002
/** Pieces of a cut under this (m²) are what subtracting the cover leaves along its edge. */
const MIN_CUT_AREA = 0.01

type OpenFloor = { slabId: SlabNode['id']; floorY: number; rings: Point2D[][]; cover: MultiPolygon }

/**
 * What stays open of the floors the ground stands over once the earth passing over their roof is
 * whole again. The ground cannot be cut round an island of itself (an outline with an inner one is
 * dropped by every reader), so where the cuts would close round that earth a hair of ground joins
 * it to the ground outside.
 */
function cutsUnderCover(floors: readonly OpenFloor[]): TerrainOverFloorCut[] {
  let kept = union(floors.map(({ cover }) => cover))
  if (kept.length === 0)
    return floors.flatMap(({ slabId, floorY, rings }) =>
      rings.map((ring) => ({ slabId, ring, floorY })),
    )
  const openOf = (floor: OpenFloor, bridges: MultiPolygon) =>
    difference(union(floor.rings), union([floor.cover, bridges]))
  const bridges = union(floors.map((floor) => openOf(floor, []))).flatMap(({ outer, holes }) => {
    const past = Math.max(...outer.map(([x]) => x)) + 1
    return holes.map((hole): MultiPolygon[number] => {
      const [x, z] = hole.reduce((east, point) => (point[0] > east[0] ? point : east))
      const half = COVER_BRIDGE_WIDTH / 2
      return {
        outer: [
          [x - half, z - half],
          [past, z - half],
          [past, z + half],
          [x - half, z + half],
        ],
        holes: [],
      }
    })
  })
  kept = union([kept, ...bridges])
  const meetsRoof = (x: number, z: number) => distanceToBoundary(kept, [x, z]) <= ON_COVER_EDGE
  return floors.flatMap((floor) =>
    openOf(floor, bridges)
      .filter((piece) => area([piece]) >= MIN_CUT_AREA)
      .map(({ outer }) => ({ slabId: floor.slabId, ring: outer, floorY: floor.floorY, meetsRoof })),
  )
}

/**
 * Every terrain-over-floor cut ring paired with the slab's world top elevation (`floorY`). Where the
 * ground passes over the storey's roof as well ({@link earthOverStorey}) it is a hill over the house,
 * not a sheet in its rooms, and stays whole. Empty on a site with no terrain.
 */
export function terrainOverFloorCuts(nodes: Record<AnyNodeId, AnyNode>): TerrainOverFloorCut[] {
  const hit = overFloorCutsMemo.get(nodes)
  if (hit) return hit
  const elevations = getLevelElevations(nodes)
  const byBuilding = new Map<string | null, OpenFloor[]>()
  for (const level of queryNodes<LevelNode>(nodes, { type: 'level' })) {
    if (level.visible === false) continue
    const field = terrainFieldOverLevel(nodes, level)
    const plane = field ? levelPlaneWorldY(nodes, level.id) : null
    if (!field || plane === null) continue
    const buildingId = elevations.get(level.id)?.buildingId
    const building = buildingId ? nodes[buildingId as AnyNodeId] : undefined
    const placed = building?.type === 'building' ? building : null
    const floors = byBuilding.get(buildingId ?? null) ?? []
    byBuilding.set(buildingId ?? null, floors)
    for (const slab of levelSlabs(nodes, level)) {
      if (slab.recessed === true || isSiteFlatwork(slab)) continue
      if (slab.visible === false) continue
      const plate = slab.polygon.map(([x, z]) => levelLocalToWorldXZ(placed, x, z))
      const floorY = plane + slab.elevation
      const rings = groundOverPart(plate, field, floorY + OVER_FLOOR_EPSILON).filter(
        (ring) => ring.length >= 3,
      )
      if (rings.length === 0) continue
      const cover = earthOverStorey(nodes, level.id, field)
      floors.push({ slabId: slab.id, floorY, rings, cover })
    }
  }
  const cuts = [...byBuilding.values()].flatMap(cutsUnderCover)
  overFloorCutsMemo.set(nodes, cuts)
  return cuts
}

/**
 * The part of every floor plate the rendered terrain stands over, in the site's plan: each visible
 * level's floor slabs (not a recessed pit, not site flatwork), cut where the ground (the triangle
 * plane the terrain draws) is higher than that slab's own top. Inside a storey's floor the ground
 * is never seen over it: the terrain is cut open there, whatever the level's grade standing. Unlike
 * the below-grade outlines this takes no {@link BELOW_GRADE_TOLERANCE}: a slope interpolated a few
 * centimetres to 0.3 m over a walk-out's floor near where the ground rises is cut too. Rings only,
 * as the cover: an outline with an inner outline is left out. Empty on a site with no terrain.
 */
export function terrainOverFloors(nodes: Record<AnyNodeId, AnyNode>): Point2D[][] {
  const hit = overFloorsMemo.get(nodes)
  if (hit) return hit
  const rings = union(terrainOverFloorCuts(nodes).map((cut) => cut.ring))
    .filter((polygon) => polygon.holes.length === 0)
    .map((polygon) => polygon.outer)
  overFloorsMemo.set(nodes, rings)
  return rings
}

/**
 * World-space rings of intentional floor/shaft openings (explicit `floor-opening` nodes drawn on
 * the floor and non-recessed slab holes) on the shown below-grade level, or on all visible
 * below-grade levels when `shownLevelId` is omitted. Subtracted from the ground pit's dark floor
 * quad so shafts and deep recessed bays (e.g. multi-level pits below a basement) stay open to view.
 */
export function groundPitOpeningRings(
  nodes: Record<AnyNodeId, AnyNode>,
  shownLevelId?: string | null,
): Point2D[][] {
  const elevations = getLevelElevations(nodes)
  const rings: Point2D[][] = []
  for (const level of queryNodes<LevelNode>(nodes, { type: 'level' })) {
    if (level.visible === false) continue
    if (shownLevelId && level.id !== shownLevelId) continue
    if (levelGradeStanding(nodes, level.id) === 'at-grade') continue
    const buildingId = elevations.get(level.id)?.buildingId
    const building = buildingId ? nodes[buildingId as AnyNodeId] : undefined
    const placed = building?.type === 'building' ? building : null
    for (const childId of level.children) {
      const child = nodes[childId as AnyNodeId]
      if (!child || child.visible === false) continue
      if (
        child.type === 'floor-opening' &&
        child.drawnOn !== 'ceiling' &&
        child.polygon.length >= 3
      ) {
        rings.push(child.polygon.map(([x, z]) => levelLocalToWorldXZ(placed, x, z)))
      } else if (isNativeSlab(child) && child.recessed !== true && !isSiteFlatwork(child)) {
        for (const hole of child.holes ?? []) {
          if (hole.length >= 3) {
            rings.push(hole.map(([x, z]) => levelLocalToWorldXZ(placed, x, z)))
          }
        }
      }
    }
  }
  return unionPolygons(rings)
}

/**
 * How deep the pit under the hole goes: the world Y of the top of the lowest floor of the level
 * shown (the sunken room of a split level, not its raised part), the deepest of the levels the hole
 * is cut over (`belowGradeFootprints` with the same id). `null` when no level is shown or it is
 * not below grade.
 */
export function belowGradeFloorY(
  nodes: Record<AnyNodeId, AnyNode>,
  shownLevelId?: string | null,
): number | null {
  if (!shownLevelId || levelGradeStanding(nodes, shownLevelId) === 'at-grade') return null
  return levelLowestFloorWorldY(nodes, shownLevelId)
}

/** How far under the top of the floor plate the pit hangs its own floor: the default plate's thickness. */
export const GROUND_PIT_FLOOR_DROP = 0.05
/**
 * How far the pit's floor keeps from the plane of the plate's underside: two faces on one plane
 * flicker. 2 cm is what a 24-bit
 * depth buffer with the viewer's 0.3 m near plane tells apart out to about 300 m, further than
 * the hole is ever looked into from.
 */
export const GROUND_PIT_PLATE_CLEARANCE = 0.02

/**
 * The world Y the pit under the hole draws its dark floor at, over the level shown: under the top
 * of its lowest floor (`belowGradeFloorY`) by {@link GROUND_PIT_FLOOR_DROP}, which for the default
 * plate is exactly its underside, where the footing and the walls on it stop. When that lands
 * within {@link GROUND_PIT_PLATE_CLEARANCE} of the underside (the default plate, a thinner one, a
 * plate whose top is the level plane) the floor lies that far under it instead; anywhere else it
 * keeps to its place. `null` when `belowGradeFloorY` is.
 */
export function groundPitFloorY(
  nodes: Record<AnyNodeId, AnyNode>,
  shownLevelId?: string | null,
): number | null {
  const floorY = belowGradeFloorY(nodes, shownLevelId)
  const underside = shownLevelId ? levelPlateUndersideWorldY(nodes, shownLevelId) : null
  if (floorY === null || underside === null) return null
  const hung = floorY - GROUND_PIT_FLOOR_DROP
  return Math.abs(hung - underside) < GROUND_PIT_PLATE_CLEARANCE
    ? underside - GROUND_PIT_PLATE_CLEARANCE
    : hung
}
