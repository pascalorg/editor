import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { Box3, BoxGeometry, DataTexture, Vector3 } from 'three'
import { float, uniform, vec3, vec4 } from 'three/tsl'
import { Mesh, MeshStandardNodeMaterial, PlaneGeometry } from 'three/webgpu'
import { RAIN_LANDING_WGSL } from '../../components/viewer/rain-splashes'
import { cpuNode, cpuSurface } from './__tests__/node-cpu'
import { coverField, shaders } from './__tests__/rain-shaders'
import { type CpuTexture, compileWgsl } from './__tests__/wgsl-cpu'
import { installDaylightMaterialHooks } from './material-hooks'
import { daylightRooms } from './rooms'
import { CELL_FAR, CELL_NEAR, GRID_FAR, GRID_NEAR } from './ultra-sdf-scene'
import {
  applyRainFinish,
  applyRainWetness,
  bindRainCover,
  clearRain,
  openSide,
  PANE_SIDE_M,
  RAIN_COVER_WGSL,
  RAIN_LEAVE_DROP,
  RAIN_LEAVE_SURFACE,
  rainFinish,
  rainLevel,
  rainUniforms,
  rainWaves,
  setRainProgram,
  stepRain,
  useRain,
} from './weather-rain'

const { rainIntensity, rainWetness, rainPuddleCoverage, rainTime } = rainUniforms
function storm(coverage = 0.62) {
  rainIntensity.value = 1
  rainWetness.value = 1
  rainPuddleCoverage.value = coverage
}
beforeEach(() => {
  clearRain()
  rainTime.value = 0
})
afterEach(() => {
  setRainProgram(false)
  bindRainCover(null)
})

const UP = [0, 1, 0]
const WALL = [0, 0, 1]
const EAST = [1, 0, 0]
const NORTH = [0, 0, -1]
const surface = { normal: 'vec3', point: 'vec3', exposure: 'float', footprint: 'float' } as const
/** `[albedo, roughness]` of a surface in the rain, whose dry linear albedo is 0.5. */
const soak = cpuNode({ rough: 'float', metal: 'float', spread: 'float', ...surface }, (args) => {
  const wet = applyRainWetness(vec3(0.5), args.rough, args)
  return vec3(wet.albedo.x, wet.roughness, 0)
})
const stone = { rough: 0.85, metal: 0, spread: 0, exposure: 1, footprint: 0.002, distance: 5 }
const at = (point: number[], normal = UP, rest: Partial<typeof stone> = {}) => ({
  ...{ ...stone, normal, point },
  ...rest,
})
const wave = cpuNode({ distance: 'float', ...surface }, ({ exposure, ...rest }) =>
  vec3(rainWaves({ ...rest, exposure: () => exposure }).xyz),
)
const wavesAt = (...where: Parameters<typeof at>) => wave(at(...where))

/** A 14 m square of ground. */
const ground = Array.from({ length: 400 }, (_, i) => [(i % 20) * 0.7, 0, Math.floor(i / 20) * 0.7])
const some = ground.slice(0, 100)
const inPuddle = (point: number[]) => soak(at(point))[1]! < 0.08

describe('a wet surface', () => {
  test('is exactly the dry one before the rain, under cover and on a soffit', () => {
    const untouched = (exposure: number, ...normals: number[][]) => {
      for (const point of some)
        for (const normal of normals) {
          expect(soak(at(point, normal, { exposure }))).toEqual([0.5, 0.85, 0])
          expect(Math.hypot(...wavesAt(point, normal, { exposure }))).toBe(0)
        }
    }
    rainIntensity.value = 1
    untouched(1, UP, WALL)
    storm()
    untouched(0, UP, WALL)
    untouched(1, [0, -1, 0])
  })

  test('darkens porous stone by 43 % and smooths it, without a puddle on it', () => {
    storm(0)
    for (const point of some) {
      const [albedo, rough] = soak(at(point))
      expect(1 - albedo! / 0.5).toBeCloseTo(0.4267, 3)
      expect(rough).toBeGreaterThanOrEqual(0.14)
      expect(rough).toBeLessThanOrEqual(0.24)
    }
  })

  test('holds mirror puddles on part of level ground, never on a slope or a wall', () => {
    storm()
    const rough = ground.map((point) => soak(at(point))[1]!)
    const share = rough.filter((r) => r < 0.08).length / rough.length
    expect(share).toBeGreaterThan(0.2)
    expect(share).toBeLessThan(0.6)
    expect(Math.min(...rough)).toBeCloseTo(0.065, 4)
    rainIntensity.value = 0
    expect(Math.min(...ground.map((point) => soak(at(point))[1]!))).toBeCloseTo(0.04, 4)
    const slope = [0, 0.7, Math.sqrt(1 - 0.49)]
    for (const point of some)
      for (const normal of [slope, WALL])
        expect(soak(at(point, normal))[1]).toBeGreaterThanOrEqual(0.139)
  })

  test('barely darkens smooth metal and glass, and never roughens them', () => {
    storm()
    for (const point of some)
      for (const dry of [
        { rough: 0.3, metal: 1 },
        { rough: 0.8, metal: 1 },
        { rough: 0.05, metal: 0 },
      ]) {
        const [albedo, rough] = soak(at(point, UP, dry))
        expect(albedo).toBeCloseTo(0.5, 9)
        expect(rough).toBeLessThanOrEqual(dry.rough + 1e-9)
      }
  })

  test('is no smoother than the normals inside a pixel let it be', () => {
    storm()
    const puddle = ground.find(inPuddle)!
    expect(soak(at(puddle))[1]).toBeCloseTo(0.065, 3)
    const rough = soak(at(puddle, UP, { spread: 0.01 }))[1]!
    expect(rough).toBeGreaterThan(0.3)
    expect(rough).toBeLessThan(0.33)
  })
})

describe('moving water', () => {
  test('drop rings tilt puddles only, move with time and die with the rain', () => {
    storm()
    const half = ground.slice(0, 200)
    const wet = half.filter(inPuddle)
    const dry = half.filter((point) => soak(at(point))[1]! > 0.13)
    expect(dry.length).toBeGreaterThan(50)
    for (const point of dry) expect(Math.hypot(...wavesAt(point))).toBeLessThan(0.01)
    const tilts = () => wet.map((point) => Math.hypot(...wavesAt(point)))
    const before = tilts()
    // Strong enough to break a reflection, never a wall of water.
    expect(Math.max(...before)).toBeGreaterThan(0.08)
    expect(Math.max(...before)).toBeLessThan(0.6)
    rainTime.value = 0.25
    const moved = tilts().filter((tilt, i) => Math.abs(tilt - before[i]!) > 0.01)
    expect(moved.length / wet.length).toBeGreaterThan(0.1)
    rainIntensity.value = 0
    expect(Math.max(...tilts())).toBe(0)
  }, 20_000)

  test('rings fade out with distance and where they are thinner than a pixel', () => {
    storm()
    const wet = some.filter(inPuddle)
    const highest = (rest: Partial<typeof stone>) =>
      Math.max(...wet.map((point) => Math.hypot(...wavesAt(point, UP, rest))))
    expect(highest({ distance: 35 })).toBe(0)
    expect(highest({ footprint: 0.04 })).toBe(0)
  })

  test('drips run down a wall and polish it on their way', () => {
    storm()
    const rough = (x: number, y: number) => soak(at([x, y, 0], WALL))[1]!
    // Down the middle of forty columns, 9 cm apart.
    const wall = Array.from({ length: 40 }, (_, i) =>
      Array.from({ length: 15 }, (_, j) => rough(0.045 + i * 0.09, j * 0.09)),
    )
    const all = wall.flat()
    expect(Math.min(...all)).toBeGreaterThanOrEqual(0.18)
    expect(Math.min(...all)).toBeLessThan(0.3)
    const drips = all.filter((r) => r < 0.32).length / all.length
    expect(drips).toBeGreaterThan(0.05)
    expect(drips).toBeLessThan(0.5)
    // A tenth of a second later each head, where dry turns wet, is 3 to 7 cm lower.
    const head = (time: number, x: number) => {
      rainTime.value = time
      const film = Array.from({ length: 140 }, (_, i) => rough(x, i * 0.01))
      const steps = film.map((r, i) => r - film[(i + 1) % 140]!)
      const steepest = Math.max(...steps)
      return { height: steps.indexOf(steepest) * 0.01, steepest }
    }
    let heads = 0
    for (let i = 0; i < 40 && heads < 4; i++) {
      if (Math.min(...wall[i]!) > 0.3) continue
      const x = 0.045 + i * 0.09
      const [from, to] = [head(0, x), head(0.1, x)]
      if (from.steepest < 0.05 || to.steepest < 0.05) continue
      const fall = (from.height - to.height + 1.4) % 1.4
      expect(fall).toBeGreaterThan(0.015)
      expect(fall).toBeLessThan(0.085)
      heads++
    }
    expect(heads).toBe(4)
  }, 20_000)
})

type Box = { at: number[]; half: number[] }
describe('cover', () => {
  const climb = compileWgsl(RAIN_COVER_WGSL).rainCover! as unknown as (
    ...args: [number[], number, number[], CpuTexture, number]
  ) => number
  const open = (p: number[], start: number, leave = -100) => climb(p, start, [0, 0, 0], far, leave)
  let boxes: Box[] = []
  /** Exact distance to the boxes at a voxel, their thin sides padded as the bake pads them. */
  const distanceIn = (cell: number, grid: readonly number[]) => (texel: number[]) => {
    const p = texel.map((i, axis) => (i - grid[axis]! / 2 + 0.5) * cell)
    let nearest = 8
    for (const { at, half } of boxes) {
      const q = p.map((v, i) => Math.abs(v - at[i]!) - Math.max(half[i]!, cell / 2))
      const outside = Math.hypot(...q.map((v) => Math.max(v, 0)))
      nearest = Math.min(nearest, outside + Math.min(Math.max(...q), 0))
    }
    return [0, 0, 0, nearest]
  }
  const far = { load: distanceIn(CELL_FAR, GRID_FAR) }
  const near = { load: distanceIn(CELL_NEAR, GRID_NEAR) }
  const slab = (y: number, x: number, z: number, w: number, d: number): Box => ({
    at: [x, y - 0.1, z],
    half: [w / 2, 0.1, d / 2],
  })
  const onFloor = (x: number, y: number, z: number) => open([x, y, z], 0.45, RAIN_LEAVE_SURFACE)
  const floor = slab(0, 0, 0, 20, 20)
  // A storey with a floor above it, whose ceiling runs 2 m out over a terrace.
  const wall: Box = { at: [0, 1.4, -2], half: [4, 1.4, 0.1] }

  test('a storey, a balcony and a tall porch keep the ground below them dry', () => {
    for (const height of [2.4, 2.6, 2.8, 3.1, 3.6, 5, 9]) {
      boxes = [floor, slab(height + 0.2, 0, 0, 6, 6)]
      for (let x = -2.4; x <= 2.4; x += 0.3) expect(onFloor(x, 0, x / 2)).toBe(0)
      for (const x of [3.6, 4, 6, 9]) expect(onFloor(x, 0, 0)).toBe(1)
    }
  })

  test('a facade and the ground at its foot are wet, and dry under a canopy', () => {
    // Half a metre out from the face at z = -1.9, as the material looks.
    const face = (y: number) => open([0.3, y, -1.4], 0.25)
    boxes = [floor, wall]
    for (let z = -1.6; z < 3; z += 0.1) expect(onFloor(0.3, 0, z)).toBeGreaterThan(0.95)
    for (let y = 0.1; y < 2.7; y += 0.2) expect(face(y)).toBeGreaterThan(0.95)
    boxes = [floor, wall, slab(3, 0, -1, 8, 2)]
    for (let z = -1.6; z < -0.3; z += 0.1) expect(onFloor(0.3, 0, z)).toBe(0)
    for (let y = 0.1; y < 2; y += 0.2) expect(face(y)).toBe(0)
    expect(onFloor(0.3, 0, 0.8)).toBe(1)
  })

  test('a slope inside the box that stands for it is wet, and dry under a roof all the same', () => {
    // The trim of a pitched roof, from its eaves to its ridge, and a hill.
    const trim: Box = { at: [0, 6.6, 0], half: [6, 0.65, 4] }
    const hill: Box = { at: [12, 1, 0], half: [5, 3, 5] }
    boxes = [floor, trim, hill]
    for (let z = -3.8; z <= 3.8; z += 0.2)
      expect(onFloor(0.3, 7.25 - Math.abs(z) * 0.3, z)).toBeGreaterThan(0.95)
    for (let y = -1.9; y < 4; y += 0.13) expect(onFloor(12, y, 1)).toBeGreaterThan(0.95)
    // Its soffit and the walls that reach up into it do not get wet, nor does what is below it.
    expect([open([0, 6.3, 0], 0.45), open([0, 6.3, 0], 0.25), onFloor(0, 0, 0)]).toEqual([0, 0, 0])
    boxes = [floor, hill, slab(8, 12, 0, 8, 8)]
    for (let y = -1.9; y < 4; y += 0.13) expect(onFloor(12, y, 1)).toBe(0)
  })

  test('no drop falls through the ceiling it is close to, and drops fall on slopes', () => {
    const drop = (x: number, y: number, z: number) => open([x, y, z], 0, RAIN_LEAVE_DROP)
    for (const height of [2.4, 2.65, 2.8, 3.1, 3.3, 3.6, 5]) {
      const ceiling = slab(height + 0.2, 0, 0, 6, 6)
      boxes = [floor, ceiling]
      for (let y = 0.1; y < height; y += 0.07) expect(drop(0.4, y, 0.3)).toBe(0)
      // Nor beside a wall, by which it could climb out over the ceiling.
      boxes = [floor, ceiling, { at: [0, height / 2, -2], half: [3, height / 2, 0.1] }]
      for (let z = -1.9; z < 0; z += 0.05)
        for (let y = 0.1; y < height; y += 0.07) expect(drop(0.4, y, z)).toBe(0)
      // Lower, within 20 cm of the roof, it fades: it has landed.
      for (let y = height + 0.4; y < 9; y += 0.31) expect(drop(0.4, y, 0.3)).toBeGreaterThan(0.95)
      for (let y = 0.1; y < 9; y += 0.31) expect(drop(5, y, 0)).toBeGreaterThan(0.95)
    }
    // Inside of the box of a hill, where the hill itself is lower: all but its last 30 cm, which
    // could be a ceiling.
    boxes = [floor, { at: [12, 1, 0], half: [5, 3, 5] }]
    for (let y = -1; y < 6; y += 0.17)
      if (y < 3.7 || y > 4.3) expect(drop(12, y, 1)).toBeGreaterThan(0.95)
  })

  test('rain falls beyond the reach of the field', () => {
    boxes = [slab(3, 0, 0, 80, 80)]
    expect(onFloor(0, 0, 0)).toBe(0)
    for (const x of [-24, 24.1, 60]) expect(onFloor(x, 0, 0)).toBe(1)
    expect(onFloor(0, 40, 0)).toBe(1)
  })

  test('a drop splashes on the first surface under the sky, or on the ground', () => {
    const fall = compileWgsl(RAIN_LANDING_WGSL).rainLanding! as unknown as (
      ...args: [number[], number[], CpuTexture]
    ) => number
    const land = (x: number, z: number) => fall([x, z], [0, 0, 0], near)
    const table: Box = { at: [1, 0.9, 1], half: [0.6, 0.0625, 0.4] }
    boxes = [slab(0.15, 0, 0, 6, 6), table]
    for (let x = -2.7; x < 0; x += 0.17) expect(land(x, 0.3)).toBeCloseTo(0.15, 2)
    expect(land(1, 1)).toBeCloseTo(0.9625, 2)
    expect([land(4.5, 0), land(0, -5), land(40, 0)]).toEqual([0, 0, 0])
    // The top of the field is inside a floor: what is under it is not under the sky.
    boxes = [slab(0.15, 0, 0, 6, 6), { at: [0, 3, 0], half: [4, 0.3, 4] }]
    expect(land(0, 0)).toBe(0)
  })
})

describe('rooms', () => {
  type Rooms = Parameters<typeof daylightRooms.build>[0]
  type Lut = { live: Set<WeakRef<{ sync(): void }>> }
  // Compiled once, before there is any room, as a material is that outlives the edits of a scene.
  const facing = uniform(new Vector3())
  const outdoors = cpuSurface(vec4(openSide(facing), 0, 0, 1))
  const open = (point: number[], normal = UP) => {
    facing.value.fromArray(normal)
    return outdoors(point, normal)[0]
  }
  /** A box from its lowest to its highest corner. */
  const box = (x: number, y: number, z: number, x1: number, y1: number, z1: number, cuts = 1) => {
    const mesh = new Mesh(new BoxGeometry(x1 - x, y1 - y, z1 - z, cuts))
    mesh.position.set((x + x1) / 2, (y + y1) / 2, (z + z1) / 2)
    mesh.updateMatrixWorld(true)
    return mesh
  }
  /** Builds the rooms of a scene, then does what a frame does before it reads them. */
  const load = (scene: Partial<Rooms> = {}) => {
    daylightRooms.build({
      bounds: new Box3(new Vector3(), new Vector3(8, 3, 8)),
      levels: [{ y: 0, building: 0 }],
      ...{ zones: [], covers: [], walls: [], openings: [], lamps: [], virtualLampsOn: false },
      ...scene,
    })
    const { lut } = (daylightRooms as unknown as { map: { lut: Lut } }).map
    for (const binding of lut.live) binding.deref()?.sync()
  }
  /** The tables of a square room between walls `t` thick, under what covers it. */
  const build = (size: number, t: number, covers: Rooms['covers']) => {
    const [a, b] = [-t, size + t]
    const corners = [0, 1, 2, 3].map((i): [number, number] => [i % 3 ? size : 0, i > 1 ? size : 0])
    load({
      zones: [{ id: 'a', levelIndex: 0, polygon: corners }],
      covers,
      walls: [
        box(a, 0, a, b, 2.7, 0),
        box(a, 0, size, b, 2.7, b),
        box(a, 0, 0, 0, 2.7, size),
        box(size, 0, 0, b, 2.7, size),
      ].map((object) => ({ object, levelIndex: 0 })),
    })
  }
  const flat = (size: number, t: number, kind: 'ceiling' | 'roof' | 'slab' = 'ceiling') => [
    { object: box(-t, 2.7, -t, size + t, 2.9, size + t), kind },
  ]
  afterEach(() => load())

  test('a pane inside of the outline of its room, across the cells of the map, has a side in the rain', () => {
    const [turn, size] = [0.24, 6]
    const [cos, sin] = [Math.cos(turn), Math.sin(turn)]
    const at = (x: number, z: number): [number, number] => [x * cos + z * sin, z * cos - x * sin]
    const slab = box(-3, 2.7, -3, 9, 2.9, 9)
    load({
      bounds: new Box3(new Vector3(-3, 0, -3), new Vector3(9, 3, 9)),
      zones: [
        { id: 'a', levelIndex: 0, polygon: [at(0, 0), at(size, 0), at(size, size), at(0, size)] },
      ],
      covers: [{ object: slab, kind: 'ceiling' }],
    })
    const pane = [PANE_SIDE_M, -PANE_SIDE_M].map((reach) =>
      cpuSurface(vec4(openSide(facing, reach), 0, 0, 1)),
    )
    const out = [-sin, 0, -cos]
    facing.value.fromArray(out)
    for (let x = 1; x < size - 1; x += 0.03) {
      const [px, pz] = at(x, 0.12)
      expect(pane.map((open) => open([px, 1.5, pz], out)[0])).toEqual([1, 0])
    }
  })

  test('inside is dry with no distance field, its facade, its roof and its garden are not', () => {
    for (const size of [4, 4.03, 7.37]) {
      const t = size === 4 ? 0.1 : 0.3
      build(size, t, flat(size, t))
      const mid = size / 2
      const inside = [0.005, 0.05, 0.5, mid, size - 0.3, size - 0.005]
      for (const x of inside) for (const z of inside) expect(open([x, 0, z])).toBe(0)
      for (const out of [-1, 1])
        for (const y of [0.05, 1.2, 2.6]) {
          const side = out < 0 ? 0 : size
          expect(open([side, y, mid], [-out, 0, 0])).toBe(0)
          expect(open([side + out * t, y, mid], [out, 0, 0])).toBe(1)
          expect(open([side + out * (t + 0.1), 0, mid])).toBe(1)
        }
      expect(open([mid, 2.9, mid])).toBe(1)
    }
  })

  test('rain falls in a patio, and everywhere in a scene with no room', () => {
    build(4, 0.1, [])
    expect(open([2, 0, 2])).toBe(1)
    load()
    expect(open([2, 0, 2])).toBe(1)
  })

  test('a room is dry under a bare roof, and up to the ridge of a pitched one', () => {
    for (const kind of ['roof', 'slab'] as const) {
      build(4, 0.1, flat(4, 0.1, kind))
      expect([open([2, 0, 2]), open([0, 2.6, 2], EAST), open([2, 2.9, 2])]).toEqual([0, 0, 1])
    }
    for (const size of [4, 7.37]) {
      // A slab bent along its middle: eaves at 2.6 m, a ridge at 4.6 m.
      const m = size / 2
      const pitch = box(-0.5, 2.6, -0.5, size + 0.5, 2.8, size + 0.5, 2)
      const corners = pitch.geometry.getAttribute('position')
      for (let i = 0; i < corners.count; i++)
        if (Math.abs(corners.getX(i)) < 1e-6) corners.setY(i, corners.getY(i) + 2)
      build(size, 0.1, [{ object: pitch, kind: 'roof' }])
      for (const y of [0.05, 2.4, 3, 3.5, 4, 4.5]) {
        expect(open([m, y, 0], WALL)).toBe(0)
        expect(open([m, y, -0.1], NORTH)).toBe(1)
      }
      const up = [-0.7, 0.7, 0]
      expect([open([m, 0, m]), open([m - 0.1, 4.75, m], up)]).toEqual([0, 1])
    }
  })
})

describe('weather', () => {
  const run = (target: number, seconds: number) => {
    for (let i = 0; i < seconds * 60; i++) stepRain(target, 1 / 60)
  }

  test('only a rainy weather or a set level rains', () => {
    for (const weather of ['clear', 'fair', 'cloudy', 'overcast'])
      expect(rainLevel(weather)).toBe(0)
    expect(rainLevel('rain')).toBe(0.7)
    expect(rainLevel('clear', 0.4)).toBe(0.4)
    expect(rainLevel('storm', 0)).toBe(0)
    useRain.getState().setLevel(1)
    expect(rainLevel('clear')).toBe(1)
    useRain.getState().setLevel(null)
  })

  test('soaks, pools, then dries to exactly nothing', () => {
    run(1, 1)
    expect(rainWetness.value).toBeCloseTo(0.15, 2)
    run(1, 12)
    expect([rainIntensity.value, rainWetness.value, rainPuddleCoverage.value]).toEqual([1, 1, 0.62])
    run(0, 5)
    expect(rainIntensity.value).toBe(0)
    expect(rainWetness.value).toBeGreaterThan(0.8)
    run(0, 40)
    expect(rainWetness.value).toBe(0)
    expect(rainPuddleCoverage.value).toBe(0)
    // A stalled frame counts for a tenth of a second at most.
    stepRain(1, 30)
    expect(rainWetness.value).toBeCloseTo(0.015, 6)
  })
})

const fragment = (material: MeshStandardNodeMaterial, textures?: number) =>
  shaders(new Mesh(new PlaneGeometry(), material), textures).fragmentShader

describe('rain in a material', () => {
  const count = (shader: string, pattern: RegExp) => shader.match(pattern)?.length ?? 0
  const rainy = (textures?: number) => {
    const material = new MeshStandardNodeMaterial()
    applyRainFinish(material)
    return fragment(material, textures)
  }

  test('binds no sampler, and the map of the roofs alone where the device has room for it', () => {
    const dry = fragment(new MeshStandardNodeMaterial())
    const textures = (shader: string) => count(shader, /var \w+ : texture_/g)
    bindRainCover(coverField())
    setRainProgram(true)
    // Without that map there are two for the rooms, and a loop through them for a Mac to compile.
    expect(textures(rainy(48))).toBe(textures(dry) + 1)
    expect(textures(rainy(16))).toBe(textures(dry) + 2)
    for (const wet of [rainy(48), rainy(16)]) {
      expect(count(wet, /: sampler\b/g)).toBe(count(dry, /: sampler\b/g))
      expect(count(wet, /texture_3d</g)).toBe(0)
      expect(count(wet, /textureSample/g)).toBe(count(dry, /textureSample/g))
    }
  })

  test('sets the shared normal and takes derivatives before its first branch', () => {
    setRainProgram(true)
    const shader = rainy()
    const main = shader.slice(shader.indexOf('@fragment'))
    expect(main.indexOf('normalWorldGeometry =')).toBeGreaterThan(0)
    expect(main.indexOf('normalWorldGeometry =')).toBeLessThan(main.indexOf('if ('))
    const branches = main.split('\n').filter((line) => /^\t{2,}/.test(line))
    expect(branches.length).toBeGreaterThan(100)
    expect(branches.join('\n')).not.toMatch(/dpd[xy]|fwidth|normalWorldGeometry =/)
  })

  test('comes after what the hooks make of a surface, and changes none of it while dry', () => {
    installDaylightMaterialHooks()
    const map = new DataTexture(new Uint8Array(4), 1, 1)
    const materials = [
      () => new MeshStandardNodeMaterial(),
      () => new MeshStandardNodeMaterial({ map, normalMap: map, roughnessMap: map }),
      () => Object.assign(new MeshStandardNodeMaterial(), { roughnessNode: float(0.5) }),
    ]
    /** What is written of the surface outside of any branch, whatever its variables are called. */
    const writes = (shader: string) =>
      shader
        .split('\n')
        .filter((line) =>
          /^\t(Roughness|DiffuseColor|DiffuseContribution|Metalness)\b.* = /.test(line),
        )
        .map((line) => line.replace(/(nodeVar|nodeConst|nodeUniform)\d+/g, '$1'))
    const lit = (make: () => MeshStandardNodeMaterial) =>
      shaders(new Mesh(new PlaneGeometry(), make()), 48, true).fragmentShader
    for (const make of materials) {
      setRainProgram(false)
      const dry = lit(make)
      setRainProgram(true)
      const rainy = lit(make)
      expect(writes(dry).length).toBeGreaterThan(3)
      expect(writes(rainy)).toEqual(writes(dry))
      // The film and the mirror are the last word on the roughness before the lights.
      const rain = rainy.lastIndexOf('\t\tRoughness = ')
      expect(rain).toBeGreaterThan(rainy.lastIndexOf('\n\tRoughness = '))
      expect(rain).toBeLessThan(rainy.indexOf('directDiffuse = '))
    }
  })

  test('only darkens and smooths what holds no water: the leaves, blades and other cutouts', () => {
    const wet = (material: MeshStandardNodeMaterial) => {
      applyRainFinish(material)
      const { fragmentShader, uniforms } = shaders(new Mesh(new PlaneGeometry(), material))
      const read = new Set(uniforms.fragment.map(({ node }) => node as unknown))
      const { rainWetness: wetness, rainPuddleCoverage: puddles, rainTime: time } = rainUniforms
      return {
        ownNormal: Object.hasOwn(material, 'setupNormal'),
        reads: [wetness, puddles, time].map((node) => read.has(node)),
        derivatives: count(fragmentShader, /dpd[xy]|fwidth/g),
        roofs: count(fragmentShader, /= .*rainShelter\(/g),
        roughens: count(fragmentShader, /^\t+Roughness = /gm),
      }
    }
    const moved = () => Object.assign(new MeshStandardNodeMaterial(), { positionNode: vec3(1) })
    const leaves = [() => new MeshStandardNodeMaterial({ alphaTest: 0.29 }), moved]
    const dry = shaders(new Mesh(new PlaneGeometry(), moved())).fragmentShader
    for (const covered of [false, true]) {
      bindRainCover(covered ? coverField() : null)
      setRainProgram(true)
      for (const leaf of leaves)
        expect(wet(leaf())).toEqual({
          ownNormal: false,
          reads: [true, false, false],
          derivatives: count(dry, /dpd[xy]|fwidth/g),
          roofs: +covered,
          roughens: count(dry, /^\t+Roughness = /gm) + 1,
        })
      // A solid keeps its puddles, its rings, its drips and its shelter.
      const solid = wet(new MeshStandardNodeMaterial())
      expect(solid).toMatchObject({ ownNormal: true, reads: [true, true, true], roofs: +covered })
      expect(solid.derivatives).toBeGreaterThan(count(dry, /dpd[xy]|fwidth/g))
    }
  })

  test('is in the program of solids and panes, not of water, sky and other blends', () => {
    const material = new MeshStandardNodeMaterial()
    const pane = new MeshStandardNodeMaterial({ transparent: true, name: 'glass' })
    const railing = pane.clone()
    pane.userData.isOpeningGlass = true
    const leaf = new MeshStandardNodeMaterial({ alphaTest: 0.5 })
    const none = [
      new MeshStandardNodeMaterial({ transparent: true }),
      Object.assign(new MeshStandardNodeMaterial(), { userData: { isWaterReflector: true } }),
      Object.assign(new MeshStandardNodeMaterial(), { userData: { daylightSky: true } }),
    ]
    for (const each of [material, pane, railing, leaf, ...none]) expect(rainFinish(each)).toBe('')
    expect(setRainProgram(true)).toBe(true)
    expect(setRainProgram(true)).toBe(false)
    const keys = ['rain:1', 'rain:pane', 'rain:glass', 'rain:0']
    expect([material, pane, railing, leaf].map(rainFinish)).toEqual(keys)
    for (const each of none) expect(rainFinish(each)).toBe('')
    bindRainCover(coverField())
    expect(setRainProgram(true)).toBe(true)
    expect(rainFinish(material)).toBe('cover:1')
    // It keeps its program when the field goes: only the reading of it stops.
    bindRainCover(null)
    expect(setRainProgram(true)).toBe(false)
    expect(setRainProgram(false)).toBe(true)
    expect(rainFinish(material)).toBe('')
  })
})
