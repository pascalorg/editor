import { beforeEach, expect, test } from 'bun:test'
import { GutterNode } from '../schema/nodes/gutter'
import { LevelNode } from '../schema/nodes/level'
import { RoofNode } from '../schema/nodes/roof'
import { RoofSegmentNode } from '../schema/nodes/roof-segment'
import type { AnyNode, AnyNodeId } from '../schema/types'
import useScene from '../store/use-scene'

beforeEach(() => {
  const roof = RoofNode.parse({ id: 'roof_1', parentId: 'level_1', children: ['rseg_1'] })
  const part = RoofSegmentNode.parse({
    id: 'rseg_1',
    parentId: 'roof_1',
    roofType: 'hip',
    width: 9.48,
    depth: 4.08,
    children: ['gutter_1'],
  })
  const gutter = GutterNode.parse({
    id: 'gutter_1',
    parentId: 'rseg_1',
    roofSegmentId: 'rseg_1',
    position: [2.45, -0.19, 2.45],
    length: 1.14,
  })
  const level = LevelNode.parse({ id: 'level_1', level: 0, children: ['roof_1'] })
  useScene.getState().unloadScene()
  useScene
    .getState()
    .setScene(
      Object.fromEntries([level, roof, part, gutter].map((node) => [node.id, node])) as Record<
        AnyNodeId,
        AnyNode
      >,
      ['level_1' as AnyNodeId],
    )
})

test('a gutter is on the eave nearest it, whatever its part is resized to', () => {
  const eave = () => {
    const gutter = useScene.getState().nodes['gutter_1' as AnyNodeId]
    return gutter && 'hostedBy' in gutter ? gutter.hostedBy?.surfaceId : undefined
  }
  expect(eave()).toBe('eave:+Z')
  useScene.getState().updateNode('rseg_1' as AnyNodeId, { width: 4.2 } as Partial<AnyNode>)
  expect(eave()).toBe('eave:+X')
  useScene.getState().updateNode('rseg_1' as AnyNodeId, { width: 9.48 } as Partial<AnyNode>)
  expect(eave()).toBe('eave:+Z')
})
