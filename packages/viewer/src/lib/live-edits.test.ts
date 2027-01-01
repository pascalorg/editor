import { afterEach, expect, test } from 'bun:test'
import { sceneRegistry, useLiveTransforms } from '@pascal-app/core'
import { Group } from 'three'
import { carryNode, putDownNode } from './carried-node'
import { isEdited, liveTransformEdits } from './live-edits'

const move = (id: string) =>
  useLiveTransforms.getState().set(id, { position: [0, 0, 0], rotation: 0 })
afterEach(() => {
  putDownNode()
  useLiveTransforms.setState({ transforms: new Map() })
  sceneRegistry.nodes.clear()
})

test('the car that is driven is nobody’s edit; what a person drags beside it still is one', () => {
  const car = new Group()
  sceneRegistry.nodes.set('item_car', car)
  move('item_car')
  expect(liveTransformEdits()).toBe(1)

  carryNode('item_car', car)
  expect(liveTransformEdits()).toBe(0)
  expect(isEdited('item_car')).toBe(false)
  // The bake leaves it out and draws it where it is.
  expect(car.userData.dynamicPart).toBe(true)

  move('item_sofa')
  expect(liveTransformEdits()).toBe(1)
  expect(isEdited('item_sofa')).toBe(true)

  putDownNode()
  expect(liveTransformEdits()).toBe(2)
  expect(car.userData).not.toHaveProperty('dynamicPart')
})

test('an object that took the place of the carried one is an edit until it is carried too', () => {
  const [first, second] = [new Group(), new Group()]
  sceneRegistry.nodes.set('item_car', first)
  move('item_car')
  carryNode('item_car', first)
  sceneRegistry.nodes.set('item_car', second)
  expect(liveTransformEdits()).toBe(1)
  carryNode('item_car', second)
  expect(liveTransformEdits()).toBe(0)
  expect(first.userData).not.toHaveProperty('dynamicPart')
})
