import * as THREE from 'three'
import { getCachedTopology, type MeshTopology } from './visual-lod-topology'

const PHI = 0.6180339887498949

export function collectFeatureScanCoords(
  coverMeshes: readonly THREE.Mesh[],
  uAxis: THREE.Vector3,
  vAxis: THREE.Vector3,
  nAxis: THREE.Vector3,
  minU: number,
  maxU: number,
  minV: number,
  maxV: number,
  minN: number,
  maxN: number,
  padN: number,
  clipBox?: THREE.Box3,
  topoCache?: Map<THREE.BufferGeometry, MeshTopology>,
): { featU: number[]; featV: number[] } {
  const featU: number[] = []
  const featV: number[] = []
  const eps = 1e-4
  const pt = new THREE.Vector3()
  const instance = new THREE.Matrix4()
  const world = new THREE.Matrix4()
  for (const mesh of coverMeshes) {
    const topo = getCachedTopology(mesh.geometry, topoCache)
    if (!topo.featureVertexIds.length) continue
    const instanced = mesh as THREE.InstancedMesh
    const instances = instanced.isInstancedMesh ? instanced.count : 1
    for (let k = 0; k < instances; k++) {
      if (instanced.isInstancedMesh) {
        instanced.getMatrixAt(k, instance)
        world.multiplyMatrices(mesh.matrixWorld, instance)
      } else {
        world.copy(mesh.matrixWorld)
      }
      for (let i = 0; i < topo.featureVertexIds.length; i++) {
        const vi = topo.featureVertexIds[i]!
        pt.set(topo.coords[3 * vi]!, topo.coords[3 * vi + 1]!, topo.coords[3 * vi + 2]!)
        pt.applyMatrix4(world)
        if (
          clipBox &&
          (pt.x < clipBox.min.x - eps ||
            pt.x > clipBox.max.x + eps ||
            pt.y < clipBox.min.y - eps ||
            pt.y > clipBox.max.y + eps ||
            pt.z < clipBox.min.z - eps ||
            pt.z > clipBox.max.z + eps)
        ) {
          continue
        }
        if (padN < Infinity) {
          const n = pt.dot(nAxis)
          if (n < minN - padN || n > maxN + padN) continue
        }
        const u = pt.dot(uAxis)
        const v = pt.dot(vAxis)
        if (u < minU - eps || u > maxU + eps || v < minV - eps || v > maxV + eps) continue
        featU.push(Math.min(maxU, Math.max(minU, u)))
        featV.push(Math.min(maxV, Math.max(minV, v)))
      }
    }
  }
  return { featU, featV }
}

export function collectLocalFeatureScanCoords(
  uAxis: THREE.Vector3,
  vAxis: THREE.Vector3,
  topo: MeshTopology,
  clipBox?: THREE.Box3,
): { featU: number[]; featV: number[] } {
  const featU: number[] = []
  const featV: number[] = []
  const eps = 1e-4
  for (let i = 0; i < topo.featureVertexIds.length; i++) {
    const vi = topo.featureVertexIds[i]!
    const x = topo.coords[3 * vi]!
    const y = topo.coords[3 * vi + 1]!
    const z = topo.coords[3 * vi + 2]!
    if (
      clipBox &&
      (x < clipBox.min.x - eps ||
        x > clipBox.max.x + eps ||
        y < clipBox.min.y - eps ||
        y > clipBox.max.y + eps ||
        z < clipBox.min.z - eps ||
        z > clipBox.max.z + eps)
    ) {
      continue
    }
    featU.push(x * uAxis.x + y * uAxis.y + z * uAxis.z)
    featV.push(x * vAxis.x + y * vAxis.y + z * vAxis.z)
  }
  return { featU, featV }
}

export function triSpanAtLine(
  a0: number,
  b0: number,
  a1: number,
  b1: number,
  a2: number,
  b2: number,
  lineB: number,
  epsB: number,
): [number, number] {
  let lo = Infinity
  let hi = -Infinity
  const edge = (xa: number, ya: number, xb: number, yb: number) => {
    if (Math.abs(ya - yb) <= epsB) {
      if (Math.abs(ya - lineB) <= epsB) {
        if (xa < lo) lo = xa
        if (xa > hi) hi = xa
        if (xb < lo) lo = xb
        if (xb > hi) hi = xb
      }
    } else if ((ya - lineB) * (yb - lineB) <= 0) {
      const x = xa + ((lineB - ya) / (yb - ya)) * (xb - xa)
      if (x < lo) lo = x
      if (x > hi) hi = x
    }
  }
  edge(a0, b0, a1, b1)
  edge(a1, b1, a2, b2)
  edge(a2, b2, a0, b0)
  return [lo, hi]
}

export function hasMaterialBothSides(
  tris: readonly number[],
  aVal: number,
  bVal: number,
  epsA: number,
) {
  let below = false
  let above = false
  for (let t = 0; t < tris.length; t += 6) {
    const a0 = tris[t]!
    const b0 = tris[t + 1]!
    const a1 = tris[t + 2]!
    const b1 = tris[t + 3]!
    const a2 = tris[t + 4]!
    const b2 = tris[t + 5]!
    if (aVal < Math.min(a0, a1, a2) - epsA || aVal > Math.max(a0, a1, a2) + epsA) continue
    const [lo, hi] = triSpanAtLine(b0, a0, b1, a1, b2, a2, aVal, epsA)
    if (hi < lo) continue
    if (lo < bVal) below = true
    if (hi > bVal) above = true
    if (below && above) return true
  }
  return false
}

// Build exact vertex-event slabs along axis B so periodic narrow slits of any pitch cannot alias.
export function buildScanCoords(
  tris: readonly number[],
  minB: number,
  maxB: number,
  eventCoords?: readonly number[],
) {
  const spanB = maxB - minB
  const raw: number[] = [minB, maxB]
  if (eventCoords && eventCoords.length > 0) {
    for (let i = 0; i < eventCoords.length; i++) {
      raw.push(Math.min(maxB, Math.max(minB, eventCoords[i]!)))
    }
  } else {
    for (let t = 0; t < tris.length; t += 6) {
      raw.push(
        Math.min(maxB, Math.max(minB, tris[t + 1]!)),
        Math.min(maxB, Math.max(minB, tris[t + 3]!)),
        Math.min(maxB, Math.max(minB, tris[t + 5]!)),
      )
    }
  }
  raw.sort((x, y) => x - y)

  const dedupEps = Math.min(1e-4, 1e-4 * spanB)
  let edges: number[] = []
  for (let i = 0; i < raw.length; i++) {
    const v = raw[i]!
    if (!edges.length || v - edges[edges.length - 1]! > dedupEps) edges.push(v)
  }
  if (edges[edges.length - 1]! < maxB - 1e-7 * spanB) {
    if (maxB - edges[edges.length - 1]! <= dedupEps && edges.length > 1) {
      edges[edges.length - 1] = maxB
    } else {
      edges.push(maxB)
    }
  }

  if (edges.length - 1 > 4096) {
    const coarse: number[] = [edges[0]!]
    const stepEps = spanB / 2048
    for (let i = 1; i < edges.length - 1; i++) {
      const cur = edges[i]!
      const next = edges[i + 1]!
      // Retain closely spaced pairs so narrow openings are not stepped over during coarsening.
      if (next - cur < stepEps && coarse.length < 4094) {
        if (cur > coarse[coarse.length - 1]!) coarse.push(cur)
        if (i + 1 < edges.length - 1 && next > coarse[coarse.length - 1]!) {
          coarse.push(next)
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

  // Fallback to stratified scanlines only if event coarsening yielded >4096 slabs.
  if (edges.length - 1 > 4096) {
    const fallbackCount = 512
    const lines = new Float64Array(fallbackCount)
    const weights = new Float64Array(fallbackCount)
    for (let k = 0; k < fallbackCount; k++) {
      lines[k] = minB + ((k + 0.15 + 0.7 * ((k * PHI) % 1)) / fallbackCount) * spanB
      weights[k] = 1 / fallbackCount
    }
    return { lines, weights }
  }

  const maxSlab = spanB / 32
  const lineList: number[] = []
  const weightList: number[] = []
  for (let j = 0; j + 1 < edges.length; j++) {
    const b0 = edges[j]!
    const b1 = edges[j + 1]!
    const w = b1 - b0
    if (w <= 1e-9 * spanB) continue
    const sub = Math.max(1, Math.ceil(w / maxSlab))
    if (sub === 1 && w <= Math.min(0.02, 0.1 * spanB) && edges.length <= 512) {
      lineList.push(b0 + 0.1 * w, b0 + 0.5 * w, b0 + 0.9 * w)
      weightList.push((0.25 * w) / spanB, (0.5 * w) / spanB, (0.25 * w) / spanB)
    } else {
      const subW = w / sub
      for (let s = 0; s < sub; s++) {
        lineList.push(b0 + (s + 0.5) * subW)
        weightList.push(subW / spanB)
      }
    }
  }
  return {
    lines: Float64Array.from(lineList),
    weights: Float64Array.from(weightList),
  }
}

export function evalScanlines(
  tris: readonly number[],
  minA: number,
  maxA: number,
  minB: number,
  maxB: number,
  lines: Float64Array,
): [number, number][][]
export function evalScanlines(
  tris: readonly number[],
  minA: number,
  maxA: number,
  minB: number,
  maxB: number,
  lines: Float64Array,
  deadlineMs: number | undefined,
): [number, number][][] | null
export function evalScanlines(
  tris: readonly number[],
  minA: number,
  maxA: number,
  minB: number,
  maxB: number,
  lines: Float64Array,
  deadlineMs?: number,
): [number, number][][] | null {
  const spanA = maxA - minA
  const spanB = maxB - minB
  const scanCount = lines.length
  const buckets: number[][] = Array.from({ length: scanCount }, () => [])
  const epsB = 1e-9 * spanB
  const minSegA = Math.min(1e-6, 1e-7 * spanA)

  const lowerBound = (val: number) => {
    let lo = 0
    let hi = scanCount
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (lines[mid]! < val) lo = mid + 1
      else hi = mid
    }
    return lo
  }

  for (let t = 0; t < tris.length; t += 6) {
    if (deadlineMs && t > 0 && t % 24576 === 0 && performance.now() > deadlineMs) return null
    const a0 = tris[t]!
    const b0 = tris[t + 1]!
    const a1 = tris[t + 2]!
    const b1 = tris[t + 3]!
    const a2 = tris[t + 4]!
    const b2 = tris[t + 5]!
    const tMinB = Math.min(b0, b1, b2)
    const tMaxB = Math.max(b0, b1, b2)
    for (let k = lowerBound(tMinB - epsB); k < scanCount && lines[k]! <= tMaxB + epsB; k++) {
      const [rawLo, rawHi] = triSpanAtLine(a0, b0, a1, b1, a2, b2, lines[k]!, epsB)
      const lo = Math.max(minA, rawLo)
      const hi = Math.min(maxA, rawHi)
      if (hi > lo + minSegA) buckets[k]!.push(lo, hi)
    }
  }

  const mergeEps = Math.min(2e-4, 1e-4 * spanA)
  const merged: [number, number][][] = []
  for (let k = 0; k < scanCount; k++) {
    const raw = buckets[k]!
    if (!raw.length) {
      merged.push([])
      continue
    }
    const pairs: [number, number][] = []
    for (let i = 0; i < raw.length; i += 2) pairs.push([raw[i]!, raw[i + 1]!])
    pairs.sort((p, q) => p[0] - q[0])
    const out: [number, number][] = [pairs[0]!]
    for (let i = 1; i < pairs.length; i++) {
      const last = out[out.length - 1]!
      const cur = pairs[i]!
      if (cur[0] <= last[1] + mergeEps) {
        if (cur[1] > last[1]) last[1] = cur[1]
      } else {
        out.push(cur)
      }
    }
    merged.push(out)
  }
  return merged
}

export function aggregateScanlines(
  lines: Float64Array,
  weights: Float64Array,
  merged: readonly (readonly [number, number][])[],
  tris: readonly number[],
  span: number,
  minGap: number,
  checkEnclosed: boolean,
  deadlineMs?: number,
) {
  const epsA = 1e-9 * span
  let cov = 0
  let gap = 0
  let enc = 0
  for (let k = 0; k < merged.length; k++) {
    if (deadlineMs && (k & 15) === 0 && performance.now() > deadlineMs) {
      return { cov: 0, gap: 1, enc: 1 }
    }
    const ivs = merged[k]!
    const lineCoord = lines[k]!
    const wLine = weights[k]!
    for (const [lo, hi] of ivs) cov += ((hi - lo) / span) * wLine
    for (let j = 0; j + 1 < ivs.length; j++) {
      const gLo = ivs[j]![1]
      const gHi = ivs[j + 1]![0]
      const w = gHi - gLo
      if (w >= minGap) {
        const gapContrib = (w / span) * wLine
        gap += gapContrib
        if (
          checkEnclosed &&
          enc < 0.002 &&
          hasMaterialBothSides(tris, 0.5 * (gLo + gHi), lineCoord, epsA)
        ) {
          enc += gapContrib
        }
      }
    }
  }
  return { cov, gap, enc }
}

function intervalOverlapLength(
  gLo: number,
  gHi: number,
  ivs: readonly (readonly [number, number])[],
): number {
  let len = 0
  for (const [lo, hi] of ivs) {
    const a = Math.max(gLo, lo)
    const b = Math.min(gHi, hi)
    if (b > a) len += b - a
  }
  return len
}

type ScanGap = {
  id: number
  lo: number
  hi: number
  open: number
  sealed: number
  enclosed: boolean
}

export function faceOpeningSealedRatio(
  srcTris: readonly number[],
  candTris: readonly number[],
  minA: number,
  maxA: number,
  minB: number,
  maxB: number,
  minGap: number,
  checkEnclosed: boolean,
  eventCoords?: readonly number[],
  trackEnclosed = false,
): {
  srcOpen: number
  sealedRatio: number
  sealedCompCount: number
  maxCompSealedRatio: number
  enclosedOpenCompCount: number
} {
  const spanA = maxA - minA
  if (spanA <= 1e-6 || maxB - minB <= 1e-6) {
    return {
      srcOpen: 0,
      sealedRatio: 0,
      sealedCompCount: 0,
      maxCompSealedRatio: 0,
      enclosedOpenCompCount: 0,
    }
  }
  const { lines, weights } = buildScanCoords(srcTris, minB, maxB, eventCoords)
  const srcIvs = evalScanlines(srcTris, minA, maxA, minB, maxB, lines)
  const candIvs = evalScanlines(candTris, minA, maxA, minB, maxB, lines)
  const epsA = 1e-9 * spanA
  let srcOpen = 0
  let sealed = 0

  const allGaps: ScanGap[] = []
  const parent: number[] = []
  const find = (x: number): number => {
    let cur = x
    while (parent[cur] !== cur) {
      parent[cur] = parent[parent[cur]!]!
      cur = parent[cur]!
    }
    return cur
  }
  const unite = (a: number, b: number) => {
    const ra = find(a)
    const rb = find(b)
    if (ra !== rb) parent[ra] = rb
  }

  let prevRow: ScanGap[] = []
  for (let k = 0; k < lines.length; k++) {
    const ivs = srcIvs[k]!
    const cIvs = candIvs[k]!
    const lineCoord = lines[k]!
    const wLine = weights[k]!
    const row: ScanGap[] = []
    for (let j = 0; j + 1 < ivs.length; j++) {
      const gLo = ivs[j]![1]
      const gHi = ivs[j + 1]![0]
      const gw = gHi - gLo
      if (gw < minGap) continue
      const enclosed =
        checkEnclosed || trackEnclosed
          ? hasMaterialBothSides(srcTris, 0.5 * (gLo + gHi), lineCoord, epsA)
          : false
      if (checkEnclosed && !enclosed) {
        continue
      }
      const openContrib = (gw / spanA) * wLine
      const sealedContrib = (intervalOverlapLength(gLo, gHi, cIvs) / spanA) * wLine
      srcOpen += openContrib
      sealed += sealedContrib
      const gap: ScanGap = {
        id: allGaps.length,
        lo: gLo,
        hi: gHi,
        open: openContrib,
        sealed: sealedContrib,
        enclosed,
      }
      allGaps.push(gap)
      parent.push(gap.id)
      row.push(gap)
    }
    for (const g of row) {
      for (const pg of prevRow) {
        if (Math.min(g.hi, pg.hi) > Math.max(g.lo, pg.lo)) unite(g.id, pg.id)
      }
    }
    prevRow = row
  }

  const compTotals = new Map<number, { open: number; sealed: number; enclosed: boolean }>()
  for (const g of allGaps) {
    const r = find(g.id)
    let tot = compTotals.get(r)
    if (!tot) {
      tot = { open: 0, sealed: 0, enclosed: true }
      compTotals.set(r, tot)
    }
    tot.open += g.open
    tot.sealed += g.sealed
    if (!g.enclosed) tot.enclosed = false
  }

  let sealedCompCount = 0
  let enclosedOpenCompCount = 0
  let maxCompSealedRatio = 0
  for (const tot of compTotals.values()) {
    if (tot.open <= 0) continue
    if (tot.enclosed) enclosedOpenCompCount++
    const ratio = tot.sealed / tot.open
    if (ratio > maxCompSealedRatio) maxCompSealedRatio = ratio
    if (ratio >= 0.75) sealedCompCount++
  }

  return {
    srcOpen,
    sealedRatio: srcOpen > 0 ? sealed / srcOpen : 0,
    sealedCompCount,
    maxCompSealedRatio,
    enclosedOpenCompCount,
  }
}
