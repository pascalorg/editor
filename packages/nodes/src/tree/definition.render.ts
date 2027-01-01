import { coreDefinitions, storedPlacementFrame, TreeNode } from '@pascal-app/core'
import { FAMILY_VERSIONS } from '@pascal-app/core/scene-migrations'
import type { ViewerContribution } from '@pascal-app/viewer'
import type { NodeRenderDefinition } from '../definition-contributions'
import { buildTreeFloorplan } from './floorplan'
import { buildTreeGeometry } from './geometry'
import { isTreePositionAllowed } from './movement'
import { treeWalkObstacles } from './walk-obstacles'

export const treeRenderDefinition: NodeRenderDefinition<typeof TreeNode> & { kind: 'tree' } = {
  kind: 'tree',
  extensions: {
    'pascal:viewer': {
      family: 'site',
      drivenThrough: true,
      walkObstacles: (node, context) => treeWalkObstacles(node as TreeNode, context),
    } satisfies ViewerContribution,
  },
  schemaVersion: FAMILY_VERSIONS['tree'],
  schema: TreeNode,
  frame: storedPlacementFrame,
  category: 'site',
  defaults: () => {
    const { id: _id, type: _type, ...defaults } = TreeNode.parse({ id: 'tree_default' })
    return defaults
  },
  capabilities: {
    ...coreDefinitions['tree'],
    exterior: true,
    revealOnEdit: [
      'position',
      'form',
      'heightM',
      'spreadM',
      'foliage',
      'density',
      'branchDensity',
      'leafScale',
      'trunkThickness',
      'bark',
      'season',
      'weather',
      'seed',
    ],
    drawTool: true,
    movable: {
      axes: ['x', 'z'],
      gridSnap: true,
      resolvePosition: ({ position }) => [position[0], 0, position[2]],
      isValidPosition: ({ node, position, nodes }) =>
        node.type === 'tree' && isTreePositionAllowed(node, position, nodes),
    },
    selectable: { hitVolume: 'mesh' },
    deletable: true,

    presettable: false,
    hostable: { parents: ['site'] },
    surfaces: { hosting: false },
  },
  renderer: { kind: 'parametric', module: () => import('./renderer') },
  geometry: buildTreeGeometry,
  geometryChildTypes: [],
  floorplan: buildTreeFloorplan,
  floorplanScope: 'site',
  sitePlan: true,
  system: { module: () => import('./system') },
  presentation: {
    label: 'Tree',
    description: 'A seeded garden tree, rooted on the Site ground.',
    icon: { kind: 'url', src: '/icons/garden-tree.webp' },
    cursorIcon: true,
    paletteSection: 'structure',
    paletteOrder: 81,
  },
  mcp: {
    description:
      'A procedural Site tree: form, height and crown spread in metres, foliage colour, density, season, weather and seed. Position is Site XZ with stored Y=0; its base follows the ground.',
  },
}
