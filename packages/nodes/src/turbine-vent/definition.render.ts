import { coreDefinitions, TurbineVentNode as TurbineVentNodeSchema } from '@pascal-app/core'
import { FAMILY_VERSIONS } from '@pascal-app/core/scene-migrations'
import type { NodeRenderDefinition } from '../definition-contributions'
import { turbineVentBatchable } from '../shared/node-batch/batchable'
import { slopeSeatedFrame } from '../shared/roof-hosted-frames'
import { buildTurbineVentFloorplan } from './floorplan'
import { TurbineVentNode } from './schema'

export const turbineVentRenderDefinition: NodeRenderDefinition<typeof TurbineVentNode> & {
  kind: 'roof-vent'
} = {
  kind: 'roof-vent',
  extensions: { 'pascal:viewer': { family: 'roof-services' } },
  elementBase: true,
  schemaVersion: FAMILY_VERSIONS['roof-vent'],
  schema: TurbineVentNode,
  frame: slopeSeatedFrame,
  category: 'structure',
  surfaceRole: 'roof',
  defaults: () => {
    const stub = TurbineVentNodeSchema.parse({ id: 'tvent_default' as never, type: 'roof-vent' })
    const { id: _id, type: _type, ...rest } = stub
    return rest
  },
  capabilities: {
    ...coreDefinitions['roof-vent'],
    movable: { axes: ['x', 'z'], gridSnap: true },
    alignmentFootprint: (node) => {
      const n = node as TurbineVentNode
      return {
        shape: 'box',
        dimensions: [n.diameter + 2 * n.baseOverhang, n.height, n.diameter + 2 * n.baseOverhang],
        rotation: [0, n.rotation, 0],
      }
    },
    exterior: true,
    selectable: { hitVolume: 'bbox' },
    duplicable: true,
    deletable: true,
    // Mounts on a roof segment via `roofSegmentId`. Sits ON TOP of the
    // slope — no `buildCut`, just the dirty cascade so the parent roof's
    // merged shell rebuilds when the vent moves / resizes.
    roofAccessory: {},
    batchable: turbineVentBatchable,
  },
  rendersChildren: false,
  renderer: {
    kind: 'parametric',
    module: () => import('./renderer'),
  },
  floorplan: buildTurbineVentFloorplan,
  presentation: {
    label: 'Turbine vent',
    description: 'Wind-driven spinning whirlybird exhaust vent for a roof slope.',
    icon: { kind: 'url', src: '/icons/turbine-vent.webp' },
    paletteSection: 'structure',
    paletteOrder: 121,
  },
  mcp: {
    description:
      'A spinning turbine (whirlybird) vent on a roof segment. Style: globe / cylinder. Parametric diameter/height/neckHeight/vaneCount and idle spinSpeed.',
  },
}
