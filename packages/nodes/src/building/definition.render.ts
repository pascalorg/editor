import {
  BuildingNode as BuildingNodeSchema,
  coreDefinitions,
  storedPlacementFrame,
} from '@pascal-app/core'
import { FAMILY_VERSIONS } from '@pascal-app/core/scene-migrations'
import type { NodeRenderDefinition } from '../definition-contributions'
import { BuildingNode } from './schema'

export const buildingRenderDefinition: NodeRenderDefinition<typeof BuildingNode> & {
  kind: 'building'
} = {
  kind: 'building',
  extensions: { 'pascal:viewer': { family: null } },
  schemaVersion: FAMILY_VERSIONS['building'],
  schema: BuildingNode,
  frame: storedPlacementFrame,
  category: 'site',
  defaults: () => {
    const stub = BuildingNodeSchema.parse({ id: 'building_default' as never, type: 'building' })
    const { id: _id, type: _type, ...rest } = stub
    return rest
  },
  capabilities: {
    ...coreDefinitions['building'],
    movable: { axes: ['x', 'z'], gridSnap: true },
    exterior: false,
    // Building is a container — sidebar / building switcher drive
    // selection, never 3D click. Same reasoning as `level` / `site`.

    deletable: false,
    floorplanLevelContainer: true,
    presettable: false,
    // Its origin is far from its content: R/T and the rotate gizmo turn it
    // about the centre of its bounds.
    rotatable: { axes: ['y'], pivot: 'bounds' },
  },
  // No dirty consumer rebuilds this kind — see NodeDefinition.dirtyTracking.
  dirtyTracking: false,
  renderer: {
    kind: 'parametric',
    module: () => import('./renderer'),
  },
  presentation: {
    label: 'Building',
    description: 'A building container holding one or more levels.',
    icon: { kind: 'url', src: '/icons/building.webp' },
    paletteSection: 'site',
    paletteOrder: 6,
  },
  mcp: {
    description: 'A building container that groups levels.',
  },
}
