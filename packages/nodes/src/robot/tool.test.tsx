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
import { setRobotToPlace } from './host'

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

test("a catalog's robot is placed as high as it stands, in the pose it stands in", async () => {
  const level = LevelNode.parse({ level: 0 })
  useScene.setState({ nodes: { [level.id]: level }, rootNodeIds: [level.id], readOnly: false })
  useViewer.getState().setSelection({ levelId: level.id })
  useEditor.getState().setSnappingMode('item', 'off')
  sceneRegistry.nodes.set(level.id, new Object3D())
  // A quadruped's root link is its trunk: its catalog says how high that stands, legs folded.
  setRobotToPlace({
    description: { format: 'urdf', id: 'sample-arm', source: 'pascal' },
    embodiment: 'maker:quadruped',
    height: 0.33,
    jointValues: { shoulder: 0.8 },
    name: 'Quadruped',
  })

  const { default: RobotTool } = (await nodeRegistry.get('robot')!.tool!()) as {
    default: ComponentType
  }
  const renderer = await mount(createElement(RobotTool))
  try {
    const aim = {
      position: [2, 0, -1],
      localPosition: [2, 0, -1],
      nativeEvent: {},
      stopPropagation() {},
    } as unknown as GridEvent
    await act(async () => emitter.emit('grid:move', aim))
    const ghost = renderer.scene.children[0]!.instance as Object3D
    expect(ghost.position.toArray()).toEqual([2, 0.33, -1])

    await act(async () => emitter.emit('grid:click', aim))
    const placed = Object.values(useScene.getState().nodes).find((node) => node.type === 'robot')
    expect(placed).toMatchObject({
      embodiment: 'maker:quadruped',
      jointValues: { shoulder: 0.8 },
      name: 'Quadruped',
      position: [2, 0.33, -1],
    })
    // The height is where the click puts it, not a field of the node.
    expect(placed).not.toHaveProperty('height')
  } finally {
    setRobotToPlace(null)
    sceneRegistry.nodes.delete(level.id)
    await renderer.unmount()
  }
})
