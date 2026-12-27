import { coreDefinitions, getRunPorts, storedPlacementFrame } from '@pascal-app/core'
import { FAMILY_VERSIONS } from '@pascal-app/core/scene-migrations'
import type { NodeRenderDefinition } from '../definition-contributions'
import { staticBatchable } from '../shared/node-batch/batchable'
import { buildDuctSegmentFloorplan } from './floorplan'
import { buildDuctSegmentGeometry } from './geometry'
import { DuctSegmentNode } from './schema'

export const ductSegmentRenderDefinition: NodeRenderDefinition<typeof DuctSegmentNode> & {
  kind: 'duct-segment'
} = {
  kind: 'duct-segment',
  extensions: { 'pascal:viewer': { family: 'hvac' } },
  elementBase: true,
  schemaVersion: FAMILY_VERSIONS['duct-segment'],
  schema: DuctSegmentNode,
  frame: storedPlacementFrame,
  category: 'utility',
  distributionRole: 'run',
  defaults: () => ({
    shapeSource: { kind: 'native', recipeId: 'duct-segment' },
    containedIn: null,
    params: {},
    slots: {},
    children: [],
    links: [],
    object: 'node',
    parentId: null,
    visible: true,
    metadata: {},
    autoHangers: false,
    hangerStyle: 'single',
    hangerSpacing: 1.5,
    hangerMaxReach: 2,
    path: [
      [0, 0, 0],
      [3, 0, 0],
    ],
    shape: 'rect',
    diameter: 6 * 0.0254,
    width: 14 * 0.0254,
    height: 8 * 0.0254,
    ductMaterial: 'flex',
    seamDetail: false,
    insulated: false,
    insulationR: 0.5,
    system: 'supply',
    roll: 0,
  }),
  capabilities: {
    ...coreDefinitions['duct-segment'],
    batchable: staticBatchable,
    movable: { axes: ['x', 'z'], gridSnap: true },
    selectable: { hitVolume: 'bbox' },
    duplicable: true,
    deletable: true,
  },
  system: {
    module: async () => ({
      default: (await import('../shared/run-hanger-system')).DuctHangerSystem,
    }),
  },
  geometry: buildDuctSegmentGeometry,
  // Open run ends as typed ports — directions point outward along the
  // path tangent so fittings mate flush. Path coords are already
  // level-local, so no transform is needed.
  ports: getRunPorts,
  floorplan: buildDuctSegmentFloorplan,
  presentation: {
    label: 'Duct',
    description: 'HVAC duct run — polyline of round, rect, or flat-oval sections.',
    icon: { kind: 'url', src: '/icons/duct.webp' },
    paletteSection: 'structure',
    paletteOrder: 90,
  },
  mcp: {
    description:
      'An HVAC duct run defined as a polyline — round (branches), rect (trunks/plenums), or flat-oval (tight joist bays). Supply or return, with configurable size, material (incl. spiral seam), and external insulation.',
  },
}
