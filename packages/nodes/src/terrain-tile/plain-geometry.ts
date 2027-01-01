import { type TerrainTileNode, tileFieldOf } from '@pascal-app/core'
import type { JsonValue, PlainGeometryBuilder } from '@pascal-app/core/geometry'
import { clipGroundToLot } from '../site/lot-clip'
import type { TerrainMeshBuffers } from '../site/terrain-geometry'
import {
  plainGroundOf,
  plainTerrainPart,
  plainTerrainResult,
  type TerrainGeometryDeps,
} from '../site/terrain-plain-geometry'
import { buildTerrainTileRenderMeshes } from './geometry'
import { tileMeetsLot } from './mesh-inputs'

/** The ground's own colour away from the viewer, which mixes it from the biome and the slope. */
const GROUND_COLOR = '#57823a'

function tileBuffers(
  tile: TerrainTileNode,
  deps: TerrainGeometryDeps,
  low: boolean,
): TerrainMeshBuffers | null {
  const own = tileFieldOf(tile)
  if (!own) return null
  const ground = plainGroundOf(deps)
  if (ground) {
    // Of two tiles in one place the first is the ground, and one past the lot is not drawn.
    const owner = ground.tiles.find(({ ix, iz }) => ix === tile.ix && iz === tile.iz)
    if (owner?.id !== tile.id || !tileMeetsLot(tile, ground.site.polygon.points)) return null
  }
  const { lod0, lod1 } = buildTerrainTileRenderMeshes(
    tile,
    ground?.field ?? own,
    ground?.holes,
    ground?.cuts,
    { includeLod1: low, breakGround: deps.breakGround },
  )
  const mesh = lod1 ?? lod0
  return ground ? clipGroundToLot(mesh, ground.site.polygon.points) : mesh
}

export const buildPlainTerrainTileGeometry: PlainGeometryBuilder<TerrainTileNode> = (input) => {
  const deps = input.deps as unknown as TerrainGeometryDeps
  const buffers = tileBuffers(input.node, deps, input.detail === 'low')
  const parts = buffers
    ? plainTerrainPart(buffers, { partId: 'ground', name: 'terrain-tile', materialSlot: 'ground' })
    : []
  return plainTerrainResult('terrain-tile', input as typeof input & { deps: JsonValue }, parts, [
    {
      slotId: 'ground',
      materialRef: plainGroundOf(deps)?.site.slots?.ground,
      surfaceRole: 'floor',
      shader: 'standard',
      default: { color: GROUND_COLOR, roughness: 0.96, metalness: 0 },
    },
  ])
}
