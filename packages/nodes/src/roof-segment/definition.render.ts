import {
  coreDefinitions,
  isNativeRoof,
  RoofSegmentNode as RoofSegmentNodeSchema,
  segmentReconciliation,
  storedPlacementFrame,
} from '@pascal-app/core'
import { FAMILY_VERSIONS } from '@pascal-app/core/scene-migrations'
import type { ViewerContribution } from '@pascal-app/viewer'
import type { NodeRenderDefinition } from '../definition-contributions'
import { ROOF_ASK } from '../shared/ask-words'
import { buildRoofSegmentFloorplan } from './floorplan'
import { matchRoofSegmentMeasurementFeature, roofSegmentMeasurementFeatures } from './measurement'
import { roofSegmentRainCover } from './rain-cover'
import { RoofSegmentNode } from './schema'

export const roofSegmentRenderDefinition: NodeRenderDefinition<typeof RoofSegmentNode> & {
  kind: 'roof-segment'
} = {
  kind: 'roof-segment',
  extensions: {
    'pascal:viewer': {
      family: 'roofs',
      rainShelter: 'model',
      rainCover: roofSegmentRainCover,
    } satisfies ViewerContribution,
  },
  elementBase: true,
  schemaVersion: FAMILY_VERSIONS['roof-segment'],
  schema: RoofSegmentNode,
  reconcileUpdate: segmentReconciliation,
  frame: storedPlacementFrame,
  category: 'structure',
  surfaceRole: 'roof',
  defaults: () => {
    const stub = RoofSegmentNodeSchema.parse({
      id: 'rseg_default' as never,
      type: 'roof-segment',
    })
    const { id: _id, type: _type, ...rest } = stub
    return rest
  },
  capabilities: {
    ...coreDefinitions['roof-segment'],
    movable: { axes: ['x', 'z'], gridSnap: true },
    batchable: { scope: 'level' },
    exterior: true,
    revealOnEdit: [
      'roofType',
      'width',
      'depth',
      'wallHeight',
      'pitch',
      'overhang',
      'wallThickness',
      'deckThickness',
      'barrelRise',
      'barrelSegments',
      'roofSystem',
      'glazing',
    ],
    selectable: { hitVolume: 'bbox' },
    deletable: true,
  },
  rendersChildren: false,
  renderer: {
    kind: 'parametric',
    module: () => import('./renderer'),
  },
  measurement: {
    features: (node, ctx) =>
      roofSegmentMeasurementFeatures(node, isNativeRoof(ctx.parent) ? ctx.parent : null),
    match: (node, ctx, point, maxDistance) =>
      matchRoofSegmentMeasurementFeature(
        node,
        isNativeRoof(ctx.parent) ? ctx.parent : null,
        point,
        maxDistance,
      ),
  },
  floorplan: buildRoofSegmentFloorplan,
  presentation: {
    label: 'Roof segment',
    description: 'A single pitched plane of a parent roof.',
    icon: { kind: 'url', src: '/icons/roof.webp' },
    ask: ROOF_ASK,
    paletteSection: 'structure',
    paletteOrder: 101,
  },
  mcp: {
    description: 'A single roof segment with polygon footprint + pitch.',
  },
}
