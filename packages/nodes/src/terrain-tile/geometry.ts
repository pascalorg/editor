import {
  heightAt,
  normalAt,
  type Ring,
  type SiteWater as SiteWaterConfig,
  type TerrainField,
  type TerrainTileNode,
  tileFieldOf,
} from '@pascal-app/core'
import type { GroundCutFaceSpec } from '../site/ramp-cut-faces'
import { getTerrainBreakGround } from '../site/terrain-break-split'
import type { TerrainMeshBuffers } from '../site/terrain-geometry'
import { buildTerrainGroundMesh, writeTriangleFaceNormal } from '../site/terrain-ground'
import {
  breaksClearOfTile,
  buildFlatQuadBuffers,
  holesOverlapTile,
  isExactFlatTileWithFlatHalo,
  isFlatTileSubmergedByWater,
} from './flat-tile'
import { buildStitchedFacetedLod1Mesh, buildStitchedLod1Mesh } from './lod1'

export type TerrainTileRenderMeshes = {
  lod0: TerrainMeshBuffers
  lod1: TerrainMeshBuffers | null
  /** True when this tile is eligible for lazy stitched-rim LOD1 construction. */
  lod1Eligible?: boolean
}

export type TerrainTileRenderOptions = {
  /** Global minimum terrain elevation (m) across the site; skips futile shadow casting on flat seabed. */
  minTerrainY?: number
  /** Site water configuration; skips futile shadow casting only on submerged flat tiles inside water. */
  water?: SiteWaterConfig
  /** Optional lot polygon used when `water.extent === 'lot'`. */
  polygon?: ReadonlyArray<readonly [number, number]>
  /** Force full-density mesh construction (e.g. while a live sculpt brush touches a simplified tile). */
  forceDense?: boolean
  /** Whether daylight atmosphere is active (governs horizon water disc/corridor extents; defaults to true). */
  daylight?: boolean
  /** Optional lot centroid and radius used when daylight atmosphere is inactive. */
  fadeBounds?: { cx: number; cz: number; radius: number } | null
  /** Build LOD1 eagerly (defaults to `true` for direct callers; pass `false` for lazy on-demand LOD1). */
  includeLod1?: boolean
}

export function buildTerrainTileMesh(
  tile: TerrainTileNode,
  field: TerrainField,
  holes: Ring[] = [],
  cuts: readonly GroundCutFaceSpec[] = [],
): TerrainMeshBuffers {
  const grid = tileFieldOf(tile)
  if (!grid) throw new Error(`Invalid terrain tile: ${tile.id}`)
  return buildTerrainGroundMesh(grid, field, holes, cuts)
}

function buildDirectFieldMesh(
  grid: TerrainField,
  field: TerrainField,
  worldSpaceUvs: boolean,
): TerrainMeshBuffers {
  const { cols, rows, spacing, origin } = grid
  const x0 = origin[0]
  const z0 = origin[1]
  const count = cols * rows
  const positions = new Float32Array(count * 3)
  const normals = new Float32Array(count * 3)
  const uvs = new Float32Array(count * 2)
  const invCols = cols > 1 ? 1 / (cols - 1) : 0
  const invRows = rows > 1 ? 1 / (rows - 1) : 0

  for (let r = 0; r < rows; r++) {
    const z = z0 + r * spacing
    const v = r * invRows
    for (let c = 0; c < cols; c++) {
      const i = r * cols + c
      const x = x0 + c * spacing
      const y = heightAt(field, x, z)
      const [nx, ny, nz] = normalAt(field, x, z)
      const p3 = i * 3
      positions[p3] = x
      positions[p3 + 1] = y
      positions[p3 + 2] = z
      normals[p3] = nx
      normals[p3 + 1] = ny
      normals[p3 + 2] = nz
      const p2 = i * 2
      uvs[p2] = worldSpaceUvs ? x : c * invCols
      uvs[p2 + 1] = worldSpaceUvs ? z : v
    }
  }

  const cells = Math.max(0, (cols - 1) * (rows - 1))
  const indices = new Uint32Array(cells * 6)
  let n = 0
  for (let r = 0; r < rows - 1; r++) {
    for (let c = 0; c < cols - 1; c++) {
      const a = r * cols + c
      const b = a + 1
      const d = a + cols
      const e = d + 1
      indices[n++] = a
      indices[n++] = d
      indices[n++] = b
      indices[n++] = b
      indices[n++] = d
      indices[n++] = e
    }
  }
  return { positions, normals, uvs, indices }
}

/**
 * Direct unindexed faceted field mesh (`24,576` verts / `8,192` tris on a `65×65` tile) matching
 * `splitTerrainBreaks`'s cell triangulation `(a, d, b)` and `(b, d, e)`, world-space `(x, z)` UVs,
 * and exact per-triangle cross-product flat normals.
 */
function buildDirectFacetedFieldMesh(grid: TerrainField, field: TerrainField): TerrainMeshBuffers {
  const { cols, rows, spacing, origin } = grid
  const x0 = origin[0]
  const z0 = origin[1]
  const sampleCount = cols * rows
  const gridY = new Float64Array(sampleCount)
  for (let r = 0; r < rows; r++) {
    const z = z0 + r * spacing
    for (let c = 0; c < cols; c++) {
      const x = x0 + c * spacing
      gridY[r * cols + c] = heightAt(field, x, z)
    }
  }

  const cells = Math.max(0, (cols - 1) * (rows - 1))
  const vertCount = cells * 6
  const positions = new Float32Array(vertCount * 3)
  const normals = new Float32Array(vertCount * 3)
  const uvs = new Float32Array(vertCount * 2)
  const indices = new Uint32Array(vertCount)

  let v = 0
  const writeCorner = (c: number, r: number) => {
    const x = x0 + c * spacing
    const z = z0 + r * spacing
    const p3 = v * 3
    const p2 = v * 2
    positions[p3] = x
    positions[p3 + 1] = gridY[r * cols + c]!
    positions[p3 + 2] = z
    uvs[p2] = x
    uvs[p2 + 1] = z
    indices[v] = v
    v++
  }
  const emitTri = (c0: number, r0: number, c1: number, r1: number, c2: number, r2: number) => {
    const base = v * 3
    writeCorner(c0, r0)
    writeCorner(c1, r1)
    writeCorner(c2, r2)
    writeTriangleFaceNormal(positions, normals, base, base + 3, base + 6)
  }

  for (let r = 0; r < rows - 1; r++) {
    for (let c = 0; c < cols - 1; c++) {
      emitTri(c, r, c, r + 1, c + 1, r)
      emitTri(c + 1, r, c, r + 1, c + 1, r + 1)
    }
  }

  return { positions, normals, uvs, indices, facetedGround: true }
}

/**
 * Render-path tile mesh builder:
 * 1. Collapses exact flat tiles with a flat halo cleanly to 4 verts / 2 tris (no `castShadow` when at seabed min or submerged under water).
 * 2. Emits pure `4,225`-vert LOD0 + stitched-rim `481`-vert / `704`-tri LOD1 for plain/smooth curved tiles, or unindexed flat-shaded `24,576`-vert LOD0 + `2,112`-vert / `704`-tri LOD1 for faceted break curved tiles.
 *    When `options.includeLod1 === false`, defers LOD1 construction and reports `lod1Eligible: true` so callers can build LOD1 lazily only when a tile crosses the LOD1 distance threshold.
 * 3. Falls back to the exact `buildTerrainTileMesh` path for break/hole/cut tiles or `forceDense`.
 */
export function buildTerrainTileRenderMeshes(
  tile: TerrainTileNode,
  field: TerrainField,
  holes: Ring[] = [],
  cuts: readonly GroundCutFaceSpec[] = [],
  options: TerrainTileRenderOptions = {},
): TerrainTileRenderMeshes {
  const grid = tileFieldOf(tile)
  if (!grid) throw new Error(`Invalid terrain tile: ${tile.id}`)
  if (options.forceDense) {
    return {
      lod0: buildTerrainGroundMesh(grid, field, holes, cuts),
      lod1: null,
      lod1Eligible: false,
    }
  }

  const x0 = grid.origin[0]
  const z0 = grid.origin[1]
  const x1 = x0 + (grid.cols - 1) * grid.spacing
  const z1 = z0 + (grid.rows - 1) * grid.spacing
  const reach = Math.max(field.spacing, grid.spacing) * 5

  if (
    holesOverlapTile(holes, x0, z0, x1, z1, Math.max(field.spacing, grid.spacing)) ||
    !breaksClearOfTile(field, x0, z0, x1, z1, reach)
  ) {
    return {
      lod0: buildTerrainGroundMesh(grid, field, holes, cuts),
      lod1: null,
      lod1Eligible: false,
    }
  }

  const worldSpaceUvs = Boolean(field.terrainBreaks?.length)
  const facetedBreakGround = Boolean(
    field.terrainBreaks?.length && getTerrainBreakGround() !== 'smooth',
  )
  const flatY = isExactFlatTileWithFlatHalo(grid, field, x0, z0)
  if (flatY !== null) {
    const noShadowCast =
      (options.minTerrainY !== undefined && flatY <= options.minTerrainY + 1e-4) ||
      isFlatTileSubmergedByWater(x0, z0, x1, z1, flatY, options.water, field, options.polygon, {
        daylight: options.daylight,
        fadeBounds: options.fadeBounds,
      })
    return {
      lod0: buildFlatQuadBuffers(x0, z0, x1, z1, flatY, worldSpaceUvs, noShadowCast),
      lod1: null,
      lod1Eligible: false,
    }
  }

  const includeLod1 = options.includeLod1 !== false
  const lod1Eligible = grid.cols === 65 && grid.rows === 65

  // Plain / smooth break grounds (`!facetedBreakGround`) emit continuous smooth `normalAt` normals
  // on BOTH LOD0 (`4,225` verts) and LOD1 (`481` verts) -> exact `0.000000°` normal parity and
  // `0 m` position parity across all 256 rim samples.
  // Faceted break grounds (`facetedBreakGround`) emit flat per-triangle face normals on BOTH
  // `buildDirectFacetedFieldMesh` (`24,576` verts, matching `buildTerrainTileMesh` positions/UVs/normals)
  // and `buildStitchedFacetedLod1Mesh` (`2,112` verts, `704` tris) -> `0 m` rim position parity
  // and consistent flat-shaded lighting across LOD0 <-> LOD1 with zero smooth-to-flat shading pop.
  if (facetedBreakGround) {
    return {
      lod0: buildDirectFacetedFieldMesh(grid, field),
      lod1: includeLod1 ? buildStitchedFacetedLod1Mesh(grid, field) : null,
      lod1Eligible,
    }
  }

  return {
    lod0: buildDirectFieldMesh(grid, field, worldSpaceUvs),
    lod1: includeLod1 ? buildStitchedLod1Mesh(grid, field, worldSpaceUvs) : null,
    lod1Eligible,
  }
}
