import { expect, test } from 'bun:test'
import {
  clearSceneHistory,
  emitter,
  type GridEvent,
  LevelNode,
  nodeRegistry,
  useScene,
} from '@pascal-app/core'
import { useEditor } from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { act } from '@react-three/test-renderer'
import { type ComponentType, createElement } from 'react'
import { installMountedScene, mount } from './harness'

/**
 * W4's "place" by hand: the robot kind's registered placement tool, as the editor mounts it for
 * both the 3D view and the plan (both send grid events). Aiming writes nothing to the scene; each
 * click places one robot — the default embodiment, at rest — in one undo step.
 */

installMountedScene()

test('placing a robot by hand: nothing written while aiming, one robot and one undo step per click', async () => {
  const level = LevelNode.parse({})
  useScene.setState({ nodes: { [level.id]: level }, rootNodeIds: [level.id], readOnly: false })
  useViewer.getState().setSelection({ levelId: level.id })
  useEditor.getState().setSnappingMode('item', 'off')
  clearSceneHistory()

  const definition = nodeRegistry.get('robot')
  expect(definition?.tool, 'the robot kind registers a placement tool').toBeDefined()
  const { default: RobotTool } = (await definition!.tool!()) as { default: ComponentType }
  const renderer = await mount(createElement(RobotTool))
  const send = async (type: 'grid:move' | 'grid:click', [x, z]: [number, number]) => {
    await act(async () =>
      emitter.emit(type, {
        position: [x, 0, z],
        localPosition: [x, 0, z],
        nativeEvent: {},
        stopPropagation() {},
      } as GridEvent),
    )
  }
  const robots = () =>
    Object.values(useScene.getState().nodes).filter((node) => (node.type as string) === 'robot')

  try {
    const initial = useScene.getState().nodes
    await send('grid:move', [1, 0])
    await send('grid:move', [2, -1])
    expect(useScene.getState().nodes).toBe(initial)

    await send('grid:click', [2, -1])
    expect(robots()).toHaveLength(1)
    expect(robots()[0]).toMatchObject({
      parentId: level.id,
      position: [2, 0, -1],
      rotation: 0,
      embodiment: 'pascal:sample-arm',
      jointValues: {},
    })
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)

    useScene.temporal.getState().undo()
    expect(robots()).toHaveLength(0)
    useScene.temporal.getState().redo()
    expect(robots()).toHaveLength(1)
  } finally {
    await renderer.unmount()
  }
})
