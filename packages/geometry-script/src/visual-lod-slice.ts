import * as THREE from 'three'
import {
  clipTriToSlab,
  forEachDrawnTriangle,
  isNonUniformMatrix,
  matrixMaxScale,
} from './visual-lod-axes'
import { buildScanCoords, triSpanAtLine } from './visual-lod-scanlines'
import { extractMeshTopology, getCachedTopology, type MeshTopology } from './visual-lod-topology'

export const THIN_MIN_COV = 0.74
export const THIN_MAX_GAP = 0.001
export const SOLID_MIN_COV = 0.22
export const SOLID_MAX_ENC = 0.002

type PlaneAxes = {
  uAxis: THREE.Vector3
  vAxis: THREE.Vector3
  nAxis: THREE.Vector3
}

type PlaneBounds = {
  minU: number
  maxU: number
  minV: number
  maxV: number
}

function componentNormalSpan(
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

function pushClampedFeat(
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

function sliceClosedComponent(
  topo: MeshTopology,
  compIdx: number,
  world: THREE.Matrix4 | undefined,
  axes: PlaneAxes,
  nPlane: number,
  bounds: PlaneBounds,
  featU: number[],
  featV: number[],
) {
  const projCache = new Map<number, [number, number, number]>()
  const we = world ? world.elements : null
  const coords = topo.coords
  const { uAxis, vAxis, nAxis } = axes
  const projVert = (vi: number): [number, number, number] => {
    let entry = projCache.get(vi)
    if (entry) return entry
    const lx = coords[3 * vi]!,
      ly = coords[3 * vi + 1]!,
      lz = coords[3 * vi + 2]!
    const x = we ? we[0]! * lx + we[4]! * ly + we[8]! * lz + we[12]! : lx
    const y = we ? we[1]! * lx + we[5]! * ly + we[9]! * lz + we[13]! : ly
    const z = we ? we[2]! * lx + we[6]! * ly + we[10]! * lz + we[14]! : lz
    entry = [
      x * uAxis.x + y * uAxis.y + z * uAxis.z,
      x * vAxis.x + y * vAxis.y + z * vAxis.z,
      x * nAxis.x + y * nAxis.y + z * nAxis.z,
    ]
    projCache.set(vi, entry)
    return entry
  }

  const uvSegs: number[] = []
  const vuSegs: number[] = []
  const { dedupTris, triComp } = topo
  for (let t = 0; t < triComp.length; t++) {
    if (triComp[t] !== compIdx) continue
    const pa = projVert(dedupTris[3 * t]!)
    const pb = projVert(dedupTris[3 * t + 1]!)
    const pc = projVert(dedupTris[3 * t + 2]!)
    const sa = pa[2] >= nPlane
    const sb = pb[2] >= nPlane
    const sc = pc[2] >= nPlane
    if (sa === sb && sb === sc) continue

    const hits: [number, number][] = []
    for (const [p0, s0, p1, s1] of [
      [pa, sa, pb, sb],
      [pb, sb, pc, sc],
      [pc, sc, pa, sa],
    ] as const) {
      if (s0 === s1) continue
      const pNeg = s0 ? p1 : p0
      const pPos = s0 ? p0 : p1
      const denom = pPos[2] - pNeg[2]
      const frac = denom === 0 || !Number.isFinite(denom) ? 0.5 : (nPlane - pNeg[2]) / denom
      hits.push([pNeg[0] + frac * (pPos[0] - pNeg[0]), pNeg[1] + frac * (pPos[1] - pNeg[1])])
    }
    if (hits.length !== 2) continue
    const [u0, v0] = hits[0]!
    const [u1, v1] = hits[1]!
    uvSegs.push(u0, v0, u1, v1)
    vuSegs.push(v0, u0, v1, u1)
    pushClampedFeat(u0, v0, bounds, featU, featV)
    pushClampedFeat(u1, v1, bounds, featU, featV)
  }
  return uvSegs.length ? { uvSegs, vuSegs } : null
}

function hasSliceMaterialBothSides(
  flushTris: readonly number[],
  sliceSegs: readonly (readonly number[])[],
  aVal: number,
  bVal: number,
  epsA: number,
  epsB: number,
): boolean {
  let below = false
  let above = false
  for (let t = 0; t < flushTris.length; t += 6) {
    const a0 = flushTris[t]!,
      b0 = flushTris[t + 1]!
    const a1 = flushTris[t + 2]!,
      b1 = flushTris[t + 3]!
    const a2 = flushTris[t + 4]!,
      b2 = flushTris[t + 5]!
    if (aVal < Math.min(a0, a1, a2) - epsA || aVal > Math.max(a0, a1, a2) + epsA) continue
    const [lo, hi] = triSpanAtLine(b0, a0, b1, a1, b2, a2, aVal, epsA)
    if (hi < lo) continue
    if (lo < bVal) below = true
    if (hi > bVal) above = true
    if (below && above) return true
  }
  for (const segs of sliceSegs) {
    const cross: number[] = []
    for (let i = 0; i < segs.length; i += 4) {
      const a0 = segs[i]!,
        b0 = segs[i + 1]!,
        a1 = segs[i + 2]!,
        b1 = segs[i + 3]!
      if (a0 >= aVal !== a1 >= aVal) cross.push(b0 + ((aVal - a0) / (a1 - a0)) * (b1 - b0))
    }
    cross.sort((x, y) => x - y)
    for (let i = 0; i + 1 < cross.length; i += 2) {
      if (cross[i]! < bVal - epsB) below = true
      if (cross[i + 1]! > bVal + epsB) above = true
      if (below && above) return true
    }
  }
  return false
}

type EnclosedGap = { b: number; g0: number; g1: number }
type AxisSpan = { minA: number; maxA: number; minB: number; maxB: number; minGap: number }
type SliceLayer = { flush: readonly number[]; slices: readonly (readonly number[])[] }

function scanlineMergedIntervals(
  layer: SliceLayer,
  lineB: number,
  s: AxisSpan,
  epsB: number,
): [number, number][] {
  const spanA = s.maxA - s.minA
  const mergeEps = Math.min(2e-4, 1e-4 * spanA)
  const minSegA = Math.min(1e-6, 1e-7 * spanA)
  const pairs: [number, number][] = []
  for (let t = 0; t < layer.flush.length; t += 6) {
    const a0 = layer.flush[t]!,
      b0 = layer.flush[t + 1]!,
      a1 = layer.flush[t + 2]!,
      b1 = layer.flush[t + 3]!,
      a2 = layer.flush[t + 4]!,
      b2 = layer.flush[t + 5]!
    if (lineB < Math.min(b0, b1, b2) - epsB || lineB > Math.max(b0, b1, b2) + epsB) continue
    const [rawLo, rawHi] = triSpanAtLine(a0, b0, a1, b1, a2, b2, lineB, epsB)
    const lo = Math.max(s.minA, rawLo),
      hi = Math.min(s.maxA, rawHi)
    if (hi > lo + minSegA) pairs.push([lo, hi])
  }
  for (const segs of layer.slices) {
    const cross: number[] = []
    for (let i = 0; i < segs.length; i += 4) {
      const a0 = segs[i]!,
        b0 = segs[i + 1]!,
        a1 = segs[i + 2]!,
        b1 = segs[i + 3]!
      if (b0 >= lineB !== b1 >= lineB) cross.push(a0 + ((lineB - b0) / (b1 - b0)) * (a1 - a0))
    }
    cross.sort((x, y) => x - y)
    for (let i = 0; i + 1 < cross.length; i += 2) {
      const lo = Math.max(s.minA, cross[i]!),
        hi = Math.min(s.maxA, cross[i + 1]!)
      if (hi > lo + minSegA) pairs.push([lo, hi])
    }
  }
  if (!pairs.length) return []
  pairs.sort((p, q) => p[0] - q[0])
  const merged: [number, number][] = [pairs[0]!]
  for (let i = 1; i < pairs.length; i++) {
    const last = merged[merged.length - 1]!,
      cur = pairs[i]!
    if (cur[0] <= last[1] + mergeEps) {
      if (cur[1] > last[1]) last[1] = cur[1]
    } else merged.push(cur)
  }
  return merged
}

function appendEnclosedGaps(
  layer: SliceLayer,
  s: AxisSpan,
  featB: readonly number[],
  seen: Set<string>,
  out: EnclosedGap[],
) {
  const spanA = s.maxA - s.minA,
    spanB = s.maxB - s.minB
  if (spanA <= 1e-6 || spanB <= 1e-6) return
  const epsB = 1e-9 * spanB
  const { lines } = buildScanCoords(layer.flush, s.minB, s.maxB, featB)
  for (let k = 0; k < lines.length; k++) {
    const lineB = lines[k]!
    const merged = scanlineMergedIntervals(layer, lineB, s, epsB)
    for (let j = 0; j + 1 < merged.length; j++) {
      const g0 = merged[j]![1],
        g1 = merged[j + 1]![0]
      if (g1 - g0 < s.minGap) continue
      const key = `${Math.round(lineB * 1e4)}:${Math.round(g0 * 1e4)}:${Math.round(g1 * 1e4)}`
      if (!seen.has(key)) {
        seen.add(key)
        out.push({ b: lineB, g0, g1 })
      }
    }
  }
}

function planeSealsApertures(
  apertures: readonly EnclosedGap[],
  comp: SliceLayer,
  combined: SliceLayer,
  s: AxisSpan,
): boolean {
  const spanA = s.maxA - s.minA,
    epsB = 1e-9 * (s.maxB - s.minB),
    sealTol = Math.min(5e-4, Math.max(1e-5, 2e-5 * spanA))
  for (const { b, g0, g1 } of apertures) {
    const compMerged = scanlineMergedIntervals(comp, b, s, epsB)
    const touchesG0 = compMerged.some(([lo, hi]) => lo <= g0 + sealTol && hi >= g0 - sealTol)
    const touchesG1 = compMerged.some(([lo, hi]) => lo <= g1 + sealTol && hi >= g1 - sealTol)
    if (!touchesG0 || !touchesG1) return false
    const merged = scanlineMergedIntervals(combined, b, s, epsB)
    let coveredUntil = g0
    for (const [lo, hi] of merged) {
      if (lo > coveredUntil + sealTol) return false
      if (hi > coveredUntil) coveredUntil = hi
      if (coveredUntil >= g1 - sealTol) break
    }
    if (g1 - coveredUntil > sealTol) return false
  }
  return true
}

function evalPlaneScanStats(layer: SliceLayer, s: AxisSpan, featB: readonly number[]) {
  const spanA = s.maxA - s.minA,
    spanB = s.maxB - s.minB
  if (spanA <= 1e-6 || spanB <= 1e-6) return { cov: 1, gap: 0, enc: 0 }
  const { lines, weights } = buildScanCoords(layer.flush, s.minB, s.maxB, featB)
  const epsA = 1e-9 * spanA,
    epsB = 1e-9 * spanB
  let cov = 0,
    gap = 0,
    enc = 0
  for (let k = 0; k < lines.length; k++) {
    const lineB = lines[k]!,
      wLine = weights[k]!
    const merged = scanlineMergedIntervals(layer, lineB, s, epsB)
    for (const [lo, hi] of merged) cov += ((hi - lo) / spanA) * wLine
    for (let j = 0; j + 1 < merged.length; j++) {
      const gw = merged[j + 1]![0] - merged[j]![1]
      if (gw >= s.minGap) {
        const gapContrib = (gw / spanA) * wLine
        gap += gapContrib
        const midA = 0.5 * (merged[j]![1] + merged[j + 1]![0])
        if (hasSliceMaterialBothSides(layer.flush, layer.slices, midA, lineB, epsA, epsB)) {
          enc += gapContrib
        }
      }
    }
  }
  return { cov, gap, enc }
}

function appendFlushSlabTris(
  meshes: readonly THREE.Mesh[],
  axes: PlaneAxes,
  nPlane: number,
  flushPad: number,
  bounds: PlaneBounds,
  flushUV: number[],
  flushVU: number[],
  featU: number[],
  featV: number[],
) {
  const { uAxis, vAxis, nAxis } = axes
  forEachDrawnTriangle(meshes, (a, b, c) => {
    for (const [pa, pb, pc] of clipTriToSlab(
      a,
      b,
      c,
      nAxis,
      nPlane - flushPad,
      nPlane + flushPad,
    )) {
      const u0 = pa.dot(uAxis),
        v0 = pa.dot(vAxis),
        u1 = pb.dot(uAxis),
        v1 = pb.dot(vAxis),
        u2 = pc.dot(uAxis),
        v2 = pc.dot(vAxis)
      if (
        Math.max(u0, u1, u2) < bounds.minU ||
        Math.min(u0, u1, u2) > bounds.maxU ||
        Math.max(v0, v1, v2) < bounds.minV ||
        Math.min(v0, v1, v2) > bounds.maxV
      ) {
        continue
      }
      if (Math.abs((u1 - u0) * (v2 - v0) - (v1 - v0) * (u2 - u0)) <= 1e-10) continue
      flushUV.push(u0, v0, u1, v1, u2, v2)
      flushVU.push(v0, u0, v1, u1, v2, u2)
      pushClampedFeat(u0, v0, bounds, featU, featV)
      pushClampedFeat(u1, v1, bounds, featU, featV)
      pushClampedFeat(u2, v2, bounds, featU, featV)
    }
    return false
  })
}

function collectClosedBackingInstances(
  solidBackingMeshes: readonly THREE.Mesh[],
  nAxis: THREE.Vector3,
  topoCache: Map<THREE.BufferGeometry, MeshTopology>,
  candidates: number[],
  minInterior: number,
  maxInterior: number,
) {
  const closed: {
    topo: MeshTopology
    compIdx: number
    world: THREE.Matrix4 | undefined
    minN: number
    maxN: number
  }[] = []
  const instMat = new THREE.Matrix4()
  const world = new THREE.Matrix4()
  for (const bm of solidBackingMeshes) {
    const inst = bm as THREE.InstancedMesh
    const count = inst.isInstancedMesh ? inst.count : 1
    if (count <= 0) continue
    const baseBmTopo = getCachedTopology(bm.geometry, topoCache)
    for (let k = 0; k < count; k++) {
      if (inst.isInstancedMesh) {
        inst.getMatrixAt(k, instMat)
        world.multiplyMatrices(bm.matrixWorld, instMat)
      } else world.copy(bm.matrixWorld)
      const scale = matrixMaxScale(world)
      if (!Number.isFinite(scale) || !(scale > 0)) continue
      const useWorld =
        isNonUniformMatrix(world) ||
        scale < 1e-4 ||
        scale > 1e4 ||
        baseBmTopo.diag < 1e-4 ||
        baseBmTopo.diag > 1e4
      const bmTopo = useWorld ? extractMeshTopology(bm.geometry, world) : baseBmTopo
      if (bmTopo.boundaryEdgeCount > 0 || bmTopo.nonManifoldEdges > 0) continue
      const clonedWorld = useWorld ? undefined : world.clone()
      for (let bi = 0; bi < bmTopo.components.length; bi++) {
        const comp = bmTopo.components[bi]!
        if (!comp.closed || comp.genus !== 0) continue
        const [bMinN, bMaxN] = componentNormalSpan(comp, clonedWorld, nAxis)
        if (bMinN > minInterior && bMinN < maxInterior) candidates.push(bMinN)
        if (bMaxN > minInterior && bMaxN < maxInterior) candidates.push(bMaxN)
        closed.push({ topo: bmTopo, compIdx: bi, world: clonedWorld, minN: bMinN, maxN: bMaxN })
      }
    }
  }
  return closed
}

/** Validate that at least one 3D cross-section plane physically seals every aperture against flush or straddling backing solids. */
export function isFaceSealedByBacking(
  uAxis: THREE.Vector3,
  vAxis: THREE.Vector3,
  nAxis: THREE.Vector3,
  compMesh: THREE.Mesh,
  solidBackingMeshes: readonly THREE.Mesh[],
  topoCache: Map<THREE.BufferGeometry, MeshTopology>,
): boolean {
  let minU = Infinity,
    maxU = -Infinity,
    minV = Infinity,
    maxV = -Infinity,
    minN = Infinity,
    maxN = -Infinity
  forEachDrawnTriangle([compMesh], (a, b, c) => {
    for (const p of [a, b, c]) {
      const u = p.dot(uAxis),
        v = p.dot(vAxis),
        n = p.dot(nAxis)
      if (u < minU) minU = u
      if (u > maxU) maxU = u
      if (v < minV) minV = v
      if (v > maxV) maxV = v
      if (n < minN) minN = n
      if (n > maxN) maxN = n
    }
    return false
  })

  const spanU = maxU - minU,
    spanV = maxV - minV,
    spanN = maxN - minN
  if (spanU <= 1e-6 || spanV <= 1e-6 || spanN <= 1e-5) return true

  const axes: PlaneAxes = { uAxis, vAxis, nAxis }
  const bounds: PlaneBounds = { minU, maxU, minV, maxV }
  const epsN = Math.min(Math.max(1e-5, 2e-6 * Math.max(spanU, spanV, spanN)), 0.02 * spanN)
  const flushPad = 2 * epsN
  const rawPlanes = [minN + epsN, maxN - epsN, 0.5 * (minN + maxN)]
  const closedBackings = collectClosedBackingInstances(
    solidBackingMeshes,
    nAxis,
    topoCache,
    rawPlanes,
    minN + epsN,
    maxN - epsN,
  )
  rawPlanes.sort((x, y) => x - y)
  const planes: number[] = []
  for (const p of rawPlanes) {
    if (!planes.length || p - planes[planes.length - 1]! > 2 * epsN) planes.push(p)
  }

  const baseCompTopo = getCachedTopology(compMesh.geometry, topoCache)
  const maxS = matrixMaxScale(compMesh.matrixWorld)
  const compUseWorld =
    isNonUniformMatrix(compMesh.matrixWorld) ||
    maxS < 1e-4 ||
    maxS > 1e4 ||
    baseCompTopo.diag < 1e-4 ||
    baseCompTopo.diag > 1e4
  const compTopo = compUseWorld
    ? extractMeshTopology(compMesh.geometry, compMesh.matrixWorld)
    : baseCompTopo
  const compWorld = compUseWorld ? undefined : compMesh.matrixWorld
  const compClosed = compTopo.boundaryEdgeCount === 0 && compTopo.nonManifoldEdges === 0
  const minGap = 0.001
  const strictEps = 1e-6 * spanN
  const spanH: AxisSpan = { minA: minU, maxA: maxU, minB: minV, maxB: maxV, minGap }
  const spanVAxis: AxisSpan = { minA: minV, maxA: maxV, minB: minU, maxB: maxU, minGap }

  const collectComp = (nS: number, pad: number) => {
    const flushUV: number[] = [],
      flushVU: number[] = [],
      featU: number[] = [],
      featV: number[] = [],
      uvSlices: number[][] = [],
      vuSlices: number[][] = []
    if (compClosed && pad < Infinity) {
      for (let ci = 0; ci < compTopo.components.length; ci++) {
        const s = sliceClosedComponent(compTopo, ci, compWorld, axes, nS, bounds, featU, featV)
        if (s) {
          uvSlices.push(s.uvSegs)
          vuSlices.push(s.vuSegs)
        }
      }
    } else {
      appendFlushSlabTris([compMesh], axes, nS, pad, bounds, flushUV, flushVU, featU, featV)
    }
    return { flushUV, flushVU, featU, featV, uvSlices, vuSlices }
  }

  const aperturesH: EnclosedGap[] = [],
    aperturesV: EnclosedGap[] = []
  const seenH = new Set<string>(),
    seenV = new Set<string>()
  const recordApertures = (nS: number, pad: number) => {
    const d = collectComp(nS, pad)
    appendEnclosedGaps({ flush: d.flushUV, slices: d.uvSlices }, spanH, d.featV, seenH, aperturesH)
    appendEnclosedGaps(
      { flush: d.flushVU, slices: d.vuSlices },
      spanVAxis,
      d.featU,
      seenV,
      aperturesV,
    )
  }
  recordApertures(0.5 * (minN + maxN), Infinity)
  for (const t of [0, 0.125, 0.25, 0.375, 0.5, 0.625, 0.75, 0.875, 1]) {
    recordApertures(t === 0 ? minN + epsN : t === 1 ? maxN - epsN : minN + t * spanN, flushPad)
  }
  if (!aperturesH.length && !aperturesV.length) return false

  for (const nPlane of planes) {
    const { flushUV, flushVU, featU, featV, uvSlices, vuSlices } = collectComp(nPlane, flushPad)
    const compH: SliceLayer = { flush: flushUV.slice(), slices: uvSlices.slice() }
    const compV: SliceLayer = { flush: flushVU.slice(), slices: vuSlices.slice() }
    appendFlushSlabTris(
      solidBackingMeshes,
      axes,
      nPlane,
      flushPad,
      bounds,
      flushUV,
      flushVU,
      featU,
      featV,
    )
    for (const cb of closedBackings) {
      if (cb.minN >= nPlane - strictEps || cb.maxN <= nPlane + strictEps) continue
      const s = sliceClosedComponent(
        cb.topo,
        cb.compIdx,
        cb.world,
        axes,
        nPlane,
        bounds,
        featU,
        featV,
      )
      if (s) {
        uvSlices.push(s.uvSegs)
        vuSlices.push(s.vuSegs)
      }
    }
    const combH: SliceLayer = { flush: flushUV, slices: uvSlices }
    const combV: SliceLayer = { flush: flushVU, slices: vuSlices }
    const hStats = evalPlaneScanStats(combH, spanH, featV)
    const vStats = evalPlaneScanStats(combV, spanVAxis, featU)
    if (
      Math.min(hStats.cov, vStats.cov) >= THIN_MIN_COV &&
      Math.max(hStats.gap, vStats.gap) < THIN_MAX_GAP &&
      Math.max(hStats.enc, vStats.enc) === 0 &&
      planeSealsApertures(aperturesH, compH, combH, spanH) &&
      planeSealsApertures(aperturesV, compV, combV, spanVAxis)
    ) {
      return true
    }
  }
  return false
}
