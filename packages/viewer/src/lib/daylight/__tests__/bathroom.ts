import {
  Box3,
  BoxGeometry,
  Group,
  Mesh,
  PerspectiveCamera,
  Vector3,
  WebGPUCoordinateSystem,
} from 'three'
import { int, vec4 } from 'three/tsl'
import { applyDaylightBalance, daylightBalance } from '../daylight-balance'
import { openDimRoom } from '../dim-room'
import { ENV_INTENSITY, skyIrradiance } from '../photometry'
import { daylightRooms, type RoomLamp } from '../rooms'
import { daylightUniforms } from '../runtime'
import { createDaylightSky, WEATHER_COVER, windowSky } from '../sky'
import { solarLight, timeTargetInstant } from '../solar'
import { windowGlare } from '../window-radiance'
import { cpuSurface } from './node-cpu'
import { plane, type Shape, turned } from './screen-scene'

/**
 * A narrow bathroom with one window, over a white bath on a dark floor. A stone counter along the
 * wall on the left carries a basin, a soap bottle 7 cm wide and a tumbler.
 */
const [W, D, H, WALL] = [3.17, 3.48, 2.75, 0.16]
const [SILL, HEAD, LEFT, RIGHT] = [1.032, 2.445, 0.675, 2.485]
export const COUNTER = 0.8702

const BATH = [
  [0, 0],
  [0.775, 0],
  [0.805, 0.004],
  [0.831, 0.019],
  [0.845, 0.042],
  [0.86, 0.084],
  [0.92, 0.307],
  [0.995, 0.558],
  [1, 0.574],
  [0.989, 0.589],
  [0.978, 0.59],
  [0.952, 0.59],
  [0.941, 0.586],
  [0.936, 0.575],
  [0.918, 0.495],
  [0.874, 0.358],
  [0.805, 0.211],
  [0.75, 0.153],
  [0.695, 0.122],
  [0.585, 0.105],
  [0.42, 0.098],
  [0, 0.095],
] as const
const BASIN = [
  [0, 0],
  [0.67, 0],
  [0.745, 0.0056],
  [0.8, 0.0166],
  [0.88, 0.0463],
  [0.954, 0.0925],
  [0.993, 0.134],
  [1, 0.1444],
  [0.983, 0.148],
  [0.955, 0.148],
  [0.934, 0.136],
  [0.9, 0.1045],
  [0.85, 0.076],
  [0.79, 0.0564],
  [0.69, 0.038],
  [0.51, 0.024],
  [0.28, 0.0203],
  [0, 0.0185],
] as const
const on = (y: number, profile: readonly (readonly [number, number])[]) =>
  profile.map(([r, h]) => [r, h + y] as const)

/** The basin the bench has now: a foot of 0.78 of the rim, and a wall that is nearly straight. */
export const VESSEL = turned(
  'basin',
  [0.26, 1.873],
  [0.186, 0.262],
  on(COUNTER, [
    [0, 0.0013],
    [0.775, 0.0013],
    [0.78, -0.0002],
    [0.779, 0.001],
    [0.78, 0.00225],
    [0.8284, 0.0299],
    [0.8743, 0.05755],
    [0.9176, 0.0852],
    [0.9583, 0.11285],
    [0.9965, 0.1405],
    [1, 0.1444],
    [0.983, 0.148],
    [0.955, 0.148],
    [0.934, 0.1359],
    [0.9, 0.1045],
    [0.85, 0.07586],
    [0.79, 0.05642],
    [0.69, 0.03792],
    [0.51, 0.02404],
    [0.28, 0.02034],
    [0, 0.0185],
  ]),
)

export const props: Shape[] = [
  turned('bath', [1.58, 0.53], [0.845, 0.42], BATH),
  turned('basin', [0.26, 1.873], [0.186, 0.262], on(COUNTER, BASIN)),
  // The glass of the bottle writes no depth: the soap in it stands 4 mm off the counter.
  turned(
    'bottle',
    [0.18, 2.3],
    [0.0353, 0.0353],
    on(COUNTER, [
      [0, 0.004],
      [0.9, 0.004],
      [1, 0.007],
      [1, 0.121],
      [0, 0.121],
    ]),
  ),
  turned(
    'tumbler',
    [0.19, 1.43],
    [0.042, 0.042],
    on(COUNTER, [
      [0.8, 0.0016],
      [0.92, 0],
      [0.96, 0.004],
      [1, 0.107],
      [0.9, 0.103],
      [0.84, 0.0125],
      [0, 0.009],
    ]),
  ),
]
export const shell: Shape[] = [
  plane('floor', [0, 1, 0], 0),
  plane('ceiling', [0, -1, 0], -H),
  plane('counter', [0, 1, 0], COUNTER, ([x, , z]) => x! < 0.56 && z! > 1.17 && z! < 2.6),
  plane(
    'counter',
    [1, 0, 0],
    0.56,
    ([, y, z]) => y! > 0.42 && y! < COUNTER && z! > 1.17 && z! < 2.6,
  ),
  plane('left', [1, 0, 0], 0),
  plane('right', [-1, 0, 0], -W),
  plane('back', [0, 0, -1], -D),
  plane('window', [0, 0, 1], 0, ([x, y]) => !(x! > LEFT && x! < RIGHT && y! > SILL && y! < HEAD)),
]
export const bathroom = [...props, ...shell]

/** The two cameras its photographs were taken from. */
export function eye(pose: 'day' | 'night') {
  const [from, to, fov] = (
    {
      day: [[2.782, 1.674, 3.247], [1.395, 1.49, 1.176], 58.73],
      night: [[1.959, 1.665, 1.714], [-0.388, 1.007, 2.27], 60.1],
    } as const
  )[pose]
  const camera = new PerspectiveCamera(fov, 16 / 9, 0.1, 1000)
  camera.coordinateSystem = WebGPUCoordinateSystem
  camera.position.fromArray(from)
  camera.lookAt(new Vector3().fromArray(to))
  camera.updateMatrixWorld()
  camera.updateProjectionMatrix()
  return camera
}

const box = (min: number[], max: number[]) => {
  const size = max.map((v, i) => v - min[i]!) as [number, number, number]
  const mesh = new Mesh(new BoxGeometry(size[0], size[1], size[2]))
  mesh.position.set(min[0]! + size[0] / 2, min[1]! + size[1] / 2, min[2]! + size[2] / 2)
  mesh.updateMatrixWorld(true)
  return mesh
}

type Held = { value: unknown; isUniformNode?: boolean; isTextureNode?: boolean }
type Copied = { clone(): Copied; copy(from: Copied): void }

/** Puts back every light setting a test changes from here on, and empties the rooms. */
function keepLight() {
  const owners = [daylightUniforms, windowSky, { windowGlare }, daylightRooms]
  const nodes = owners
    .flatMap((owner) => Object.values(owner) as Held[])
    .filter((node) => node?.isUniformNode && !node.isTextureNode)
  const values = nodes.map(({ value }) =>
    typeof value === 'object' ? (value as Copied).clone() : value,
  )
  return () => {
    for (const [i, node] of nodes.entries()) {
      if (typeof node.value === 'object') (node.value as Copied).copy(values[i] as Copied)
      else node.value = values[i]
    }
    daylightRooms.build({
      bounds: new Box3(),
      levels: [],
      zones: [],
      covers: [],
      walls: [],
      openings: [],
      lamps: [],
      virtualLampsOn: false,
    })
  }
}

/**
 * Lights the room as Ultra does at midday, under a high sun that never enters it, or by `lamps` once
 * night has fallen. Call `restore` when done: this light is shared by everything that runs in the
 * process.
 */
export function lightBathroom(lamps: RoomLamp[] = []) {
  const restore = keepLight()
  const glass = new Mesh(new BoxGeometry(RIGHT - LEFT - 0.12, HEAD - SILL - 0.12, 0.02))
  glass.userData.slotId = 'glass'
  const window = new Group().add(glass)
  window.position.set((LEFT + RIGHT) / 2, (SILL + HEAD) / 2, -WALL / 2)
  window.updateMatrixWorld(true)
  daylightRooms.build({
    bounds: new Box3(new Vector3(0, 0, 0), new Vector3(W, H, D)),
    levels: [{ y: 0, building: 0 }],
    zones: [
      {
        id: 'bath',
        levelIndex: 0,
        polygon: [
          [0, 0],
          [W, 0],
          [W, D],
          [0, D],
        ],
      },
    ],
    covers: [{ object: box([-WALL, H, -WALL], [W + WALL, H + 0.2, D + WALL]), kind: 'ceiling' }],
    walls: [
      box([-WALL, 0, -WALL], [LEFT, H, 0]),
      box([RIGHT, 0, -WALL], [W + WALL, H, 0]),
      box([LEFT, 0, -WALL], [RIGHT, SILL, 0]),
      box([LEFT, HEAD, -WALL], [RIGHT, H, 0]),
      box([-WALL, 0, 0], [0, H, D]),
      box([W, 0, 0], [W + WALL, H, D]),
      box([-WALL, 0, D], [W + WALL, H, D + WALL]),
    ].map((object) => ({ object, levelIndex: 0 })),
    openings: [{ object: window, kind: 'window', id: 'window' }],
    lamps,
    virtualLampsOn: false,
  })
  daylightUniforms.cameraOutside.value = 0
  daylightRooms.softRooms.value = 1
  const summer = new Date(Date.UTC(2026, 11, 22))
  const hour = lamps.length
    ? { elevation: -20, side: 'setting' }
    : { elevation: 68, side: 'rising' }
  const instant = timeTargetInstant(summer, -42.88, 147.33, hour as never)
  const sun = solarLight(instant, -42.88, 147.33, 0)
  const sky = createDaylightSky()
  sky.update(sun, WEATHER_COVER.fair)
  const balance = daylightBalance(sun.elevation, true)
  applyDaylightBalance(balance)
  const veil = 1 - 0.5 * WEATHER_COVER.fair ** 1.6
  const key = sun.color.clone().multiplyScalar(3.4 * balance.sunBoost * sun.strength * veil)
  daylightRooms.updateSky(
    (d) => sky.radianceCpu(d).multiplyScalar(ENV_INTENSITY),
    sun.direction,
    sun.color,
    3.4 * balance.sunBoost * sun.strength * veil,
  )
  const [r, g, b] = skyIrradiance((d) => sky.radianceCpu(d)).toArray()
  const irradiance = daylightRooms.meter(0, 0.2126 * r! + 0.7152 * g! + 0.0722 * b!)
  const { stops } = openDimRoom(daylightRooms, 0, irradiance, 1)
  return { irradiance, stops, balance, sky, sun: { direction: sun.direction, key }, restore }
}

/** Irradiance of a surface by the light of the room, with or without the fill of its lower half. */
export function roomLight(low: boolean) {
  const node = vec4(daylightRooms.lightingNode(int(0)).xyz, 1).context({ lowRoomFill: low })
  const run = cpuSurface(node as never)
  return (p: readonly number[], n: readonly number[]) => run([...p], [...n]).slice(0, 3)
}
