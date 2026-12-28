import { coreDefinitions, GutterNode as GutterNodeSchema } from '@pascal-app/core'
import { FAMILY_VERSIONS } from '@pascal-app/core/scene-migrations'
import type { NodeRenderDefinition } from '../definition-contributions'
import { staticBatchable } from '../shared/node-batch/batchable'
import { gutterFrame } from '../shared/roof-hosted-frames'
import { buildGutterFloorplan } from './floorplan'
import { GutterNode } from './schema'

export const gutterRenderDefinition: NodeRenderDefinition<typeof GutterNode> & { kind: 'gutter' } =
  {
    kind: 'gutter',
    extensions: { 'pascal:viewer': { family: 'roof-services' } },
    elementBase: true,
    schemaVersion: FAMILY_VERSIONS['gutter'],
    schema: GutterNode,
    frame: gutterFrame,
    category: 'structure',
    surfaceRole: 'roof',
    defaults: () => {
      const stub = GutterNodeSchema.parse({
        id: 'gutter_default' as never,
        type: 'gutter',
      })
      const { id: _id, type: _type, ...rest } = stub
      return rest
    },
    capabilities: {
      ...coreDefinitions['gutter'],
      movable: { axes: ['x', 'z'], gridSnap: true },
      alignmentFootprint: (node) => {
        const n = node as GutterNode
        return {
          shape: 'box',
          dimensions: [n.length, n.size, n.size],
          rotation: [0, n.rotation, 0],
        }
      },
      exterior: true,
      selectable: { hitVolume: 'bbox' },
      duplicable: true,
      deletable: true,
      // Mounts on a roof segment via `roofSegmentId`. Sits ON TOP of the
      // eave fascia — no `buildCut`, just the dirty cascade so the
      // parent roof's merged shell rebuilds when the gutter moves /
      // resizes.
      roofAccessory: {},
      batchable: staticBatchable,
    },
    rendersChildren: false,
    renderer: {
      kind: 'parametric',
      module: () => import('./renderer'),
    },
    floorplan: buildGutterFloorplan,
    presentation: {
      label: 'Gutter',
      description: 'Rain-water channel running along the eave of a roof segment.',
      icon: { kind: 'url', src: '/icons/gutter.webp' },
      paletteSection: 'structure',
      paletteOrder: 122,
    },
    mcp: {
      description:
        'A gutter strip running along the eave of a roof segment. Three profiles (k-style ogee fascia, half-round, square box), length / size / thickness parametric.',
    },
  }
