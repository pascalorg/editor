import { afterEach, expect, test } from 'bun:test'
import { Box3, Scene, Vector3 } from 'three'
import { WebGPURenderer } from 'three/webgpu'
import { CALIBRATED_EMITTER, calibrateCaptureLight } from './capture-light'
import { daylightRoomContext } from './room-context'
import { RoomProbeCapture, type roomProbeBox } from './room-pmrem'
import { daylightUniforms } from './runtime'

const { emitterDisplay, ultraCloseLight, ultraRoomFill, ultraHallBounce } = daylightUniforms
const initial = [emitterDisplay.value, ultraCloseLight.value] as const
afterEach(() => {
  ;[emitterDisplay.value, ultraCloseLight.value] = initial
  ultraRoomFill.value.set(0, 0, 0, 0)
  ultraHallBounce.value = 0
})

test('a probe captures what every tier shows, and the frame gets its own light back', () => {
  emitterDisplay.value = 20
  ultraCloseLight.value = 1
  ultraRoomFill.value.set(0, 0, 2, 0.5)
  ultraHallBounce.value = 1
  const restore = calibrateCaptureLight()
  expect([emitterDisplay.value, ultraCloseLight.value]).toEqual([CALIBRATED_EMITTER, 0])
  expect(ultraRoomFill.value.toArray()).toEqual([0, 0, 0, 0])
  expect(ultraHallBounce.value).toBe(0)
  restore()
  expect([emitterDisplay.value, ultraCloseLight.value]).toEqual([20, 1])
  expect(ultraRoomFill.value.toArray()).toEqual([0, 0, 2, 0.5])
  expect(ultraHallBounce.value).toBe(1)
})

test('a glaze mirrors the lamps as bright as they show, and a new brightness is captured again', () => {
  const canvas = { width: 16, height: 16, style: {} } as HTMLCanvasElement
  const renderer = new WebGPURenderer({ canvas })
  renderer.hasInitialized = () => true
  const scene = new Scene()
  const captured: [number, number][] = []
  renderer.render = (object) => {
    if (object === scene) captured.push([emitterDisplay.value, ultraCloseLight.value])
  }
  const probes = new RoomProbeCapture(renderer, daylightRoomContext())
  const polygon = [
    [0, 0],
    [4, 0],
    [4, 5],
    [0, 5],
  ]
  const centroid = new Vector3(2, 0, 2.5)
  const bounds = new Box3(new Vector3(), new Vector3(4, 3, 5))
  const room = {
    bounds,
    portals: [],
    centroid,
    ceilingY: 3,
    enclosed: true,
    levelIndex: 0,
    zone: { polygon },
  }
  const rooms = [room] as unknown as Parameters<typeof roomProbeBox>[0][]
  const settle = () => {
    captured.length = 0
    for (let i = 0; i < 20; i++) probes.update(scene, rooms, [0], [true], 'one', false, 0.1, [0])
    return captured
  }
  const faces = (emitter: number) => Array.from({ length: 6 }, () => [emitter, 0])
  expect(settle()).toEqual(faces(4))
  expect(settle()).toEqual([])
  // An Ultra night. Its other light for the eye stays out, as on every tier.
  emitterDisplay.value = 20
  ultraCloseLight.value = 1
  probes.update(scene, rooms, [0], [true], 'one', true, 0.1, [0])
  expect(probes.hasPendingWork(rooms, [true])).toBe(true)
  expect(settle()).toEqual(faces(20))
  expect([emitterDisplay.value, ultraCloseLight.value]).toEqual([20, 1])
  expect(settle()).toEqual([])
  emitterDisplay.value = 4
  ultraCloseLight.value = 0
  expect(settle()).toEqual(faces(4))
  probes.dispose()
})
