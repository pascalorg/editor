import { describe, expect, test } from 'bun:test'
import { z } from 'zod'
import { nodeRegistry, registerNode, roomBoundaryMode } from '../registry'
import { indexedNodeRecord } from '../runtime/node-queries'
import { BaseNode, LevelNode, SeparatorNode, WallNode, ZoneNode } from '../schema'
import { reconcileStructureWithStableIds } from '../utils/structure-id'
import { extractRooms } from './room-graph'
import { createRoomTopologyIndex, detectSpacesForLevel } from './space-detection'

describe('roomBoundaryMode and capabilities.boundsRooms', () => {
  test('wall resolves to body, separator resolves to line, and custom kinds declaring boundsRooms participate in room extraction', () => {
    const wall = WallNode.parse({ id: 'wall_1', start: [0, 0], end: [4, 0] })
    const sep = SeparatorNode.parse({ id: 'separator_1', start: [4, 0], end: [4, 4] })
    expect(roomBoundaryMode(wall)).toBe('body')
    expect(roomBoundaryMode(sep)).toBe('line')

    const restore = nodeRegistry._snapshot()
    try {
      const CustomDivider = BaseNode.extend({
        id: z.string(),
        type: z.literal('custom-divider'),
        start: z.tuple([z.number(), z.number()]),
        end: z.tuple([z.number(), z.number()]),
      })
      const definition = {
        kind: 'custom-divider',
        schemaVersion: 1,
        schema: CustomDivider,
        category: 'structure',
        defaults: () => ({}),
        capabilities: { boundsRooms: 'line' },
        presentation: { label: 'Divider', icon: { kind: 'url', src: '' } },
      }
      registerNode(definition as never)
      registerNode({
        ...definition,
        kind: 'partition',
        schema: CustomDivider.extend({ type: z.literal('partition') }),
        capabilities: { boundsRooms: 'body' },
      } as never)

      const customDivider = {
        object: 'node' as const,
        id: 'custom_1',
        type: 'custom-divider',
        parentId: 'level_0',
        visible: true,
        metadata: {},
        start: [0, 4] as [number, number],
        end: [0, 0] as [number, number],
      }
      expect(roomBoundaryMode(customDivider as never)).toBe('line')

      // 3 walls + 1 custom `boundsRooms: 'line'` divider enclose a 4x4 room
      const boundaries = [
        WallNode.parse({ id: 'wall_a', parentId: 'level_0', start: [0, 0], end: [4, 0] }),
        WallNode.parse({ id: 'wall_b', parentId: 'level_0', start: [4, 0], end: [4, 4] }),
        WallNode.parse({ id: 'wall_c', parentId: 'level_0', start: [4, 4], end: [0, 4] }),
        customDivider,
      ]
      const rooms = extractRooms(boundaries as never)
      expect(rooms.length).toBe(1)
      expect(rooms[0]?.spans.find((span) => span.boundaryId === customDivider.id)).toMatchObject({
        kind: customDivider.type,
        mode: 'line',
      })
      const detected = detectSpacesForLevel('level_0', boundaries as never)
      expect(detected.rooms.length).toBe(1)
      expect(detected.spaces.length).toBe(1)
      const level = LevelNode.parse({ id: 'level_0', children: boundaries.map((n) => n.id) })
      const nodes = Object.fromEntries([level, ...boundaries].map((n) => [n.id, n]))
      const index = createRoomTopologyIndex()
      index.rebuild(
        indexedNodeRecord(
          (id) => nodes[id],
          (kind) => Object.values(nodes).filter((n) => n.type === kind),
          () => {
            throw Error('full scene scan')
          },
        ),
      )
      expect(index.getLevelTopology(level.id)?.rooms).toHaveLength(1)
      const built = reconcileStructureWithStableIds({ nodes }).nodes
      const zone = Object.values(built).find((n) => n.type === 'zone')
      expect(zone?.boundarySeparatorIds).toEqual([customDivider.id])
      const solid = {
        ...nodes,
        [customDivider.id]: { ...customDivider, type: 'partition', thickness: 0.2 },
      }
      const builtSolid = reconcileStructureWithStableIds({ nodes: solid }).nodes
      const enclosed = Object.values(builtSolid).find((n) => n.type === 'zone')
      expect(enclosed?.boundaryWallIds).toContain(customDivider.id)
      expect(ZoneNode.parse(enclosed)).toEqual(enclosed!)
      expect(
        index.rebuildLevel(level.id, {
          ...nodes,
          [customDivider.id]: { ...customDivider, end: [1, 1] },
        }).rooms,
      ).toHaveLength(0)
    } finally {
      restore()
    }
  })
})
