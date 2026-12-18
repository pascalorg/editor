import * as THREE from 'three'
import {
  computePrincipalAxes,
  type EigenAxis,
  forEachLocalDrawnTriangle,
  forEachMeshGeometryTriangle,
  forEachTransformedDrawnTriangle,
  isThinAxes,
  meshRepresentativeMatrices,
  triangleOverlapsBox,
} from './visual-lod-axes'
import {
  collectProjectedTris,
  isGenusComponentBacked,
  meshBoundaryStats,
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

/** Reject simplified mid-tier candidates when decimation seals >18% of openings or collapses any individual hole. */
export function preservesMeshOpenings(
  source: THREE.Mesh,
  candidate: THREE.Mesh,
  sourceGeometry: THREE.BufferGeometry = source.geometry,
): boolean {
  const reps = meshRepresentativeMatrices(source)
  if (!reps) return false
  const t0 = performance.now()
  for (let ri = 0; ri < reps.length; ri++) {
    if (ri > 0 && performance.now() - t0 > 1500) return false
    const matrix = reps[ri]!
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
  const openEntries: {
    entry: MidOpeningEntry
    mesh: THREE.Mesh
    geometry: THREE.BufferGeometry
    totalGenus: number
  }[] = []
  for (const entry of entries) {
    const info = meshBoundaryStats(entry.mesh, entry.source, topoCache)
    if (info.hasBoundary) {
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
  const openIdx: {
    idx: number
    mesh: THREE.Mesh
    geometry: THREE.BufferGeometry
    totalGenus: number
  }[] = []
  for (let i = 0; i < sources.length; i++) {
    const m = sources[i]!
    const info = meshBoundaryStats(m, m.geometry, topoCache)
    if (info.hasBoundary) {
      openIdx.push({ idx: i, mesh: m, geometry: m.geometry, totalGenus: info.totalGenus })
    }
  }
  if (openIdx.length < 2) return true
  const stitched = crossMeshHasIncreasedGenus(openIdx)
  if (!stitched) return true
  const candGeo = buildWorldCombinedGeometry(
    openIdx.map((o) => ({ mesh: o.mesh, geometry: candidates[o.idx]!.geometry })),
  )
  return preservesMeshOpenings(new THREE.Mesh(stitched.srcGeo), new THREE.Mesh(candGeo))
}
