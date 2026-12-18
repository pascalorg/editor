import * as THREE from 'three'
import { isNonUniformMatrix, matrixMaxScale } from './visual-lod-axes'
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

function collectWorldTris(meshes: readonly THREE.Mesh[]): Float64Array {
  const out: number[] = []
  const a = new THREE.Vector3()
  const b = new THREE.Vector3()
  const c = new THREE.Vector3()
  const instance = new THREE.Matrix4()
  const world = new THREE.Matrix4()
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
        out.push(a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z)
      }
    }
  }
  return Float64Array.from(out)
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
  const eps = 1e-6
  const sMinX = Math.min(ox, ox + dx) - eps
  const sMaxX = Math.max(ox, ox + dx) + eps
  const sMinY = Math.min(oy, oy + dy) - eps
  const sMaxY = Math.max(oy, oy + dy) + eps
  const sMinZ = Math.min(oz, oz + dz) - eps
  const sMaxZ = Math.max(oz, oz + dz) + eps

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
    if (u < -eps || u > 1 + eps) continue
    const qx = ty * e1z - tz * e1y
    const qy = tz * e1x - tx * e1z
    const qz = tx * e1y - ty * e1x
    const v = (dx * qx + dy * qy + dz * qz) * invDet
    if (v < -eps || u + v > 1 + eps) continue
    const t = (e2x * qx + e2y * qy + e2z * qz) * invDet
    if (t >= 0 && t <= 1) return true
  }
  return false
}

export function preservesTopologicalOpenings(
  sourceGeo: THREE.BufferGeometry,
  candGeo: THREE.BufferGeometry,
  matrix: THREE.Matrix4,
  srcTopo: MeshTopology,
  requireGenusPreserve: boolean,
): boolean {
  const rawProbes = srcTopo.notchProbes.length
    ? [...srcTopo.holeProbes, ...srcTopo.notchProbes]
    : srcTopo.holeProbes
  const probes = rawProbes.filter((p) => p.diam >= 0.002 && (p.isNotch || p.area > 1e-6))
  if (probes.length > 0) {
    const srcTris = collectTransformedTris(sourceGeo, matrix)
    const clearProbes: {
      ox: number
      oy: number
      oz: number
      dx: number
      dy: number
      dz: number
    }[] = []
    const occludedHoles: LoopProbe[] = []
    for (const p of probes) {
      const h = Math.max(0.004, Math.min(0.06, 0.35 * p.diam))
      const ox = p.cx - h * p.nx
      const oy = p.cy - h * p.ny
      const oz = p.cz - h * p.nz
      const dx = 2 * h * p.nx
      const dy = 2 * h * p.ny
      const dz = 2 * h * p.nz
      if (!segmentHitsAnyTri(ox, oy, oz, dx, dy, dz, srcTris)) {
        clearProbes.push({ ox, oy, oz, dx, dy, dz })
      } else if (!p.isNotch) {
        occludedHoles.push(p)
      }
    }
    if (clearProbes.length > 0) {
      const candTris = collectTransformedTris(candGeo, matrix)
      for (const q of clearProbes) {
        if (segmentHitsAnyTri(q.ox, q.oy, q.oz, q.dx, q.dy, q.dz, candTris)) return false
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
      const flushTol = Math.max(2e-4, 2.5e-5 * srcTopo.diag)
      for (const p of occludedHoles) {
        if (
          !segmentHitsAnyTri(
            p.cx - flushTol * p.nx,
            p.cy - flushTol * p.ny,
            p.cz - flushTol * p.nz,
            2 * flushTol * p.nx,
            2 * flushTol * p.ny,
            2 * flushTol * p.nz,
            srcSolidTris,
          )
        ) {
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

type UnbackedLoop = {
  cx: number
  cy: number
  cz: number
  nx: number
  ny: number
  nz: number
  area: number
  diam: number
  h: number
}

function isExemptLathePoles(
  mesh: THREE.Mesh,
  unbacked: readonly UnbackedLoop[],
  scaledTotalArea: number,
  scaledDiag: number,
  allTris: Float64Array,
  isThinMesh: (mesh: THREE.Mesh) => boolean,
): boolean {
  if (isThinMesh(mesh) || unbacked.length === 0 || unbacked.length > 2) return false
  if (!unbacked.every((u) => u.area < 0.0005 * scaledTotalArea && u.diam < 0.025 * scaledDiag)) {
    return false
  }
  if (unbacked.length === 1) {
    const u = unbacked[0]!
    return (
      segmentHitsAnyTri(
        u.cx + u.h * u.nx,
        u.cy + u.h * u.ny,
        u.cz + u.h * u.nz,
        2 * scaledDiag * u.nx,
        2 * scaledDiag * u.ny,
        2 * scaledDiag * u.nz,
        allTris,
      ) ||
      segmentHitsAnyTri(
        u.cx - u.h * u.nx,
        u.cy - u.h * u.ny,
        u.cz - u.h * u.nz,
        -2 * scaledDiag * u.nx,
        -2 * scaledDiag * u.ny,
        -2 * scaledDiag * u.nz,
        allTris,
      )
    )
  }
  const a = unbacked[0]!
  const b = unbacked[1]!
  if (Math.abs(a.nx * b.nx + a.ny * b.ny + a.nz * b.nz) <= 0.98) return false
  const dx = b.cx - a.cx
  const dy = b.cy - a.cy
  const dz = b.cz - a.cz
  const dist = Math.hypot(dx, dy, dz)
  if (dist <= 0.25 * scaledDiag) return false
  return Math.abs((dx * a.nx + dy * a.ny + dz * a.nz) / dist) > 0.98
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
): boolean {
  let allTris: Float64Array | undefined
  const instance = new THREE.Matrix4()
  const world = new THREE.Matrix4()
  const unitWorld = new THREE.Matrix4()
  const nMat = new THREE.Matrix3()
  const pt = new THREE.Vector3()
  const normal = new THREE.Vector3()

  for (const mesh of cMeshes) {
    const baseTopo = getCachedTopology(mesh.geometry, topoCache)
    const instanced = mesh as THREE.InstancedMesh
    const instanceCount = instanced.isInstancedMesh ? instanced.count : 1
    if (instanceCount <= 0) continue

    let order: { k: number; scale: number; useWorld: boolean }[] | undefined
    if (instanced.isInstancedMesh && instanceCount > 1) {
      order = []
      for (let k = 0; k < instanceCount; k++) {
        instanced.getMatrixAt(k, instance)
        world.multiplyMatrices(mesh.matrixWorld, instance)
        const scale = matrixMaxScale(world)
        if (!Number.isFinite(scale) || !(scale > 0)) continue
        const useWorld =
          isNonUniformMatrix(world) ||
          scale < 1e-4 ||
          scale > 1e4 ||
          baseTopo.diag < 1e-4 ||
          baseTopo.diag > 1e4
        if (!useWorld && baseTopo.holeProbes.length === 0 && baseTopo.manifoldGenus === 0) {
          continue
        }
        order.push({ k, scale, useWorld })
      }
      if (!order.length) continue
      order.sort((u, v) => v.scale - u.scale)
    }

    const runCount = order ? order.length : instanceCount
    for (let idx = 0; idx < runCount; idx++) {
      const k = order ? order[idx]!.k : idx
      if (instanced.isInstancedMesh) {
        instanced.getMatrixAt(k, instance)
        world.multiplyMatrices(mesh.matrixWorld, instance)
      } else {
        world.copy(mesh.matrixWorld)
      }
      const scale = order ? order[idx]!.scale : matrixMaxScale(world)
      if (!Number.isFinite(scale) || !(scale > 0)) continue

      const useWorld = order
        ? order[idx]!.useWorld
        : isNonUniformMatrix(world) ||
          scale < 1e-4 ||
          scale > 1e4 ||
          baseTopo.diag < 1e-4 ||
          baseTopo.diag > 1e4
      if (!useWorld && baseTopo.holeProbes.length === 0 && baseTopo.manifoldGenus === 0) {
        continue
      }
      const topo = useWorld ? extractMeshTopology(mesh.geometry, world) : baseTopo
      const effScale = useWorld ? 1 : scale
      if (topo.diag * effScale <= 1e-6) continue

      let solidBacking: THREE.Mesh[] | undefined
      if (topo.holeProbes.length > 0) {
        if (!useWorld) {
          const invS = 1 / effScale
          const we = world.elements
          unitWorld.set(
            we[0]! * invS,
            we[4]! * invS,
            we[8]! * invS,
            0,
            we[1]! * invS,
            we[5]! * invS,
            we[9]! * invS,
            0,
            we[2]! * invS,
            we[6]! * invS,
            we[10]! * invS,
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
        const flushTol = Math.max(2e-4, 2.5e-5 * scaledDiag)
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
            !segmentHitsAnyTri(
              pt.x - flushTol * normal.x,
              pt.y - flushTol * normal.y,
              pt.z - flushTol * normal.z,
              2 * flushTol * normal.x,
              2 * flushTol * normal.y,
              2 * flushTol * normal.z,
              solidTris,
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
            })
          } else {
            backedBySolidCount++
          }
        }
        if (unbacked.length > 0) {
          allTris ??= collectWorldTris(allMeshes)
          if (
            !isExemptLathePoles(mesh, unbacked, scaledTotalArea, scaledDiag, allTris, isThinMesh)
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
