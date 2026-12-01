import { expect, test } from 'bun:test'
import { BeamNode, PipeSegmentNode } from '@pascal-app/core'
import { createPlainGeometryRegistry } from '@pascal-app/core/geometry'
import { registerPlainGeometryBuilders } from './geometry'

test('plain builders register explicitly and dispatch through the node kind', () => {
  const registry = createPlainGeometryRegistry()
  const dispose = registerPlainGeometryBuilders(registry)
  for (const node of [
    BeamNode.parse({ start: [0, 0], end: [2, 0] }),
    PipeSegmentNode.parse({
      path: [
        [0, 0, 0],
        [2, 0, 0],
      ],
    }),
  ]) {
    const result = registry.build({
      node,
      detail: 'high',
      deps: node.type === 'beam' ? { top: 3 } : { hangers: [] },
      depsVersion: '1',
    })
    expect(result.parts.length).toBeGreaterThan(0)
  }
  dispose()
  expect(registry.get('beam')).toBeUndefined()
  expect(registry.get('pipe-segment')).toBeUndefined()
})
