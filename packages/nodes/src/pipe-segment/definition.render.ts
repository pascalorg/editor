import { getRunPorts, storedPlacementFrame } from '@pascal-app/core'
import { FAMILY_VERSIONS } from '@pascal-app/core/scene-migrations'
import type { NodeRenderDefinition } from '../definition-contributions'
import { staticBatchable } from '../shared/node-batch/batchable'
import { buildPipeSegmentFloorplan } from './floorplan'
import { buildPipeSegmentGeometry } from './geometry'
import { PipeSegmentNode } from './schema'

export const pipeSegmentRenderDefinition: NodeRenderDefinition<typeof PipeSegmentNode> & {
  kind: 'pipe-segment'
} = {
  kind: 'pipe-segment',
  extensions: { 'pascal:viewer': { family: 'plumbing' } },
  schemaVersion: FAMILY_VERSIONS['pipe-segment'],
  schema: PipeSegmentNode,
  frame: storedPlacementFrame,
  category: 'utility',
  distributionRole: 'run',
  defaults: () => ({
    links: [],
    object: 'node',
    parentId: null,
    visible: true,
    metadata: {},
    autoHangers: false,
    hangerStyle: 'single',
    hangerSpacing: 1.5,
    hangerMaxReach: 2,
    path: [
      [0, 0.0254, 0],
      [3, 0.0254, 0],
    ],
    diameter: 2,
    pipeMaterial: 'pvc',
    system: 'waste',
  }),
  capabilities: {
    batchable: staticBatchable,
    selectable: { hitVolume: 'bbox' },
    duplicable: true,
    deletable: true,
  },
  system: {
    module: async () => ({
      default: (await import('../shared/run-hanger-system')).PipeHangerSystem,
    }),
  },
  geometry: buildPipeSegmentGeometry,
  // Open run ends as typed ports — system 'waste'/'vent' keeps the DWV
  // network invisible to duct / refrigerant tools and vice versa.
  ports: getRunPorts,
  floorplan: buildPipeSegmentFloorplan,
  presentation: {
    label: 'DWV Pipe',
    description:
      'Drain / waste / vent pipe run — draw level or choose grade and downhill direction.',
    icon: { kind: 'url', src: '/icons/dwv-pipes.webp' },
    paletteSection: 'structure',
    paletteOrder: 95,
  },
  mcp: {
    description:
      'A DWV (drain-waste-vent) pipe run defined as a polyline. Waste runs slope downward (slope lives in the path Y coordinates); vents run level or vertical. Sized in nominal inches.',
  },
}
