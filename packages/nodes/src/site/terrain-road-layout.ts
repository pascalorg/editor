import type { SiteTerrainRoads } from '@pascal-app/core'
import type { RoadCorridor } from './road-corridor'
import {
  computeRoadNormals,
  healRoadNetwork,
  type JunctionNode,
  type LiveRoad,
  lineIntersect,
  MAX_TRIM_M,
  obstacle,
  polylineArc,
  type Road,
  type RoadStation,
  roadSurface,
  type TerrainRoadsOptions,
  touchesPolygon,
} from './terrain-road-network'

export const SW_W = 1.45
export const SW_SKIRT = 0.08

function defaultNormalEstimator(
  sampleHeightM: (x: number, z: number) => number,
): (x: number, z: number) => { x: number; y: number; z: number } {
  const step = 0.75
  return (x: number, z: number) => {
    const nx = sampleHeightM(x - step, z) - sampleHeightM(x + step, z)
    const nz = sampleHeightM(x, z - step) - sampleHeightM(x, z + step)
    const ny = 2.0 * step
    const inv = 1.0 / (Math.hypot(nx, ny, nz) || 1)
    return { x: nx * inv, y: ny * inv, z: nz * inv }
  }
}

export type TerrainRoadLayout = NonNullable<ReturnType<typeof layOutTerrainRoads>>

/** The drawn network: roads healed and trimmed to the junctions they meet at. */
export function layOutTerrainRoads(
  data: SiteTerrainRoads,
  parcelHeightM: (x: number, z: number) => number,
  sampleNormalWorld?: (x: number, z: number) => { x: number; y: number; z: number },
  options: TerrainRoadsOptions = {},
) {
  const rawRoads = Array.isArray(data?.roads) ? data.roads : []
  if (rawRoads.length === 0) return null

  const sampleHeightM = options.apron ? roadSurface(options.apron, parcelHeightM) : parcelHeightM
  const normalFn = sampleNormalWorld ?? defaultNormalEstimator(sampleHeightM)
  const buildings = options.surroundingBuildings ?? []
  const lotPolygon = options.lotPolygon ?? null
  const waterLevelM = options.waterLevelM

  const preRoads: Road[] = []
  for (const road of rawRoads) {
    const pts: Array<[number, number]> = (road.points ?? []).map((p) => [
      Number(p[0]),
      Number(p[1]),
    ])
    if (pts.length < 2) continue
    const kind = road.kind ?? 'street'
    const isUrban = kind === 'street' || kind === 'avenue'
    preRoads.push({
      pts,
      hw: Number(road.widthM || 6.0) * 0.5,
      urban: isUrban,
      bridge: 'isWaterBridge' in road && road.isWaterBridge === true,
      extension: [0, 0],
      sidewalk: isUrban && road.sidewalk !== false,
    })
  }
  if (preRoads.length === 0) return null

  const bldgPolys = buildings
    .filter((b) => b.footprint.length >= 3)
    .map((b) => obstacle(b.footprint))
  const network = healRoadNetwork(preRoads, sampleHeightM, options, bldgPolys)

  const live: LiveRoad[] = []
  for (const r of network) {
    const arc = polylineArc(r.pts)
    const len = arc[r.pts.length - 1] ?? 0
    if (len < 1.2) continue
    live.push({
      ...r,
      arc,
      len,
      dirs: computeRoadNormals(r.pts),
      trim: [0, 0],
      node: [null, null],
      stations: [],
      endWidth: [
        [0, 0],
        [0, 0],
      ],
    })
  }
  if (live.length === 0) return null

  const roadSegs: RoadCorridor[] = live.map((r) => {
    const segs: Array<[number, number, number, number]> = []
    let minX = Number.POSITIVE_INFINITY
    let maxX = Number.NEGATIVE_INFINITY
    let minZ = Number.POSITIVE_INFINITY
    let maxZ = Number.NEGATIVE_INFINITY
    for (let i = 0; i < r.pts.length; i++) {
      const [x, z] = r.pts[i]!
      if (x < minX) minX = x
      if (x > maxX) maxX = x
      if (z < minZ) minZ = z
      if (z > maxZ) maxZ = z
      if (i + 1 < r.pts.length) {
        const nxt = r.pts[i + 1]!
        segs.push([x, z, nxt[0], nxt[1]])
      }
    }
    const m = r.hw + 4.5
    return { hw: r.hw, minX: minX - m, maxX: maxX + m, minZ: minZ - m, maxZ: maxZ + m, segs }
  })

  const nodes: JunctionNode[] = []
  live.forEach((r, ri) => {
    for (const end of [0, 1] as const) {
      const P = end === 0 ? r.pts[0]! : r.pts[r.pts.length - 1]!
      let node = nodes.find((n) => Math.hypot(n.x - P[0], n.z - P[1]) < 0.9)
      if (!node) {
        node = { x: P[0], z: P[1], arms: [], rad: 0 }
        nodes.push(node)
      }
      node.arms.push({
        ri,
        end,
        dx: 0,
        dz: 0,
        ang: 0,
        hw: r.hw,
        sw: 0,
        T: 0,
        st: null,
        road: null,
        cols: [],
        ccwOut: [0, 0],
        cwOut: [0, 0],
      })
      r.node[end] = node
    }
  })
  // Two ribbons meeting at a sharp bend need the same fillet as a T,
  // but no crosswalks. A straight through connection keeps its paint.
  const junctions = nodes.filter(({ arms }) => {
    if (arms.length !== 2) return arms.length >= 3
    const [a, b] = arms.map(({ ri, end }) => {
      const dir = live[ri]!.dirs.at(end ? -1 : 0)!
      const sign = end ? -1 : 1
      return { x: dir.tx * sign, z: dir.tz * sign }
    })
    return a!.x * b!.x + a!.z * b!.z > -0.96
  })

  const stationAt = (r: LiveRoad, s: number): RoadStation => {
    const arc = r.arc
    let k = 0
    while (k + 1 < arc.length - 1 && (arc[k + 1] ?? 0) < s) k++
    const span = Math.max(1e-6, (arc[k + 1] ?? 0) - (arc[k] ?? 0))
    const f = Math.max(0, Math.min(1, (s - (arc[k] ?? 0)) / span))
    const a = r.pts[k]!
    const b = r.pts[k + 1]!
    const da = r.dirs[k]!
    const db = r.dirs[k + 1]!
    let nx = da.nx + (db.nx - da.nx) * f
    let nz = da.nz + (db.nz - da.nz) * f
    const nl = Math.hypot(nx, nz) || 1
    nx /= nl
    nz /= nl
    return {
      cx: a[0] + (b[0] - a[0]) * f,
      cz: a[1] + (b[1] - a[1]) * f,
      nx,
      nz,
      s,
      seg: k,
      yBase: 0,
      cols: [],
    }
  }

  for (const J of junctions) {
    for (const arm of J.arms) {
      const r = live[arm.ri]!
      const probe = stationAt(r, arm.end === 0 ? Math.min(r.len, 5.0) : Math.max(0, r.len - 5.0))
      const dx = probe.cx - J.x
      const dz = probe.cz - J.z
      const dl = Math.hypot(dx, dz) || 1
      arm.dx = dx / dl
      arm.dz = dz / dl
      arm.ang = Math.atan2(arm.dz, arm.dx)
      arm.hw = r.hw
      arm.sw = r.sidewalk ? SW_W + SW_SKIRT : 0.0
      arm.T = 0.0
    }
    J.arms.sort((a, b) => a.ang - b.ang)
    const n = J.arms.length
    for (let k = 0; k < n; k++) {
      const a = J.arms[k]!
      const b = J.arms[(k + 1) % n]!
      const aNx = -a.dz
      const aNz = a.dx
      const bNx = b.dz
      const bNz = -b.dx
      const ha = a.hw + a.sw
      const hb = b.hw + b.sw
      const hit = lineIntersect(
        J.x + aNx * ha,
        J.z + aNz * ha,
        a.dx,
        a.dz,
        J.x + bNx * hb,
        J.z + bNz * hb,
        b.dx,
        b.dz,
      )
      if (hit) {
        if (hit.t > a.T) a.T = hit.t
        if (hit.s > b.T) b.T = hit.s
      }
    }
    let rad = 0
    for (const arm of J.arms) {
      const r = live[arm.ri]!
      arm.T = Math.max(
        Math.min(arm.hw * 0.6, 1.6),
        Math.min(arm.T + 0.35, MAX_TRIM_M, r.len * 0.5 - 0.15),
      )
      arm.T = Math.max(0.05, Math.min(arm.T, r.len * 0.5 - 0.1))
      r.trim[arm.end] = arm.T
      if (arm.T > rad) rad = arm.T
    }
    J.rad = rad
  }

  const hitsBuilding = (x: number, z: number) =>
    bldgPolys.some((box) => touchesPolygon([x, z], [x, z], box, 0.7))

  return { live, roadSegs, junctions, stationAt, hitsBuilding, sampleHeightM, normalFn }
}
