import {
  boxCrossesTerrainBreak,
  containsPoint,
  heightAt,
  normalAt,
  type Ring,
  type SiteWater as SiteWaterConfig,
  TERRAIN_CONTINUATION_DISTANCE,
  TERRAIN_TILE_SIZE,
  type TerrainField,
  type TerrainTileNode,
  terrainBreakSideAt,
  tileFieldOf,
} from '@pascal-app/core'
import type { GroundCutFaceSpec } from '../site/ramp-cut-faces'
import { getTerrainBreakGround } from '../site/terrain-break-split'
import type { TerrainMeshBuffers } from '../site/terrain-geometry'
import { buildTerrainGroundMesh, writeTriangleFaceNormal } from '../site/terrain-ground'
import { resolveWaterShore } from '../site/terrain-surround'

export const TERRAIN_TILE_LOD1_STRIDE = 4

/** Default spatial cluster side length in tiles (4×4 = 16 tiles per merged chunk). */
export const DEFAULT_TERRAIN_CLUSTER_SIZE = 4
/** Upper bound on merged spatial cluster meshes for a site's terrain tiles. */
export const MAX_TERRAIN_CLUSTERS = 16

/** Canonical O(1) coordinate key for a terrain tile at `(ix, iz)`. */
export function terrainTileCoordKey(ix: number, iz: number): string {
  return `${ix},${iz}`
}

/**
 * Build an O(1) lookup index mapping `"ix,iz"` to the owning `TerrainTileNode`.
 * Preserves first-tile-wins semantics matching `Array.prototype.find`.
 */
export function buildTerrainTileIndex(
  tiles: readonly TerrainTileNode[],
): ReadonlyMap<string, TerrainTileNode> {
  const index = new Map<string, TerrainTileNode>()
  for (let i = 0; i < tiles.length; i++) {
    const tile = tiles[i]!
    const key = terrainTileCoordKey(tile.ix, tile.iz)
    if (!index.has(key)) index.set(key, tile)
  }
  return index
}

const cachedTileIndices = new WeakMap<
  readonly TerrainTileNode[],
  ReadonlyMap<string, TerrainTileNode>
>()

/**
 * Return the provided O(1) tile index, or lazily build and WeakMap-cache one for `tiles`.
 */
export function getTerrainTileIndex(
  tiles: readonly TerrainTileNode[],
  provided?: ReadonlyMap<string, TerrainTileNode> | null,
): ReadonlyMap<string, TerrainTileNode> {
  if (provided) return provided
  let index = cachedTileIndices.get(tiles)
  if (!index) {
    index = buildTerrainTileIndex(tiles)
    cachedTileIndices.set(tiles, index)
  }
  return index
}

/**
 * O(1) indexed equivalent of `tileRimDependencies`: looks up the 8 immediate neighbours via
 * `tileIndex` and, only when a cardinal neighbour is missing, probes the bounded continuation
 * window (`< 64 m`) instead of scanning every tile in the site.
 */
export function indexedTileRimDependencies(
  tile: Pick<TerrainTileNode, 'ix' | 'iz'>,
  tileIndex: ReadonlyMap<string, TerrainTileNode>,
  spacing = 0.5,
): (TerrainTileNode | undefined)[] {
  const deps: (TerrainTileNode | undefined)[] = [
    tileIndex.get(terrainTileCoordKey(tile.ix - 1, tile.iz - 1)),
    tileIndex.get(terrainTileCoordKey(tile.ix, tile.iz - 1)),
    tileIndex.get(terrainTileCoordKey(tile.ix + 1, tile.iz - 1)),
    tileIndex.get(terrainTileCoordKey(tile.ix - 1, tile.iz)),
    tileIndex.get(terrainTileCoordKey(tile.ix + 1, tile.iz)),
    tileIndex.get(terrainTileCoordKey(tile.ix - 1, tile.iz + 1)),
    tileIndex.get(terrainTileCoordKey(tile.ix, tile.iz + 1)),
    tileIndex.get(terrainTileCoordKey(tile.ix + 1, tile.iz + 1)),
  ]
  const hasNorth = deps[1] !== undefined
  const hasWest = deps[3] !== undefined
  const hasEast = deps[4] !== undefined
  const hasSouth = deps[6] !== undefined
  if (hasNorth && hasWest && hasEast && hasSouth) return deps

  const x0 = tile.ix * TERRAIN_TILE_SIZE
  const z0 = tile.iz * TERRAIN_TILE_SIZE
  const x1 = x0 + TERRAIN_TILE_SIZE
  const z1 = z0 + TERRAIN_TILE_SIZE
  const d = Math.max(0.5, spacing)
  const strips: Array<readonly [number, number, number, number]> = []
  if (!hasNorth) strips.push([x0, z0 - d, x1, z0])
  if (!hasWest) strips.push([x0 - d, z0, x0, z1])
  if (!hasEast) strips.push([x1, z0, x1 + d, z1])
  if (!hasSouth) strips.push([x0, z1, x1, z1 + d])

  const maxDelta = Math.ceil((TERRAIN_CONTINUATION_DISTANCE + d) / TERRAIN_TILE_SIZE) + 1
  const extra: TerrainTileNode[] = []
  for (let ox = tile.ix - maxDelta; ox <= tile.ix + maxDelta; ox++) {
    for (let oz = tile.iz - maxDelta; oz <= tile.iz + maxDelta; oz++) {
      if (Math.abs(ox - tile.ix) <= 1 && Math.abs(oz - tile.iz) <= 1) continue
      const other = tileIndex.get(terrainTileCoordKey(ox, oz))
      if (!other) continue
      const ox0 = other.ix * TERRAIN_TILE_SIZE
      const oz0 = other.iz * TERRAIN_TILE_SIZE
      const ox1 = ox0 + TERRAIN_TILE_SIZE
      const oz1 = oz0 + TERRAIN_TILE_SIZE
      let reaches = false
      for (let s = 0; s < strips.length; s++) {
        const [px0, pz0, px1, pz1] = strips[s]!
        const gapX = Math.max(0, ox0 - px1, px0 - ox1)
        const gapZ = Math.max(0, oz0 - pz1, pz0 - oz1)
        if (Math.hypot(gapX, gapZ) < TERRAIN_CONTINUATION_DISTANCE) {
          reaches = true
          break
        }
      }
      if (reaches) extra.push(other)
    }
  }
  if (extra.length === 0) return deps
  // Loop iterates ox ascending then oz ascending, matching `a.ix - b.ix || a.iz - b.iz`.
  return [...deps, ...extra]
}

/** Canonical spatial cluster key for tile `(ix, iz)` under `clusterSize`. */
export function terrainClusterKey(ix: number, iz: number, clusterSize: number): string {
  return `${Math.floor(ix / clusterSize)},${Math.floor(iz / clusterSize)}`
}

/**
 * Choose the smallest spatial cluster side length `>= minClusterSize` (default `4` -> 4×4 tiles)
 * that keeps the site's non-empty terrain cluster mesh count `<= maxClusters` (default `16`).
 */
export function computeTerrainClusterSize(
  tiles: ReadonlyArray<Pick<TerrainTileNode, 'ix' | 'iz'>>,
  maxClusters = MAX_TERRAIN_CLUSTERS,
  minClusterSize = DEFAULT_TERRAIN_CLUSTER_SIZE,
): number {
  if (tiles.length === 0) return Math.max(1, minClusterSize)
  let minIx = Number.POSITIVE_INFINITY
  let maxIx = Number.NEGATIVE_INFINITY
  let minIz = Number.POSITIVE_INFINITY
  let maxIz = Number.NEGATIVE_INFINITY
  for (let i = 0; i < tiles.length; i++) {
    const t = tiles[i]!
    if (t.ix < minIx) minIx = t.ix
    if (t.ix > maxIx) maxIx = t.ix
    if (t.iz < minIz) minIz = t.iz
    if (t.iz > maxIz) maxIz = t.iz
  }
  const limit = Math.max(1, maxClusters)
  let size = Math.max(1, minClusterSize)
  const span = Math.max(maxIx - minIx + 1, maxIz - minIz + 1)
  while (size <= span + 1) {
    const cols = Math.floor(maxIx / size) - Math.floor(minIx / size) + 1
    const rows = Math.floor(maxIz / size) - Math.floor(minIz / size) + 1
    if (cols * rows <= limit) return size
    const buckets = new Set<string>()
    for (let i = 0; i < tiles.length; i++) {
      const t = tiles[i]!
      buckets.add(terrainClusterKey(t.ix, t.iz, size))
      if (buckets.size > limit) break
    }
    if (buckets.size <= limit) return size
    size += 1
  }
  return size
}

/**
 * Merge multiple tile `TerrainMeshBuffers` (already in world-space positions/normals with exact
 * tile UVs) into a single contiguous `TerrainMeshBuffers` suitable for one draw call.
 * Preserves every vertex's position, normal, and UV bit-for-bit.
 */
export function mergeTerrainClusterBuffers(
  entries: readonly TerrainMeshBuffers[],
): TerrainMeshBuffers | null {
  if (entries.length === 0) return null
  if (entries.length === 1) return entries[0]!
  let totalVerts = 0
  let totalIndices = 0
  for (let i = 0; i < entries.length; i++) {
    const b = entries[i]!
    totalVerts += b.positions.length / 3
    totalIndices += b.indices.length
  }
  if (totalVerts === 0 || totalIndices === 0) return null

  const positions = new Float32Array(totalVerts * 3)
  const normals = new Float32Array(totalVerts * 3)
  const uvs = new Float32Array(totalVerts * 2)
  const indices = new Uint32Array(totalIndices)

  let vOffset = 0
  let iOffset = 0
  for (let e = 0; e < entries.length; e++) {
    const b = entries[e]!
    const vCount = b.positions.length / 3
    positions.set(b.positions, vOffset * 3)
    normals.set(b.normals, vOffset * 3)
    uvs.set(b.uvs, vOffset * 2)
    const srcIdx = b.indices
    const srcLen = srcIdx.length
    for (let k = 0; k < srcLen; k++) {
      indices[iOffset + k] = srcIdx[k]! + vOffset
    }
    vOffset += vCount
    iOffset += srcLen
  }
  return { positions, normals, uvs, indices }
}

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

function holesOverlapTile(
  holes: readonly Ring[],
  x0: number,
  z0: number,
  x1: number,
  z1: number,
  pad: number,
): boolean {
  const minX = x0 - pad
  const minZ = z0 - pad
  const maxX = x1 + pad
  const maxZ = z1 + pad
  for (const ring of holes) {
    if (ring.length === 0) continue
    let rMinX = Number.POSITIVE_INFINITY
    let rMaxX = Number.NEGATIVE_INFINITY
    let rMinZ = Number.POSITIVE_INFINITY
    let rMaxZ = Number.NEGATIVE_INFINITY
    for (const [x, z] of ring) {
      if (x < rMinX) rMinX = x
      if (x > rMaxX) rMaxX = x
      if (z < rMinZ) rMinZ = z
      if (z > rMaxZ) rMaxZ = z
    }
    if (rMaxX >= minX && rMinX <= maxX && rMaxZ >= minZ && rMinZ <= maxZ) {
      return true
    }
  }
  return false
}

function breaksClearOfTile(
  field: TerrainField,
  x0: number,
  z0: number,
  x1: number,
  z1: number,
  reach: number,
): boolean {
  const breaks = field.terrainBreaks
  if (!breaks?.length) return true
  for (const edge of breaks) {
    if (boxCrossesTerrainBreak(edge, x0 - reach, z0 - reach, x1 + reach, z1 + reach)) {
      return false
    }
    const side = terrainBreakSideAt(edge, x0, z0)
    if (
      terrainBreakSideAt(edge, x1, z0) !== side ||
      terrainBreakSideAt(edge, x0, z1) !== side ||
      terrainBreakSideAt(edge, x1, z1) !== side
    ) {
      return false
    }
    if (edge[side] !== 'ground') return false
  }
  return true
}

function isExactFlatTileWithFlatHalo(
  grid: TerrainField,
  field: TerrainField,
  x0: number,
  z0: number,
): number | null {
  const { cols, rows, spacing, heights } = grid
  if (cols < 2 || rows < 2 || heights.length !== cols * rows) return null
  const firstSample = heights[0] ?? 0
  for (let i = 1; i < heights.length; i++) {
    if (heights[i] !== firstSample) return null
  }

  const eps = 1e-6
  const y0 = heightAt(field, x0, z0)
  if (Math.abs(y0 - firstSample * grid.step) > eps) return null

  const x1 = x0 + (cols - 1) * spacing
  const z1 = z0 + (rows - 1) * spacing

  if (field.readStoredHeightAt) {
    // When ramp grading is present, verify every interior sample as well as the 1-cell halo so
    // an isolated interior ramp corridor never collapses to a flat quad.
    for (let r = -1; r <= rows; r++) {
      const z = z0 + r * spacing
      for (let c = -1; c <= cols; c++) {
        const x = x0 + c * spacing
        if (Math.abs(heightAt(field, x, z) - y0) > eps) return null
      }
    }
  } else {
    // Check perimeter strips (`r in {-1, 0, rows-1, rows}` or `c in {-1, 0, cols-1, cols}`) + center.
    for (let c = -1; c <= cols; c++) {
      const x = x0 + c * spacing
      if (
        Math.abs(heightAt(field, x, z0 - spacing) - y0) > eps ||
        Math.abs(heightAt(field, x, z0) - y0) > eps ||
        Math.abs(heightAt(field, x, z1) - y0) > eps ||
        Math.abs(heightAt(field, x, z1 + spacing) - y0) > eps
      ) {
        return null
      }
    }
    for (let r = 1; r < rows - 1; r++) {
      const z = z0 + r * spacing
      if (
        Math.abs(heightAt(field, x0 - spacing, z) - y0) > eps ||
        Math.abs(heightAt(field, x0, z) - y0) > eps ||
        Math.abs(heightAt(field, x1, z) - y0) > eps ||
        Math.abs(heightAt(field, x1 + spacing, z) - y0) > eps
      ) {
        return null
      }
    }
    const cxMid = x0 + Math.floor(cols / 2) * spacing
    const czMid = z0 + Math.floor(rows / 2) * spacing
    if (Math.abs(heightAt(field, cxMid, czMid) - y0) > eps) return null
  }

  for (const [cx, cz] of [
    [x0, z0],
    [x1, z0],
    [x0, z1],
    [x1, z1],
  ] as const) {
    const [nx, , nz] = normalAt(field, cx, cz)
    if (Math.abs(nx) > eps || Math.abs(nz) > eps) return null
  }
  return y0
}

function segmentIntersectsOpenRect(
  ax: number,
  az: number,
  bx: number,
  bz: number,
  rx0: number,
  rz0: number,
  rx1: number,
  rz1: number,
): boolean {
  const dx = bx - ax
  const dz = bz - az
  let t0 = 0
  let t1 = 1
  const clip = (p: number, q: number): boolean => {
    if (p === 0) return q > 0
    const r = q / p
    if (p < 0) {
      if (r >= t1) return false
      if (r > t0) t0 = r
    } else {
      if (r <= t0) return false
      if (r < t1) t1 = r
    }
    return true
  }
  return (
    clip(-dx, ax - rx0) &&
    clip(dx, rx1 - ax) &&
    clip(-dz, az - rz0) &&
    clip(dz, rz1 - az) &&
    t0 < t1
  )
}

/**
 * Exact rectangle-in-polygon containment check: all 4 corners + center lie inside/on the ring,
 * no ring vertex lies strictly inside the open interior `(x0 + eps, x1 - eps) × (z0 + eps, z1 - eps)`,
 * and no ring edge clips the open interior (`t0 < t1` within `[0, 1]`).
 */
export function isRectContainedInPolygon(
  x0: number,
  z0: number,
  x1: number,
  z1: number,
  ring: ReadonlyArray<readonly [number, number]>,
): boolean {
  if (ring.length < 3) return false
  const minX = Math.min(x0, x1)
  const maxX = Math.max(x0, x1)
  const minZ = Math.min(z0, z1)
  const maxZ = Math.max(z0, z1)
  const outer = ring.map(([x, z]): [number, number] => [x, z])
  const poly = [{ outer, holes: [] }]
  if (
    !containsPoint(poly, [minX, minZ]) ||
    !containsPoint(poly, [maxX, minZ]) ||
    !containsPoint(poly, [minX, maxZ]) ||
    !containsPoint(poly, [maxX, maxZ]) ||
    !containsPoint(poly, [(minX + maxX) * 0.5, (minZ + maxZ) * 0.5])
  ) {
    return false
  }
  const eps = 1e-6
  const ix0 = minX + eps
  const ix1 = maxX - eps
  const iz0 = minZ + eps
  const iz1 = maxZ - eps
  if (ix0 >= ix1 || iz0 >= iz1) return true
  for (let i = 0; i < outer.length; i++) {
    const [vx, vz] = outer[i]!
    if (vx > ix0 && vx < ix1 && vz > iz0 && vz < iz1) {
      return false
    }
    const [nx, nz] = outer[(i + 1) % outer.length]!
    if (segmentIntersectsOpenRect(vx, vz, nx, nz, ix0, iz0, ix1, iz1)) {
      return false
    }
  }
  return true
}

export type WaterContainmentOptions = {
  daylight?: boolean
  fadeBounds?: { cx: number; cz: number; radius: number } | null
}

/**
 * True when a flat horizontal tile at `(x0..x1, z0..z1, y)` sits strictly below `water.levelM`
 * inside the active water body's XZ footprint (`polygon`, `lot`, `lake`, `river`, `coast`, etc.).
 */
export function isFlatTileSubmergedByWater(
  x0: number,
  z0: number,
  x1: number,
  z1: number,
  flatY: number,
  water: SiteWaterConfig | undefined,
  field: TerrainField | null | undefined,
  polygon?: ReadonlyArray<readonly [number, number]> | null,
  options?: WaterContainmentOptions,
): boolean {
  if (!water || flatY > water.levelM - 0.1) return false

  const shore = resolveWaterShore(field ?? null, polygon, water)
  if (shore.mode === 'polygon') {
    return water.polygon ? isRectContainedInPolygon(x0, z0, x1, z1, water.polygon) : false
  }
  if (shore.mode === 'lot') {
    return polygon ? isRectContainedInPolygon(x0, z0, x1, z1, polygon) : false
  }

  const daylight = options?.daylight ?? true
  const fadeBounds = options?.fadeBounds
  const corners: ReadonlyArray<readonly [number, number]> = [
    [x0, z0],
    [x1, z0],
    [x0, z1],
    [x1, z1],
  ]

  if (shore.mode === 'island') {
    const cx = fadeBounds?.cx ?? shore.cx
    const cz = fadeBounds?.cz ?? shore.cz
    const radius = daylight ? 6000 : Math.max((fadeBounds?.radius ?? 60) * 8, 500)
    const segments = 64
    const pts: [number, number][] = []
    for (let i = 0; i < segments; i++) {
      const a = (i / segments) * Math.PI * 2
      pts.push([cx + Math.cos(a) * radius, cz + Math.sin(a) * radius])
    }
    return isRectContainedInPolygon(x0, z0, x1, z1, pts)
  }

  const ox = shore.dirX
  const oz = shore.dirZ
  const px = -oz
  const pz = ox
  const baseC = shore.shoreCoord - (shore.cx * ox + shore.cz * oz)
  const originX = shore.cx + ox * baseC
  const originZ = shore.cz + oz * baseC
  const pt = (along: number, side: number): [number, number] => [
    originX + ox * along + px * side,
    originZ + oz * along + pz * side,
  ]
  const toLocal = (x: number, z: number) => ({
    along: x * ox + z * oz - shore.shoreCoord,
    side: (x - shore.cx) * px + (z - shore.cz) * pz,
  })

  if (shore.mode === 'lake') {
    const back = -Math.max(shore.lotRadius * 1.15, 60)
    const front = shore.reachM + 200
    const halfW = shore.lakeHalfWidthM + 200
    return corners.every(([x, z]) => {
      const { along, side } = toLocal(x, z)
      return along >= back && along <= front && Math.abs(side) <= halfW
    })
  }
  if (shore.mode === 'river') {
    const span = daylight ? 5500 : Math.max((fadeBounds?.radius ?? 60) * 10, 800)
    const back = -Math.max(shore.lotRadius * 0.9, 130)
    const front = shore.riverWidthM + Math.max(shore.lotRadius * 0.9, 160)
    return corners.every(([x, z]) => {
      const { along, side } = toLocal(x, z)
      return along >= back && along <= front && Math.abs(side) <= span
    })
  }

  const radius = daylight ? 6000 : Math.max((fadeBounds?.radius ?? 60) * 10, 600)
  if (shore.mode === 'peninsula') {
    const back = -Math.max(shore.lotRadius * 3.5, 520)
    const pts: [number, number][] = [pt(back, -radius)]
    const segments = 56
    for (let i = 0; i <= segments; i++) {
      const theta = -Math.PI * 0.68 + (i / segments) * (Math.PI * 1.36)
      pts.push(pt(Math.cos(theta) * radius, Math.sin(theta) * radius))
    }
    pts.push(pt(back, radius))
    return isRectContainedInPolygon(x0, z0, x1, z1, pts)
  }

  // 'coast' | 'bay'
  const back = -Math.max(shore.lotRadius * 1.25, 140)
  const pts: [number, number][] = [pt(back, -radius)]
  const segments = 48
  for (let i = 0; i <= segments; i++) {
    const theta = -Math.PI / 2 + (i / segments) * Math.PI
    pts.push(pt(Math.cos(theta) * radius, Math.sin(theta) * radius))
  }
  pts.push(pt(back, radius))
  return isRectContainedInPolygon(x0, z0, x1, z1, pts)
}

/**
 * Evaluate dynamically whether a flat collapsed tile can safely disable `castShadow`
 * without rebuilding vertex buffers when water level or site minimum elevation edits occur.
 */
export function shouldFlatTileSkipShadowCast(
  buffers: TerrainMeshBuffers,
  options: {
    minTerrainY?: number
    water?: SiteWaterConfig
    field?: TerrainField | null
    polygon?: ReadonlyArray<readonly [number, number]> | null
    daylight?: boolean
    fadeBounds?: { cx: number; cz: number; radius: number } | null
  },
): boolean {
  if (!buffers.flatGround || buffers.positions.length < 12) return false
  const x0 = buffers.positions[0]!
  const flatY = buffers.positions[1]!
  const z0 = buffers.positions[2]!
  const x1 = buffers.positions[3]!
  const z1 = buffers.positions[8]!
  if (options.minTerrainY !== undefined && flatY <= options.minTerrainY + 1e-4) {
    return true
  }
  return isFlatTileSubmergedByWater(
    x0,
    z0,
    x1,
    z1,
    flatY,
    options.water,
    options.field,
    options.polygon,
    { daylight: options.daylight, fadeBounds: options.fadeBounds },
  )
}

function buildFlatQuadBuffers(
  x0: number,
  z0: number,
  x1: number,
  z1: number,
  y: number,
  worldSpaceUvs: boolean,
  noShadowCast: boolean,
): TerrainMeshBuffers {
  return {
    positions: new Float32Array([x0, y, z0, x1, y, z0, x0, y, z1, x1, y, z1]),
    normals: new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0]),
    uvs: worldSpaceUvs
      ? new Float32Array([x0, z0, x1, z0, x0, z1, x1, z1])
      : new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]),
    indices: new Uint32Array([0, 2, 1, 1, 2, 3]),
    simplified: true,
    flatGround: true,
    noShadowCast,
  }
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
 * Watertight stitched-rim LOD1 mesh (`481` verts / `704` tris on a `65×65` tile):
 * preserves all `256` exact dense `65×65` perimeter boundary samples (0 mm / 0 rad gap against
 * adjacent LOD0 tiles with zero skirts) and coarsens only the `15×15` interior (`stride = 4`),
 * connecting boundary-to-interior strips with watertight conformal triangle fans.
 */
function buildStitchedLod1Mesh(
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
function buildStitchedFacetedLod1Mesh(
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
