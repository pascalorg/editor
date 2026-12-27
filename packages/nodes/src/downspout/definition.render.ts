import { coreDefinitions, DownspoutNode as DownspoutNodeSchema } from '@pascal-app/core'
import { FAMILY_VERSIONS } from '@pascal-app/core/scene-migrations'
import type { NodeRenderDefinition } from '../definition-contributions'
import { staticBatchable } from '../shared/node-batch/batchable'
import { downspoutFrame } from '../shared/roof-hosted-frames'
import { DownspoutNode } from './schema'

export const downspoutRenderDefinition: NodeRenderDefinition<typeof DownspoutNode> & {
  kind: 'downspout'
} = {
  kind: 'downspout',
  extensions: { 'pascal:viewer': { family: 'roof-services' } },
  elementBase: true,
  schemaVersion: FAMILY_VERSIONS['downspout'],
  schema: DownspoutNode,
  frame: downspoutFrame,
  category: 'structure',
  surfaceRole: 'roof',
  defaults: () => {
    const stub = DownspoutNodeSchema.parse({
      id: 'downspout_default' as never,
      type: 'downspout',
    })
    const { id: _id, type: _type, ...rest } = stub
    return rest
  },
  capabilities: {
    ...coreDefinitions['downspout'],
    exterior: true,
    selectable: { hitVolume: 'bbox' },
    duplicable: true,
    deletable: true,
    // Logically a roof accessory — registers under the segment, has
    // no buildCut, just the standard dirty cascade.
    roofAccessory: {},
    batchable: staticBatchable,
  },
  rendersChildren: false,
  renderer: {
    kind: 'parametric',
    module: () => import('./renderer'),
  },
  system: {
    module: () => import('./system'),
    priority: 2,
  },
  presentation: {
    label: 'Downspout',
    description: 'Vertical drop pipe from a gutter outlet to the ground.',
    icon: { kind: 'url', src: '/icons/downspout.webp' },
    paletteSection: 'structure',
    paletteOrder: 123,
  },
  mcp: {
    description:
      'A downspout — drop pipe from a gutter outlet that elbows back to the wall, runs down the wall face, and kicks out at the bottom. length / diameter / standoff parametric.',
  },
}
