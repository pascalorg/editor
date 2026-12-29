import { afterEach, expect, test } from 'bun:test'
import { Box3, Scene, Vector3 } from 'three'
import { WebGPURenderer } from 'three/webgpu'
import { daylightRoomContext } from './room-context'
import { RoomProbeCapture, type roomProbeBox } from './room-pmrem'
import { daylightUniforms } from './runtime'

const { ultraRoomFill } = daylightUniforms
const DIM: [number, number, number, number] = [0, 0, 3.25, 2]
const BRIGHT: [number, number, number, number] = [0, 0, 0, 0]
afterEach(() => ultraRoomFill.value.set(0, 0, 0, 0))

const rooms = [0, 10].map((x) => ({
  bounds: new Box3(new Vector3(x - 2, 0, 0), new Vector3(x + 2, 3, 5)),
  portals: [],
  centroid: new Vector3(x, 0, 3),
  ceilingY: 3,
  enclosed: true,
  levelIndex: 0,
  zone: { polygon: [0, 1, 1, 0].map((side, i) => [x - 2 + side * 4, i < 2 ? 0 : 5]) },
})) as unknown as Parameters<typeof roomProbeBox>[0][]

/** Walks a camera between two rooms and lists each reflection captured, with the fill it shows. */
function walk() {
  const canvas = { width: 16, height: 16, style: {} } as HTMLCanvasElement
  const renderer = new WebGPURenderer({ canvas })
  renderer.hasInitialized = () => true
  const scene = new Scene()
  const captures: { room: number; fill: number[] }[] = []
  let faces: string[] = []
  renderer.render = (object, camera) => {
    if (object !== scene) return
    const fill = ultraRoomFill.value.toArray()
    if (renderer.getActiveCubeFace() === 0) faces = []
    faces.push(fill.join())
    if (faces.length < 6) return
    expect(new Set(faces).size).toBe(1)
    captures.push({ room: camera.parent!.position.x / 10, fill })
  }
  const probes = new RoomProbeCapture(renderer, daylightRoomContext())
  const frame = (room: number) =>
    probes.update(scene, rooms, [0], [true], 'stable', false, 0.1, [room, 1 - room])
  return {
    /** The fill eases to `fill` over a few frames, then the view stays until nothing is pending. */
    enter(room: number, fill: number[]) {
      const from = ultraRoomFill.value.toArray()
      for (const step of [0.4, 0.8, 1]) {
        const [x, y, z, w] = from.map((v, i) => v + (fill[i]! - v) * step)
        ultraRoomFill.value.set(x!, y!, z!, w!)
        frame(room)
      }
      let frames = 0
      while (probes.hasPendingWork(rooms, [true]) && frames < 60) {
        frame(room)
        frames++
      }
      expect(frames).toBeLessThan(60)
      return captures.splice(0)
    },
    dispose: () => probes.dispose(),
  }
}

test('metal mirrors a room with the fill it is drawn with, captured once per room entered', () => {
  const view = walk()
  expect(view.enter(0, DIM)).toEqual([
    { room: 0, fill: DIM },
    { room: 1, fill: DIM },
  ])
  expect(ultraRoomFill.value.toArray()).toEqual(DIM)
  // The other room was captured from here, in the fill of this one.
  expect(view.enter(1, BRIGHT)).toEqual([{ room: 1, fill: BRIGHT }])
  expect(view.enter(0, DIM)).toEqual([])
  expect(view.enter(1, BRIGHT)).toEqual([])
  view.dispose()
})

test('a fill that drifts with the time of day leaves the reflections alone', () => {
  const view = walk()
  view.enter(0, DIM)
  expect(view.enter(0, [0, 0, 3.2, 1.97])).toEqual([])
  view.dispose()
})

test('below Ultra a room is captured once, without fill', () => {
  const view = walk()
  expect(view.enter(0, BRIGHT)).toHaveLength(2)
  for (const room of [1, 0, 1]) expect(view.enter(room, BRIGHT)).toEqual([])
  view.dispose()
})
