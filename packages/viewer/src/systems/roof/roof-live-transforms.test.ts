import { afterEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  RoofNode,
  RoofSegmentNode,
  sceneRegistry,
  useLiveTransforms,
  useScene,
} from '@pascal-app/core'
import { Group } from 'three'
import { effectiveRoofNodes, hasPendingRoofMerges, queueRoofLiveTransforms } from './roof-system'

// A segment's rotate handle previews through a host-local live transform. The
// merged roof shell must turn with it (its inputs) and be queued to rebuild,
// both while the drag runs and when a cancel clears the transform.

const roof = RoofNode.parse({ id: 'roof_live' })
const segment = RoofSegmentNode.parse({ id: 'rseg_live', parentId: roof.id, rotation: 0 })
;(roof as { children: string[] }).children = [segment.id]

afterEach(() => {
  useLiveTransforms.getState().clearAll()
  sceneRegistry.nodes.delete(roof.id as AnyNodeId)
})

test('the merged shell reads a segment turned by a host-local transform', () => {
  const nodes = { [roof.id]: roof, [segment.id]: segment } as Record<string, AnyNode>
  useLiveTransforms
    .getState()
    .set(segment.id, { position: [1, 0, 2], rotation: 0.7, hostLocal: true })
  const live = effectiveRoofNodes(nodes)[segment.id] as RoofSegmentNode
  expect(live.rotation).toBe(0.7)
  expect(live.position).toEqual([1, 0, 2])
  // A level-frame mover transform is not a segment-local pose.
  useLiveTransforms.getState().set(segment.id, { position: [9, 0, 9], rotation: 2 })
  expect(effectiveRoofNodes(nodes)[segment.id]).toBe(segment)
})

test('publishing a segment transform queues its roof shell', () => {
  useScene
    .getState()
    .setScene({ [roof.id]: roof, [segment.id]: segment } as never, [roof.id as AnyNodeId])
  sceneRegistry.nodes.set(roof.id as AnyNodeId, new Group())
  const isRoof = (id: string) => id === roof.id
  expect(hasPendingRoofMerges(isRoof)).toBe(false)
  const before = new Map()
  const during = new Map([
    [
      segment.id,
      { position: [0, 0, 0] as [number, number, number], rotation: 0.5, hostLocal: true as const },
    ],
  ])
  queueRoofLiveTransforms(during, before)
  expect(hasPendingRoofMerges(isRoof)).toBe(true)
})
