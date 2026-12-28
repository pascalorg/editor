import { afterEach, beforeEach, expect, test } from 'bun:test'
import { DoorNode, LevelNode } from '../schema'
import type { AnyNode, AnyNodeId } from '../schema/types'
import {
  capabilityOf,
  isKindKnown,
  isNodeDuplicable,
  kindsWith,
  loadPlugin,
  nodeRegistry,
} from './registry'
import { roomBoundaryKinds } from './room-boundaries'
import type { Plugin } from './types'
import { validateElementRelations, validateParsedElementRelations } from './validate-relations'

const glazed = {
  id: 'test:glazed',
  apiVersion: 1,
  kinds: {
    'test:pane': {
      boundsRooms: 'body',
      duplicable: false,
      surfaceHost: {
        opening: { features: () => ['a'] },
        evaluate: (_node, _face, u, v) => ({
          position: [u, v, 0],
          axes: [
            [1, 0, 0],
            [0, 0, 1],
            [0, -1, 0],
          ],
        }),
      },
    },
  },
} satisfies Plugin

let restore: () => void
beforeEach(() => {
  restore = nodeRegistry._snapshot()
  nodeRegistry._reset()
})
afterEach(() => restore())

const pane = { id: 'test:pane_1', type: 'test:pane', parentId: 'level_1' } as unknown as AnyNode
const level = LevelNode.parse({ id: 'level_1', children: [pane.id] })
const door = DoorNode.parse({
  id: 'door_1',
  parentId: pane.id,
  containedIn: level.id,
  hostedBy: { hostId: pane.id, surfaceId: 'a', cutMode: 'through' },
})
const nodes: Record<string, AnyNode> = { [level.id]: level, [pane.id]: pane, [door.id]: door }
const get = (id: AnyNodeId) => nodes[id]

test('what a kind can do is known without its definition, and joins it once that loads', async () => {
  expect(isKindKnown(pane)).toBe(false)
  await loadPlugin(glazed)
  expect(isKindKnown(pane)).toBe(true)
  expect(nodeRegistry.has('test:pane')).toBe(false)
  expect(capabilityOf(pane, 'boundsRooms')).toBe('body')
  expect(kindsWith('boundsRooms', () => true)).toContain('test:pane')
  expect(isNodeDuplicable(pane)).toBe(false)

  await loadPlugin({
    ...glazed,
    nodes: [
      { kind: 'test:pane', schemaVersion: 1, schema: LevelNode, capabilities: { deletable: true } },
    ],
  } as unknown as Plugin)
  expect(nodeRegistry.get('test:pane')?.capabilities).toMatchObject({
    boundsRooms: 'body',
    deletable: true,
  })
})

test('the kinds that bound rooms are gathered once, and again when a plugin brings one', async () => {
  const built = roomBoundaryKinds()
  expect(roomBoundaryKinds()).toBe(built)
  await loadPlugin(glazed)
  expect(roomBoundaryKinds()).toEqual([...built, 'test:pane'])
  expect(roomBoundaryKinds('body')).toContain('test:pane')
  expect(roomBoundaryKinds('line')).not.toContain('test:pane')
})

test('a plugin cannot say what a built-in kind can do', async () => {
  const taken = { ...glazed, kinds: { wall: { duplicable: false } } } as Plugin
  await expect(loadPlugin(taken)).rejects.toThrow('duplicate node kind')
})

test('a door goes on a plugin face where the face is known', async () => {
  await loadPlugin(glazed)
  expect(() => validateElementRelations(door, get)).not.toThrow()
})

test('without its plugin a face takes nothing new, and what it holds stays', () => {
  expect(() => validateElementRelations(door, get)).toThrow('Unknown element surface')
  expect(() => validateElementRelations(door, get, undefined, door)).not.toThrow()
  expect(() => validateParsedElementRelations(door, get, undefined, true)).not.toThrow()
  const wider = { ...door, width: 1.2 } as AnyNode
  expect(() => validateElementRelations(wider, get, undefined, door)).not.toThrow()
  const moved = { ...door, position: [2, 1, 0] } as AnyNode
  expect(() => validateElementRelations(moved, get, undefined, door)).toThrow()
})
