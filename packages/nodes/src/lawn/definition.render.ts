import { coreDefinitions, LawnNode, storedPlacementFrame } from '@pascal-app/core'
import { FAMILY_VERSIONS } from '@pascal-app/core/scene-migrations'
import type { NodeRenderDefinition } from '../definition-contributions'
import { buildLawnBakeGeometry } from './bake-geometry'
import { buildLawnFloorplan } from './floorplan'
import { buildLawnGeometry } from './geometry'
import { lawnGeometryKey } from './stroke-rebuild'

export const lawnRenderDefinition: NodeRenderDefinition<typeof LawnNode> & { kind: 'lawn' } = {
  kind: 'lawn',
  extensions: { 'pascal:viewer': { family: 'site', drivenThrough: true } },
  schemaVersion: FAMILY_VERSIONS['lawn'],
  schema: LawnNode,
  frame: storedPlacementFrame,
  category: 'site',
  defaults: () => {
    const {
      id: _id,
      type: _type,
      ...defaults
    } = LawnNode.parse({
      id: 'lawn_default',
      outline: [
        [-2, -2],
        [2, -2],
        [2, 2],
        [-2, 2],
      ],
    })
    return defaults
  },
  capabilities: {
    ...coreDefinitions['lawn'],
    exterior: true,
    revealOnEdit: [
      'outline',
      'height',
      'bladeWidth',
      'density',
      'roughness',
      'color',
      'edgeFade',
      'wind',
      'seed',
      'flowers',
      'flowerDensity',
      'season',
      'strokes',
    ],
    drawTool: true,
    selectable: { hitVolume: 'mesh' },
    selectionHighlight: false,
    deletable: true,

    presettable: false,
    hostable: { parents: ['site'] },
    surfaces: { hosting: false },
  },
  geometry: buildLawnGeometry,
  geometryKey: lawnGeometryKey,
  bake: 'replace',
  bakeGeometry: buildLawnBakeGeometry,
  bakeReplaceRenderer: { module: () => import('./static-renderer') },
  geometryChildTypes: [],
  floorplan: buildLawnFloorplan,
  floorplanScope: 'site',
  sitePlan: true,
  system: { module: () => import('./system') },
  presentation: {
    label: 'Lawn',
    description: 'An editable lawn on Site ground, with mown or rough grass and optional flowers.',
    icon: { kind: 'url', src: '/icons/garden-lawn.webp' },
    cursorIcon: true,
    paletteSection: 'structure',
    paletteOrder: 81,
  },
  mcp: {
    description:
      'A seeded Site lawn with an exact outline, ground-following blades, optional daisy, clover and yarrow flowers, and ordered vector brush strokes. Keeps paving, planting beds and buildings clear, and runs over a building the ground covers. Geometry is derived; no Environment plugin is required.',
  },
}
