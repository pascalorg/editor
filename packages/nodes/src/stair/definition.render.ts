import {
  type AnyNodeId,
  coreDefinitions,
  StairNode as StairNodeSchema,
  type StairNode as StairNodeType,
  stairFootprintAABB,
  storedPlacementFrame,
} from '@pascal-app/core'
import { FAMILY_VERSIONS } from '@pascal-app/core/scene-migrations'
import type { ViewerContribution } from '@pascal-app/viewer'
import type { NodeRenderDefinition } from '../definition-contributions'
import { STAIR_ASK } from '../shared/ask-words'
import { buildStairFloorplan } from './floorplan'
import { StairNode } from './schema'

export const stairRenderDefinition: NodeRenderDefinition<typeof StairNode> & { kind: 'stair' } = {
  kind: 'stair',
  extensions: {
    'pascal:viewer': { family: 'circulation', rainShelter: 'model' } satisfies ViewerContribution,
  },
  elementBase: true,
  schemaVersion: FAMILY_VERSIONS['stair'],
  schema: StairNode,
  frame: storedPlacementFrame,
  category: 'structure',
  surfaceRole: 'joinery',
  defaults: () => {
    const stub = StairNodeSchema.parse({ id: 'stair_default' as never, type: 'stair' })
    const { id: _id, type: _type, ...rest } = stub
    return rest
  },
  capabilities: {
    ...coreDefinitions['stair'],
    movable: { axes: ['x', 'z'], gridSnap: true },
    batchable: { scope: 'level' },
    reveal: { phase: 'circulation', style: 'drop', height: 2.5 },
    revealOnEdit: [
      'stairType',
      'width',
      'totalRise',
      'stepCount',
      'thickness',
      'innerRadius',
      'sweepAngle',
      'railingMode',
      'topLandingDepth',
    ],
    surfacePlacement: 'floor-only',
    selectable: { hitVolume: 'bbox' },
    // A stair has no centred box footprint: straight = a cumulative
    // `stair-segment` chain, curved / spiral = an annular sector. Hand the
    // alignment bridge the resolved plan `aabb` directly (not a `box`) — the
    // moving-anchor helper can relocate the same shape when a stair is being
    // placed or dragged.
    alignmentFootprint: (node, nodes) => {
      const aabb = stairFootprintAABB(node as StairNodeType, nodes)
      return aabb ? { shape: 'aabb', ...aabb } : null
    },
    deletable: true,
  },
  rendersChildren: false,
  renderer: {
    kind: 'parametric',
    module: () => import('./renderer'),
  },
  system: {
    module: () => import('./system'),
    priority: 3,
  },
  // Stage C — stair is the parent; it walks its `stair-segment` children
  // via `ctx.children` and emits the whole stack as one registry entry.
  // Each flight's transform depends on every prior sibling's
  // `length` / `height` / `attachmentSide`, so individual segments can't
  // compute their own polygon in isolation. See
  // `nodes/src/stair/floorplan.ts` for the emitter.
  floorplan: buildStairFloorplan,
  // A stair that climbs to an upper floor shows on that floor's plan too.
  floorplanLinkedLevelIds: (node) =>
    node.toLevelId && node.toLevelId !== node.parentId ? [node.toLevelId as AnyNodeId] : [],
  presentation: {
    label: 'Stair',
    description:
      'A stair composed of one or more flights with configurable treads, risers, railings.',
    icon: { kind: 'url', src: '/icons/stairs.webp' },
    ask: STAIR_ASK,
    paletteSection: 'structure',
    paletteOrder: 110,
  },
  mcp: {
    description: 'A multi-flight stair with segmented geometry.',
  },
}
