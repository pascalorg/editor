import { expect, test } from 'bun:test'
import { BeamNode, ItemNode, PipeSegmentNode } from '@pascal-app/core'
import { createPlainGeometryRegistry, type PlainGeometryResult } from '@pascal-app/core/geometry'
import { createBuiltinGeometryBuilder, registerPlainGeometryBuilders } from './geometry'

test('plain builders register explicitly and dispatch through the node kind', () => {
  const registry = createPlainGeometryRegistry()
  const dispose = registerPlainGeometryBuilders(registry)
  const beam = BeamNode.parse({ start: [0, 0], end: [2, 0] })
  const pipe = PipeSegmentNode.parse({ path: [0, 2].map((x) => [x, 0, 0]) })
  for (const node of [beam, pipe]) {
    const deps = node.type === 'beam' ? { top: 3 } : { hangers: [] }
    expect(registry.build({ node, detail: 'high', deps, depsVersion: '1' }).parts).not.toEqual([])
  }
  dispose()
  expect([registry.get('beam'), registry.get('pipe-segment')]).toEqual([undefined, undefined])
})

test('plain scripted builders use canonical geometry for export and the requested visual tier for previews', () => {
  const base = 'a'.repeat(64),
    mid = 'b'.repeat(64),
    cost = {
      storedTriangles: 12,
      drawnTriangles: 12,
      drawGroups: 1,
      storedBytes: 1024,
      geometryBytes: 768,
    }
  const node = ItemNode.parse({
    id: 'item_plainlod',
    asset: {
      id: 'chair',
      name: 'Chair',
      category: 'chair',
      thumbnail: '',
      dimensions: [1, 2, 1],
      src: 'artifact://' + base,
    },
    source: {
      kind: 'script',
      script: 'c'.repeat(64),
      artifact: base,
      manifest: {
        bounds: { min: [0, 0, 0], max: [1, 2, 1] },
        triangles: 120,
        lods: {
          version: 1,
          generatorVersion: 1,
          lod0: cost,
          lod1: { kind: 'mesh', artifact: mid, slotIds: [], cost },
          lod2: { kind: 'cull' },
        },
      },
    },
  })
  const cache = new Map(
    [base, mid].map((hash) => [
      hash,
      {
        parts: [],
        materialSlots: [],
        bounds: [0, 0, 0, 1, 1, 1],
        geometryHash: hash,
        detail: 'high',
        depsVersion: 'test',
      } as PlainGeometryResult,
    ]),
  )
  const nodes = { [node.id]: node }
  expect(createBuiltinGeometryBuilder(nodes, cache)(node)?.geometryHash).toBe(base)
  expect(createBuiltinGeometryBuilder(nodes, cache, () => 1)(node)?.geometryHash).toBe(mid)
  expect(createBuiltinGeometryBuilder(nodes, cache, () => 2)(node)?.parts).toEqual([])
})
