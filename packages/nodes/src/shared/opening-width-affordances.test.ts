import { afterEach, describe, expect, test } from 'bun:test'
import {
  type AnyNodeId,
  ColumnNode,
  DoorNode,
  registerNode,
  useLiveNodeOverrides,
  useScene,
  WallNode,
  WindowNode,
} from '@pascal-app/core'
import { startPlanHandleDrag } from '@pascal-app/editor'
import { columnDefinition } from '../column/definition'
import { doorDefinition } from '../door/definition'
import { windowDefinition } from '../window/definition'

globalThis.requestAnimationFrame ??= (callback) => {
  callback(0)
  return 0
}
globalThis.cancelAnimationFrame ??= () => {}

const modifiers = { shiftKey: false, altKey: false, ctrlKey: false, metaKey: false }

afterEach(() => {
  useLiveNodeOverrides.getState().clearAll()
  useScene.setState({ nodes: {}, rootNodeIds: [] } as never)
})

describe('opening width floor-plan affordances', () => {
  for (const kind of ['door', 'window'] as const) {
    test(`${kind} previews through a live override and writes the scene only on commit`, () => {
      const wall = WallNode.parse({
        id: `wall_${kind}`,
        start: [0, 0],
        end: [6, 0],
      })
      const opening =
        kind === 'door'
          ? DoorNode.parse({
              id: 'door_width-live',
              parentId: wall.id,
              wallId: wall.id,
              position: [2, 1.05, 0],
              width: 1,
            })
          : WindowNode.parse({
              id: 'window_width-live',
              parentId: wall.id,
              wallId: wall.id,
              position: [2, 1.05, 0],
              width: 1,
            })
      const nodes = { [wall.id]: wall, [opening.id]: opening }
      useScene.setState({ nodes } as never)
      const definition = kind === 'door' ? doorDefinition : windowDefinition
      registerNode(definition)
      const handles =
        typeof definition.handles === 'function'
          ? definition.handles(opening as never)
          : definition.handles!
      const shared = startPlanHandleDrag({
        descriptor: handles.find(
          (handle) => handle.kind === 'extent' && handle.axis === 'x' && handle.anchor === 'min',
        )!,
        nodeId: opening.id,
        levelId: null,
        planPoint: [2.5, 0],
        modifiers,
      })!
      const session = { apply: shared.preview, commit: shared.commit }

      session.apply({ planPoint: [3, 0], modifiers })

      expect(useScene.getState().nodes[opening.id]).toEqual(opening)
      expect(useLiveNodeOverrides.getState().get(opening.id as AnyNodeId)).toMatchObject({
        width: 1.5,
        position: [2.25, 1.05, 0],
      })

      session.commit?.()

      expect(useLiveNodeOverrides.getState().get(opening.id as AnyNodeId)).toBeUndefined()
      expect(useScene.getState().nodes[opening.id]).toMatchObject({
        width: 1.5,
        position: [2.25, 1.05, 0],
      })
    })
  }
})

describe('floor-plan affordance preview policy', () => {
  test('a parametric resize keeps scene data stable until commit', () => {
    const column = ColumnNode.parse({
      id: 'column_live-resize',
      crossSection: 'rectangular',
      position: [0, 0, 0],
      width: 1,
      depth: 1,
      radius: 0.5,
    })
    registerNode(columnDefinition)
    useScene.setState({ nodes: { [column.id]: column } } as never)
    const stored = useScene.getState().nodes[column.id]
    const handles =
      typeof columnDefinition.handles === 'function'
        ? columnDefinition.handles(column)
        : columnDefinition.handles!
    const shared = startPlanHandleDrag({
      descriptor: handles.find((h) => h.kind === 'extent' && h.axis === 'x')!,
      nodeId: column.id,
      levelId: null,
      planPoint: [0.5, 0],
      modifiers,
    })!
    const session = { apply: shared.preview, commit: shared.commit }

    session.apply({ planPoint: [0.75, 0], modifiers })

    expect(useScene.getState().nodes[column.id]).toBe(stored)
    expect(useLiveNodeOverrides.getState().get(column.id as AnyNodeId)).toMatchObject({
      width: 1.5,
    })

    session.commit?.()

    expect(useLiveNodeOverrides.getState().get(column.id as AnyNodeId)).toBeUndefined()
    expect(useScene.getState().nodes[column.id]).toMatchObject({ width: 1.5 })
  })
})
