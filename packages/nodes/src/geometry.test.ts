import { expect, test } from 'bun:test'
import { BeamNode, PipeSegmentNode } from '@pascal-app/core'
import { createPlainGeometryRegistry } from '@pascal-app/core/geometry'
import { registerPlainGeometryBuilders } from './geometry'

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
