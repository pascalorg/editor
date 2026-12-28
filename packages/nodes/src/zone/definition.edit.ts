import { type FloorplanNodeExtension, polygonPointHandles } from '@pascal-app/editor'
import { collectZoneContentIds } from '@pascal-app/viewer/ui'
import type { NodeEditContribution } from '../definition-contributions'
import { buildZoneContextualDimensions } from './contextual-dimensions'
import { zoneFloorplanMoveTarget } from './floorplan-move'
import { zoneParametrics } from './parametrics'
import { buildRoomFloorplanSchedule } from './room-documentation'
import type { ZoneNode } from './schema'
import { buildingUnitsForZone } from './unit-membership'

/** Just clear of the ground a zone is drawn on, in metres. */
const ZONE_HANDLE_HEIGHT = 0.03

export const zoneEditContribution: NodeEditContribution<typeof ZoneNode> = {
  snapProfile: 'structural',
  capabilities: {
    deletable: { contents: (node, nodes) => collectZoneContentIds(nodes, node as ZoneNode) },
  },
  extensions: {
    'pascal:editor/floorplan': {
      data: { role: 'space' },
      contextualDimensions: buildZoneContextualDimensions,
      schedule: buildRoomFloorplanSchedule,
    } satisfies FloorplanNodeExtension<ZoneNode>,
  },
  parametrics: zoneParametrics,
  // Every unit under the building, not just the current owner: a zone that
  // joins its first unit has no owner to depend on until the unit changes.
  floorplanDependencies: (node, nodes) => [
    ...(node.autoFromWalls ? node.boundaryWallIds : []),
    ...buildingUnitsForZone(node, (id) => nodes[id]).map((unit) => unit.id),
  ],
  // 2D body move — centroid-pivot polygon mover (same as slab / ceiling).
  // Without this, zone fell through to the overlay's generic free-translate
  // path, which committed a `position` field zone has no schema for, so the
  // polygon never actually moved on drop.
  floorplanMoveTarget: zoneFloorplanMoveTarget,
  // Shaped by its points like every outline, in both views. By hand it no longer follows walls.
  handles: (node) =>
    polygonPointHandles(node, 'polygon', node.polygon, ZONE_HANDLE_HEIGHT, {
      also: {
        autoFromWalls: false,
        boundaryWallIds: [],
      },
    }),
}
