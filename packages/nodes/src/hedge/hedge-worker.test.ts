import { expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  HedgeNode,
  LevelNode,
  SiteNode,
  SlabNode,
} from '@pascal-app/core'
import { DocumentWorkerPool, SceneDocument } from '@pascal-app/core/document'
import { buildHedgeArrays, type HedgeArrays } from './hedge-arrays'

test('a hedge grown on its worker crosses back byte for byte, a drag included', async () => {
  const site = SiteNode.parse({
    id: 'site_worker',
    polygon: {
      type: 'polygon',
      points: [
        [-20, -20],
        [20, -20],
        [20, 20],
        [-20, 20],
      ],
    },
  })
  const building = BuildingNode.parse({ id: 'building_worker', parentId: site.id })
  const level = LevelNode.parse({ id: 'level_worker', parentId: building.id, height: 3 })
  const slab = SlabNode.parse({
    id: 'slab_worker',
    parentId: level.id,
    polygon: [
      [0, -2],
      [8, -2],
      [8, 2],
      [0, 2],
    ],
    elevation: 0.7,
  })
  const hedge = HedgeNode.parse({
    id: 'hedge_worker',
    parentId: site.id,
    species: 'beech',
    seed: 11,
    path: [
      [-3, 0],
      [9, 0.5],
    ],
  })
  const document = new SceneDocument()
  document.transact({ origin: 'local', history: 'record' }, (tx) =>
    tx.createNodes([site, building, level, slab, hedge].map((node) => ({ node }))),
  )
  const pool = new DocumentWorkerPool<unknown, HedgeArrays>(
    document,
    () => new Worker(new URL('./hedge.worker.ts', import.meta.url), { type: 'module' }),
    1,
  )
  try {
    for (let i = 0; i < 400 && !pool.ready; i++) await new Promise((r) => setTimeout(r, 10))
    expect(pool.ready).toBe(true)
    const nodes = document.view().nodes as Record<string, AnyNode>
    const context = {
      sceneNodes: nodes,
      parent: nodes[site.id],
      resolve: (id: AnyNodeId) => nodes[id],
    } as never
    expect(await pool.run({ nodeId: hedge.id })).toEqual(buildHedgeArrays(hedge, context))
    const dragged = HedgeNode.parse({
      ...hedge,
      path: [
        [-3, 0],
        [7, 3],
      ],
    })
    expect(await pool.run({ nodeId: hedge.id, override: dragged })).toEqual(
      buildHedgeArrays(dragged, context),
    )
  } finally {
    pool.dispose()
  }
})
