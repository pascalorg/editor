import { expect, spyOn, test } from 'bun:test'
import { BoxGeometry, Mesh, type Vector3 } from 'three'
import { isIndoors } from './rain-prewarm-view'
import { daylightRooms } from './rooms'

test('a pane is not indoors where the room runs past the wall that it stands in', () => {
  // The map takes the room 20 cm past the pane.
  using _ = spyOn(daylightRooms, 'isEnclosedAt').mockImplementation((p: Vector3) => ({
    room: 0,
    inside: p.x < 4.2,
  }))
  const at = (x: number) => {
    const pane = new Mesh(new BoxGeometry(0.02, 1.4, 1))
    pane.position.x = x
    pane.updateMatrixWorld()
    return pane
  }
  const [inWall, inRoom] = [at(4), at(2)]
  expect(isIndoors(inWall, inWall.geometry)).toBe(true)
  expect(isIndoors(inWall, inWall.geometry, 0.6)).toBe(false)
  expect(isIndoors(inRoom, inRoom.geometry, 0.6)).toBe(true)
})
