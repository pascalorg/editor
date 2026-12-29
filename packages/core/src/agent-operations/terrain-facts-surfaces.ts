import { rampHeightAt, rampOffsetPoint, rampStations } from '../lib/ramp'
import { rampFacts } from '../lib/ramp-facts'
import { slabTerrainHeightAt } from '../lib/slab-terrain'
import { slopeAt, type TerrainField } from '../lib/terrain-field'
import type { AnyNode, AnyNodeId, RampNode, SlabNode, StairNode } from '../schema'
import { levelPlaneWorldY } from '../services/storey'
import { pointInPolygon as inPolygon } from '../systems/slab/slab-support'
import { stairBaseElevation } from '../systems/stair/stair-base-elevation'
import { resolveStairWalkingSurfaces } from '../systems/stair/stair-clearance'
import {
  frameOf,
  type Ground,
  polygonSamples,
  rangeOf,
  round,
  shoelace,
} from './terrain-facts-reading'
import type {
  DoorGroundFacts,
  Pt,
  RampGroundFacts,
  StepsGroundFacts,
  SurfaceGroundFacts,
} from './terrain-facts-types'
import type { SceneNodes } from './types'

export function surfaceFacts(
  slab: SlabNode,
  field: TerrainField | null,
  ground: Ground,
  nodes: SceneNodes,
): SurfaceGroundFacts | null {
  const record = nodes as Record<AnyNodeId, AnyNode>
  const level = slab.parentId ? nodes[slab.parentId] : undefined
  const building = level?.parentId ? nodes[level.parentId] : undefined
  if (level?.type !== 'level' || building?.type !== 'building') return null
  const frame = frameOf(building)
  const plane = levelPlaneWorldY(record, level.id)
  if (!frame || plane === null || slab.polygon.length < 3) return null
  const gaps: number[] = []
  const slopes: number[] = []
  const along: number[] = []
  const across: number[] = []
  const draped = slab.terrainMode === 'draped'
  const flatwork = (slab.metadata as { flatwork?: unknown } | undefined)?.flatwork
  const kind = typeof flatwork === 'string' ? flatwork : 'surface'
  const travelled = draped && (kind === 'driveway' || kind === 'walk')
  const top = (x: number, z: number) => plane + slabTerrainHeightAt(slab, nodes, x, z)
  /** The nearest side of the outline to a point: how far, and which way it runs. */
  const nearestSide = (x: number, z: number): { distance: number; way: Pt } => {
    let distance = Number.POSITIVE_INFINITY
    let way: Pt = [1, 0]
    for (let i = 0; i < slab.polygon.length; i++) {
      const [ax, az] = slab.polygon[i] as Pt
      const [bx, bz] = slab.polygon[(i + 1) % slab.polygon.length] as Pt
      const dx = bx - ax
      const dz = bz - az
      const lengthSq = dx * dx + dz * dz
      if (lengthSq < 1e-9) continue
      const t = Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / lengthSq))
      const d = Math.hypot(x - ax - dx * t, z - az - dz * t)
      if (d < distance) {
        distance = d
        const length = Math.sqrt(lengthSq)
        way = [dx / length, dz / length]
      }
    }
    return { distance, way }
  }
  const samples = polygonSamples(slab.polygon)
  const sides = travelled ? samples.map(([x, z]) => nearestSide(x, z)) : []
  // The middle of the way: the points farthest from its sides, where a wheel or a foot goes and
  // the lattice does not mix in the batter beside it.
  const middle = Math.max(0.3, 0.75 * Math.max(0, ...sides.map((side) => side.distance)))
  const on = (px: number, pz: number) => inPolygon(px, pz, slab.polygon)
  samples.forEach(([x, z], index) => {
    const at = frame.toSite(x, z)
    gaps.push(top(x, z) - ground(...at))
    slopes.push(draped && field ? Math.tan(slopeAt(field, at[0], at[1])) * 100 : 0)
    const side = sides[index]
    if (!side || side.distance < middle) return
    const { way } = side
    const reach = 1.5
    const ends: [Pt, Pt] = [
      [x - way[0] * reach, z - way[1] * reach],
      [x + way[0] * reach, z + way[1] * reach],
    ]
    if (on(...ends[0]) && on(...ends[1]))
      along.push((Math.abs(top(...ends[1]) - top(...ends[0])) / (2 * reach)) * 100)
    const beside: [Pt, Pt] = [
      [x + way[1] * 0.4, z - way[0] * 0.4],
      [x - way[1] * 0.4, z + way[0] * 0.4],
    ]
    if (on(...beside[0]) && on(...beside[1]))
      across.push((Math.abs(top(...beside[1]) - top(...beside[0])) / 0.8) * 100)
  })
  const stat = (values: number[]) => ({
    max: round(Math.max(...values), 1),
    mean: round(values.reduce((sum, value) => sum + value, 0) / values.length, 1),
  })
  return {
    slabId: slab.id,
    kind,
    mode: draped ? 'draped' : 'flat',
    areaM2: round(shoelace(slab.polygon), 1),
    overGroundM: rangeOf(gaps),
    slopePercent: stat(along.length ? along : slopes),
    ...(along.length && across.length ? { crossFallPercent: stat(across) } : {}),
    steepestGroundPercent: round(Math.max(...slopes), 1),
  }
}

/** Outside flights: a stair that climbs to no storey. */
export function stepsFacts(
  stair: StairNode,
  ground: Ground,
  nodes: SceneNodes,
  doors: DoorGroundFacts[],
): StepsGroundFacts | null {
  const record = nodes as Record<AnyNodeId, AnyNode>
  const level = stair.parentId ? nodes[stair.parentId] : undefined
  const building = level?.parentId ? nodes[level.parentId] : undefined
  if (level?.type !== 'level' || building?.type !== 'building') return null
  const frame = frameOf(building)
  const plane = levelPlaneWorldY(record, level.id)
  if (!frame || plane === null) return null
  const base = stairBaseElevation(stair, nodes as Record<string, AnyNode>, level.id)
  const foot = frame.toSite(stair.position[0], stair.position[2])
  const footM = plane + base
  const rise = stair.totalRise ?? 0
  let upper: Pt | null = null
  try {
    const surfaces = resolveStairWalkingSurfaces(stair, nodes as Record<string, AnyNode>)
    const top = surfaces.reduce<(typeof surfaces)[number] | null>(
      (best, surface) => (!best || surface.top > best.top ? surface : best),
      null,
    )
    if (top) upper = frame.toSite(top.walkingLine[1][0], top.walkingLine[1][2])
  } catch {
    upper = null
  }
  const groundAtFoot = ground(...foot)
  const near = upper
    ? doors
        .map((door) => ({ door, gap: Math.hypot(door.at[0] - upper[0], door.at[1] - upper[1]) }))
        .filter(({ gap }) => gap <= 1.2)
        .sort((p, q) => p.gap - q.gap)[0]?.door
    : undefined
  return {
    stairId: stair.id,
    foot: [round(foot[0]), round(foot[1])],
    footM: round(footM),
    groundAtFootM: round(groundAtFoot),
    footOverGroundM: round(footM - groundAtFoot),
    topM: round(footM + rise),
    ...(near ? { doorId: near.doorId, topOverSillM: round(footM + rise - near.sillM) } : {}),
  }
}

export function rampGroundFacts(
  ramp: RampNode,
  ground: Ground,
  nodes: SceneNodes,
): RampGroundFacts {
  const facts = rampFacts(ramp, nodes)
  const stations = rampStations(ramp)
  const first = stations[0]
  const last = stations[stations.length - 1]
  // A cell diagonal beyond the end clears the ground the ramp itself graded.
  const beyond = 0.5 * Math.SQRT2 + 0.03
  const ends = (
    [
      [first, -1, facts.endpoints.start.heightM],
      [last, 1, facts.endpoints.end.heightM],
    ] as const
  ).flatMap(([station, sign, heightM]) => {
    if (!station) return []
    const at: Pt = [
      station.point[0] + station.tangent[0] * sign * beyond,
      station.point[1] + station.tangent[1] * sign * beyond,
    ]
    const groundBeyondM = ground(...at)
    return [
      {
        at: [round(station.point[0]), round(station.point[1])] as Pt,
        heightM: round(heightM),
        groundBeyondM: round(groundBeyondM),
        overGroundM: round(heightM - groundBeyondM),
      },
    ]
  })
  // The ground 0.15 m beyond each side, at every station: a cut-fill ramp keeps the ground that
  // was there beside its corridor, so a face stands at its edge wherever the two differ.
  let cutMaxM = 0
  let fillMaxM = 0
  let unheldLengthM = 0
  const held = Math.max(ramp.retainingHeight ?? 0, 0.3)
  for (let i = 0; i < stations.length; i++) {
    const station = stations[i] as (typeof stations)[number]
    const next = stations[i + 1] ?? station
    const before = stations[i - 1] ?? station
    const span = (next.distance - before.distance) / 2
    const surface = rampHeightAt(ramp, station.distance)
    for (const side of [1, -1]) {
      const beside = rampOffsetPoint(station, side * (ramp.width / 2 + 0.15))
      const over = ground(beside[0], beside[1]) - surface
      cutMaxM = Math.max(cutMaxM, over)
      fillMaxM = Math.max(fillMaxM, -over)
      if (Math.abs(over) > held) unheldLengthM += span
    }
  }
  return {
    rampId: ramp.id,
    lengthM: round(facts.lengthM),
    maximumSlopePercent: round(facts.maximumSlopePercent, 1),
    statedLimitPercent: facts.maxSlopePercent,
    ends,
    sides: {
      cutMaxM: round(cutMaxM),
      fillMaxM: round(fillMaxM),
      retainingHeightM: ramp.retainingHeight ?? 0,
      unheldLengthM: round(unheldLengthM, 1),
    },
  }
}
