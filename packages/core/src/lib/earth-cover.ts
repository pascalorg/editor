import { roofFaceOf } from '../registry/roofs'
import { nodeRecordVersion } from '../runtime/record-edits'
import type { AnyNode, AnyNodeId, BuildingNode, CeilingNode, LevelNode, WallNode } from '../schema'
import {
  isNativeRoof,
  isNativeRoofSegment,
  isNativeSlab,
  isNativeWall,
} from '../schema/element-base-kinds'
import { resolveCeilingHeight } from '../services/level-height'
import {
  CEILING_CLAMP_MARGIN,
  getAuthoredLevelElevations,
  getLevelElevations,
  getWallTopRange,
  type LevelElevation,
} from '../services/storey'
import { computeWallSlabSupport } from '../systems/slab/slab-support'
import { ceilingBuildUpThickness, ceilingCapLift } from './build-up'
import { levelFootprintLoops, siteFrame } from './building-footprint'
import { groundOverPart } from './ground-over-part'
import {
  area,
  containsPoint,
  difference,
  distanceToBoundary,
  type MultiPolygon,
  type Ring,
  union,
} from './polygon-boolean'
import { roofSegmentFrame } from './roof-frame'
import { buildRoofSegmentCoveringTriangles } from './roof-surface-geometry'
import { isSiteFlatwork } from './site-flatwork'
import { heightAt, isTiledGround, type TerrainField } from './terrain-field'

/**
 * Earth over a building: where the terrain passes over what closes a storey from above (its
 * ceiling, its roof), so the ground is a hill the house is in and
 * not a sheet across its rooms. Read by what cuts the ground open over a floor, by what clears the
 * lawn off a house, and by what a storey stands on. Pure.
 */

type Nodes = Record<string, AnyNode>

/** Something of a building the ground can pass over, placed on the site. */
type Solid = {
  /** The highest storey (`level` index) it is over. */
  over: number
  plan: Ring
  holes: Ring[]
  /** World Y of its top. */
  top: (x: number, z: number) => number
  /** How far into it, from its top, the ground may lie and still be hidden by it. */
  grip: number
  /** The floor of a storey: ground over it is in that storey's rooms, and is no cover for any. */
  floor?: true
  /** A ceiling: drawn from below only. */
  ceiling?: true
}

/** Ground this far into a roof's thickness is still over it: the terrain's centimetre steps. */
const MAX_GRIP = 0.05
/** Earth over less than this of a storey (m²) is a corner in a bank, not a house in a hill. */
const MIN_COVER_AREA = 0.25
/** How far past a deck's edge the walls carrying it reach: a ceiling can stop at their inner face. */
const WALL_REACH = 0.35

const NOTHING: MultiPolygon = []

/** A plate laid over the storeys under it with nothing standing on it: a flat roof drawn as a slab. */
function isRoofPlate(nodes: Nodes, level: LevelNode, below: readonly LevelNode[]): boolean {
  const holds = (of: LevelNode, types: readonly string[]) =>
    of.children.some((id) => types.includes(nodes[id]?.type ?? ''))
  return (
    !holds(level, ['wall', 'zone', 'item', 'stair']) &&
    below.some((other) => holds(other, ['wall']))
  )
}

function roofSolids(roof: AnyNode, nodes: Nodes, place: Placement): Solid[] {
  if (!isNativeRoof(roof) || roof.visible === false) return []
  const solids: Solid[] = []
  const cos = Math.cos(roof.rotation ?? 0)
  const sin = Math.sin(roof.rotation ?? 0)
  for (const id of roof.children) {
    const face = nodes[id]
    if (!face || face.visible === false) continue
    if (isNativeRoofSegment(face)) {
      const { localToLevel } = roofSegmentFrame(roof, face)
      for (const { vertices } of buildRoofSegmentCoveringTriangles(roof, face, nodes)) {
        const corners = vertices.map((vertex) => localToLevel(vertex))
        const plan = corners.map(([x, , z]) => place.toSite(x, z)) as Ring
        const height = planeThrough(
          plan,
          corners.map(([, y]) => place.planeY + y),
        )
        if (height) solids.push({ over: place.index, plan, holes: [], top: height, grip: MAX_GRIP })
      }
      continue
    }
    const shape = roofFaceOf(face)
    if (!shape) continue
    const outline = shape.outline(face)
    if (outline.length < 3) continue
    solids.push({
      over: place.index,
      plan: outline.map(([x, z]) =>
        place.toSite(roof.position[0] + x * cos + z * sin, roof.position[2] - x * sin + z * cos),
      ) as Ring,
      holes: [],
      top: (x, z) => {
        const [levelX, levelZ] = place.fromSite(x, z)
        const dx = levelX - roof.position[0]
        const dz = levelZ - roof.position[2]
        return (
          place.planeY +
          roof.position[1] +
          shape.heightAt(face, dx * cos - dz * sin, dx * sin + dz * cos)
        )
      },
      grip: 0,
    })
  }
  return solids
}

/** The plane through a triangle's three heights, or null for one that is edge-on in plan. */
function planeThrough(plan: Ring, heights: number[]): Solid['top'] | null {
  const [[ax, az], [bx, bz], [cx, cz]] = plan as [Ring[number], Ring[number], Ring[number]]
  const [a, b, c] = heights as [number, number, number]
  const det = (bx - ax) * (cz - az) - (cx - ax) * (bz - az)
  if (Math.abs(det) < 1e-6) return null
  const slopeX = ((b - a) * (cz - az) - (c - a) * (bz - az)) / det
  const slopeZ = ((c - a) * (bx - ax) - (b - a) * (cx - ax)) / det
  return (x, z) => a + (x - ax) * slopeX + (z - az) * slopeZ
}

type Placement = {
  index: number
  planeY: number
  toSite: (x: number, z: number) => [number, number]
  fromSite: (x: number, z: number) => [number, number]
}

/** How heights are read: as the building stands, or as it was drawn (nothing the ground moved). */
type Reading = {
  elevations: ReadonlyMap<string, LevelElevation>
  ceiling: (ceiling: CeilingNode, storey: LevelElevation) => { top: number; thickness: number }
}

const standingReading = (nodes: Nodes): Reading => ({
  elevations: getLevelElevations(nodes),
  ceiling: (ceiling) => {
    const thickness = ceilingCapLift(ceiling, nodes)
    return { top: resolveCeilingHeight(ceiling, nodes) + thickness, thickness }
  },
})

/**
 * Heights as drawn. What a storey stands on is asked while its floors take their height from the
 * ground, so the answer cannot be read off those floors.
 */
const drawnReading = (nodes: Nodes): Reading => ({
  elevations: getAuthoredLevelElevations(nodes),
  ceiling: (ceiling, storey) => {
    const thickness = ceiling.buildUp ? ceilingBuildUpThickness(ceiling.buildUp) : 0
    return {
      top: (ceiling.height ?? storey.height - CEILING_CLAMP_MARGIN) + thickness,
      thickness,
    }
  },
})

type Storeys = { building: BuildingNode | null; levels: LevelNode[] }

function storeysOf(nodes: Nodes, levelId: string, reading: Reading): Storeys | null {
  const buildingId = reading.elevations.get(levelId)?.buildingId
  if (buildingId === undefined) return null
  const building = buildingId ? nodes[buildingId] : undefined
  const levels: LevelNode[] = []
  for (const [id, entry] of reading.elevations) {
    const level = nodes[id]
    if (entry.buildingId === buildingId && level?.type === 'level' && level.visible !== false)
      levels.push(level)
  }
  return { building: building?.type === 'building' ? building : null, levels }
}

function placementOf(level: LevelNode, building: BuildingNode | null, reading: Reading): Placement {
  const toSite = siteFrame(building)
  const [originX, originZ] = toSite(0, 0)
  const [axisX, axisZ] = toSite(1, 0)
  const [cos, sin] = [axisX - originX, axisZ - originZ]
  return {
    index: level.level,
    planeY: (building?.position[1] ?? 0) + (reading.elevations.get(level.id)?.baseY ?? 0),
    toSite: (x, z) => {
      const [siteX, siteZ] = toSite(x, z)
      return [siteX, siteZ]
    },
    fromSite: (x, z) => {
      const dx = x - originX
      const dz = z - originZ
      return [dx * cos + dz * sin, -dx * sin + dz * cos]
    },
  }
}

/** What is over the storeys: ceilings, roofs, a roof drawn as a plate, and the floors of storeys. */
function decksOf(nodes: Nodes, { building, levels }: Storeys, reading: Reading): Solid[] {
  const solids: Solid[] = []
  for (const level of levels) {
    const storey = reading.elevations.get(level.id)
    if (!storey) continue
    const place = placementOf(level, building, reading)
    const ring = (points: ReadonlyArray<readonly [number, number]>): Ring =>
      points.map(([x, z]) => place.toSite(x, z))
    const below = levels.filter((other) => other.level < level.level)
    for (const id of level.children) {
      const child = nodes[id]
      if (!child || child.visible === false) continue
      if (child.type === 'ceiling' && child.polygon.length >= 3) {
        const { top, thickness } = reading.ceiling(child, storey)
        solids.push({
          over: level.level,
          plan: ring(child.polygon),
          holes: child.holes.map(ring),
          top: () => place.planeY + top,
          grip: Math.min(MAX_GRIP, thickness),
          ceiling: true,
        })
      } else if (
        isNativeSlab(child) &&
        below.length > 0 &&
        child.recessed !== true &&
        child.polygon.length >= 3 &&
        !isSiteFlatwork(child)
      ) {
        const roofed = isRoofPlate(nodes, level, below)
        solids.push({
          over: roofed ? level.level : level.level - 1,
          plan: ring(child.polygon),
          holes: child.holes.map(ring),
          top: () => place.planeY + child.elevation,
          grip: Math.min(MAX_GRIP, Math.max(child.thickness, 0)),
          ...(roofed ? {} : { floor: true as const }),
        })
      } else if (isNativeRoof(child)) solids.push(...roofSolids(child, nodes, place))
    }
  }
  return solids
}

/** The walls' bands: buried with the deck they carry, or standing out of the hill as a parapet. */
function wallsOf(nodes: Nodes, { building, levels }: Storeys, reading: Reading): Solid[] {
  return levels.flatMap((level) => {
    const children = level.children.flatMap((id) => (nodes[id] ? [nodes[id]] : []))
    const walls = children.filter((node): node is WallNode => isNativeWall(node))
    const slabs = children.flatMap((node) => (isNativeSlab(node) ? [node] : []))
    const planeY = placementOf(level, building, reading).planeY
    // Walls of one height are one solid: the mitres are worked out once for them all.
    const byTop = new Map<number, Set<string>>()
    for (const wall of walls) {
      if (wall.visible === false) continue
      const base = computeWallSlabSupport(
        wall,
        slabs,
        walls,
        wall.supportSlabId,
        undefined,
        0,
        nodes as Record<AnyNodeId, AnyNode>,
      ).elevation
      const top = planeY + getWallTopRange(wall, level.id, nodes, base).low
      byTop.set(top, (byTop.get(top) ?? new Set()).add(wall.id))
    }
    return [...byTop].flatMap(([top, ids]) =>
      levelFootprintLoops(nodes, level, building, ids).map(
        (loop): Solid => ({
          over: level.level,
          plan: loop.map(([x, z]) => [x, z]),
          holes: [],
          top: () => top,
          grip: MAX_GRIP,
        }),
      ),
    )
  })
}

/**
 * The parts of a solid's plan the ground passes over, and the parts it stands out of the ground.
 * `groundOverPart` gives outlines without the islands inside them; read both ways, the outlines
 * nest, and the innermost one round a point is the word on it.
 */
function split(solid: Solid, field: TerrainField): { buried: MultiPolygon; out: MultiPolygon } {
  const read = (sign: 1 | -1) =>
    groundOverPart(
      solid.plan,
      {
        ...field,
        readHeightAt: (x, z) => sign * (heightAt(field, x, z) - solid.top(x, z) + solid.grip),
      },
      0,
    )
  const over = read(1)
  const plan = difference(solid.plan, union(solid.holes))
  if (over.length === 0) return { buried: NOTHING, out: plan }
  const rings = [
    ...over.map((ring) => ({ ring, over: true })),
    ...read(-1).map((ring) => ({ ring, over: false })),
  ]
    .map((entry) => ({ ...entry, size: area(union([entry.ring])) }))
    .sort((a, b) => b.size - a.size)
  let buried = NOTHING
  for (const { ring, over: isOver } of rings)
    buried = isOver ? union([buried, ring]) : difference(buried, ring)
  buried = difference(buried, union(solid.holes))
  return { buried, out: difference(plan, buried) }
}

type Memo<T> = WeakMap<object, { version: number; field: TerrainField; found: Map<string, T> }>

/** Per scene state and field; a plain record can change in place, so nothing is kept for one. */
function memoized<T>(
  memo: Memo<T>,
  nodes: Nodes,
  field: TerrainField,
  key: string,
  work: () => T,
): T {
  const version = nodeRecordVersion(nodes)
  if (version === undefined) return work()
  let entry = memo.get(nodes)
  if (!entry || entry.version !== version || entry.field !== field) {
    entry = { version, field, found: new Map() }
    memo.set(nodes, entry)
  }
  const hit = entry.found.get(key)
  if (hit !== undefined) return hit
  const found = work()
  entry.found.set(key, found)
  return found
}

const coverMemo: Memo<MultiPolygon> = new WeakMap()

/**
 * The part of the site's plan where the ground passes over everything the building has at or over
 * `levelId`: the deck closing that storey is under the ground, and no roof, upper storey or parapet
 * stands out of it there. The terrain is whole over it and the lawn grows on it. Empty for a storey
 * nothing closes from above (a pit, a room without a ceiling), and for every house on the ground.
 */
export function earthOverStorey(
  nodes: Nodes,
  levelId: string,
  field: TerrainField | null,
): MultiPolygon {
  if (!field || !isTiledGround(field)) return NOTHING
  return memoized(coverMemo, nodes, field, levelId, () => {
    const reading = standingReading(nodes)
    const storeys = storeysOf(nodes, levelId, reading)
    const index = storeys?.levels.find((level) => level.id === levelId)?.level
    if (!storeys || index === undefined) return NOTHING
    const parts = decksOf(nodes, storeys, reading)
      .filter((solid) => solid.over >= index)
      .map((solid) => {
        const parts = split(solid, field)
        return solid.floor ? { buried: NOTHING, out: parts.out } : parts
      })
    if (!parts.some(({ buried }) => buried.length > 0)) return NOTHING
    for (const wall of wallsOf(nodes, storeys, reading))
      if (wall.over >= index) parts.push(split(wall, field))
    const cover = difference(
      union(parts.map(({ buried }) => buried)),
      union(parts.map(({ out }) => out)),
    )
    return area(cover) >= MIN_COVER_AREA ? cover : NOTHING
  })
}

const roomMemo: Memo<MultiPolygon> = new WeakMap()

/**
 * Whether a storey with earth over its roof is what stands at a site point: inside it the ground is
 * around and over the rooms, not under them, however high it is there.
 */
export function insideEarthCoveredStorey(
  nodes: Nodes,
  levelId: string,
  [x, z]: readonly [number, number],
  field: TerrainField,
): boolean {
  if (!isTiledGround(field)) return false
  const plan = memoized(roomMemo, nodes, field, levelId, () => {
    const reading = drawnReading(nodes)
    const storeys = storeysOf(nodes, levelId, reading)
    const index = nodes[levelId]
    if (!storeys || index?.type !== 'level') return NOTHING
    const decks = decksOf(nodes, storeys, reading).filter(
      (solid) => solid.over >= index.level && !solid.floor,
    )
    const buried = union(decks.map((solid) => split(solid, field).buried))
    return area(buried) >= MIN_COVER_AREA ? union(decks.map((solid) => solid.plan)) : NOTHING
  })
  if (plan.length === 0) return false
  return containsPoint(plan, [x, z]) || distanceToBoundary(plan, [x, z]) <= WALL_REACH
}

/**
 * The top of all that stands at or over a storey, and the plan it covers: what earth heaped over the
 * building has to clear. `roofed` when a roof lies over all of that plan; under a bare ceiling the
 * room shows from above. `null` when nothing closes the storey from above to carry earth.
 */
export function buildingTopOver(
  nodes: Nodes,
  levelId: string,
): { topM: number; plan: MultiPolygon; roofed: boolean } | null {
  const reading = standingReading(nodes)
  const storeys = storeysOf(nodes, levelId, reading)
  const level = nodes[levelId]
  if (!storeys || level?.type !== 'level') return null
  const above = (solids: Solid[]) => solids.filter((solid) => solid.over >= level.level)
  const decks = above(decksOf(nodes, storeys, reading))
  const closed = decks.filter((solid) => !solid.floor)
  if (closed.length === 0) return null
  const solids = [...decks, ...above(wallsOf(nodes, storeys, reading))]
  const planOf = (of: Solid[]) => union(of.map(({ plan, holes }) => ({ outer: plan, holes })))
  const plan = planOf(closed)
  return {
    topM: Math.max(...solids.flatMap(({ plan, top }) => plan.map(([x, z]) => top(x, z)))),
    plan,
    roofed:
      area(difference(plan, planOf(closed.filter((solid) => !solid.ceiling)))) < MIN_COVER_AREA,
  }
}
