import * as THREE from 'three'
import {
  clipTriToSlab,
  drawnTriangleCount,
  type EigenAxis,
  forEachDrawnTriangle,
  isNonUniformMatrix,
  isThinAxes,
  matrixMaxScale,
  principalAxes,
  type TriVisitor,
  triangleOverlapsBox,
} from './visual-lod-axes'
import {
  buildComponentMesh,
  collectSolidBackingMeshes,
  hasUnbackedTopologicalOpenings,
} from './visual-lod-raycheck'
import {
  aggregateScanlines,
  buildScanCoords,
  collectFeatureScanCoords,
  collectLocalFeatureScanCoords,
  evalScanlines,
  faceOpeningSealedRatio,
} from './visual-lod-scanlines'
import {
  drawRangeWindow,
  extractMeshTopology,
  getCachedTopology,
  type MeshTopology,
} from './visual-lod-topology'

export { drawRangeWindow }

const THIN_MIN_COV = 0.74
const THIN_MAX_GAP = 0.001
const SOLID_MIN_COV = 0.22
const SOLID_MAX_ENC = 0.002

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

  // Include only flush/intersecting solids in the bounds slab so detached backing cannot hide oblique paths.
  const padN =
    coverMeshes === boundsMeshes ? Infinity : Math.max(1e-4, 1e-5 * Math.max(spanU, spanV, spanN))
  const clipCoverToBox = Boolean(clipBox && coverMeshes === boundsMeshes)
  const trisUV: number[] = []
  const trisVU: number[] = []
  forEachDrawnTriangle(coverMeshes, (a, b, c) => {
    if (clipCoverToBox && clipBox && !triangleOverlapsBox(a, b, c, clipBox)) return false
    const parts =
      padN < Infinity
        ? clipTriToSlab(a, b, c, nAxis, minN - padN, maxN + padN)
        : [[a, b, c] as const]
    for (const [pa, pb, pc] of parts) {
      const u0 = pa.dot(uAxis)
      const v0 = pa.dot(vAxis)
      const u1 = pb.dot(uAxis)
      const v1 = pb.dot(vAxis)
      const u2 = pc.dot(uAxis)
      const v2 = pc.dot(vAxis)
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

export function isThinMesh(mesh: THREE.Mesh): boolean {
  const axes = principalAxes([mesh])
  return Boolean(axes && isThinAxes(axes))
}

function countMeshEnclosedOpenings(
  compMesh: THREE.Mesh,
  axes: readonly EigenAxis[],
  thin: boolean,
): { maxEnclosed: number; faceEnclosed: number[] } {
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
    const minGap = Math.max(0.001, 2.5e-4 * Math.max(proj.spanU, proj.spanV))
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
    )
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
    )
    const enclosed = Math.max(h.enclosedOpenCompCount, v.enclosedOpenCompCount)
    faceEnclosed.push(enclosed)
    if (enclosed > maxEnclosed) maxEnclosed = enclosed
  }
  return { maxEnclosed, faceEnclosed }
}

/** Reject solid backing for any hidden/oblique handle; only visibly open handles may merge with backing solids. */
export function isGenusComponentBacked(
  compMesh: THREE.Mesh,
  compGenus: number,
  solidBackingMeshes: readonly THREE.Mesh[],
  topoCache: Map<THREE.BufferGeometry, MeshTopology>,
): boolean {
  if (!solidBackingMeshes.length) return false
  const axes = principalAxes([compMesh])
  if (!axes) return true
  const thin = isThinAxes(axes)
  const { maxEnclosed, faceEnclosed } = countMeshEnclosedOpenings(compMesh, axes, thin)
  if (maxEnclosed < compGenus) return false

  const combined = [compMesh, ...solidBackingMeshes]
  if (thin) {
    return thinCovered(
      axes[2]!.axis,
      axes[1]!.axis,
      axes[0]!.axis,
      [compMesh],
      combined,
      undefined,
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
    const stats = faceStats(
      axes[iu]!.axis,
      axes[iv]!.axis,
      axes[in_]!.axis,
      [compMesh],
      combined,
      undefined,
      true,
      topoCache,
    )
    if (faceEnclosed[idx]! > 0) {
      if (stats.cov < THIN_MIN_COV || stats.gapFrac >= THIN_MAX_GAP || stats.encFrac > 0) {
        return false
      }
    } else if (stats.cov < SOLID_MIN_COV || stats.encFrac >= SOLID_MAX_ENC) {
      return false
    }
  }
  return true
}

export function meshBoundaryStats(
  mesh: THREE.Mesh,
  geometry: THREE.BufferGeometry,
  topoCache: Map<THREE.BufferGeometry, MeshTopology>,
): { hasBoundary: boolean; totalGenus: number } {
  const inst = mesh as THREE.InstancedMesh
  const count = inst.isInstancedMesh ? inst.count : 1
  if (count <= 0) return { hasBoundary: false, totalGenus: 0 }
  const baseTopo = getCachedTopology(geometry, topoCache)
  let hasBoundary = false
  let totalGenus = 0
  const instMatrix = new THREE.Matrix4()
  const world = new THREE.Matrix4()
  for (let k = 0; k < count; k++) {
    if (inst.isInstancedMesh) {
      inst.getMatrixAt(k, instMatrix)
      world.multiplyMatrices(mesh.matrixWorld, instMatrix)
    } else {
      world.copy(mesh.matrixWorld)
    }
    const s = matrixMaxScale(world)
    if (!Number.isFinite(s) || s <= 1e-30) continue
    const topo = isNonUniformMatrix(world) ? extractMeshTopology(geometry, world) : baseTopo
    if (topo.boundaryEdgeCount > 0) hasBoundary = true
    totalGenus += topo.manifoldGenus
  }
  return { hasBoundary, totalGenus }
}

function hasStitchedOpenBoundaryGenus(
  meshes: readonly THREE.Mesh[],
  topoCache: Map<THREE.BufferGeometry, MeshTopology>,
): boolean {
  const openMeshes: THREE.Mesh[] = []
  let sumIndividualGenus = 0
  for (const m of meshes) {
    const info = meshBoundaryStats(m, m.geometry, topoCache)
    if (info.hasBoundary) {
      openMeshes.push(m)
      sumIndividualGenus += info.totalGenus
    }
  }
  if (openMeshes.length < 2) return false
  const positions: number[] = []
  forEachDrawnTriangle(openMeshes, (a, b, c) => {
    positions.push(a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z)
    return false
  })
  if (!positions.length) return false
  const combinedGeo = new THREE.BufferGeometry()
  combinedGeo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3))
  const combinedTopo = extractMeshTopology(combinedGeo)
  if (combinedTopo.manifoldGenus <= sumIndividualGenus) return false

  const openSet = new Set(openMeshes)
  const backingMeshes = collectSolidBackingMeshes(
    undefined,
    undefined,
    combinedTopo,
    true,
    meshes.filter((m) => !openSet.has(m)),
    topoCache,
  )
  if (!backingMeshes.length) return true
  for (let ci = 0; ci < combinedTopo.components.length; ci++) {
    const compGenus = combinedTopo.components[ci]!.genus
    if (compGenus < 1) continue
    const compMesh = buildComponentMesh(combinedTopo, undefined, (idx) => idx === ci)
    if (compMesh && !isGenusComponentBacked(compMesh, compGenus, backingMeshes, topoCache)) {
      return true
    }
  }
  return false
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
    hasUnbackedTopologicalOpenings(cMeshes, allMeshes, topoCache, isThinMesh, (cm, g, backing) =>
      isGenusComponentBacked(cm, g, backing, topoCache),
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
      hasUnbackedTopologicalOpenings(cm, meshes, topoCache, isThinMesh, (compMesh, g, backing) =>
        isGenusComponentBacked(compMesh, g, backing, topoCache),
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
  const sizeVec = new THREE.Vector3()
  const ab = new THREE.Vector3()
  const ac = new THREE.Vector3()
  const cross = new THREE.Vector3()
  let proxyArea = 0
  for (const box of boxes) {
    const { x, y, z } = box.getSize(sizeVec)
    proxyArea += 2 * (x * y + y * z + z * x)
  }
  const minArea = (proxyArea / 2.5) * (1 - 1e-4)
  let area = 0
  forEachDrawnTriangle(meshes, (a, b, c) => {
    area += 0.5 * cross.crossVectors(ab.subVectors(b, a), ac.subVectors(c, a)).length()
    return area >= minArea
  })
  if (area < minArea) return false

  const topoCache = new Map<THREE.BufferGeometry, MeshTopology>()
  const multiMat = meshes.filter((m) => Array.isArray(m.material))
  if (
    multiMat.length > 0 &&
    hasUnbackedTopologicalOpenings(multiMat, meshes, topoCache, isThinMesh, (cm, g, backing) =>
      isGenusComponentBacked(cm, g, backing, topoCache),
    )
  ) {
    return false
  }
  if (hasStitchedOpenBoundaryGenus(meshes, topoCache)) return false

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
