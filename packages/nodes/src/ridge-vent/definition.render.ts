import { coreDefinitions, RidgeVentNode as RidgeVentNodeSchema } from '@pascal-app/core'
import { FAMILY_VERSIONS } from '@pascal-app/core/scene-migrations'
import type { NodeRenderDefinition } from '../definition-contributions'
import { staticBatchable } from '../shared/node-batch/batchable'
import { ridgeVentFrame } from '../shared/roof-hosted-frames'
import { buildRidgeVentFloorplan } from './floorplan'
import { RidgeVentNode } from './schema'

export const ridgeVentRenderDefinition: NodeRenderDefinition<typeof RidgeVentNode> & {
  kind: 'roof-vent'
} = {
  kind: 'roof-vent',
  extensions: { 'pascal:viewer': { family: 'roof-services' } },
  elementBase: true,
  schemaVersion: FAMILY_VERSIONS['roof-vent'],
  schema: RidgeVentNode,
  frame: ridgeVentFrame,
  category: 'structure',
  surfaceRole: 'roof',
  defaults: () => {
    const stub = RidgeVentNodeSchema.parse({
      id: 'rvent_default' as never,
      type: 'roof-vent',
    })
    const { id: _id, type: _type, ...rest } = stub
    return rest
  },
  capabilities: {
    ...coreDefinitions['roof-vent'],
    movable: { axes: ['x', 'z'], gridSnap: true },
    alignmentFootprint: (node) => {
      const n = node as RidgeVentNode
      return {
        shape: 'box',
        dimensions: [n.length, n.height, n.width],
        rotation: [0, n.rotation, 0],
      }
    },
    exterior: true,
    selectable: { hitVolume: 'bbox' },
    duplicable: true,
    deletable: true,
    // Mounts on a roof segment via `roofSegmentId`. Sits ON TOP of the
    // ridge — no `buildCut`, just the dirty cascade so the parent
    // roof's merged shell rebuilds when the vent moves / resizes.
    roofAccessory: {},
    batchable: staticBatchable,
  },
  rendersChildren: false,
  renderer: {
    kind: 'parametric',
    module: () => import('./renderer'),
  },
  floorplan: buildRidgeVentFloorplan,
  presentation: {
    label: 'Ridge vent',
    description: 'Ventilation strip running along the ridge of a roof segment.',
    icon: { kind: 'url', src: '/icons/ridge-vent.webp' },
    paletteSection: 'structure',
    paletteOrder: 121,
  },
  mcp: {
    description:
      'A ridge vent — three styles (standard curved cap / shingled / metal), optional end caps, length / width / height parametric.',
  },
}
