import {
  type AnyNode,
  DormerNode as DormerNodeSchema,
  type DormerNode as DormerNodeType,
  storedPlacementFrame,
} from '@pascal-app/core'
import { FAMILY_VERSIONS } from '@pascal-app/core/scene-migrations'
import type { NodeRenderDefinition } from '../definition-contributions'
import { staticBatchable } from '../shared/node-batch/batchable'
import { buildDormerRoofCut } from './csg-geometry'
import { buildDormerFloorplan } from './floorplan'
import { DormerNode } from './schema'

export const dormerRenderDefinition: NodeRenderDefinition<typeof DormerNode> & { kind: 'dormer' } =
  {
    kind: 'dormer',
    extensions: { 'pascal:viewer': { family: 'roofs' } },
    schemaVersion: FAMILY_VERSIONS['dormer'],
    schema: DormerNode,
    frame: storedPlacementFrame,
    category: 'structure',
    surfaceRole: 'roof',
    defaults: () => {
      // Zod fills in id/type via their .default() factories; we strip
      // both so the returned shape is a partial template a consumer can
      // spread into createNode() with a fresh id.
      const stub = DormerNodeSchema.parse({})
      const { id: _id, type: _type, ...rest } = stub
      return rest
    },
    capabilities: {
      movable: { axes: ['x', 'z'], gridSnap: true },
      alignmentFootprint: (node) => {
        const n = node as DormerNodeType
        return { shape: 'box', dimensions: [n.width, 1, n.depth], rotation: [0, n.rotation, 0] }
      },
      exterior: true,
      selectable: { hitVolume: 'bbox' },
      // Dormers own their WindowNode children. Duplicate the complete subtree
      // so the copied dormer never aliases windows from the source dormer.
      duplicable: { subtree: true },
      deletable: true,
      // Mounts on a roof segment via `roofSegmentId`. Dirty marks
      // cascade to the host segment's parent roof so its merged shell
      // re-CSGs with the new cut. `buildCut` returns the segment-local
      // geometry the merge loop subtracts from shin / deck / wall.
      roofAccessory: {
        buildCut: (node: AnyNode, _hostSegment: AnyNode) =>
          buildDormerRoofCut(node as DormerNodeType),
      },
      batchable: staticBatchable,
    },
    relations: {
      hosts: ['window'],
      cascadeDelete: 'descendants',
    },
    rendersChildren: false,
    renderer: {
      kind: 'parametric',
      module: () => import('./renderer'),
    },
    floorplan: buildDormerFloorplan,
    presentation: {
      label: 'Dormer',
      description: 'House-shaped protrusion on a roof segment.',
      icon: { kind: 'url', src: '/icons/dormer.webp' },
      paletteSection: 'structure',
      paletteOrder: 125,
    },
    mcp: {
      description: 'A dormer on a roof segment. Its windows are hosted WindowNode children.',
    },
  }
