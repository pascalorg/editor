import { CHIMNEY_DEFAULT_MATERIAL, ChimneyNode as ChimneyNodeSchema } from '@pascal-app/core'
import { chimneyFrame } from '@pascal-app/core/procedural-items'
import { FAMILY_VERSIONS } from '@pascal-app/core/scene-migrations'
import type { NodeRenderDefinition } from '../definition-contributions'
import { staticBatchable } from '../shared/node-batch/batchable'
import { buildChimneyFloorplan } from './floorplan'
import { ChimneyNode } from './schema'

export const chimneyRenderDefinition: NodeRenderDefinition<typeof ChimneyNode> & {
  kind: 'chimney'
} = {
  kind: 'chimney',
  extensions: { 'pascal:viewer': { family: 'roofs' } },
  schemaVersion: FAMILY_VERSIONS['chimney'],
  schema: ChimneyNode,
  frame: chimneyFrame,
  category: 'structure',
  surfaceRole: 'wall',
  defaults: () => {
    const stub = ChimneyNodeSchema.parse({
      id: 'chimney_default' as never,
      type: 'chimney',
      material: CHIMNEY_DEFAULT_MATERIAL,
      topMaterial: CHIMNEY_DEFAULT_MATERIAL,
    })
    const { id: _id, type: _type, ...rest } = stub
    return rest
  },
  capabilities: {
    movable: { axes: ['x', 'z'], gridSnap: true },
    alignmentFootprint: (node) => {
      const n = node as ChimneyNode
      return { shape: 'box', dimensions: [n.width, 1, n.depth], rotation: [0, n.rotation, 0] }
    },
    exterior: true,
    selectable: { hitVolume: 'bbox' },
    duplicable: true,
    deletable: true,
    // Mounts on a roof segment via `roofSegmentId`. Dirty marks
    // cascade to the host segment's parent roof so its merged shell
    // re-renders. No `buildCut` — the chimney does its own self-trim
    // via `trimChimneyBodyAgainstRoof`; the host roof shell stays solid
    // underneath.
    roofAccessory: {},
    batchable: staticBatchable,
  },
  rendersChildren: false,
  renderer: {
    kind: 'parametric',
    module: () => import('./renderer'),
  },
  floorplan: buildChimneyFloorplan,
  presentation: {
    label: 'Chimney',
    description: 'Vertical masonry stack on a roof segment.',
    icon: { kind: 'url', src: '/icons/chimney.webp' },
    paletteSection: 'structure',
    paletteOrder: 122,
  },
  mcp: {
    description:
      'A chimney on a roof segment. Square or round body; optional shoulder taper; sloped/flat/stepped cap; up to 4 protruding flues; optional cricket on the up-slope face.',
  },
}
