import { storedPlacementFrame } from '@pascal-app/core'
import { FAMILY_VERSIONS } from '@pascal-app/core/scene-migrations'
import type { NodeRenderDefinition } from '../definition-contributions'
import { buildConstructionDimensionFloorplan } from './floorplan'
import { ConstructionDimensionNode } from './schema'

export const constructionDimensionRenderDefinition: NodeRenderDefinition<
  typeof ConstructionDimensionNode
> & { kind: 'construction-dimension' } = {
  kind: 'construction-dimension',
  extensions: { 'pascal:viewer': { family: null } },
  bake: 'strip',
  schemaVersion: FAMILY_VERSIONS['construction-dimension'],
  schema: ConstructionDimensionNode,
  frame: storedPlacementFrame,
  category: 'analysis',
  defaults: () => ({
    object: 'node',
    parentId: null,
    visible: true,
    metadata: {},
    anchors: [
      [0, 0, 0],
      [1, 0, 0],
    ],
    baseline: { origin: [0, 0.6], direction: [1, 0] },
    chainMode: 'point-to-point',
    mode: 'linear',
    featureCount: 1,
    showCenterMark: true,
    prefix: '',
    suffix: '',
    textOverride: null,
    datumPolicy: 'centerline',
    terminator: 'architectural-tick',
    textPosition: 'above',
    imperialPrecision: '1/16',
    metricNotation: 'meters',
    extensionStartGap: 0.075,
    extensionOvershoot: 0.12,
    drawingType: 'floor-plan',
    drawingOverrides: [],
    controllingDimensionId: null,
  }),
  capabilities: {
    selectable: { hitVolume: 'bbox' },
    deletable: true,
    duplicable: true,
    presettable: false,
  },
  dirtyTracking: false,
  floorplan: buildConstructionDimensionFloorplan,
  presentation: {
    label: 'Construction Dimension',
    description: 'Associative linear, curved, circular, angular, or coordinate plan dimension.',
    icon: { kind: 'iconify', name: 'lucide:ruler-dimension-line' },
    hidden: true,
    actionMenu: false,
  },
  mcp: {
    description:
      'An associative construction dimension with linear, curved, circular, angular, and coordinate modes, semantic witness anchors, document notation overrides, and coordinated plan-view presentation.',
  },
}
