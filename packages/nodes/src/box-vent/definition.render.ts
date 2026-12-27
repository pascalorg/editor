import { BoxVentNode as BoxVentNodeSchema, coreDefinitions } from '@pascal-app/core'
import { FAMILY_VERSIONS } from '@pascal-app/core/scene-migrations'
import type { NodeRenderDefinition } from '../definition-contributions'
import { staticBatchable } from '../shared/node-batch/batchable'
import { slopeSeatedFrame } from '../shared/roof-hosted-frames'
import { buildBoxVentFloorplan } from './floorplan'
import { BoxVentNode } from './schema'

export const boxVentRenderDefinition: NodeRenderDefinition<typeof BoxVentNode> & {
  kind: 'roof-vent'
} = {
  kind: 'roof-vent',
  extensions: { 'pascal:viewer': { family: 'roof-services' } },
  elementBase: true,
  schemaVersion: FAMILY_VERSIONS['roof-vent'],
  schema: BoxVentNode,
  frame: slopeSeatedFrame,
  category: 'structure',
  surfaceRole: 'roof',
  defaults: () => {
    const stub = BoxVentNodeSchema.parse({ id: 'bvent_default' as never, type: 'roof-vent' })
    const { id: _id, type: _type, ...rest } = stub
    return rest
  },
  capabilities: {
    ...coreDefinitions['roof-vent'],
    movable: { axes: ['x', 'z'], gridSnap: true },
    alignmentFootprint: (node) => {
      const n = node as BoxVentNode
      return {
        shape: 'box',
        dimensions: [n.width, n.height, n.depth],
        rotation: [0, n.rotation, 0],
      }
    },
    exterior: true,
    selectable: { hitVolume: 'bbox' },
    duplicable: true,
    deletable: true,
    // Mounts on a roof segment via `roofSegmentId`. Sits ON TOP of the
    // slope — no `buildCut`, just the dirty cascade so the parent
    // roof's merged shell rebuilds when the vent moves / resizes.
    roofAccessory: {},
    batchable: staticBatchable,
  },
  rendersChildren: false,
  renderer: {
    kind: 'parametric',
    module: () => import('./renderer'),
  },
  floorplan: buildBoxVentFloorplan,
  presentation: {
    label: 'Box vent',
    description: 'Small louvered exhaust vent that sits on a roof slope.',
    icon: { kind: 'url', src: '/icons/box-vent.webp' },
    paletteSection: 'structure',
    paletteOrder: 120,
  },
  mcp: {
    description:
      'A louvered box vent sitting on a roof segment. Style: standard / low-profile / dome. Width/depth/height/hoodOverhang parametric.',
  },
}
