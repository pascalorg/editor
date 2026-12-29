import { getFloorPlacedFootprints } from '../hooks/spatial-grid/floor-placed-footprints'
import { GROUND_SUPPORT_ID } from '../hooks/spatial-grid/support-host-id'
import { floorConstructionLift } from '../lib/floor-construction-lift'
import { polygonsOverlap } from '../lib/polygon-relations'
import { COAST_LIMITS } from '../lib/terrain-coastal'
import { levelBaseElevationAt, levelLocalToWorldXZ } from '../lib/terrain-support-query'
import { capabilityOf } from '../registry/registry'
import { queryNodes } from '../runtime/node-queries'
import type { AnyNode, AnyNodeId, BuildingNode, SlabNode } from '../schema'
import { isNativeColumn, isNativeSlab, isNativeWall } from '../schema/element-base-kinds'
import {
  distanceToSegment,
  polygonArea,
  polygonBounds,
  type Vec2,
  type Vec3,
} from '../services/plan-geometry'
import { getLevelElevations } from '../services/storey'
import { boxBodies } from '../spatial/usage-field/boxes'
import { itemBodies } from '../spatial/usage-field/items'
import { floorUnder, isHidden, type SupportCache } from '../spatial/usage-field/support'
import type { Prism } from '../spatial/usage-field/types'
import { wallBodies } from '../spatial/usage-field/walls'
import type { SceneNodes } from './types'

/**
 * What stands in water, against the bed under it: each structure as its solid parts in the site
 * frame, the parts that are its feet, and whether each foot meets the bed, something under it, or
 * nothing. A deck over a pier is not under it, so a pier hung from its deck hangs.
 *
 * Fences are left out (their base follows the ground along their length), and so are kinds with no
 * solid to read here (stairs, ramps, roofs).
 */

type Part = {
  z0: number
  z1: number
  outer: Vec2[]
  holes: Vec2[][]
  box: ReturnType<typeof polygonBounds>
}

export type Standing = {
  id: string
  type: AnyNode['type']
  name?: string
  levelId: string
  baseYM: number
  topYM: number
  parts: Part[]
  /** It is drawn down to the ground wherever that is, so it has no base of its own to hang. */
  fillsToGround: boolean
  /** On the storey the ground carries: a storey over it stands on that one. */
  onGroundStorey: boolean
}

/** Names of what belongs on the water with no bed under it, and of what belongs in the air. */
const AFLOAT =
  /\b(boats?|ships?|yachts?|dhows?|ferry|ferries|barges?|vessels?|canoes?|kayaks?|rafts?|buoys?|pontoons?|catamarans?|sailboats?|gondolas?|jet ?skis?|floating|swans?|ducks?)\b/i
const AIRBORNE =
  /\b(birds?|(sea)?gulls?|(aero|air)?planes?|helicopters?|drones?|clouds?|kites?|balloons?)\b/i
const WATER_NAME = /\b(ocean|sea|water|lagoon|bay|gulf|lake|river|waves?)\b/i
const BESIDE_WATER =
  /\b(walls?|fronts?|decks?|docks?|piers?|jetty|jetties|sides?|edges?|beds?|taxis?)\b/i
/** Names of what holds or stands in the bed, however low and broad it is. */
const UPRIGHT =
  /\b(sea ?walls?|quays?|revetments?|breakwaters?|groynes?|bulkheads?|caissons?|piers?|piles?|pilings?|abutments?|footings?|foundations?)\b/i
const DECK = /\b(decks?|decking|boardwalks?|walkways?|slabs?|roofs?)\b/i
const SHEET_THICKNESS_M = 0.3
/** Two solids this close touch. */
const TOUCH_M = 0.1
/** A deck this close over dry ground lands on it. */
const LANDING_M = 0.5
const MAX_FOOT_SAMPLES = 160

const partOf = (z0: number, z1: number, outer: Vec2[], holes: Vec2[][]): Part => ({
  z0,
  z1,
  outer,
  holes,
  box: polygonBounds(outer),
})

/** Every structure of the scene as solids in the site frame, by the bodies the usage checks read. */
export function standingStructures(nodes: SceneNodes): Standing[] {
  const record = nodes as Record<AnyNodeId, AnyNode>
  const elevations = getLevelElevations(record)
  const out: Standing[] = []
  const add = (
    node: AnyNode,
    levelId: string | null,
    prisms: Pick<Prism, 'z0' | 'z1' | 'outer' | 'holes'>[],
    fillsToGround = false,
  ) => {
    const level = levelId ? nodes[levelId] : undefined
    if (level?.type !== 'level' || !prisms.length) return
    const parent = level.parentId ? nodes[level.parentId] : undefined
    const building = parent?.type === 'building' ? (parent as BuildingNode) : null
    const lift = building?.position?.[1] ?? 0
    const place = (ring: readonly (readonly [number, number])[]): Vec2[] =>
      ring.map(([x, z]) => levelLocalToWorldXZ(building, x, z))
    const parts = prisms.map((prism) =>
      partOf(prism.z0 + lift, prism.z1 + lift, place(prism.outer), prism.holes.map(place)),
    )
    const name = node.name ?? (node.type === 'item' ? node.asset.name : undefined)
    out.push({
      id: node.id,
      type: node.type,
      ...(name ? { name } : {}),
      levelId: level.id,
      baseYM: Math.min(...parts.map((part) => part.z0)),
      topYM: Math.max(...parts.map((part) => part.z1)),
      parts,
      fillsToGround,
      onGroundStorey: level.level <= 0,
    })
  }

  for (const { itemId, levelId, prisms } of itemBodies(nodes).items) {
    if (prisms.some((prism) => prism.host)) continue
    add(nodes[itemId]!, levelId, prisms)
  }
  for (const { nodeId, levelId, prisms } of boxBodies(nodes).nodes)
    add(nodes[nodeId]!, levelId, prisms)
  for (const level of queryNodes(nodes, { type: 'level' })) {
    const baseY = elevations.get(level.id)?.baseY ?? 0
    const byWall = new Map<string, Prism[]>()
    // The piece over a door or a window hangs from its own wall.
    for (const prism of wallBodies(nodes, level.id).filter(({ id }) => !id.includes('#above:')))
      byWall.set(prism.nodeId, [
        ...(byWall.get(prism.nodeId) ?? []),
        { ...prism, z0: prism.z0 + baseY, z1: prism.z1 + baseY },
      ])
    for (const [wallId, prisms] of byWall) {
      const wall = nodes[wallId]!
      add(wall, level.id, prisms, isNativeWall(wall) && wall.fillToTerrain === true)
    }
  }
  for (const slab of queryNodes<SlabNode>(nodes, { type: 'slab' })) {
    if (slab.terrainMode === 'draped' || slab.polygon.length < 3 || isHidden(slab, nodes)) continue
    const top = (elevations.get(slab.parentId ?? '')?.baseY ?? 0) + slab.elevation
    add(
      slab,
      slab.parentId,
      [{ z0: top - slab.thickness, z1: top, outer: slab.polygon, holes: slab.holes }],
      !slab.recessed &&
        (slab.plateRole
          ? slab.plateRole === 'base' && slab.foundation?.type === 'solid'
          : slab.fillToTerrain === true),
    )
  }
  return out
}

/** A broad thin solid lying at the water level and named for it: water built as a floor. */
export function isWaterSheet(standing: Standing, waterM: number): boolean {
  return (
    WATER_NAME.test(standing.name ?? '') &&
    !BESIDE_WATER.test(standing.name ?? '') &&
    standing.topYM - standing.baseYM <= SHEET_THICKNESS_M &&
    Math.abs(standing.topYM - waterM) <= SHEET_THICKNESS_M
  )
}

function insideRing([x, z]: Vec2, ring: Vec2[]): boolean {
  let inside = false
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [ax, az] = ring[i]!
    const [bx, bz] = ring[j]!
    if (az > z !== bz > z && x < ((bx - ax) * (z - az)) / (bz - az) + ax) inside = !inside
  }
  return inside
}

const edgeGap = (from: Vec2[], to: Vec2[]): number => {
  let gap = Number.POSITIVE_INFINITY
  for (const at of from)
    for (let i = 0; i < to.length; i++)
      gap = Math.min(gap, distanceToSegment(at, to[i]!, to[(i + 1) % to.length]!))
  return gap
}

/** Whether two solids meet in plan, to `TOUCH_M`. */
function touchInPlan(a: Part, b: Part): boolean {
  if (
    a.box.minX > b.box.maxX + TOUCH_M ||
    b.box.minX > a.box.maxX + TOUCH_M ||
    a.box.minZ > b.box.maxZ + TOUCH_M ||
    b.box.minZ > a.box.maxZ + TOUCH_M
  )
    return false
  const clear = (inner: Part, ring: Part) =>
    ring.holes.some(
      (hole) =>
        inner.outer.every((at) => insideRing(at, hole)) && edgeGap(inner.outer, hole) > TOUCH_M,
    )
  if (clear(a, b) || clear(b, a)) return false
  return (
    polygonsOverlap(a.outer, b.outer) ||
    edgeGap(a.outer, b.outer) <= TOUCH_M ||
    edgeGap(b.outer, a.outer) <= TOUCH_M
  )
}

/** Whether `under` reaches the base of `part` from below it: a pier under a deck, a tower beside a balcony. */
const carries = (under: Part, part: Part): boolean =>
  under.z0 < part.z0 - 0.01 && under.z1 >= part.z0 - TOUCH_M && touchInPlan(under, part)

/** Points under a foot: along its outline, and a grid across it. */
function footSamples(part: Part): Vec2[] {
  const { box, outer, holes } = part
  const perimeter = outer.reduce((sum, at, i) => {
    const next = outer[(i + 1) % outer.length]!
    return sum + Math.hypot(next[0] - at[0], next[1] - at[1])
  }, 0)
  const points: Vec2[] = []
  const along = Math.max(0.5, perimeter / (MAX_FOOT_SAMPLES / 2))
  outer.forEach((from, i) => {
    const to = outer[(i + 1) % outer.length]!
    const steps = Math.max(1, Math.round(Math.hypot(to[0] - from[0], to[1] - from[1]) / along))
    for (let k = 0; k < steps; k++)
      points.push([
        from[0] + ((to[0] - from[0]) * k) / steps,
        from[1] + ((to[1] - from[1]) * k) / steps,
      ])
  })
  const cell = Math.max(0.25, Math.sqrt((box.width * box.depth) / (MAX_FOOT_SAMPLES / 2)))
  for (let x = box.minX + cell / 2; x < box.maxX; x += cell)
    for (let z = box.minZ + cell / 2; z < box.maxZ; z += cell)
      if (insideRing([x, z], outer) && !holes.some((hole) => insideRing([x, z], hole)))
        points.push([x, z])
  return points
}

/** A member that spans from what holds it: a deck, a beam. A wall or a pier reaches the bed instead. */
function spansOver(part: Part, name = ''): boolean {
  if (UPRIGHT.test(name) && !DECK.test(name)) return false
  let perimeter = 0
  part.outer.forEach((at, i) => {
    const next = part.outer[(i + 1) % part.outer.length]!
    perimeter += Math.hypot(next[0] - at[0], next[1] - at[1])
  })
  return part.z1 - part.z0 < (2 * polygonArea(part.outer)) / Math.max(perimeter, 1e-9)
}

export type CoastalStructure = {
  id: string
  type: AnyNode['type']
  name?: string
  levelId: string
  /** The middle of its footprint, site frame. */
  at: Vec2
  baseYM: number
  topYM: number
  /** The lowest ground under the feet that stand in water; under the hanging ones when some hang. */
  seabedYM: number
  /** The most a foot stands over that ground. */
  gapM: number
  /** How far its base stands clear of the water, when it does. */
  overWaterM?: number
  /** `sunken`: a boat, whole under the water; it went down with the ground it was set on. */
  status: 'grounded' | 'carried' | 'afloat' | 'sunken' | 'hanging'
  /** What hangs is a deck: it wants piers under it, not a base of its own in the bed. */
  spans?: true
  /** `COAST_LIMITS.footingEmbedM` into the seabed under it. */
  footingMinYM: number
  lowerByM?: number
  fix?: Record<string, unknown>
}

/**
 * The `update_node` data that puts a base `byM` lower (higher when negative). A column and a slab grow down from a top that
 * stays; anything else moves whole. A node set on a slab, as a pier under a deck of its own level is,
 * is given the ground to stand on. Nothing for a node whose height is its host's to give.
 */
function loweredBase(
  node: AnyNode,
  byM: number,
  nodes: SceneNodes,
  support: SupportCache,
): CoastalStructure['fix'] {
  const parent = node.parentId ? nodes[node.parentId] : undefined
  if (parent?.type !== 'level') return undefined
  const mm = (value: number) => Math.round(value * 1000) / 1000
  if (isNativeSlab(node)) return { thickness: mm(node.thickness + byM) }
  if (isNativeWall(node)) return { fillToTerrain: true }
  if (!('position' in node) || !Array.isArray(node.position)) return undefined
  const [x, y, z] = node.position as Vec3
  const config = capabilityOf(node, 'floorPlaced')
  const [footprint] = config ? getFloorPlacedFootprints(config, node, { nodes }) : []
  if (!footprint || (config?.applies && !config.applies(node))) return undefined
  const [atX = x, , atZ = z] = footprint.position ?? []
  const standsAt = floorUnder(
    node,
    { ...footprint, position: [atX, 0, atZ] },
    nodes,
    parent.id,
    support,
  )
  const groundAt =
    levelBaseElevationAt(nodes as Record<string, AnyNode>, parent.id, x, z) +
    floorConstructionLift(nodes, node)
  const onSlab = Math.abs(standsAt - groundAt) > 1e-6
  // Off the slab it was set on, a pier's top is where it was drawn: over the level's plane.
  const height = isNativeColumn(node) ? node.height + byM - (onSlab ? standsAt : 0) : 0
  return {
    position: [x, mm(y - byM + (onSlab ? standsAt - groundAt : 0)), z],
    ...(onSlab ? { supportSlabId: GROUND_SUPPORT_ID } : {}),
    ...(isNativeColumn(node) && !node.source && height > 0 ? { height: mm(height) } : {}),
  }
}

export type WaterAt = {
  waterM: number
  /** The ground, metres above the datum. */
  ground: (x: number, z: number) => number
  /** Whether the declared water covers this point when the ground there allows it. */
  covers: (x: number, z: number) => boolean
}

/** The structures of the ground storey that stand over water, each against the bed under it. */
export function coastalStructures(
  nodes: SceneNodes,
  all: Standing[],
  { waterM, ground, covers }: WaterAt,
): CoastalStructure[] {
  const L = COAST_LIMITS
  const solids = all.filter(
    (each) => !isWaterSheet(each, waterM) && !AIRBORNE.test(each.name ?? ''),
  )
  const isWet = ([x, z]: Vec2, heightM: number) => heightM <= waterM + L.flushM && covers(x, z)
  const support: SupportCache = new Map()
  const out: CoastalStructure[] = []
  for (const standing of solids) {
    if (!standing.onGroundStorey || standing.fillsToGround) continue
    const { parts, baseYM, topYM } = standing
    const feet = parts.filter(
      (part) =>
        (part.z0 <= waterM + L.footingGapM || part.z0 <= baseYM + 0.25) &&
        !parts.some((other) => other !== part && carries(other, part)),
    )
    let grounded = 0
    let carried = 0
    let gapM = 0
    let bedM = Number.POSITIVE_INFINITY
    let hangingBedM = Number.POSITIVE_INFINITY
    let lowerByM = 0
    let spans = true
    for (const foot of feet) {
      const samples = footSamples(foot).map((at) => ({ at, y: ground(at[0], at[1]) }))
      const wet = samples.filter(({ at, y }) => isWet(at, y))
      if (wet.length < 0.1 * samples.length) continue
      const lowest = Math.min(...wet.map(({ y }) => y))
      bedM = Math.min(bedM, lowest)
      const off = wet.filter(({ y }) => foot.z0 - y > L.footingGapM)
      const lands = samples.some(({ at, y }) =>
        isWet(at, y) ? y >= foot.z0 - L.footingGapM : y >= foot.z0 - LANDING_M,
      )
      if (off.length <= 0.1 * samples.length || (lands && spansOver(foot, standing.name))) {
        grounded++
        continue
      }
      if (solids.some((other) => other !== standing && other.parts.some((p) => carries(p, foot)))) {
        carried++
        continue
      }
      spans &&= spansOver(foot, standing.name)
      gapM = Math.max(gapM, foot.z0 - lowest)
      hangingBedM = Math.min(hangingBedM, lowest)
      lowerByM = Math.max(lowerByM, foot.z0 - lowest + L.footingEmbedM)
    }
    if (bedM === Number.POSITIVE_INFINITY) continue
    const hangs = gapM > 0
    const overWaterM = baseYM - waterM
    const boat = AFLOAT.test(standing.name ?? '')
    const status =
      boat && topYM < waterM
        ? 'sunken'
        : boat && hangs && overWaterM <= L.footingGapM
          ? 'afloat'
          : hangs
            ? 'hanging'
            : carried > grounded
              ? 'carried'
              : 'grounded'
    const seabedYM = hangs ? hangingBedM : bedM
    const box = polygonBounds(parts.flatMap((part) => part.outer))
    const wantsFooting = status === 'hanging' && !spans
    const byM = wantsFooting ? lowerByM : status === 'sunken' ? baseYM - waterM : 0
    const fix = byM ? loweredBase(nodes[standing.id]!, byM, nodes, support) : undefined
    out.push({
      id: standing.id,
      type: standing.type,
      ...(standing.name ? { name: standing.name } : {}),
      levelId: standing.levelId,
      at: [box.centerX, box.centerZ],
      baseYM,
      topYM,
      seabedYM,
      gapM,
      ...(overWaterM > L.footingGapM ? { overWaterM } : {}),
      status,
      footingMinYM: seabedYM - L.footingEmbedM,
      ...(status === 'hanging' && spans ? { spans } : {}),
      ...(wantsFooting ? { lowerByM } : {}),
      ...(fix ? { fix } : {}),
    })
  }
  const rank = { hanging: 0, sunken: 1, afloat: 2, carried: 3, grounded: 4 }
  return out.sort((a, b) => rank[a.status] - rank[b.status] || b.gapM - a.gapM)
}
