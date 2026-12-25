import { getRunPorts, storedPlacementFrame } from '@pascal-app/core'
import { FAMILY_VERSIONS } from '@pascal-app/core/scene-migrations'
import type { NodeRenderDefinition } from '../definition-contributions'
import { staticBatchable } from '../shared/node-batch/batchable'
import { buildLiquidLineFloorplan } from './floorplan'
import { buildLiquidLineGeometry } from './geometry'
import { LiquidLineNode } from './schema'

export const liquidLineRenderDefinition: NodeRenderDefinition<typeof LiquidLineNode> & {
  kind: 'liquid-line'
} = {
  kind: 'liquid-line',
  extensions: { 'pascal:viewer': { family: 'hvac' } },
  elementBase: true,
  schemaVersion: FAMILY_VERSIONS['liquid-line'],
  schema: LiquidLineNode,
  frame: storedPlacementFrame,
  category: 'utility',
  distributionRole: 'run',
  defaults: () => ({
    shapeSource: { kind: 'native', recipeId: 'liquid-line' },
    containedIn: null,
    params: {},
    children: [],
    slots: {},
    links: [],
    object: 'node',
    parentId: null,
    visible: true,
    metadata: {},
    path: [
      [0, 0, 0],
      [2, 0, 0],
    ],
    diameter: 0.375 * 0.0254,
  }),
  capabilities: {
    movable: { axes: ['x', 'z'], gridSnap: true },
    batchable: staticBatchable,
    selectable: { hitVolume: 'bbox' },
    duplicable: true,
    deletable: true,
  },
  geometry: buildLiquidLineGeometry,
  geometryKey: (n) => JSON.stringify([n.path, n.diameter]),
  // Open run ends as typed refrigerant ports — directions point outward along
  // the path tangent so they mate flush onto a service valve. Path coords are
  // already level-local, so no transform is needed.
  ports: getRunPorts,
  floorplan: buildLiquidLineFloorplan,
  presentation: {
    label: 'Liquid Line',
    description:
      'Standalone refrigerant liquid line — a thin bare-copper run; Follow mode traces an existing lineset.',
    icon: { kind: 'url', src: '/icons/lineset.webp' },
    paletteSection: 'structure',
    paletteOrder: 94,
  },
  mcp: {
    description:
      'A standalone refrigerant liquid line defined as a polyline of thin bare copper. Snaps onto refrigerant service ports; can be traced alongside an existing lineset.',
  },
}
