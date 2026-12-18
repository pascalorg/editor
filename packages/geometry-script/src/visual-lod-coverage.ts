import * as THREE from 'three'
import {
  drawnTriangleCount,
  type EigenAxis,
  forEachDrawnTriangle,
  isNonUniformMatrix,
  isThinAxes,
  linearMatrixKey,
  MAX_OPENING_REPS,
  matrixMaxScale,
  principalAxes,
} from './visual-lod-axes'
import {
  collectProjectedTris,
  faceStats,
  isGenusComponentBacked,
  SOLID_MAX_ENC,
  SOLID_MIN_COV,
  thinCovered,
} from './visual-lod-backing'
import {
  consumeWork,
  createWorkBudget,
  type Vec3Tuple,
  type WorkBudget,
} from './visual-lod-intersections'
import {
  buildComponentMesh,
  collectSolidBackingMeshes,
  hasUnbackedTopologicalOpenings,
} from './visual-lod-raycheck'
import { isFaceSealedByBacking } from './visual-lod-slice'
import {
  drawRangeWindow,
  extractMeshTopology,
  getCachedTopology,
  type MeshTopology,
} from './visual-lod-topology'

export { collectProjectedTris, drawRangeWindow, isGenusComponentBacked }

export function isThinMesh(mesh: THREE.Mesh): boolean {
  const axes = principalAxes([mesh])
  return Boolean(axes && isThinAxes(axes))
}

export type WorldTopoBudget = {
  used: number
  limit: number
  deadlineMs?: number
}

export function meshBoundaryStats(
  mesh: THREE.Mesh,
  geometry: THREE.BufferGeometry,
  topoCache: Map<THREE.BufferGeometry, MeshTopology>,
  budget?: WorldTopoBudget,
): { hasBoundary: boolean; totalGenus: number; capped: boolean } {
  const inst = mesh as THREE.InstancedMesh
  const count = inst.isInstancedMesh ? inst.count : 1
  if (count <= 0) return { hasBoundary: false, totalGenus: 0, capped: false }
  const baseTopo = getCachedTopology(geometry, topoCache)
  let hasBoundary = false
  let totalGenus = 0
  const instMatrix = new THREE.Matrix4()
  const world = new THREE.Matrix4()
  const worldTopoCache = inst.isInstancedMesh && count > 1 ? new Map<string, MeshTopology>() : null
  for (let k = 0; k < count; k++) {
    if (budget?.deadlineMs && (k & 255) === 0 && performance.now() > budget.deadlineMs) {
      return { hasBoundary: true, totalGenus, capped: true }
    }
    if (inst.isInstancedMesh) {
      inst.getMatrixAt(k, instMatrix)
      world.multiplyMatrices(mesh.matrixWorld, instMatrix)
    } else {
      world.copy(mesh.matrixWorld)
    }
    const s = matrixMaxScale(world)
    if (!Number.isFinite(s) || !(s > 0)) continue
    const useWorld =
      isNonUniformMatrix(world) ||
      s < 1e-4 ||
      s > 1e4 ||
      baseTopo.diag < 1e-4 ||
      baseTopo.diag > 1e4
    let topo = baseTopo
    if (useWorld) {
      if (worldTopoCache) {
        const lkey = linearMatrixKey(world)
        let cached = worldTopoCache.get(lkey)
        if (!cached) {
          if (worldTopoCache.size >= MAX_OPENING_REPS) {
            return { hasBoundary: true, totalGenus, capped: true }
          }
          if (
            budget &&
            (++budget.used > budget.limit ||
              (budget.deadlineMs && performance.now() > budget.deadlineMs))
          ) {
            return { hasBoundary: true, totalGenus, capped: true }
          }
          cached = extractMeshTopology(geometry, world)
          worldTopoCache.set(lkey, cached)
        }
        topo = cached
      } else {
        if (
          budget &&
          (++budget.used > budget.limit ||
            (budget.deadlineMs && performance.now() > budget.deadlineMs))
        ) {
          return { hasBoundary: true, totalGenus, capped: true }
        }
        topo = extractMeshTopology(geometry, world)
      }
    }
    if (topo.boundaryEdgeCount > 0) hasBoundary = true
    totalGenus += topo.manifoldGenus
  }
  return { hasBoundary, totalGenus, capped: false }
}

function hasStitchedOpenBoundaryGenus(
  meshes: readonly THREE.Mesh[],
  topoCache: Map<THREE.BufferGeometry, MeshTopology>,
  workBudget?: WorkBudget,
): boolean {
  const openMeshes: THREE.Mesh[] = []
  const worldBudget: WorldTopoBudget = {
    used: 0,
    limit: MAX_OPENING_REPS,
    deadlineMs: workBudget?.deadlineMs,
  }
  let sumIndividualGenus = 0
  let openTris = 0
  for (const m of meshes) {
    const info = meshBoundaryStats(m, m.geometry, topoCache, worldBudget)
    if (info.capped) return true
    if (info.hasBoundary) {
      openMeshes.push(m)
      sumIndividualGenus += info.totalGenus
      openTris += drawnTriangleCount(m)
      if (openMeshes.length >= 2 && openTris > 100_000) return true
    }
  }
  if (openMeshes.length < 2) return false
  if (openTris > 100_000) return true
  const positions: number[] = []
  forEachDrawnTriangle(openMeshes, (a, b, c) => {
    positions.push(a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z)
    return false
  })
  if (!positions.length) return false
  const combinedGeo = new THREE.BufferGeometry()
  combinedGeo.setAttribute('position', new THREE.BufferAttribute(new Float64Array(positions), 3))
  const combinedTopo = extractMeshTopology(combinedGeo)

  const openSet = new Set(openMeshes)
  const backingMeshes = collectSolidBackingMeshes(
    undefined,
    undefined,
    combinedTopo,
    true,
    meshes.filter((m) => !openSet.has(m)),
    topoCache,
  )
  if (combinedTopo.manifoldGenus > sumIndividualGenus) {
    if (!backingMeshes.length) return true
    for (let ci = 0; ci < combinedTopo.components.length; ci++) {
      const compGenus = combinedTopo.components[ci]!.genus
      if (compGenus < 1) continue
      const compMesh = buildComponentMesh(combinedTopo, undefined, (idx) => idx === ci)
      if (
        compMesh &&
        !isGenusComponentBacked(compMesh, compGenus, backingMeshes, topoCache, workBudget)
      ) {
        return true
      }
    }
    return false
  }
  if (
    combinedTopo.boundaryEdgeCount > 0 &&
    combinedTopo.holeProbes.some((p) => p.diam >= 0.002 && p.area > 1e-6)
  ) {
    if (!backingMeshes.length) return true
    const combinedMesh = new THREE.Mesh(combinedGeo)
    return !isGenusComponentBacked(combinedMesh, 1, backingMeshes, topoCache, workBudget)
  }
  return false
}

function solidClusterCovered(
  cMeshes: readonly THREE.Mesh[],
  allMeshes: readonly THREE.Mesh[],
  topoCache: Map<THREE.BufferGeometry, MeshTopology>,
  clipBox?: THREE.Box3,
  workBudget?: WorkBudget,
  precomputedAxes?: EigenAxis[],
): boolean {
  if (!clipBox) {
    const cDrawn = cMeshes.reduce((n, m) => n + drawnTriangleCount(m), 0)
    if (cDrawn > 250_000) return false
  }
  const cAxes = precomputedAxes ?? principalAxes(cMeshes)
  if (!cAxes) return true
  const exemptPolePolys: Vec3Tuple[][] = []
  if (
    hasUnbackedTopologicalOpenings(
      cMeshes,
      allMeshes,
      topoCache,
      isThinMesh,
      (cm, g, backing) => isGenusComponentBacked(cm, g, backing, topoCache, workBudget),
      workBudget,
      exemptPolePolys,
    )
  ) {
    return false
  }
  if (isThinAxes(cAxes)) {
    if (
      thinCovered(
        cAxes[2]!.axis,
        cAxes[1]!.axis,
        cAxes[0]!.axis,
        cMeshes,
        allMeshes,
        clipBox,
        topoCache,
        workBudget,
      )
    ) {
      return true
    }
    if (cMeshes.length === 1 && !clipBox && allMeshes.length > 1) {
      const m = cMeshes[0]!
      if (getCachedTopology(m.geometry, topoCache).manifoldGenus >= 1) {
        return isFaceSealedByBacking(
          cAxes[2]!.axis,
          cAxes[1]!.axis,
          cAxes[0]!.axis,
          m,
          allMeshes.filter((other) => other !== m),
          topoCache,
        )
      }
    }
    return false
  }
  if (consumeWork(workBudget, 0, true)) return false
  let clusterCover = cMeshes
  if (cMeshes !== allMeshes && !clipBox && cMeshes.length > 2) {
    const cSet = new Set(cMeshes)
    const cBox = new THREE.Box3()
    const tmpBox = new THREE.Box3()
    for (const cm of cMeshes) {
      tmpBox.setFromObject(cm)
      cBox.union(tmpBox)
    }
    cBox.expandByScalar(1e-4)
    const expanded: THREE.Mesh[] = [...cMeshes]
    for (const other of allMeshes) {
      if (cSet.has(other)) continue
      tmpBox.setFromObject(other)
      if (cBox.containsBox(tmpBox)) expanded.push(other)
    }
    if (expanded.length > cMeshes.length) clusterCover = expanded
  }
  const poles = exemptPolePolys.length ? exemptPolePolys : undefined
  const s0 = faceStats(
    cAxes[2]!.axis,
    cAxes[1]!.axis,
    cAxes[0]!.axis,
    cMeshes,
    clusterCover,
    clipBox,
    true,
    topoCache,
    workBudget,
    poles,
  )
  if (s0.cov < SOLID_MIN_COV || s0.encFrac > SOLID_MAX_ENC) return false
  const s1 = faceStats(
    cAxes[2]!.axis,
    cAxes[0]!.axis,
    cAxes[1]!.axis,
    cMeshes,
    clusterCover,
    clipBox,
    true,
    topoCache,
    workBudget,
    poles,
  )
  if (s1.cov < SOLID_MIN_COV || s1.encFrac > SOLID_MAX_ENC) return false
  const s2 = faceStats(
    cAxes[1]!.axis,
    cAxes[0]!.axis,
    cAxes[2]!.axis,
    cMeshes,
    clusterCover,
    clipBox,
    true,
    topoCache,
    workBudget,
    poles,
  )
  return (
    Math.min(s0.cov, s1.cov, s2.cov) >= SOLID_MIN_COV &&
    Math.max(s0.encFrac, s1.encFrac, s2.encFrac) <= SOLID_MAX_ENC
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
  workBudget?: WorkBudget,
): boolean {
  return boxes.every((box, i) => {
    if (consumeWork(workBudget, 0, true)) return false
    const cm = clusterMeshes?.[i] ?? meshes
    const clipBox = clusterMeshes?.[i] ? undefined : box
    if (
      hasUnbackedTopologicalOpenings(
        cm,
        meshes,
        topoCache,
        isThinMesh,
        (compMesh, g, backing) =>
          isGenusComponentBacked(compMesh, g, backing, topoCache, workBudget),
        workBudget,
      )
    ) {
      return false
    }
    const cAxes = clusterMeshes?.[i] ? principalAxes(cm) : undefined
    const [bu, bv, bn] =
      cAxes && isThinAxes(cAxes)
        ? [cAxes[2]!.axis, cAxes[1]!.axis, cAxes[0]!.axis]
        : [uAxis, vAxis, nAxis]
    return thinCovered(bu, bv, bn, cm, meshes, clipBox, topoCache, workBudget)
  })
}

function hasCoverage(
  meshes: readonly THREE.Mesh[],
  boxes: THREE.Box3[],
  clusterMeshes?: readonly (readonly THREE.Mesh[])[],
) {
  const totalDrawnTris = meshes.reduce((n, m) => n + drawnTriangleCount(m), 0)
  if (totalDrawnTris > 250_000 * Math.max(1, boxes.length)) return false
  const workBudget = createWorkBudget(12_000_000, 2_000)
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
    hasUnbackedTopologicalOpenings(
      multiMat,
      meshes,
      topoCache,
      isThinMesh,
      (cm, g, backing) => isGenusComponentBacked(cm, g, backing, topoCache, workBudget),
      workBudget,
    )
  ) {
    return false
  }
  if (hasStitchedOpenBoundaryGenus(meshes, topoCache, workBudget)) return false
  if (consumeWork(workBudget, 0, true)) return false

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
      workBudget,
    )
  }
  for (let i = 0; i < boxes.length; i++) {
    if (consumeWork(workBudget, 0, true)) return false
    const cMeshes = clusterMeshes?.[i] ?? meshes
    if (!cMeshes.length) continue
    const clipBox = clusterMeshes?.[i] ? undefined : boxes[i]
    if (cMeshes.length === 2) {
      if (!cMeshes.every((m) => solidClusterCovered([m], meshes, topoCache, clipBox, workBudget)))
        return false
    } else if (
      !solidClusterCovered(
        cMeshes,
        meshes,
        topoCache,
        clipBox,
        workBudget,
        cMeshes === meshes && !clipBox ? gAxes : undefined,
      )
    ) {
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
