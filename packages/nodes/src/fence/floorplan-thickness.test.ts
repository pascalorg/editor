import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  type AnyNodeId,
  createSceneApi,
  getFenceCenterlineFrameAt,
  LevelNode,
  nodeRegistry,
  registerNode,
  useLiveNodeOverrides,
  useScene,
} from '@pascal-app/core'
import { startPlanHandleDrag, useEditor } from '@pascal-app/editor'
import { planHandleDescriptors } from '../../../editor/src/components/editor-2d/floorplan-handle-layer'
import {
  planHandleFrames,
  projectPlanHandle,
} from '../../../editor/src/lib/floorplan/plan-handle-drag'
import { fenceDefinition } from './definition'
import { FenceNode } from './schema'

const modifiers = {
  shiftKey: false,
  altKey: false,
}

describe('fence thickness handles', () => {
  let restore: ReturnType<typeof nodeRegistry._snapshot>
  let previousEditor: ReturnType<typeof useEditor.getState>

  beforeEach(() => {
    restore = nodeRegistry._snapshot()
    previousEditor = useEditor.getState()
    registerNode(fenceDefinition)
    useScene.getState().unloadScene()
    useScene.setState({ readOnly: false })
    useScene.temporal.getState().resume()
    useScene.temporal.getState().clear()
    const modes = useEditor.getState().snappingModeByContext
    useEditor.setState({
      gridSnapStep: 0.1,
      snappingModeByContext: Object.fromEntries(Object.keys(modes).map((k) => [k, 'grid'])),
    } as never)
  })

  afterEach(() => {
    useLiveNodeOverrides.getState().clearAll()
    useScene.getState().unloadScene()
    useScene.temporal.getState().clear()
    useEditor.setState(previousEditor)
    restore()
  })

  function seed(fence: FenceNode) {
    const level = LevelNode.parse({ id: 'level_main', children: [fence.id] })
    useScene.setState({
      nodes: { [level.id]: level, [fence.id]: fence } as never,
      readOnly: false,
    })
    useScene.temporal.getState().clear()
  }

  test('places one floor-plan handle on each curved fence face', () => {
    const fence = FenceNode.parse({
      id: 'fence_curve-thickness',
      parentId: 'level_main',
      start: [0, 0],
      end: [4, 0],
      curveOffset: 1,
      thickness: 0.08,
    })
    seed(fence)
    const scene = createSceneApi(useScene)
    const frames = planHandleFrames(fence, fence.parentId)
    const handles = planHandleDescriptors(fence, false)
      .filter((d) => d.kind === 'extent' && d.field === 'thickness')
      .map((d) => projectPlanHandle(d, fence, scene, frames.node))

    expect(handles).toHaveLength(2)
    expect(handles[0]!.enabled).toBe(true)
    expect(handles[1]!.enabled).toBe(true)
    // A quarter along, one off each face: the middle is where the fence bends.
    const [front, back] = handles.map(({ position }) => position)
    const { point, normal } = getFenceCenterlineFrameAt(fence, 0.25)
    for (const [side, at] of [
      [1, front!],
      [-1, back!],
    ] as const) {
      expect(at[0]).toBeCloseTo(point.x + side * normal.x * 0.16, 6)
      expect(at[1]).toBeCloseTo(point.y + side * normal.y * 0.16, 6)
    }
  })

  test('previews and commits a centerline-fixed thickness change', () => {
    const fence = FenceNode.parse({
      id: 'fence_thickness',
      parentId: 'level_main',
      start: [0, 0],
      end: [4, 0],
      thickness: 0.08,
    })
    seed(fence)
    const descriptor = planHandleDescriptors(fence, false).find(
      (d) => d.kind === 'extent' && d.field === 'thickness',
    )!
    const gesture = startPlanHandleDrag({
      descriptor,
      nodeId: fence.id as AnyNodeId,
      levelId: fence.parentId,
      planPoint: [2, 0.04],
      modifiers,
    })!
    gesture.preview({ planPoint: [2, 0.14], modifiers })

    expect((useScene.getState().nodes[fence.id] as typeof fence).thickness).toBe(0.08)
    expect(useLiveNodeOverrides.getState().get(fence.id as AnyNodeId)?.thickness).toBeCloseTo(
      0.3,
      4,
    )

    gesture.commit()

    const committed = useScene.getState().nodes[fence.id] as typeof fence
    expect(committed.thickness).toBeCloseTo(0.3, 4)
    expect(committed.start).toEqual([0, 0])
    expect(committed.end).toEqual([4, 0])
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)
  })

  test('clamps inward dragging to the fence schema minimum', () => {
    const fence = FenceNode.parse({
      id: 'fence_thickness-min',
      parentId: 'level_main',
      start: [0, 0],
      end: [4, 0],
      thickness: 0.08,
    })
    seed(fence)
    const descriptors = planHandleDescriptors(fence, false).filter(
      (d) => d.kind === 'extent' && d.field === 'thickness',
    )
    const gesture = startPlanHandleDrag({
      descriptor: descriptors[1]!,
      nodeId: fence.id as AnyNodeId,
      levelId: fence.parentId,
      planPoint: [2, -0.04],
      modifiers,
    })!
    gesture.preview({ planPoint: [2, 0.2], modifiers })
    gesture.commit()

    expect((useScene.getState().nodes[fence.id] as typeof fence).thickness).toBe(0.03)
  })
})
