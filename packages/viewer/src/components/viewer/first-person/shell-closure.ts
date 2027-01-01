import type * as THREE from 'three'
import { buildCollinearLinesFromResidualTable, isLineEdgesBalanced } from './collinear-edges'
import { buildHalfEdgeTable, getTriVertexIndices } from './half-edge-table'

export interface ShellClosureInfo {
  closed: boolean
  area: number
  volume: number
  bounds: [number, number, number, number, number, number]
  samplePoint: [number, number, number]
}

/**
 * Exact T-junction-aware 3D line-sweep closure check + signed volume & cavity sample point.
 * Skips O(N) string allocation via an exact half-edge residual filter, detecting symmetric
 * open holes while tolerating CSG T-junction edge splits.
 */
export function computeShellClosure(
  tris: readonly number[],
  triVerts: Int32Array,
  vertexCount: number,
  pos: THREE.BufferAttribute | THREE.InterleavedBufferAttribute,
  idx: THREE.BufferAttribute | null,
): ShellClosureInfo {
  const emptyBounds: [number, number, number, number, number, number] = [0, 0, 0, 0, 0, 0]
  const emptySample: [number, number, number] = [0, 0, 0]
  if (tris.length < 4) {
    return { closed: false, area: 0, volume: 0, bounds: emptyBounds, samplePoint: emptySample }
  }

  let minX = Number.POSITIVE_INFINITY
  let minY = Number.POSITIVE_INFINITY
  let minZ = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let maxY = Number.NEGATIVE_INFINITY
  let maxZ = Number.NEGATIVE_INFINITY
  let cx = 0
  let cy = 0
  let cz = 0
  let vCount = 0

  for (let i = 0; i < tris.length; i += 1) {
    const [ia, ib, ic] = getTriVertexIndices(idx, tris[i]!)
    for (const vi of [ia, ib, ic]) {
      const x = pos.getX(vi)
      const y = pos.getY(vi)
      const z = pos.getZ(vi)
      cx += x
      cy += y
      cz += z
      vCount += 1
      if (x < minX) minX = x
      if (y < minY) minY = y
      if (z < minZ) minZ = z
      if (x > maxX) maxX = x
      if (y > maxY) maxY = y
      if (z > maxZ) maxZ = z
    }
  }
  const bounds: [number, number, number, number, number, number] = [
    minX,
    minY,
    minZ,
    maxX,
    maxY,
    maxZ,
  ]
  if (vCount > 0) {
    cx /= vCount
    cy /= vCount
    cz /= vCount
  }

  let totalArea = 0
  let volume = 0
  let bestTriAreaSq = -1
  let bestTx = 0
  let bestTy = 0
  let bestTz = 0
  let bestNx = 0
  let bestNy = 0
  let bestNz = 0

  for (let i = 0; i < tris.length; i += 1) {
    const [ia, ib, ic] = getTriVertexIndices(idx, tris[i]!)
    const rawAx = pos.getX(ia)
    const rawAy = pos.getY(ia)
    const rawAz = pos.getZ(ia)
    const rawBx = pos.getX(ib)
    const rawBy = pos.getY(ib)
    const rawBz = pos.getZ(ib)
    const rawCx = pos.getX(ic)
    const rawCy = pos.getY(ic)
    const rawCz = pos.getZ(ic)

    const ax = rawAx - cx
    const ay = rawAy - cy
    const az = rawAz - cz
    const bx = rawBx - cx
    const by = rawBy - cy
    const bz = rawBz - cz
    const cxp = rawCx - cx
    const cyp = rawCy - cy
    const czp = rawCz - cz

    const abx = bx - ax
    const aby = by - ay
    const abz = bz - az
    const acx = cxp - ax
    const acy = cyp - ay
    const acz = czp - az
    const nx = aby * acz - abz * acy
    const ny = abz * acx - abx * acz
    const nz = abx * acy - aby * acx
    const crossLenSq = nx * nx + ny * ny + nz * nz
    totalArea += 0.5 * Math.sqrt(crossLenSq)

    if (crossLenSq > bestTriAreaSq) {
      bestTriAreaSq = crossLenSq
      const invLen = 1 / Math.sqrt(crossLenSq)
      bestNx = nx * invLen
      bestNy = ny * invLen
      bestNz = nz * invLen
      bestTx = (rawAx + rawBx + rawCx) / 3
      bestTy = (rawAy + rawBy + rawCy) / 3
      bestTz = (rawAz + rawBz + rawCz) / 3
    }

    const bcrX = by * czp - bz * cyp
    const bcrY = bz * cxp - bx * czp
    const bcrZ = bx * cyp - by * cxp
    volume += (ax * bcrX + ay * bcrY + az * bcrZ) / 6
  }

  if (totalArea <= 1e-8 || Math.abs(volume) <= 1e-6 || bestTriAreaSq <= 0) {
    return { closed: false, area: totalArea, volume, bounds, samplePoint: emptySample }
  }

  const shellSign = volume > 0 ? 1 : -1
  const nudge = Math.min(1e-4, Math.cbrt(Math.abs(volume)) * 0.01)
  const samplePoint: [number, number, number] = [
    bestTx - shellSign * bestNx * nudge,
    bestTy - shellSign * bestNy * nudge,
    bestTz - shellSign * bestNz * nudge,
  ]

  const halfEdgeTable = buildHalfEdgeTable(tris, triVerts, vertexCount, idx, false)
  if (halfEdgeTable.residualCount === 0) {
    return { closed: true, area: totalArea, volume, bounds, samplePoint }
  }

  const lines = buildCollinearLinesFromResidualTable(halfEdgeTable, pos, cx, cy, cz)
  for (let i = 0; i < lines.length; i += 1) {
    if (!isLineEdgesBalanced(lines[i]!.edges, null)) {
      return { closed: false, area: totalArea, volume, bounds, samplePoint }
    }
  }

  return { closed: true, area: totalArea, volume, bounds, samplePoint }
}

export function partitionTrianglesByVertices(
  tris: readonly number[],
  triVerts: Int32Array,
): number[][] {
  if (tris.length < 4) return []
  const count = tris.length
  const parent = new Int32Array(count)
  for (let i = 0; i < count; i += 1) parent[i] = i
  const find = (x: number): number => {
    let curr = x
    while (parent[curr] !== curr) {
      parent[curr] = parent[parent[curr]!]!
      curr = parent[curr]!
    }
    return curr
  }
  const union = (a: number, b: number) => {
    const ra = find(a)
    const rb = find(b)
    if (ra !== rb) parent[ra] = rb
  }

  const vFirst = new Map<number, number>()
  for (let i = 0; i < count; i += 1) {
    const t = tris[i]!
    const base = t * 3
    for (let k = 0; k < 3; k += 1) {
      const vid = triVerts[base + k]!
      const prev = vFirst.get(vid)
      if (prev === undefined) vFirst.set(vid, i)
      else union(prev, i)
    }
  }

  const groups = new Map<number, number[]>()
  for (let i = 0; i < count; i += 1) {
    const root = find(i)
    let list = groups.get(root)
    if (!list) {
      list = []
      groups.set(root, list)
    }
    list.push(tris[i]!)
  }
  return Array.from(groups.values())
}
