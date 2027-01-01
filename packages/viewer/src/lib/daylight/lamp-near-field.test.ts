import { afterEach, describe, expect, test } from 'bun:test'
import { Vector3 } from 'three'
import { dot, float, normalize, vec3 } from 'three/tsl'
import { cpuNode } from './__tests__/node-cpu'
import {
  lampDistribution,
  lampGlint,
  lampGraze,
  softClampGlint,
  softClampGraze,
  wallShare,
} from './lamp-near-field'
import { daylightUniforms } from './runtime'

const rect = (x0: number, z0: number, x1: number, z1: number, ceilingY = 2.6) => ({
  zone: {
    polygon: [
      [x0, z0],
      [x1, z0],
      [x1, z1],
      [x0, z1],
    ] as [number, number][],
  },
  ceilingY,
})
const share = (at: [number, number, number], rooms = [rect(0, 0, 4, 3)], spot?: object) =>
  wallShare({ position: new Vector3(...at), spot }, rooms)

test('only a bare lamp mounted on a wall counts as a wall lamp', () => {
  expect(share([0.1, 1.9, 1.5])).toBe(1)
  expect(share([2, 1.9, 2.9])).toBe(1)
  // Fades between 35 and 60 cm, so a pendant pulled away from the wall never switches.
  expect(share([0.475, 1.9, 1.5])).toBeCloseTo(0.5)
  expect(share([2, 1.9, 1.5])).toBe(0)
  // A ceiling fixture beside a wall, and an aimed spot.
  expect(share([0.1, 2.5, 1.5])).toBe(0)
  expect(share([0.1, 1.9, 1.5], undefined, {})).toBe(0)
})

test('the open side between two rooms of one space is no wall', () => {
  const open = [rect(0, 0, 4, 3), rect(4, 0, 8, 3)]
  expect(share([3.9, 1.9, 1.5])).toBe(1)
  expect(share([3.9, 1.9, 1.5], open)).toBe(0)
  expect(share([3.9, 1.9, 0.1], open)).toBe(1)
})

describe('the light of a lamp on the wall it hangs from', () => {
  const { ultraCloseLight, ultraNightGlow, ultraLampMood } = daylightUniforms
  afterEach(() => {
    for (const control of [ultraCloseLight, ultraNightGlow, ultraLampMood]) control.value = 0
  })
  const WALL = vec3(1, 0, 0)
  // A globe 10 cm off a tiled wall; `up` and `wall` place the lit point and the lamp's share.
  const near = cpuNode({ up: 'float', wall: 'float' }, ({ up, wall }) => {
    const toLamp = vec3(0.1, up.negate(), 0)
    const d2 = dot(toLamp, toLamp)
    const dir = normalize(toLamp)
    return vec3(lampDistribution(dir, wall, WALL), lampGraze(d2, dir.x, wall, WALL), 0)
  })

  test('is what it was below Ultra, and for every other lamp of Ultra', () => {
    for (const up of [-0.6, -0.1, 0.02, 0.2, 0.6]) {
      const y = up / Math.hypot(up, 0.1)
      const t = Math.min(Math.max((y - 0.05) / 0.5, 0), 1)
      const legacy = 1 - t * t * (3 - 2 * t) * (1 - 0.22)
      daylightUniforms.ultraCloseLight.value = 0
      const [high, highGraze] = near({ up, wall: 1 })
      daylightUniforms.ultraCloseLight.value = 1
      const [pendant, pendantGraze] = near({ up, wall: 0 })
      expect(high).toBeCloseTo(legacy, 10)
      expect(pendant).toBeCloseTo(legacy, 10)
      expect([highGraze, pendantGraze]).toEqual([0, 0])
    }
  })

  test('washes the wall above it as much as below, and peaks beside the lamp', () => {
    daylightUniforms.ultraCloseLight.value = 1
    const graze = (up: number) => near({ up, wall: 1 })[1]!
    expect(near({ up: 0.4, wall: 1 })[0]).toBe(1)
    expect(graze(0.3)).toBeCloseTo(graze(-0.3), 10)
    expect(graze(0.2)).toBeGreaterThan(2 * graze(0.4))
    expect(graze(0.4)).toBeGreaterThan(0)
    // Past the lamp's size floor the room's own formula is already the inverse square.
    expect(graze(0.8)).toBe(0)
  })

  test('leaves the ceiling over it as dark as under any other lamp', () => {
    const above = cpuNode({ down: 'float', wall: 'float' }, ({ down, wall }) =>
      vec3(
        lampDistribution(
          vec3(0, -1, 0),
          wall,
          vec3(down.mul(down).oneMinus().sqrt(), down.negate(), 0),
        ),
      ),
    )
    daylightUniforms.ultraCloseLight.value = 1
    expect(above({ down: 1, wall: 1 })[0]).toBeCloseTo(0.22, 10)
    expect(above({ down: 1, wall: 0 })[0]).toBeCloseTo(0.22, 10)
    // A leaning wall and a tray edge fade between the two.
    expect(above({ down: 0.35, wall: 1 })[0]).toBe(1)
    expect(above({ down: 0.55, wall: 1 })[0]).toBeCloseTo(0.61, 2)
    daylightUniforms.ultraCloseLight.value = 0
    expect(above({ down: 0, wall: 1 })[0]).toBeCloseTo(0.22, 10)
  })

  describe('burns brighter than white right behind the globe', () => {
    const graze = (up: number, night: number, mood = 0, wall = 1) => {
      ultraCloseLight.value = 1
      ultraNightGlow.value = night
      ultraLampMood.value = mood
      return near({ up, wall })[1]!
    }
    /** What Ultra added before the glare, and still adds by day. */
    const wash = (up: number) => {
      const d2 = up * up + 0.01
      return ((1 / Math.max(d2, 0.06) - 1 / Math.max(d2, 0.64)) * 0.12 * 0.1) / Math.sqrt(d2)
    }

    test('on an Ultra night, for as long as the lamps are lit to dazzle', () => {
      for (const up of [-0.2, 0, 0.1, 0.2, 0.4]) {
        expect(graze(up, 0)).toBeCloseTo(wash(up), 10)
        expect(graze(up, 1, 1)).toBeCloseTo(wash(up), 10)
      }
      expect(graze(0.1, 1)).toBeGreaterThan(4.5 * wash(0.1))
      expect(graze(0.1, 0.5) - wash(0.1)).toBeCloseTo((graze(0.1, 1) - wash(0.1)) / 2, 10)
      expect(graze(0.1, 1, 0, 0)).toBe(0)
      ultraCloseLight.value = 0
      expect(near({ up: 0.1, wall: 1 })[1]).toBe(0)
    })

    test('and falls off steeply, to nothing 25 cm out', () => {
      const glare = (up: number) => graze(up, 1) - wash(up)
      expect(glare(0.1)).toBeGreaterThan(4.5 * glare(0.2))
      for (const up of [0.25, 0.4, 0.8]) expect(glare(up)).toBeCloseTo(0, 10)
    })

    test('but not on the ceiling, however close the lamp hangs under it', () => {
      const ceiling = cpuNode({ d: 'float' }, ({ d }) =>
        vec3(lampGraze(d.mul(d), float(1), float(1), vec3(0, -1, 0))),
      )
      ultraCloseLight.value = 1
      for (const d of [0.16, 0.25, 0.3, 0.42]) {
        ultraNightGlow.value = 0
        const [day] = ceiling({ d })
        ultraNightGlow.value = 1
        expect(ceiling({ d })[0]).toBe(day!)
      }
    })
  })

  test('has a soft limit of its own, hue kept', () => {
    const clamp = cpuNode({ e: 'vec3' }, ({ e }) => softClampGraze(e))
    const [r, g] = clamp({ e: [400, 200, 200] })
    expect(r! * 0.2126 + g! * (1 - 0.2126)).toBeCloseTo(16, 4)
    expect(r! / g!).toBeCloseTo(2, 6)
    expect(clamp({ e: [0.1, 0.1, 0.1] })[0]).toBeCloseTo(0.1, 3)
  })
})

describe('the light a hanging lamp sends up', () => {
  const { ultraCloseLight } = daylightUniforms
  afterEach(() => {
    ultraCloseLight.value = 0
  })
  const DOWN = vec3(0, -1, 0)
  // A point `rise` metres over the lamp and `out` metres aside, with and without its distance.
  const over = cpuNode({ rise: 'float', out: 'float', wall: 'float' }, ({ rise, out, wall }) => {
    const toLamp = vec3(out, rise.negate(), 0)
    const distance = dot(toLamp, toLamp).sqrt()
    const dir = toLamp.div(distance)
    return vec3(lampDistribution(dir, wall, DOWN, distance), lampDistribution(dir, wall, DOWN), 0)
  })
  const up = (rise: number, out = 0, wall = 0) => over({ rise, out, wall })

  test('is what it was on every ceiling within 2.5 m, at any angle', () => {
    for (const ultra of [0, 1]) {
      ultraCloseLight.value = ultra
      for (const rise of [0.1, 0.4, 1.2, 2, 2.5]) {
        expect(up(rise)[0]).toBe(0.22)
        for (const out of [0.5, 2, 6]) {
          for (const wall of [0, 1]) {
            const [near, before] = up(rise, out, wall)
            expect(near).toBe(before!)
          }
        }
      }
    }
  })

  test('opens smoothly to 65 % on a vault 10 m up, and no further', () => {
    const shares = [2.5, 3, 4, 6.25, 8, 10, 12, 18].map((rise) => up(rise)[0]!)
    expect(shares).toEqual([...shares].sort((a, b) => a - b))
    expect(shares[3]).toBeCloseTo((0.22 + 0.65) / 2, 10)
    expect(shares.slice(-3)).toEqual([0.65, 0.65, 0.65])
  })

  test('leaves no dark band on the wall of a nave between the lamp and the vault', () => {
    // As rooms.ts lights a wall 5 m aside.
    const wall = (rise: number) => {
      const d2 = rise ** 2 + 25
      return (up(rise, 5)[0]! * (0.78 * (5 / Math.sqrt(d2)) + 0.22)) / d2
    }
    for (let rise = 0; rise < 14; rise += 0.25) expect(wall(rise + 0.25)).toBeLessThan(wall(rise))
  })

  test('still fades with distance, so a high vault never outshines a low ceiling', () => {
    const lit = (rise: number) => up(rise)[0]! / rise ** 2
    for (let rise = 1; rise < 18; rise += 0.25) expect(lit(rise + 0.25)).toBeLessThan(lit(rise))
  })

  test('leaves what is level with the lamp or under it alone, however far', () => {
    for (const rise of [0, -3, -12]) expect(up(rise, 9)[0]).toBe(1)
  })
})

describe('the highlight of a globe on the glazed wall beside it', () => {
  const { ultraCloseLight, emitterDisplay, emitterExpInv } = daylightUniforms
  afterEach(() => {
    ultraCloseLight.value = 0
    emitterDisplay.value = 4
    emitterExpInv.value = 1
  })
  // Seen halfway between lamp and eye, so the wall mirrors the globe itself.
  const glint = cpuNode({ away: 'float', wall: 'float' }, ({ away, wall }) => {
    const toLamp = normalize(vec3(0.1, away, 0))
    const view = normalize(vec3(0.1, away.negate(), 0))
    const distance = away.mul(away).add(0.01).sqrt()
    return vec3(lampGlint(vec3(1, 0, 0), view, toLamp, distance, float(0.0256), wall))
  })
  const at = (away: number, wall = 1) => glint({ away, wall })[0]!

  test('is there in Ultra for wall lamps only', () => {
    expect(at(0.15)).toBe(0)
    ultraCloseLight.value = 1
    expect(at(0.15, 0)).toBe(0)
    expect(at(0.15)).toBeGreaterThan(0)
  })

  test('joins the highlight every tier has where that one is already right', () => {
    ultraCloseLight.value = 1
    expect(at(0.1)).toBeGreaterThan(at(0.4))
    expect(at(0.9)).toBe(0)
  })

  test('never outshines the globe on screen, hue kept', () => {
    emitterDisplay.value = 20
    emitterExpInv.value = 0.5
    const clamp = cpuNode({ e: 'vec3' }, ({ e }) => softClampGlint(e))
    const [r, g, b] = clamp({ e: [4000, 3000, 2000] })
    expect(0.2126 * r! + 0.7152 * g! + 0.0722 * b!).toBeCloseTo(10, 4)
    expect(g! / r!).toBeCloseTo(0.75, 6)
  })
})
