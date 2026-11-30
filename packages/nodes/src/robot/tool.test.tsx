import { expect, test } from 'bun:test'
import {
  emitter,
  type GridEvent,
  LevelNode,
  nodeRegistry,
  sceneRegistry,
  useScene,
} from '@pascal-app/core'
import { useEditor } from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { act } from '@react-three/test-renderer'
import { type ComponentType, createElement } from 'react'
import { Object3D } from 'three'
import { installMountedScene, mount } from '../__tests__/harness'

installMountedScene()

test('the placement ghost stands on the selected storey, where the click will place the robot', async () => {
  const level = LevelNode.parse({ level: 1 })
  useScene.setState({ nodes: { [level.id]: level }, rootNodeIds: [level.id], readOnly: false })
  useViewer.getState().setSelection({ levelId: level.id })
  useEditor.getState().setSnappingMode('item', 'off')
  // The upper storey is drawn 3 m up in the building's frame, the frame the tool is mounted in.
  const storey = new Object3D()
  storey.position.y = 3
  sceneRegistry.nodes.set(level.id, storey)

  const { default: RobotTool } = (await nodeRegistry.get('robot')!.tool!()) as {
    default: ComponentType
  }
  const renderer = await mount(createElement(RobotTool))
  try {
    await act(async () =>
      emitter.emit('grid:move', {
        position: [2, 3, -1],
        localPosition: [2, 0, -1],
        nativeEvent: {},
        stopPropagation() {},
      } as unknown as GridEvent),
    )
    const ghost = renderer.scene.children[0]!.instance as Object3D
    expect(ghost.position.toArray()).toEqual([2, 3, -1])
  } finally {
    sceneRegistry.nodes.delete(level.id)
    await renderer.unmount()
  }
})
