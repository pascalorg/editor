/**
 * Static batched surrounding urban/neighborhood massing builder for Pascal sites.
 *
 * Merges an arbitrary array of `SurroundingBuildingMass[]` (200+ context buildings) into
 * **1–2 static batched draw calls** (extruded exterior walls + flat/gabled roofs):
 *  - Zero interior geometry
 *  - Per-building linear RGB vertex color tinting
 *  - Analytical TSL architectural window grid (floor bands + bay mullions + roughness contrast)
 *  - `StaticDrawUsage` on all vertex/index buffers
 *  - Clean `.dispose()` lifecycle
 */

import type { SiteEnvironment, SiteWater } from '@pascal-app/core'
import {
  BufferAttribute,
  BufferGeometry,
  Color,
  Group,
  MathUtils,
  Mesh,
  StaticDrawUsage,
} from 'three'
import {
  attribute,
  clamp,
  color,
  float,
  fract,
  mix,
  mx_fractal_noise_float,
  positionWorld,
  smoothstep,
  step,
  uv,
  vertexColor,
} from 'three/tsl'
import { MeshStandardNodeMaterial } from 'three/webgpu'
import { noopRaycast } from './ground-veil'
import { intersectsRoadCorridor, type RoadCorridor } from './road-corridor'
import {
  addCrowns,
  blockIndices,
  createSchematicMaterial,
  type SchematicBlocks,
  setSchematicAttributes,
  writePlan,
} from './schematic-skyline'
import { createSurroundHeight, type ResolvedWaterShore } from './terrain-surround'

export interface SurroundingBuildingMass {
  id: string
  /** Simplified 2D footprint polygon in world metres `[x, z][]`. */
  footprint: ReadonlyArray<readonly [number, number]>
  /** Ground base elevation in world metres. */
  baseElevationM: number
  /** Building wall/eave height in metres. */
  heightM: number
  roofStyle?: 'flat' | 'gabled'
  /** Gable pitch in degrees when `roofStyle === 'gabled'` (default 24°). */
  roofPitchDeg?: number
  wallColorHex?: string
  roofColorHex?: string
  /** Storey height in metres for analytical TSL window grid (default 3.1). */
  floorHeightM?: number
  /** Horizontal window-to-wall opening ratio `[0..0.85]` (default 0.36). */
  windowRatio?: number
}

export interface SurroundingMassingOptions {
  /** Cast directional shadows from context massing (default true). */
  castShadow?: boolean
  /** Receive shadows on context massing (default true). */
  receiveShadow?: boolean
  /** Embed wall foot slightly below `baseElevationM` so buildings never float on slopes (default 0.35 m). */
  foundationSkirtM?: number
}

export interface SurroundingMassingHandle {
  group: Group
  wallsMesh: Mesh | null
  roofsMesh: Mesh | null
  drawCalls: number
  buildingCount: number
  vertexCount: number
  triangleCount: number
  dispose: () => void
}

const DEFAULT_WALL_HEX = '#d4cec2'
const DEFAULT_ROOF_HEX = '#656a71'

function finiteOr(val: number | undefined, fallback: number): number {
  return typeof val === 'number' && Number.isFinite(val) ? val : fallback
}

function parseSafeHexColor(hex: string | undefined, fallbackHex: string, target: Color): Color {
  target.set(fallbackHex)
  if (typeof hex === 'string' && /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(hex.trim())) {
    target.set(hex.trim())
  }
  return target
}

function signedAreaXZ(pts: ReadonlyArray<readonly [number, number]>): number {
  let sum = 0
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i]!
    const b = pts[(i + 1) % pts.length]!
    sum += a[0] * b[1] - b[0] * a[1]
  }
  return 0.5 * sum
}

/**
 * Returns true iff `poly` (after dedup & collinear pruning) is a strictly convex 4-vertex
 * orthogonal rectangle (`|dot(u_i, u_{i+1})| <= 0.025`, `90° ± 1.4°`) that fills at least 99%
 * of its exact longest-edge OBB (`absArea / longestEdgeObbArea >= 0.99`) with every vertex within
 * `<= 0.05 m` of a distinct OBB corner. Any parallelogram, trapezoid, L/T/U, or multi-vertex shape
 * returns false so gabled roofs never overhang or detach.
 */
export function isStrictLongestEdgeRectangle(
  poly: ReadonlyArray<readonly [number, number]>,
): boolean {
  const dedup: [number, number][] = []
  for (const pt of poly) {
    if (!Number.isFinite(pt[0]) || !Number.isFinite(pt[1])) continue
    const prev = dedup[dedup.length - 1]
    if (prev && Math.hypot(pt[0] - prev[0], pt[1] - prev[1]) < 1e-3) continue
    dedup.push([pt[0], pt[1]])
  }
  if (
    dedup.length >= 2 &&
    Math.hypot(
      dedup[0]![0] - dedup[dedup.length - 1]![0],
      dedup[0]![1] - dedup[dedup.length - 1]![1],
    ) < 1e-3
  ) {
    dedup.pop()
  }
  if (dedup.length < 4) return false

  const pruned: [number, number][] = []
  for (let i = 0; i < dedup.length; i++) {
    const a = dedup[(i - 1 + dedup.length) % dedup.length]!
    const b = dedup[i]!
    const c = dedup[(i + 1) % dedup.length]!
    const cross = (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0])
    if (Math.abs(cross) > 1e-6) {
      pruned.push(b)
    }
  }
  if (pruned.length !== 4) return false

  const area = signedAreaXZ(pruned)
  const absArea = Math.abs(area)
  if (absArea < 0.25) return false
  const sign = area >= 0 ? 1 : -1

  const edgeUx: number[] = []
  const edgeUz: number[] = []
  let bestLenSq = -1
  let ux = 1
  let uz = 0
  for (let i = 0; i < 4; i++) {
    const a = pruned[i]!
    const b = pruned[(i + 1) % 4]!
    const c = pruned[(i + 2) % 4]!
    const cross = ((b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0])) * sign
    if (cross <= 1e-4) return false

    const dx = b[0] - a[0]
    const dz = b[1] - a[1]
    const lenSq = dx * dx + dz * dz
    if (lenSq <= 1e-8) return false
    const len = Math.sqrt(lenSq)
    const ex = dx / len
    const ez = dz / len
    edgeUx.push(ex)
    edgeUz.push(ez)
    if (lenSq > bestLenSq) {
      bestLenSq = lenSq
      ux = ex
      uz = ez
    }
  }

  for (let i = 0; i < 4; i++) {
    const next = (i + 1) % 4
    const dot = edgeUx[i]! * edgeUx[next]! + edgeUz[i]! * edgeUz[next]!
    if (Math.abs(dot) > 0.025) return false
  }

  const vx = -uz
  const vz = ux
  let minU = Number.POSITIVE_INFINITY
  let maxU = Number.NEGATIVE_INFINITY
  let minV = Number.POSITIVE_INFINITY
  let maxV = Number.NEGATIVE_INFINITY
  for (const [x, z] of pruned) {
    const pu = x * ux + z * uz
    const pv = x * vx + z * vz
    if (pu < minU) minU = pu
    if (pu > maxU) maxU = pu
    if (pv < minV) minV = pv
    if (pv > maxV) maxV = pv
  }
  const longestEdgeObbArea = (maxU - minU) * (maxV - minV)
  if (!Number.isFinite(longestEdgeObbArea) || longestEdgeObbArea <= 1e-6) return false
  if (absArea / longestEdgeObbArea < 0.99) return false

  const obbCorners: [number, number][] = [
    [minU * ux + minV * vx, minU * uz + minV * vz],
    [maxU * ux + minV * vx, maxU * uz + minV * vz],
    [maxU * ux + maxV * vx, maxU * uz + maxV * vz],
    [minU * ux + maxV * vx, minU * uz + maxV * vz],
  ]
  const matchedCorner = [false, false, false, false]
  for (const [x, z] of pruned) {
    let bestIdx = -1
    let bestDist = Number.POSITIVE_INFINITY
    for (let ci = 0; ci < 4; ci++) {
      if (matchedCorner[ci]) continue
      const d = Math.hypot(x - obbCorners[ci]![0], z - obbCorners[ci]![1])
      if (d < bestDist) {
        bestDist = d
        bestIdx = ci
      }
    }
    if (bestIdx < 0 || bestDist > 0.05) return false
    matchedCorner[bestIdx] = true
  }
  return true
}

/**
 * Cleans duplicate/collinear points and normalizes winding so polygon is counter-clockwise
 * in XZ (`signedAreaXZ > 0`, which means going `i -> i+1` has the interior on the left in `(x, z)`
 * and outward wall normal pointing `(+dz, 0, -dx)`).
 */
function normalizeFootprintXZ(raw: ReadonlyArray<readonly [number, number]>): [number, number][] {
  const dedup: [number, number][] = []
  for (const pt of raw) {
    if (!Number.isFinite(pt[0]) || !Number.isFinite(pt[1])) continue
    const prev = dedup[dedup.length - 1]
    if (prev && Math.hypot(pt[0] - prev[0], pt[1] - prev[1]) < 1e-3) continue
    dedup.push([pt[0], pt[1]])
  }
  if (
    dedup.length >= 2 &&
    Math.hypot(
      dedup[0]![0] - dedup[dedup.length - 1]![0],
      dedup[0]![1] - dedup[dedup.length - 1]![1],
    ) < 1e-3
  ) {
    dedup.pop()
  }
  if (dedup.length < 3) return []

  // Prune redundant collinear intermediate vertices so ear-clipping stays clean and deterministic.
  const pruned: [number, number][] = []
  for (let i = 0; i < dedup.length; i++) {
    const a = dedup[(i - 1 + dedup.length) % dedup.length]!
    const b = dedup[i]!
    const c = dedup[(i + 1) % dedup.length]!
    const cross = (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0])
    if (Math.abs(cross) > 1e-6) {
      pruned.push(b)
    }
  }
  if (pruned.length < 3) return []
  const area = signedAreaXZ(pruned)
  if (Math.abs(area) < 0.25) return []
  if (area < 0) pruned.reverse()
  return pruned
}

function pointInTriangle2D(
  px: number,
  pz: number,
  ax: number,
  az: number,
  bx: number,
  bz: number,
  cx: number,
  cz: number,
): boolean {
  const c1 = (bx - ax) * (pz - az) - (bz - az) * (px - ax)
  const c2 = (cx - bx) * (pz - bz) - (cz - bz) * (px - bx)
  const c3 = (ax - cx) * (pz - cz) - (az - cz) * (px - cx)
  return c1 >= -1e-7 && c2 >= -1e-7 && c3 >= -1e-7
}

function pointStrictlyInPolygonXZ(
  px: number,
  pz: number,
  poly: ReadonlyArray<readonly [number, number]>,
): boolean {
  const n = poly.length
  if (n < 3) return false
  for (let i = 0; i < n; i++) {
    const a = poly[i]!
    const b = poly[(i + 1) % n]!
    const dx = b[0] - a[0]
    const dz = b[1] - a[1]
    const lenSq = dx * dx + dz * dz
    const t =
      lenSq > 1e-12 ? Math.max(0, Math.min(1, ((px - a[0]) * dx + (pz - a[1]) * dz) / lenSq)) : 0
    const qx = a[0] + dx * t
    const qz = a[1] + dz * t
    const distSq = (px - qx) * (px - qx) + (pz - qz) * (pz - qz)
    if (distSq <= 1e-12) return false
  }
  let inside = false
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const xi = poly[i]![0]
    const zi = poly[i]![1]
    const xj = poly[j]![0]
    const zj = poly[j]![1]
    const intersect = zi > pz !== zj > pz && px < ((xj - xi) * (pz - zi)) / (zj - zi) + xi
    if (intersect) inside = !inside
  }
  return inside
}

function pointsCoincidentXZ(a: readonly [number, number], b: readonly [number, number]): boolean {
  return Math.hypot(a[0] - b[0], a[1] - b[1]) < 1e-6
}

function segmentsProperlyIntersectXZ(
  a: readonly [number, number],
  b: readonly [number, number],
  c: readonly [number, number],
  d: readonly [number, number],
): boolean {
  if (
    pointsCoincidentXZ(a, c) ||
    pointsCoincidentXZ(a, d) ||
    pointsCoincidentXZ(b, c) ||
    pointsCoincidentXZ(b, d)
  ) {
    return false
  }
  const orient = (
    p: readonly [number, number],
    q: readonly [number, number],
    r: readonly [number, number],
  ) => (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0])
  const d1 = orient(a, b, c)
  const d2 = orient(a, b, d)
  const d3 = orient(c, d, a)
  const d4 = orient(c, d, b)
  const eps = 1e-7
  return (
    ((d1 > eps && d2 < -eps) || (d1 < -eps && d2 > eps)) &&
    ((d3 > eps && d4 < -eps) || (d3 < -eps && d4 > eps))
  )
}

function isTriangleStrictlyInsidePolygonXZ(
  a: readonly [number, number],
  b: readonly [number, number],
  c: readonly [number, number],
  poly: ReadonlyArray<readonly [number, number]>,
): boolean {
  // Verify centroid AND three inner barycentric probe points lie strictly inside `poly`.
  const cx = (a[0] + b[0] + c[0]) / 3
  const cz = (a[1] + b[1] + c[1]) / 3
  if (!pointStrictlyInPolygonXZ(cx, cz, poly)) return false

  const p1x = 0.5 * a[0] + 0.25 * b[0] + 0.25 * c[0]
  const p1z = 0.5 * a[1] + 0.25 * b[1] + 0.25 * c[1]
  if (!pointStrictlyInPolygonXZ(p1x, p1z, poly)) return false

  const p2x = 0.25 * a[0] + 0.5 * b[0] + 0.25 * c[0]
  const p2z = 0.25 * a[1] + 0.5 * b[1] + 0.25 * c[1]
  if (!pointStrictlyInPolygonXZ(p2x, p2z, poly)) return false

  const p3x = 0.25 * a[0] + 0.25 * b[0] + 0.5 * c[0]
  const p3z = 0.25 * a[1] + 0.25 * b[1] + 0.5 * c[1]
  if (!pointStrictlyInPolygonXZ(p3x, p3z, poly)) return false

  // Verify no triangle edge properly crosses any polygon boundary edge.
  const n = poly.length
  for (let i = 0; i < n; i++) {
    const e0 = poly[i]!
    const e1 = poly[(i + 1) % n]!
    if (
      segmentsProperlyIntersectXZ(a, b, e0, e1) ||
      segmentsProperlyIntersectXZ(b, c, e0, e1) ||
      segmentsProperlyIntersectXZ(c, a, e0, e1)
    ) {
      return false
    }
  }
  return true
}

/**
 * Simple deterministic ear-clipping triangulator for CCW 2D polygons in XZ.
 * Filters every emitted triangle (including pinch-vertex and fallback cap triangles) by
 * strict odd-even interior containment at centroid + 3 inner barycentric probes AND zero
 * proper polygon boundary crossings so self-touching/unequal-lobe footprints never emit
 * exterior cap triangles.
 */
function triangulatePolygonXZ(poly: readonly [number, number][]): number[] {
  const n = poly.length
  if (n < 3) return []
  if (n === 3) return [0, 1, 2]

  const remaining: number[] = []
  for (let i = 0; i < n; i++) remaining.push(i)
  const triangles: number[] = []

  const tryPushInteriorTriangle = (ia: number, ib: number, ic: number) => {
    const a = poly[ia]!
    const b = poly[ib]!
    const c = poly[ic]!
    const cross = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
    if (Math.abs(cross) <= 1e-8) return
    if (!isTriangleStrictlyInsidePolygonXZ(a, b, c, poly)) return
    if (cross > 0) {
      triangles.push(ia, ib, ic)
    } else {
      triangles.push(ia, ic, ib)
    }
  }

  let guard = n * n + 16
  while (remaining.length > 3 && guard-- > 0) {
    // Collapse any zero-length edge or zero-area back-and-forth pinch spike left after clipping a lobe.
    let simplified = false
    for (let i = 0; i < remaining.length; i++) {
      const len = remaining.length
      const pPrev = poly[remaining[(i - 1 + len) % len]!]!
      const pCurr = poly[remaining[i]!]!
      const pNext = poly[remaining[(i + 1) % len]!]!
      if (pointsCoincidentXZ(pCurr, pNext) || pointsCoincidentXZ(pPrev, pNext)) {
        remaining.splice(i, 1)
        simplified = true
        break
      }
    }
    if (simplified) continue

    let earFound = false
    const len = remaining.length
    for (let i = 0; i < len; i++) {
      const iPrev = remaining[(i - 1 + len) % len]!
      const iCurr = remaining[i]!
      const iNext = remaining[(i + 1) % len]!
      const a = poly[iPrev]!
      const b = poly[iCurr]!
      const c = poly[iNext]!

      // CCW convex ear check: cross((b-a), (c-b)) > 0
      const cross = (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0])
      if (cross <= 1e-8) continue

      let containsOther = false
      for (let j = 0; j < len; j++) {
        const idx = remaining[j]!
        if (idx === iPrev || idx === iCurr || idx === iNext) continue
        const p = poly[idx]!
        // Allow coincident pinch vertices at the ear's own corners; multi-probe interior
        // containment + boundary-crossing checks below guarantee the ear stays strictly inside `poly`.
        if (pointsCoincidentXZ(p, a) || pointsCoincidentXZ(p, b) || pointsCoincidentXZ(p, c)) {
          continue
        }
        if (pointInTriangle2D(p[0], p[1], a[0], a[1], b[0], b[1], c[0], c[1])) {
          containsOther = true
          break
        }
      }
      if (containsOther) continue

      if (!isTriangleStrictlyInsidePolygonXZ(a, b, c, poly)) continue

      triangles.push(iPrev, iCurr, iNext)
      remaining.splice(i, 1)
      earFound = true
      break
    }
    if (!earFound) {
      // Degenerate/pinched fallback: only emit strictly positive-area CCW triangles whose
      // centroid + inner barycentric probes lie strictly inside `poly` with zero boundary crossings.
      for (let i = 1; i + 1 < remaining.length; i++) {
        tryPushInteriorTriangle(remaining[0]!, remaining[i]!, remaining[i + 1]!)
      }
      return triangles
    }
  }
  if (remaining.length === 3) {
    tryPushInteriorTriangle(remaining[0]!, remaining[1]!, remaining[2]!)
  }
  return triangles
}

interface MeshAccumulator {
  positions: number[]
  normals: number[]
  uvs: number[]
  colors: number[]
  /** Optional per-vertex facade metadata `[floorHeightM, windowRatio]`. */
  windowMeta?: number[]
  indices: number[]
}

function createAccumulator(withWindowMeta: boolean): MeshAccumulator {
  return {
    positions: [],
    normals: [],
    uvs: [],
    colors: [],
    ...(withWindowMeta ? { windowMeta: [] } : {}),
    indices: [],
  }
}

function pushTriangle(
  acc: MeshAccumulator,
  a: [number, number, number],
  b: [number, number, number],
  c: [number, number, number],
  uvA: [number, number],
  uvB: [number, number],
  uvC: [number, number],
  col: Color,
  windowMeta?: [number, number],
): void {
  const e1x = b[0] - a[0]
  const e1y = b[1] - a[1]
  const e1z = b[2] - a[2]
  const e2x = c[0] - a[0]
  const e2y = c[1] - a[1]
  const e2z = c[2] - a[2]
  let nx = e1y * e2z - e1z * e2y
  let ny = e1z * e2x - e1x * e2z
  let nz = e1x * e2y - e1y * e2x
  const len = Math.hypot(nx, ny, nz)
  if (len < 1e-8) return
  nx /= len
  ny /= len
  nz /= len

  const baseVert = acc.positions.length / 3
  acc.positions.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2])
  acc.normals.push(nx, ny, nz, nx, ny, nz, nx, ny, nz)
  acc.uvs.push(uvA[0], uvA[1], uvB[0], uvB[1], uvC[0], uvC[1])
  acc.colors.push(col.r, col.g, col.b, col.r, col.g, col.b, col.r, col.g, col.b)
  if (acc.windowMeta && windowMeta) {
    acc.windowMeta.push(
      windowMeta[0],
      windowMeta[1],
      windowMeta[0],
      windowMeta[1],
      windowMeta[0],
      windowMeta[1],
    )
  }
  acc.indices.push(baseVert, baseVert + 1, baseVert + 2)
}

function pushQuad(
  acc: MeshAccumulator,
  a: [number, number, number],
  b: [number, number, number],
  c: [number, number, number],
  d: [number, number, number],
  uvA: [number, number],
  uvB: [number, number],
  uvC: [number, number],
  uvD: [number, number],
  col: Color,
  windowMeta?: [number, number],
): void {
  pushTriangle(acc, a, b, c, uvA, uvB, uvC, col, windowMeta)
  pushTriangle(acc, a, c, d, uvA, uvC, uvD, col, windowMeta)
}

/**
 * Builds a zero-gap, vertex-matched 2-slope gabled roof + two triangular gable end walls
 * directly from the actual 4 CCW footprint vertices (ordered along the longest edge so
 * `(p0, p1)` and `(p2, p3)` are the two eave walls and `ridgeA = mid(p3, p0)`,
 * `ridgeB = mid(p1, p2)` lifted by `ridgeRise`). Every roof eave edge and gable base
 * shares bit-for-bit identical `(x, eaveY, z)` coordinates with the wall top vertices,
 * eliminating gaps and exterior overhangs even on slightly perturbed raster quads.
 */
function buildGabledRoofGeometry(
  poly: readonly [number, number][],
  eaveY: number,
  pitchDeg: number,
  wallColor: Color,
  roofColor: Color,
  windowMeta: [number, number],
  wallsAcc: MeshAccumulator,
  roofsAcc: MeshAccumulator,
): void {
  if (poly.length !== 4) return

  // Find longest edge index so `(p0, p1)` and `(p2, p3)` form the two eave walls.
  let longestIdx = 0
  let bestLenSq = -1
  for (let i = 0; i < 4; i++) {
    const a = poly[i]!
    const b = poly[(i + 1) % 4]!
    const dx = b[0] - a[0]
    const dz = b[1] - a[1]
    const lenSq = dx * dx + dz * dz
    if (lenSq > bestLenSq) {
      bestLenSq = lenSq
      longestIdx = i
    }
  }

  // Reorder the 4 actual footprint vertices preserving CCW winding starting at the longest edge.
  const q0 = poly[longestIdx]!
  const q1 = poly[(longestIdx + 1) % 4]!
  const q2 = poly[(longestIdx + 2) % 4]!
  const q3 = poly[(longestIdx + 3) % 4]!

  const eaveLen1 = Math.hypot(q1[0] - q0[0], q1[1] - q0[1])
  const eaveLen2 = Math.hypot(q3[0] - q2[0], q3[1] - q2[1])
  const gableLenA = Math.hypot(q0[0] - q3[0], q0[1] - q3[1])
  const gableLenB = Math.hypot(q2[0] - q1[0], q2[1] - q1[1])
  const halfSpan = Math.max(0.5, 0.25 * (gableLenA + gableLenB))
  const clampedPitch = Math.min(45, Math.max(10, pitchDeg))
  const ridgeRise = Math.min(4.5, halfSpan * Math.tan((clampedPitch * Math.PI) / 180))
  const ridgeY = eaveY + ridgeRise

  // Exact wall-top eave corners (bit-for-bit identical `(x, eaveY, z)` to perimeter walls)
  const p0: [number, number, number] = [q0[0], eaveY, q0[1]]
  const p1: [number, number, number] = [q1[0], eaveY, q1[1]]
  const p2: [number, number, number] = [q2[0], eaveY, q2[1]]
  const p3: [number, number, number] = [q3[0], eaveY, q3[1]]

  // Ridge endpoints at exact midpoints of the two gable end edges `(p3, p0)` and `(p1, p2)`
  const ridgeA: [number, number, number] = [0.5 * (q3[0] + q0[0]), ridgeY, 0.5 * (q3[1] + q0[1])]
  const ridgeB: [number, number, number] = [0.5 * (q1[0] + q2[0]), ridgeY, 0.5 * (q1[1] + q2[1])]

  const slopeLen1A = Math.hypot(ridgeA[0] - p0[0], ridgeRise, ridgeA[2] - p0[2])
  const slopeLen1B = Math.hypot(ridgeB[0] - p1[0], ridgeRise, ridgeB[2] - p1[2])
  const slopeLen2B = Math.hypot(ridgeB[0] - p2[0], ridgeRise, ridgeB[2] - p2[2])
  const slopeLen2A = Math.hypot(ridgeA[0] - p3[0], ridgeRise, ridgeA[2] - p3[2])

  // Two roof slopes oriented with outward upward normals (+Y component > 0)
  const emitUpwardQuad = (
    a: [number, number, number],
    b: [number, number, number],
    c: [number, number, number],
    d: [number, number, number],
    uvA: [number, number],
    uvB: [number, number],
    uvC: [number, number],
    uvD: [number, number],
  ) => {
    const ny = (b[2] - a[2]) * (c[0] - a[0]) - (b[0] - a[0]) * (c[2] - a[2])
    if (ny >= 0) {
      pushQuad(roofsAcc, a, b, c, d, uvA, uvB, uvC, uvD, roofColor)
    } else {
      pushQuad(roofsAcc, a, d, c, b, uvA, uvD, uvC, uvB, roofColor)
    }
  }

  emitUpwardQuad(
    p0,
    p1,
    ridgeB,
    ridgeA,
    [0, 0],
    [eaveLen1, 0],
    [eaveLen1, slopeLen1B],
    [0, slopeLen1A],
  )
  emitUpwardQuad(
    p2,
    p3,
    ridgeA,
    ridgeB,
    [0, 0],
    [eaveLen2, 0],
    [eaveLen2, slopeLen2A],
    [0, slopeLen2B],
  )

  // Two triangular gable end walls (merged into wallsAcc with outward horizontal normals, no window openings on attic gable)
  const gableMeta: [number, number] = [windowMeta[0], 0]
  const emitOutwardGable = (
    a: [number, number, number],
    b: [number, number, number],
    apex: [number, number, number],
    baseLen: number,
  ) => {
    // Outward horizontal normal for CCW edge `a -> b` in XZ is `(b.z - a.z, -(b.x - a.x))`
    const outDirX = b[2] - a[2]
    const outDirZ = -(b[0] - a[0])
    const e1x = b[0] - a[0]
    const e1y = b[1] - a[1]
    const e1z = b[2] - a[2]
    const e2x = apex[0] - a[0]
    const e2y = apex[1] - a[1]
    const e2z = apex[2] - a[2]
    const nx = e1y * e2z - e1z * e2y
    const nz = e1x * e2y - e1y * e2x
    if (nx * outDirX + nz * outDirZ >= 0) {
      pushTriangle(
        wallsAcc,
        a,
        b,
        apex,
        [0, 0],
        [baseLen, 0],
        [baseLen * 0.5, ridgeRise],
        wallColor,
        gableMeta,
      )
    } else {
      pushTriangle(
        wallsAcc,
        b,
        a,
        apex,
        [baseLen, 0],
        [0, 0],
        [baseLen * 0.5, ridgeRise],
        wallColor,
        gableMeta,
      )
    }
  }

  emitOutwardGable(p3, p0, ridgeA, gableLenA)
  emitOutwardGable(p1, p2, ridgeB, gableLenB)
}

function finalizeGeometry(acc: MeshAccumulator): BufferGeometry | null {
  if (acc.indices.length === 0 || acc.positions.length === 0) return null
  const geom = new BufferGeometry()

  const posAttr = new BufferAttribute(new Float32Array(acc.positions), 3)
  posAttr.setUsage(StaticDrawUsage)
  geom.setAttribute('position', posAttr)

  const normAttr = new BufferAttribute(new Float32Array(acc.normals), 3)
  normAttr.setUsage(StaticDrawUsage)
  geom.setAttribute('normal', normAttr)

  const uvAttr = new BufferAttribute(new Float32Array(acc.uvs), 2)
  uvAttr.setUsage(StaticDrawUsage)
  geom.setAttribute('uv', uvAttr)

  const colAttr = new BufferAttribute(new Float32Array(acc.colors), 3)
  colAttr.setUsage(StaticDrawUsage)
  geom.setAttribute('color', colAttr)

  if (acc.windowMeta) {
    const metaAttr = new BufferAttribute(new Float32Array(acc.windowMeta), 2)
    metaAttr.setUsage(StaticDrawUsage)
    geom.setAttribute('aWindowMeta', metaAttr)
  }

  const vertexCount = acc.positions.length / 3
  const indexArray =
    vertexCount > 65535 ? new Uint32Array(acc.indices) : new Uint16Array(acc.indices)
  const indexAttr = new BufferAttribute(indexArray, 1)
  indexAttr.setUsage(StaticDrawUsage)
  geom.setIndex(indexAttr)

  geom.computeBoundingBox()
  geom.computeBoundingSphere()
  return geom
}

/**
 * Pure TSL WebGPU facade material with per-building vertex tinting and an analytical
 * procedural architectural window grid (floor bands, bay mullions, plinth/parapet suppression,
 * and masonry-vs-glazing roughness/metalness contrast).
 */
export function createSurroundingWallMaterial(): MeshStandardNodeMaterial {
  const mat = new MeshStandardNodeMaterial({
    roughness: 0.88,
    metalness: 0.02,
  })
  mat.name = 'surrounding-massing-walls'

  const baseTint = vertexColor().rgb
  const facadeUv = uv()
  const meta = attribute('aWindowMeta', 'vec2')
  const floorHeight = meta.x.max(2.4)
  const windowRatio = clamp(meta.y, float(0), float(0.85))

  // Horizontal bay spacing (~3.2 m) and vertical storey bands with anti-aliased mullions
  const bay = facadeUv.x.div(3.2)
  const floor = facadeUv.y.div(floorHeight)
  const bayU = fract(bay)
  const floorV = fract(floor)
  const resolved = smoothstep(0.13, 0.49, bay.fwidth().max(floor.fwidth())).oneMinus()

  const halfOpenU = windowRatio.mul(0.42)
  const feather = float(0.035)
  const winU = smoothstep(
    float(0.5).sub(halfOpenU).sub(feather),
    float(0.5).sub(halfOpenU),
    bayU,
  ).mul(
    smoothstep(float(0.5).add(halfOpenU), float(0.5).add(halfOpenU).add(feather), bayU).oneMinus(),
  )
  const winV = smoothstep(float(0.24), float(0.28), floorV).mul(
    smoothstep(0.74, 0.78, floorV).oneMinus(),
  )

  // Suppress windows on ground plinth (< 1.2 m) and when windowRatio is ~0 (gable attics)
  const abovePlinth = step(float(1.2), facadeUv.y)
  const hasWindows = step(float(0.05), windowRatio)
  const windowMask = mix(windowRatio.mul(0.42), winU.mul(winV), resolved)
    .mul(abovePlinth)
    .mul(hasWindows)

  // Warm stone masonry with crisp floor-slab cornice ribs & recessed lintel band
  const wallNoise = mx_fractal_noise_float(positionWorld.mul(0.18), 2, 2.0, 0.5)
    .mul(0.05)
    .add(0.975)
  const slabRib = smoothstep(0.04, 0.16, floorV).oneMinus().mul(abovePlinth).mul(0.07).mul(resolved)
  const lintelShade = smoothstep(float(0.72), float(0.78), floorV)
    .mul(smoothstep(0.79, 0.86, floorV).oneMinus())
    .mul(abovePlinth)
    .mul(hasWindows)
    .mul(resolved)
    .mul(0.1)
  const wallColor = baseTint.mul(wallNoise).mul(float(1.0).add(slabRib).sub(lintelShade))

  // Sleek architectural glazing with gentle vertical sky-reflection gradient
  const paneGrad = mix(0.5, clamp(floorV.sub(0.26).div(0.5), float(0), float(1)), resolved)
  const glassVar = mx_fractal_noise_float(positionWorld.mul(0.28), 2, 2.0, 0.5).mul(0.06).add(0.94)
  const glassColor = mix(color('#2f4152'), color('#475e73'), paneGrad).mul(glassVar)

  // Subtle plinth grounding darkening near foundation
  const plinthFactor = smoothstep(0.0, 1.5, facadeUv.y)
  const groundedWall = mix(wallColor.mul(0.84), wallColor, plinthFactor)

  mat.colorNode = mix(groundedWall, glassColor, windowMask)
  mat.roughnessNode = mix(float(0.88), float(0.16), windowMask)
  mat.metalnessNode = mix(float(0.02), float(0.18), windowMask)
  return mat
}

/**
 * Pure TSL WebGPU roof material with per-building vertex tinting and subtle world-space weathering.
 */
export function createSurroundingRoofMaterial(): MeshStandardNodeMaterial {
  const mat = new MeshStandardNodeMaterial({
    roughness: 0.86,
    metalness: 0.04,
  })
  mat.name = 'surrounding-massing-roofs'

  const baseTint = vertexColor().rgb
  const grain = mx_fractal_noise_float(positionWorld.mul(0.28), 2, 2.05, 0.5).mul(0.09).add(0.95)
  mat.colorNode = baseTint.mul(grain)
  return mat
}

/**
 * Merges an arbitrary list of surrounding buildings into 1–2 static batched Three.js/WebGPU
 * draw calls (`wallsMesh` + `roofsMesh`) with zero interior geometry and clean `.dispose()`.
 */
export function buildSurroundingMassing(
  buildings: readonly SurroundingBuildingMass[],
  options: SurroundingMassingOptions = {},
): SurroundingMassingHandle {
  const castShadow = options.castShadow ?? true
  const receiveShadow = options.receiveShadow ?? true
  const foundationSkirtM = Math.max(0, finiteOr(options.foundationSkirtM, 0.35))

  const wallsAcc = createAccumulator(true)
  const roofsAcc = createAccumulator(false)
  const wallColor = new Color()
  const roofColor = new Color()

  let buildingCount = 0

  for (const building of buildings) {
    if (!Number.isFinite(building.heightM) || building.heightM <= 0.25) continue
    if (!Number.isFinite(building.baseElevationM)) continue
    const poly = normalizeFootprintXZ(building.footprint)
    if (poly.length < 3) continue

    buildingCount++
    parseSafeHexColor(building.wallColorHex, DEFAULT_WALL_HEX, wallColor)
    parseSafeHexColor(building.roofColorHex, DEFAULT_ROOF_HEX, roofColor)

    const baseY = building.baseElevationM - foundationSkirtM
    const eaveY = building.baseElevationM + building.heightM
    const wallSpanY = eaveY - baseY
    const floorHeightM = Math.max(2.4, Math.min(6.0, finiteOr(building.floorHeightM, 3.1)))
    const windowRatio = Math.max(0, Math.min(0.85, finiteOr(building.windowRatio, 0.36)))
    const windowMeta: [number, number] = [floorHeightM, windowRatio]
    const roofPitchDeg = Math.min(45, Math.max(10, finiteOr(building.roofPitchDeg, 24)))

    // 1. Extruded exterior perimeter walls (zero interior faces)
    let perimCursor = 0
    for (let i = 0; i < poly.length; i++) {
      const a = poly[i]!
      const b = poly[(i + 1) % poly.length]!
      const edgeLen = Math.hypot(b[0] - a[0], b[1] - a[1])
      if (edgeLen < 1e-4) continue

      const p0: [number, number, number] = [a[0], baseY, a[1]]
      const p1: [number, number, number] = [b[0], baseY, b[1]]
      const p2: [number, number, number] = [b[0], eaveY, b[1]]
      const p3: [number, number, number] = [a[0], eaveY, a[1]]

      // For CCW poly in XZ (`signedAreaXZ > 0`), right-hand outward normal is `(dz, 0, -dx)`.
      // Check triangle `(p0, p3, p2)` normal: `(p3 - p0) x (p2 - p0) = (0, H, 0) x (dx, H, dz) = (H*dz, 0, -H*dx)` -> OUTWARD!
      pushQuad(
        wallsAcc,
        p0,
        p3,
        p2,
        p1,
        [perimCursor, 0],
        [perimCursor, wallSpanY],
        [perimCursor + edgeLen, wallSpanY],
        [perimCursor + edgeLen, 0],
        wallColor,
        windowMeta,
      )
      perimCursor += edgeLen
    }

    // 2. Exterior roof surface:
    // Only allow vertex-matched 2-slope gabled roofs on strict 4-corner orthogonal rectangles
    // passing `isStrictLongestEdgeRectangle`. Any parallelogram, trapezoid, or L/T/U footprint
    // requesting 'gabled' is cleanly downgraded to an exact-footprint flat roof with identical
    // perimeter parapet coping as extracted 'flat' roofs so roofs NEVER detach or overhang.
    const canGable = building.roofStyle === 'gabled' && isStrictLongestEdgeRectangle(poly)

    if (canGable) {
      buildGabledRoofGeometry(
        poly,
        eaveY,
        roofPitchDeg,
        wallColor,
        roofColor,
        windowMeta,
        wallsAcc,
        roofsAcc,
      )
    } else {
      // Consistent window-free parapet coping along exact perimeter edges (`+0.30 m` above eave)
      // for both extracted 'flat' and downgraded 'flat' footprints.
      const parapetTopY = eaveY + 0.3
      const parapetMeta: [number, number] = [floorHeightM, 0]
      let parapetCursor = 0
      for (let i = 0; i < poly.length; i++) {
        const a = poly[i]!
        const b = poly[(i + 1) % poly.length]!
        const edgeLen = Math.hypot(b[0] - a[0], b[1] - a[1])
        if (edgeLen < 1e-4) continue
        const q0: [number, number, number] = [a[0], eaveY, a[1]]
        const q1: [number, number, number] = [b[0], eaveY, b[1]]
        const q2: [number, number, number] = [b[0], parapetTopY, b[1]]
        const q3: [number, number, number] = [a[0], parapetTopY, a[1]]
        pushQuad(
          wallsAcc,
          q0,
          q3,
          q2,
          q1,
          [parapetCursor, 0],
          [parapetCursor, 0.3],
          [parapetCursor + edgeLen, 0.3],
          [parapetCursor + edgeLen, 0],
          wallColor,
          parapetMeta,
        )
        // Inner vertical parapet face facing inward (horizontal normal, window-free)
        pushQuad(
          wallsAcc,
          q1,
          q2,
          q3,
          q0,
          [parapetCursor, 0],
          [parapetCursor, 0.3],
          [parapetCursor + edgeLen, 0.3],
          [parapetCursor + edgeLen, 0],
          roofColor,
          parapetMeta,
        )
        parapetCursor += edgeLen
      }

      const tris = triangulatePolygonXZ(poly)
      for (let t = 0; t + 2 < tris.length; t += 3) {
        const va = poly[tris[t]!]!
        const vb = poly[tris[t + 1]!]!
        const vc = poly[tris[t + 2]!]!
        // In Three.js Y-up, upward (+Y) normal for CCW XZ triangle `(va, vb, vc)` requires `(va, vc, vb)`
        // since `(vc - va) x (vb - va)` has Y = `(vc.z - va.z)*(vb.x - va.x) - (vc.x - va.x)*(vb.z - va.z) = +2*area > 0`.
        pushTriangle(
          roofsAcc,
          [va[0], eaveY, va[1]],
          [vc[0], eaveY, vc[1]],
          [vb[0], eaveY, vb[1]],
          [va[0], va[1]],
          [vc[0], vc[1]],
          [vb[0], vb[1]],
          roofColor,
        )
      }
    }
  }

  const group = new Group()
  group.name = 'surrounding-massing-group'

  const wallsGeom = finalizeGeometry(wallsAcc)
  const roofsGeom = finalizeGeometry(roofsAcc)

  let wallsMat: MeshStandardNodeMaterial | null = null
  let roofsMat: MeshStandardNodeMaterial | null = null
  let wallsMesh: Mesh | null = null
  let roofsMesh: Mesh | null = null

  if (wallsGeom) {
    wallsMat = createSurroundingWallMaterial()
    wallsMesh = new Mesh(wallsGeom, wallsMat)
    wallsMesh.name = 'surrounding-massing-walls'
    wallsMesh.castShadow = castShadow
    wallsMesh.receiveShadow = receiveShadow
    group.add(wallsMesh)
  }

  if (roofsGeom) {
    roofsMat = createSurroundingRoofMaterial()
    roofsMesh = new Mesh(roofsGeom, roofsMat)
    roofsMesh.name = 'surrounding-massing-roofs'
    roofsMesh.castShadow = castShadow
    roofsMesh.receiveShadow = receiveShadow
    group.add(roofsMesh)
  }

  const drawCalls = (wallsMesh ? 1 : 0) + (roofsMesh ? 1 : 0)
  const vertexCount =
    (wallsGeom?.getAttribute('position')?.count ?? 0) +
    (roofsGeom?.getAttribute('position')?.count ?? 0)
  const triangleCount =
    ((wallsGeom?.getIndex()?.count ?? 0) + (roofsGeom?.getIndex()?.count ?? 0)) / 3

  let disposed = false
  return {
    group,
    wallsMesh,
    roofsMesh,
    drawCalls,
    buildingCount,
    vertexCount,
    triangleCount,
    dispose() {
      if (disposed) return
      disposed = true
      wallsMesh?.removeFromParent()
      roofsMesh?.removeFromParent()
      group.removeFromParent()
      wallsGeom?.dispose()
      roofsGeom?.dispose()
      wallsMat?.dispose()
      roofsMat?.dispose()
    },
  }
}

/** One roofed, open-bottom shell per distant block. Street axes follow the
 * coast. Only the density, scale and level of detail follow the building. */
export function buildSchematicSurroundings(
  shore: ResolvedWaterShore,
  buildings: readonly SurroundingBuildingMass[],
  water?: SiteWater | null,
  environment?: SiteEnvironment,
  options?: { focusCenter?: readonly [number, number]; roadCorridors?: readonly RoadCorridor[] },
) {
  if (!buildings.length || shore.mode === 'island') return null
  const height = createSurroundHeight(shore, water, environment)
  const { cx, cz, dirX, dirZ, lotRadius } = shore
  const [focusX, focusZ] = options?.focusCenter ?? [cx, cz]
  const occupied = buildings.map(({ footprint }) => {
    const x = footprint.map(([u]) => u)
    const z = footprint.map(([, v]) => v)
    const left = Math.min(...x),
      right = Math.max(...x)
    const near = Math.min(...z),
      far = Math.max(...z)
    return {
      left,
      right,
      near,
      far,
      dx: (left + right) / 2 - focusX,
      dz: (near + far) / 2 - focusZ,
      radius: Math.hypot(right - left, far - near) / 2,
    }
  })
  // Ten triangles per shell. Sample the whole district on inland sites
  // where more plots fit, so a budget limit cannot lop off one direction.
  const limit = 1200
  let candidates = 0
  const blocks: SchematicBlocks = {
    positions: [],
    colors: [],
    facade: [],
    plan: [],
    rise: [],
    indices: [],
  }
  const { positions, colors, facade, indices } = blocks
  const palette = ['#e3dbcd', '#d8cfc0', '#cdc7bc', '#bac4cb'] as const
  const tint = new Color()
  const limestone = new Color('#d5cfc4')
  const haze = new Color('#e3dfd6')
  const levels = [
    { near: 0, far: 810, pitch: 38 },
    { near: 810, far: 1420, pitch: 66 },
    { near: 1420, far: 2380, pitch: 112 },
  ]
  type Plot = { along: number; side: number; w: number; l: number }
  let previous: Plot[] = []
  for (const { near, far, pitch } of levels) {
    const fringe: Plot[] = []
    const n = Math.ceil(far / pitch) + 1
    for (let u = -n; u <= n; u++) {
      for (let v = -n; v <= n; v++) {
        let seed = Math.imul(u, 73856093) ^ Math.imul(v, 19349663) ^ pitch
        const random = () => {
          seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
          return seed / 4294967296
        }
        const along = (u + (random() - 0.5) * 0.28) * pitch
        const side = (v + (random() - 0.5) * 0.28) * pitch
        const d = Math.hypot(along, side)
        const belt = d + (random() - 0.5) * pitch * 1.3
        if (d < 150 || belt < near || belt >= far) continue
        const x = focusX + along * dirX - side * dirZ
        const z = focusZ + along * dirZ + side * dirX
        const inland = shore.mode === 'coast' ? shore.shoreCoord - (x * dirX + z * dirZ) : Infinity
        if (inland < 65) continue
        const edge = Math.hypot(x - cx, z - cz) - lotRadius
        if (edge < 0) continue

        // Track the outermost authored plots along this ray. A block's
        // influence falls off across the street instead of clearing a whole
        // circle around the most distant outlier.
        const dx = (x - focusX) / d,
          dz = (z - focusZ) / d
        let extent = Math.max(210, lotRadius * 0.85)
        for (const b of occupied) {
          const across = Math.max(0, Math.abs(b.dx * dz - b.dz * dx) - b.radius)
          extent = Math.max(extent, b.dx * dx + b.dz * dz + b.radius - (across * across) / 160)
        }
        const growth = MathUtils.smoothstep(d - extent + (random() - 0.5) * 80, -104, 210)
        const occupancy =
          growth *
          MathUtils.smoothstep(edge, 0, 135) *
          (0.67 + 0.2 * MathUtils.smoothstep(d, 380, 920))
        if (random() >= occupancy) continue

        const urban = MathUtils.smoothstep(inland, 160, 480)
        const scale = Math.min(pitch, 35 + urban * (9 + 56 * MathUtils.smoothstep(d, 680, 1800)))
        const w = scale * (0.14 + random() * 0.2)
        const l = scale * (0.15 + random() * 0.2)
        const pad = Math.hypot(w, l)
        if (inland - w < 65 || edge < pad || d + pad > 2495) continue
        if (options?.roadCorridors && intersectsRoadCorridor(options.roadCorridors, x, z, pad))
          continue
        if (
          occupied.some(
            (b) => x + pad > b.left && x - pad < b.right && z + pad > b.near && z - pad < b.far,
          )
        )
          continue
        // Adjacent grids interleave at their handoff. Reserve actual footprints
        // there rather than leaving an empty annulus between the two pitches.
        if (
          d < near + 2 * pitch &&
          previous.some(
            (p) => Math.abs(along - p.along) < w + p.w + 4 && Math.abs(side - p.side) < l + p.l + 4,
          )
        )
          continue
        const corners = [
          [-w, -l],
          [-w, l],
          [w, l],
          [w, -l],
        ].map(([a, b]) => {
          const px = x + a! * dirX - b! * dirZ
          const pz = z + a! * dirZ + b! * dirX
          return { x: px, z: pz, y: height(px, pz, Math.hypot(px - cx, pz - cz) - lotRadius) }
        })
        const minY = Math.min(...corners.map((p) => p.y))
        const maxY = Math.max(...corners.map((p) => p.y))
        if (maxY - minY > 6 || (water && minY < water.levelM + 1.6)) continue
        if (d > far - pitch * 3) fringe.push({ along, side, w, l })

        const district = 0.5 + 0.5 * Math.cos(side * 0.009 + Math.sin(along * 0.005) * 2.8)
        const rise = MathUtils.smoothstep(inland, 465, 810) * MathUtils.smoothstep(d, 750, 1180)
        const tower = rise * district ** 2 * random() ** 2
        const villa = MathUtils.lerp(
          5 + random() * 5,
          10 + random(),
          MathUtils.smoothstep(inland, 85, 160),
        )
        const mid = 14 + random() * 14
        const heightM = MathUtils.lerp(villa, mid, urban * (0.55 + growth * 0.45)) + tower * 132
        const roof = maxY + heightM
        const pick = random()
        const plaster = pick < 0.36 ? 0 : pick < 0.69 ? 1 : 2
        tint.set(palette[pick >= 0.9 && inland >= 160 ? 3 : plaster])
        tint.lerp(limestone, 0.8 * MathUtils.smoothstep(d, 900, 1600))
        tint.lerp(haze, MathUtils.smoothstep(d, 1450, 2220))
        // Reservoir replacement only changes vertex data. All shells share
        // the same local indices, including the four edges of the roof.
        const slot = candidates < limit ? candidates : Math.floor(random() * (candidates + 1))
        candidates++
        if (slot >= limit) continue
        const base = slot * 8
        const acrossBays = Math.round((2 * w) / 3.4)
        const alongBays = Math.round((2 * l) / 3.4)
        const detail = 1 - MathUtils.smoothstep(d, 400, 1150)
        const floors = Math.round(heightM / 3.4)
        let offset = base * 3
        for (const y of [minY - 3, roof]) {
          const light = y === roof ? 1.03 : 0.84
          for (let i = 0; i < 4; i++) {
            const p = corners[i]!
            positions[offset] = p.x
            positions[offset + 1] = y
            positions[offset + 2] = p.z
            colors[offset] = tint.r * light
            colors[offset + 1] = tint.g * light
            colors[offset + 2] = tint.b * light
            facade[offset] = (i >= 2 ? acrossBays : 0) + (i === 1 || i === 2 ? alongBays : 0)
            facade[offset + 1] = ((roof - y) * floors) / heightM
            facade[offset + 2] = detail
            offset += 3
          }
        }
        writePlan(blocks, base, { w, l, foot: minY - 3 - maxY, heightM, seed: random() })
        if (candidates <= limit) indices.push(...blockIndices(base))
      }
    }
    previous = fringe
  }
  if (!indices.length) return null
  addCrowns(blocks)
  const geometry = new BufferGeometry()
  setSchematicAttributes(geometry, blocks)
  const material = createSchematicMaterial()
  const mesh = new Mesh(geometry, material)
  mesh.name = 'schematic-surroundings'
  mesh.userData.pascalExport = 'strip'
  mesh.raycast = noopRaycast
  return mesh
}
