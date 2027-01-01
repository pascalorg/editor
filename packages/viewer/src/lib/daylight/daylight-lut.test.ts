import { expect, test } from 'bun:test'
import { Box3, Color, type DataTexture, FloatType, RGBAFormat, Vector3 } from 'three'
import { roomProbeBindings } from './room-pmrem'
import { daylightRooms, RoomLighting, type RoomSceneInput } from './rooms'

function input(): RoomSceneInput {
  return {
    bounds: new Box3(new Vector3(0, 0, 0), new Vector3(5, 3, 5)),
    levels: [{ y: 0.1, building: 0 }],
    zones: [
      {
        id: 'one',
        levelIndex: 0,
        polygon: [
          [0, 0],
          [5, 0],
          [5, 5],
          [0, 5],
        ],
      },
    ],
    covers: [],
    walls: [],
    openings: [],
    lamps: [
      {
        position: new Vector3(2, 2, 2),
        intensity: 10,
        range: 6,
        color: new Color(1, 0.9, 0.8),
        on: true,
      },
    ],
    virtualLampsOn: false,
  }
}

test('float tables stay bit exact across level, lighting, GI and staged room changes', () => {
  const rooms = new RoomLighting()
  const lut = rooms.map.lut
  const binding = lut.forRenderer({})
  const node = binding.node
  const verify = () => {
    binding.sync()
    const texture = node.value as DataTexture
    expect(texture.format).toBe(RGBAFormat)
    expect(texture.type).toBe(FloatType)
    const data = texture.image.data as Float32Array
    let base = 0
    for (const source of [rooms.map.u.index, rooms.map.u.levels, rooms['u'].data, binding.probes]) {
      const expected = source.value.image.data
      expect(data.subarray(base, base + expected.length)).toEqual(expected)
      base += expected.length
    }
    return texture
  }
  rooms.build(input())
  const map = verify()
  const version = map.version
  const data = map.image.data
  rooms.map.setPresentation([0.3], [false], [true])
  expect(verify()).toBe(map)
  expect(map.version).toBe(version + 1)
  rooms.map.setPresentation([0.3], [false], [true])
  verify()
  expect(map.version).toBe(version + 1)
  expect(rooms.setLampStates(() => false)).toBe(true)
  verify()
  rooms.markRoomGIPublished(0)
  verify()
  rooms.resetGI()
  verify()
  expect(map.image.data).toBe(data)
  expect(map.version).toBe(version + 4)
  const job = rooms.prepare(input())
  while (!job.advance()) {}
  verify()
  expect(map.version).toBe(version + 4)
  job.commit()
  expect(verify()).toBe(map)
  expect(map.version).toBe(version + 5)
  rooms.dispose()
})

test('probe publication, eviction and resizing stay renderer-local without stale or idle uploads', () => {
  const a = {},
    b = {}
  const first = daylightRooms.map.lut.forRenderer(a)
  const second = daylightRooms.map.lut.forRenderer(b)
  const probes = roomProbeBindings(a)
  const other = roomProbeBindings(b)
  const probe = {
    box: new Box3(new Vector3(-2, 1, -3), new Vector3(3, 4, 5)),
    origin: new Vector3(1, 2, 3),
  }
  const header = (binding: typeof first, index: number) => {
    binding.sync()
    const texels = (binding.node.value as DataTexture).image.data as Float32Array
    const base = binding['offsets'].probes.value * 4 + 12 * index
    return Array.from(texels.subarray(base, base + 12))
  }
  probes.reset(2, 2)
  other.reset(2, 2)
  probes.publish(1, 1, probe)
  const expected = [-2, 1, -3, 2, 3, 4, 5, 0, 1, 2, 3, 0]
  const empty = Array(12).fill(0)
  expect(header(first, 1)).toEqual(expected)
  expect(header(second, 1)).toEqual(empty)
  expect(first.node.value).not.toBe(second.node.value)
  const texture = first.node.value
  const version = texture.version
  for (let i = 0; i < 120; i++) first.sync()
  expect(texture.version).toBe(version)
  probes.unpublish(1)
  expect(header(first, 1)).toEqual(empty)
  expect(first.node.value).toBe(texture)
  let disposed = 0
  texture.addEventListener('dispose', () => disposed++)
  probes.reset(3000, 2)
  probes.publish(2999, 1, probe)
  expect(header(first, 2999)).toEqual(expected)
  expect(first.node.value.image.height).toBeLessThanOrEqual(2048)
  expect(disposed).toBe(1)
  probes.reset(2, 2)
  expect(header(first, 1)).toEqual(empty)
  probes.reset(0, 0)
  other.reset(0, 0)
})
