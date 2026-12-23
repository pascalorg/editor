import { PlantingNode, storedPlacementFrame } from '@pascal-app/core'
import { FAMILY_VERSIONS } from '@pascal-app/core/scene-migrations'
import type { NodeRenderDefinition } from '../definition-contributions'
import { buildPlantingFloorplan } from './floorplan'
import { buildPlantingGeometry } from './geometry'

export const plantingRenderDefinition: NodeRenderDefinition<typeof PlantingNode> & {
  kind: 'planting'
} = {
  kind: 'planting',
  extensions: { 'pascal:viewer': { family: 'site' } },
  schemaVersion: FAMILY_VERSIONS['planting'],
  schema: PlantingNode,
  frame: storedPlacementFrame,
  category: 'site',
  defaults: () => {
    const {
      id: _id,
      type: _type,
      ...defaults
    } = PlantingNode.parse({
      id: 'planting_default',
      area: 12,
    })
    return defaults
  },
  capabilities: {
    movable: { axes: ['x', 'z'], gridSnap: true },
    exterior: true,
    revealOnEdit: [
      'outline',
      'area',
      'center',
      'plants',
      'pattern',
      'ground',
      'edging',
      'season',
      'weather',
      'seed',
    ],
    drawTool: true,
    selectable: { hitVolume: 'mesh' },
    deletable: true,
    duplicable: false,
    presettable: false,
    hostable: { parents: ['site'] },
    surfaces: { hosting: false },
  },
  geometry: buildPlantingGeometry,
  geometryChildTypes: [],
  floorplan: buildPlantingFloorplan,
  floorplanScope: 'site',
  sitePlan: true,
  system: { module: () => import('./system') },
  presentation: {
    label: 'Planting bed',
    description: 'An organic bed of layered plants, with soil or mulch and optional edging.',
    icon: { kind: 'url', src: '/icons/garden-planting.webp' },
    cursorIcon: true,
    paletteSection: 'structure',
    paletteOrder: 80,
  },
  mcp: {
    description:
      'A Site planting bed: an outline or area, one to eight plant species with habits and back/mid/edge layers, a seeded pattern, ground and edging. The seen side is +Z. Individual plants are generated, not scene nodes.',
  },
}
