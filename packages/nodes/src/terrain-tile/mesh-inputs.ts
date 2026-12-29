import {
  TERRAIN_CONTINUATION_DISTANCE,
  TERRAIN_TILE_SIZE,
  type TerrainBreakNode,
  type TerrainField,
  type TerrainTileNode,
} from '@pascal-app/core'

/**
 * What a tile's mesh reads of the ground: its own samples, the edge samples its eight neighbours
 * own (a shared rim is read from whichever tile owns it), and the breaks. Nothing farther away
 * changes a vertex of it, so a tile's mesh is rebuilt when one of these changes and not when a
 * tile two squares away is edited or the authority was rebuilt for another reason.
 */
export function tileNeighbours(
  tile: Pick<TerrainTileNode, 'ix' | 'iz'>,
  tiles: readonly TerrainTileNode[],
): (TerrainTileNode | undefined)[] {
  const found: (TerrainTileNode | undefined)[] = []
  for (let dz = -1; dz <= 1; dz++)
    for (let dx = -1; dx <= 1; dx++) {
      if (dx === 0 && dz === 0) continue
      found.push(tiles.find((other) => other.ix === tile.ix + dx && other.iz === tile.iz + dz))
    }
  return found
}

/**
 * Tile inputs affecting a tile mesh: its 8 immediate neighbours plus any more distant tiles
 * whose continuation can reach an uncovered cardinal rim gradient sample `< 64 m` away.
 */
export function tileRimDependencies(
  tile: Pick<TerrainTileNode, 'ix' | 'iz'>,
  tiles: readonly TerrainTileNode[],
  spacing = 0.5,
): (TerrainTileNode | undefined)[] {
  const deps = tileNeighbours(tile, tiles)
  // Indices from tileNeighbours (`dz = -1..1, dx = -1..1`, skipping (0,0)):
  // north (0,-1) = 1, west (-1,0) = 3, east (1,0) = 4, south (0,1) = 6.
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

  const extra = tiles
    .filter((other) => {
      if (Math.abs(other.ix - tile.ix) <= 1 && Math.abs(other.iz - tile.iz) <= 1) return false
      const ox0 = other.ix * TERRAIN_TILE_SIZE
      const oz0 = other.iz * TERRAIN_TILE_SIZE
      const ox1 = ox0 + TERRAIN_TILE_SIZE
      const oz1 = oz0 + TERRAIN_TILE_SIZE
      return strips.some(([px0, pz0, px1, pz1]) => {
        const gapX = Math.max(0, ox0 - px1, px0 - ox1)
        const gapZ = Math.max(0, oz0 - pz1, pz0 - oz1)
        return Math.hypot(gapX, gapZ) < TERRAIN_CONTINUATION_DISTANCE
      })
    })
    .sort((a, b) => a.ix - b.ix || a.iz - b.iz)

  return extra.length > 0 ? [...deps, ...extra] : deps
}

const ids = new WeakMap<object, number>()
let nextId = 1

/** A string that changes with the identity of any object in the list, for a memo's dependency. */
export function identityKey(objects: readonly (object | undefined)[]): string {
  return objects
    .map((object) => {
      if (!object) return '-'
      let id = ids.get(object)
      if (id === undefined) {
        id = nextId++
        ids.set(object, id)
      }
      return id
    })
    .join(',')
}

/** The breaks the ground carries: they decide the regions a mesh is split on. */
export function breakLines(field: TerrainField): object[] {
  return [...(field.terrainBreaks ?? [])]
}

const breakGeometryKeys = new WeakMap<TerrainBreakNode, string>()

function singleBreakGeometryKey(boundary: TerrainBreakNode): string {
  let key = breakGeometryKeys.get(boundary)
  if (key === undefined) {
    key = JSON.stringify([boundary.id, boundary.left, boundary.right, boundary.line])
    breakGeometryKeys.set(boundary, key)
  }
  return key
}

/**
 * Value-keyed break signature ignoring `slots`, `kind`, `batterDeg`, and object identity so
 * non-geometric break edits or cloned break nodes never invalidate all tile and ground meshes.
 */
export function breakGeometryKey(field: TerrainField): string {
  const breaks = field.terrainBreaks
  if (!breaks?.length) return ''
  return breaks.map(singleBreakGeometryKey).join('|')
}

/**
 * Whether any of a tile can show: the ground is cut to the property line per fragment
 * (`lotMaskedMaterial`), so a tile whose square lies wholly outside the line's bounding box draws
 * 8 192 triangles of which none is kept. A box and a cell of margin, never a tile too few; a
 * line that is not yet a polygon hides nothing.
 */
export function tileMeetsLot(
  tile: Pick<TerrainTileNode, 'ix' | 'iz'>,
  polygon: ReadonlyArray<readonly [number, number]>,
): boolean {
  if (polygon.length < 3) return true
  const margin = 0.5
  const minX = tile.ix * TERRAIN_TILE_SIZE - margin
  const minZ = tile.iz * TERRAIN_TILE_SIZE - margin
  const maxX = (tile.ix + 1) * TERRAIN_TILE_SIZE + margin
  const maxZ = (tile.iz + 1) * TERRAIN_TILE_SIZE + margin
  let lotMinX = Number.POSITIVE_INFINITY
  let lotMinZ = Number.POSITIVE_INFINITY
  let lotMaxX = Number.NEGATIVE_INFINITY
  let lotMaxZ = Number.NEGATIVE_INFINITY
  for (const [x, z] of polygon) {
    if (!(Number.isFinite(x) && Number.isFinite(z))) return true
    lotMinX = Math.min(lotMinX, x)
    lotMinZ = Math.min(lotMinZ, z)
    lotMaxX = Math.max(lotMaxX, x)
    lotMaxZ = Math.max(lotMaxZ, z)
  }
  return !(lotMaxX < minX || lotMinX > maxX || lotMaxZ < minZ || lotMinZ > maxZ)
}
