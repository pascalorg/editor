import { expect, test } from 'bun:test'
import { type MapRoom, type MapWalls, RoomMap } from './room-map'

function rectangle(x: number, z: number, w: number, h: number): MapRoom['polygon'] {
  return [
    [x, z],
    [x + w, z],
    [x + w, z + h],
    [x, z + h],
  ]
}

test('wall bands block outward growth and preserve the horizontal tie break on either storey', () => {
  const map = new RoomMap()
  const levels = [0, 3].map((y) => ({ building: 0, y }))
  const rooms = levels.flatMap((_, level) => [
    { level, polygon: rectangle(0, 0, 2, 5) },
    { level, polygon: rectangle(2.1, 0, 2, 5) },
  ])
  try {
    map.build(levels, rooms, undefined, [
      { level: 1, triangles: [1.9, 0, 2, 0, 2, 5, 1.9, 0, 2, 5, 1.9, 5] },
    ])
    for (const z of [0.05, 1.55, 1.65, 3.15, 3.25, 4.95]) {
      expect(map.roomAt(2.05, 1, z)).toBe(0)
      expect(map.roomAt(2.05, 4, z)).toBe(3)
    }
  } finally {
    map.dispose()
  }
})

test('incremental strips and textures match a fresh multi-storey build after mutable room and wall edits', () => {
  const levels = [0, 3, 6, 9].map((y) => ({ building: 0, y }))
  const hole = rectangle(1, 1, 2, 2)
  const rooms: MapRoom[] = [
    { level: 0, ceilingY: 6, polygon: rectangle(-2, -2, 9, 9), holes: [hole] },
    { level: 1, polygon: rectangle(4, 1, 2, 3) },
    { level: 2, polygon: rectangle(0, 0, 4, 5) },
    { level: 3, polygon: rectangle(0, 0, 5, 5) },
  ]
  const triangles = new Float64Array([3.9, 0, 4.1, 0, 4.1, 5, 3.9, 0, 4.1, 5, 3.9, 5])
  const walls: MapWalls[] = [{ level: 2, triangles }]
  // An edited wall is triangulated again: an array never changes once a map has read it.
  const editWall = (at: number, value: number) => {
    const edited = Float64Array.from(walls[0]!.triangles)
    edited[at] = value
    walls[0]!.triangles = edited
  }
  const maps: RoomMap[] = []
  function build(previous?: RoomMap) {
    const map = new RoomMap()
    maps.push(map)
    const strips: Uint16Array[] = []
    let last: object | undefined
    const steps = map.buildSteps(
      levels,
      rooms,
      ({ cells, revision }) => {
        if (revision !== last) strips.push(cells.slice())
        last = revision
      },
      walls,
      previous,
    )
    while (!steps.next().done) {}
    const textures = [map.u.index, map.u.levels, map.u.atlas].map(({ value }) => {
      const { data } = value.image
      return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
    })
    return { map, strips, textures }
  }
  try {
    const first = build()
    const warm = build(first.map)
    expect(warm.map.builtRows).toBe(0)
    expect(warm.map.reusedRows).toBe(first.map.builtRows)
    expect(warm.strips).toEqual(first.strips)
    expect(warm.textures).toEqual(first.textures)

    // The dependency snapshot must not alias an input, round it or ignore ring boundaries.
    hole[0]![0] += Number.EPSILON
    const small = build(warm.map)
    expect(small.map.builtRows).toBeGreaterThan(0)
    expect(small.map.reusedRows).toBeGreaterThan(0)
    // One ulp in one coordinate of a wall builds its tiles again.
    editWall(7, triangles[7]! + 2 ** -50)
    const nudged = build(small.map)
    expect(nudged.map.builtRows).toBeGreaterThan(0)
    expect(nudged.map.reusedRows).toBeGreaterThan(0)
    walls[0]!.triangles = triangles
    hole[0]![0] = 2
    hole[3]![0] = 2
    editWall(2, 4.6)
    rooms[1]!.polygon = rectangle(3, 1, 3, 3)
    const edited = build(small.map)
    const fresh = build()
    expect(edited.map.reusedRows).toBeGreaterThan(0)
    expect(edited.strips).toEqual(fresh.strips)
    expect(edited.textures).toEqual(fresh.textures)
    expect(edited.textures).not.toEqual(first.textures)
    expect(edited.map.roomAt(1.5, 4, 2)).toBe(0)
    expect(edited.map.roomAt(3.5, 4, 2)).toBe(1)
  } finally {
    for (const map of maps) map.dispose()
  }
})

test('a finished map keeps no copy of the wall triangles it read', () => {
  const triangles = new Float64Array(6 * 20_000)
  for (let at = 0; at < triangles.length; at += 6) {
    triangles.set([1, 0, 1.1, 0, 1.1, 4 + at / 1e6], at)
  }
  const map = new RoomMap()
  try {
    map.build([{ building: 0, y: 0 }], [{ level: 0, polygon: rectangle(0, 0, 4, 5) }], undefined, [
      { level: 0, triangles },
    ])
    expect(map.builtRows).toBeGreaterThan(1)
    const caches = map as unknown as Record<'tiles' | 'wallBuckets', Map<unknown, object>>
    let bytes = 0
    for (const cache of [caches.tiles, caches.wallBuckets])
      for (const value of [...cache.values()].flatMap(Object.values)) {
        if (ArrayBuffer.isView(value) && value !== triangles) bytes += value.byteLength
      }
    expect(bytes).toBeGreaterThan(0)
    expect(bytes).toBeLessThan(triangles.byteLength)
  } finally {
    map.dispose()
  }
})
