import * as THREE from 'three'
import { drawnTriangleCount, isNonUniformMatrix, matrixMaxScale } from './visual-lod-axes'
import { consumeWork, type Vec3Tuple, type WorkBudget } from './visual-lod-intersections'
import { isExemptLathePoles, type UnbackedLoop } from './visual-lod-lathe'
import { holeProbeSealedBySolid } from './visual-lod-loop-seal'
import {
  drawRangeWindow,
  extractMeshTopology,
  getCachedTopology,
  type LoopProbe,
  type MeshTopology,
} from './visual-lod-topology'

function collectTransformedTris(
  geometry: THREE.BufferGeometry,
  matrix: THREE.Matrix4,
): Float64Array {
  const pos = geometry.getAttribute('position')
  if (!pos) return new Float64Array(0)
  const idx = geometry.index
  const { start, end } = drawRangeWindow(geometry)
  const out = new Float64Array(Math.floor((end - start) / 3) * 9)
  const c0 = new THREE.Vector3()
  const c1 = new THREE.Vector3()
  const c2 = new THREE.Vector3()
  let ptr = 0
  for (let i = start; i + 2 < end; i += 3) {
    const i0 = idx ? idx.getX(i) : i
    const i1 = idx ? idx.getX(i + 1) : i + 1
    const i2 = idx ? idx.getX(i + 2) : i + 2
    c0.fromBufferAttribute(pos, i0).applyMatrix4(matrix)
    c1.fromBufferAttribute(pos, i1).applyMatrix4(matrix)
    c2.fromBufferAttribute(pos, i2).applyMatrix4(matrix)
    out[ptr++] = c0.x
    out[ptr++] = c0.y
    out[ptr++] = c0.z
    out[ptr++] = c1.x
    out[ptr++] = c1.y
    out[ptr++] = c1.z
    out[ptr++] = c2.x
    out[ptr++] = c2.y
    out[ptr++] = c2.z
  }
  return out
}

function collectWorldTris(meshes: readonly THREE.Mesh[], maxTris = 150_000): Float64Array | null {
  let totalTris = 0
  for (const mesh of meshes) {
    totalTris += drawnTriangleCount(mesh)
    if (totalTris > maxTris) return null
  }
  const out = new Float64Array(totalTris * 9)
  const a = new THREE.Vector3()
  const b = new THREE.Vector3()
  const c = new THREE.Vector3()
  const instance = new THREE.Matrix4()
  const world = new THREE.Matrix4()
  let ptr = 0
  for (const mesh of meshes) {
    const g = mesh.geometry
    const pos = g.getAttribute('position')
    if (!pos) continue
    const idx = g.index
    const { start, end } = drawRangeWindow(g)
    const instanced = mesh as THREE.InstancedMesh
    const instances = instanced.isInstancedMesh ? instanced.count : 1
    for (let k = 0; k < instances; k++) {
      if (instanced.isInstancedMesh) {
        instanced.getMatrixAt(k, instance)
        world.multiplyMatrices(mesh.matrixWorld, instance)
      } else {
        world.copy(mesh.matrixWorld)
      }
      for (let i = start; i + 2 < end; i += 3) {
        const i0 = idx ? idx.getX(i) : i
        const i1 = idx ? idx.getX(i + 1) : i + 1
        const i2 = idx ? idx.getX(i + 2) : i + 2
        a.fromBufferAttribute(pos, i0).applyMatrix4(world)
        b.fromBufferAttribute(pos, i1).applyMatrix4(world)
        c.fromBufferAttribute(pos, i2).applyMatrix4(world)
        out[ptr++] = a.x
        out[ptr++] = a.y
        out[ptr++] = a.z
        out[ptr++] = b.x
        out[ptr++] = b.y
        out[ptr++] = b.z
        out[ptr++] = c.x
        out[ptr++] = c.y
        out[ptr++] = c.z
      }
    }
  }
  return ptr < out.length ? out.subarray(0, ptr) : out
}

function segmentHitsAnyTri(
  ox: number,
  oy: number,
  oz: number,
  dx: number,
  dy: number,
  dz: number,
  tris: Float64Array,
): boolean {
  const aabbEps = 1e-6
  const baryEps = 1e-10
  const sMinX = Math.min(ox, ox + dx) - aabbEps
  const sMaxX = Math.max(ox, ox + dx) + aabbEps
  const sMinY = Math.min(oy, oy + dy) - aabbEps
  const sMaxY = Math.max(oy, oy + dy) + aabbEps
  const sMinZ = Math.min(oz, oz + dz) - aabbEps
  const sMaxZ = Math.max(oz, oz + dz) + aabbEps

  for (let i = 0; i < tris.length; i += 9) {
    const ax = tris[i]!,
      ay = tris[i + 1]!,
      az = tris[i + 2]!
    const bx = tris[i + 3]!,
      by = tris[i + 4]!,
      bz = tris[i + 5]!
    const cx = tris[i + 6]!,
      cy = tris[i + 7]!,
      cz = tris[i + 8]!
    if (
      Math.max(ax, bx, cx) < sMinX ||
      Math.min(ax, bx, cx) > sMaxX ||
      Math.max(ay, by, cy) < sMinY ||
      Math.min(ay, by, cy) > sMaxY ||
      Math.max(az, bz, cz) < sMinZ ||
      Math.min(az, bz, cz) > sMaxZ
    ) {
      continue
    }
    const e1x = bx - ax,
      e1y = by - ay,
      e1z = bz - az
    const e2x = cx - ax,
      e2y = cy - ay,
      e2z = cz - az
    const px = dy * e2z - dz * e2y
    const py = dz * e2x - dx * e2z
    const pz = dx * e2y - dy * e2x
    const det = e1x * px + e1y * py + e1z * pz
    if (Math.abs(det) < 1e-14) continue
    const invDet = 1 / det
    const tx = ox - ax,
      ty = oy - ay,
      tz = oz - az
    const u = (tx * px + ty * py + tz * pz) * invDet
    if (u < -baryEps || u > 1 + baryEps) continue
    const qx = ty * e1z - tz * e1y
    const qy = tz * e1x - tx * e1z
    const qz = tx * e1y - ty * e1x
    const v = (dx * qx + dy * qy + dz * qz) * invDet
    if (v < -baryEps || u + v > 1 + baryEps) continue
    const t = (e2x * qx + e2y * qy + e2z * qz) * invDet
    if (t >= 0 && t <= 1) return true
  }
  return false
}

function isHoleSealedBySolidTris(
  p: LoopProbe,
  world: THREE.Matrix4 | undefined,
  normal: THREE.Vector3,
  flushTol: number,
  scaledDiam: number,
  solidTris: Float64Array,
  scratchPt: THREE.Vector3,
): boolean {
  const pts = p.samples?.length ? p.samples : ([[p.cx, p.cy, p.cz]] as const)
  for (const [sx, sy, sz] of pts) {
    scratchPt.set(sx, sy, sz)
    if (world) scratchPt.applyMatrix4(world)
    if (
      !segmentHitsAnyTri(
        scratchPt.x - flushTol * normal.x,
        scratchPt.y - flushTol * normal.y,
        scratchPt.z - flushTol * normal.z,
        2 * flushTol * normal.x,
        2 * flushTol * normal.y,
        2 * flushTol * normal.z,
        solidTris,
      )
    ) {
      return false
    }
  }
  return (
    !p.loopPts?.length ||
    holeProbeSealedBySolid(p.loopPts, world, normal, solidTris, flushTol, scaledDiam)
  )
}

export function preservesTopologicalOpenings(
  sourceGeo: THREE.BufferGeometry,
  candGeo: THREE.BufferGeometry,
  matrix: THREE.Matrix4,
  srcTopo: MeshTopology,
  requireGenusPreserve: boolean,
  workBudget?: WorkBudget,
): boolean {
  const rawProbes = srcTopo.notchProbes.length
    ? [...srcTopo.holeProbes, ...srcTopo.notchProbes]
    : srcTopo.holeProbes
  const probes = rawProbes.filter((p) => p.diam >= 0.002 && (p.isNotch || p.area > 1e-6))
  if (probes.length > 0) {
    const srcTris = collectTransformedTris(sourceGeo, matrix)
    const srcTriCost = srcTris.length / 9
    const clearProbes: [number, number, number, number, number, number][] = []
    const occludedHoles: LoopProbe[] = []
    for (const p of probes) {
      const h = Math.max(0.004, Math.min(0.06, 0.35 * p.diam))
      const dx = 2 * h * p.nx,
        dy = 2 * h * p.ny,
        dz = 2 * h * p.nz
      const pts = p.samples?.length ? p.samples : ([[p.cx, p.cy, p.cz]] as const)
      let anyClear = false
      for (const [sx, sy, sz] of pts) {
        if (consumeWork(workBudget, srcTriCost, true)) return false
        const ox = sx - h * p.nx,
          oy = sy - h * p.ny,
          oz = sz - h * p.nz
        if (!segmentHitsAnyTri(ox, oy, oz, dx, dy, dz, srcTris)) {
          clearProbes.push([ox, oy, oz, dx, dy, dz])
          anyClear = true
        }
      }
      if (!anyClear && !p.isNotch) occludedHoles.push(p)
    }
    if (clearProbes.length > 0) {
      const candTris = collectTransformedTris(candGeo, matrix)
      const candTriCost = candTris.length / 9
      for (const [ox, oy, oz, dx, dy, dz] of clearProbes) {
        if (consumeWork(workBudget, candTriCost, true)) return false
        if (segmentHitsAnyTri(ox, oy, oz, dx, dy, dz, candTris)) return false
      }
    }
    if (occludedHoles.length > 0) {
      const isClosedSolid = (ci: number) => {
        const c = srcTopo.components[ci]!
        return c.closed && c.genus === 0
      }
      const srcSolid = srcTopo.components.some((c) => c.closed && c.genus === 0)
        ? buildComponentMesh(srcTopo, undefined, isClosedSolid)
        : null
      const srcSolidTris = srcSolid ? collectWorldTris([srcSolid]) : null
      if (!srcSolidTris) return false
      const solidTriCost = srcSolidTris.length / 9
      const flushTol = Math.min(0.002, Math.max(2e-4, 2.5e-5 * srcTopo.diag))
      const sNorm = new THREE.Vector3(),
        sPt = new THREE.Vector3()
      for (const p of occludedHoles) {
        if (consumeWork(workBudget, solidTriCost * 4, true)) return false
        sNorm.set(p.nx, p.ny, p.nz)
        if (!isHoleSealedBySolidTris(p, undefined, sNorm, flushTol, p.diam, srcSolidTris, sPt)) {
          return false
        }
      }
    }
  }

  // Hidden or oblique manifold tunnels must preserve genus and manifoldness after decimation.
  if (requireGenusPreserve && srcTopo.manifoldGenus >= 1) {
    const candTopo = extractMeshTopology(candGeo, matrix)
    if (
      candTopo.nonManifoldEdges > srcTopo.nonManifoldEdges ||
      candTopo.boundaryPinches > srcTopo.boundaryPinches ||
      candTopo.manifoldGenus < srcTopo.manifoldGenus
    ) {
      return false
    }
  }

  return true
}

export function buildComponentMesh(
  topo: MeshTopology,
  world: THREE.Matrix4 | undefined,
  matchComp: (ci: number) => boolean,
): THREE.Mesh | null {
  const { coords, dedupTris, triComp } = topo
  const pt = new THREE.Vector3()
  const positions: number[] = []
  for (let t = 0; t < triComp.length; t++) {
    if (!matchComp(triComp[t]!)) continue
    for (let k = 0; k < 3; k++) {
      const v = dedupTris[3 * t + k]!
      pt.set(coords[3 * v]!, coords[3 * v + 1]!, coords[3 * v + 2]!)
      if (world) pt.applyMatrix4(world)
      positions.push(pt.x, pt.y, pt.z)
    }
  }
  if (!positions.length) return null
  const geo = new THREE.BufferGeometry()
  geo.setAttribute('position', new THREE.BufferAttribute(new Float64Array(positions), 3))
  return new THREE.Mesh(geo)
}

export function collectSolidBackingMeshes(
  sourceMesh: THREE.Mesh | undefined,
  sourceWorld: THREE.Matrix4 | undefined,
  sourceTopo: MeshTopology,
  sourceWorldBaked: boolean,
  allMeshes: readonly THREE.Mesh[],
  topoCache: Map<THREE.BufferGeometry, MeshTopology>,
): THREE.Mesh[] {
  const isClosedSolid = (c: { closed: boolean; genus: number }) => c.closed && c.genus === 0
  const out: THREE.Mesh[] = []
  if (sourceTopo.components.some(isClosedSolid)) {
    const selfSolid = buildComponentMesh(
      sourceTopo,
      sourceWorldBaked ? undefined : sourceWorld,
      (ci) => isClosedSolid(sourceTopo.components[ci]!),
    )
    if (selfSolid) out.push(selfSolid)
  }
  for (const other of allMeshes) {
    if (other === sourceMesh) continue
    const otherTopo = getCachedTopology(other.geometry, topoCache)
    if (
      otherTopo.boundaryEdgeCount === 0 &&
      otherTopo.nonManifoldEdges === 0 &&
      otherTopo.manifoldGenus === 0
    ) {
      out.push(other)
      continue
    }
    if (!otherTopo.components.some(isClosedSolid)) continue
    const inst = other as THREE.InstancedMesh
    if (inst.isInstancedMesh) {
      if (inst.count <= 0) continue
      const localSolid = buildComponentMesh(otherTopo, undefined, (ci) =>
        isClosedSolid(otherTopo.components[ci]!),
      )
      if (localSolid) {
        const instSolid = new THREE.InstancedMesh(localSolid.geometry, undefined, inst.count)
        instSolid.instanceMatrix.copy(inst.instanceMatrix)
        instSolid.matrixWorld.copy(other.matrixWorld)
        out.push(instSolid)
      }
    } else {
      const solidPart = buildComponentMesh(otherTopo, other.matrixWorld, (ci) =>
        isClosedSolid(otherTopo.components[ci]!),
      )
      if (solidPart) out.push(solidPart)
    }
  }
  return out
}

export function hasUnbackedTopologicalOpenings(
  cMeshes: readonly THREE.Mesh[],
  allMeshes: readonly THREE.Mesh[],
  topoCache: Map<THREE.BufferGeometry, MeshTopology>,
  isThinMesh: (mesh: THREE.Mesh) => boolean,
  isGenusComponentBacked: (
    compMesh: THREE.Mesh,
    compGenus: number,
    solidBackingMeshes: readonly THREE.Mesh[],
  ) => boolean,
  workBudget?: WorkBudget,
  exemptPolePolys?: Vec3Tuple[][],
): boolean {
  let allTris: Float64Array | null | undefined
  const instance = new THREE.Matrix4(),
    world = new THREE.Matrix4(),
    unitWorld = new THREE.Matrix4(),
    nMat = new THREE.Matrix3(),
    pt = new THREE.Vector3(),
    normal = new THREE.Vector3(),
    samplePt = new THREE.Vector3()
  const fallbackDeadline = workBudget ? workBudget.deadlineMs : performance.now() + 600
  const budgetExpired = () =>
    workBudget ? consumeWork(workBudget, 0, true) : performance.now() > fallbackDeadline
  let useWorldCount = 0

  const needsWorldTopo = (worldMat: THREE.Matrix4, scale: number, baseTopo: MeshTopology) =>
    isNonUniformMatrix(worldMat) ||
    scale < 1e-4 ||
    scale > 1e4 ||
    baseTopo.diag < 1e-4 ||
    baseTopo.diag > 1e4

  for (const mesh of cMeshes) {
    if (budgetExpired()) return true
    const baseTopo = getCachedTopology(mesh.geometry, topoCache)
    const instanced = mesh as THREE.InstancedMesh
    const instanceCount = instanced.isInstancedMesh ? instanced.count : 1
    if (instanceCount <= 0) continue

    let order: { k: number; scale: number; useWorld: boolean }[] | undefined
    if (instanced.isInstancedMesh && instanceCount > 1) {
      order = []
      for (let k = 0; k < instanceCount; k++) {
        if ((k & 255) === 0 && (consumeWork(workBudget, 256, true) || budgetExpired())) return true
        instanced.getMatrixAt(k, instance)
        world.multiplyMatrices(mesh.matrixWorld, instance)
        const scale = matrixMaxScale(world)
        if (!Number.isFinite(scale) || !(scale > 0)) continue
        const useWorld = needsWorldTopo(world, scale, baseTopo)
        if (!useWorld && baseTopo.holeProbes.length === 0 && baseTopo.manifoldGenus === 0) continue
        if (useWorld && ++useWorldCount > 32) return true
        order.push({ k, scale, useWorld })
      }
      if (!order.length) continue
      order.sort((u, v) => v.scale - u.scale)
    }

    const runCount = order ? order.length : instanceCount
    for (let idx = 0; idx < runCount; idx++) {
      if (idx > 0 && budgetExpired()) return true
      const k = order ? order[idx]!.k : idx
      if (instanced.isInstancedMesh) {
        instanced.getMatrixAt(k, instance)
        world.multiplyMatrices(mesh.matrixWorld, instance)
      } else {
        world.copy(mesh.matrixWorld)
      }
      const scale = order ? order[idx]!.scale : matrixMaxScale(world)
      if (!Number.isFinite(scale) || !(scale > 0)) continue

      const useWorld = order ? order[idx]!.useWorld : needsWorldTopo(world, scale, baseTopo)
      if (!useWorld && baseTopo.holeProbes.length === 0 && baseTopo.manifoldGenus === 0) continue
      if (!order && useWorld && ++useWorldCount > 32) return true
      const topo = useWorld ? extractMeshTopology(mesh.geometry, world) : baseTopo
      const effScale = useWorld ? 1 : scale
      if (topo.diag * effScale <= 1e-6) continue

      let solidBacking: THREE.Mesh[] | undefined
      if (topo.holeProbes.length > 0) {
        if (!useWorld) {
          const sInv = 1 / effScale
          const we = world.elements
          unitWorld.set(
            we[0]! * sInv,
            we[4]! * sInv,
            we[8]! * sInv,
            0,
            we[1]! * sInv,
            we[5]! * sInv,
            we[9]! * sInv,
            0,
            we[2]! * sInv,
            we[6]! * sInv,
            we[10]! * sInv,
            0,
            0,
            0,
            0,
            1,
          )
          nMat.getNormalMatrix(unitWorld)
        }
        const areaScale = effScale * effScale
        const scaledTotalArea = topo.totalArea * areaScale
        const scaledDiag = topo.diag * effScale
        const flushTol = Math.min(0.002, Math.max(2e-4, 2.5e-5 * scaledDiag))
        let solidTris: Float64Array | null | undefined

        const unbacked: UnbackedLoop[] = []
        let backedBySolidCount = 0
        for (const p of topo.holeProbes) {
          const scaledDiam = p.diam * effScale
          const scaledArea = p.area * areaScale
          if (scaledDiam < 0.002 || scaledArea <= 1e-6) continue
          if (useWorld) {
            pt.set(p.cx, p.cy, p.cz)
            normal.set(p.nx, p.ny, p.nz)
          } else {
            pt.set(p.cx, p.cy, p.cz).applyMatrix4(world)
            normal.set(p.nx, p.ny, p.nz).applyMatrix3(nMat)
          }
          const nl = normal.length()
          if (!Number.isFinite(nl) || !(nl > 0)) continue
          normal.divideScalar(nl)
          if (solidTris === undefined) {
            solidBacking = collectSolidBackingMeshes(
              mesh,
              world,
              topo,
              useWorld,
              allMeshes,
              topoCache,
            )
            solidTris = solidBacking.length ? collectWorldTris(solidBacking) : null
          }
          const h = Math.max(0.001, Math.min(0.06, 0.35 * scaledDiam))
          if (
            !solidTris ||
            !isHoleSealedBySolidTris(
              p,
              useWorld ? undefined : world,
              normal,
              flushTol,
              scaledDiam,
              solidTris,
              samplePt,
            )
          ) {
            unbacked.push({
              cx: pt.x,
              cy: pt.y,
              cz: pt.z,
              nx: normal.x,
              ny: normal.y,
              nz: normal.z,
              area: scaledArea,
              diam: scaledDiam,
              h,
              loopPts: p.loopPts,
            })
          } else {
            backedBySolidCount++
          }
        }
        if (unbacked.length > 0) {
          if (allTris === undefined) allTris = collectWorldTris(allMeshes)
          if (
            !allTris ||
            !isExemptLathePoles(
              mesh,
              topo,
              world,
              useWorld,
              unbacked,
              scaledTotalArea,
              scaledDiag,
              allTris,
              isThinMesh,
              segmentHitsAnyTri,
              exemptPolePolys,
            )
          ) {
            return true
          }
        }
        if (backedBySolidCount > 0 && solidBacking && isThinMesh(mesh)) {
          const openMesh = buildComponentMesh(
            topo,
            useWorld ? undefined : world,
            (ci) => !topo.components[ci]!.closed,
          )
          if (openMesh && !isGenusComponentBacked(openMesh, 1, solidBacking)) return true
        }
      }

      if (topo.manifoldGenus >= 1) {
        solidBacking ??= collectSolidBackingMeshes(
          mesh,
          world,
          topo,
          useWorld,
          allMeshes,
          topoCache,
        )
        if (solidBacking.length === 0) return true
        for (let ci = 0; ci < topo.components.length; ci++) {
          const compGenus = topo.components[ci]!.genus
          if (compGenus < 1) continue
          const compMesh = buildComponentMesh(
            topo,
            useWorld ? undefined : world,
            (idxComp) => idxComp === ci,
          )
          if (compMesh && !isGenusComponentBacked(compMesh, compGenus, solidBacking)) return true
        }
      }
    }
  }
  return false
}
