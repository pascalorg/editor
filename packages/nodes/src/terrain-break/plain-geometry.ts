import { createTerrainField, type TerrainBreakNode } from '@pascal-app/core'
import type { MaterialSlotDescriptor, PlainGeometryBuilder } from '@pascal-app/core/geometry'
import {
  plainGroundOf,
  plainTerrainPart,
  plainTerrainResult,
  type TerrainGeometryDeps,
} from '../site/terrain-plain-geometry'
import { buildTerrainBreakMesh, terrainBreakSources } from './mesh'

/** What the face of each kind of break is made of until it is painted. */
export const TERRAIN_BREAK_FACES = {
  cliff: { color: '#8b8375', roughness: 0.94 },
  retaining: { color: '#939089', roughness: 0.94 },
  soil: { color: '#7a6248', roughness: 0.98 },
} as const satisfies Record<TerrainBreakNode['kind'], { color: string; roughness: number }>

export const buildPlainTerrainBreakGeometry: PlainGeometryBuilder<TerrainBreakNode> = (input) => {
  const { node } = input
  const deps = input.deps as unknown as TerrainGeometryDeps
  const ground = plainGroundOf(deps)
  const field = ground ? ground.field : createTerrainField()
  const sources =
    ground && field
      ? terrainBreakSources(ground.site, deps.nodes)
      : field
        ? [{ key: 'ground', grid: field, holes: [] }]
        : []
  // One face for each piece of ground beside the break: it stands on the edge of that piece's mesh.
  const parts = sources.flatMap(({ key, grid, holes }) =>
    plainTerrainPart(
      buildTerrainBreakMesh(
        node,
        field!,
        [grid],
        [...(ground?.holes ?? []), ...holes],
        ground?.site.polygon.points,
        deps.breakGround,
      ),
      {
        partId: `face:${key}`,
        name: 'terrain-break-face',
        materialSlot: 'face',
        side: 'double',
      },
    ),
  )
  const face: MaterialSlotDescriptor = {
    slotId: 'face',
    materialRef: node.slots?.face,
    // A cliff is the rock of its Site. The two others are built, or earth.
    fallbackRef: node.kind === 'cliff' ? ground?.site.slots?.rock : undefined,
    surfaceRole: 'floor',
    shader: 'standard',
    default: { ...TERRAIN_BREAK_FACES[node.kind], metalness: 0 },
  }
  return plainTerrainResult('terrain-break', input, parts, [face])
}
