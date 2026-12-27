import { afterEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  DuctFittingNode,
  DuctSegmentNode,
  LevelNode,
  PipeFittingNode,
  PipeSegmentNode,
  SlabNode,
} from '../../schema'
import useScene from '../use-scene'

afterEach(() => useScene.getState().unloadScene?.())

const path = [
  [1, 0.5, 5],
  [5, 0.5, 5],
]
const nodes: AnyNode[] = [
  SlabNode.parse({
    polygon: [
      [0, 0],
      [1, 0],
      [1, 1],
    ],
  }),
  PipeSegmentNode.parse({ path }),
  PipeFittingNode.parse({}),
  DuctSegmentNode.parse({ path }),
  DuctFittingNode.parse({}),
]

for (const write of ['createNode', 'applyNodeChanges'] as const)
  test.each(nodes.map((node) => [node.type, node] as const))(
    `a %s made without a parent stands in the level ${write} puts it in`,
    (_, node) => {
      const level = LevelNode.parse({ id: 'level_a', level: 0 })
      const scene = useScene.getState()
      scene.setScene({ [level.id]: level } as never, [level.id as AnyNodeId])
      if (write === 'createNode') scene.createNode(node, level.id as AnyNodeId)
      else scene.applyNodeChanges({ create: [{ node, parentId: level.id as AnyNodeId }] })
      expect(useScene.getState().nodes[node.id]).toMatchObject({
        parentId: level.id,
        containedIn: level.id,
      })
    },
  )
