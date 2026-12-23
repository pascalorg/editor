import { HedgeNode, storedPlacementFrame } from '@pascal-app/core'
import { FAMILY_VERSIONS } from '@pascal-app/core/scene-migrations'
import type { NodeRenderDefinition } from '../definition-contributions'
import { buildHedgeFloorplan } from './floorplan'
import { assembleHedgeGeometry, buildHedgeGeometry } from './geometry'
import { hedgeGeometryKey } from './ground-probe'
import type { HedgeArrays } from './hedge-arrays'
import { createHedgeWorker } from './hedge-worker'

/**
 * Hedge: a planted run along a line on the Site's ground. Its form is derived from its line, its
 * few numbers and its seed; nothing of it is stored as a mesh.
 */
export const hedgeRenderDefinition: NodeRenderDefinition<typeof HedgeNode> & { kind: 'hedge' } = {
  kind: 'hedge',
  extensions: { 'pascal:viewer': { family: 'site' } },
  schemaVersion: FAMILY_VERSIONS['hedge'],
  schema: HedgeNode,
  frame: storedPlacementFrame,
  category: 'site',
  defaults: () => {
    const {
      id: _id,
      type: _type,
      ...defaults
    } = HedgeNode.parse({
      id: 'hedge_default',
      path: [
        [-2, 0],
        [2, 0],
      ],
    })
    return defaults
  },
  capabilities: {
    movable: { axes: ['x', 'z'], gridSnap: true },
    exterior: true,
    revealOnEdit: [
      'path',
      'closed',
      'curve',
      'height',
      'width',
      'clip',
      'gaps',
      'season',
      'weather',
    ],
    drawTool: true,
    selectable: { hitVolume: 'mesh' },
    deletable: true,
    // A copy would stand exactly where the hedge does: draw another.
    duplicable: false,
    presettable: false,
    hostable: { parents: ['site'] },
    surfaces: { hosting: false },
  },
  geometry: buildHedgeGeometry,
  // A long hedge takes tens of milliseconds to grow: workers grow it, and loading many or
  // dragging one leaves the editor free; the meshes come out the same as `geometry`'s.
  geometryOffThread: {
    worker: createHedgeWorker,
    assemble: (output, node, ctx, shading, textures) =>
      assembleHedgeGeometry(output as HedgeArrays, node, ctx, shading, textures),
  },
  // A Site edit dirties every hedge on it; one the edit leaves standing as it was keeps its meshes.
  geometryKey: hedgeGeometryKey,
  geometryChildTypes: [],
  floorplan: buildHedgeFloorplan,
  floorplanScope: 'site',
  sitePlan: true,
  system: { module: () => import('./system') },
  presentation: {
    label: 'Hedge',
    description: 'A planted hedge along a line, freshly clipped or left to grow.',
    icon: { kind: 'url', src: '/icons/garden-hedge.webp' },
    cursorIcon: true,
    paletteSection: 'structure',
    paletteOrder: 79,
  },
  mcp: {
    description:
      'A hedge planted along a line on the Site ground: a path, a height and a width, clip from loose to clipped, a leaf size and colour, a season (which sets the leaf colour) and weather (none, rain or snow), openings along the line, and a seed for its form.',
  },
}
