import * as THREE from 'three'
import {
  computePrincipalAxes,
  drawnTriangleCount,
  type EigenAxis,
  forEachDrawnTriangle,
  forEachTransformedDrawnTriangle,
  isThinAxes,
  meshRepresentativeMatrices,
  principalAxes,
  triangleOverlapsBox,
} from './visual-lod-axes'
import {
  buildComponentMesh,
  hasUnbackedTopologicalOpenings,
  preservesTopologicalOpenings,
} from './visual-lod-raycheck'
import {
  aggregateScanlines,
  buildScanCoords,
  collectFeatureScanCoords,
  collectLocalFeatureScanCoords,
  evalScanlines,
  faceOpeningSealedRatio,
} from './visual-lod-scanlines'
import { drawRangeWindow, extractMeshTopology, type MeshTopology } from './visual-lod-topology'

export { drawRangeWindow }

const _a = new THREE.Vector3()
const _ab = new THREE.Vector3()
const _ac = new THREE.Vector3()
const _cross = new THREE.Vector3()

const THIN_MIN_COV = 0.74
const THIN_MAX_GAP = 0.001
const SOLID_MIN_COV = 0.22
const SOLID_MAX_ENC = 0.002

function faceStats(
  uAxis: THREE.Vector3,
  vAxis: THREE.Vector3,
  nAxis: THREE.Vector3,
  boundsMeshes: readonly THREE.Mesh[],
  coverMeshes: readonly THREE.Mesh[],
  clipBox?: THREE.Box3,
  checkEnclosed = false,
  topoCache?: Map<THREE.BufferGeometry, MeshTopology>,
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

  // When checking a thin cluster against all meshes, include backing solids near its normal slab.
  const padN = coverMeshes === boundsMeshes ? Infinity : Math.max(0.04, spanN)
  const clipCoverToBox = Boolean(clipBox && coverMeshes === boundsMeshes)
  const trisUV: number[] = []
  const trisVU: number[] = []
  forEachDrawnTriangle(coverMeshes, (a, b, c) => {
    if (clipCoverToBox && clipBox && !triangleOverlapsBox(a, b, c, clipBox)) return false
    if (padN < Infinity) {
      const n0 = a.dot(nAxis)
      const n1 = b.dot(nAxis)
      const n2 = c.dot(nAxis)
      if (Math.max(n0, n1, n2) < minN - padN || Math.min(n0, n1, n2) > maxN + padN) return false
    }
    const u0 = a.dot(uAxis)
    const v0 = a.dot(vAxis)
    const u1 = b.dot(uAxis)
    const v1 = b.dot(vAxis)
    const u2 = c.dot(uAxis)
    const v2 = c.dot(vAxis)
    if (
      Math.max(u0, u1, u2) < minU ||
      Math.min(u0, u1, u2) > maxU ||
      Math.max(v0, v1, v2) < minV ||
      Math.min(v0, v1, v2) > maxV
    ) {
      return false
    }
    if (Math.abs((u1 - u0) * (v2 - v0) - (v1 - v0) * (u2 - u0)) <= 1e-10) return false
    trisUV.push(u0, v0, u1, v1, u2, v2)
    trisVU.push(v0, u0, v1, u1, v2, u2)
    return false
  })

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
  const hCoords = buildScanCoords(trisUV, minV, maxV, featV)
  const vCoords = buildScanCoords(trisVU, minU, maxU, featU)
  const hMerged = evalScanlines(trisUV, minU, maxU, minV, maxV, hCoords.lines)
  const vMerged = evalScanlines(trisVU, minV, maxV, minU, maxU, vCoords.lines)
  const minGap = Math.max(0.001, 2.5e-4 * Math.max(spanU, spanV))
  const hStats = aggregateScanlines(
    hCoords.lines,
    hCoords.weights,
    hMerged,
    trisUV,
    spanU,
    minGap,
    checkEnclosed,
  )
  const vStats = aggregateScanlines(
    vCoords.lines,
    vCoords.weights,
    vMerged,
    trisVU,
    spanV,
    minGap,
    checkEnclosed,
  )

  return {
    cov: Math.min(hStats.cov, vStats.cov),
    gapFrac: Math.max(hStats.gap, vStats.gap),
    encFrac: Math.max(hStats.enc, vStats.enc),
  }
}

function projectTransformedPair(
  srcGeo: THREE.BufferGeometry,
  candGeo: THREE.BufferGeometry,
  matrix: THREE.Matrix4,
  uAxis: THREE.Vector3,
  vAxis: THREE.Vector3,
  clipBox?: THREE.Box3,
) {
  let minU = Infinity,
    maxU = -Infinity,
    minV = Infinity,
    maxV = -Infinity
  const srcUV: number[] = []
  const srcVU: number[] = []
  forEachTransformedDrawnTriangle(srcGeo, matrix, (a, b, c) => {
    if (clipBox && !triangleOverlapsBox(a, b, c, clipBox, 0)) return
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
    if (Math.abs((u1 - u0) * (v2 - v0) - (v1 - v0) * (u2 - u0)) <= 1e-10) return
    srcUV.push(u0, v0, u1, v1, u2, v2)
    srcVU.push(v0, u0, v1, u1, v2, u2)
  })
  const spanU = maxU - minU
  const spanV = maxV - minV
  if (spanU <= 1e-6 || spanV <= 1e-6) return null
  const candUV: number[] = []
  const candVU: number[] = []
  forEachTransformedDrawnTriangle(candGeo, matrix, (a, b, c) => {
    if (clipBox && !triangleOverlapsBox(a, b, c, clipBox, 0)) return
    const u0 = a.dot(uAxis),
      v0 = a.dot(vAxis)
    const u1 = b.dot(uAxis),
      v1 = b.dot(vAxis)
    const u2 = c.dot(uAxis),
      v2 = c.dot(vAxis)
    if (Math.abs((u1 - u0) * (v2 - v0) - (v1 - v0) * (u2 - u0)) <= 1e-10) return
    candUV.push(u0, v0, u1, v1, u2, v2)
    candVU.push(v0, u0, v1, u1, v2, u2)
  })
  return { srcUV, srcVU, candUV, candVU, minU, maxU, minV, maxV, spanU, spanV }
}

function checkProjectedOpenings(
  srcGeo: THREE.BufferGeometry,
  candGeo: THREE.BufferGeometry,
  matrix: THREE.Matrix4,
  srcTopo: MeshTopology,
  axes: readonly EigenAxis[],
  thin: boolean,
  checkAggRatio: boolean,
  trackEnclosed: boolean,
  clipBox?: THREE.Box3,
): { ok: boolean; maxEnclosed: number } {
  const pairs: readonly [number, number][] = thin
    ? [[2, 1]]
    : [
        [2, 1],
        [2, 0],
        [1, 0],
      ]
  let maxEnclosed = 0
  for (const [iu, iv] of pairs) {
    const uAxis = axes[iu]!.axis
    const vAxis = axes[iv]!.axis
    const proj = projectTransformedPair(srcGeo, candGeo, matrix, uAxis, vAxis, clipBox)
    if (!proj) continue
    const minGap = Math.max(0.001, 2.5e-4 * Math.max(proj.spanU, proj.spanV))
    const { featU, featV } = collectLocalFeatureScanCoords(uAxis, vAxis, srcTopo, clipBox)
    for (const [sTris, cTris, minA, maxA, minB, maxB, events] of [
      [proj.srcUV, proj.candUV, proj.minU, proj.maxU, proj.minV, proj.maxV, featV],
      [proj.srcVU, proj.candVU, proj.minV, proj.maxV, proj.minU, proj.maxU, featU],
    ] as const) {
      const { srcOpen, sealedRatio, sealedCompCount, enclosedOpenCompCount } =
        faceOpeningSealedRatio(
          sTris,
          cTris,
          minA,
          maxA,
          minB,
          maxB,
          minGap,
          !thin,
          events,
          trackEnclosed,
        )
      if ((checkAggRatio && srcOpen >= 0.001 && sealedRatio > 0.18) || sealedCompCount > 0) {
        return { ok: false, maxEnclosed }
      }
      if (enclosedOpenCompCount > maxEnclosed) maxEnclosed = enclosedOpenCompCount
    }
  }
  return { ok: true, maxEnclosed }
}

/** Reject simplified mid-tier candidates when decimation seals >18% of openings or collapses any individual hole. */
export function preservesMeshOpenings(
  source: THREE.Mesh,
  candidate: THREE.Mesh,
  sourceGeometry: THREE.BufferGeometry = source.geometry,
): boolean {
  for (const matrix of meshRepresentativeMatrices(source)) {
    const axes = computePrincipalAxes((v) =>
      forEachTransformedDrawnTriangle(sourceGeometry, matrix, v),
    )
    if (!axes) continue
    const thin = isThinAxes(axes)
    const srcTopo = extractMeshTopology(sourceGeometry, matrix)
    if (!preservesTopologicalOpenings(sourceGeometry, candidate.geometry, matrix, srcTopo, false)) {
      return false
    }
    const singleGenus = srcTopo.manifoldGenus >= 1 && srcTopo.components.length === 1
    const globalCheck = checkProjectedOpenings(
      sourceGeometry,
      candidate.geometry,
      matrix,
      srcTopo,
      axes,
      thin,
      true,
      singleGenus,
    )
    if (!globalCheck.ok) return false
    if (singleGenus && (!thin || globalCheck.maxEnclosed < srcTopo.manifoldGenus)) {
      if (
        !preservesTopologicalOpenings(sourceGeometry, candidate.geometry, matrix, srcTopo, true)
      ) {
        return false
      }
    }
    if (srcTopo.components.length >= 2) {
      const scanAll = srcTopo.components.length <= 64
      const genusCount = scanAll ? 0 : srcTopo.components.filter((c) => c.genus >= 1).length
      if (!scanAll && genusCount > 256) {
        if (
          !preservesTopologicalOpenings(sourceGeometry, candidate.geometry, matrix, srcTopo, true)
        ) {
          return false
        }
      } else {
        let hasHiddenGenus = false
        let solidMesh: THREE.Mesh | null | undefined
        const emptyCache = new Map<THREE.BufferGeometry, MeshTopology>()
        const compBox = new THREE.Box3()
        for (let ci = 0; ci < srcTopo.components.length; ci++) {
          const comp = srcTopo.components[ci]!
          if (comp.triCount < 4 || (!scanAll && comp.genus < 1)) continue
          compBox.min.set(comp.minX - 1e-3, comp.minY - 1e-3, comp.minZ - 1e-3)
          compBox.max.set(comp.maxX + 1e-3, comp.maxY + 1e-3, comp.maxZ + 1e-3)
          const cAxes = computePrincipalAxes((v) =>
            forEachTransformedDrawnTriangle(sourceGeometry, matrix, (a, b, c) => {
              if (triangleOverlapsBox(a, b, c, compBox, 0)) return v(a, b, c)
            }),
          )
          if (!cAxes) continue
          const compCheck = checkProjectedOpenings(
            sourceGeometry,
            candidate.geometry,
            matrix,
            srcTopo,
            cAxes,
            isThinAxes(cAxes),
            false,
            comp.genus >= 1,
            compBox,
          )
          if (!compCheck.ok) return false
          if (comp.genus >= 1 && compCheck.maxEnclosed < comp.genus && !hasHiddenGenus) {
            if (solidMesh === undefined) {
              solidMesh = buildComponentMesh(
                srcTopo,
                undefined,
                (idx) => srcTopo.components[idx]!.genus === 0,
              )
            }
            const compMesh = solidMesh
              ? buildComponentMesh(srcTopo, undefined, (idx) => idx === ci)
              : null
            if (
              !compMesh ||
              !solidMesh ||
              !isGenusComponentBacked(compMesh, [solidMesh], emptyCache)
            ) {
              hasHiddenGenus = true
            }
          }
        }
        if (
          hasHiddenGenus &&
          !preservesTopologicalOpenings(sourceGeometry, candidate.geometry, matrix, srcTopo, true)
        ) {
          return false
        }
      }
    }
  }
  return true
}

function thinCovered(
  uAxis: THREE.Vector3,
  vAxis: THREE.Vector3,
  nAxis: THREE.Vector3,
  boundsMeshes: readonly THREE.Mesh[],
  coverMeshes: readonly THREE.Mesh[],
  clipBox?: THREE.Box3,
  topoCache?: Map<THREE.BufferGeometry, MeshTopology>,
): boolean {
  const stats = faceStats(uAxis, vAxis, nAxis, boundsMeshes, coverMeshes, clipBox, true, topoCache)
  return stats.cov >= THIN_MIN_COV && stats.gapFrac < THIN_MAX_GAP && stats.encFrac === 0
}

function isThinMesh(mesh: THREE.Mesh): boolean {
  const axes = principalAxes([mesh])
  return Boolean(axes && isThinAxes(axes))
}

function isGenusComponentBacked(
  compMesh: THREE.Mesh,
  solidBackingMeshes: readonly THREE.Mesh[],
  topoCache: Map<THREE.BufferGeometry, MeshTopology>,
): boolean {
  if (!solidBackingMeshes.length) return false
  const axes = principalAxes([compMesh])
  if (!axes) return true
  if (!isThinAxes(axes)) {
    return (
      thinCovered(
        axes[2]!.axis,
        axes[1]!.axis,
        axes[0]!.axis,
        [compMesh],
        solidBackingMeshes,
        undefined,
        topoCache,
      ) &&
      thinCovered(
        axes[2]!.axis,
        axes[0]!.axis,
        axes[1]!.axis,
        [compMesh],
        solidBackingMeshes,
        undefined,
        topoCache,
      ) &&
      thinCovered(
        axes[1]!.axis,
        axes[0]!.axis,
        axes[2]!.axis,
        [compMesh],
        solidBackingMeshes,
        undefined,
        topoCache,
      )
    )
  }
  const [u, v, n] = [axes[2]!.axis, axes[1]!.axis, axes[0]!.axis]
  const selfStats = faceStats(u, v, n, [compMesh], [compMesh], undefined, true)
  const coverMeshes =
    selfStats.cov < 0.9 || selfStats.encFrac > 0
      ? [compMesh, ...solidBackingMeshes]
      : solidBackingMeshes
  return thinCovered(u, v, n, [compMesh], coverMeshes, undefined, topoCache)
}

function solidClusterCovered(
  cMeshes: readonly THREE.Mesh[],
  allMeshes: readonly THREE.Mesh[],
  topoCache: Map<THREE.BufferGeometry, MeshTopology>,
  clipBox?: THREE.Box3,
): boolean {
  const cAxes = principalAxes(cMeshes)
  if (!cAxes) return true
  if (
    hasUnbackedTopologicalOpenings(cMeshes, allMeshes, topoCache, isThinMesh, (cm, backing) =>
      isGenusComponentBacked(cm, backing, topoCache),
    )
  ) {
    return false
  }
  if (isThinAxes(cAxes)) {
    return thinCovered(
      cAxes[2]!.axis,
      cAxes[1]!.axis,
      cAxes[0]!.axis,
      cMeshes,
      allMeshes,
      clipBox,
      topoCache,
    )
  }
  const s0 = faceStats(
    cAxes[2]!.axis,
    cAxes[1]!.axis,
    cAxes[0]!.axis,
    cMeshes,
    cMeshes,
    clipBox,
    true,
    topoCache,
  )
  const s1 = faceStats(
    cAxes[2]!.axis,
    cAxes[0]!.axis,
    cAxes[1]!.axis,
    cMeshes,
    cMeshes,
    clipBox,
    true,
    topoCache,
  )
  const s2 = faceStats(
    cAxes[1]!.axis,
    cAxes[0]!.axis,
    cAxes[2]!.axis,
    cMeshes,
    cMeshes,
    clipBox,
    true,
    topoCache,
  )
  return (
    Math.min(s0.cov, s1.cov, s2.cov) >= SOLID_MIN_COV &&
    Math.max(s0.encFrac, s1.encFrac, s2.encFrac) < SOLID_MAX_ENC
  )
}

function thinBoxesCovered(
  uAxis: THREE.Vector3,
  vAxis: THREE.Vector3,
  nAxis: THREE.Vector3,
  meshes: readonly THREE.Mesh[],
  boxes: THREE.Box3[],
  topoCache: Map<THREE.BufferGeometry, MeshTopology>,
  clusterMeshes?: readonly (readonly THREE.Mesh[])[],
): boolean {
  return boxes.every((box, i) => {
    const cm = clusterMeshes?.[i] ?? meshes
    const clipBox = clusterMeshes?.[i] ? undefined : box
    if (
      hasUnbackedTopologicalOpenings(cm, meshes, topoCache, isThinMesh, (compMesh, backing) =>
        isGenusComponentBacked(compMesh, backing, topoCache),
      )
    ) {
      return false
    }
    const cAxes = clusterMeshes?.[i] ? principalAxes(cm) : undefined
    const [bu, bv, bn] =
      cAxes && isThinAxes(cAxes)
        ? [cAxes[2]!.axis, cAxes[1]!.axis, cAxes[0]!.axis]
        : [uAxis, vAxis, nAxis]
    return thinCovered(bu, bv, bn, cm, meshes, clipBox, topoCache)
  })
}

function hasCoverage(
  meshes: readonly THREE.Mesh[],
  boxes: THREE.Box3[],
  clusterMeshes?: readonly (readonly THREE.Mesh[])[],
) {
  let proxyArea = 0
  for (const box of boxes) {
    const { x, y, z } = box.getSize(_a)
    proxyArea += 2 * (x * y + y * z + z * x)
  }
  const minArea = (proxyArea / 2.5) * (1 - 1e-4)
  let area = 0
  forEachDrawnTriangle(meshes, (a, b, c) => {
    area += 0.5 * _cross.crossVectors(_ab.subVectors(b, a), _ac.subVectors(c, a)).length()
    return area >= minArea
  })
  if (area < minArea) return false
  const topoCache = new Map<THREE.BufferGeometry, MeshTopology>()
  const gAxes = principalAxes(meshes)
  if (gAxes && isThinAxes(gAxes)) {
    return thinBoxesCovered(
      gAxes[2]!.axis,
      gAxes[1]!.axis,
      gAxes[0]!.axis,
      meshes,
      boxes,
      topoCache,
      clusterMeshes,
    )
  }
  for (let i = 0; i < boxes.length; i++) {
    const cMeshes = clusterMeshes?.[i] ?? meshes
    if (!cMeshes.length) continue
    const clipBox = clusterMeshes?.[i] ? undefined : boxes[i]
    if (cMeshes.length === 2) {
      if (!cMeshes.every((m) => solidClusterCovered([m], meshes, topoCache, clipBox))) return false
    } else if (!solidClusterCovered(cMeshes, meshes, topoCache, clipBox)) {
      return false
    }
  }
  return true
}

export function proxyReuseReason(
  meshes: readonly THREE.Mesh[],
  size: THREE.Vector3,
  boxes: THREE.Box3[],
  clusterMeshes?: readonly (readonly THREE.Mesh[])[],
) {
  const hasTransparent = meshes.some((mesh) => {
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material]
    return mats.some((m) =>
      Boolean(
        m &&
          (m.transparent ||
            m.opacity < 1 ||
            m.alphaTest > 0 ||
            (m as THREE.MeshPhysicalMaterial).transmission > 0),
      ),
    )
  })
  if (hasTransparent) return 'transparent'
  // Only large structures get the low-triangle shortcut. Small furniture is often a solid box.
  if (
    Math.max(size.x, size.y, size.z) >= 4 &&
    meshes.reduce((n, mesh) => n + drawnTriangleCount(mesh), 0) <= 600
  )
    return 'sparse'
  if (!hasCoverage(meshes, boxes, clusterMeshes)) return 'sparse'
}
