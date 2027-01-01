import type { SiteSurroundingBuilding, SiteTerrainGenOverlay } from '@pascal-app/core'
import { segmentsIntersect } from '@pascal-app/core'
import type { BufferGeometry } from 'three'

export interface TerrainRoadsOptions {
  surroundingBuildings?: ReadonlyArray<SiteSurroundingBuilding> | null
  lotPolygon?: ReadonlyArray<readonly [number, number]> | null
  waterLevelM?: number
  apron?: BufferGeometry | null
  survey?: Pick<SiteTerrainGenOverlay, 'originX' | 'originZ' | 'spanX' | 'spanZ'>
  castShadow?: boolean
  receiveShadow?: boolean
}

export const MAX_TRIM_M = 18.0
export const ROAD_CLEARANCE_M = 0.16

export function pointSegDist(
  px: number,
  pz: number,
  ax: number,
  az: number,
  bx: number,
  bz: number,
): number {
  const dx = bx - ax
  const dz = bz - az
  const len2 = dx * dx + dz * dz
  if (len2 < 1e-8) return Math.hypot(px - ax, pz - az)
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / len2))
  return Math.hypot(px - (ax + t * dx), pz - (az + t * dz))
}

export function pointInPolygon(
  x: number,
  z: number,
  poly: ReadonlyArray<readonly [number, number]>,
): boolean {
  let inside = false
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i]?.[0] ?? 0
    const zi = poly[i]?.[1] ?? 0
    const xj = poly[j]?.[0] ?? 0
    const zj = poly[j]?.[1] ?? 0
    if (zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) {
      inside = !inside
    }
  }
  return inside
}

export function lineIntersect(
  px: number,
  pz: number,
  dx: number,
  dz: number,
  qx: number,
  qz: number,
  ex: number,
  ez: number,
): { t: number; s: number } | null {
  const den = dx * ez - dz * ex
  if (Math.abs(den) < 0.035) return null
  return {
    t: ((qx - px) * ez - (qz - pz) * ex) / den,
    s: ((qx - px) * dz - (qz - pz) * dx) / den,
  }
}

export function polylineArc(pts: ReadonlyArray<readonly [number, number]>): Float32Array {
  const arc = new Float32Array(pts.length)
  for (let i = 1; i < pts.length; i++) {
    const prev = pts[i - 1]!
    const cur = pts[i]!
    arc[i] = (arc[i - 1] ?? 0) + Math.hypot(cur[0] - prev[0], cur[1] - prev[1])
  }
  return arc
}

interface RoadDir {
  tx: number
  tz: number
  nx: number
  nz: number
}

export function computeRoadNormals(pts: ReadonlyArray<readonly [number, number]>): RoadDir[] {
  const n = pts.length
  const raw: RoadDir[] = new Array(n)
  for (let i = 0; i < n; i++) {
    const a = pts[Math.max(0, i - 2)]!
    const b = pts[Math.min(n - 1, i + 2)]!
    const dx = b[0] - a[0]
    const dz = b[1] - a[1]
    const len = Math.hypot(dx, dz) || 1
    const tx = dx / len
    const tz = dz / len
    raw[i] = { tx, tz, nx: -tz, nz: tx }
  }
  return raw
}

export interface RoadStation {
  cx: number
  cz: number
  nx: number
  nz: number
  s: number
  seg: number
  yBase: number
  cols: Array<[number, number, number]>
  mid?: boolean
}

export interface JunctionArm {
  ri: number
  end: 0 | 1
  dx: number
  dz: number
  ang: number
  hw: number
  sw: number
  T: number
  st: RoadStation | null
  road: LiveRoad | null
  cols: Array<[number, number, number]>
  ccwOut: [number, number]
  cwOut: [number, number]
}

export interface JunctionNode {
  x: number
  z: number
  arms: JunctionArm[]
  rad: number
}

export interface LiveRoad extends Road {
  arc: Float32Array
  len: number
  dirs: RoadDir[]
  trim: [number, number]
  node: [JunctionNode | null, JunctionNode | null]
  stations: RoadStation[]
  endWidth: [[number, number], [number, number]]
}

type Point = [number, number]
type Height = (x: number, z: number) => number

export interface Road {
  pts: Point[]
  hw: number
  urban: boolean
  sidewalk: boolean
  bridge: boolean
  extension: [number, number]
}

// The radial apron blends the survey edge into progressively coarser rings.
// Sample its actual triangles, including the seam, instead of extrapolating
// the last field texel or re-evaluating the continuous relief between rings.
export function roadSurface(apron: BufferGeometry, parcel: Height): Height {
  const pos = apron.getAttribute('position')
  const index = apron.index
  if (!index) return parcel
  const cells = new Map<number, number[]>()
  const cell = (x: number) => Math.floor(x / 32)
  for (let i = 0; i < index.count; i += 3) {
    const a = index.getX(i),
      b = index.getX(i + 1),
      c = index.getX(i + 2)
    const x0 = cell(Math.min(pos.getX(a), pos.getX(b), pos.getX(c)))
    const x1 = cell(Math.max(pos.getX(a), pos.getX(b), pos.getX(c)))
    const z0 = cell(Math.min(pos.getZ(a), pos.getZ(b), pos.getZ(c)))
    const z1 = cell(Math.max(pos.getZ(a), pos.getZ(b), pos.getZ(c)))
    for (let x = x0; x <= x1; x++) {
      for (let z = z0; z <= z1; z++) {
        const key = x * 65536 + z
        const bucket = cells.get(key)
        if (bucket) bucket.push(i)
        else cells.set(key, [i])
      }
    }
  }
  return (x, z) => {
    const bucket = cells.get(cell(x) * 65536 + cell(z))
    if (bucket) {
      for (const i of bucket) {
        const a = index.getX(i),
          b = index.getX(i + 1),
          c = index.getX(i + 2)
        const ax = pos.getX(a),
          az = pos.getZ(a)
        const bx = pos.getX(b) - ax,
          bz = pos.getZ(b) - az
        const cx = pos.getX(c) - ax,
          cz = pos.getZ(c) - az
        const det = bx * cz - bz * cx
        if (Math.abs(det) < 1e-8) continue
        const u = ((x - ax) * cz - (z - az) * cx) / det
        if (u < -1e-6 || u > 1.000001) continue
        const v = ((z - az) * bx - (x - ax) * bz) / det
        if (v >= -1e-6 && u + v <= 1.000001)
          return (1 - u - v) * pos.getY(a) + u * pos.getY(b) + v * pos.getY(c)
      }
    }
    return parcel(x, z)
  }
}

export function obstacle(footprint: readonly Point[]) {
  const x = footprint.map((p) => p[0]),
    z = footprint.map((p) => p[1])
  return {
    footprint,
    minX: Math.min(...x),
    maxX: Math.max(...x),
    minZ: Math.min(...z),
    maxZ: Math.max(...z),
  }
}

export function touchesPolygon(
  a: Point,
  b: Point,
  box: ReturnType<typeof obstacle>,
  radius: number,
) {
  const { footprint, minX, maxX, minZ, maxZ } = box
  if (
    Math.max(a[0], b[0]) < minX - radius ||
    Math.min(a[0], b[0]) > maxX + radius ||
    Math.max(a[1], b[1]) < minZ - radius ||
    Math.min(a[1], b[1]) > maxZ + radius
  )
    return false
  if (pointInPolygon(...a, footprint)) return true
  return footprint.some((p, i) => {
    const q = footprint[(i + 1) % footprint.length]!
    return (
      segmentsIntersect(a, b, p, q) ||
      pointSegDist(...p, ...a, ...b) < radius ||
      pointSegDist(...a, ...p, ...q) < radius ||
      pointSegDist(...b, ...p, ...q) < radius
    )
  })
}

// Without an overlay, only infer a cut line when several streets terminate
// on it. A lone driveway is not evidence of a clipped survey.
function surveyExits(roads: Road[], options: TerrainRoadsOptions) {
  const { survey } = options
  const ends = roads.filter((r) => r.urban && !r.bridge).flatMap((r) => [r.pts[0]!, r.pts.at(-1)!])
  const cut = (axis: 0 | 1, high: boolean) => {
    if (survey) {
      const start = axis === 0 ? survey.originX : survey.originZ
      return start + (high ? (axis === 0 ? survey.spanX : survey.spanZ) : 0)
    }
    const coords = ends.map((p) => p[axis])
    const edge = high ? Math.max(...coords) : Math.min(...coords)
    const matches = ends.filter((p) => Math.abs(p[axis] - edge) < 1).map((p) => p[1 - axis]!)
    return Math.max(...matches) - Math.min(...matches) > 25 ? edge : NaN
  }
  const limits = [
    [cut(0, false), cut(0, true)],
    [cut(1, false), cut(1, true)],
  ] as const
  return (p: Point, dx: number, dz: number) => {
    if (!options.apron) return
    const axis = Math.abs(dx) > Math.abs(dz) ? 0 : 1
    const edge = limits[axis][(axis === 0 ? dx : dz) > 0 ? 1 : 0]
    if (Math.abs(p[axis] - edge) < (survey ? 18 : 1)) return axis
  }
}

export function healRoadNetwork(
  roads: Road[],
  sample: Height,
  options: TerrainRoadsOptions,
  buildings: ReturnType<typeof obstacle>[],
) {
  const { waterLevelM } = options
  const exitAxis = surveyExits(roads, options)
  const lot = obstacle(options.lotPolygon?.map(([x, z]): Point => [x, z]) ?? [])
  const dry = (x: number, z: number) =>
    waterLevelM === undefined || sample(x, z) > waterLevelM + 0.8
  const clear = (a: Point, b: Point, hw: number) => {
    if (
      touchesPolygon(a, b, lot, 0) ||
      (hw > 0 && buildings.some((box) => touchesPolygon(a, b, box, hw + 0.6)))
    )
      return false
    const dx = b[0] - a[0],
      dz = b[1] - a[1],
      length = Math.hypot(dx, dz)
    if (!length) return false
    const steps = Math.ceil(length / 2)
    for (let i = 0; i <= steps; i++) {
      const x = a[0] + (dx * i) / steps,
        z = a[1] + (dz * i) / steps
      for (const d of [-hw, 0, hw])
        if (!dry(x - (dz * d) / length, z + (dx * d) / length)) return false
    }
    return true
  }
  const ends = [0, 1] as const
  const touchesRoad = (road: Road, p: Point) =>
    road.pts.some((b, i) => i > 0 && pointSegDist(...p, ...road.pts[i - 1]!, ...b) <= road.hw + 0.9)
  const open = (road: Road, p: Point) =>
    !roads.some((other) => other !== road && touchesRoad(other, p))
  const exits: { p: Point; end: 0 | 1; dx: number; dz: number; axis: 0 | 1 }[] = []
  // A through street can have two free ends and still carry branches in its middle.
  const isolated = new Set(
    roads.filter(
      (r) =>
        open(r, r.pts[0]!) &&
        open(r, r.pts.at(-1)!) &&
        !roads.some(
          (other) =>
            other !== r && (touchesRoad(r, other.pts[0]!) || touchesRoad(r, other.pts.at(-1)!)),
        ),
    ),
  )
  const remove = new Set<Road>()
  for (const road of roads) {
    const { pts, hw } = road
    if (
      !road.urban ||
      road.bridge ||
      Math.hypot(pts[0]![0] - pts.at(-1)![0], pts[0]![1] - pts.at(-1)![1]) < 0.9
    )
      continue
    const length = polylineArc(pts).at(-1)!
    const orphan = isolated.has(road)
    const initial = pts.slice()
    let attached = false
    let boundary = false
    for (const end of ends) {
      const p = pts.at(end ? -1 : 0)!
      if (!open(road, p) || pointInPolygon(...p, lot.footprint)) continue
      const inner = initial.at(
        end ? -Math.min(4, initial.length) : Math.min(3, initial.length - 1),
      )!
      const len = Math.hypot(p[0] - inner[0], p[1] - inner[1])
      if (len < 0.1) continue
      const dx = (p[0] - inner[0]) / len,
        dz = (p[1] - inner[1]) / len
      const axis = exitAxis(p, dx, dz)
      if (axis !== undefined) {
        exits.push({ p, end, dx, dz, axis })
        boundary = true
        continue
      }
      const candidates: { x: number; z: number; d: number; score: number }[] = []
      // Match the projected point on the target, not its nearest stored vertex.
      // Measure lateral reach to the asphalt edge. Longer disconnected
      // blocks can safely span a wider gap to an established street.
      for (const other of roads) {
        if (road === other || other.bridge || !other.urban || remove.has(other)) continue
        const lateral = orphan && (!attached || length >= 55) && !isolated.has(other)
        const reach = lateral ? Math.min(65, Math.max(45, length * 0.8)) + other.hw : 28
        for (let i = 1; i < other.pts.length; i++) {
          const a = other.pts[i - 1]!,
            b = other.pts[i]!
          const vx = b[0] - a[0],
            vz = b[1] - a[1]
          if (vx * vx + vz * vz < 1e-8) continue
          const t = Math.max(
            0,
            Math.min(1, ((p[0] - a[0]) * vx + (p[1] - a[1]) * vz) / (vx * vx + vz * vz)),
          )
          const x = a[0] + vx * t,
            z = a[1] + vz * t
          const d = Math.hypot(x - p[0], z - p[1])
          const dot = ((x - p[0]) * dx + (z - p[1]) * dz) / d
          if (d > reach || dot < (lateral ? -0.46 : 0.72)) continue
          const cross = Math.abs((x - p[0]) * vz - (z - p[1]) * vx) / (d * Math.hypot(vx, vz))
          candidates.push({ x, z, d, score: d * (1 + 0.25 * (1 - dot) + 0.4 * (1 - cross)) })
        }
      }
      candidates.sort((a, b) => a.score - b.score)
      for (const { x, z, d } of candidates) {
        const path: Point[] = []
        const bend = Math.min(1.45 * hw, d * 0.4)
        const steps = Math.ceil(d / 4)
        let prev = p
        for (let k = 1; k <= steps; k++) {
          // Cubic Bézier. Depart along the measured tangent, then relax onto the chord.
          const f = k / steps
          const s = 3 * f * (1 - f) ** 2 * bend
          const t = f * f * (f + 3 * (1 - f) * Math.min(0.6, (hw * 3) / d))
          const q: Point = [p[0] + dx * s + (x - p[0]) * t, p[1] + dz * s + (z - p[1]) * t]
          if (!clear(prev, q, hw)) break
          path.push(q)
          prev = q
        }
        if (path.length !== steps) continue
        if (end) pts.push(...path)
        else pts.unshift(...path.reverse())
        attached = true
        break
      }
    }
    if (
      orphan &&
      !attached &&
      length < 55 &&
      isolated.size < roads.length &&
      !boundary &&
      // Preserve bridges, sparse crossings and approaches even when neither
      // endpoint itself falls inside the parcel or below the water line.
      pts.every((b, i) => i === 0 || clear(pts[i - 1]!, b, 0)) &&
      open(road, pts[0]!) &&
      open(road, pts.at(-1)!)
    )
      remove.add(road)
  }
  const kept = roads.filter((r) => !remove.has(r))
  splitImplicitJunctions(kept)
  // Ease from the measured tangent to the normal of the clipped survey side.
  for (const { p, end, dx, dz, axis } of exits) {
    const target = kept.find((r) => r.pts.at(end ? -1 : 0) === p)
    if (!target || kept.some((r) => r !== target && touchesRoad(r, p))) continue
    const path: Point[] = []
    let prev = p,
      distance = 0
    const reach = target.hw >= 5 ? 500 : 340
    for (let d = 0; d < reach; d += 10) {
      const blend = Math.min(1, (d + 5) / 90)
      const u = dx * (1 - blend) + (axis === 0 ? Math.sign(dx) * blend : 0)
      const v = dz * (1 - blend) + (axis === 1 ? Math.sign(dz) * blend : 0)
      const scale = 10 / Math.hypot(u, v)
      const next: Point = [prev[0] + u * scale, prev[1] + v * scale]
      if (!clear(prev, next, target.hw)) break
      // Thin only the flat, straight part of a tail. Keep the two verge
      // samples around grade changes and every station through a bend.
      const last = path.at(-2)
      if (
        last &&
        d >= 100 &&
        d % 20 === 10 &&
        [-target.hw, 0, target.hw].every((offset) => {
          const ox = axis === 1 ? offset : 0,
            oz = axis === 0 ? offset : 0
          const height = (q: Point) => sample(q[0] + ox, q[1] + oz)
          return Math.abs(height(prev) - (height(last) + height(next)) * 0.5) < 0.035
        })
      )
        path.pop()
      path.push(next)
      distance += 10
      prev = next
    }
    if (distance < 30) continue
    target.extension[end] = distance
    if (end) target.pts.push(...path)
    else target.pts.unshift(...path.reverse())
  }
  return kept
}

function splitImplicitJunctions(roads: Road[]) {
  for (let guard = 0; guard < 96; guard++) {
    let did = false
    outer: for (let a = 0; a < roads.length; a++) {
      for (const end of [0, 1] as const) {
        const ra = roads[a]!
        if (ra.bridge) continue
        const E = end === 0 ? ra.pts[0]! : ra.pts[ra.pts.length - 1]!
        let shared = false
        for (let b = 0; b < roads.length && !shared; b++) {
          for (const e2 of [0, 1] as const) {
            if (b === a && e2 === end) continue
            const rb = roads[b]!
            const P = e2 === 0 ? rb.pts[0]! : rb.pts[rb.pts.length - 1]!
            if (Math.hypot(P[0] - E[0], P[1] - E[1]) < 0.9) {
              shared = true
              break
            }
          }
        }
        if (shared) continue
        for (let b = 0; b < roads.length; b++) {
          if (b === a) continue
          const rb = roads[b]!
          if (rb.bridge) continue
          const arc = polylineArc(rb.pts)
          const total = arc[arc.length - 1] ?? 0
          let best = Number.POSITIVE_INFINITY
          let bestK = -1
          let bq: [number, number] | null = null
          let bs = 0
          for (let k = 0; k < rb.pts.length - 1; k++) {
            const p0 = rb.pts[k]!
            const p1 = rb.pts[k + 1]!
            const ax = p0[0]
            const az = p0[1]
            const dx = p1[0] - ax
            const dz = p1[1] - az
            const len2 = dx * dx + dz * dz
            if (len2 < 1e-8) continue
            const t = Math.max(0, Math.min(1, ((E[0] - ax) * dx + (E[1] - az) * dz) / len2))
            const qx = ax + t * dx
            const qz = az + t * dz
            const d = Math.hypot(E[0] - qx, E[1] - qz)
            if (d < best) {
              best = d
              bestK = k
              bq = [qx, qz]
              bs = (arc[k] ?? 0) + t * Math.sqrt(len2)
            }
          }
          if (bestK < 0 || best > rb.hw + 0.9 || !bq) continue
          if (bs < 2.0 || total - bs < 2.0) {
            const P = bs < 2.0 ? rb.pts[0]! : rb.pts[rb.pts.length - 1]!
            E[0] = P[0]
            E[1] = P[1]
            did = true
            break outer
          }
          const ptsA = rb.pts.slice(0, bestK + 1)
          const ptsB = rb.pts.slice(bestK + 1)
          if (Math.hypot(ptsA.at(-1)![0] - bq[0], ptsA.at(-1)![1] - bq[1]) > 1e-4) ptsA.push(bq)
          if (Math.hypot(ptsB[0]![0] - bq[0], ptsB[0]![1] - bq[1]) > 1e-4) ptsB.unshift([...bq])
          roads[b] = { ...rb, pts: ptsA, extension: [0, 0] }
          roads.push({ ...rb, pts: ptsB, extension: [0, 0] })
          E[0] = bq[0]
          E[1] = bq[1]
          did = true
          break outer
        }
      }
    }
    if (!did) break
  }
}

export function extensionFade(r: LiveRoad, s: number) {
  const [start, end] = r.extension
  if (start > 0 && s < start) return 1 - s / start
  if (end > 0 && r.len - s < end) return 1 - (r.len - s) / end
  return 0
}
