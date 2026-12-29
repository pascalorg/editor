import {
  heightAt,
  normalAt,
  type Ring,
  type TerrainField,
  type TerrainTileNode,
  tileFieldOf,
} from '@pascal-app/core'
import type { GroundCutFaceSpec } from '../site/ramp-cut-faces'
import { getTerrainBreakGround } from '../site/terrain-break-split'
import type { TerrainMeshBuffers } from '../site/terrain-geometry'
import { breaksClearOfTile, holesOverlapTile, isExactFlatTileWithFlatHalo } from './flat-tile'
import type { TerrainTileRenderOptions } from './geometry'

export const TERRAIN_TILE_LOD1_STRIDE = 4

/**
 * Watertight stitched-rim LOD1 mesh (`481` verts / `704` tris on a `65×65` tile):
 * preserves all `256` exact dense `65×65` perimeter boundary samples (0 mm / 0 rad gap against
 * adjacent LOD0 tiles with zero skirts) and coarsens only the `15×15` interior (`stride = 4`),
 * connecting boundary-to-interior strips with watertight conformal triangle fans.
 */
export function buildStitchedLod1Mesh(
  grid: TerrainField,
  field: TerrainField,
  worldSpaceUvs: boolean,
): TerrainMeshBuffers | null {
  if (grid.cols !== 65 || grid.rows !== 65) return null
  const stride = TERRAIN_TILE_LOD1_STRIDE
  const blocks = (grid.cols - 1) / stride // 16
  const totalVerts = 256 + 15 * 15 // 481
  const totalTris = 14 * 14 * 2 + 4 * 14 * 5 + 4 * 8 // 704

  const positions = new Float32Array(totalVerts * 3)
  const normals = new Float32Array(totalVerts * 3)
  const uvs = new Float32Array(totalVerts * 2)
  const x0 = grid.origin[0]
  const z0 = grid.origin[1]
  const invSide = 1 / 64

  const writeSample = (vertexIndex: number, c: number, r: number) => {
    const x = x0 + c * grid.spacing
    const z = z0 + r * grid.spacing
    const y = heightAt(field, x, z)
    const [nx, ny, nz] = normalAt(field, x, z)
    const p3 = vertexIndex * 3
    positions[p3] = x
    positions[p3 + 1] = y
    positions[p3 + 2] = z
    normals[p3] = nx
    normals[p3 + 1] = ny
    normals[p3 + 2] = nz
    const p2 = vertexIndex * 2
    uvs[p2] = worldSpaceUvs ? x : c * invSide
    uvs[p2 + 1] = worldSpaceUvs ? z : r * invSide
  }

  const edgeIndex = (c: number, r: number): number => {
    if (r === 0) return c
    if (r === 64) return 65 + c
    if (c === 0) return 130 + (r - 1)
    return 193 + (r - 1)
  }
  const innerIndex = (ic: number, ir: number): number => 256 + (ir - 1) * 15 + (ic - 1)

  for (let c = 0; c <= 64; c++) {
    writeSample(edgeIndex(c, 0), c, 0)
    writeSample(edgeIndex(c, 64), c, 64)
  }
  for (let r = 1; r <= 63; r++) {
    writeSample(edgeIndex(0, r), 0, r)
    writeSample(edgeIndex(64, r), 64, r)
  }
  for (let ir = 1; ir <= 15; ir++) {
    for (let ic = 1; ic <= 15; ic++) {
      writeSample(innerIndex(ic, ir), ic * stride, ir * stride)
    }
  }

  const indices = new Uint32Array(totalTris * 3)
  let n = 0
  const emit = (a: number, b: number, c: number) => {
    indices[n++] = a
    indices[n++] = b
    indices[n++] = c
  }

  // Interior 14×14 coarse blocks
  for (let bj = 1; bj < blocks - 1; bj++) {
    for (let bi = 1; bi < blocks - 1; bi++) {
      const a = innerIndex(bi, bj)
      const b = innerIndex(bi + 1, bj)
      const d = innerIndex(bi, bj + 1)
      const e = innerIndex(bi + 1, bj + 1)
      emit(a, d, b)
      emit(b, d, e)
    }
  }

  // Stitched boundary strips along top, bottom, left, right (5 conformal tris per block)
  for (let bi = 1; bi < blocks - 1; bi++) {
    const cBase = bi * stride
    const t0 = edgeIndex(cBase, 0)
    const t1 = edgeIndex(cBase + 1, 0)
    const t2 = edgeIndex(cBase + 2, 0)
    const t3 = edgeIndex(cBase + 3, 0)
    const t4 = edgeIndex(cBase + 4, 0)
    const tbl = innerIndex(bi, 1)
    const tbr = innerIndex(bi + 1, 1)
    emit(t0, tbl, t1)
    emit(t1, tbl, t2)
    emit(t2, tbl, tbr)
    emit(t2, tbr, t3)
    emit(t3, tbr, t4)

    const b0 = edgeIndex(cBase, 64)
    const b1 = edgeIndex(cBase + 1, 64)
    const b2 = edgeIndex(cBase + 2, 64)
    const b3 = edgeIndex(cBase + 3, 64)
    const b4 = edgeIndex(cBase + 4, 64)
    const btl = innerIndex(bi, 15)
    const btr = innerIndex(bi + 1, 15)
    emit(btl, b0, b1)
    emit(btl, b1, b2)
    emit(btl, b2, btr)
    emit(btr, b2, b3)
    emit(btr, b3, b4)
  }

  for (let bj = 1; bj < blocks - 1; bj++) {
    const rBase = bj * stride
    const l0 = edgeIndex(0, rBase)
    const l1 = edgeIndex(0, rBase + 1)
    const l2 = edgeIndex(0, rBase + 2)
    const l3 = edgeIndex(0, rBase + 3)
    const l4 = edgeIndex(0, rBase + 4)
    const lrt = innerIndex(1, bj)
    const lrb = innerIndex(1, bj + 1)
    emit(l0, l1, lrt)
    emit(l1, l2, lrt)
    emit(l2, lrb, lrt)
    emit(l2, l3, lrb)
    emit(l3, l4, lrb)

    const r0 = edgeIndex(64, rBase)
    const r1 = edgeIndex(64, rBase + 1)
    const r2 = edgeIndex(64, rBase + 2)
    const r3 = edgeIndex(64, rBase + 3)
    const r4 = edgeIndex(64, rBase + 4)
    const rlt = innerIndex(15, bj)
    const rlb = innerIndex(15, bj + 1)
    emit(rlt, r1, r0)
    emit(rlt, r2, r1)
    emit(rlt, rlb, r2)
    emit(rlb, r3, r2)
    emit(rlb, r4, r3)
  }

  // 4 corner fans (each fans 8 tris from its inner hub to 9 clockwise perimeter edge vertices)
  const fanCorner = (hub: number, ring: number[]) => {
    for (let k = 0; k < 8; k++) emit(hub, ring[k + 1]!, ring[k]!)
  }
  fanCorner(innerIndex(1, 1), [
    edgeIndex(0, 4),
    edgeIndex(0, 3),
    edgeIndex(0, 2),
    edgeIndex(0, 1),
    edgeIndex(0, 0),
    edgeIndex(1, 0),
    edgeIndex(2, 0),
    edgeIndex(3, 0),
    edgeIndex(4, 0),
  ])
  fanCorner(innerIndex(15, 1), [
    edgeIndex(60, 0),
    edgeIndex(61, 0),
    edgeIndex(62, 0),
    edgeIndex(63, 0),
    edgeIndex(64, 0),
    edgeIndex(64, 1),
    edgeIndex(64, 2),
    edgeIndex(64, 3),
    edgeIndex(64, 4),
  ])
  fanCorner(innerIndex(15, 15), [
    edgeIndex(64, 60),
    edgeIndex(64, 61),
    edgeIndex(64, 62),
    edgeIndex(64, 63),
    edgeIndex(64, 64),
    edgeIndex(63, 64),
    edgeIndex(62, 64),
    edgeIndex(61, 64),
    edgeIndex(60, 64),
  ])
  fanCorner(innerIndex(1, 15), [
    edgeIndex(4, 64),
    edgeIndex(3, 64),
    edgeIndex(2, 64),
    edgeIndex(1, 64),
    edgeIndex(0, 64),
    edgeIndex(0, 63),
    edgeIndex(0, 62),
    edgeIndex(0, 61),
    edgeIndex(0, 60),
  ])

  return { positions, normals, uvs, indices, simplified: true }
}

/**
 * Unindexed flat-shaded stitched-rim LOD1 mesh (`2,112` verts / `704` tris on a `65×65` tile)
 * for faceted break sites: expands the 704 CCW `+Y` stitched-rim triangles into unindexed
 * per-triangle vertices preserving all 256 perimeter edge positions bit-for-bit with LOD0,
 * emitting world-space `(x, z)` UVs and exact per-triangle cross-product flat normals.
 */
export function buildStitchedFacetedLod1Mesh(
  grid: TerrainField,
  field: TerrainField,
): TerrainMeshBuffers | null {
  const indexed = buildStitchedLod1Mesh(grid, field, true)
  if (!indexed) return null
  const triCount = indexed.indices.length / 3
  const vertCount = triCount * 3
  const positions = new Float32Array(vertCount * 3)
  const normals = new Float32Array(vertCount * 3)
  const uvs = new Float32Array(vertCount * 2)
  const indices = new Uint32Array(vertCount)

  const writeVertex = (
    v: number,
    px: number,
    py: number,
    pz: number,
    nx: number,
    ny: number,
    nz: number,
  ) => {
    const p3 = v * 3
    const p2 = v * 2
    positions[p3] = px
    positions[p3 + 1] = py
    positions[p3 + 2] = pz
    normals[p3] = nx
    normals[p3 + 1] = ny
    normals[p3 + 2] = nz
    uvs[p2] = px
    uvs[p2 + 1] = pz
    indices[v] = v
  }

  for (let t = 0; t < triCount; t++) {
    const i0 = indexed.indices[t * 3]! * 3
    const i1 = indexed.indices[t * 3 + 1]! * 3
    const i2 = indexed.indices[t * 3 + 2]! * 3
    const ax = indexed.positions[i0]!
    const ay = indexed.positions[i0 + 1]!
    const az = indexed.positions[i0 + 2]!
    const bx = indexed.positions[i1]!
    const by = indexed.positions[i1 + 1]!
    const bz = indexed.positions[i1 + 2]!
    const cx = indexed.positions[i2]!
    const cy = indexed.positions[i2 + 1]!
    const cz = indexed.positions[i2 + 2]!

    const ux = bx - ax
    const uy = by - ay
    const uz = bz - az
    const vx = cx - ax
    const vy = cy - ay
    const vz = cz - az
    const nx = uy * vz - uz * vy
    const ny = uz * vx - ux * vz
    const nz = ux * vy - uy * vx
    const len = Math.hypot(nx, ny, nz)
    const nnx = len > 0 ? nx / len : 0
    const nny = len > 0 ? ny / len : 1
    const nnz = len > 0 ? nz / len : 0

    const vBase = t * 3
    writeVertex(vBase, ax, ay, az, nnx, nny, nnz)
    writeVertex(vBase + 1, bx, by, bz, nnx, nny, nnz)
    writeVertex(vBase + 2, cx, cy, cz, nnx, nny, nnz)
  }

  return { positions, normals, uvs, indices, simplified: true, facetedGround: true }
}

/**
 * Lazy on-demand stitched-rim LOD1 builder for curved `65×65` terrain tiles.
 * Pass `skipEligibilityCheck: true` when LOD0 construction already confirmed `lod1Eligible === true`.
 */
export function buildTerrainTileLod1Mesh(
  tile: TerrainTileNode,
  field: TerrainField,
  holes: Ring[] = [],
  _cuts: readonly GroundCutFaceSpec[] = [],
  options: TerrainTileRenderOptions & { skipEligibilityCheck?: boolean } = {},
): TerrainMeshBuffers | null {
  const grid = tileFieldOf(tile)
  if (grid?.cols !== 65 || grid.rows !== 65) return null
  if (options.forceDense) return null

  if (!options.skipEligibilityCheck) {
    const x0 = grid.origin[0]
    const z0 = grid.origin[1]
    const x1 = x0 + (grid.cols - 1) * grid.spacing
    const z1 = z0 + (grid.rows - 1) * grid.spacing
    const reach = Math.max(field.spacing, grid.spacing) * 5
    if (
      holesOverlapTile(holes, x0, z0, x1, z1, Math.max(field.spacing, grid.spacing)) ||
      !breaksClearOfTile(field, x0, z0, x1, z1, reach)
    ) {
      return null
    }
    if (isExactFlatTileWithFlatHalo(grid, field, x0, z0) !== null) return null
  }

  const worldSpaceUvs = Boolean(field.terrainBreaks?.length)
  const facetedBreakGround = Boolean(
    field.terrainBreaks?.length && getTerrainBreakGround() !== 'smooth',
  )
  return facetedBreakGround
    ? buildStitchedFacetedLod1Mesh(grid, field)
    : buildStitchedLod1Mesh(grid, field, worldSpaceUvs)
}
