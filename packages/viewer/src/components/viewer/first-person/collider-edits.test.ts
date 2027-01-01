import { afterEach, beforeEach, expect, test } from 'bun:test'
import { type AnyNode, type AnyNodeDefinition, nodeRegistry, sceneRegistry } from '@pascal-app/core'
import { Object3D } from 'three'
import { openingIds } from '../../../lib/opening-nodes'
import { ColliderEdits } from './collider-edits'

type Nodes = ConstructorParameters<typeof ColliderEdits>[0]
const gate = { id: 'gate_1', type: 'plugin:gate', parentId: null, swingAngle: 0, width: 1 }
const post = { id: 'post_1', type: 'plugin:post', parentId: null, swingAngle: 0 }
const scene = (...nodes: object[]) =>
  Object.fromEntries((nodes as AnyNode[]).map((node) => [node.id, node])) as Nodes
const mount = ({ id, type }: { id: string; type: string }) => {
  sceneRegistry.nodes.set(id, new Object3D())
  sceneRegistry.byType[type] ??= new Set()
  sceneRegistry.byType[type].add(id)
}

let restore = () => {}
beforeEach(() => {
  restore = nodeRegistry._snapshot()
  for (const [kind, viewer] of [
    ['plugin:gate', { opens: true }],
    // In the family of the doors, as a skylight is, but nobody opens it on a walk.
    ['plugin:post', { family: 'openings' }],
  ] as const)
    nodeRegistry._register({
      kind,
      schemaVersion: 1,
      capabilities: {},
      extensions: { 'pascal:viewer': viewer },
    } as unknown as AnyNodeDefinition)
  mount(gate)
  mount(post)
})
afterEach(() => {
  sceneRegistry.clear()
  restore()
})

test('the openings are those of every kind that says it opens', () => {
  expect([...openingIds]).toEqual(['gate_1'])
})

test('swinging one reads the openings again and leaves the house, and any other edit reads both', () => {
  const edits = new ColliderEdits(scene(gate, post))
  expect(edits.look(scene(gate, post))).toEqual({ house: false, openings: false })
  const open = { ...gate, swingAngle: 1 }
  expect(edits.look(scene(open, post))).toEqual({ house: false, openings: true })
  const wide = { ...open, width: 2 }
  expect(edits.look(scene(wide, post))).toEqual({ house: true, openings: true })
  expect(edits.look(scene(wide, { ...post, swingAngle: 1 }))).toEqual({
    house: true,
    openings: false,
  })
})
