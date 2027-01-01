import { afterEach, beforeEach, expect, test } from 'bun:test'
import { type AnyNodeDefinition, nodeRegistry, sceneRegistry } from '@pascal-app/core'
import { Object3D } from 'three'
import { openingIds } from './opening-nodes'

const gate = { id: 'gate_1', type: 'plugin:gate' }
const post = { id: 'post_1', type: 'plugin:post' }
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
