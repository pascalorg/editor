import { expect, test } from 'bun:test'
import { CeilingNode, ColumnNode, ElementNode, SlabNode } from '@pascal-app/core'
import {
  DocumentWorkerPool,
  type GeometryWorkerOutput,
  type GeometryWorkerRequest,
  SceneDocument,
} from '@pascal-app/core/document'
import { familyVersionFields } from '@pascal-app/core/scene-migrations'
import { buildPlainSlabGeometry } from '../slab/plain-geometry'
import { buildPlainElementGeometry } from './plain-geometry'

test('worker element and slab hashes match pure builders and transfers preserve repeat builds', async () => {
  const element = ElementNode.parse({
    id: 'element_worker',
    containedIn: null,
    bimClass: 'column',
    shapeSource: { kind: 'recipe', recipeId: 'pascal:box', version: 1 },
    placements: {
      generator: { kind: 'explicit' },
      rows: [{ placementId: 'far', pose: [1000.00001, 0, 0, 0, 0, 0] }],
    },
  })
  const slab = SlabNode.parse({
    id: 'slab_worker',
    polygon: [
      [0, 0],
      [2, 0],
      [2, 3],
      [0, 3],
    ],
  })
  const document = new SceneDocument({
    ...familyVersionFields(),
    nodes: { [element.id]: element, [slab.id]: slab },
    rootNodeIds: [element.id, slab.id],
    collections: {},
    materials: {},
    installedPlugins: [],
  })
  const workers = new DocumentWorkerPool<GeometryWorkerRequest, GeometryWorkerOutput>(
    document,
    () => new Worker(new URL('../shared/geometry.worker.ts', import.meta.url)),
    2,
  )
  try {
    const expected = buildPlainElementGeometry({
      node: element,
      deps: {},
      detail: 'high',
      depsVersion: '0',
    })
    const first = await workers.run({ nodeId: element.id })
    const second = await workers.run({ nodeId: element.id })
    expect(first.result.geometryHash).toBe(expected.geometryHash)
    expect(second.result.parts[0]!.positions).toEqual(expected.parts[0]!.positions)
    expect(first.result.parts[0]!.instanceMatrices![12]).toBeCloseTo(1000.00001, 9)
    const slabExpected = buildPlainSlabGeometry({
      node: slab,
      deps: { nodes: document.view().nodes } as never,
      detail: 'high',
      depsVersion: 'live',
    })
    expect((await workers.run({ nodeId: slab.id })).result.geometryHash).toBe(
      slabExpected.geometryHash,
    )
  } finally {
    workers.dispose()
  }
})

test('structural worker builds column and cut ceiling buffers and rejects scripted replacements', async () => {
  const polygon = [
    [0, 0],
    [4, 0],
    [4, 4],
    [0, 4],
  ]
  const ceiling = CeilingNode.parse({ id: 'ceiling_worker', polygon })
  const column = ColumnNode.parse({ id: 'column_worker', rotation: 0.5 })
  const slab = SlabNode.parse({ id: 'slab_worker', polygon })
  const document = new SceneDocument()
  document.transact({ origin: 'local', history: 'ignore' }, (tx) =>
    tx.createNodes([ceiling, column, slab].map((node) => ({ node }))),
  )
  const workers = new DocumentWorkerPool<GeometryWorkerRequest, GeometryWorkerOutput>(
    document,
    () => new Worker(new URL('../shared/geometry.worker.ts', import.meta.url)),
    1,
  )
  try {
    const output = await workers.run({ nodeId: column.id })
    expect(output.result.parts.length).toBeGreaterThan(0)
    const { result } = await workers.run({
      nodeId: ceiling.id,
      dependencies: {
        extraHoles: [
          [
            [1, 1],
            [2, 1],
            [2, 2],
            [1, 2],
          ],
        ],
        capColor: '#eeeeee',
        capLift: 0.2,
      },
    })
    expect(result.parts.map((p) => p.partId)).toEqual(['surface', 'ceiling-cap'])
    expect(result.parts[0]!.positions.length).toBe(24)
    expect(result.parts[1]!.localMatrix![13]).toBeCloseTo(0.2)
    for (const [node, key] of [
      [column, 'source'],
      [slab, 'surfaceScript'],
    ] as const)
      await expect(
        workers.run({ nodeId: node.id, override: { ...node, [key]: { kind: 'script' } } }),
      ).rejects.toThrow()
  } finally {
    workers.dispose()
  }
})
