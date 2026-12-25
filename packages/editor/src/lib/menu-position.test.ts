import { expect, test } from 'bun:test'
import { Group, PerspectiveCamera } from 'three'
import { floatingMenuPosition } from './menu-position'

const size = { width: 800, height: 600 }
const camera = new PerspectiveCamera(50, size.width / size.height, 0.1, 100)
camera.position.set(0, 1, 3)
camera.updateMatrixWorld()
const at = (x: number, y: number, z: number) => {
  const group = new Group()
  group.position.set(x, y, z)
  group.updateMatrixWorld()
  return group
}

test('a menu over an object taller than the view stays under its top edge', () => {
  const [x, y] = floatingMenuPosition(at(0, 3.2, 0), at(0, 0, 0), camera, size, 60)
  expect([x, y]).toEqual([400, 38])
})

test('a menu with room is over its anchor, and one of an object out of view goes with it', () => {
  expect(floatingMenuPosition(at(0, 1, 0), at(0, 0, 0), camera, size, 60)[1]).toBeCloseTo(300)
  expect(floatingMenuPosition(at(0, 9, 0), at(0, 7, 0), camera, size, 60)[1]).toBeLessThan(0)
})
