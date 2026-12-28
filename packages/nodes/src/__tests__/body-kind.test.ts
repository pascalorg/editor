import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  BaseNode,
  loadPlugin,
  nodeRegistry,
  nodeType,
  objectId,
  type Plugin,
  type SlabNode,
  useScene,
  WallNode,
} from '@pascal-app/core'
import { getLevelSummary, getWalls } from '@pascal-app/core/agent-operations'
import { useEditor } from '@pascal-app/editor'
import { z } from 'zod'
import { joinedEndSnapper } from '../../../editor/src/lib/joined-end-snap'
import { storey } from './drawn-views'
import { detectRooms } from './edit-checker'
import { installEditorScene, level } from './editor-scene'

// A line of a plugin whose body closes a room is joined, floored and listed as a wall is.

const point = z.tuple([z.number(), z.number()])
const Screen = BaseNode.extend({
  id: objectId('test:screen'),
  type: nodeType('test:screen'),
  start: point,
  end: point,
  thickness: z.number().default(0.2),
  height: z.number().default(2.4),
})
const screens = {
  id: 'test:screens',
  apiVersion: 1,
  kinds: {
    'test:screen': {
      bimClass: 'wall',
      boundsRooms: 'body',
      place: { points: ['start', 'end'] },
    },
  },
  nodes: [
    {
      kind: 'test:screen',
      schemaVersion: 1,
      schema: Screen,
      pointSnap: { own: {}, others: false },
      capabilities: { deletable: true },
    },
  ],
} as unknown as Plugin

installEditorScene()
let restore: () => void
let stop: () => void
beforeEach(async () => {
  restore = nodeRegistry._snapshot()
  await loadPlugin(screens)
  const corners = [
    [0, 0],
    [4, 0],
    [4, 4],
    [0, 4],
  ]
  const lines = corners.map((start, index) => {
    const line = { parentId: level.id, start, end: corners[(index + 1) % 4], thickness: 0.2 }
    return index
      ? WallNode.parse({ ...line, id: `wall_${index}` })
      : Screen.parse({ ...line, id: 'test:screen_a' })
  })
  storey([], '2d')
  stop = detectRooms()
  useScene.getState().applyNodeChanges({
    create: lines.map((node) => ({ node: node as never, parentId: level.id as AnyNodeId })),
  })
})
afterEach(() => {
  stop()
  restore()
})
const nodes = () => useScene.getState().nodes as Record<string, AnyNode>

test('the floor reaches its far face', () => {
  const slab = Object.values(nodes()).find((node): node is SlabNode => node.type === 'slab')!
  expect(Math.min(...slab.polygon.map(([, z]) => z))).toBeCloseTo(-0.1)
})

test('the end of a wall meets its corner, not its face', () => {
  useEditor.getState().setSnappingMode('wall', 'lines')
  const snap = joinedEndSnapper('wall', level.id)
  expect(snap({ raw: [0.06, -0.12], points: [], alt: false, directed: false })).toMatchObject({
    point: [0, 0],
  })
})

test('an agent finds it with the walls', () => {
  const summary = getLevelSummary(nodes(), { levelId: level.id }, {} as never).result as {
    counts: { walls: number }
    walls: { id: string }[]
    other: { id: string }[]
  }
  expect(summary.walls).toContainEqual({
    id: 'test:screen_a',
    name: undefined,
    kind: 'test:screen',
    class: 'wall',
    start: [0, 0],
    end: [4, 0],
    length: 4,
    height: 2.4,
    thickness: 0.2,
    openings: [],
  } as never)
  expect(summary.walls).toHaveLength(4)
  expect(summary.counts.walls).toBe(4)
  expect(summary.other.map(({ id }) => id)).not.toContain('test:screen_a')
  const walls = getWalls(nodes(), { levelId: level.id }, {} as never).result
  expect((walls as typeof summary).walls).toEqual(summary.walls)
})
