import type { Room, RoomLamp } from './rooms'

// A compatible replacement keeps atlas slots, capture origins and grid coordinates stable.
export function sameCaptureLayout(before: Room[], after: Room[]) {
  return (
    before.length === after.length &&
    after.every((room, i) => {
      const old = before[i]!
      return (
        old.zone.id === room.zone.id &&
        old.enclosed === room.enclosed &&
        old.levelIndex === room.levelIndex &&
        old.bounds.equals(room.bounds) &&
        old.centroid.equals(room.centroid)
      )
    })
  )
}

/** What of a lamp lights its rooms: two lamps with the same key light them alike. */
export function lampKey(lamp: RoomLamp) {
  const { position, color, intensity, range, on, spot, candela, carried } = lamp
  const bounce = carried?.bounce
  return JSON.stringify([position, color.toArray(), intensity, range, on, spot, candela, bounce])
}
