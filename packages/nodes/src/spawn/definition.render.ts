import { coreDefinitions, storedPlacementFrame } from '@pascal-app/core'
import { FAMILY_VERSIONS } from '@pascal-app/core/scene-migrations'
import type { ViewerContribution } from '@pascal-app/viewer'
import type { NodeRenderDefinition } from '../definition-contributions'
import { spawnCarArrival } from './car-arrival'
import { buildSpawnFloorplan } from './floorplan'
import { SpawnNode } from './schema'

export const spawnRenderDefinition: NodeRenderDefinition<typeof SpawnNode> & { kind: 'spawn' } = {
  kind: 'spawn',
  extensions: {
    'pascal:viewer': { family: null, carArrival: spawnCarArrival } satisfies ViewerContribution,
  },
  schemaVersion: FAMILY_VERSIONS['spawn'],
  schema: SpawnNode,
  frame: storedPlacementFrame,
  category: 'site',
  defaults: () => ({
    object: 'node',
    parentId: null,
    visible: true,
    metadata: {},
    position: [0, 0, 0],
    rotation: 0,
  }),
  capabilities: {
    ...coreDefinitions['spawn'],
    movable: { axes: ['x', 'z'], gridSnap: true },
    rotatable: {
      axes: ['y'],
      snapAngles: [0, Math.PI / 4, Math.PI / 2, (3 * Math.PI) / 4, Math.PI],
    },

    // singleton per level
    deletable: true,
    selectable: { hitVolume: 'bbox' },
    // Spawn is a singleton anchor — no meaning as a reusable preset.
    presettable: false,
  },
  rendersChildren: false,
  renderer: {
    kind: 'parametric',
    module: () => import('./renderer'),
  },
  floorplan: buildSpawnFloorplan,
  presentation: {
    label: 'Spawn point',
    description: 'Player or camera origin within a level. One per level.',
    icon: { kind: 'url', src: '/icons/spawn-point.webp' },
    paletteSection: 'structure',
    paletteOrder: 90, // bottom of structure list — matches legacy palette order
  },
  mcp: {
    description: 'A singleton spawn point marker placed inside a level.',
  },
}
