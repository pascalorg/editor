import { describe, expect, test } from 'bun:test'
import {
  type BeachProfile,
  bandBeyond,
  basinBand,
  beachBand,
  beachDepth,
  COAST_DEFAULTS,
  type IslandProfile,
  islandBand,
  islandToeM,
  offshoreSlopeFor,
  type PlanPoint,
  sandRipple,
  seawardOf,
  shoreDistance,
  withinBand,
} from './terrain-coastal'

const beach = (over: Partial<BeachProfile> = {}): BeachProfile => ({
  waterM: 0,
  seabedDepthM: 8,
  beachSlope: 0.06,
  beachWidthM: 12,
  uplandM: 1,
  offshoreSlope: 0.1,
  ...over,
})

const stations = (from: number, to: number, step = 0.25) =>
  Array.from({ length: Math.round((to - from) / step) + 1 }, (_, i) => from + i * step)

describe('a beach profile', () => {
  test.each([
    ['a gentle beach to 8 m', beach()],
    ['the shallowest and the deepest seabeds', beach({ seabedDepthM: 0.4 })],
    ['a -20 m seabed', beach({ seabedDepthM: 20, offshoreSlope: 0.3 })],
    ['a steep shingle beach', beach({ beachSlope: 0.25, offshoreSlope: 0.5 })],
  ])('%s: never shallower further out, no step, and flat at the seabed', (_name, profile) => {
    let last = 0
    for (const s of stations(0, 400)) {
      const depth = beachDepth(profile, s)
      expect(depth).toBeGreaterThanOrEqual(last - 1e-9)
      expect(depth - last).toBeLessThanOrEqual(profile.offshoreSlope * 0.25 + 1e-9)
      last = depth
    }
    expect(last).toBeCloseTo(profile.seabedDepthM, 9)
  })

  test('the ground runs through the waterline at the beach slope: dry sand, swash and wet bed', () => {
    const height = (s: number) => {
      const { floor, ceil } = beachBand(beach({ waterM: 0.4 }), s)
      return s < 0 ? ceil : floor
    }
    for (const s of stations(-11, 8, 1)) expect((height(s) - height(s + 1)) * 100).toBeCloseTo(6, 6)
    expect(height(0)).toBeCloseTo(0.4, 9)
  })

  test('the dry side lifts low ground to the upland and trims a hill to a bank behind the beach', () => {
    const at = (s: number, groundM: number) => withinBand(groundM, beachBand(beach(), s))
    expect(at(-60, 0)).toBe(1)
    expect(at(-60, 5)).toBe(5)
    expect(at(-5, 30)).toBeCloseTo(0.3, 9)
    expect(at(-18, 30)).toBeCloseTo(0.72 + 6 / 3, 9)
  })

  test('ripples shape the bed and never break the surface or move the waterline', () => {
    for (const s of stations(0, 200)) {
      const ripple = 10 * sandRipple(s, s, 3, 7)
      const { floor } = beachBand(beach(), s, ripple)
      expect(floor).toBeLessThanOrEqual(0)
      expect(Math.abs(floor + beachDepth(beach(), s))).toBeLessThanOrEqual(
        beachDepth(beach(), s) / 4 + 1e-9,
      )
    }
    expect(
      Math.max(...stations(0, 300).map((s) => Math.abs(sandRipple(s, s, 0, 1)))),
    ).toBeGreaterThan(0.5)
  })

  test('the offshore slope steepens to be at the seabed inside the water there is, one in two at most', () => {
    const shape = { seabedDepthM: 8, beachSlope: 0.06 }
    expect(offshoreSlopeFor(shape, 400)).toBeCloseTo(0.1, 9)
    const slope = offshoreSlopeFor(shape, 80)
    expect(slope).toBeGreaterThan(0.1)
    expect(beachDepth(beach({ offshoreSlope: slope }), 80)).toBeCloseTo(8, 9)
    expect(offshoreSlopeFor(shape, 5)).toBe(0.5)
  })
})

describe('an island and a basin', () => {
  const island: IslandProfile = { plateauM: 3, seabedM: -8, run: 2, bankRun: 4 }

  test('the plateau is level, its skirt falls one in run without a step, and meets the seabed at its toe', () => {
    const height = (u: number) => withinBand(-8, islandBand(island, u))
    expect([-20, -0.5, 0].map(height)).toEqual([3, 3, 3])
    expect(islandToeM(island)).toBe(22)
    for (const u of stations(0, 21, 1)) expect(height(u) - height(u + 1)).toBeCloseTo(0.5, 9)
    for (const u of [22, 28, 60]) expect(height(u)).toBe(-8)
  })

  test('land where the skirt goes is dredged to the seabed, then banks back up past the apron', () => {
    const height = (u: number) => withinBand(2, islandBand(island, u))
    expect(height(22)).toBe(-8)
    expect(height(28)).toBe(-8)
    expect(height(48)).toBeCloseTo(-3, 9)
    expect(height(200)).toBe(2)
  })

  test('a deeper bed than the seabed asked keeps its depth, and the skirt runs down to it', () => {
    const height = (u: number) => withinBand(-20, islandBand(island, u))
    expect(height(30)).toBeCloseTo(-12, 9)
    expect(height(46)).toBe(-20)
  })

  test('a basin only cuts: its depth is a minimum and ripples deepen it', () => {
    const at = (u: number, groundM: number, ripple = 0) =>
      withinBand(groundM, basinBand(-6, 4, u, ripple))
    expect([at(-1, 2), at(0, 2), at(-1, -9), at(-1, 2, 0.3), at(-1, 2, -0.3)]).toEqual([
      -6, -6, -9, -6.3, -6.3,
    ])
    expect(at(8, 2)).toBe(-4)
    expect(at(40, 2)).toBe(2)
  })

  test('outside its outline a band opens one in run on both sides', () => {
    expect(bandBeyond({ floor: -2, ceil: 1 }, 8, 4)).toEqual({ floor: -4, ceil: 3 })
  })
})

describe('where the open water is', () => {
  // Site plan convention, shared with the water the viewer draws: north is -z, east is +x.
  test.each([
    [{ shoreDirection: 'north' }, [0, -1]],
    [{ shoreDirection: 'east' }, [1, 0]],
    [{ shoreDirection: 'south' }, [0, 1]],
    [{ shoreDirection: 'west' }, [-1, 0]],
    [{ shoreDirection: 'southwest' }, [-Math.SQRT1_2, Math.SQRT1_2]],
    [{ shoreDirection: 'north', azimuthDeg: 90 }, [1, 0]],
  ])('%j is %j', (water, expected) => {
    const [x, z] = seawardOf(water) ?? [Number.NaN, Number.NaN]
    expect(x).toBeCloseTo(expected[0] as number, 9)
    expect(z).toBeCloseTo(expected[1] as number, 9)
  })

  test('water with no direction says none', () => expect(seawardOf({})).toBeNull())

  test('distance to a waterline is positive offshore, whichever way its points are listed', () => {
    const line: PlanPoint[] = [
      [0, -40],
      [6, 0],
      [0, 40],
    ]
    for (const points of [line, [...line].reverse()]) {
      const signed = shoreDistance(points, [1, 0])
      if (!signed) throw new Error('the line crosses seaward')
      expect(signed(50, 0)).toBeGreaterThan(40)
      expect(signed(-50, 0)).toBeLessThan(-40)
      expect(signed(6, 0)).toBeCloseTo(0, 9)
      // Carried on straight past both ends.
      expect(signed(10, 500)).toBeCloseTo(10, 6)
      expect(signed(-10, -500)).toBeCloseTo(-10, 6)
    }
  })

  test('one point is a straight shore square to seaward; a line along seaward is no shore', () => {
    expect(shoreDistance([[5, 0]], [0, 1])?.(80, 12)).toBeCloseTo(12, 6)
    expect(
      shoreDistance(
        [
          [0, 0],
          [0, 30],
        ],
        [0, 1],
      ),
    ).toBeNull()
  })
})

test('the defaults are a sand beach and an island clear of the water', () => {
  expect(COAST_DEFAULTS.beachSlopePercent).toBeGreaterThanOrEqual(4)
  expect(COAST_DEFAULTS.beachSlopePercent).toBeLessThanOrEqual(8)
  expect(COAST_DEFAULTS.seabedDepthM).toBeGreaterThanOrEqual(5)
})
