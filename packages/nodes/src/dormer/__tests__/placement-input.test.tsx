import { expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  emitter,
  getRoofSegmentSurfaceY,
  LevelNode,
  nodeRegistry,
  RoofNode,
  RoofSegmentNode,
  registerNode,
  sceneRegistry,
  useScene,
} from '@pascal-app/core'
import { duplicateNodeAndPickUp, PlacementFamilyTool, useEditor } from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { act, create } from '@react-three/test-renderer'
import { Object3D } from 'three'
import { builtinPlugin } from '../../index'

test('a placed dormer comes with its window, and one undo takes both away', async () => {
  const registry = nodeRegistry._snapshot()
  const scene = useScene.getState()
  const viewer = useViewer.getState()
  const hadWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  Object.defineProperty(globalThis, 'window', { configurable: true, value: new EventTarget() })
  for (const definition of builtinPlugin.nodes) registerNode(definition)
  const building = BuildingNode.parse({ id: 'building_dormer', children: ['level_dormer'] })
  const level = LevelNode.parse({
    id: 'level_dormer',
    parentId: building.id,
    children: ['roof_dormer'],
  })
  const segment = RoofSegmentNode.parse({
    id: 'rseg_dormer',
    parentId: 'roof_dormer',
    width: 8,
    depth: 6,
  })
  const roof = RoofNode.parse({ id: 'roof_dormer', parentId: level.id, children: [segment.id] })
  useScene
    .getState()
    .setScene(
      Object.fromEntries([building, level, roof, segment].map((node) => [node.id, node])) as Record<
        AnyNodeId,
        AnyNode
      >,
      [building.id],
    )
  for (const node of [building, level, roof, segment])
    sceneRegistry.nodes.set(node.id, new Object3D())
  useViewer.getState().setSelection({ buildingId: building.id, levelId: level.id, selectedIds: [] })
  useScene.temporal.getState().clear()
  const before = Object.keys(useScene.getState().nodes).sort()
  const editor = useEditor.getState()
  useEditor.setState({ tool: 'dormer', movingNode: null })
  const renderer = await create(<PlacementFamilyTool />)
  try {
    const y = getRoofSegmentSurfaceY(segment, 1, -1.5)
    const event = {
      node: roof,
      position: [1, y, -1.5],
      localPosition: [1, y, -1.5],
      nativeEvent: { timeStamp: 1, altKey: true },
      stopPropagation() {},
    } as never
    await act(async () => {
      emitter.emit('node:move', event)
      emitter.emit('node:click', event)
    })
    const [dormer] = useScene.document.byKind('dormer')
    expect(dormer).toMatchObject({ parentId: segment.id, roofSegmentId: segment.id })
    // It looks down the slope it is on.
    expect(Math.cos(dormer!.rotation)).toBeCloseTo(-1)
    expect(useScene.document.byKind('window')).toMatchObject([{ parentId: dormer!.id }])
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)
    await act(async () => useScene.temporal.getState().undo())
    expect(Object.keys(useScene.getState().nodes).sort()).toEqual(before)
    await act(async () => useScene.temporal.getState().redo())
    expect(useScene.document.byKind('window')).toMatchObject([{ parentId: dormer!.id }])

    // A copy has a window of its own, in the same storey.
    await act(async () => duplicateNodeAndPickUp(useScene.document.get(dormer!.id)!))
    const beside = { ...(event as object), position: [-2, y, -1.5], localPosition: [-2, y, -1.5] }
    await act(async () => {
      emitter.emit('node:move', { ...beside, nativeEvent: { timeStamp: 2, altKey: true } } as never)
      emitter.emit('node:click', {
        ...beside,
        nativeEvent: { timeStamp: 3, altKey: true },
      } as never)
    })
    const copy = useScene.document.byKind('dormer').find(({ id }) => id !== dormer!.id)!
    expect(copy).toMatchObject({ parentId: segment.id })
    expect(copy.position[0]).toBeCloseTo(-2)
    const windows = useScene.document.byKind('window')
    expect(windows.map(({ parentId }) => parentId).sort()).toEqual([dormer!.id, copy.id].sort())
    expect(windows.map(({ containedIn }) => containedIn)).toEqual([level.id, level.id])
  } finally {
    await renderer.unmount()
    for (const node of [building, level, roof, segment]) sceneRegistry.nodes.delete(node.id)
    registry()
    useScene.setState(scene)
    useEditor.setState(editor)
    useViewer.setState(viewer)
    if (hadWindow) Object.defineProperty(globalThis, 'window', hadWindow)
    else Reflect.deleteProperty(globalThis, 'window')
  }
})
