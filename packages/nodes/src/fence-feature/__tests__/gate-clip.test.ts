import { expect, test } from 'bun:test'
import { type AnyNodeId, FenceGateNode } from '@pascal-app/core'
import { Group, type VectorKeyframeTrack } from 'three'
import { fenceGateRenderDefinition } from '../definition.render'

// A sliding leaf steps off the fence before it runs along it: the exported clip follows every
// recorded point of that path instead of blending closed and open in one straight line.
test('a sliding gate clip follows the recorded path, step-off first', () => {
  const gate = FenceGateNode.parse({ id: 'fence-gate_clip' as AnyNodeId, operation: 'slide' })
  const object = new Group()
  const pivot = new Group()
  pivot.userData.pascalFenceGateLeaf = {
    openRotationY: 0,
    slide: [
      [0, 1, 1, 0],
      [0.15, 1, 1.2, 0],
      [1, -1, 1.2, 0],
    ],
  }
  object.add(pivot)

  const clip = fenceGateRenderDefinition.exportAnimation!({ node: gate, object } as never)
  const position = clip!.tracks.find((track) => track.name.endsWith('.position')) as
    | VectorKeyframeTrack
    | undefined
  const times = [...position!.times]
  expect(times).toHaveLength(3)
  expect(times[1]).toBeCloseTo(0.15)
  // At the step-off key the leaf is beside the fence but has not moved along it yet.
  const [x, y, z] = position!.values.slice(3, 6)
  expect(x).toBeCloseTo(1)
  expect(y).toBeCloseTo(0)
  expect(z).toBeCloseTo(1.2)
  expect(clip!.tracks.some((track) => track.name.endsWith('.quaternion'))).toBe(true)
})
