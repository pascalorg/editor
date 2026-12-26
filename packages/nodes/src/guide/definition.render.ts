import {
  coreDefinitions,
  GuideNode as GuideNodeSchema,
  storedPlacementFrame,
} from '@pascal-app/core'
import { FAMILY_VERSIONS } from '@pascal-app/core/scene-migrations'
import type { NodeRenderDefinition } from '../definition-contributions'
import { GuideNode } from './schema'

export const guideRenderDefinition: NodeRenderDefinition<typeof GuideNode> & { kind: 'guide' } = {
  kind: 'guide',
  extensions: { 'pascal:viewer': { family: null } },
  // Floorplan image reference: stripped from the bake, re-added live from
  // scene_graph in the viewer (see plans → Part D; glb-reference-nodes.tsx).
  bake: 'strip',
  schemaVersion: FAMILY_VERSIONS['guide'],
  schema: GuideNode,
  frame: storedPlacementFrame,
  category: 'site',
  defaults: () => {
    const stub = GuideNodeSchema.parse({ id: 'guide_default' as never, type: 'guide' })
    const { id: _id, type: _type, ...rest } = stub
    return rest
  },
  capabilities: {
    ...coreDefinitions['guide'],
    selectable: { hitVolume: 'bbox' },

    deletable: true,
    // Guides are scene-specific measurement annotations — saving them
    // as reusable catalog items has no meaning.
    presettable: false,
  },
  // No dirty consumer rebuilds this kind — see NodeDefinition.dirtyTracking.
  dirtyTracking: false,
  rendersChildren: false,
  renderer: {
    kind: 'parametric',
    module: () => import('./renderer'),
  },
  system: {
    module: () => import('./system'),
    priority: 5,
  },
  presentation: {
    label: 'Guide',
    description: 'A measurement / reference annotation (linear, area, or arc).',
    icon: { kind: 'url', src: '/icons/blueprint.webp' },
    paletteSection: 'site',
    paletteOrder: 30,
  },
  mcp: {
    description: 'A measurement reference guide annotation.',
  },
}
