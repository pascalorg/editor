import { describe, expect, test } from 'bun:test'
import { Texture } from 'three'
import { vec3 } from 'three/tsl'
import { MeshPhysicalNodeMaterial, MeshStandardNodeMaterial } from 'three/webgpu'
import { cpuNode } from './__tests__/node-cpu'
import {
  backlight,
  glassMask,
  glassTint,
  isStainedGlassMaterial,
  withinDisplay,
} from './stained-glass-transmittance'

const map = new Texture()
const RUBY = [0.28, 0.012, 0.02]
const COBALT = [0.012, 0.03, 0.21]
const LEAD = [0.018, 0.017, 0.019]
const STONE = [0.42, 0.38, 0.31]

describe('which materials are stained glass', () => {
  test('a coloured map on something light goes through', () => {
    const transmissive = new MeshPhysicalNodeMaterial({ map, transmission: 0.65, thickness: 0.18 })
    expect(isStainedGlassMaterial(transmissive)).toBe(true)
    expect(isStainedGlassMaterial(new MeshPhysicalNodeMaterial({ map, thicknessMap: map }))).toBe(
      true,
    )
    const flagged = new MeshStandardNodeMaterial({ map })
    flagged.userData.isStainedGlass = true
    expect(isStainedGlassMaterial(flagged)).toBe(true)
    // The copy the sampler budget draws in its place, with maps taken off.
    expect(isStainedGlassMaterial(Object.create(transmissive, { thicknessMap: {} }))).toBe(true)
  })

  test('walls, clear glass, panes of windows and water are not', () => {
    const pane = new MeshPhysicalNodeMaterial({ map, transmission: 1 })
    pane.userData.isOpeningGlass = true
    const water = new MeshPhysicalNodeMaterial({ map, transmission: 1 })
    water.userData.isWaterReflector = true
    for (const material of [
      new MeshStandardNodeMaterial({ map }),
      new MeshStandardNodeMaterial(),
      new MeshPhysicalNodeMaterial({ map, roughnessMap: map, thickness: 0.2 }),
      new MeshPhysicalNodeMaterial({ transmission: 1, thickness: 0.01 }),
      pane,
      water,
    ])
      expect(isStainedGlassMaterial(material)).toBe(false)
  })
})

describe('what is glass in the picture of a window', () => {
  // Medians of the four windows of Notre-Dame: glass 0.94 thin and 0.1 rough, lead 0.06 and 0.88.
  const mask = (maps: ('thin' | 'rough')[]) => {
    const run = cpuNode(
      { albedo: 'vec3', metal: 'float', thin: 'float', rough: 'float' },
      ({ albedo, metal, ...read }) =>
        vec3(glassMask({ albedo, metal, ...Object.fromEntries(maps.map((k) => [k, read[k]])) })),
    )
    return (albedo: number[], thin: number, rough: number, metal = 0) =>
      run({ albedo, thin, rough, metal })[0]!
  }

  test.each([[['thin', 'rough']], [['thin']], [['rough']]] as const)(
    'panes pass their light and lead and tracery none, by %p',
    (maps) => {
      const at = mask([...maps])
      for (const pane of [RUBY, COBALT]) expect(at(pane, 0.94, 0.1)).toBeGreaterThan(0.9)
      expect(at(LEAD, 0.06, 0.88)).toBe(0)
      expect(at(STONE, 0.06, 0.89)).toBe(0)
      expect(at(RUBY, 0.94, 0.1, 1)).toBe(0)
    },
  )

  test('without a map of either, dark lead is still told from the darkest pane', () => {
    const at = mask([])
    for (const pane of [RUBY, COBALT]) expect(at(pane, 1, 0.3)).toBeGreaterThan(0.95)
    expect(at(LEAD, 1, 0.3)).toBe(0)
  })
})

describe('the light through the glass', () => {
  const lit = cpuNode(
    { sky: 'vec3', sun: 'vec3', facing: 'float', along: 'float', white: 'float', albedo: 'vec3' },
    ({ white, albedo, ...light }) => withinDisplay(backlight(light), white).mul(glassTint(albedo)),
  )
  // The live values over Notre-Dame, in late December, with 1 / exposure as `white`.
  const DAWN = { sky: [0.126, 0.111, 0.163], sun: [1.42, 1.04, 0.491], white: 0.583 }
  const NOON = { sky: [0.118, 0.164, 0.226], sun: [3.26, 2.99, 2.44], white: 0.893 }
  const DUSK = { sky: [0.0074, 0.0116, 0.0416], sun: [0.062, 0.082, 0.18], white: 0.315 }
  const NIGHT = { sky: [0.0025, 0.004, 0.016], sun: [0.062, 0.082, 0.18], white: 0.312 }
  /** Of display white, the strongest channel. */
  const at = (hour: typeof DAWN, facing = 0, along = 0, albedo = RUBY) =>
    Math.max(...lit({ ...hour, facing, along, albedo })) / hour.white

  test('keeps the hue of each pane, purer than its picture', () => {
    const red = lit({ ...DAWN, facing: 0, along: 0, albedo: RUBY })
    expect(red[0]! / Math.max(red[1]!, 1e-6)).toBeGreaterThan(RUBY[0]! / RUBY[1]!)
    const blue = lit({ ...DAWN, facing: 0, along: 0, albedo: COBALT })
    expect(blue[2]! / Math.max(blue[0]!, 1e-6)).toBeGreaterThan(COBALT[2]! / COBALT[0]!)
  })

  test('the sky alone makes the north and west roses glow, the sun behind one far more', () => {
    for (const hour of [DAWN, NOON]) {
      for (const pane of [RUBY, COBALT]) expect(at(hour, 0, 0, pane)).toBeGreaterThan(0.2)
      expect(at(hour, 0.7)).toBeGreaterThan(1.3 * at(hour))
      expect(at(hour, 0.7, 1)).toBeGreaterThan(at(hour, 0.7))
      // The sun on the room side lights nothing from behind.
      expect(at(hour, -0.7)).toBe(at(hour))
    }
  })

  test('is dim at dusk and out at night, whatever the moon does', () => {
    expect(at(DUSK, 0, 0, COBALT)).toBeGreaterThan(0.03)
    expect(at(DUSK, 0, 0, COBALT)).toBeLessThan(at(DAWN, 0, 0, COBALT))
    expect(at(NIGHT, 1, 1, COBALT)).toBe(0)
  })

  test('never burns past the display', () => {
    expect(at({ sky: [9, 9, 9], sun: [90, 88, 80], white: 1 }, 1, 1, [1, 1, 1])).toBeLessThan(1.201)
  })
})
