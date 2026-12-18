import * as THREE from 'three'
import {
  clipTriToSlab,
  type EigenAxis,
  forEachDrawnTriangle,
  isThinAxes,
  principalAxes,
  type TriVisitor,
  triangleOverlapsBox,
} from './visual-lod-axes'
import {
  append2DSegmentIntersections,
  consumeWork,
  type Vec3Tuple,
  type WorkBudget,
} from './visual-lod-intersections'
import {
  aggregateScanlines,
  buildScanCoords,
  collectFeatureScanCoords,
  collectLocalFeatureScanCoords,
  evalScanlines,
  faceOpeningSealedRatio,
} from './visual-lod-scanlines'
import {
  isFaceSealedByBacking,
  SOLID_MAX_ENC,
  SOLID_MIN_COV,
  THIN_MAX_GAP,
  THIN_MIN_COV,
} from './visual-lod-slice'
import { extractMeshTopology, type MeshTopology } from './visual-lod-topology'

export { SOLID_MAX_ENC, SOLID_MIN_COV, THIN_MAX_GAP, THIN_MIN_COV }

export function collectProjectedTris(
  eachTri: (visit: TriVisitor) => void,
  uAxis: THREE.Vector3,
  vAxis: THREE.Vector3,
  clipBox?: THREE.Box3,
) {
  let minU = Infinity
  let maxU = -Infinity
  let minV = Infinity
  let maxV = -Infinity
  const uv: number[] = []
  const vu: number[] = []
  eachTri((a, b, c) => {
    if (clipBox && !triangleOverlapsBox(a, b, c, clipBox, 0)) return false
    const u0 = a.dot(uAxis),
      v0 = a.dot(vAxis)
    const u1 = b.dot(uAxis),
      v1 = b.dot(vAxis)
    const u2 = c.dot(uAxis),
      v2 = c.dot(vAxis)
    if (u0 < minU) minU = u0
    if (u0 > maxU) maxU = u0
    if (u1 < minU) minU = u1
    if (u1 > maxU) maxU = u1
    if (u2 < minU) minU = u2
    if (u2 > maxU) maxU = u2
    if (v0 < minV) minV = v0
    if (v0 > maxV) maxV = v0
    if (v1 < minV) minV = v1
    if (v1 > maxV) maxV = v1
    if (v2 < minV) minV = v2
    if (v2 > maxV) maxV = v2
    if (Math.abs((u1 - u0) * (v2 - v0) - (v1 - v0) * (u2 - u0)) <= 1e-10) return false
    uv.push(u0, v0, u1, v1, u2, v2)
    vu.push(v0, u0, v1, u1, v2, u2)
    return false
  })
  return { uv, vu, minU, maxU, minV, maxV, spanU: maxU - minU, spanV: maxV - minV }
}

export function faceStats(
  uAxis: THREE.Vector3,
  vAxis: THREE.Vector3,
  nAxis: THREE.Vector3,
  boundsMeshes: readonly THREE.Mesh[],
  coverMeshes: readonly THREE.Mesh[],
  clipBox?: THREE.Box3,
  checkEnclosed = false,
  topoCache?: Map<THREE.BufferGeometry, MeshTopology>,
  workBudget?: WorkBudget,
  exemptPolePolys?: readonly (readonly Vec3Tuple[])[],
): { cov: number; gapFrac: number; encFrac: number } {
  let minU = Infinity
  let maxU = -Infinity
  let minV = Infinity
  let maxV = -Infinity
  let minN = Infinity
  let maxN = -Infinity

  forEachDrawnTriangle(boundsMeshes, (a, b, c) => {
    if (clipBox && !triangleOverlapsBox(a, b, c, clipBox)) return false
    for (const p of [a, b, c]) {
      const u = p.dot(uAxis)
      const v = p.dot(vAxis)
      const n = p.dot(nAxis)
      if (u < minU) minU = u
      if (u > maxU) maxU = u
      if (v < minV) minV = v
      if (v > maxV) maxV = v
      if (n < minN) minN = n
      if (n > maxN) maxN = n
    }
    return false
  })

  const spanU = maxU - minU
  const spanV = maxV - minV
  const spanN = maxN - minN
  if (spanU <= 1e-6 || spanV <= 1e-6) return { cov: 1, gapFrac: 0, encFrac: 0 }

  // Include only flush/intersecting solids in the bounds slab so detached backing cannot hide oblique paths.
  if (consumeWork(workBudget, 0, true)) return { cov: 0, gapFrac: 1, encFrac: 1 }
  const padN =
    coverMeshes === boundsMeshes ? Infinity : Math.max(1e-4, 1e-5 * Math.max(spanU, spanV, spanN))
  const clipCoverToBox = Boolean(clipBox && coverMeshes === boundsMeshes)
  const trisUV: number[] = []
  const trisVU: number[] = []
  const pushProjectedSlab = (pa: THREE.Vector3, pb: THREE.Vector3, pc: THREE.Vector3) => {
    const parts =
      padN < Infinity
        ? clipTriToSlab(pa, pb, pc, nAxis, minN - padN, maxN + padN)
        : ([[pa, pb, pc]] as const)
    for (const [ta, tb, tc] of parts) {
      const u0 = ta.dot(uAxis),
        v0 = ta.dot(vAxis),
        u1 = tb.dot(uAxis),
        v1 = tb.dot(vAxis),
        u2 = tc.dot(uAxis),
        v2 = tc.dot(vAxis)
      if (
        Math.max(u0, u1, u2) < minU ||
        Math.min(u0, u1, u2) > maxU ||
        Math.max(v0, v1, v2) < minV ||
        Math.min(v0, v1, v2) > maxV
      ) {
        continue
      }
      if (Math.abs((u1 - u0) * (v2 - v0) - (v1 - v0) * (u2 - u0)) <= 1e-10) continue
      trisUV.push(u0, v0, u1, v1, u2, v2)
      trisVU.push(v0, u0, v1, u1, v2, u2)
    }
  }
  let triSeen = 0
  let timedOut = false
  forEachDrawnTriangle(coverMeshes, (a, b, c) => {
    triSeen++
    if ((triSeen & 4095) === 0 && consumeWork(workBudget, 4096 * 8, true)) {
      timedOut = true
      return true
    }
    if (clipCoverToBox && clipBox && !triangleOverlapsBox(a, b, c, clipBox)) return false
    pushProjectedSlab(a, b, c)
    return false
  })
  if (timedOut || consumeWork(workBudget, (triSeen & 4095) * 8, true)) {
    return { cov: 0, gapFrac: 1, encFrac: 1 }
  }
  if (exemptPolePolys?.length) {
    const cVec = new THREE.Vector3(),
      va = new THREE.Vector3(),
      vb = new THREE.Vector3()
    for (const poly of exemptPolePolys) {
      if (poly.length < 3) continue
      let cx = 0,
        cy = 0,
        cz = 0
      for (const [px, py, pz] of poly) {
        cx += px
        cy += py
        cz += pz
      }
      cVec.set(cx / poly.length, cy / poly.length, cz / poly.length)
      for (let i = 0; i < poly.length; i++) {
        const [ax, ay, az] = poly[i]!
        const [bx, by, bz] = poly[(i + 1) % poly.length]!
        pushProjectedSlab(cVec, va.set(ax, ay, az), vb.set(bx, by, bz))
      }
    }
  }

  const { featU, featV } = collectFeatureScanCoords(
    coverMeshes,
    uAxis,
    vAxis,
    nAxis,
    minU,
    maxU,
    minV,
    maxV,
    minN,
    maxN,
    padN,
    clipCoverToBox ? clipBox : undefined,
    topoCache,
  )
  if (
    checkEnclosed &&
    trisUV.length > 0 &&
    (trisUV.length / 6 > 65536 ||
      !append2DSegmentIntersections(
        trisUV,
        undefined,
        minU,
        maxU,
        minV,
        maxV,
        featU,
        featV,
        4096,
        workBudget,
      ))
  ) {
    return { cov: 0, gapFrac: 1, encFrac: 1 }
  }
  const hCoords = buildScanCoords(trisUV, minV, maxV, featV)
  const vCoords = buildScanCoords(trisVU, minU, maxU, featU)
  const hMerged = evalScanlines(trisUV, minU, maxU, minV, maxV, hCoords.lines, workBudget)
  if (!hMerged) return { cov: 0, gapFrac: 1, encFrac: 1 }
  const vMerged = evalScanlines(trisVU, minV, maxV, minU, maxU, vCoords.lines, workBudget)
  if (!vMerged) return { cov: 0, gapFrac: 1, encFrac: 1 }
  const minGap = 0.001
  const hStats = aggregateScanlines(
    hCoords.lines,
    hCoords.weights,
    hMerged,
    trisUV,
    minU,
    maxU,
    minGap,
    checkEnclosed,
    workBudget,
  )
  if (workBudget?.exhausted) return { cov: 0, gapFrac: 1, encFrac: 1 }
  const vStats = aggregateScanlines(
    vCoords.lines,
    vCoords.weights,
    vMerged,
    trisVU,
    minV,
    maxV,
    minGap,
    checkEnclosed,
    workBudget,
  )
  if (workBudget?.exhausted) return { cov: 0, gapFrac: 1, encFrac: 1 }

  return {
    cov: Math.min(hStats.cov, vStats.cov),
    gapFrac: Math.max(hStats.gap, vStats.gap),
    encFrac: Math.max(hStats.enc, vStats.enc),
  }
}

export function thinCovered(
  uAxis: THREE.Vector3,
  vAxis: THREE.Vector3,
  nAxis: THREE.Vector3,
  boundsMeshes: readonly THREE.Mesh[],
  coverMeshes: readonly THREE.Mesh[],
  clipBox?: THREE.Box3,
  topoCache?: Map<THREE.BufferGeometry, MeshTopology>,
  workBudget?: WorkBudget,
): boolean {
  const stats = faceStats(
    uAxis,
    vAxis,
    nAxis,
    boundsMeshes,
    coverMeshes,
    clipBox,
    true,
    topoCache,
    workBudget,
  )
  return stats.cov >= THIN_MIN_COV && stats.gapFrac < THIN_MAX_GAP && stats.encFrac === 0
}

export function countMeshEnclosedOpenings(
  compMesh: THREE.Mesh,
  axes: readonly EigenAxis[],
  thin: boolean,
  workBudget?: WorkBudget,
): { maxEnclosed: number; faceEnclosed: number[]; timedOut: boolean } {
  const pairs: readonly [number, number][] = thin
    ? [[2, 1]]
    : [
        [2, 1],
        [2, 0],
        [1, 0],
      ]
  const compTopo = extractMeshTopology(compMesh.geometry)
  const faceEnclosed: number[] = []
  let maxEnclosed = 0
  for (const [iu, iv] of pairs) {
    const uAxis = axes[iu]!.axis
    const vAxis = axes[iv]!.axis
    const proj = collectProjectedTris((v) => forEachDrawnTriangle([compMesh], v), uAxis, vAxis)
    if (proj.spanU <= 1e-6 || proj.spanV <= 1e-6) {
      faceEnclosed.push(0)
      continue
    }
    const minGap = 0.001
    const { featU, featV } = collectLocalFeatureScanCoords(uAxis, vAxis, compTopo)
    const h = faceOpeningSealedRatio(
      proj.uv,
      [],
      proj.minU,
      proj.maxU,
      proj.minV,
      proj.maxV,
      minGap,
      false,
      featV,
      true,
      workBudget,
    )
    if (h.timedOut) return { maxEnclosed: 0, faceEnclosed, timedOut: true }
    const v = faceOpeningSealedRatio(
      proj.vu,
      [],
      proj.minV,
      proj.maxV,
      proj.minU,
      proj.maxU,
      minGap,
      false,
      featU,
      true,
      workBudget,
    )
    if (v.timedOut) return { maxEnclosed: 0, faceEnclosed, timedOut: true }
    const enclosed = Math.max(h.enclosedOpenCompCount, v.enclosedOpenCompCount)
    faceEnclosed.push(enclosed)
    if (enclosed > maxEnclosed) maxEnclosed = enclosed
  }
  return { maxEnclosed, faceEnclosed, timedOut: false }
}

/** Reject solid backing unless a 3D cross-section plane physically seals every interior tunnel against flush or straddling backing solids. */
export function isGenusComponentBacked(
  compMesh: THREE.Mesh,
  compGenus: number,
  solidBackingMeshes: readonly THREE.Mesh[],
  topoCache: Map<THREE.BufferGeometry, MeshTopology>,
  workBudget?: WorkBudget,
): boolean {
  if (!solidBackingMeshes.length) return false
  const axes = principalAxes([compMesh])
  if (!axes) return true
  const thin = isThinAxes(axes)
  const { maxEnclosed, faceEnclosed, timedOut } = countMeshEnclosedOpenings(
    compMesh,
    axes,
    thin,
    workBudget,
  )
  if (timedOut || maxEnclosed < compGenus) return false

  const combined = [compMesh, ...solidBackingMeshes]
  if (thin) {
    return isFaceSealedByBacking(
      axes[2]!.axis,
      axes[1]!.axis,
      axes[0]!.axis,
      compMesh,
      solidBackingMeshes,
      topoCache,
    )
  }
  const triples: readonly [number, number, number][] = [
    [2, 1, 0],
    [2, 0, 1],
    [1, 0, 2],
  ]
  for (let idx = 0; idx < triples.length; idx++) {
    const [iu, iv, in_] = triples[idx]!
    const uAxis = axes[iu]!.axis,
      vAxis = axes[iv]!.axis,
      nAxis = axes[in_]!.axis
    if (faceEnclosed[idx]! > 0) {
      if (!isFaceSealedByBacking(uAxis, vAxis, nAxis, compMesh, solidBackingMeshes, topoCache)) {
        return false
      }
    } else {
      const stats = faceStats(
        uAxis,
        vAxis,
        nAxis,
        [compMesh],
        combined,
        undefined,
        true,
        topoCache,
        workBudget,
      )
      if (stats.cov < SOLID_MIN_COV || stats.encFrac > SOLID_MAX_ENC) return false
    }
  }
  return true
}
