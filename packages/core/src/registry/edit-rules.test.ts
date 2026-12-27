import { afterEach, beforeEach, expect, test } from 'bun:test'
import { settleSceneEdit } from '../document/operation-graph'
import { ColumnNode, LevelNode } from '../schema'
import type { AnyNode } from '../schema/types'
import { subscribeSceneCommits } from '../store/history-control'
import useScene from '../store/use-scene'
import { type EditRule, registerEditRule } from './edit-rules'

/** The second column stands a metre past the first; past 10 m, a third is wanted as well. */
const beside: EditRule = {
  id: 'test:beside',
  settle({ before, after, changed }) {
    const [was, is] = [before.column_a, after.column_a] as ColumnNode[]
    if (![...changed].includes('column_a') || !was || !is || was.position === is.position)
      return null
    const position = [is.position[0] + 1, 0, 0]
    return {
      update: [{ id: 'column_b', data: { position } }],
      ...(is.position[0] > 10 && !after.column_c
        ? { create: [{ node: column('column_c', 20) as AnyNode, parentId: 'level_1' }] }
        : {}),
    }
  },
}
const column = (id: string, x: number) =>
  ColumnNode.parse({ id, parentId: 'level_1', position: [x, 0, 0] })
const at = (nodes: object, id: string) =>
  (nodes as Record<string, ColumnNode | undefined>)[id]?.position[0]
const nodes = () => useScene.getState().nodes
const move = (x: number) =>
  useScene.getState().updateNode('column_a' as never, { position: [x, 0, 0] } as never)

let unregister = () => {}
let commits = 0
let stop = () => {}
beforeEach(() => {
  const level = LevelNode.parse({ id: 'level_1', children: ['column_a', 'column_b'] })
  useScene
    .getState()
    .setScene(
      { level_1: level, column_a: column('column_a', 0), column_b: column('column_b', 1) } as never,
      ['level_1'] as never,
    )
  useScene.temporal.getState().clear()
  unregister = registerEditRule(beside)
  commits = 0
  stop = subscribeSceneCommits(() => {
    commits++
  })
})
afterEach(() => {
  stop()
  unregister()
})

test('what an edit brings along is in its commit and its undo', () => {
  move(4)
  expect([at(nodes(), 'column_a'), at(nodes(), 'column_b'), commits]).toEqual([4, 5, 1])
  useScene.temporal.getState().undo()
  expect([at(nodes(), 'column_a'), at(nodes(), 'column_b')]).toEqual([0, 1])
  useScene.temporal.getState().redo()
  expect([at(nodes(), 'column_a'), at(nodes(), 'column_b')]).toEqual([4, 5])
  expect(useScene.temporal.getState().pastStates).toHaveLength(1)
})

test('nodes it makes come and go with the edit', () => {
  move(12)
  expect(at(nodes(), 'column_c')).toBe(20)
  expect((nodes()['level_1' as never] as LevelNode).children).toContain('column_c' as never)
  expect(commits).toBe(1)
  useScene.temporal.getState().undo()
  expect(at(nodes(), 'column_c')).toBeUndefined()
})

test('a change received from elsewhere is applied as it came', () => {
  useScene.transaction(() => move(4), { origin: 'host', history: 'ignore' })
  expect([at(nodes(), 'column_a'), at(nodes(), 'column_b')]).toEqual([4, 1])
})

test('a writer with nodes and no document gets the same, whole or in parts', () => {
  const settle = (x: number, editRules?: boolean | 'partial') => {
    const before = structuredClone(nodes()) as Record<string, AnyNode>
    const after = { ...before, column_a: column('column_a', x) as AnyNode }
    return settleSceneEdit(before, after, ['column_a'], undefined, undefined, { editRules })
  }
  const whole = settle(12)
  expect([at(whole.nodes, 'column_b'), at(whole.nodes, 'column_c')]).toEqual([13, 20])
  expect((whole.nodes.level_1 as LevelNode).children).toContain('column_c' as never)
  expect([...whole.changed]).toContain('column_c')
  expect(at(settle(4, 'partial').nodes, 'column_b')).toBe(5)
  // A part cannot make nodes: all of what the rule wants is left for the whole.
  const part = settle(12, 'partial')
  expect([at(part.nodes, 'column_b'), at(part.nodes, 'column_c')]).toEqual([1, undefined])
  expect(at(settle(4, false).nodes, 'column_b')).toBe(1)
})

test('the same rule registered again replaces the first', () => {
  const runs: string[] = []
  const saying = (name: string): EditRule => ({
    ...beside,
    settle() {
      runs.push(name)
      return null
    },
  })
  unregister()
  registerEditRule(saying('first'))
  unregister = registerEditRule(saying('second'))
  move(4)
  expect(runs).toEqual(['second'])
})
