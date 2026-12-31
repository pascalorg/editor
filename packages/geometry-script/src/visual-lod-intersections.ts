import type * as THREE from 'three'

export type Vec3Tuple = [number, number, number]

/**
 * Bounds a check by counted operations, never by the clock: a build must get the same tiers, and
 * the same hashes, on a slow or busy machine as on a fast one.
 */
export type WorkBudget = {
  ops: number
  maxOps: number
  exhausted: boolean
}

export function createWorkBudget(maxOps: number): WorkBudget {
  return { ops: 0, maxOps, exhausted: false }
}

/** Charges `delta` operations; true once the budget is spent. Charge 0 to only ask. */
export function consumeWork(budget: WorkBudget | undefined, delta: number): boolean {
  if (!budget) return false
  budget.ops += delta
  if (budget.ops > budget.maxOps) budget.exhausted = true
  return budget.exhausted
}

type Seg2D = {
  u0: number
  v0: number
  u1: number
  v1: number
  minU: number
  maxU: number
  minV: number
  maxV: number
}

function makeSeg2D(u0: number, v0: number, u1: number, v1: number): Seg2D {
  return {
    u0,
    v0,
    u1,
    v1,
    minU: Math.min(u0, u1),
    maxU: Math.max(u0, u1),
    minV: Math.min(v0, v1),
    maxV: Math.max(v0, v1),
  }
}

function mergeCollinearSegments(segs: Seg2D[], qEps: number, span: number): Seg2D[] {
  const touchEps = Math.max(1e-7, 1e-5 * span)
  const cEps = Math.max(qEps, 10 * qEps)
  const buckets = new Map<
    string,
    { nx: number; ny: number; tx: number; ty: number; segs: Seg2D[] }
  >()
  for (const s of segs) {
    let dx = s.u1 - s.u0
    let dy = s.v1 - s.v0
    const len = Math.hypot(dx, dy)
    if (!(len > 0)) continue
    let tx = dx / len
    let ty = dy / len
    if (tx < -1e-9 || (Math.abs(tx) <= 1e-9 && ty < 0)) {
      tx = -tx
      ty = -ty
    }
    const nx = -ty
    const ny = tx
    const c = nx * s.u0 + ny * s.v0
    const key = `${Math.round(nx * 1e5)}:${Math.round(ny * 1e5)}:${Math.round(c / cEps)}`
    let b = buckets.get(key)
    if (!b) {
      b = { nx, ny, tx, ty, segs: [] }
      buckets.set(key, b)
    }
    b.segs.push(s)
  }

  const out: Seg2D[] = []
  for (const b of buckets.values()) {
    if (b.segs.length === 1) {
      out.push(b.segs[0]!)
      continue
    }
    const intervals = b.segs
      .map((s) => {
        const t0 = s.u0 * b.tx + s.v0 * b.ty
        const t1 = s.u1 * b.tx + s.v1 * b.ty
        const cOff = s.u0 * b.nx + s.v0 * b.ny
        return { lo: Math.min(t0, t1), hi: Math.max(t0, t1), cOff }
      })
      .sort((p, q) => p.lo - q.lo)
    const merged: { lo: number; hi: number; cOff: number }[] = [intervals[0]!]
    for (let i = 1; i < intervals.length; i++) {
      const last = merged[merged.length - 1]!
      const cur = intervals[i]!
      if (cur.lo <= last.hi + touchEps && Math.abs(cur.cOff - last.cOff) <= cEps) {
        if (cur.hi > last.hi) last.hi = cur.hi
      } else {
        merged.push(cur)
      }
    }
    for (const iv of merged) {
      out.push(
        makeSeg2D(
          iv.lo * b.tx + iv.cOff * b.nx,
          iv.lo * b.ty + iv.cOff * b.ny,
          iv.hi * b.tx + iv.cOff * b.nx,
          iv.hi * b.ty + iv.cOff * b.ny,
        ),
      )
    }
  }
  return out
}

/**
 * Extract 2D boundary and slice edges overlapping [minU, maxU] x [minV, maxV] and push
 * pairwise segment-segment intersection coordinates into featU / featV so scanlines
 * cannot step over rotated overlapping-plate gaps whose corners are not mesh vertices.
 */
export function append2DSegmentIntersections(
  trisUV: readonly number[],
  sliceSegs: readonly (readonly number[])[] | undefined,
  minU: number,
  maxU: number,
  minV: number,
  maxV: number,
  featU: number[],
  featV: number[],
  maxSegs = 4096,
  workBudget?: WorkBudget,
): boolean {
  const span = Math.max(maxU - minU, maxV - minV, 1e-6)
  const qEps = Math.min(1e-6, 1e-7 * span)
  const pad = Math.max(1e-4, 1e-4 * span)
  const pMinU = minU - pad
  const pMaxU = maxU + pad
  const pMinV = minV - pad
  const pMaxV = maxV + pad

  const ptKey = (u: number, v: number) =>
    `${Math.round((u - minU) / qEps)},${Math.round((v - minV) / qEps)}`
  const edgeCounts = new Map<
    string,
    { u0: number; v0: number; u1: number; v1: number; count: number }
  >()
  const addHalfEdge = (u0: number, v0: number, k0: string, u1: number, v1: number, k1: string) => {
    if (k0 === k1) return
    const forward = k0 < k1
    const key = forward ? `${k0}|${k1}` : `${k1}|${k0}`
    let rec = edgeCounts.get(key)
    if (!rec) {
      rec = forward ? { u0, v0, u1, v1, count: 0 } : { u0: u1, v0: v1, u1: u0, v1: v0, count: 0 }
      edgeCounts.set(key, rec)
    }
    rec.count += forward ? 1 : -1
  }

  let pendingTriOps = 0
  for (let t = 0, triIdx = 0; t < trisUV.length; t += 6, triIdx++) {
    pendingTriOps++
    if ((triIdx & 4095) === 0 && pendingTriOps > 0) {
      if (consumeWork(workBudget, pendingTriOps)) return false
      pendingTriOps = 0
    }
    const u0 = trisUV[t]!
    const v0 = trisUV[t + 1]!
    let u1 = trisUV[t + 2]!
    let v1 = trisUV[t + 3]!
    let u2 = trisUV[t + 4]!
    let v2 = trisUV[t + 5]!
    if (
      Math.max(u0, u1, u2) < pMinU ||
      Math.min(u0, u1, u2) > pMaxU ||
      Math.max(v0, v1, v2) < pMinV ||
      Math.min(v0, v1, v2) > pMaxV
    ) {
      continue
    }
    const cross = (u1 - u0) * (v2 - v0) - (v1 - v0) * (u2 - u0)
    if (Math.abs(cross) <= 1e-14) continue
    if (cross < 0) {
      const tu = u1
      const tv = v1
      u1 = u2
      v1 = v2
      u2 = tu
      v2 = tv
    }
    const k0 = ptKey(u0, v0)
    const k1 = ptKey(u1, v1)
    const k2 = ptKey(u2, v2)
    addHalfEdge(u0, v0, k0, u1, v1, k1)
    addHalfEdge(u1, v1, k1, u2, v2, k2)
    addHalfEdge(u2, v2, k2, u0, v0, k0)
  }
  if (pendingTriOps > 0 && consumeWork(workBudget, pendingTriOps)) return false

  const seenSegs = new Set<string>()
  let segs: Seg2D[] = []
  const pushSeg = (u0: number, v0: number, u1: number, v1: number) => {
    if (
      Math.max(u0, u1) < pMinU ||
      Math.min(u0, u1) > pMaxU ||
      Math.max(v0, v1) < pMinV ||
      Math.min(v0, v1) > pMaxV
    ) {
      return
    }
    const k0 = ptKey(u0, v0)
    const k1 = ptKey(u1, v1)
    if (k0 === k1) return
    const key = k0 < k1 ? `${k0}|${k1}` : `${k1}|${k0}`
    if (seenSegs.has(key)) return
    seenSegs.add(key)
    segs.push(makeSeg2D(u0, v0, u1, v1))
  }

  for (const rec of edgeCounts.values()) {
    if (rec.count !== 0) pushSeg(rec.u0, rec.v0, rec.u1, rec.v1)
  }
  if (sliceSegs) {
    for (const arr of sliceSegs) {
      for (let i = 0; i < arr.length; i += 4) {
        pushSeg(arr[i]!, arr[i + 1]!, arr[i + 2]!, arr[i + 3]!)
      }
    }
  }

  if (segs.length > 64) {
    segs = mergeCollinearSegments(segs, qEps, span)
  }
  if (segs.length > maxSegs) return false
  segs.sort((p, q) => p.minU - q.minU)

  const cTol = Math.max(1e-5, 1e-5 * span)
  const iMinU = minU - cTol
  const iMaxU = maxU + cTol
  const iMinV = minV - cTol
  const iMaxV = maxV + cTol
  const paramEps = 1e-6
  const maxPairs = 250_000
  let pairChecks = 0
  let pendingPairOps = 0

  for (let i = 0; i < segs.length; i++) {
    const a = segs[i]!
    const d1u = a.u1 - a.u0
    const d1v = a.v1 - a.v0
    const l1 = Math.hypot(d1u, d1v)
    if (!(l1 > 0)) continue
    for (let j = i + 1; j < segs.length; j++) {
      const b = segs[j]!
      if (b.minU > a.maxU + cTol) break
      if (a.maxV < b.minV - cTol || a.minV > b.maxV + cTol) continue
      if (++pairChecks > maxPairs) return false
      pendingPairOps++
      if ((pairChecks & 4095) === 0) {
        if (consumeWork(workBudget, pendingPairOps)) return false
        pendingPairOps = 0
      }
      const d2u = b.u1 - b.u0
      const d2v = b.v1 - b.v0
      const l2 = Math.hypot(d2u, d2v)
      if (!(l2 > 0)) continue
      const denom = d1u * d2v - d1v * d2u
      if (Math.abs(denom) <= 1e-10 * l1 * l2) continue
      const ru = b.u0 - a.u0
      const rv = b.v0 - a.v0
      const t = (ru * d2v - rv * d2u) / denom
      if (t < -paramEps || t > 1 + paramEps) continue
      const s = (ru * d1v - rv * d1u) / denom
      if (s < -paramEps || s > 1 + paramEps) continue
      const iu = a.u0 + t * d1u
      const iv = a.v0 + t * d1v
      if (iu >= iMinU && iu <= iMaxU && iv >= iMinV && iv <= iMaxV) {
        featU.push(Math.min(maxU, Math.max(minU, iu)))
        featV.push(Math.min(maxV, Math.max(minV, iv)))
      }
    }
  }
  if (pendingPairOps > 0 && consumeWork(workBudget, pendingPairOps)) return false
  return true
}

export type PlaneBounds = {
  minU: number
  maxU: number
  minV: number
  maxV: number
}

export function componentNormalSpan(
  comp: { minX: number; minY: number; minZ: number; maxX: number; maxY: number; maxZ: number },
  world: THREE.Matrix4 | undefined,
  nAxis: THREE.Vector3,
): [number, number] {
  const we = world ? world.elements : null
  let minN = Infinity
  let maxN = -Infinity
  for (const lx of [comp.minX, comp.maxX]) {
    for (const ly of [comp.minY, comp.maxY]) {
      for (const lz of [comp.minZ, comp.maxZ]) {
        const wx = we ? we[0]! * lx + we[4]! * ly + we[8]! * lz + we[12]! : lx
        const wy = we ? we[1]! * lx + we[5]! * ly + we[9]! * lz + we[13]! : ly
        const wz = we ? we[2]! * lx + we[6]! * ly + we[10]! * lz + we[14]! : lz
        const n = wx * nAxis.x + wy * nAxis.y + wz * nAxis.z
        if (n < minN) minN = n
        if (n > maxN) maxN = n
      }
    }
  }
  return [minN, maxN]
}

export function pushClampedFeat(
  u: number,
  v: number,
  bounds: PlaneBounds,
  featU: number[],
  featV: number[],
) {
  const eps = 1e-4
  if (
    u >= bounds.minU - eps &&
    u <= bounds.maxU + eps &&
    v >= bounds.minV - eps &&
    v <= bounds.maxV + eps
  ) {
    featU.push(Math.min(bounds.maxU, Math.max(bounds.minU, u)))
    featV.push(Math.min(bounds.maxV, Math.max(bounds.minV, v)))
  }
}

export function apertureOverlapBox(
  aperturesH: readonly { b: number; g0: number; g1: number }[],
  aperturesV: readonly { b: number; g0: number; g1: number }[],
  minU: number,
  maxU: number,
  minV: number,
  maxV: number,
): [number, number, number, number] {
  let u0 = Infinity
  let u1 = -Infinity
  let v0 = Infinity
  let v1 = -Infinity
  for (const ap of aperturesH) {
    if (ap.g0 < u0) u0 = ap.g0
    if (ap.g1 > u1) u1 = ap.g1
    if (ap.b < v0) v0 = ap.b
    if (ap.b > v1) v1 = ap.b
  }
  for (const ap of aperturesV) {
    if (ap.g0 < v0) v0 = ap.g0
    if (ap.g1 > v1) v1 = ap.g1
    if (ap.b < u0) u0 = ap.b
    if (ap.b > u1) u1 = ap.b
  }
  const maxSpan = Math.max(u1 - u0, v1 - v0, 0)
  const pad = Math.max(0.01, 0.05 * maxSpan)
  return [
    Math.max(minU, u0 - pad),
    Math.min(maxU, u1 + pad),
    Math.max(minV, v0 - pad),
    Math.min(maxV, v1 + pad),
  ]
}

function ptInTri2D(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
): boolean {
  const c0 = (bx - ax) * (py - ay) - (by - ay) * (px - ax)
  const c1 = (cx - bx) * (py - by) - (cy - by) * (px - bx)
  const c2 = (ax - cx) * (py - cy) - (ay - cy) * (px - cx)
  return (
    (c0 >= -1e-12 && c1 >= -1e-12 && c2 >= -1e-12) || (c0 <= 1e-12 && c1 <= 1e-12 && c2 <= 1e-12)
  )
}

function segsCross2D(
  p0x: number,
  p0y: number,
  p1x: number,
  p1y: number,
  q0x: number,
  q0y: number,
  q1x: number,
  q1y: number,
): boolean {
  const d1x = p1x - p0x,
    d1y = p1y - p0y
  const d2x = q1x - q0x,
    d2y = q1y - q0y
  const denom = d1x * d2y - d1y * d2x
  const rx = q0x - p0x,
    ry = q0y - p0y
  if (Math.abs(denom) <= 1e-14) {
    if (Math.abs(rx * d1y - ry * d1x) > 1e-12 * Math.hypot(d1x, d1y)) return false
    return (
      Math.max(p0x, p1x) >= Math.min(q0x, q1x) - 1e-12 &&
      Math.min(p0x, p1x) <= Math.max(q0x, q1x) + 1e-12 &&
      Math.max(p0y, p1y) >= Math.min(q0y, q1y) - 1e-12 &&
      Math.min(p0y, p1y) <= Math.max(q0y, q1y) + 1e-12
    )
  }
  const t = (rx * d2y - ry * d2x) / denom
  const s = (rx * d1y - ry * d1x) / denom
  return t >= -1e-9 && t <= 1 + 1e-9 && s >= -1e-9 && s <= 1 + 1e-9
}

export function segmentFreeOf2DTris(
  a0: number,
  b0: number,
  a1: number,
  b1: number,
  tris: readonly number[],
): boolean {
  const sMinA = Math.min(a0, a1) - 1e-9
  const sMaxA = Math.max(a0, a1) + 1e-9
  const sMinB = Math.min(b0, b1) - 1e-9
  const sMaxB = Math.max(b0, b1) + 1e-9
  for (let t = 0; t < tris.length; t += 6) {
    const x0 = tris[t]!,
      y0 = tris[t + 1]!
    const x1 = tris[t + 2]!,
      y1 = tris[t + 3]!
    const x2 = tris[t + 4]!,
      y2 = tris[t + 5]!
    if (
      Math.max(x0, x1, x2) < sMinA ||
      Math.min(x0, x1, x2) > sMaxA ||
      Math.max(y0, y1, y2) < sMinB ||
      Math.min(y0, y1, y2) > sMaxB
    ) {
      continue
    }
    if (
      ptInTri2D(a0, b0, x0, y0, x1, y1, x2, y2) ||
      ptInTri2D(a1, b1, x0, y0, x1, y1, x2, y2) ||
      segsCross2D(a0, b0, a1, b1, x0, y0, x1, y1) ||
      segsCross2D(a0, b0, a1, b1, x1, y1, x2, y2) ||
      segsCross2D(a0, b0, a1, b1, x2, y2, x0, y0)
    ) {
      return false
    }
  }
  return true
}
