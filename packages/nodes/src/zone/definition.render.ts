import {
  computeRoomVolume,
  coreDefinitions,
  storedPlacementFrame,
  ZoneNode as ZoneNodeSchema,
} from '@pascal-app/core'
import { FAMILY_VERSIONS } from '@pascal-app/core/scene-migrations'
import type { ViewerContribution } from '@pascal-app/viewer'
import type { NodeRenderDefinition } from '../definition-contributions'
import { polygonMeasurementFeatures } from '../shared/polygon-measurement'
import { buildZoneFloorplan } from './floorplan'
import { zoneTopIntent } from './intent'
import { zoneQuickMeasurement } from './quick-measurement'
import { ZoneNode } from './schema'
import { zoneWalkFloor } from './walk-floor'

export const zoneRenderDefinition: NodeRenderDefinition<typeof ZoneNode> & { kind: 'zone' } = {
  kind: 'zone',
  intent: { top: zoneTopIntent },
  extensions: {
    'pascal:viewer': {
      family: null,
      drivenThrough: true,
      walkFloor: zoneWalkFloor,
    } satisfies ViewerContribution,
  },
  schemaVersion: FAMILY_VERSIONS['zone'],
  schema: ZoneNode,
  frame: storedPlacementFrame,
  category: 'site',
  defaults: () => {
    const stub = ZoneNodeSchema.parse({ id: 'zone_default' as never, type: 'zone' })
    const { id: _id, type: _type, ...rest } = stub
    return rest
  },
  capabilities: {
    ...coreDefinitions['zone'],
    selectable: { hitVolume: 'bbox' },
    exterior: false,
    revealLayout: { room: (node) => (node.type === 'zone' ? node.polygon : null) },
    paintedRegions: (node, side) => (node as ZoneNode)[side]?.regions ?? [],
    deletable: true,
    // Zones describe regions of a site — they don't translate as
    // reusable presets independent of their site context.
    presettable: false,
  },
  measurement: {
    features: (node, ctx) =>
      polygonMeasurementFeatures({
        featurePrefix: 'zone',
        height: 0,
        label: 'Zone',
        polygon: node.polygon,
      }),
    quickMeasure: (node) => zoneQuickMeasurement(node),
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
    priority: 4,
  },
  computeFloorplanLevelData: ({ siblings, nodes }) =>
    new Map(
      siblings
        .filter((room) => room.spaceRole === 'room')
        .map((room) => [room.id, computeRoomVolume(room, nodes)]),
    ),
  floorplan: buildZoneFloorplan,
  presentation: {
    label: 'Zone',
    description: 'A polygonal site zone (lawn, water, paving) with a TSL gradient material.',
    icon: { kind: 'url', src: '/icons/zone.webp' },
    ask: {
      first: ['Rearrange the furniture', 'Make it 1 m longer', 'Change the floor finish'],
      next: [
        'Add a rug',
        'Change the wall colour',
        'Hang something on the walls',
        'Add more light',
      ],
    },
    paletteSection: 'site',
    paletteOrder: 20,
  },
  mcp: {
    description: 'A polygon-bounded site zone with a typed surface (grass / water / paving / ...).',
  },
}
