import { expect, spyOn, test } from 'bun:test'
import {
  SpatialGridManager,
  snapshotSpatialGridSource,
} from '../hooks/spatial-grid/spatial-grid-manager'
import { normalizeSceneSteps } from '../ingress/normalize-scene'
import { nodeRegistry, registerNode } from '../registry'
import { queryNodes } from '../runtime/node-queries'
import { ItemNode } from '../schema'
import { mixedStoreys } from './__fixtures__/mixed-storeys'
import { DocumentIndexes } from './indexes'
import { loadSceneProgressively } from './progressive-load'
import { SceneDocument } from './scene-document'

for (const levels of [30, 50]) {
  test(`mixed ${levels} storeys stream closed groups and index each arrival once`, async () => {
    const input = mixedStoreys(levels)
    const size = levels * 1042 + 2
    let sourceScans = 0,
      sourceReads = 0
    const monitored = new Proxy(input.nodes, {
      ownKeys(target) {
        sourceScans++
        return Reflect.ownKeys(target)
      },
      get(target, key) {
        if (Object.hasOwn(target, key)) sourceReads++
        return Reflect.get(target, key)
      },
    })
    const steps = normalizeSceneSteps({ ...input, nodes: monitored })
    let yields = 0
    while (!steps.next().done) yields++
    // Sparse records need defaults. Retaining the original identities must stay linear.
    expect(sourceScans).toBeLessThanOrEqual(2)
    expect(sourceReads).toBeLessThanOrEqual(3 * size)
    const document = new SceneDocument()
    const restore = nodeRegistry._snapshot()
    let footprints = 0
    nodeRegistry._reset()
    registerNode({
      kind: 'item',
      schemaVersion: 1,
      schema: ItemNode,
      category: 'furnishing',
      defaults: () => ({}) as never,
      capabilities: {
        floorPlaced: {
          collides: true,
          footprint: (node) => {
            footprints++
            return {
              dimensions: (node as ItemNode).asset.dimensions,
              rotation: (node as ItemNode).rotation,
            }
          },
        },
      },
    })
    const updates = spyOn(DocumentIndexes.prototype, 'node')
    let batches = 0,
      first = 0,
      largest = 0,
      touched = 0,
      pauses = 0,
      creates = 0,
      parents = 0
    const stop = document.subscribe((commit) => {
      creates += commit.patch.nodeCreates.length
      parents += commit.patch.nodeUpdates.length
    })
    const required = new Set<string>()
    try {
      await loadSceneProgressively(document, input, {
        createWorker: () => {
          throw new Error('force fallback')
        },
        yieldTask: async () => {
          pauses++
        },
        onStage: (final, ids) => {
          batches++
          if (batches === 1) first = document.nodeCount
          else largest = Math.max(largest, ids.size)
          touched += ids.size
          const nodes = document.retainedView().nodes
          for (const id of ids) {
            const node = nodes[id]!
            if (node.parentId && !nodes[node.parentId]) required.add(node.parentId)
            if ('children' in node)
              for (const child of node.children ?? []) if (!nodes[child]) required.add(child)
            if (
              'supportSlabId' in node &&
              node.supportSlabId &&
              node.supportSlabId !== 'ground' &&
              !nodes[node.supportSlabId]
            )
              required.add(node.supportSlabId)
          }
          expect(document.isPartialLoad).toBe(!final)
        },
      })
      const nodes = document.retainedView().nodes
      expect(queryNodes(nodes, { parentId: 'level_2', type: 'wall' })).toHaveLength(124)
      const grid = new SpatialGridManager(
        0.5,
        snapshotSpatialGridSource(() => nodes),
      )
      const chair = queryNodes<ItemNode>(nodes, { type: 'item', parentId: 'level_2' })[0]!
      for (let i = 0; i < 10; i++)
        expect(
          grid.canPlaceOnFloor('level_2', chair.position, [1, 1, 1], [0, 0, 0]).conflictIds,
        ).toContain(chair.id)
      expect(footprints).toBe(queryNodes(nodes, { type: 'item', parentId: 'level_2' }).length)
      expect(document.diagnostics.nodeEnumerations).toBe(0)
      expect(document.nodeCount).toBe(size)
      expect(required.size).toBe(0)
      expect(first).toBeLessThan(1500)
      expect(first).toBeGreaterThan(1042)
      // The packet size, the parents whose child lists grew with it, and one storey's floors.
      expect(largest).toBeLessThanOrEqual(2048 + 64)
      expect(batches).toBeGreaterThan(size / 2048)
      expect(batches).toBeLessThan(levels)
      expect(parents).toBeLessThanOrEqual(3 * (levels - 1))
      expect(touched).toBeLessThanOrEqual(size + 3 * (levels - 1))
      expect(creates).toBe(size)
      expect(updates.mock.calls.length).toBe(touched)
      expect(pauses).toBeGreaterThan(batches)
      expect(yields).toBeGreaterThan(size)
      expect(document.history.canUndo()).toBe(false)
      console.info('Mixed storeys', {
        size,
        sourceScans,
        sourceReads,
        yields,
        batches,
        first,
        largest,
        touched,
        creates,
        parents,
        pauses,
        footprints,
        indexUpdates: updates.mock.calls.length,
      })
    } finally {
      restore()
      stop()
      updates.mockRestore()
    }
  })
}

for (const count of [30, 50]) {
  test(`load worker streams the complete mixed ${count}-storey graph`, async () => {
    const document = new SceneDocument()
    let timers = 0
    let packets = 0,
      batches = 0,
      largest = 0,
      first = 0
    await loadSceneProgressively(document, mixedStoreys(count), {
      createWorker: () => {
        const worker = new Worker(new URL('./load.worker.ts', import.meta.url), {
          preload: import.meta.resolve('./__fixtures__/observe-load-timers.ts'),
        })
        worker.addEventListener('message', ({ data }) => {
          if (data.kind === 'publish') packets++
          if (data.kind === 'timer') timers++
        })
        return worker
      },
      yieldTask: async () => {},
      onStage: (_, ids) => {
        if (batches++) largest = Math.max(largest, ids.size)
        else first = document.nodeCount
      },
    })
    expect(batches).toBeGreaterThan(document.nodeCount / 2048)
    expect(batches).toBeLessThan(count)
    expect(packets).toBe(batches)
    expect(timers).toBe(0)
    expect(first).toBeLessThan(1500)
    // The packet size, the parents whose child lists grew with it, and one storey's floors.
    expect(largest).toBeLessThanOrEqual(2048 + 64)
    expect(document.nodeCount).toBe(count * 1042 + 2)
    expect(document.byKind('item')).toHaveLength(count * 596)
    console.info('Worker storeys', { count, first, largest, packets, batches })
  }, 120_000)
}
