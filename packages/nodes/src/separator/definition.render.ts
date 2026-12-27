import { coreDefinitions, SeparatorNode, storedPlacementFrame } from '@pascal-app/core'
import { FAMILY_VERSIONS } from '@pascal-app/core/scene-migrations'

import type { NodeRenderDefinition } from '../definition-contributions'
import { buildSeparatorFloorplan } from './floorplan'

export const separatorRenderDefinition: NodeRenderDefinition<typeof SeparatorNode> & {
  kind: 'separator'
} = {
  kind: 'separator',
  extensions: { 'pascal:viewer': { family: null } },
  bake: 'strip',
  schemaVersion: FAMILY_VERSIONS['separator'],
  schema: SeparatorNode,
  frame: storedPlacementFrame,
  category: 'structure',
  defaults: () => {
    const { id: _id, type: _type, ...rest } = SeparatorNode.parse({ start: [0, 0], end: [1, 0] })
    return rest
  },
  capabilities: {
    ...coreDefinitions['separator'],
    selectable: { hitVolume: 'bbox' },

    deletable: true,
    presettable: false,
  },
  dirtyTracking: false,
  rendersChildren: false,
  renderer: { kind: 'parametric', module: () => import('./renderer') },
  floorplan: buildSeparatorFloorplan,
  presentation: {
    icon: { kind: 'iconify', name: 'lucide:split' },
    label: 'Separator',
    hidden: true,
    actionMenu: false,
  },
}
