import * as THREE from 'three'
import {
  computePrincipalAxes,
  drawnTriangleCount,
  type EigenAxis,
  forEachLocalDrawnTriangle,
  forEachMeshGeometryTriangle,
  forEachTransformedDrawnTriangle,
  isThinAxes,
  MAX_OPENING_REPS,
  meshRepresentativeMatrices,
  triangleOverlapsBox,
} from './visual-lod-axes'
import { preservesSolidComponents } from './visual-lod-components'
import {
  collectProjectedTris,
  isGenusComponentBacked,
  meshBoundaryStats,
  type WorldTopoBudget,
} from './visual-lod-coverage'
import { consumeWork, createWorkBudget, type WorkBudget } from './visual-lod-intersections'
import { buildComponentMesh, preservesTopologicalOpenings } from './visual-lod-raycheck'
import { collectLocalFeatureScanCoords, faceOpeningSealedRatio } from './visual-lod-scanlines'
import { drawRangeWindow, extractMeshTopology, type MeshTopology } from './visual-lod-topology'

function projectTransformedPair(
  srcGeo: THREE.BufferGeometry,
  candGeo: THREE.BufferGeometry,
  matrix: THREE.Matrix4,
  uAxis: THREE.Vector3,
  vAxis: THREE.Vector3,
  clipBox?: THREE.Box3,
) {
  const srcProj = collectProjectedTris(
    (v) => forEachTransformedDrawnTriangle(srcGeo, matrix, v),
    uAxis,
    vAxis,
    clipBox,
  )
  if (srcProj.spanU <= 1e-6 || srcProj.spanV <= 1e-6) return null
  const candProj = collectProjectedTris(
    (v) => forEachTransformedDrawnTriangle(candGeo, matrix, v),
    uAxis,
    vAxis,
    clipBox,
  )
  return {
    srcUV: srcProj.uv,
    srcVU: srcProj.vu,
    candUV: candProj.uv,
    candVU: candProj.vu,
    minU: srcProj.minU,
    maxU: srcProj.maxU,
    minV: srcProj.minV,
    maxV: srcProj.maxV,
    spanU: srcProj.spanU,
    spanV: srcProj.spanV,
  }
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
  workBudget?: WorkBudget,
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
    if (consumeWork(workBudget, 0, true)) return { ok: false, maxEnclosed }
    const uAxis = axes[iu]!.axis
    const vAxis = axes[iv]!.axis
    const proj = projectTransformedPair(srcGeo, candGeo, matrix, uAxis, vAxis, clipBox)
    if (!proj) continue
    if (consumeWork(workBudget, ((proj.srcUV.length + proj.candUV.length) / 6) * 20, true)) {
      return { ok: false, maxEnclosed }
    }
    const minGap = 0.001
    const { featU, featV } = collectLocalFeatureScanCoords(uAxis, vAxis, srcTopo, clipBox)
    for (const [sTris, cTris, minA, maxA, minB, maxB, events] of [
      [proj.srcUV, proj.candUV, proj.minU, proj.maxU, proj.minV, proj.maxV, featV],
      [proj.srcVU, proj.candVU, proj.minV, proj.maxV, proj.minU, proj.maxU, featU],
    ] as const) {
      const { srcOpen, sealedRatio, sealedCompCount, enclosedOpenCompCount, timedOut } =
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
          workBudget,
        )
      if (
        timedOut ||
        (checkAggRatio && srcOpen >= 0.001 && sealedRatio > 0.18) ||
        sealedCompCount > 0
      ) {
        return { ok: false, maxEnclosed }
      }
      if (enclosedOpenCompCount > maxEnclosed) maxEnclosed = enclosedOpenCompCount
    }
  }
  return { ok: true, maxEnclosed }
}

type SceneOpeningBudget = {
  lastMs: number
  cumulativeOps: number
  cumulativeMs: number
  multiRepCount: number
  multiRepMeshes: WeakSet<THREE.Mesh>
}

const SCENE_OPENING_BUDGETS = new WeakMap<THREE.Object3D, SceneOpeningBudget>()
const SCENE_OPENING_MAX_OPS = 20_000_000
const SCENE_OPENING_TIME_MS = 1_500

function rootAncestor(obj: THREE.Object3D): THREE.Object3D {
  let cur = obj
  while (cur.parent) cur = cur.parent
  return cur
}

function getSceneOpeningBudget(source: THREE.Mesh, now: number): SceneOpeningBudget {
  const root = rootAncestor(source)
  let budget = SCENE_OPENING_BUDGETS.get(root)
  if (!budget || now - budget.lastMs > 5000) {
    budget = {
      lastMs: now,
      cumulativeOps: 0,
      cumulativeMs: 0,
      multiRepCount: 0,
      multiRepMeshes: new WeakSet(),
    }
    SCENE_OPENING_BUDGETS.set(root, budget)
  }
  return budget
}

/** Reject simplified mid-tier candidates when decimation seals >18% of openings or collapses any individual hole. */
export function preservesMeshOpenings(
  source: THREE.Mesh,
  candidate: THREE.Mesh,
  sourceGeometry: THREE.BufferGeometry = source.geometry,
): boolean {
  const callT0 = performance.now()
  const budget = getSceneOpeningBudget(source, callT0)
  if (
    budget.cumulativeOps >= SCENE_OPENING_MAX_OPS ||
    budget.cumulativeMs >= SCENE_OPENING_TIME_MS
  ) {
    return false
  }
  const reps = meshRepresentativeMatrices(source)
  if (!reps) return false
  if (reps.length > 1 && !budget.multiRepMeshes.has(source)) {
    if (budget.multiRepCount + reps.length > MAX_OPENING_REPS) return false
    budget.multiRepMeshes.add(source)
    budget.multiRepCount += reps.length
  }
  const workBudget = createWorkBudget(
    Math.max(0, SCENE_OPENING_MAX_OPS - budget.cumulativeOps),
    Math.max(0, SCENE_OPENING_TIME_MS - budget.cumulativeMs),
  )
  try {
    for (let ri = 0; ri < reps.length; ri++) {
      if (consumeWork(workBudget, 0, true)) return false
      const matrix = reps[ri]!
      const axes = computePrincipalAxes((v) =>
        forEachTransformedDrawnTriangle(sourceGeometry, matrix, v),
      )
      if (!axes) continue
      const thin = isThinAxes(axes)
      const rawSrcRange = drawRangeWindow(sourceGeometry)
      const rawSrcTris = Math.floor((rawSrcRange.end - rawSrcRange.start) / 3)
      if (consumeWork(workBudget, rawSrcTris * 200, true)) return false
      const srcTopo = extractMeshTopology(sourceGeometry, matrix)
      if (
        !preservesTopologicalOpenings(
          sourceGeometry,
          candidate.geometry,
          matrix,
          srcTopo,
          false,
          workBudget,
        )
      ) {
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
        undefined,
        workBudget,
      )
      if (!globalCheck.ok) return false
      if (singleGenus && (!thin || globalCheck.maxEnclosed < srcTopo.manifoldGenus)) {
        if (
          !preservesTopologicalOpenings(
            sourceGeometry,
            candidate.geometry,
            matrix,
            srcTopo,
            true,
            workBudget,
          )
        ) {
          return false
        }
      }
      if (srcTopo.components.length >= 2) {
        if (!preservesSolidComponents(srcTopo, candidate.geometry, matrix, workBudget)) {
          return false
        }
        const scanAll = srcTopo.components.length <= 64
        const genusCount = scanAll ? 0 : srcTopo.components.filter((c) => c.genus >= 1).length
        if (!scanAll && genusCount > 256) {
          if (
            !preservesTopologicalOpenings(
              sourceGeometry,
              candidate.geometry,
              matrix,
              srcTopo,
              true,
              workBudget,
            )
          ) {
            return false
          }
        } else {
          let hasHiddenGenus = false
          let solidMesh: THREE.Mesh | null | undefined
          const emptyCache = new Map<THREE.BufferGeometry, MeshTopology>()
          const compBox = new THREE.Box3()
          const pad = Math.min(1e-3, 1e-3 * srcTopo.diag)
          const srcTriCost = srcTopo.dedupTris.length / 3
          for (let ci = 0; ci < srcTopo.components.length; ci++) {
            const comp = srcTopo.components[ci]!
            if (comp.triCount < 4 || (!scanAll && comp.genus < 1)) continue
            if (consumeWork(workBudget, srcTriCost, true)) return false
            compBox.min.set(comp.minX - pad, comp.minY - pad, comp.minZ - pad)
            compBox.max.set(comp.maxX + pad, comp.maxY + pad, comp.maxZ + pad)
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
              workBudget,
            )
            if (!compCheck.ok) return false
            if (comp.genus >= 1 && compCheck.maxEnclosed < comp.genus && !hasHiddenGenus) {
              if (solidMesh === undefined) {
                solidMesh = buildComponentMesh(srcTopo, undefined, (idx) => {
                  const c = srcTopo.components[idx]!
                  return c.closed && c.genus === 0
                })
              }
              const compMesh = solidMesh
                ? buildComponentMesh(srcTopo, undefined, (idx) => idx === ci)
                : null
              if (
                !compMesh ||
                !solidMesh ||
                !isGenusComponentBacked(compMesh, comp.genus, [solidMesh], emptyCache, workBudget)
              ) {
                hasHiddenGenus = true
              }
            }
          }
          if (
            hasHiddenGenus &&
            !preservesTopologicalOpenings(
              sourceGeometry,
              candidate.geometry,
              matrix,
              srcTopo,
              true,
              workBudget,
            )
          ) {
            return false
          }
        }
      }
    }
    return true
  } finally {
    const end = performance.now()
    budget.cumulativeOps += workBudget.ops
    budget.cumulativeMs += end - callT0
    budget.lastMs = end
  }
}

function buildLocalCombinedGeometry(geos: readonly THREE.BufferGeometry[]): THREE.BufferGeometry {
  const positions: number[] = []
  for (const geo of geos) {
    forEachLocalDrawnTriangle(geo, (a, b, c) => {
      positions.push(a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z)
      return false
    })
  }
  const combined = new THREE.BufferGeometry()
  combined.setAttribute('position', new THREE.BufferAttribute(new Float64Array(positions), 3))
  return combined
}

function buildWorldCombinedGeometry(
  entries: readonly { mesh: THREE.Mesh; geometry: THREE.BufferGeometry }[],
): THREE.BufferGeometry {
  const positions: number[] = []
  forEachMeshGeometryTriangle(entries, (a, b, c) => {
    positions.push(a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z)
    return false
  })
  const combined = new THREE.BufferGeometry()
  combined.setAttribute('position', new THREE.BufferAttribute(new Float64Array(positions), 3))
  return combined
}

export type MidOpeningEntry = {
  mesh: THREE.Mesh
  source: THREE.BufferGeometry
  copy: THREE.Mesh
}

function crossMeshHasIncreasedGenus(
  entries: readonly { mesh: THREE.Mesh; geometry: THREE.BufferGeometry; totalGenus: number }[],
): { srcGeo: THREE.BufferGeometry } | null {
  const srcGeo = buildWorldCombinedGeometry(entries)
  const srcTopo = extractMeshTopology(srcGeo)
  let sumIndividualGenus = 0
  for (const e of entries) sumIndividualGenus += e.totalGenus
  if (srcTopo.manifoldGenus > sumIndividualGenus) return { srcGeo }
  if (
    srcTopo.boundaryEdgeCount > 0 &&
    srcTopo.holeProbes.some((p) => p.diam >= 0.002 && p.area > 1e-6)
  ) {
    return { srcGeo }
  }
  return null
}

/** Verify simplified material groups and stitched open-boundary meshes preserve topology together. */
export function enforceStitchedOpenings(entries: readonly MidOpeningEntry[]): void {
  const byMesh = new Map<THREE.Mesh, MidOpeningEntry[]>()
  for (const entry of entries) {
    if (!Array.isArray(entry.mesh.material)) continue
    let list = byMesh.get(entry.mesh)
    if (!list) {
      list = []
      byMesh.set(entry.mesh, list)
    }
    list.push(entry)
  }
  for (const [mesh, list] of byMesh) {
    if (list.length < 2 || !list.some((e) => e.copy.geometry !== e.source)) continue
    const candCombined = buildLocalCombinedGeometry(list.map((e) => e.copy.geometry))
    if (!preservesMeshOpenings(mesh, new THREE.Mesh(candCombined), mesh.geometry)) {
      for (const e of list) e.copy.geometry = e.source
    }
  }

  const topoCache = new Map<THREE.BufferGeometry, MeshTopology>()
  const worldBudget: WorldTopoBudget = {
    used: 0,
    limit: MAX_OPENING_REPS,
    deadlineMs: performance.now() + 600,
  }
  const openEntries: {
    entry: MidOpeningEntry
    mesh: THREE.Mesh
    geometry: THREE.BufferGeometry
    totalGenus: number
  }[] = []
  let anyCapped = false
  let openTris = 0
  for (const entry of entries) {
    const info = meshBoundaryStats(entry.mesh, entry.source, topoCache, worldBudget)
    if (info.capped) anyCapped = true
    if (info.hasBoundary) {
      openTris += drawnTriangleCount(entry.mesh)
      openEntries.push({
        entry,
        mesh: entry.mesh,
        geometry: entry.source,
        totalGenus: info.totalGenus,
      })
    }
  }
  const distinctMeshes = new Set(openEntries.map((o) => o.mesh))
  if (
    distinctMeshes.size < 2 ||
    !openEntries.some((o) => o.entry.copy.geometry !== o.entry.source)
  ) {
    return
  }
  if (anyCapped || openTris > 100_000) {
    for (const o of openEntries) o.entry.copy.geometry = o.entry.source
    return
  }

  const stitched = crossMeshHasIncreasedGenus(openEntries)
  if (!stitched) return

  const candGeo = buildWorldCombinedGeometry(
    openEntries.map((o) => ({ mesh: o.mesh, geometry: o.entry.copy.geometry })),
  )
  if (!preservesMeshOpenings(new THREE.Mesh(stitched.srcGeo), new THREE.Mesh(candGeo))) {
    for (const o of openEntries) o.entry.copy.geometry = o.entry.source
  }
}

export function preservesStitchedOpenings(
  sources: readonly THREE.Mesh[],
  candidates: readonly THREE.Mesh[],
): boolean {
  const topoCache = new Map<THREE.BufferGeometry, MeshTopology>()
  const worldBudget: WorldTopoBudget = {
    used: 0,
    limit: MAX_OPENING_REPS,
    deadlineMs: performance.now() + 600,
  }
  const openIdx: {
    idx: number
    mesh: THREE.Mesh
    geometry: THREE.BufferGeometry
    totalGenus: number
  }[] = []
  let anyCapped = false
  let openTris = 0
  for (let i = 0; i < sources.length; i++) {
    const m = sources[i]!
    const info = meshBoundaryStats(m, m.geometry, topoCache, worldBudget)
    if (info.capped) anyCapped = true
    if (info.hasBoundary) {
      openTris += drawnTriangleCount(m)
      openIdx.push({ idx: i, mesh: m, geometry: m.geometry, totalGenus: info.totalGenus })
    }
  }
  if (openIdx.length < 2) return true
  if (anyCapped || openTris > 100_000) return false
  const stitched = crossMeshHasIncreasedGenus(openIdx)
  if (!stitched) return true
  const candGeo = buildWorldCombinedGeometry(
    openIdx.map((o) => ({ mesh: o.mesh, geometry: candidates[o.idx]!.geometry })),
  )
  return preservesMeshOpenings(new THREE.Mesh(stitched.srcGeo), new THREE.Mesh(candGeo))
}
