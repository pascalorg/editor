import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { useScene } from '@pascal-app/core'
import { useThree } from '@react-three/fiber'
import { create } from '@react-three/test-renderer'
import { Color, type PerspectiveCamera, type SpotLight, Vector3 } from 'three'
import { vec3 } from 'three/tsl'
import { daylightRooms } from '../../lib/daylight/rooms'
import { daylightUniforms } from '../../lib/daylight/runtime'
import { scenePendingWork } from '../../lib/perf-pending-work'
import useViewer from '../../store/use-viewer'
import { Lights } from './lights'
import { SceneAtmosphere, type SceneAtmosphereSource } from './scene-atmosphere'

const night = {
  skyRadiance: () => vec3(1),
  reflectionRadiance: () => vec3(1),
  fogRadiance: () => vec3(1),
  environmentNode: vec3(1),
  sunDirection: new Vector3(0.4, -0.8, 0.4),
  sunColor: new Color(1, 1, 1),
  sunIntensity: 0,
  moonDirection: new Vector3(0, -1, 0),
  moonColor: new Color(1, 1, 1),
  moonIntensity: 0,
  skyColor: new Color(1, 1, 1),
  groundColor: new Color(1, 1, 1),
  hemisphereIntensity: 0,
  ambientIntensity: 0,
  exposure: 1,
  fogStart: 50,
  fogEnd: 100,
  whiteBalance: new Vector3(1, 1, 1),
  elevation: -60,
  shadow: { mapSize: 1024, bias: -0.0005, normalBias: 0.08, radius: 2 },
} satisfies SceneAtmosphereSource
const wideDevice = {
  gl: {
    antialias: false,
    backend: {
      isWebGPUBackend: true,
      device: {
        limits: { maxSampledTexturesPerShaderStage: 32, maxSamplersPerShaderStage: 16 },
      },
    },
  },
} as Parameters<typeof create>[1]

let viewer: ReturnType<typeof useViewer.getState>
let scene: ReturnType<typeof useScene.getState>
beforeEach(() => {
  viewer = useViewer.getState()
  scene = useScene.getState()
  useScene.setState({ nodes: {}, dirtyNodes: new Set() })
})
afterEach(() => {
  daylightUniforms.ultraCloseLight.value = 0
  useViewer.setState(viewer, true)
  useScene.setState(scene, true)
})

/** Backs away from a lamp on a coffee table, facing it, under brighter ceiling lamps behind the eye. */
async function backAway(ultra: boolean, stopHalfway = false) {
  useViewer.setState({ renderQuality: ultra ? 'ultra' : 'high' })
  daylightUniforms.ultraCloseLight.value = Number(ultra)
  const lamp = (x: number, y: number, z: number, intensity: number) => ({
    itemId: `${x}:${z}`,
    position: new Vector3(x, y, z),
    color: new Color(1, 1, 1),
    range: 6,
    intensity,
    on: true,
  })
  const table = lamp(0, 0.9, 0, 6.97)
  const { levels, rooms } = daylightRooms
  const enclosed = spyOn(daylightRooms, 'isEnclosedAt').mockReturnValue({ room: 0, inside: true })
  daylightRooms.levels = [{ y: 0, building: 0 }]
  daylightRooms.rooms = [
    { levelIndex: 0, lamps: [table, ...[-3, 0, 3].map((x) => lamp(x, 3, 9, 11))] },
  ] as unknown as typeof rooms
  let camera!: PerspectiveCamera
  function Eye() {
    camera = useThree((state) => state.camera as PerspectiveCamera)
    return null
  }
  const renderer = await create(
    <>
      <Eye />
      <SceneAtmosphere source={night} />
      <Lights />
    </>,
    wideDevice,
  )
  try {
    const spots = () =>
      renderer.scene.findAllByType('SpotLight').map((light) => light.instance as SpotLight)
    const pools = () =>
      new Map(
        spots()
          .filter((spot) => spot.intensity > 0)
          .map((spot) => [`${spot.position.x}:${spot.position.z}`, spot.intensity]),
      )
    let before: Map<string, number> | undefined
    let jump = 0
    let halfway = 0
    const pool: number[] = []
    for (let distance = 1.2; distance <= 12; distance += 0.05) {
      camera.position.set(0, 1.6, distance)
      camera.lookAt(table.position)
      await renderer.advanceFrames(1, 1 / 30)
      const now = pools()
      if (before)
        for (const id of new Set([...before.keys(), ...now.keys()]))
          jump = Math.max(jump, Math.abs((now.get(id) ?? 0) - (before.get(id) ?? 0)))
      before = now
      pool.push(now.get('0:0') ?? 0)
      const fading = [...now.values()].some((level) => level !== 7 && level !== table.intensity)
      expect(scenePendingWork.size).toBe(Number(fading))
      halfway += Number(fading)
      if (stopHalfway && fading) break
    }
    return { pool, jump, halfway, visible: spots().every((spot) => spot.visible) }
  } finally {
    enclosed.mockRestore()
    daylightRooms.levels = levels
    daylightRooms.rooms = rooms
    await renderer.unmount()
  }
}

test('on Ultra a table lamp keeps its pool while the camera backs away from it', async () => {
  const { pool, jump, visible } = await backAway(true)
  expect(Math.min(...pool)).toBeCloseTo(6.97)
  expect(jump).toBeLessThan(0.9)
  expect(visible).toBe(true)
})

test('on High a lamp that loses its spot fades out', async () => {
  const { pool, jump } = await backAway(false)
  expect(pool[0]).toBeCloseTo(6.97)
  expect(pool.at(-1)).toBe(0)
  expect(pool.some((level) => level > 1 && level < 6)).toBe(true)
  expect(jump).toBeLessThan(0.9)
})

test('a picture waits for a fade to end, and a view that goes away leaves nothing to wait for', async () => {
  expect((await backAway(false)).halfway).toBeGreaterThan(20)
  expect(scenePendingWork.size).toBe(0)
  expect((await backAway(false, true)).halfway).toBe(1)
  expect(scenePendingWork.size).toBe(0)
})
