// @ts-expect-error Bun types are not part of the viewer declaration build.
import { expect, test } from 'bun:test'
import { Group } from 'three'
import { bakedLevelBaseY } from '../../systems/level/level-utils'
import { bakedLevelObjects, restRoomLevels } from './room-scene'

test('room slices reuse the level lookup and restore a lifted floor and its children', () => {
  const root = new Group()
  const level = new Group()
  level.userData.kind = 'level'
  level.position.y = 3
  const child = new Group()
  child.position.y = 2
  root.add(level)
  level.add(child)
  const levels = bakedLevelObjects(root)
  expect(bakedLevelBaseY(level)).toBe(3)
  root.traverse = () => {
    throw new Error('unexpected second traversal')
  }
  const noop = restRoomLevels(false, root, levels)
  noop()
  level.position.y = 11
  level.updateWorldMatrix(true, true)
  const reset = restRoomLevels(false, root, levels)
  expect(child.matrixWorld.elements[13]).toBe(5)
  reset()
  expect(child.matrixWorld.elements[13]).toBe(13)
})
