import {
  type AnyNodeId,
  coreDefinitions,
  FloorOpeningNode,
  floorOpeningCuts,
  floorOpeningTargets,
  isShaft,
  storedPlacementFrame,
  storeyOutline,
} from '@pascal-app/core'
import { FAMILY_VERSIONS } from '@pascal-app/core/scene-migrations'
import type { ViewerContribution } from '@pascal-app/viewer'

import type { NodeRenderDefinition } from '../definition-contributions'
import { buildFloorOpeningFloorplan } from './floorplan'
import { floorOpeningWalkFloor } from './walk-floor'

export const floorOpeningRenderDefinition: NodeRenderDefinition<typeof FloorOpeningNode> & {
  kind: 'floor-opening'
} = {
  kind: 'floor-opening',
  extensions: {
    'pascal:viewer': {
      family: null,
      walkFloor: floorOpeningWalkFloor,
    } satisfies ViewerContribution,
  },
  bake: 'strip',
  schemaVersion: FAMILY_VERSIONS['floor-opening'],
  schema: FloorOpeningNode,
  frame: storedPlacementFrame,
  category: 'structure',
  defaults: () => {
    const {
      id: _id,
      type: _type,
      ...rest
    } = FloorOpeningNode.parse({
      polygon: [
        [0, 0],
        [1, 0],
        [1, 1],
        [0, 1],
      ],
    })
    return rest
  },
  capabilities: {
    ...coreDefinitions['floor-opening'],
    cuts: floorOpeningCuts,
    deletable: true,
    presettable: false,
  },
  dirtyTracking: false,
  rendersChildren: false,
  // The void on the plan, and its corners while selected.
  computeFloorplanLevelData: ({ nodes, levelId }) =>
    levelId ? storeyOutline(nodes, levelId) : undefined,
  floorplanLinkedLevelIds: (opening, nodes) =>
    isShaft(opening)
      ? []
      : floorOpeningTargets(nodes, opening).flatMap(({ levelId, surface }) =>
          surface === 'floor' && levelId !== opening.parentId ? [levelId as AnyNodeId] : [],
        ),
  floorplan: buildFloorOpeningFloorplan,
  presentation: {
    icon: { kind: 'iconify', name: 'lucide:square-dashed' },
    label: 'Floor opening',
    hidden: true,
    actionMenu: false,
  },
}
