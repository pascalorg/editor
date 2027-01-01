import {
  TERRAIN_CONTINUATION_DISTANCE,
  TERRAIN_TILE_SIZE,
  type TerrainTileNode,
} from '@pascal-app/core'
import type { TerrainMeshBuffers } from '../site/terrain-geometry'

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
