import { expect, test } from 'bun:test'
import { LevelNode, registerNode, sceneRegistry, useScene, WallNode } from '@pascal-app/core'
import { useEditor } from '@pascal-app/editor'
import {
  FloorElevationSystem,
  NodeChildren,
  syncCompiledFrames,
  useViewer,
  ViewerIsland,
} from '@pascal-app/viewer'
import { ViewerEngine } from '@pascal-app/viewer/engine'
import { useThree } from '@react-three/fiber'
import { act, create } from '@react-three/test-renderer'
import { type Camera, Vector3 } from 'three'
import { createTestRenderer, testEngineOptions } from '../../../../fixtures/test-renderer'
import { installMountedScene } from '../__tests__/harness'
import { wallRenderDefinition } from './definition.render'
import { closeWallSplit, openWallSplit } from './split-session'
import { useWallSplit } from './split-store'
import WallSplitTool from './split-tool'

installMountedScene()

test('a compiled wall is split in 3D: hover, cut, then a press straight on the other piece', async () => {
  registerNode(wallRenderDefinition)
  const level = LevelNode.parse({ id: 'level_split', children: ['wall_split'] })
  const wall = WallNode.parse({
    id: 'wall_split',
    parentId: level.id,
    start: [0, 0],
    end: [8, 0],
    height: 3,
    thickness: 0.2,
  })
  useScene.setState({
    nodes: { [level.id]: level, [wall.id]: wall },
    rootNodeIds: [level.id],
    readOnly: false,
  })
  useEditor.setState((s) => ({
    mode: 'select',
    snappingModeByContext: { ...s.snappingModeByContext, polygon: 'grid' },
    gridSnapStep: 0.5,
  }))
  let camera!: Camera
  const surface = Object.assign(new EventTarget(), {
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1000, height: 1000 }),
    contains: () => true,
  })
  function View() {
    const state = useThree()
    camera = state.camera
    camera.position.set(4, 1.5, 12)
    camera.lookAt(4, 1.5, 0)
    camera.updateMatrixWorld()
    ;(state.gl as { domElement: unknown }).domElement = surface
    return null
  }
  // The packaged viewer: the tool reads the same engine the editor's canvas provides.
  const engine = new ViewerEngine({
    ...testEngineOptions(createTestRenderer()),
    paused: true,
    externalLoop: true,
  })
  await engine.ready
  const view = await create(
    <ViewerIsland engine={engine} drivesFrames={false} paused>
      <View />
      <group
        position={[0, 0.4, 0]}
        ref={(object) => {
          if (object) sceneRegistry.nodes.set(level.id, object)
        }}
      />
      <NodeChildren ids={[wall.id]} />
      <FloorElevationSystem />
      <WallSplitTool node={wall as never} />
    </ViewerIsland>,
  )
  const settle = async (action?: () => void) =>
    act(async () => {
      action?.()
      await engine.documentCompiler!.settle(() => Promise.resolve())
      await view.advanceFrames(1, 1 / 60)
      syncCompiledFrames()
    })
  const pointer = async (type: string, x: number) => {
    const at = new Vector3(x, 1.5, 0.1).project(camera)
    const event = Object.assign(new Event(type, { cancelable: true }), {
      clientX: (at.x + 1) * 500,
      clientY: (1 - at.y) * 500,
      pointerId: 1,
      button: 0,
      buttons: type === 'pointerdown' ? 1 : 0,
      altKey: false,
    })
    Object.defineProperty(event, 'target', { value: surface })
    await act(async () => void window.dispatchEvent(event))
  }
  const intervals = () =>
    Object.values(useScene.getState().nodes)
      .flatMap((node) => (node.type === 'wall' ? [[node.start[0], node.end[0]]] : []))
      .sort((a, b) => a[0]! - b[0]!)
  try {
    await settle(() => useViewer.setState({ wallMode: 'up' }))
    // What a built wall is in the editor: no mesh, no parent.
    expect(sceneRegistry.nodes.get(wall.id)?.parent).toBeNull()
    await settle(() => openWallSplit(wall))
    const mark = view.scene.findAll(
      ({ instance }) => instance.userData.testId === 'pascal-split-marker',
    )[0]!.instance
    const root = mark.parent!.parent!
    expect(root.visible).toBe(true)
    // The mark stands on the wall, in its level's frame.
    expect(root.matrix.elements[13]).toBeCloseTo(0.4)
    expect(mark.parent!.scale.y).toBeCloseTo(3.05)

    await pointer('pointermove', 3)
    expect(useWallSplit.getState().draft?.distance).toBeCloseTo(3)
    await pointer('pointerdown', 3)
    await pointer('pointerup', 3)
    expect(intervals()).toEqual([
      [0, 3],
      [3, 8],
    ])
    await settle()
    // Now waiting on the second piece: a press on the first, with no hover before it.
    await pointer('pointerdown', 1)
    await pointer('pointerup', 1)
    expect(intervals()).toEqual([
      [0, 1],
      [1, 3],
      [3, 8],
    ])
  } finally {
    closeWallSplit()
    await view.unmount()
    engine.dispose?.()
  }
})
