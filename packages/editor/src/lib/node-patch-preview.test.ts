import { afterEach, expect, test } from 'bun:test'
import {
  ColumnNode,
  clearSceneHistory,
  useLiveNodeOverrides,
  useLiveTransforms,
  useScene,
} from '@pascal-app/core'
import { compiledNode } from '../test-utils/compiled-node'
import { startFloorplanGesture } from './floorplan-gesture'

const before = useScene.getState()
afterEach(() => {
  useScene.document.transient.clearAll()
  useScene.setState(before)
  clearSceneHistory()
})

test('a staged rigid session publishes transforms, commits once and cancels without authored writes', () => {
  const column = ColumnNode.parse({ position: [1, 0, 2], rotation: 0.2 })
  useScene.getState().setScene({ [column.id]: column }, [column.id])
  clearSceneHistory()
  const fixture = compiledNode(column.id, column.type, 'level_preview')
  const authored = useScene.getState().nodes[column.id]
  useScene.getState().invalidateHydration()
  let notifications = 0
  const stop = useScene.subscribe(() => notifications++)
  const start = () =>
    startFloorplanGesture(
      (scene) => ({
        affectedIds: [column.id],
        apply: ({ planPoint }: { planPoint: readonly [number, number] }) => {
          scene.update(column.id, { position: [planPoint[0], 0, planPoint[1]], rotation: 0.7 })
        },
        canCommit: () => true,
      }),
      column.id,
    )
  try {
    const cancelled = start()
    for (let tick = 0; tick < 20; tick++) cancelled.apply({ planPoint: [tick, 3] })
    expect(useLiveTransforms.getState().get(column.id)).toEqual({
      position: [19, 0, 3],
      rotation: 0.7,
      hostLocal: true,
    })
    expect(useLiveNodeOverrides.getState().get(column.id)).toBeUndefined()
    expect(notifications).toBe(0)
    expect(fixture.materializations()).toBe(0)
    expect(useScene.getState().nodes[column.id]).toBe(authored)
    cancelled.cancel?.()
    expect(useLiveTransforms.getState().get(column.id)).toBeUndefined()
    expect(useScene.getState().nodes[column.id]).toBe(authored)
    const committed = start()
    committed.apply({ planPoint: [5, 6] })
    committed.commit?.()
    expect(useScene.getState().nodes[column.id]).toMatchObject({
      position: [5, 0, 6],
      rotation: 0.7,
    })
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)
    useScene.temporal.getState().undo()
    expect(useScene.getState().nodes[column.id]).toEqual(authored)
  } finally {
    stop()
    fixture.dispose()
  }
})
