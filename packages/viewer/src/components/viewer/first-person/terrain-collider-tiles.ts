import { heightAtSample, type TerrainField } from '@pascal-app/core'
import { Box3, BufferAttribute, BufferGeometry, Vector3 } from 'three'

/** How far past the field the ground keeps holding the player, in metres, as the whole sheet does. */
const SKIRT_REACH = 1000
/** A tile is at most this many cells, and this many metres, on a side. */
const TILE_CELLS = 32
const TILE_SIZE = 32

/** The grid lines of one axis: where each stands, and the sample its heights are read at. */
type Lines = { at: number[]; sample: number[] }

export type TerrainColliderTile = { cols: Lines; rows: Lines; bounds: Box3 }

/** The lines of each tile along one axis. The first and the last also carry the border outward. */
function tileLines(origin: number, spacing: number, count: number): Lines[] {
  const span = Math.max(1, Math.min(TILE_CELLS, Math.floor(TILE_SIZE / spacing)))
  const last = count - 1
  const tiles: Lines[] = []
  for (let from = 0; from < last; from += span) {
    const to = Math.min(from + span, last)
    const sample = Array.from({ length: to - from + 1 }, (_, i) => from + i)
    const at = sample.map((i) => origin + i * spacing)
    if (from === 0) {
      sample.unshift(0)
      at.unshift(origin - SKIRT_REACH)
    }
    if (to === last) {
      sample.push(last)
      at.push(origin + last * spacing + SKIRT_REACH)
    }
    tiles.push({ at, sample })
  }
  return tiles
}

/**
 * The ground of `createTerrainColliderGeometry` in tiles, at the field's own resolution whatever its
 * size: each is built only when a walk cell reaches it. A tile's bounds say nothing of its height.
 */
export function* terrainColliderTiles(field: TerrainField): Generator<TerrainColliderTile> {
  const columns = tileLines(field.origin[0], field.spacing, field.cols)
  for (const rows of tileLines(field.origin[1], field.spacing, field.rows))
    for (const cols of columns)
      yield {
        cols,
        rows,
        bounds: new Box3(
          new Vector3(cols.at[0], 0, rows.at[0]),
          new Vector3(cols.at.at(-1), 0, rows.at.at(-1)),
        ),
      }
}

/** Collision reads the faces, so the normals only point up. */
export function createTileColliderGeometry(
  field: TerrainField,
  { cols, rows }: TerrainColliderTile,
): BufferGeometry {
  const heights = rows.sample.map((row) =>
    cols.sample.map((col) => heightAtSample(field, col, row)),
  )
  const level = heights.every((line) => line.every((y) => y === heights[0]![0]))
  // Level ground is one quad.
  const across = level ? [0, cols.at.length - 1] : cols.at.map((_, i) => i)
  const down = level ? [0, rows.at.length - 1] : rows.at.map((_, i) => i)

  const vertices = (across.length - 1) * (down.length - 1) * 6
  const positions = new Float32Array(vertices * 3)
  const normals = new Float32Array(vertices * 3)
  let cursor = 0
  const push = (col: number, row: number) => {
    positions.set([cols.at[col]!, heights[row]![col]!, rows.at[row]!], cursor)
    normals[cursor + 1] = 1
    cursor += 3
  }
  for (let r = 0; r + 1 < down.length; r++)
    for (let c = 0; c + 1 < across.length; c++) {
      const [west, east, north, south] = [across[c]!, across[c + 1]!, down[r]!, down[r + 1]!]
      push(west, north)
      push(west, south)
      push(east, north)
      push(east, north)
      push(west, south)
      push(east, south)
    }

  const geometry = new BufferGeometry()
  geometry.setAttribute('position', new BufferAttribute(positions, 3))
  geometry.setAttribute('normal', new BufferAttribute(normals, 3))
  return geometry
}
