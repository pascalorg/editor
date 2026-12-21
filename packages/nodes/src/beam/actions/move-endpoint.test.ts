import { beforeEach, expect, test } from 'bun:test'
import { BeamNode, BuildingNode, createSceneApi, LevelNode, useScene } from '@pascal-app/core'
import { startPlanHandleDrag } from '@pascal-app/editor'
import { beamDefinition } from '../definition'

const beam = BeamNode.parse({ id: 'beam_end', parentId: 'level_end', start: [0, 0], end: [3, 0] })
const modifiers = { altKey: true }
beforeEach(() => {
  globalThis.requestAnimationFrame ??= () => 0
  globalThis.cancelAnimationFrame ??= () => {}
  const building = BuildingNode.parse({ id: 'building_end' })
  const level = LevelNode.parse({ id: 'level_end', parentId: building.id })
  useScene
    .getState()
    .setScene(Object.fromEntries([building, level, beam].map((n) => [n.id, n])), [building.id])
  useScene.temporal.getState().clear()
})
const start = () => {
  const scene = createSceneApi(useScene)
  const handles =
    typeof beamDefinition.handles === 'function'
      ? beamDefinition.handles(beam, scene)
      : beamDefinition.handles!
  return startPlanHandleDrag({
    descriptor: handles[1]!,
    nodeId: beam.id,
    levelId: beam.parentId,
    planPoint: [3, 0],
    modifiers,
  })!
}
test('a shared point handle previews without writes, commits one endpoint, and undoes once', () => {
  const gesture = start()
  gesture.preview({ planPoint: [4, 1], modifiers })
  expect((useScene.document.get(beam.id) as BeamNode).end).toEqual([3, 0])
  gesture.commit()
  expect(useScene.document.get(beam.id)).toMatchObject({ start: [0, 0], end: [4, 1] })
  expect(useScene.temporal.getState().pastStates).toHaveLength(1)
  useScene.temporal.getState().undo()
  expect((useScene.document.get(beam.id) as BeamNode).end).toEqual([3, 0])
})
test('cancelling an endpoint preview keeps authored geometry and history', () => {
  const gesture = start()
  gesture.preview({ planPoint: [4, 1], modifiers })
  gesture.cancel()
  expect((useScene.document.get(beam.id) as BeamNode).end).toEqual([3, 0])
  expect(useScene.temporal.getState().pastStates).toHaveLength(0)
})
