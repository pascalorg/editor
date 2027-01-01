import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { Color, Vector3 } from 'three'
import { float, vec3 } from 'three/tsl'
import type { Node } from 'three/webgpu'
import { cpuNode } from './__tests__/node-cpu'
import {
  band,
  type CityFragment,
  cityLamps,
  cityLight,
  cityRadiance,
  pulse,
  ultraCityLight,
  updateCityLight,
} from './city-facade'
import { schematicWindowLight } from './city-windows'
import type { DaylightAtmosphereSource } from './look'
import { daylightRooms } from './rooms'
import { daylightUniforms, setActiveDaylightAtmosphere } from './runtime'

const {
  ultraNightGlow,
  ultraCloseLight,
  emitterExpInv,
  cameraOutside,
  ultraSkyScale,
  ultraWindowGain,
} = daylightUniforms
const scalars = [
  ultraNightGlow,
  ultraCloseLight,
  emitterExpInv,
  cameraOutside,
  ultraSkyScale,
  ultraWindowGain,
]
const saved = scalars.map((node) => node.value)
beforeEach(() => {
  ultraCloseLight.value = 1
  cameraOutside.value = 1
  ultraSkyScale.value = 1
  cityLight.sunDirection.value.copy(SUN)
  cityLight.sun.value.set(2.6, 2.1, 1.5)
  cityLight.sky.value.set(0.19, 0.21, 0.24)
  cityLight.lamp.value.set(1, 1, 1)
  cityLight.haze.value = 0
})
afterEach(() => {
  scalars.forEach((node, i) => {
    node.value = saved[i]!
  })
})

/** A low afternoon sun, square on one wall. */
const SUN = new Vector3(1, 0.27, 0).normalize()
const LIT = [1, 0, 0]
const SHADED = [0, 0, 1]
const UP = [0, 1, 0]
/** Seeds whose dice name the building: see `buildingKind`. */
const BLUE = 0.0035
const BRONZE = 0.0025
const STONE = 0.0125

const FRAGMENT = {
  bay: 'vec3',
  step: 'vec3',
  plan: 'vec3',
  size: 'vec3',
  seed: 'float',
  texel: 'float',
  normal: 'vec3',
  ray: 'vec3',
} as const
type Values = {
  [K in keyof typeof FRAGMENT]: (typeof FRAGMENT)[K] extends 'float' ? number : number[]
}

/** Mid-pane, sixty metres up a tower of a hundred, a stone's throw away. */
const at = (values: Partial<Values> = {}): Values => ({
  bay: [2.5, 11.5, 1],
  step: [0.05, 0.05, 0],
  plan: [4, 14, 60],
  size: [14, 14, 100],
  seed: STONE,
  texel: 0.17,
  normal: SHADED,
  ray: [0.3, -0.1, -0.95],
  ...values,
})
const luminance = ([r, g, b]: number[]) => 0.2126 * r! + 0.7152 * g! + 0.0722 * b!
const fragment = (args: Record<keyof typeof FRAGMENT, Node>) => args as unknown as CityFragment

const day = cpuNode({ ...FRAGMENT, horizon: 'vec3' }, (args) =>
  cityRadiance(fragment(args), () => args.horizon),
)
const HAZE = [0.5, 0.55, 0.62]
const byDay = (values: Partial<Values> = {}, horizon = HAZE) => day({ ...at(values), horizon })
const lamps = cpuNode(FRAGMENT, (args) => cityLamps(fragment(args)))
const PIER = { bay: [0.02, 11.5, 1] }

describe('the city by day', () => {
  test('a wall the sun does not reach is lit by the sky, not black', () => {
    const shaded = luminance(byDay(PIER))
    const lit = luminance(byDay({ ...PIER, normal: LIT }))
    expect(shaded / lit).toBeGreaterThan(0.12)
    expect(shaded / lit).toBeLessThan(0.6)
  })

  test('glass mirrors the horizon and stone does not', () => {
    const bright = HAZE.map((c) => c * 2)
    const gain = (values: Partial<Values>) =>
      luminance(byDay(values, bright)) / luminance(byDay(values))
    expect(gain({ seed: BLUE })).toBeGreaterThan(1.5)
    expect(gain(PIER)).toBe(1)
    expect(gain({ normal: UP, bay: [0, 0, 1] })).toBe(1)
  })

  test('each glass has its coating, and stone is warm', () => {
    const grey = [0.5, 0.5, 0.5]
    cityLight.sky.value.set(0.2, 0.2, 0.2)
    cityLight.sun.value.set(2, 2, 2)
    const [blueR, , blueB] = byDay({ seed: BLUE }, grey)
    const [bronzeR, , bronzeB] = byDay({ seed: BRONZE }, grey)
    expect(blueB! / blueR!).toBeGreaterThan(1.25)
    expect(bronzeR! / bronzeB!).toBeGreaterThan(1.25)
    const [r, g, b] = byDay(PIER, grey)
    expect(r!).toBeGreaterThan(g!)
    expect(g!).toBeGreaterThan(b!)
  })

  test('the street is darker than the top of the tower', () => {
    const storey = (above: number) =>
      luminance(byDay({ ...PIER, plan: [4, 14, above], normal: LIT }))
    expect(storey(6)).toBeLessThan(storey(60) * 0.5)
  })

  test('a roof carries no window grid', () => {
    const roof = (x: number) => byDay({ normal: UP, bay: [x, 0, 1], plan: [10.5, 0, 100] })
    expect(roof(2.5)).toEqual(roof(3))
  })
})

describe('the city from far away', () => {
  const share = cpuNode({ x: 'float', half: 'float', width: 'float' }, ({ x, half, width }) =>
    vec3(pulse(x, half, width), band(x, 0, 1.3, width), 0),
  )

  test('a pixel holds the share of the pattern it covers', () => {
    const exact = (x: number, half: number, width: number) => {
      let inside = 0
      for (let i = 0; i < 4000; i++) {
        const p = x + ((i + 0.5) / 4000 - 0.5) * width
        if (Math.abs(p - Math.floor(p) - 0.5) < half) inside++
      }
      return inside / 4000
    }
    for (const width of [0.05, 0.4, 1.1, 1.5])
      for (const x of [0.27, 0.5, 3.8])
        expect(share({ x, half: 0.3, width })[0]!).toBeCloseTo(exact(x, 0.3, width), 2)
  })

  test('a pattern finer than the pixels stands still under a moving camera', () => {
    const seen = [0, 0.21, 0.43, 0.77].map((x) => share({ x: 40 + x, half: 0.3, width: 5 })[0]!)
    for (const value of seen) expect(value).toBeCloseTo(0.6, 6)
  })

  test('a wall two kilometres away is as bright as its bays are on average', () => {
    const width = 6
    let near = 0
    for (let i = 0; i < 6; i++)
      for (let j = 0; j < 4; j++) {
        const bay = [6 + ((i + 0.5) / 6) * width, 17 + ((j + 0.5) / 4) * 4, 1]
        near += luminance(byDay({ bay, step: [width / 6, 1, 0] })) / 24
      }
    const far = luminance(byDay({ bay: [9, 19, 1], step: [width, 4, 0] }))
    expect(Math.abs(far / near - 1)).toBeLessThan(0.1)
  })
})

describe('the city at night', () => {
  const lamp = (values: Partial<Values>) => luminance(lamps(at(values)))
  beforeEach(() => {
    ultraNightGlow.value = 1
  })

  test('lobbies glow on the street, and light the wall above them', () => {
    const lobby = lamp({ bay: [3, 28, 1], plan: [4, 14, 2.5], seed: BLUE })
    const [low, high] = [8, 40].map((above) => lamp({ plan: [4, 14, above] })) as [number, number]
    expect(lobby).toBeGreaterThan(low * 4)
    expect(low).toBeGreaterThan(high * 20)
  })

  test('only a tower has a lit crown, and only a mast a red beacon', () => {
    const rim = (height: number) => lamp({ size: [14, 14, height], plan: [4, 14, height - 0.5] })
    expect(rim(100)).toBeGreaterThan(0.3)
    expect(rim(50)).toBeLessThan(0.01)
    const mast = { size: [1.3, 1.3, 100], plan: [0.5, 1.3, 128] }
    const [r, g, b] = lamps(at({ ...mast, bay: [0.2, 0.2, 0] }))
    expect(r!).toBeGreaterThan(1)
    expect(r!).toBeGreaterThan(Math.max(g!, b!) * 3)
    expect(lamp({ ...mast, bay: [0.2, 6, 0] })).toBeLessThan(0.01)
  })

  test('no lamp on a roof, and none by day', () => {
    const lobby = { plan: [4, 14, 2.5] }
    expect(lamps(at({ ...lobby, normal: UP }))).toEqual([0, 0, 0])
    ultraNightGlow.value = 0
    expect(lamps(at(lobby))).toEqual([0, 0, 0])
  })

  test('an office floor is lit all around its tower, a home behind one window', () => {
    emitterExpInv.value = 1
    const windows = cpuNode({ bay: 'vec3', corner: 'vec3', office: 'float' }, (args) =>
      schematicWindowLight(args.bay, args.corner, float(0.05), {
        seed: float(0.37),
        office: args.office,
      }),
    )
    const walls = [
      [812.4, -3, -431.7],
      [840.1, -3, -431.7],
    ]
    const floors = (office: number) =>
      walls.map((corner) =>
        Array.from({ length: 12 }, (_, storey) =>
          [1.5, 7.5, 13.5].map(
            (x) => luminance(windows({ bay: [x, storey + 1.5, 1], corner, office })) > 0,
          ),
        ),
      ) as [boolean[][], boolean[][]]
    const [front, side] = floors(1)
    expect(front).toEqual(side)
    expect(front.some((floor) => floor.some(Boolean))).toBe(true)
    expect(front.some((floor) => !floor.some(Boolean))).toBe(true)
    const [homes, others] = floors(0)
    expect(homes).not.toEqual(others)
  })
})

describe('the city in the frame', () => {
  const frame = cpuNode({ ...FRAGMENT, plain: 'vec3', windows: 'vec3', horizon: 'vec3' }, (args) =>
    ultraCityLight({
      plain: args.plain,
      windows: args.windows,
      at: fragment(args),
      horizon: () => args.horizon,
      ownHaze: true,
    }),
  )
  const lit = { plain: [0.123, 0.0456, 0.789], windows: [0.4, 0.3, 0.2], horizon: HAZE }

  test('below Ultra it is what the Lambert mesh sends, to the last bit', () => {
    ultraCloseLight.value = 0
    ultraNightGlow.value = 1
    cityLight.haze.value = 1
    const [r, g, b] = frame({ ...at({ ray: [0, 0, -2000] }), ...lit })
    expect([r, g, b]).toEqual(lit.plain)
  })

  test('its lamps keep their colour under the white balance of the room', () => {
    cityLight.sky.value.set(0, 0, 0)
    cityLight.sun.value.set(0, 0, 0)
    const balance = [0.72, 1, 1.75]
    cityLight.lamp.value.set(...(balance.map((c) => 1 / c) as [number, number, number]))
    const seen = frame({ ...at(), ...lit, horizon: [0, 0, 0] }).map((c, i) => c * balance[i]!)
    seen.forEach((c, i) => {
      expect(c).toBeCloseTo(lit.windows[i]!, 6)
    })
  })

  test('from a room it fades into the horizon the window shows, and only there', () => {
    // The state the haze runs in: indoors, where `composited-scene.ts` brightens the sky.
    cameraOutside.value = 0
    ultraWindowGain.value = 2.3
    const { x: from, y: to } = cityLight.hazeRange.value
    const seen = (distance: number) => frame({ ...at({ ray: [0, 0, -distance] }), ...lit })
    const crisp = seen(to)
    expect(crisp).not.toEqual(HAZE)
    cityLight.haze.value = 1
    seen(to).forEach((c, i) => {
      expect(c).toBeCloseTo(HAZE[i]! * 2.3, 6)
    })
    expect(seen(from)).toEqual(crisp)
  })

  test('at dusk the lamps come up over a wall the sky still lights', () => {
    const lobby = at({ bay: [3, 28, 1], plan: [4, 14, 2.5], seed: BLUE })
    const seen = (glow: number) => {
      ultraNightGlow.value = glow
      return luminance(frame({ ...lobby, ...lit, windows: [0, 0, 0] }))
    }
    const [day, dusk, night] = [0, 0.4, 1].map(seen) as [number, number, number]
    expect(day).toBeGreaterThan(0.01)
    expect((dusk - day) / (night - day)).toBeCloseTo(0.4, 6)
  })

  test('a roof seen from straight above has a colour, though the horizon there has none', () => {
    const above = cpuNode(FRAGMENT, (args) =>
      ultraCityLight({
        plain: vec3(0),
        windows: vec3(0),
        at: fragment(args),
        horizon: (direction) => vec3(direction.x, 0, direction.z).normalize(),
        ownHaze: true,
      }),
    )
    cityLight.haze.value = 1
    const roof = above(at({ normal: UP, bay: [0, 0, 1], plan: [4, 4, 100], ray: [0, -90, 0] }))
    expect(roof.every((c) => Number.isFinite(c) && c > 0)).toBe(true)
  })
})

test('the lights follow the atmosphere, and the haze the room the camera stands in', () => {
  const source = {
    sunDirection: new Vector3(0, 1, 0),
    sunColor: new Color(1, 0.5, 0.25),
    sunIntensity: 2,
    skyColor: new Color(0.1, 0.2, 0.3),
    whiteBalance: new Vector3(0.5, 1, 2),
    fogStart: 300,
    fogEnd: 3000,
  } as unknown as DaylightAtmosphereSource
  const place = spyOn(daylightRooms, 'isEnclosedAt')
  const rooms = daylightRooms.rooms
  const camera = { position: new Vector3() }
  try {
    setActiveDaylightAtmosphere(source as never)
    const haze = (inside: boolean, skyVisibility: number) => {
      place.mockReturnValue({ room: inside ? 0 : -1, inside })
      daylightRooms.rooms = [{ skyVisibility }] as never
      updateCityLight(camera)
      return cityLight.haze.value
    }
    expect(haze(false, 0)).toBe(0)
    expect(haze(true, 0.2)).toBe(0)
    expect(haze(true, 0)).toBe(1)
    expect(cityLight.sun.value.toArray()).toEqual([2, 1, 0.5])
    expect(cityLight.sky.value.toArray()).toEqual([0.1, 0.2, 0.3])
    expect(cityLight.lamp.value.toArray()).toEqual([2, 1, 0.5])
    expect(cityLight.hazeRange.value.toArray()).toEqual([300, 3000])
  } finally {
    place.mockRestore()
    daylightRooms.rooms = rooms
    setActiveDaylightAtmosphere(null)
  }
})
