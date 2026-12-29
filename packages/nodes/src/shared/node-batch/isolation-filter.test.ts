/** Exact isolation against the slices of a batch: what a filter may show, hide and never bring back. */
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { type AnyNodeId, LevelNode, nodeRegistry, sceneRegistry, useScene } from '@pascal-app/core'
import { applyIsolation, clearIsolation, refreshIsolation, SCENE_LAYER } from '@pascal-app/viewer'
import { BoxGeometry, Group, InstancedMesh, Mesh, MeshBasicMaterial } from 'three'
import { itemBatchable } from './batchable'
import { collectBatchCandidate } from './candidates'
import { NodeBatchStore } from './store'

let restoreRegistry: () => void
let store: NodeBatchStore

beforeEach(() => {
  restoreRegistry = nodeRegistry._snapshot()
  nodeRegistry._register({
    kind: 'item',
    schemaVersion: 1,
    capabilities: { batchable: itemBatchable },
  } as never)
  sceneRegistry.clear()
})

afterEach(() => {
  clearIsolation()
  store.disposeAll()
  sceneRegistry.clear()
  useScene.setState({ nodes: {}, dirtyNodes: new Set(), rootNodeIds: [] } as never)
  restoreRegistry()
})

/** `count` items on one floor. A dense shape is drawn as instances, a plain one is merged. */
function floor(count: number, dense: boolean) {
  const root = new Group()
  const detail = dense ? 12 : 1
  const shape = new BoxGeometry(1, 1, 1, detail, detail, detail)
  const material = new MeshBasicMaterial()
  const level = LevelNode.parse({ id: 'level_filter' })
  sceneRegistry.nodes.set(level.id, root)
  const ids = Array.from({ length: count }, (_, i) => `item_${i}` as AnyNodeId)
  const items = ids.map((id) => {
    const mesh = new Mesh(shape, material)
    mesh.userData.itemModelSettled = true
    root.add(mesh)
    sceneRegistry.nodes.set(id, mesh)
    return [id, { id, type: 'item', parentId: level.id, visible: true, children: [] }]
  })
  useScene.setState({
    nodes: { [level.id]: level, ...Object.fromEntries(items) },
  } as never)
  store = new NodeBatchStore(() => root)
  const drawable = () => {
    const [batch, ...others] = root.children.filter((child) => child.userData.nodeBatch)
    expect(others).toHaveLength(0)
    expect(batch instanceof InstancedMesh).toBe(dense)
    return batch as Mesh
  }
  return {
    ids,
    root,
    drawable,
    candidates: ids.map((id) => collectBatchCandidate(id)!),
    /** The members a draw shows. A slice that shows without being a member would only be counted. */
    shown: () => {
      const { templateNodeIds, visibleSlices } = drawable().userData
      expect(visibleSlices).toBe(templateNodeIds.length)
      return [...templateNodeIds].sort()
    },
  }
}

test.each([false, true])(
  'a source released under a filter is never drawn by its batch again (instanced: %s)',
  (dense) => {
    const { ids, candidates, shown } = floor(4, dense)
    store.join(candidates, 2)
    applyIsolation([ids[0]!], true)
    expect(shown()).toEqual(['item_0'])
    store.release('item_0')
    store.release('item_1')
    expect(shown()).toEqual([])
    applyIsolation([ids[1]!, ids[2]!], true)
    expect(shown()).toEqual(['item_2'])
    clearIsolation()
    expect(shown()).toEqual(['item_2', 'item_3'])
    store.flushReleases()
    applyIsolation([ids[0]!, ids[3]!], true)
    expect(shown()).toEqual(['item_3'])
  },
)

test.each([false, true])(
  'a filter set while a wave is packed decides what the wave shows (instanced: %s)',
  (dense) => {
    const { ids, candidates, shown } = floor(4, dense)
    const steps = store.joinSteps(candidates, 2, { keep: (id) => id !== 'item_3', paced: true })
    let step = steps.next()
    expect(step.done).toBe(false)
    applyIsolation([ids[2]!, ids[3]!], true)
    while (!step.done) step = steps.next()
    expect(step.value).toHaveLength(3)
    expect(shown()).toEqual(['item_2'])
    clearIsolation()
    expect(shown()).toEqual(['item_0', 'item_1', 'item_2'])
  },
)

test('instances that outgrow their draw are still filtered on the draw that replaces it', () => {
  const { ids, root, candidates, drawable, shown } = floor(34, true)
  store.join(candidates.slice(0, 32), 2)
  const first = drawable()
  applyIsolation([ids[33]!], true)
  refreshIsolation(root)()
  expect(shown()).toEqual([])
  store.join(candidates.slice(32), 2)
  const grown = drawable()
  expect(grown).not.toBe(first)
  refreshIsolation(root)()
  // The filter works per instance: hiding the draw itself would take its shown members too.
  expect(grown.layers.isEnabled(SCENE_LAYER)).toBe(true)
  expect(shown()).toEqual(['item_33'])
  applyIsolation([ids[1]!], true)
  expect(shown()).toEqual(['item_1'])
  clearIsolation()
  expect(shown()).toHaveLength(34)
})
