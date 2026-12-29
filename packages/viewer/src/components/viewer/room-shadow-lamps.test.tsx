import { expect, spyOn, test } from 'bun:test'
import { create } from '@react-three/test-renderer'
import { Color, type SpotLight, Vector3 } from 'three'
import { daylightRooms } from '../../lib/daylight/rooms'
import { ActiveRoomShadowLamps } from './room-shadow-lamps'

test('a shadow spot reaches as far as its lamp, with its depth range to match', async () => {
  const lamp = (x: number, range: number) => ({
    position: new Vector3(x, 14, 0),
    color: new Color('#ffd9a0'),
    range,
    intensity: 10,
    on: true,
  })
  const rooms = daylightRooms.rooms
  const enclosed = spyOn(daylightRooms, 'isEnclosedAt').mockReturnValue({ room: 0, inside: true })
  const renderer = await create(
    <ActiveRoomShadowLamps casters={{ current: 0 }} enabled fallback={{ current: [] }} />,
    {
      gl: {
        antialias: false,
        backend: {
          isWebGPUBackend: true,
          device: {
            limits: { maxSampledTexturesPerShaderStage: 32, maxSamplersPerShaderStage: 16 },
          },
        },
      },
    } as Parameters<typeof create>[1],
  )
  const reaches = async (...ranges: number[]) => {
    daylightRooms.rooms = [
      { levelIndex: 0, lamps: ranges.map((range, i) => lamp(i * 5, range)) },
    ] as typeof rooms
    await renderer.advanceFrames(1, 0.016)
    return renderer.scene
      .findAllByType('SpotLight')
      .map((light) => light.instance as SpotLight)
      .sort((a, b) => a.position.x - b.position.x)
      .map(({ distance, shadow: { camera } }) => {
        // The matrix is what the map is drawn with: it must agree with the planes.
        const [c, d] = [
          camera.projectionMatrix.elements[10]!,
          camera.projectionMatrix.elements[14]!,
        ]
        expect(d / (c - 1)).toBeCloseTo(camera.near, 4)
        return [distance, camera.near, camera.far]
      })
  }
  try {
    // Home lamps keep the planes they had; a chandelier's reach is no longer cut at 16 m.
    expect(await reaches(5.5, 16, 24)).toEqual([
      [5.5, 0.25, 5.5],
      [16, 0.25, 16],
      [24, 0.375, 24],
    ])
  } finally {
    enclosed.mockRestore()
    daylightRooms.rooms = rooms
    await renderer.unmount()
  }
})
