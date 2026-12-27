import {
  coreDefinitions,
  DEFAULT_LEVEL_HEIGHT,
  LevelNode as LevelNodeSchema,
  type MultiPolygon,
  openToRoomsBelow,
} from '@pascal-app/core'
import { stackedLevelFrame } from '@pascal-app/core/procedural-items'
import { FAMILY_VERSIONS } from '@pascal-app/core/scene-migrations'
import type { NodeRenderDefinition } from '../definition-contributions'
import { openToBelow } from '../floor-opening/floorplan'
import { LevelNode } from './schema'

export const levelRenderDefinition: NodeRenderDefinition<typeof LevelNode> & { kind: 'level' } = {
  kind: 'level',
  extensions: { 'pascal:viewer': { family: null } },
  schemaVersion: FAMILY_VERSIONS['level'],
  schema: LevelNode,
  frame: stackedLevelFrame,
  category: 'site',
  defaults: () => {
    const stub = LevelNodeSchema.parse({
      id: 'level_default' as never,
      type: 'level',
      height: DEFAULT_LEVEL_HEIGHT,
    })
    const { id: _id, type: _type, ...rest } = stub
    return rest
  },
  capabilities: {
    ...coreDefinitions['level'],
    exterior: false,
    // Level is a container — selection happens via the sidebar tree
    // and the floating level switcher, never via 3D click. Declaring
    // `selectable` here would make `getSelectableKinds()` add the
    // kind to `SelectionManager`'s subscription list, and the event
    // would fire on every wall/slab/ceiling click that bubbled to the
    // level group — selecting the level instead of the actual node
    // hit. Legacy `allTypes` deliberately omitted containers; we
    // mirror that.

    deletable: true,
    // Container kind — saving a level as a standalone preset has no
    // meaning (its contents make sense only inside a building).
    presettable: false,
  },
  // No dirty consumer rebuilds this kind — see NodeDefinition.dirtyTracking.
  dirtyTracking: false,
  // The floor its lower rooms open is no node of the storey: the storey draws it.
  computeFloorplanLevelData: ({ levelId, nodes }) =>
    levelId ? openToRoomsBelow(nodes, levelId) : [],
  floorplan: (_level, ctx) => {
    const open = ctx.levelData as MultiPolygon | undefined
    return open?.length
      ? {
          kind: 'group',
          children: open.map(({ outer, holes }) => ({
            ...openToBelow([outer, ...holes]),
            pointerEvents: 'none',
          })),
        }
      : null
  },
  renderer: {
    kind: 'parametric',
    module: () => import('./renderer'),
  },
  system: {
    module: () => import('./system'),
    priority: 1,
  },
  presentation: {
    label: 'Level',
    description: 'A single floor of a building, holding walls / slabs / ceilings / items.',
    icon: { kind: 'url', src: '/icons/level.webp' },
    paletteSection: 'site',
    paletteOrder: 7,
  },
  mcp: {
    description: 'A level (floor) container under a building.',
  },
}
