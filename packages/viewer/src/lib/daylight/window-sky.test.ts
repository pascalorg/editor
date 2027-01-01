import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { Box3, BoxGeometry, Color, Group, Mesh, Vector3 } from 'three'
import { int, vec4 } from 'three/tsl'
import { cpuNode, cpuSurface } from './__tests__/node-cpu'
import { compileWgsl } from './__tests__/wgsl-cpu'
import { applyDaylightBalance, daylightBalance } from './daylight-balance'
import { ENV_INTENSITY, indoorEV } from './photometry'
import { daylightRooms, type RoomSceneInput } from './rooms'
import { daylightUniforms } from './runtime'
import { createDaylightSky, paneTintNode, WEATHER_COVER, windowSky } from './sky'
import { solarLight, timeTargetInstant } from './solar'
import { MIRRORED_WINDOW_WGSL } from './ultra-sdf-trace'

type Vec = [number, number, number]
const lum = ([r, g, b]: number[]) => 0.2126 * r! + 0.7152 * g! + 0.0722 * b!
const { cameraOutside } = daylightUniforms
const { softRooms, skyPatch } = daylightRooms
const tier = [softRooms.value, skyPatch.value] as const

const EMPTY: RoomSceneInput = {
  bounds: new Box3(new Vector3(0, 0, 0), new Vector3(8, 2.7, 4)),
  levels: [{ y: 0, building: 0 }],
  zones: [],
  covers: [],
  walls: [],
  openings: [],
  lamps: [],
  virtualLampsOn: false,
}
/** A box from its lowest to its highest corner. */
function box(min: Vec, max: Vec) {
  const size = max.map((v, i) => v - min[i]!) as Vec
  const mesh = new Mesh(new BoxGeometry(...size))
  mesh.position.set(...(min.map((v, i) => v + size[i]! / 2) as Vec))
  mesh.updateMatrixWorld(true)
  return mesh
}
function westWindow() {
  const glass = new Mesh(new BoxGeometry(0.02, 1.2, 1.6))
  glass.userData.slotId = 'glass'
  const window = new Group().add(glass)
  window.position.set(-0.05, 1.5, 2)
  window.updateMatrixWorld(true)
  return window
}
const lamp = (itemId: string, x: number, z: number) => ({
  itemId,
  position: new Vector3(x, 2.2, z),
  color: new Color(1, 0.62, 0.27),
  intensity: 6,
  range: 5,
  on: true,
})

const WEST = 0
const EAST = 1
const WINDOW_LAMPS = 'west'
/** Two 4 × 4 m rooms with a doorway between them at x = 4. Only the west one has a window. */
function build() {
  daylightRooms.build({
    ...EMPTY,
    zones: [0, 4].map((x) => ({
      id: `room-${x}`,
      levelIndex: 0,
      polygon: [
        [x, 0],
        [x + 4, 0],
        [x + 4, 4],
        [x, 4],
      ],
    })),
    covers: [{ object: box([-0.1, 2.7, -0.1], [8.1, 2.9, 4.1]), kind: 'ceiling' }],
    walls: [
      box([-0.1, 0, -0.1], [8.1, 2.7, 0]),
      box([-0.1, 0, 4], [8.1, 2.7, 4.1]),
      box([8, 0, 0], [8.1, 2.7, 4]),
      box([3.95, 0, 0], [4.05, 2.7, 1.5]),
      box([3.95, 0, 2.5], [4.05, 2.7, 4]),
      box([-0.1, 0, 0], [0, 0.9, 4]),
      box([-0.1, 2.1, 0], [0, 2.7, 4]),
      box([-0.1, 0.9, 0], [0, 2.1, 1.2]),
      box([-0.1, 0.9, 2.8], [0, 2.1, 4]),
    ].map((object) => ({ object, levelIndex: 0 })),
    openings: [{ object: westWindow(), kind: 'window', id: 'window' }],
    lamps: [lamp(WINDOW_LAMPS, 3.4, 0.6), lamp('east', 7, 1)],
  })
}

const sky = createDaylightSky()
/**
 * What the atmosphere does for a sun this high: the balance, then the light of the windows. The
 * sun sets behind the house, in the east.
 */
function setSun(elevation: number, ultra: boolean) {
  const day = new Date(Date.UTC(2026, 2, 20))
  const at = timeTargetInstant(day, 0, 0, { elevation, side: 'setting' })
  const sun = solarLight(at, 0, 0, Math.PI)
  sky.update(sun, WEATHER_COVER.cloudy)
  applyDaylightBalance(daylightBalance(sun.elevation, ultra))
  daylightRooms.updateSky(
    (dir) => sky.radianceCpu(dir).multiplyScalar(ENV_INTENSITY),
    sun.direction,
    sun.color,
    0.1,
  )
}
/** The same hour with no treatment of the sky a window lets in. */
function plainSky(elevation: number, ultra: boolean) {
  setSun(elevation, ultra)
  const { light, pane, fill, glaze } = windowSky
  for (const { value } of [light, pane]) value.setRGB(1, 1, 1)
  for (const gain of [fill, glaze]) gain.value = 1
  daylightRooms.updateSky(...daylightRooms['lastSky']!)
}
/** What `light` owes to the lamps and to the sky. */
function shares(light: () => number[]) {
  const both = light()
  const [sample, sunDir, color, irradiance] = daylightRooms['lastSky']!
  daylightRooms.updateSky(() => new Color(0, 0, 0), sunDir, color, 0)
  const lamps = light()
  daylightRooms.updateSky(sample, sunDir, color, irradiance)
  return { lamps, sky: both.map((v, i) => v - lamps[i]!) }
}

/** The light of a room as the scene pass computes it from the tables and uniforms of now. */
const light = (room: number, position: Vec, normal: Vec) =>
  cpuSurface(vec4(daylightRooms.lightingNode(int(room)).xyz, 1))(position, normal).slice(0, 3)
beforeAll(build)
beforeEach(() => {
  cameraOutside.value = 0
  softRooms.value = 1
  skyPatch.value = 3
  daylightRooms.setLampStates(() => true)
})
afterAll(() => {
  cameraOutside.value = 1
  ;[softRooms.value, skyPatch.value] = tier
  setSun(0, false)
  daylightRooms.build(EMPTY)
})

const floor = () => light(WEST, [1.2, 0, 2], [0, 1, 0])
const wall = () => light(WEST, [2, 1.4, 4], [0, 0, -1])
const everywhere = () => [
  floor(),
  wall(),
  light(WEST, [2, 2.7, 2], [0, -1, 0]),
  light(EAST, [5, 0, 2], [0, 1, 0]),
  [daylightRooms.meter(WEST, 0.3)],
  daylightRooms.roomIlluminant(WEST, new Color(0.3, 0.4, 0.6), 0.4)!.toArray(),
]

describe('the sky a window lets into a room', () => {
  test('colours it blue at dusk against its warm lamps, on Ultra', () => {
    plainSky(-4, true)
    const plain = shares(floor)
    setSun(-4, true)
    const dusk = shares(floor)
    expect(dusk.lamps).toEqual(plain.lamps)
    const gain = lum(dusk.sky) / lum(plain.sky)
    expect(gain).toBeGreaterThan(2)
    expect(gain).toBeLessThan(3)
    // Blue hour, from a violet palette.
    const [r, g, b] = plain.sky
    expect(g!).toBeLessThan(r!)
    const [red, green, blue] = dusk.sky
    expect(green!).toBeGreaterThan(red! * 1.2)
    expect(blue!).toBeGreaterThan(green! * 1.1)
    expect(b!).toBeGreaterThan(r!)
    // The meter sees it too, so the exposure answers.
    const metered = daylightRooms.meter(WEST, 0)
    plainSky(-4, true)
    expect(metered).toBeGreaterThan(daylightRooms.meter(WEST, 0) * 1.02)
  })

  test('is exactly as it was by night, by day, below Ultra and from outside', () => {
    for (const [elevation, ultra, outside] of [
      [-20, true, 0],
      [-14, true, 0],
      [-10, true, 0],
      [7, true, 0],
      [60, true, 0],
      [-14, false, 0],
      [-4, false, 0],
      [60, false, 0],
    ] as const) {
      cameraOutside.value = outside
      setSun(elevation, ultra)
      const treated = everywhere()
      plainSky(elevation, ultra)
      expect(treated).toEqual(everywhere())
    }
    // The dusk light in the rooms keeps its colour outside, without the gain.
    cameraOutside.value = 1
    setSun(-4, true)
    const seen = everywhere()
    windowSky.fill.value = 1
    expect(everywhere()).toEqual(seen)
  })

  test('gains nothing in a room without lamps, where the exposure opens up for it', () => {
    setSun(-4, true)
    daylightRooms.setLampStates(() => false)
    const unlit = floor()
    windowSky.fill.value = 1
    expect(floor()).toEqual(unlit)
  })

  test('never makes dusk brighter than the evening before it', () => {
    const exposed = (elevation: number) => {
      setSun(elevation, true)
      return lum(floor()) * 2 ** indoorEV(daylightRooms.meter(WEST, 0))
    }
    const evening = exposed(4)
    for (const elevation of [2, 0, -2, -4, -6, -8, -10])
      expect(exposed(elevation)).toBeLessThan(evening * 1.05)
    daylightRooms.setLampStates(() => false)
    let last = Number.POSITIVE_INFINITY
    for (const elevation of [4, 2, 0, -2, -4, -6, -8, -10]) {
      const next = exposed(elevation)
      expect(next).toBeLessThan(last)
      last = next
    }
  })

  test('leaves the lamplight through a doorway alone, and less of a step than by day', () => {
    setSun(-4, true)
    // By the door the unlit room has no light but what its lit neighbour sends.
    daylightRooms.setLampStates(({ itemId }) => itemId === WINDOW_LAMPS)
    const beyond = () => light(EAST, [5, 0, 2], [0, 1, 0])
    const treated = beyond()
    windowSky.fill.value = 1
    expect(beyond()).toEqual(treated)

    const step = () => {
      const [here, there] = [WEST, EAST].map((side) => light(side, [4, 0, 2], [0, 1, 0]))
      return Math.abs(lum(here!) / lum(there!) - 1)
    }
    const steps = [WINDOW_LAMPS, 'east'].map((lit) => {
      daylightRooms.setLampStates(({ itemId }) => itemId === lit)
      setSun(-4, true)
      return step()
    })
    daylightRooms.setLampStates(() => true)
    setSun(45, true)
    for (const dusk of steps) expect(dusk).toBeLessThan(step())
  })
})

test('blue hour turns the violet sky blue, and leaves the afterglow warm', () => {
  const tint = cpuNode({}, () => paneTintNode())
  setSun(-4, true)
  const seen = (x: number) => {
    const raw = sky.radianceCpu(new Vector3(x, 0.05, 0)).toArray()
    return { raw, blue: raw.map((v, i) => v * tint({})[i]!) }
  }
  const away = seen(-1)
  expect(away.raw[1]!).toBeLessThan(away.raw[0]!)
  expect(away.blue[0]!).toBeLessThan(away.blue[1]!)
  expect(away.blue[1]!).toBeLessThan(away.blue[2]!)
  const sunset = seen(1)
  expect(sunset.blue[0]!).toBeGreaterThan(sunset.blue[1]! * 1.1)
})

test('the night in a window is near black in lamplight, and untouched from outside', () => {
  const tint = cpuNode({}, () => paneTintNode())
  setSun(-14, true)
  expect(tint({})).toEqual([1, 1, 1])
  setSun(-20, true)
  // White balanced for lamps, which nearly doubles the blue of the sky.
  const seen = [0.006, 0.008, 0.021].map((v, i) => v * [0.85, 1, 1.49][i]! * tint({})[i]!)
  expect(Math.max(...seen) / Math.min(...seen)).toBeLessThan(1.6)
  expect(Math.max(...seen)).toBeLessThan(0.02)
  cameraOutside.value = 1
  expect(tint({})).toEqual([1, 1, 1])
})

describe('the window in a wet glaze', () => {
  const { mirroredWindow } = compileWgsl(MIRRORED_WINDOW_WGSL)
  const gain = (glaze: number, fresnel = 0.078, rough = 0.06, indoors = 1) =>
    mirroredWindow!(glaze, fresnel, rough, indoors) as number

  test('is brighter at dusk only', () => {
    const at = (elevation: number, ultra = true) =>
      gain(daylightBalance(elevation, ultra).glazeGain)
    expect(at(-4)).toBeGreaterThan(4)
    for (const elevation of [-90, -20, -14, -9, 2, 6, 60]) expect(at(elevation)).toBe(1)
    for (let elevation = -90; elevation <= 90; elevation += 3) expect(at(elevation, false)).toBe(1)
  })

  test('never outshines the window itself, however grazing the view', () => {
    let last = 0
    for (let fresnel = 0.02; fresnel <= 1; fresnel += 0.02) {
      const mirrored = fresnel * gain(6, fresnel)
      expect(mirrored).toBeGreaterThan(last)
      expect(mirrored).toBeLessThanOrEqual(1)
      last = mirrored
    }
    expect(gain(6, 1)).toBe(1)
  })

  test('stays as it was in satin and from outside', () => {
    expect(gain(6, 0.04, 0.56)).toBe(1)
    expect(gain(6, 0.078, 0.06, 0)).toBe(1)
  })
})
