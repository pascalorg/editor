import { getRunPorts, storedPlacementFrame } from '@pascal-app/core'
import { FAMILY_VERSIONS } from '@pascal-app/core/scene-migrations'
import type { NodeRenderDefinition } from '../definition-contributions'
import { staticBatchable } from '../shared/node-batch/batchable'
import { buildLinesetFloorplan } from './floorplan'
import { buildLinesetGeometry } from './geometry'
import { LinesetNode } from './schema'

export const linesetRenderDefinition: NodeRenderDefinition<typeof LinesetNode> & {
  kind: 'lineset'
} = {
  kind: 'lineset',
  extensions: { 'pascal:viewer': { family: 'hvac' } },
  elementBase: true,
  schemaVersion: FAMILY_VERSIONS['lineset'],
  schema: LinesetNode,
  frame: storedPlacementFrame,
  category: 'utility',
  distributionRole: 'run',
  defaults: () => ({
    shapeSource: { kind: 'native', recipeId: 'lineset' },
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
    suctionDiameter: 0.875 * 0.0254,
    liquidDiameter: 0.375 * 0.0254,
    insulated: true,
  }),
  capabilities: {
    movable: { axes: ['x', 'z'], gridSnap: true },
    batchable: staticBatchable,
    selectable: { hitVolume: 'bbox' },
    duplicable: true,
    deletable: true,
  },
  geometry: buildLinesetGeometry,
  geometryKey: (n) => JSON.stringify([n.path, n.suctionDiameter, n.liquidDiameter, n.insulated]),
  // Open run ends as typed refrigerant ports — directions point outward
  // along the path tangent so they mate flush onto a service valve. Path
  // coords are already level-local, so no transform is needed.
  ports: getRunPorts,
  floorplan: buildLinesetFloorplan,
  presentation: {
    label: 'Lineset',
    description:
      'Refrigerant lineset — copper suction + liquid pair joining a condenser to the indoor coil.',
    icon: { kind: 'url', src: '/icons/lineset.webp' },
    paletteSection: 'structure',
    paletteOrder: 93,
  },
  mcp: {
    description:
      'A refrigerant lineset defined as a polyline: an insulated suction line plus a bare liquid line, joining an HVAC condenser to its indoor coil. Snaps onto refrigerant service ports.',
  },
}
