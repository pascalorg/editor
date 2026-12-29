import {
  type SiteSurroundingBuilding,
  type SiteTerrainGenOverlay,
  type SiteTerrainRoads,
  segmentsIntersect,
} from '@pascal-app/core'
import { BufferGeometry, DoubleSide, Float32BufferAttribute, Group, MathUtils, Mesh } from 'three'
import {
  abs,
  attribute,
  clamp,
  color,
  Fn,
  float,
  fract,
  If,
  max,
  min,
  mix,
  mx_fractal_noise_float,
  mx_noise_float,
  normalWorld,
  positionView,
  positionWorld,
  smoothstep,
  transformNormalToView,
  uv,
  vec2,
  vec3,
} from 'three/tsl'
import { MeshStandardNodeMaterial } from 'three/webgpu'
import type { RoadCorridor } from './road-corridor'

const SW_W = 1.45
const SW_SKIRT = 0.08
const MAX_TRIM_M = 18.0
const ROAD_CLEARANCE_M = 0.16

export interface TerrainRoadsOptions {
  surroundingBuildings?: ReadonlyArray<SiteSurroundingBuilding> | null
  lotPolygon?: ReadonlyArray<readonly [number, number]> | null
  waterLevelM?: number
  apron?: BufferGeometry | null
  survey?: Pick<SiteTerrainGenOverlay, 'originX' | 'originZ' | 'spanX' | 'spanZ'>
  castShadow?: boolean
  receiveShadow?: boolean
}

export interface BuiltTerrainRoads {
  group: Group
  roadCorridors: readonly RoadCorridor[]
  streetCount: number
  intersectionCount: number
  dispose: () => void
}

function pointSegDist(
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

function pointInPolygon(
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

function lineIntersect(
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

function polylineArc(pts: ReadonlyArray<readonly [number, number]>): Float32Array {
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

function computeRoadNormals(pts: ReadonlyArray<readonly [number, number]>): RoadDir[] {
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

interface RoadStation {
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

interface JunctionArm {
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

interface JunctionNode {
  x: number
  z: number
  arms: JunctionArm[]
  rad: number
}

interface LiveRoad extends Road {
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

interface Road {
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
function roadSurface(apron: BufferGeometry, parcel: Height): Height {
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

function obstacle(footprint: readonly Point[]) {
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

function touchesPolygon(a: Point, b: Point, box: ReturnType<typeof obstacle>, radius: number) {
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

function healRoadNetwork(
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

function createRoadAsphaltMaterial(hasExtensions: boolean): MeshStandardNodeMaterial {
  const mat = new MeshStandardNodeMaterial({
    roughness: 0.78,
    metalness: 0.04,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1,
  })
  mat.name = 'terrain-procedural-roads-asphalt'

  const uvCoord = uv()
  const aRoadMeta = attribute('aRoadMeta', 'vec4') // [roadLenM, halfW, isIntersection, isUrban]
  const aCrossZone = attribute('aCrossZone', 'vec4') // [zebraAtStart, zebraAtEnd, paintClearStartM, paintClearEndM]

  const crossU = uvCoord.x
  const arcS = uvCoord.y
  const roadLen = aRoadMeta.x
  const halfW = aRoadMeta.y
  const isInter = aRoadMeta.z
  const isUrban = aRoadMeta.w
  const zebraStart = aCrossZone.x
  const zebraEnd = aCrossZone.y
  const clearStart = aCrossZone.z
  const clearEnd = aCrossZone.w

  const fade = attribute('aExtensionFade', 'float')
  const fineGrain = mx_noise_float(positionWorld.xz.mul(16.0)).mul(0.5).add(0.5)
  const macroPatch = mx_fractal_noise_float(positionWorld.xz.mul(0.38), 2, 2.0, 0.5)
    .mul(0.5)
    .add(0.5)

  const trackFade = smoothstep(3.2, 5.2, halfW.mul(2.0)).mul(0.45)
  const tireTrackL = smoothstep(0.14, 0.02, abs(crossU.sub(0.3)))
  const tireTrackR = smoothstep(0.14, 0.02, abs(crossU.sub(0.7)))
  const asphaltShade = float(0.78)
    .add(fineGrain.mul(0.16))
    .add(macroPatch.mul(0.14))
    .sub(tireTrackL.add(tireTrackR).mul(0.1).mul(trackFade).mul(float(1.0).sub(isInter)))
  const urbanCol = mix(color('#363b42'), color('#484d55'), fineGrain.mul(0.65).add(0.18)).mul(
    asphaltShade,
  )
  const ruralCol = mix(
    color('#9b8a6b'),
    color('#c1af8c'),
    fineGrain.mul(0.55).add(macroPatch.mul(0.45)),
  )

  let surfaceCol = mix(ruralCol, urbanCol, isUrban)

  const notInter = float(1.0).sub(isInter)
  const distFromStart = arcS
  const distFromEnd = roadLen.sub(arcS)

  const inCrossStart = zebraStart
    .mul(smoothstep(0.55, 0.85, distFromStart))
    .mul(smoothstep(3.45, 3.15, distFromStart))
  const inCrossEnd = zebraEnd
    .mul(smoothstep(0.55, 0.85, distFromEnd))
    .mul(smoothstep(3.45, 3.15, distFromEnd))
  const inCrosswalkZone = max(inCrossStart, inCrossEnd)

  const clearZone = smoothstep(clearStart, clearStart.add(0.6), distFromStart)
    .mul(smoothstep(clearEnd, clearEnd.add(0.6), distFromEnd))
    .mul(float(1.0).sub(inCrosswalkZone))

  const zebraAcross = smoothstep(
    0.22,
    0.28,
    fract(crossU.sub(0.5).mul(halfW.mul(2.15)).add(0.5)),
  ).mul(smoothstep(0.78, 0.72, fract(crossU.sub(0.5).mul(halfW.mul(2.15)).add(0.5))))
  const zebraSpan = smoothstep(0.08, 0.12, crossU).mul(smoothstep(0.92, 0.88, crossU))
  const zebraMask = inCrosswalkZone.mul(zebraAcross).mul(zebraSpan)

  const edgeLineW = float(0.2).div(halfW.mul(2.0).max(2.0))
  const leftEdge = smoothstep(edgeLineW, edgeLineW.mul(0.22), abs(crossU.sub(0.055)))
  const rightEdge = smoothstep(edgeLineW, edgeLineW.mul(0.22), abs(crossU.sub(0.945)))
  const edgeMask = max(leftEdge, rightEdge).mul(clearZone)

  const centerLineW = float(0.18).div(halfW.mul(2.0).max(2.0))
  const centerAcross = smoothstep(
    centerLineW.mul(1.25),
    centerLineW.mul(0.32),
    abs(crossU.sub(0.5)),
  )
  const dashPhase = fract(arcS.div(6.0))
  const dashAlong = smoothstep(0.03, 0.07, dashPhase).mul(smoothstep(0.46, 0.42, dashPhase))
  const centerMask = centerAcross.mul(dashAlong).mul(clearZone)

  const paintMask = clamp(max(zebraMask, max(edgeMask.mul(0.9), centerMask)), 0.0, 1.0)
    .mul(isUrban)
    .mul(notInter)
    .mul(float(1).sub(smoothstep(0.04, 0.47, fade)))
  const paintCol = color('#f1ede3').mul(mix(float(0.92), float(1.04), fineGrain))

  surfaceCol = mix(surfaceCol, paintCol, paintMask.mul(0.92))
  mat.colorNode = mix(surfaceCol, color('#b6ac98'), smoothstep(0.01, 0.86, fade))
  if (hasExtensions) {
    mat.transparent = true
    mat.opacityNode = float(1).sub(smoothstep(0.52, 1, fade))
  }

  const trackPolish = tireTrackL.add(tireTrackR).mul(notInter).mul(isUrban).mul(trackFade)
  const asphaltRough = float(0.86).sub(trackPolish.mul(0.11)).add(fineGrain.sub(0.5).mul(0.1))
  mat.roughnessNode = clamp(
    mix(mix(float(0.92), asphaltRough, isUrban), float(0.58), paintMask),
    0.3,
    1.0,
  )

  // The six grain samples are invisible past the existing 80 m bump fade.
  const slope = Fn(() => {
    const value = vec2(0).toVar()
    const depth = positionView.z.negate()
    If(depth.lessThan(80), () => {
      const p = positionWorld.xz
      const eps = 0.035
      const grain = (q: typeof p) =>
        mx_noise_float(q.mul(6))
          .mul(0.62)
          .add(mx_noise_float(q.mul(14)).mul(0.38))
      const h = grain(p)
      value.assign(
        vec2(grain(p.add(vec2(eps, 0))).sub(h), grain(p.add(vec2(0, eps))).sub(h))
          .mul(0.011 / eps)
          .mul(smoothstep(12, 80, depth).oneMinus())
          .mul(float(1).sub(paintMask.mul(0.6))),
      )
    })
    return value
  })()
  mat.normalNode = transformNormalToView(
    normalWorld.add(vec3(slope.x.negate(), 0.0, slope.y.negate())).normalize(),
  )
  return mat
}

function createSidewalkMaterial(): MeshStandardNodeMaterial {
  const mat = new MeshStandardNodeMaterial({
    roughness: 0.78,
    metalness: 0.02,
    side: DoubleSide,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1,
  })
  mat.name = 'terrain-procedural-roads-sidewalks'

  const uvCoord = uv()
  const fineNoise = mx_noise_float(positionWorld.xz.mul(11.0)).mul(0.5).add(0.5)
  const slabNoise = mx_noise_float(positionWorld.xz.mul(1.3)).mul(0.5).add(0.5)
  const jointPhase = fract(uvCoord.y.mul(0.45))
  const wrapMin = min(clamp(jointPhase, 0.0, 1.0), float(1.0).sub(clamp(jointPhase, 0.0, 1.0)))
  const slabJoint = smoothstep(0.035, 0.008, wrapMin)

  const curbBand = smoothstep(0.32, 0.2, uvCoord.x)
  const pavementCol = mix(
    color('#c6c1b4'),
    color('#d5d0c3'),
    fineNoise.mul(0.55).add(slabNoise.mul(0.3)),
  )
  const curbCol = mix(color('#d8d4c8'), color('#e2ded3'), fineNoise.mul(0.5))

  let col = mix(pavementCol, curbCol, curbBand)
  col = mix(col, col.mul(0.76), slabJoint.mul(float(1.0).sub(curbBand)).mul(0.75))
  mat.colorNode = col
  return mat
}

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

function asphaltGap(
  roadSegs: ReadonlyArray<RoadCorridor>,
  px: number,
  pz: number,
  selfIdx = -1,
  selfSeg = -1,
  pad = 0,
): number {
  let best = Number.POSITIVE_INFINITY
  for (let ri = 0; ri < roadSegs.length; ri++) {
    const rs = roadSegs[ri]!
    if (px < rs.minX - pad || px > rs.maxX + pad || pz < rs.minZ - pad || pz > rs.maxZ + pad)
      continue
    const segs = rs.segs
    for (let k = 0; k < segs.length; k++) {
      if (ri === selfIdx && Math.abs(k - selfSeg) <= 3) continue
      const s = segs[k]!
      const d = pointSegDist(px, pz, s[0], s[1], s[2], s[3]) - rs.hw
      if (d < best) best = d
    }
  }
  return best
}

function extensionFade(r: LiveRoad, s: number) {
  const [start, end] = r.extension
  if (start > 0 && s < start) return 1 - s / start
  if (end > 0 && r.len - s < end) return 1 - (r.len - s) / end
  return 0
}

export function buildTerrainRoads(
  data: SiteTerrainRoads,
  parcelHeightM: (x: number, z: number) => number,
  sampleNormalWorld?: (x: number, z: number) => { x: number; y: number; z: number },
  options: TerrainRoadsOptions = {},
): BuiltTerrainRoads | null {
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

  // ---------- DC 1: crowned asphalt ribbons + junction aprons ----------
  const rPos: number[] = []
  const rNrm: number[] = []
  const rUv: number[] = []
  const rMeta: number[] = []
  const rFade: number[] = []
  const rCross: number[] = []
  const rIdx: number[] = []
  let rVertBase = 0

  const pushRoadVert = (
    x: number,
    y: number,
    z: number,
    nx: number,
    ny: number,
    nz: number,
    u: number,
    v: number,
    lenM: number,
    hw: number,
    isInter: number,
    isUrb: number,
    cz0: number,
    cz1: number,
    cz2: number,
    cz3: number,
    fade = 0,
  ) => {
    rFade.push(fade)
    rPos.push(x, y, z)
    rNrm.push(nx, ny, nz)
    rUv.push(u, v)
    rMeta.push(lenM, hw, isInter, isUrb)
    rCross.push(cz0, cz1, cz2, cz3)
    return rVertBase++
  }

  const pushTriUp = (a: number, b: number, c: number) => {
    const ax = rPos[a * 3]!
    const az = rPos[a * 3 + 2]!
    const cross =
      (rPos[b * 3 + 2]! - az) * (rPos[c * 3]! - ax) - (rPos[b * 3]! - ax) * (rPos[c * 3 + 2]! - az)
    if (cross >= 0) rIdx.push(a, b, c)
    else rIdx.push(a, c, b)
  }

  const uCols = [0.0, 0.0, 0.25, 0.5, 0.75, 1.0, 1.0]
  for (let ri = 0; ri < live.length; ri++) {
    const r = live[ri]!
    const hw = r.hw
    const isUrban = r.urban ? 1.0 : 0.0
    const s0 = r.trim[0]
    const s1 = r.len - r.trim[1]
    const ribbonLen = Math.max(0.05, s1 - s0)
    const stations: RoadStation[] = [stationAt(r, s0)]
    for (let i = 0; i < r.pts.length; i++) {
      const aS = r.arc[i] ?? 0
      if (aS > s0 + 0.45 && aS < s1 - 0.45) {
        const d = r.dirs[i]!
        stations.push({
          cx: r.pts[i]![0],
          cz: r.pts[i]![1],
          nx: d.nx,
          nz: d.nz,
          s: aS,
          seg: Math.min(i, r.pts.length - 2),
          yBase: 0,
          cols: [],
        })
      }
    }
    stations.push(stationAt(r, s1))
    r.stations = stations

    const startJ = Boolean(r.node[0] && r.node[0].arms.length >= 3)
    const endJ = Boolean(r.node[1] && r.node[1].arms.length >= 3)
    const zebra0 = startJ && r.urban && ribbonLen > 11.0 ? 1.0 : 0.0
    const zebra1 = endJ && r.urban && ribbonLen > 11.0 ? 1.0 : 0.0
    const clear0 = startJ ? 4.0 : 0.0
    const clear1 = endJ ? 4.0 : 0.0
    const crownLift = r.urban
      ? [-0.42, 0.025, 0.075, 0.105, 0.075, 0.025, -0.42]
      : [-0.36, 0.02, 0.055, 0.078, 0.055, 0.02, -0.36]

    const firstVert = rVertBase
    for (let i = 0; i < stations.length; i++) {
      const st = stations[i]!
      const { cx, cz, nx, nz } = st
      const lx = cx - nx * hw
      const lz = cz - nz * hw
      const rx = cx + nx * hw
      const rz = cz + nz * hw
      const yBase =
        Math.max(
          sampleHeightM(cx, cz),
          sampleHeightM(lx, lz),
          sampleHeightM(rx, rz),
          sampleHeightM(0.5 * (cx + lx), 0.5 * (cz + lz)),
          sampleHeightM(0.5 * (cx + rx), 0.5 * (cz + rz)),
        ) + ROAD_CLEARANCE_M
      st.yBase = yBase
      st.cols = []
      const wn = normalFn(cx, cz)
      const fade = extensionFade(r, st.s)
      for (let c = 0; c < 7; c++) {
        const u = uCols[c]!
        const off = (u - 0.5) * 2.0 * hw
        const wx = cx + nx * off
        const wz = cz + nz * off
        const wY = sampleHeightM(wx, wz)
        const y =
          c === 0 || c === 6
            ? wY + crownLift[c]!
            : MathUtils.lerp(yBase, wY + ROAD_CLEARANCE_M, Math.min(1, fade * 10)) + crownLift[c]!
        pushRoadVert(
          wx,
          y,
          wz,
          wn.x,
          wn.y,
          wn.z,
          u,
          st.s - s0,
          ribbonLen,
          hw,
          0.0,
          isUrban,
          zebra0,
          zebra1,
          clear0,
          clear1,
          fade,
        )
        if (c >= 1 && c <= 5) st.cols.push([wx, y, wz])
      }
    }
    const cols = 7
    for (let i = 0; i < stations.length - 1; i++) {
      const aRow = firstVert + i * cols
      const bRow = aRow + cols
      for (let c = 0; c < cols - 1; c++) {
        rIdx.push(aRow + c, aRow + c + 1, bRow + c + 1, aRow + c, bRow + c + 1, bRow + c)
      }
    }
    for (const end of [0, 1] as const) {
      if (r.node[end] && r.node[end]!.arms.length >= 2) continue
      if (r.extension[end]) continue
      const st = end === 0 ? stations[0]! : stations[stations.length - 1]!
      const row = firstVert + (end === 0 ? 0 : (stations.length - 1) * cols)
      const wn = normalFn(st.cx, st.cz)
      // Close genuine cul-de-sacs with an unpainted half-disc and a buried rim.
      const sign = end ? 1 : -1
      let previous = row + 1,
        skirt = row
      for (let k = 1; k <= 12; k++) {
        const angle = (k * Math.PI) / 12
        const across = -hw * Math.cos(angle)
        const along = sign * hw * Math.sin(angle)
        const x = st.cx + st.nx * across + st.nz * along
        const z = st.cz + st.nz * across - st.nx * along
        const ground = sampleHeightM(x, z)
        const vertex = (y: number) =>
          pushRoadVert(x, y, z, wn.x, wn.y, wn.z, 0.5, 0, hw, hw, 1, isUrban, 0, 0, 0, 0)
        const top =
          k === 12 ? row + 5 : vertex(Math.max(st.yBase, ground + ROAD_CLEARANCE_M) + crownLift[1]!)
        const bottom = k === 12 ? row + 6 : vertex(ground - 0.42)
        pushTriUp(row + 3, previous, top)
        rIdx.push(
          previous,
          skirt,
          bottom,
          previous,
          bottom,
          top,
          previous,
          bottom,
          skirt,
          previous,
          top,
          bottom,
        )
        previous = top
        skirt = bottom
      }
    }
  }

  const cornerJobs: Array<{
    J: JunctionNode
    a: JunctionArm
    b: JunctionArm
    fil: Array<{ x: number; z: number; yRoad: number }>
  }> = []

  for (const J of junctions) {
    const n = J.arms.length
    for (const arm of J.arms) {
      const r = live[arm.ri]!
      const st = arm.end === 0 ? r.stations[0]! : r.stations[r.stations.length - 1]!
      arm.st = st
      arm.road = r
      const first = st.cols[0]!
      const vx = first[0] - st.cx
      const vz = first[2] - st.cz
      const firstIsCcw = arm.dx * vz - arm.dz * vx > 0
      arm.cols = firstIsCcw ? [...st.cols].reverse() : st.cols
      arm.ccwOut = firstIsCcw ? [-st.nx, -st.nz] : [st.nx, st.nz]
      arm.cwOut = [-arm.ccwOut[0], -arm.ccwOut[1]]
    }
    const isUrban = J.arms.some((a) => a.road?.urban) ? 1.0 : 0.0
    const boundary: Array<{ x: number; y: number; z: number; fillet: boolean }> = []
    for (let k = 0; k < n; k++) {
      const a = J.arms[k]!
      const b = J.arms[(k + 1) % n]!
      for (const c of a.cols) boundary.push({ x: c[0], y: c[1], z: c[2], fillet: false })
      const L = a.cols[4]!
      const Rr = b.cols[0]!
      const hit = lineIntersect(
        J.x - a.dz * a.hw,
        J.z + a.dx * a.hw,
        a.dx,
        a.dz,
        J.x + b.dz * b.hw,
        J.z - b.dx * b.hw,
        b.dx,
        b.dz,
      )
      let px = 0.5 * (L[0] + Rr[0])
      let pz = 0.5 * (L[2] + Rr[2])
      if (hit && hit.t < a.T + 0.5 && hit.s < b.T + 0.5 && hit.t > -a.hw * 3 && hit.s > -b.hw * 3) {
        px = J.x - a.dz * a.hw + a.dx * hit.t
        pz = J.z + a.dx * a.hw + a.dz * hit.t
      }
      const fil: Array<{ x: number; z: number; yRoad: number }> = []
      for (let q = 0; q <= 6; q++) {
        const t = q / 6
        const w0 = (1 - t) * (1 - t)
        const w1 = 2 * t * (1 - t)
        const w2 = t * t
        fil.push({
          x: w0 * L[0] + w1 * px + w2 * Rr[0],
          z: w0 * L[2] + w1 * pz + w2 * Rr[2],
          yRoad: L[1] + (Rr[1] - L[1]) * t,
        })
      }
      for (let q = 1; q < 6; q++) {
        const f = fil[q]!
        boundary.push({
          x: f.x,
          y: Math.max(f.yRoad, sampleHeightM(f.x, f.z) + ROAD_CLEARANCE_M),
          z: f.z,
          fillet: true,
        })
      }
      cornerJobs.push({ J, a, b, fil })
    }

    let yJ = 0
    for (const a of J.arms) yJ += a.cols[2]![1]
    yJ = Math.max(yJ / n, sampleHeightM(J.x, J.z) + 0.22)
    const wnJ = normalFn(J.x, J.z)
    const centre = pushRoadVert(
      J.x,
      yJ,
      J.z,
      wnJ.x,
      wnJ.y,
      wnJ.z,
      0.5,
      0,
      J.rad * 2,
      J.rad,
      1.0,
      isUrban,
      0,
      0,
      0,
      0,
    )
    const rings = Math.max(1, Math.min(7, Math.ceil(J.rad / 2.4)))
    const m = boundary.length
    let prevRing: number[] | null = null
    for (let ring = 1; ring <= rings; ring++) {
      const f = ring / rings
      const cur: number[] = []
      for (let q = 0; q < m; q++) {
        const bp = boundary[q]!
        const x = J.x + (bp.x - J.x) * f
        const z = J.z + (bp.z - J.z) * f
        const y =
          ring === rings
            ? bp.y
            : Math.max(yJ + (bp.y - yJ) * f, sampleHeightM(x, z) + ROAD_CLEARANCE_M)
        cur.push(
          pushRoadVert(
            x,
            y,
            z,
            wnJ.x,
            wnJ.y,
            wnJ.z,
            0.5,
            0,
            J.rad * 2,
            J.rad,
            1.0,
            isUrban,
            0,
            0,
            0,
            0,
          ),
        )
      }
      for (let q = 0; q < m; q++) {
        const q2 = (q + 1) % m
        if (!prevRing) {
          pushTriUp(centre, cur[q]!, cur[q2]!)
        } else {
          pushTriUp(prevRing[q]!, cur[q]!, cur[q2]!)
          pushTriUp(prevRing[q]!, cur[q2]!, prevRing[q2]!)
        }
      }
      prevRing = cur
    }
    if (prevRing) {
      for (let q = 0; q < m; q++) {
        const q2 = (q + 1) % m
        if (!boundary[q]!.fillet && !boundary[q2]!.fillet) continue
        const b0 = boundary[q]!
        const b1 = boundary[q2]!
        const v0 = pushRoadVert(
          b0.x,
          b0.y - 0.52,
          b0.z,
          wnJ.x,
          wnJ.y,
          wnJ.z,
          0.5,
          0,
          J.rad * 2,
          J.rad,
          1.0,
          isUrban,
          0,
          0,
          0,
          0,
        )
        const v1 = pushRoadVert(
          b1.x,
          b1.y - 0.52,
          b1.z,
          wnJ.x,
          wnJ.y,
          wnJ.z,
          0.5,
          0,
          J.rad * 2,
          J.rad,
          1.0,
          isUrban,
          0,
          0,
          0,
          0,
        )
        rIdx.push(
          prevRing[q]!,
          prevRing[q2]!,
          v1,
          prevRing[q]!,
          v1,
          v0,
          prevRing[q]!,
          v1,
          prevRing[q2]!,
          prevRing[q]!,
          v0,
          v1,
        )
      }
    }
  }

  // ---------- DC 2: raised sidewalks & curbs ----------
  const swPos: number[] = []
  const swUv: number[] = []
  const swIdx: number[] = []
  let swVertBase = 0

  const widthAt = (
    cx: number,
    cz: number,
    ox: number,
    oz: number,
    hw: number,
    ri: number,
    seg: number,
  ) => {
    const fits = (w: number) =>
      asphaltGap(roadSegs, cx + ox * (hw + w), cz + oz * (hw + w), ri, seg) >= w - 0.01
    if (fits(SW_W)) return SW_W
    let lo = 0.0
    let hi = SW_W
    for (let it = 0; it < 7; it++) {
      const mid = 0.5 * (lo + hi)
      if (fits(mid)) lo = mid
      else hi = mid
    }
    return Math.max(0, lo - 0.02)
  }

  const emitStrip = (
    ring: Array<{ qx: number; qz: number; ox: number; oz: number; yRoad: number; s: number }>,
  ) => {
    if (ring.length < 2) return
    const firstV = swVertBase
    const cols = 5
    for (const p of ring) {
      let dx = p.ox - p.qx
      let dz = p.oz - p.qz
      const w = Math.hypot(dx, dz)
      if (w > 1e-4) {
        dx /= w
        dz /= w
      }
      const lip = Math.min(0.18, w * 0.4)
      const gIn = sampleHeightM(p.qx, p.qz)
      const gOut = sampleHeightM(p.ox, p.oz)
      const curbLipY = Math.max(p.yRoad, gIn + ROAD_CLEARANCE_M) + 0.165
      const outerTopY = Math.max(curbLipY - 0.01, gOut + 0.14)
      const pts: Array<[number, number, number, number]> = [
        [p.qx - dx * 0.04, Math.min(p.yRoad, gIn) - 0.22, p.qz - dz * 0.04, 0.0],
        [p.qx - dx * 0.04, p.yRoad + 0.015, p.qz - dz * 0.04, 0.08],
        [p.qx + dx * lip, curbLipY, p.qz + dz * lip, 0.24],
        [p.ox, outerTopY, p.oz, 0.94],
        [p.ox + dx * SW_SKIRT, gOut - 0.4, p.oz + dz * SW_SKIRT, 1.0],
      ]
      for (const q of pts) {
        swPos.push(q[0], q[1], q[2])
        swUv.push(q[3], p.s)
        swVertBase++
      }
    }
    for (let i = 0; i < ring.length - 1; i++) {
      const aR = firstV + i * cols
      const bR = aR + cols
      for (let c = 0; c < cols - 1; c++) {
        swIdx.push(aR + c, aR + c + 1, bR + c + 1, aR + c, bR + c + 1, bR + c)
      }
    }
  }

  const groundBlocked = (px: number, pz: number) => {
    if (
      waterLevelM !== undefined &&
      Number.isFinite(waterLevelM) &&
      sampleHeightM(px, pz) < waterLevelM + 0.15
    ) {
      return true
    }
    if (lotPolygon && lotPolygon.length >= 3 && pointInPolygon(px, pz, lotPolygon)) {
      return true
    }
    return hitsBuilding(px, pz)
  }

  for (let ri = 0; ri < live.length; ri++) {
    const r = live[ri]!
    if (!r.sidewalk) continue
    const stations = r.stations
    const hw = r.hw
    r.endWidth = [
      [0, 0],
      [0, 0],
    ]
    for (const side of [-1, 1] as const) {
      const dense: RoadStation[] = []
      for (let i = 0; i < stations.length; i++) {
        const cur = stations[i]!
        dense.push(cur)
        if (i + 1 < stations.length && !extensionFade(r, cur.s)) {
          const nxt = stations[i + 1]!
          if (nxt.s - cur.s > 0.9) {
            let nx = cur.nx + nxt.nx
            let nz = cur.nz + nxt.nz
            const nl = Math.hypot(nx, nz) || 1
            nx /= nl
            nz /= nl
            dense.push({
              cx: 0.5 * (cur.cx + nxt.cx),
              cz: 0.5 * (cur.cz + nxt.cz),
              nx,
              nz,
              s: 0.5 * (cur.s + nxt.s),
              seg: cur.seg,
              yBase: Math.max(cur.yBase, nxt.yBase),
              cols: [],
              mid: true,
            })
          }
        }
      }
      let run: Array<{ qx: number; qz: number; ox: number; oz: number; yRoad: number; s: number }> =
        []
      let prevOuter: [number, number] | null = null
      let prevSt: RoadStation | null = null
      const flush = () => {
        if (run.length >= 2) emitStrip(run)
        run = []
        prevOuter = null
      }
      for (let i = 0; i < dense.length; i++) {
        const st = dense[i]!
        const ox = st.nx * side
        const oz = st.nz * side
        const taper = 1 - MathUtils.smoothstep(extensionFade(r, st.s), 0.02, 0.38)
        if (!taper) {
          flush()
          continue
        }
        const w = widthAt(st.cx, st.cz, ox, oz, hw, ri, st.seg) * taper
        const qx = st.cx + ox * hw
        const qz = st.cz + oz * hw
        const outX = st.cx + ox * (hw + w)
        const outZ = st.cz + oz * (hw + w)
        if (i === 0) r.endWidth[0][side < 0 ? 0 : 1] = w
        if (i === dense.length - 1) r.endWidth[1][side < 0 ? 0 : 1] = w
        let blocked =
          w < 0.22 ||
          asphaltGap(roadSegs, qx + ox * 0.05, qz + oz * 0.05, ri, st.seg) < 0.0 ||
          asphaltGap(
            roadSegs,
            st.cx + ox * (hw + w * 0.5),
            st.cz + oz * (hw + w * 0.5),
            ri,
            st.seg,
          ) < 0.0 ||
          asphaltGap(roadSegs, outX, outZ, ri, st.seg) < 0.0 ||
          groundBlocked(st.cx + ox * (hw + w * 0.5), st.cz + oz * (hw + w * 0.5)) ||
          groundBlocked(outX, outZ)
        if (!blocked && prevOuter && prevSt) {
          const tx = st.cx - prevSt.cx
          const tz = st.cz - prevSt.cz
          if ((outX - prevOuter[0]) * tx + (outZ - prevOuter[1]) * tz <= 0.01) blocked = true
        }
        if (blocked) {
          flush()
        } else {
          run.push({ qx, qz, ox: outX, oz: outZ, yRoad: st.yBase, s: st.s })
          prevOuter = [outX, outZ]
          prevSt = st
        }
      }
      flush()
    }
  }

  for (const job of cornerJobs) {
    const { a, b, fil } = job
    if (!a.road?.sidewalk && !b.road?.sidewalk) continue
    const sideOf = (arm: JunctionArm, out: [number, number]) =>
      arm.st && out[0] * arm.st.nx + out[1] * arm.st.nz > 0 ? 1 : 0
    const wa = a.road?.sidewalk ? (a.road.endWidth?.[a.end]?.[sideOf(a, a.ccwOut)] ?? 0) : 0
    const wb = b.road?.sidewalk ? (b.road.endWidth?.[b.end]?.[sideOf(b, b.cwOut)] ?? 0) : 0
    const L = fil[0]!
    const Rr = fil[fil.length - 1]!
    const Oa: [number, number] = [L.x + a.ccwOut[0] * wa, L.z + a.ccwOut[1] * wa]
    const Ob: [number, number] = [Rr.x + b.cwOut[0] * wb, Rr.z + b.cwOut[1] * wb]
    let A: [number, number] | null = null
    if (wa > SW_W - 0.05 && wb > SW_W - 0.05) {
      const hit = lineIntersect(Oa[0], Oa[1], -a.dx, -a.dz, Ob[0], Ob[1], -b.dx, -b.dz)
      if (hit && hit.t > -0.3 && hit.s > -0.3 && hit.t < a.T + 6 && hit.s < b.T + 6) {
        A = [Oa[0] - a.dx * hit.t, Oa[1] - a.dz * hit.t]
      }
    }
    const outer: Array<[number, number]> = A ? [Oa, A, Ob] : [Oa, Ob]
    const segLen: number[] = []
    let total = 0
    for (let i = 1; i < outer.length; i++) {
      const l = Math.hypot(outer[i]![0] - outer[i - 1]![0], outer[i]![1] - outer[i - 1]![1])
      segLen.push(l)
      total += l
    }
    const outerAt = (t: number): [number, number] => {
      if (total < 1e-4) return outer[0]!
      let d = t * total
      for (let i = 0; i < segLen.length; i++) {
        const sl = segLen[i]!
        if (d <= sl || i === segLen.length - 1) {
          const f = sl > 1e-6 ? Math.min(1, d / sl) : 0
          return [
            outer[i]![0] + (outer[i + 1]![0] - outer[i]![0]) * f,
            outer[i]![1] + (outer[i + 1]![1] - outer[i]![1]) * f,
          ]
        }
        d -= sl
      }
      return outer[outer.length - 1]!
    }
    const ring: Array<{
      qx: number
      qz: number
      ox: number
      oz: number
      yRoad: number
      s: number
    }> = []
    let bad = false
    for (let q = 0; q < fil.length; q++) {
      const f = fil[q]!
      const o = outerAt(q / (fil.length - 1))
      if (groundBlocked(0.5 * (f.x + o[0]), 0.5 * (f.z + o[1]))) bad = true
      ring.push({ qx: f.x, qz: f.z, ox: o[0], oz: o[1], yRoad: f.yRoad, s: q * 0.7 })
    }
    if (bad) continue
    const LAP = 0.16
    const la = Math.hypot(a.dx, a.dz) || 1
    const lb = Math.hypot(b.dx, b.dz) || 1
    const first = ring[0]!
    const last = ring[ring.length - 1]!
    if (wa > 0.3) {
      const ex = (a.dx / la) * LAP
      const ez = (a.dz / la) * LAP
      ring.unshift({
        qx: first.qx + ex,
        qz: first.qz + ez,
        ox: first.ox + ex,
        oz: first.oz + ez,
        yRoad: first.yRoad,
        s: first.s - LAP,
      })
    }
    if (wb > 0.3) {
      const ex = (b.dx / lb) * LAP
      const ez = (b.dz / lb) * LAP
      ring.push({
        qx: last.qx + ex,
        qz: last.qz + ez,
        ox: last.ox + ex,
        oz: last.oz + ez,
        yRoad: last.yRoad,
        s: last.s + LAP,
      })
    }
    emitStrip(ring)
  }

  const group = new Group()
  group.name = 'terrain-procedural-roads'
  const disposables: Array<{ dispose: () => void }> = []

  if (rIdx.length > 0) {
    const roadGeo = new BufferGeometry()
    roadGeo.setAttribute('position', new Float32BufferAttribute(rPos, 3))
    roadGeo.setAttribute('normal', new Float32BufferAttribute(rNrm, 3))
    roadGeo.setAttribute('uv', new Float32BufferAttribute(rUv, 2))
    roadGeo.setAttribute('aRoadMeta', new Float32BufferAttribute(rMeta, 4))
    roadGeo.setAttribute('aExtensionFade', new Float32BufferAttribute(rFade, 1))
    roadGeo.setAttribute('aCrossZone', new Float32BufferAttribute(rCross, 4))
    roadGeo.setIndex(rIdx)
    roadGeo.computeBoundingBox()
    roadGeo.computeBoundingSphere()

    const roadMat = createRoadAsphaltMaterial(
      live.some((r) => r.extension[0] > 0 || r.extension[1] > 0),
    )
    const roadMesh = new Mesh(roadGeo, roadMat)
    roadMesh.name = 'terrain-roads-asphalt'
    roadMesh.castShadow = options.castShadow ?? false
    roadMesh.receiveShadow = options.receiveShadow ?? true
    group.add(roadMesh)
    disposables.push(roadGeo, roadMat)
  }

  if (swIdx.length > 0) {
    const swGeo = new BufferGeometry()
    swGeo.setAttribute('position', new Float32BufferAttribute(swPos, 3))
    swGeo.setAttribute('uv', new Float32BufferAttribute(swUv, 2))
    swGeo.setIndex(swIdx)
    swGeo.computeVertexNormals()
    swGeo.computeBoundingBox()
    swGeo.computeBoundingSphere()

    const swMat = createSidewalkMaterial()
    const swMesh = new Mesh(swGeo, swMat)
    swMesh.name = 'terrain-roads-sidewalks'
    swMesh.castShadow = options.castShadow ?? false
    swMesh.receiveShadow = options.receiveShadow ?? true
    group.add(swMesh)
    disposables.push(swGeo, swMat)
  }

  if (group.children.length === 0) {
    return null
  }

  return {
    group,
    roadCorridors: roadSegs,
    streetCount: live.length,
    intersectionCount: junctions.filter((j) => j.arms.length >= 3).length,
    dispose: () => {
      group.clear()
      for (const item of disposables) {
        item.dispose()
      }
    },
  }
}

export function distToTerrainRoadsM(x: number, z: number, data: SiteTerrainRoads): number {
  let minD = Number.POSITIVE_INFINITY
  for (const road of data.roads) {
    const hw = (road.widthM || 6) * 0.5
    for (let i = 0; i < road.points.length - 1; i++) {
      const a = road.points[i]!
      const b = road.points[i + 1]!
      const d = pointSegDist(x, z, a[0], a[1], b[0], b[1]) - hw
      if (d < minD) minD = d
    }
  }
  return minD
}
