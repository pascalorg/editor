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
import {
  collectProjectedTris,
  isGenusComponentBacked,
  meshBoundaryStats,
  type WorldTopoBudget,
} from './visual-lod-coverage'
import { buildComponentMesh, preservesTopologicalOpenings } from './visual-lod-raycheck'
import { collectLocalFeatureScanCoords, faceOpeningSealedRatio } from './visual-lod-scanlines'
import { extractMeshTopology, type MeshTopology } from './visual-lod-topology'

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
    const minGap = 0.001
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

type CompEntry = {
  minX: number
  maxX: number
  minY: number
  maxY: number
  minZ: number
  maxZ: number
  need: number
  seen: Set<string>
}

function preservesSolidComponents(
  srcTopo: MeshTopology,
  candGeo: THREE.BufferGeometry,
  matrix: THREE.Matrix4,
): boolean {
  const eps = 1e-5
  const qEps = Math.max(1e-7, 1e-6 * srcTopo.diag)
  const ptKey = (p: THREE.Vector3) =>
    `${Math.round(p.x / qEps)},${Math.round(p.y / qEps)},${Math.round(p.z / qEps)}`
  const comps: CompEntry[] = []
  for (const comp of srcTopo.components) {
    if (comp.triCount < 4) continue
    if (Math.hypot(comp.maxX - comp.minX, comp.maxY - comp.minY, comp.maxZ - comp.minZ) < 0.002) {
      continue
    }
    comps.push({
      minX: comp.minX - eps,
      maxX: comp.maxX + eps,
      minY: comp.minY - eps,
      maxY: comp.maxY + eps,
      minZ: comp.minZ - eps,
      maxZ: comp.maxZ + eps,
      need: comp.closed ? 4 : 1,
      seen: new Set(),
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

  forEachTransformedDrawnTriangle(candGeo, matrix, (a, b, c) => {
    const cx = (a.x + b.x + c.x) / 3
    const cy = (a.y + b.y + c.y) / 3
    const cz = (a.z + b.z + c.z) / 3
    let triKey: string | undefined
    let degenerate = false
    const checkList = (list: CompEntry[] | undefined): boolean => {
      if (!list) return false
      for (let i = list.length - 1; i >= 0; i--) {
        const r = list[i]!
        if (r.need <= 0) {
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
          cz > r.maxZ
        ) {
          continue
        }
        if (!triKey) {
          const ks = [ptKey(a), ptKey(b), ptKey(c)].sort()
          if (ks[0] === ks[1] || ks[1] === ks[2]) {
            degenerate = true
            return false
          }
          triKey = `${ks[0]}|${ks[1]}|${ks[2]}`
        }
        if (r.seen.has(triKey)) continue
        r.seen.add(triKey)
        if (--r.need <= 0) {
          activeCount--
          list[i] = list[list.length - 1]!
          list.pop()
          if (activeCount <= 0) return true
        }
      }
      return false
    }
    if (checkList(large) || degenerate || activeCount <= 0) return activeCount <= 0
    if (buckets) {
      const key = `${Math.floor(cx / cellSize)},${Math.floor(cy / cellSize)},${Math.floor(cz / cellSize)}`
      checkList(buckets.get(key))
    }
    return activeCount <= 0
  })
  return activeCount === 0
}

type SceneOpeningBudget = {
  lastMs: number
  cumulativeMs: number
  multiRepCount: number
  multiRepMeshes: WeakSet<THREE.Mesh>
}

const SCENE_OPENING_BUDGETS = new WeakMap<THREE.Object3D, SceneOpeningBudget>()
const SCENE_OPENING_TIME_MS = 800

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
  if (budget.cumulativeMs >= SCENE_OPENING_TIME_MS) return false
  const reps = meshRepresentativeMatrices(source)
  if (!reps) return false
  if (reps.length > 1 && !budget.multiRepMeshes.has(source)) {
    if (budget.multiRepCount + reps.length > MAX_OPENING_REPS) return false
    budget.multiRepMeshes.add(source)
    budget.multiRepCount += reps.length
  }
  try {
    for (let ri = 0; ri < reps.length; ri++) {
      if (budget.cumulativeMs + (performance.now() - callT0) >= SCENE_OPENING_TIME_MS) {
        return false
      }
      const matrix = reps[ri]!
      const axes = computePrincipalAxes((v) =>
        forEachTransformedDrawnTriangle(sourceGeometry, matrix, v),
      )
      if (!axes) continue
      const thin = isThinAxes(axes)
      const srcTopo = extractMeshTopology(sourceGeometry, matrix)
      if (
        !preservesTopologicalOpenings(sourceGeometry, candidate.geometry, matrix, srcTopo, false)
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
        if (!preservesSolidComponents(srcTopo, candidate.geometry, matrix)) return false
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
          const pad = Math.min(1e-3, 1e-3 * srcTopo.diag)
          for (let ci = 0; ci < srcTopo.components.length; ci++) {
            const comp = srcTopo.components[ci]!
            if (comp.triCount < 4 || (!scanAll && comp.genus < 1)) continue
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
                !isGenusComponentBacked(compMesh, comp.genus, [solidMesh], emptyCache)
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
  } finally {
    const end = performance.now()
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
    deadlineMs: performance.now() + 400,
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
    deadlineMs: performance.now() + 400,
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
