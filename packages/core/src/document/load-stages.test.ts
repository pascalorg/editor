import { expect, test } from 'bun:test'
import type { SceneSnapshot } from '../store/history-control'
import { sceneLoadStages } from './load-stages'

function levels(main: number, upper: number) {
  const nodes: Record<string, unknown> = {}
  for (const [level, count] of [main, upper].entries()) {
    const id = `level_${level}`
    const children = Array.from({ length: count }, (_, i) => `item_${level}_${i}`)
    nodes[id] = { id, level, type: 'level', children }
    for (const child of children) nodes[child] = { id: child, type: 'item', parentId: id }
  }
  return { nodes, rootNodeIds: ['level_0', 'level_1'], collections: {} } as unknown as SceneSnapshot
}

test('a large dominant storey and small remainder publish only the complete document', () => {
  const graph = levels(4100, 2000)
  const stages = sceneLoadStages(graph)
  expect(stages).toHaveLength(1)
  expect(stages[0]).toBe(graph)
  expect(sceneLoadStages(graph, 'level_1')).toHaveLength(2)
})

test('retain a useful preview for balanced storeys and a large remaining load', () => {
  for (const graph of [levels(3000, 3000), levels(10000, 4000)]) {
    const stages = sceneLoadStages(graph)
    expect(stages).toHaveLength(2)
    expect(Object.hasOwn(stages[0]!.nodes, 'item_1_0')).toBe(false)
    expect(stages[1]).toBe(graph)
  }
})
