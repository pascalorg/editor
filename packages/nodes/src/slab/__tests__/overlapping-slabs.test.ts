import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  LevelNode,
  SceneDocument,
  SlabNode,
  useScene,
} from '@pascal-app/core'
import { type Group, Mesh, Raycaster, Vector3 } from 'three'
import { createSlabDependencyTracker } from '../dependency-tracker'
import { buildSlabGeometry } from '../geometry'
import { resolveSlabGeometryContext } from '../plain-geometry'

const initial = useScene.getState()
afterAll(() => useScene.setState(initial, true))

const slab = (id: string, x0: number, x1: number, extra: Record<string, unknown> = {}) =>
  SlabNode.parse({
    id: `slab_${id}`,
    parentId: 'level_a',
    polygon: [
      [x0, 0],
      [x1, 0],
      [x1, 4],
      [x0, 4],
    ],
    ...extra,
  })

const open = (...slabs: SlabNode[]) => {
  const level = LevelNode.parse({ id: 'level_a', children: slabs.map(({ id }) => id) })
  useScene
    .getState()
    .setScene(Object.fromEntries([level, ...slabs].map((n) => [n.id, n])), ['level_a' as AnyNodeId])
}
const nodes = () => useScene.getState().nodes as Record<string, AnyNode>

/** Which slabs show a face to someone looking down (or up) at this place. */
const shown = (x: number, up = false) =>
  Object.values(nodes())
    .filter((node): node is SlabNode => node.type === 'slab')
    .filter((node) => {
      const group: Group = buildSlabGeometry(node, resolveSlabGeometryContext(node, nodes()))
      group.updateMatrixWorld(true)
      const ray = new Raycaster(new Vector3(x, up ? -5 : 5, 2.1), new Vector3(0, up ? 1 : -1, 0))
      const hits = ray.intersectObject(group, true)
      group.traverse((child) => child instanceof Mesh && child.geometry.dispose())
      return hits.some((hit) => Math.abs(hit.point.y - node.elevation) < 1e-6)
    })
    .map(({ id }) => id.slice(5))

describe('two slabs drawn over each other at one height', () => {
  beforeEach(() => open(slab('first', 0, 5), slab('later', 3, 8)))

  test('the later one shows where they overlap, each its own elsewhere, and nothing is stored', () => {
    const before = JSON.stringify(nodes())
    expect([1, 4, 7].map((x) => shown(x))).toEqual([['first'], ['later'], ['later']])
    expect(JSON.stringify(nodes())).toBe(before)
  })

  test('deleting the later one brings the other’s top back, and undo covers it again', () => {
    useScene.getState().deleteNode('slab_later' as AnyNodeId)
    expect(shown(4)).toEqual(['first'])
    useScene.temporal.getState().undo()
    expect(shown(4)).toEqual(['later'])
  })

  test('a later one that is hidden, at another height or cut open covers nothing', () => {
    for (const data of [{ visible: false }, { elevation: 0.3 }, { recessed: true }]) {
      open(slab('first', 0, 5), slab('later', 3, 8, data))
      expect(shown(4)).toContain('first')
    }
    const hole = [
      [3.5, 1],
      [4.5, 1],
      [4.5, 3],
      [3.5, 3],
    ]
    open(slab('first', 0, 5), slab('later', 3, 8, { holes: [hole] }))
    expect(shown(4)).toEqual(['first'])
  })

  test('a thin floor finish that rests on a base slab shows, whichever of them came later', () => {
    const finish = slab('finish', 0, 5, { elevation: 0.005, thickness: 0.005 })
    const base = slab('base', 0, 8, { elevation: 0, thickness: 0.1 })
    for (const order of [
      [finish, base],
      [base, finish],
    ]) {
      open(...order)
      expect(shown(2)[0]).toBe('finish')
      expect(shown(7)).toEqual(['base'])
    }
  })

  test('two solid slabs a few millimetres apart: the later one still shows', () => {
    open(slab('first', 0, 5, { elevation: 0.055 }), slab('later', 3, 8))
    expect(shown(4)).toEqual(['later'])
  })

  test('of three the last shows', () => {
    open(slab('first', 0, 5), slab('second', 1, 6), slab('third', 2, 7))
    expect([0.5, 1.5, 4].map((x) => shown(x))).toEqual([['first'], ['second'], ['third']])
  })
})

test('the covered slab is drawn again when the later one changes, and only then', () => {
  const doc = new SceneDocument()
  const level = LevelNode.parse({ id: 'level_a' })
  doc.transact({ origin: 'host', history: 'ignore' }, (tx) =>
    tx.createNodes(
      [level, slab('first', 0, 5), slab('later', 3, 8), slab('far', 20, 24)].map((node) => ({
        node: node as AnyNode,
      })),
    ),
  )
  const changed = createSlabDependencyTracker(doc.retainedView().nodes)
  const run = (write: (tx: Parameters<Parameters<typeof doc.transact>[1]>[0]) => void) => {
    const { commit } = doc.transact({ origin: 'local', history: 'record' }, write)
    return changed(doc.retainedView().nodes, commit!.changedIds).sort()
  }
  const edit = (id: string, data: Partial<SlabNode>) =>
    run((tx) => tx.updateNode(id as AnyNodeId, data as Partial<AnyNode>))
  expect(edit('slab_later', { elevation: 0.3 })).toEqual(['slab_first', 'slab_later'])
  expect(edit('slab_later', { elevation: 0.05 })).toEqual(['slab_first', 'slab_later'])
  expect(edit('slab_later', { visible: false })).toEqual(['slab_first'])
  expect(edit('slab_later', { visible: true })).toEqual(['slab_first'])
  expect(edit('slab_far', { thickness: 0.1 })).toEqual(['slab_far'])
  expect(run((tx) => tx.deleteNode('slab_later' as AnyNodeId))).toEqual(['slab_first'])
})
