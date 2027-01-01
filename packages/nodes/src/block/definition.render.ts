import {
  type BlockNode as BlockNodeType,
  blockBounds,
  coreDefinitions,
  createBoxBlockTopology,
  storedPlacementFrame,
} from '@pascal-app/core'
import { FAMILY_VERSIONS } from '@pascal-app/core/scene-migrations'
import type { ViewerContribution } from '@pascal-app/viewer'
import type { NodeRenderDefinition } from '../definition-contributions'
import { staticBatchable } from '../shared/node-batch/batchable'
import { blockFaceHost } from './face-host'
import { buildBlockFloorplan } from './floorplan'
import { buildBlockGeometry } from './geometry'
import { BlockNode } from './schema'
import { blockSurfaceProvider } from './surface'

export { blockBounds } from '@pascal-app/core'

export const blockRenderDefinition: NodeRenderDefinition<typeof BlockNode> & { kind: 'block' } = {
  kind: 'block',
  extensions: {
    'pascal:viewer': { family: 'structure', rainShelter: 'model' } satisfies ViewerContribution,
  },
  schemaVersion: FAMILY_VERSIONS['block'],
  schema: BlockNode,
  frame: storedPlacementFrame,
  category: 'structure',
  surfaceRole: 'wall',
  defaults: () => ({
    object: 'node',
    parentId: null,
    visible: true,
    metadata: {},
    children: [],
    position: [0, 0, 0],
    rotation: 0,
    topology: createBoxBlockTopology(),
    slots: {},
    slotNames: { body: 'Body' },
  }),
  capabilities: {
    ...coreDefinitions['block'],
    batchable: staticBatchable,
    selectable: { hitVolume: 'bbox' },
    surfaces: {
      hosting: blockSurfaceProvider,
      top: {
        height: (rawNode) => {
          const node = rawNode as BlockNodeType
          const { size, center } = blockBounds(node)
          return center[1] + size[1] / 2
        },
      },
      sides: { faces: 'all' },
    },
    movable: { axes: ['x', 'z'], gridSnap: true },
    deletable: true,
    dragBounds: (rawNode) => blockBounds(rawNode as BlockNodeType),
    faceHost: blockFaceHost,
  },
  relations: {
    hosts: ['item'],
    cascadeDelete: 'descendants',
  },
  geometry: buildBlockGeometry,
  geometryChildTypes: [],
  geometryKey: (node) => JSON.stringify([node.topology, node.slots]),
  floorplan: buildBlockFloorplan,
  presentation: {
    label: 'Block',
    description: 'A topology-backed solid edited directly in the canvas.',
    icon: { kind: 'url', src: '/icons/cube.webp' },
    paletteSection: 'structure',
    paletteOrder: 75,
    actionMenu: false,
  },
  mcp: {
    description:
      'An editable block solid with persistent vertex, edge, and face topology. Positions are level-local meters.',
  },
}
