import { queryNodes } from '../runtime/node-queries'
import type { SiteNode } from '../schema/nodes/site'
import {
  TERRAIN_TILE_SAMPLES,
  TERRAIN_TILE_SIZE,
  TERRAIN_TILE_SPACING,
  type TerrainTileNode,
} from '../schema/nodes/terrain-tile'
import type { AnyNode } from '../schema/types'
import { decodeTerrainField } from './terrain-codec'
import type { TerrainField } from './terrain-field'

export type TerrainNodes = Readonly<Record<string, AnyNode>>
export type TerrainSite = Pick<SiteNode, 'terrain'> &
  Partial<Pick<SiteNode, 'id' | 'polygon' | 'terrainVersion'>>

type TileCacheEntry = {
  ix: number
  iz: number
  level: number
  step: number
  heights: string
  field: TerrainField | null
}
const tileFields = new WeakMap<TerrainTileNode, TileCacheEntry>()

export function tileFieldOf(tile: TerrainTileNode): TerrainField | null {
  const cached = tileFields.get(tile)
  if (
    cached &&
    cached.ix === tile.ix &&
    cached.iz === tile.iz &&
    cached.level === tile.level &&
    cached.step === tile.step &&
    cached.heights === tile.heights
  ) {
    return cached.field
  }
  const field =
    tile.level === 0 && Number.isInteger(tile.ix) && Number.isInteger(tile.iz)
      ? decodeTerrainField({
          type: 'heightfield',
          origin: [tile.ix * TERRAIN_TILE_SIZE, tile.iz * TERRAIN_TILE_SIZE],
          spacing: TERRAIN_TILE_SPACING,
          cols: TERRAIN_TILE_SAMPLES,
          rows: TERRAIN_TILE_SAMPLES,
          step: tile.step,
          heights: tile.heights,
        })
      : null
  tileFields.set(tile, {
    ix: tile.ix,
    iz: tile.iz,
    level: tile.level,
    step: tile.step,
    heights: tile.heights,
    field,
  })
  return field
}

/** Coordinates, then id, own duplicated edges regardless of graph insertion order. */
export function terrainTilesOf(
  site: Pick<TerrainSite, 'id'> | null | undefined,
  nodes?: TerrainNodes,
): TerrainTileNode[] {
  if (!site?.id || !nodes) return []
  return queryNodes<TerrainTileNode>(nodes, { type: 'terrain-tile', parentId: site.id })
    .filter((tile) => tileFieldOf(tile) !== null)
    .sort(
      (left, right) =>
        left.ix - right.ix ||
        left.iz - right.iz ||
        (left.id < right.id ? -1 : left.id > right.id ? 1 : 0),
    )
}
