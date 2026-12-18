import * as THREE from 'three'
import { clipTriToSlab } from './visual-lod-axes'
import { triSpanAtLine } from './visual-lod-scanlines'

export type Vec3Tuple = [number, number, number]

export type LoopFrame = {
  o: Vec3Tuple
  u: Vec3Tuple
  v: Vec3Tuple
  n: Vec3Tuple
}

type Chord = {
  scanB: number
  aLo: number
  aHi: number
  wLo: number
  wHi: number
}

const dot3 = (ax: number, ay: number, az: number, bx: number, by: number, bz: number) =>
  ax * bx + ay * by + az * bz

export function loopFrame2D(
  pts: readonly Vec3Tuple[],
  normal: readonly [number, number, number],
): LoopFrame {
  const o: Vec3Tuple = [pts[0]![0], pts[0]![1], pts[0]![2]]
  const nLen = Math.hypot(normal[0], normal[1], normal[2]) || 1
  const nx = normal[0] / nLen,
    ny = normal[1] / nLen,
    nz = normal[2] / nLen

  let bestUx = 0,
    bestUy = 0,
    bestUz = 0,
    bestLen2 = 0
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i]!,
      b = pts[(i + 1) % pts.length]!
    const ex = b[0] - a[0],
      ey = b[1] - a[1],
      ez = b[2] - a[2]
    const d = dot3(ex, ey, ez, nx, ny, nz)
    const px = ex - d * nx,
      py = ey - d * ny,
      pz = ez - d * nz
    const l2 = px * px + py * py + pz * pz
    if (l2 > bestLen2) {
      bestLen2 = l2
      bestUx = px
      bestUy = py
      bestUz = pz
    }
  }
  if (!(bestLen2 > 0)) {
    const rx = Math.abs(nx) < 0.9 ? 1 : 0,
      ry = Math.abs(nx) < 0.9 ? 0 : 1,
      rz = 0
    bestUx = ny * rz - nz * ry
    bestUy = nz * rx - nx * rz
    bestUz = nx * ry - ny * rx
    bestLen2 = bestUx * bestUx + bestUy * bestUy + bestUz * bestUz || 1
  }
  const uInv = 1 / Math.sqrt(bestLen2)
  const ux = bestUx * uInv,
    uy = bestUy * uInv,
    uz = bestUz * uInv
  // V = N x U so (U, V, N) is right-handed with U x V = N.
  const vx = ny * uz - nz * uy,
    vy = nz * ux - nx * uz,
    vz = nx * uy - ny * ux
  return { o, u: [ux, uy, uz], v: [vx, vy, vz], n: [nx, ny, nz] }
}

function projectPoly(pts: readonly Vec3Tuple[], frame: LoopFrame): Vec3Tuple[] {
  const { o, u, v, n } = frame
  return pts.map(([px, py, pz]) => {
    const dx = px - o[0],
      dy = py - o[1],
      dz = pz - o[2]
    return [
      dot3(dx, dy, dz, u[0], u[1], u[2]),
      dot3(dx, dy, dz, v[0], v[1], v[2]),
      dot3(dx, dy, dz, n[0], n[1], n[2]),
    ]
  })
}

function framePoint(frame: LoopFrame, uCoord: number, vCoord: number, wCoord: number): Vec3Tuple {
  const { o, u, v, n } = frame
  return [
    o[0] + uCoord * u[0] + vCoord * v[0] + wCoord * n[0],
    o[1] + uCoord * u[1] + vCoord * v[1] + wCoord * n[1],
    o[2] + uCoord * u[2] + vCoord * v[2] + wCoord * n[2],
  ]
}

export function polygonChordsAt(
  poly: readonly Vec3Tuple[],
  scanB: number,
  useUAsB: boolean,
): [number, number, number, number][] {
  const cross: [number, number][] = []
  const m = poly.length
  for (let i = 0; i < m; i++) {
    const p0 = poly[i]!,
      p1 = poly[(i + 1) % m]!
    const a0 = useUAsB ? p0[1] : p0[0],
      b0 = useUAsB ? p0[0] : p0[1],
      w0 = p0[2]
    const a1 = useUAsB ? p1[1] : p1[0],
      b1 = useUAsB ? p1[0] : p1[1],
      w1 = p1[2]
    if ((b0 <= scanB && b1 > scanB) || (b1 <= scanB && b0 > scanB)) {
      const t = (scanB - b0) / (b1 - b0)
      cross.push([a0 + t * (a1 - a0), w0 + t * (w1 - w0)])
    }
  }
  if (cross.length < 2) return []
  cross.sort((p, q) => p[0] - q[0])
  const chords: [number, number, number, number][] = []
  for (let j = 0; j + 1 < cross.length; j += 2) {
    const [aLo, wLo] = cross[j]!
    const [aHi, wHi] = cross[j + 1]!
    if (aHi > aLo + 1e-12) chords.push([aLo, aHi, wLo, wHi])
  }
  return chords
}

function uniqueSortedCoords(
  poly: readonly Vec3Tuple[],
  axisIdx: 0 | 1,
  minV: number,
  maxV: number,
): number[] {
  const span = maxV - minV
  const eps = 1e-9 * Math.max(1e-12, span)
  const raw = poly.map((p) => p[axisIdx]!).sort((a, b) => a - b)
  const uniq: number[] = []
  for (const val of raw) {
    if (!uniq.length || val - uniq[uniq.length - 1]! > eps) uniq.push(val)
  }
  return uniq
}

function collectSampleChords(
  poly: readonly Vec3Tuple[],
  useUAsB: boolean,
  minB: number,
  maxB: number,
): Chord[] {
  const uniq = uniqueSortedCoords(poly, useUAsB ? 0 : 1, minB, maxB)
  if (uniq.length < 2) return []
  const scans: number[] = []
  if (uniq.length === 2) {
    const span = uniq[1]! - uniq[0]!
    scans.push(uniq[0]! + 0.25 * span, uniq[0]! + 0.5 * span, uniq[0]! + 0.75 * span)
  } else {
    const slabs = uniq.length - 1
    let widest = 0
    for (let k = 1; k < slabs; k++) {
      if (uniq[k + 1]! - uniq[k]! > uniq[widest + 1]! - uniq[widest]!) widest = k
    }
    const stride = slabs > 7 ? Math.ceil(slabs / 7) : 1
    for (let k = 0; k < slabs; k += stride) {
      const lo = uniq[k]!,
        hi = uniq[k + 1]!
      if (slabs === 2 && k === widest) {
        scans.push(lo + (hi - lo) / 3, lo + (2 * (hi - lo)) / 3)
      } else {
        scans.push(0.5 * (lo + hi))
      }
    }
    if (slabs > 7 && scans.length < 7) {
      const lastMid = 0.5 * (uniq[slabs - 1]! + uniq[slabs]!)
      if (lastMid > scans[scans.length - 1]! + 1e-12) scans.push(lastMid)
    }
  }

  const out: Chord[] = []
  for (const scanB of scans) {
    for (const [aLo, aHi, wLo, wHi] of polygonChordsAt(poly, scanB, useUAsB)) {
      out.push({ scanB, aLo, aHi, wLo, wHi })
    }
  }
  return out
}

export function sampleLoopInterior2D(
  loopPts: readonly Vec3Tuple[],
  normal: readonly [number, number, number],
): { cx: number; cy: number; cz: number; diam: number; samples: Vec3Tuple[] } {
  const frame = loopFrame2D(loopPts, normal)
  const poly = projectPoly(loopPts, frame)
  let minU = Infinity,
    maxU = -Infinity,
    minV = Infinity,
    maxV = -Infinity
  for (const [u, v] of poly) {
    if (u < minU) minU = u
    if (u > maxU) maxU = u
    if (v < minV) minV = v
    if (v > maxV) maxV = v
  }
  const diam = Math.max(maxU - minU, maxV - minV)

  let useUAsB = false
  let chords = collectSampleChords(poly, false, minV, maxV)
  if (!chords.length) {
    useUAsB = true
    chords = collectSampleChords(poly, true, minU, maxU)
  }
  if (!chords.length) {
    let sx = 0,
      sy = 0,
      sz = 0
    for (const [x, y, z] of loopPts) {
      sx += x
      sy += y
      sz += z
    }
    const m = loopPts.length || 1
    const c: Vec3Tuple = [sx / m, sy / m, sz / m]
    return { cx: c[0], cy: c[1], cz: c[2], diam, samples: [c] }
  }

  const chordAt = (c: Chord, t: number): Vec3Tuple => {
    const a = c.aLo + t * (c.aHi - c.aLo)
    const w = c.wLo + t * (c.wHi - c.wLo)
    return useUAsB ? framePoint(frame, c.scanB, a, w) : framePoint(frame, a, c.scanB, w)
  }

  let widestIdx = 0
  for (let i = 1; i < chords.length; i++) {
    const c = chords[i]!,
      w = chords[widestIdx]!
    if (c.aHi - c.aLo > w.aHi - w.aLo) widestIdx = i
  }
  const primary = chordAt(chords[widestIdx]!, 0.5)
  const samples: Vec3Tuple[] = [primary]
  for (let i = 0; i < chords.length && samples.length < 9; i++) {
    if (i !== widestIdx) samples.push(chordAt(chords[i]!, 0.5))
  }
  const byWidth = [...chords.keys()].sort(
    (i, j) => chords[j]!.aHi - chords[j]!.aLo - (chords[i]!.aHi - chords[i]!.aLo),
  )
  for (const idx of byWidth) {
    if (samples.length >= 9) break
    samples.push(chordAt(chords[idx]!, 0.25))
    if (samples.length >= 9) break
    samples.push(chordAt(chords[idx]!, 0.75))
  }
  return { cx: primary[0], cy: primary[1], cz: primary[2], diam, samples }
}

export function holeProbeSealedBySolid(
  loopPts: readonly Vec3Tuple[],
  world: THREE.Matrix4 | undefined,
  worldNormal: THREE.Vector3,
  solidTris: Float64Array,
  flushTol: number,
  scaledDiam: number,
): boolean {
  if (loopPts.length < 3 || !solidTris.length) return false
  const we = world ? world.elements : null
  const pts: Vec3Tuple[] = loopPts.map(([lx, ly, lz]) =>
    we
      ? [
          we[0]! * lx + we[4]! * ly + we[8]! * lz + we[12]!,
          we[1]! * lx + we[5]! * ly + we[9]! * lz + we[13]!,
          we[2]! * lx + we[6]! * ly + we[10]! * lz + we[14]!,
        ]
      : [lx, ly, lz],
  )
  const frame = loopFrame2D(pts, [worldNormal.x, worldNormal.y, worldNormal.z])
  const poly = projectPoly(pts, frame)

  let minU = Infinity,
    maxU = -Infinity,
    minV = Infinity,
    maxV = -Infinity,
    minW = Infinity,
    maxW = -Infinity
  for (const [u, v, w] of poly) {
    if (u < minU) minU = u
    if (u > maxU) maxU = u
    if (v < minV) minV = v
    if (v > maxV) maxV = v
    if (w < minW) minW = w
    if (w > maxW) maxW = w
  }
  if (maxU - minU <= 1e-9 || maxV - minV <= 1e-9) return false

  let bx0 = Infinity,
    by0 = Infinity,
    bz0 = Infinity,
    bx1 = -Infinity,
    by1 = -Infinity,
    bz1 = -Infinity
  for (const [x, y, z] of pts) {
    if (x < bx0) bx0 = x
    if (x > bx1) bx1 = x
    if (y < by0) by0 = y
    if (y > by1) by1 = y
    if (z < bz0) bz0 = z
    if (z > bz1) bz1 = z
  }
  const pad = flushTol + 1e-4
  bx0 -= pad
  by0 -= pad
  bz0 -= pad
  bx1 += pad
  by1 += pad
  bz1 += pad

  const { o, u: uVec, v: vVec, n: nVec } = frame
  const nVecObj = new THREE.Vector3(nVec[0], nVec[1], nVec[2])
  const oDotN = dot3(o[0], o[1], o[2], nVec[0], nVec[1], nVec[2])
  const slabMin = oDotN + minW - flushTol
  const slabMax = oDotN + maxW + flushTol

  const ta = new THREE.Vector3(),
    tb = new THREE.Vector3(),
    tc = new THREE.Vector3()
  const solidUV: number[] = [],
    solidVU: number[] = [],
    featU: number[] = [],
    featV: number[] = []
  const featEps = 1e-6

  for (let i = 0; i < solidTris.length; i += 9) {
    const ax = solidTris[i]!,
      ay = solidTris[i + 1]!,
      az = solidTris[i + 2]!
    const bx = solidTris[i + 3]!,
      by = solidTris[i + 4]!,
      bz = solidTris[i + 5]!
    const cx = solidTris[i + 6]!,
      cy = solidTris[i + 7]!,
      cz = solidTris[i + 8]!
    if (
      Math.max(ax, bx, cx) < bx0 ||
      Math.min(ax, bx, cx) > bx1 ||
      Math.max(ay, by, cy) < by0 ||
      Math.min(ay, by, cy) > by1 ||
      Math.max(az, bz, cz) < bz0 ||
      Math.min(az, bz, cz) > bz1
    ) {
      continue
    }
    ta.set(ax, ay, az)
    tb.set(bx, by, bz)
    tc.set(cx, cy, cz)
    for (const [pa, pb, pc] of clipTriToSlab(ta, tb, tc, nVecObj, slabMin, slabMax)) {
      const u0 = dot3(pa.x - o[0], pa.y - o[1], pa.z - o[2], uVec[0], uVec[1], uVec[2])
      const v0 = dot3(pa.x - o[0], pa.y - o[1], pa.z - o[2], vVec[0], vVec[1], vVec[2])
      const u1 = dot3(pb.x - o[0], pb.y - o[1], pb.z - o[2], uVec[0], uVec[1], uVec[2])
      const v1 = dot3(pb.x - o[0], pb.y - o[1], pb.z - o[2], vVec[0], vVec[1], vVec[2])
      const u2 = dot3(pc.x - o[0], pc.y - o[1], pc.z - o[2], uVec[0], uVec[1], uVec[2])
      const v2 = dot3(pc.x - o[0], pc.y - o[1], pc.z - o[2], vVec[0], vVec[1], vVec[2])
      if (
        Math.max(u0, u1, u2) < minU ||
        Math.min(u0, u1, u2) > maxU ||
        Math.max(v0, v1, v2) < minV ||
        Math.min(v0, v1, v2) > maxV
      ) {
        continue
      }
      if (Math.abs((u1 - u0) * (v2 - v0) - (v1 - v0) * (u2 - u0)) <= 1e-12) continue
      solidUV.push(u0, v0, u1, v1, u2, v2)
      solidVU.push(v0, u0, v1, u1, v2, u2)
      for (const uu of [u0, u1, u2]) {
        if (uu >= minU - featEps && uu <= maxU + featEps) {
          featU.push(Math.min(maxU, Math.max(minU, uu)))
        }
      }
      for (const vv of [v0, v1, v2]) {
        if (vv >= minV - featEps && vv <= maxV + featEps) {
          featV.push(Math.min(maxV, Math.max(minV, vv)))
        }
      }
    }
  }
  if (!solidUV.length) return false

  for (const [u, v] of poly) {
    featU.push(u)
    featV.push(v)
  }

  const sealTol = Math.min(5e-4, Math.max(1e-5, 2e-5 * scaledDiam))
  const mergeEps = Math.min(1e-4, 1e-3 * scaledDiam)

  for (const [sTris, useUAsB, rawEvents, minA, maxA, minB, maxB] of [
    [solidUV, false, featV, minU, maxU, minV, maxV],
    [solidVU, true, featU, minV, maxV, minU, maxU],
  ] as const) {
    const spanA = maxA - minA,
      spanB = maxB - minB
    if (spanA <= 1e-9 || spanB <= 1e-9) continue
    const sorted = [...rawEvents].sort((a, b) => a - b)
    const dedupEps = Math.min(1e-5, 1e-4 * spanB)
    let edges: number[] = []
    for (const val of sorted) {
      if (!edges.length || val - edges[edges.length - 1]! > dedupEps) edges.push(val)
    }
    if (!edges.length || edges[0]! > minB + dedupEps) edges.unshift(minB)
    else edges[0] = minB
    if (edges[edges.length - 1]! < maxB - dedupEps) edges.push(maxB)
    else edges[edges.length - 1] = maxB

    if (edges.length - 1 > 512) {
      const coarse: number[] = [edges[0]!]
      const stepEps = spanB / 256
      for (let i = 1; i < edges.length - 1; i++) {
        const cur = edges[i]!,
          nxt = edges[i + 1]!
        if (nxt - cur < stepEps && coarse.length < 510) {
          if (cur > coarse[coarse.length - 1]!) coarse.push(cur)
          if (i + 1 < edges.length - 1 && nxt > coarse[coarse.length - 1]!) {
            coarse.push(nxt)
            i++
          }
        } else if (cur - coarse[coarse.length - 1]! >= stepEps) {
          coarse.push(cur)
        }
      }
      if (edges[edges.length - 1]! > coarse[coarse.length - 1]!) {
        coarse.push(edges[edges.length - 1]!)
      }
      edges = coarse
    }

    const lines: number[] = []
    const maxSlab = spanB / 16
    for (let k = 0; k + 1 < edges.length; k++) {
      const b0 = edges[k]!,
        b1 = edges[k + 1]!,
        w = b1 - b0
      if (w <= 1e-12 * spanB) continue
      const sub = Math.max(1, Math.ceil(w / maxSlab))
      const subW = w / sub
      for (let s = 0; s < sub; s++) lines.push(b0 + (s + 0.5) * subW)
    }

    const epsB = 1e-9 * spanB
    const epsA = Math.min(1e-6, 1e-7 * spanA)
    for (const lineB of lines) {
      const chords = polygonChordsAt(poly, lineB, useUAsB)
      if (!chords.length) continue
      const pairs: [number, number][] = []
      for (let t = 0; t < sTris.length; t += 6) {
        const a0 = sTris[t]!,
          b0 = sTris[t + 1]!
        const a1 = sTris[t + 2]!,
          b1 = sTris[t + 3]!
        const a2 = sTris[t + 4]!,
          b2 = sTris[t + 5]!
        if (lineB < Math.min(b0, b1, b2) - epsB || lineB > Math.max(b0, b1, b2) + epsB) continue
        const [rawLo, rawHi] = triSpanAtLine(a0, b0, a1, b1, a2, b2, lineB, epsB)
        const lo = Math.max(minA, rawLo),
          hi = Math.min(maxA, rawHi)
        if (hi > lo + epsA) pairs.push([lo, hi])
      }
      if (!pairs.length) return false
      pairs.sort((p, q) => p[0] - q[0])
      const merged: [number, number][] = [pairs[0]!]
      for (let i = 1; i < pairs.length; i++) {
        const last = merged[merged.length - 1]!,
          cur = pairs[i]!
        if (cur[0] <= last[1] + mergeEps) {
          if (cur[1] > last[1]) last[1] = cur[1]
        } else {
          merged.push(cur)
        }
      }
      for (const [g0, g1] of chords) {
        if (g1 - g0 <= sealTol) continue
        let coveredUntil = g0
        for (const [lo, hi] of merged) {
          if (lo > coveredUntil + sealTol) return false
          if (hi > coveredUntil) coveredUntil = hi
          if (coveredUntil >= g1 - sealTol) break
        }
        if (g1 - coveredUntil > sealTol) return false
      }
    }
  }
  return true
}
