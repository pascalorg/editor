import type * as THREE from 'three'
import { forEachTransformedDrawnTriangle } from './visual-lod-axes'
import { consumeWork, type Vec3Tuple, type WorkBudget } from './visual-lod-intersections'
import type { MeshTopology } from './visual-lod-topology'

type Basis3 = readonly [Vec3Tuple, Vec3Tuple, Vec3Tuple]

type ObbFrame = {
  ax0: Vec3Tuple
  ax1: Vec3Tuple
  ax2: Vec3Tuple
  min0: number
  max0: number
  min1: number
  max1: number
  min2: number
  max2: number
}

type CompEntry = {
  minX: number
  maxX: number
  minY: number
  maxY: number
  minZ: number
  maxZ: number
  obb: ObbFrame
  closed: boolean
  need: number
  seen: Set<string>
  n0: Vec3Tuple | null
  hasNonCoplanar: boolean
  done: boolean
  surfTris: Float64Array | null
  surfTol: number
  surfTolSq: number
}

function dot3(a: Vec3Tuple, b: Vec3Tuple): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

function cross3(a: Vec3Tuple, b: Vec3Tuple): Vec3Tuple {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
}

function normalize3(v: Vec3Tuple): Vec3Tuple | null {
  const len = Math.hypot(v[0], v[1], v[2])
  return len > 1e-12 ? [v[0] / len, v[1] / len, v[2] / len] : null
}

function orthoBasis(primary: Vec3Tuple, secondary: Vec3Tuple): Basis3 | null {
  const u = normalize3(primary)
  if (!u) return null
  const proj = dot3(secondary, u)
  const v = normalize3([
    secondary[0] - proj * u[0],
    secondary[1] - proj * u[1],
    secondary[2] - proj * u[2],
  ])
  if (!v) return null
  const w = normalize3(cross3(u, v))
  return w ? [u, v, w] : null
}

function computeTightOBB(
  coords: Float64Array,
  dedupTris: Int32Array,
  triList: readonly number[],
  compDiag: number,
): ObbFrame {
  let maxAreaSq = -1
  let bestT = triList[0]!
  let bestNorm: Vec3Tuple = [1, 0, 0]
  const uniquePts: number[] = []
  const seenVert = new Set<number>()
  const triNormals: { areaSq: number; n: Vec3Tuple }[] = []

  for (let ti = 0; ti < triList.length; ti++) {
    const t = triList[ti]!
    const i0 = dedupTris[3 * t]!,
      i1 = dedupTris[3 * t + 1]!,
      i2 = dedupTris[3 * t + 2]!
    for (const vi of [i0, i1, i2]) {
      if (!seenVert.has(vi)) {
        seenVert.add(vi)
        uniquePts.push(coords[3 * vi]!, coords[3 * vi + 1]!, coords[3 * vi + 2]!)
      }
    }
    const ax = coords[3 * i0]!,
      ay = coords[3 * i0 + 1]!,
      az = coords[3 * i0 + 2]!
    const e1x = coords[3 * i1]! - ax,
      e1y = coords[3 * i1 + 1]! - ay,
      e1z = coords[3 * i1 + 2]! - az
    const e2x = coords[3 * i2]! - ax,
      e2y = coords[3 * i2 + 1]! - ay,
      e2z = coords[3 * i2 + 2]! - az
    const c = cross3([e1x, e1y, e1z], [e2x, e2y, e2z])
    const areaSq = dot3(c, c)
    if (areaSq <= 1e-24) continue
    const n = normalize3(c)!
    if (areaSq > maxAreaSq) {
      maxAreaSq = areaSq
      bestT = t
      bestNorm = n
    }
    if (triNormals.length < 64) triNormals.push({ areaSq, n })
  }

  const bases: Basis3[] = [
    [
      [1, 0, 0],
      [0, 1, 0],
      [0, 0, 1],
    ],
  ]
  const bi0 = dedupTris[3 * bestT]!,
    bi1 = dedupTris[3 * bestT + 1]!,
    bi2 = dedupTris[3 * bestT + 2]!
  for (const [u, v] of [
    [bi0, bi1],
    [bi1, bi2],
    [bi2, bi0],
  ] as const) {
    const edge: Vec3Tuple = [
      coords[3 * v]! - coords[3 * u]!,
      coords[3 * v + 1]! - coords[3 * u + 1]!,
      coords[3 * v + 2]! - coords[3 * u + 2]!,
    ]
    const b = orthoBasis(bestNorm, edge)
    if (b) bases.push(b)
  }
  let bestOrthScore = -1
  let bestOrthNorm: Vec3Tuple | null = null
  for (const rec of triNormals) {
    const d = Math.abs(dot3(bestNorm, rec.n))
    const orthScore = (1 - d * d) * (1 + 1e-3 * rec.areaSq)
    if (1 - d * d > 0.1 && orthScore > bestOrthScore) {
      bestOrthScore = orthScore
      bestOrthNorm = rec.n
    }
  }
  if (bestOrthNorm) {
    const b = orthoBasis(bestNorm, bestOrthNorm)
    if (b) bases.push(b)
  }

  let bestVol = Infinity
  let bestFrame: ObbFrame | null = null
  for (const [ax0, ax1, ax2] of bases) {
    let min0 = Infinity,
      max0 = -Infinity
    let min1 = Infinity,
      max1 = -Infinity
    let min2 = Infinity,
      max2 = -Infinity
    for (let k = 0; k < uniquePts.length; k += 3) {
      const x = uniquePts[k]!,
        y = uniquePts[k + 1]!,
        z = uniquePts[k + 2]!
      const p0 = x * ax0[0] + y * ax0[1] + z * ax0[2]
      const p1 = x * ax1[0] + y * ax1[1] + z * ax1[2]
      const p2 = x * ax2[0] + y * ax2[1] + z * ax2[2]
      if (p0 < min0) min0 = p0
      if (p0 > max0) max0 = p0
      if (p1 < min1) min1 = p1
      if (p1 > max1) max1 = p1
      if (p2 < min2) min2 = p2
      if (p2 > max2) max2 = p2
    }
    const vol = (max0 - min0) * (max1 - min1) * (max2 - min2)
    if (vol < bestVol) {
      bestVol = vol
      bestFrame = { ax0, ax1, ax2, min0, max0, min1, max1, min2, max2 }
    }
  }

  const obb = bestFrame!
  const eps = Math.max(1e-5, 0.01 * compDiag)
  obb.min0 -= eps
  obb.max0 += eps
  obb.min1 -= eps
  obb.max1 += eps
  obb.min2 -= eps
  obb.max2 += eps
  return obb
}

function pointToTriDistSq(
  px: number,
  py: number,
  pz: number,
  ax: number,
  ay: number,
  az: number,
  bx: number,
  by: number,
  bz: number,
  cx: number,
  cy: number,
  cz: number,
): number {
  const abx = bx - ax,
    aby = by - ay,
    abz = bz - az
  const acx = cx - ax,
    acy = cy - ay,
    acz = cz - az
  const apx = px - ax,
    apy = py - ay,
    apz = pz - az
  const d1 = abx * apx + aby * apy + abz * apz
  const d2 = acx * apx + acy * apy + acz * apz
  if (d1 <= 0 && d2 <= 0) return apx * apx + apy * apy + apz * apz

  const bpx = px - bx,
    bpy = py - by,
    bpz = pz - bz
  const d3 = abx * bpx + aby * bpy + abz * bpz
  const d4 = acx * bpx + acy * bpy + acz * bpz
  if (d3 >= 0 && d4 <= d3) return bpx * bpx + bpy * bpy + bpz * bpz

  const vc = d1 * d4 - d3 * d2
  if (vc <= 0 && d1 >= 0 && d3 <= 0) {
    const v = d1 / (d1 - d3)
    const dx = apx - v * abx,
      dy = apy - v * aby,
      dz = apz - v * abz
    return dx * dx + dy * dy + dz * dz
  }

  const cpx = px - cx,
    cpy = py - cy,
    cpz = pz - cz
  const d5 = abx * cpx + aby * cpy + abz * cpz
  const d6 = acx * cpx + acy * cpy + acz * cpz
  if (d6 >= 0 && d5 <= d6) return cpx * cpx + cpy * cpy + cpz * cpz

  const vb = d5 * d2 - d1 * d6
  if (vb <= 0 && d2 >= 0 && d6 <= 0) {
    const w = d2 / (d2 - d6)
    const dx = apx - w * acx,
      dy = apy - w * acy,
      dz = apz - w * acz
    return dx * dx + dy * dy + dz * dz
  }

  const va = d3 * d6 - d5 * d4
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
    const w = (d4 - d3) / (d4 - d3 + (d5 - d6))
    const dx = bpx - w * (cx - bx),
      dy = bpy - w * (cy - by),
      dz = bpz - w * (cz - bz)
    return dx * dx + dy * dy + dz * dz
  }

  const denom = 1 / (va + vb + vc || 1)
  const v = vb * denom
  const w = vc * denom
  const dx = apx - abx * v - acx * w
  const dy = apy - aby * v - acy * w
  const dz = apz - abz * v - acz * w
  return dx * dx + dy * dy + dz * dz
}

function pointNearComp(px: number, py: number, pz: number, r: CompEntry): boolean {
  const tris = r.surfTris!
  const tol = r.surfTol
  const tolSq = r.surfTolSq
  for (let i = 0; i < tris.length; i += 9) {
    const ax = tris[i]!,
      ay = tris[i + 1]!,
      az = tris[i + 2]!
    const bx = tris[i + 3]!,
      by = tris[i + 4]!,
      bz = tris[i + 5]!
    const cx = tris[i + 6]!,
      cy = tris[i + 7]!,
      cz = tris[i + 8]!
    if (
      px < Math.min(ax, bx, cx) - tol ||
      px > Math.max(ax, bx, cx) + tol ||
      py < Math.min(ay, by, cy) - tol ||
      py > Math.max(ay, by, cy) + tol ||
      pz < Math.min(az, bz, cz) - tol ||
      pz > Math.max(az, bz, cz) + tol
    ) {
      continue
    }
    if (pointToTriDistSq(px, py, pz, ax, ay, az, bx, by, bz, cx, cy, cz) <= tolSq) return true
  }
  return false
}

function insideObb(x: number, y: number, z: number, obb: ObbFrame): boolean {
  const p0 = x * obb.ax0[0] + y * obb.ax0[1] + z * obb.ax0[2]
  if (p0 < obb.min0 || p0 > obb.max0) return false
  const p1 = x * obb.ax1[0] + y * obb.ax1[1] + z * obb.ax1[2]
  if (p1 < obb.min1 || p1 > obb.max1) return false
  const p2 = x * obb.ax2[0] + y * obb.ax2[1] + z * obb.ax2[2]
  return p2 >= obb.min2 && p2 <= obb.max2
}

/** Verify each significant source component retains matching geometry inside its tight OBB & surface. */
export function preservesSolidComponents(
  srcTopo: MeshTopology,
  candGeo: THREE.BufferGeometry,
  matrix: THREE.Matrix4,
  workBudget?: WorkBudget,
): boolean {
  const eps = 1e-5
  const qEps = Math.max(1e-7, 1e-6 * srcTopo.diag)
  const ptKey = (p: THREE.Vector3) =>
    `${Math.round(p.x / qEps)},${Math.round(p.y / qEps)},${Math.round(p.z / qEps)}`

  const compTris: number[][] = Array.from({ length: srcTopo.components.length }, () => [])
  for (let t = 0; t < srcTopo.triComp.length; t++) compTris[srcTopo.triComp[t]!]!.push(t)

  const comps: CompEntry[] = []
  for (let ci = 0; ci < srcTopo.components.length; ci++) {
    const comp = srcTopo.components[ci]!
    if (comp.triCount < 4) continue
    const compDiag = Math.hypot(comp.maxX - comp.minX, comp.maxY - comp.minY, comp.maxZ - comp.minZ)
    if (compDiag < 0.002) continue
    const triList = compTris[ci]!
    const obb = computeTightOBB(srcTopo.coords, srcTopo.dedupTris, triList, compDiag)
    let surfTris: Float64Array | null = null
    if (triList.length <= 512) {
      surfTris = new Float64Array(triList.length * 9)
      for (let ti = 0; ti < triList.length; ti++) {
        const t = triList[ti]!
        const base = ti * 9
        for (let k = 0; k < 3; k++) {
          const vi = srcTopo.dedupTris[3 * t + k]!
          surfTris[base + 3 * k] = srcTopo.coords[3 * vi]!
          surfTris[base + 3 * k + 1] = srcTopo.coords[3 * vi + 1]!
          surfTris[base + 3 * k + 2] = srcTopo.coords[3 * vi + 2]!
        }
      }
    }
    const surfTol = Math.max(1e-4, 0.05 * compDiag)
    comps.push({
      minX: comp.minX - eps,
      maxX: comp.maxX + eps,
      minY: comp.minY - eps,
      maxY: comp.maxY + eps,
      minZ: comp.minZ - eps,
      maxZ: comp.maxZ + eps,
      obb,
      closed: comp.closed,
      need: comp.closed ? 4 : 1,
      seen: new Set(),
      n0: null,
      hasNonCoplanar: false,
      done: false,
      surfTris,
      surfTol,
      surfTolSq: surfTol * surfTol,
    })
  }
  if (!comps.length) return true
  if (comps.length > 4096) return false

  let activeCount = comps.length
  const useGrid = comps.length > 64
  const cellSize = Math.max(0.02, Math.min(2.0, 0.05 * srcTopo.diag))
  const large: CompEntry[] = useGrid ? [] : comps
  const buckets = useGrid ? new Map<string, CompEntry[]>() : null
  if (buckets) {
    for (const c of comps) {
      if (
        c.maxX - c.minX > 2 * cellSize ||
        c.maxY - c.minY > 2 * cellSize ||
        c.maxZ - c.minZ > 2 * cellSize
      ) {
        large.push(c)
        continue
      }
      const x0 = Math.floor(c.minX / cellSize),
        x1 = Math.floor(c.maxX / cellSize)
      const y0 = Math.floor(c.minY / cellSize),
        y1 = Math.floor(c.maxY / cellSize)
      const z0 = Math.floor(c.minZ / cellSize),
        z1 = Math.floor(c.maxZ / cellSize)
      for (let ix = x0; ix <= x1; ix++) {
        for (let iy = y0; iy <= y1; iy++) {
          for (let iz = z0; iz <= z1; iz++) {
            const key = `${ix},${iy},${iz}`
            let list = buckets.get(key)
            if (!list) {
              list = []
              buckets.set(key, list)
            }
            list.push(c)
          }
        }
      }
    }
  }

  let triSeen = 0
  let aborted = false
  forEachTransformedDrawnTriangle(candGeo, matrix, (a, b, c) => {
    triSeen++
    if ((triSeen & 4095) === 0 && consumeWork(workBudget, 4096, true)) {
      aborted = true
      return true
    }
    const cx = (a.x + b.x + c.x) / 3
    const cy = (a.y + b.y + c.y) / 3
    const cz = (a.z + b.z + c.z) / 3
    let triKey: string | undefined
    let triNorm: Vec3Tuple | undefined
    let degenerate = false

    const checkList = (list: CompEntry[] | undefined): boolean => {
      if (!list) return false
      for (let i = list.length - 1; i >= 0; i--) {
        const r = list[i]!
        if (r.done) {
          list[i] = list[list.length - 1]!
          list.pop()
          continue
        }
        if (
          cx < r.minX ||
          cx > r.maxX ||
          cy < r.minY ||
          cy > r.maxY ||
          cz < r.minZ ||
          cz > r.maxZ ||
          !insideObb(cx, cy, cz, r.obb)
        ) {
          continue
        }
        if (!triKey) {
          const ks = [ptKey(a), ptKey(b), ptKey(c)].sort()
          if (ks[0] === ks[1] || ks[1] === ks[2]) {
            degenerate = true
            return false
          }
          const cr = cross3([b.x - a.x, b.y - a.y, b.z - a.z], [c.x - a.x, c.y - a.y, c.z - a.z])
          const n = normalize3(cr)
          if (!n) {
            degenerate = true
            return false
          }
          triNorm = n
          triKey = `${ks[0]}|${ks[1]}|${ks[2]}`
        }
        if (r.seen.has(triKey)) continue
        if (r.surfTris) {
          if (consumeWork(workBudget, r.surfTris.length / 9, false)) {
            aborted = true
            return true
          }
          if (
            !pointNearComp(a.x, a.y, a.z, r) ||
            !pointNearComp(b.x, b.y, b.z, r) ||
            !pointNearComp(c.x, c.y, c.z, r)
          ) {
            continue
          }
        }
        r.seen.add(triKey)
        if (r.closed) {
          if (!r.n0) r.n0 = triNorm!
          else if (!r.hasNonCoplanar && Math.abs(dot3(r.n0, triNorm!)) < 0.999) {
            r.hasNonCoplanar = true
          }
        }
        if (r.seen.size >= r.need && (!r.closed || r.hasNonCoplanar)) {
          r.done = true
          activeCount--
          list[i] = list[list.length - 1]!
          list.pop()
          if (activeCount <= 0) return true
        }
      }
      return false
    }

    if (checkList(large) || aborted || degenerate || activeCount <= 0) {
      return aborted || activeCount <= 0
    }
    if (buckets) {
      const key = `${Math.floor(cx / cellSize)},${Math.floor(cy / cellSize)},${Math.floor(cz / cellSize)}`
      checkList(buckets.get(key))
    }
    return aborted || activeCount <= 0
  })
  return !aborted && activeCount === 0
}
