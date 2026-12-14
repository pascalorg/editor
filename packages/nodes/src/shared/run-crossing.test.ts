import { expect, test } from 'bun:test'
import { DuctSegmentNode, LevelNode, useScene } from '@pascal-app/core'
import type { RunSurfaceTarget } from '@pascal-app/editor/distribution'
import { findRunBodyCrossingSurface } from '@pascal-app/editor/distribution'

test('ceiling crossings ignore floor runs and connect only at matching 3D height', () => {
  const previous = useScene.getState().nodes
  const level = LevelNode.parse({ id: 'level_test' })
  const floor = DuctSegmentNode.parse({
    parentId: 'level_test',
    path: [
      [0, 0, -2],
      [0, 0, 2],
    ],
  })
  const ceiling = DuctSegmentNode.parse({
    parentId: 'level_test',
    path: [
      [0, 3, -2],
      [0, 3, 2],
    ],
  })
  const target: RunSurfaceTarget = {
    kind: 'ceiling',
    levelId: 'level_test',
    frame: { origin: [0, 3, 0], normal: [0, -1, 0], tangent: [1, 0, 0], bitangent: [0, 0, 1] },
  }
  try {
    useScene.setState({ nodes: { [level.id]: level, [floor.id]: floor } })
    expect(
      findRunBodyCrossingSurface([-2, 3, 0], [2, 3, 0], 0.1, target, { kinds: ['duct-segment'] }),
    ).toBeNull()
    useScene.setState({ nodes: { [level.id]: level, [floor.id]: floor, [ceiling.id]: ceiling } })
    expect(
      findRunBodyCrossingSurface([-2, 3, 0], [2, 3, 0], 0.1, target, { kinds: ['duct-segment'] })
        ?.nodeId,
    ).toBe(ceiling.id)
  } finally {
    useScene.setState({ nodes: previous })
  }
})
