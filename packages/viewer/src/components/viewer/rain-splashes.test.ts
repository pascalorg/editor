import { afterEach, describe, expect, test } from 'bun:test'
import { Color, Group, PerspectiveCamera, SpotLight, Vector3 } from 'three'
import { vec3, vec4 } from 'three/tsl'
import { cpuNode } from '../../lib/daylight/__tests__/node-cpu'
import { plane, type Shape, trace, turned } from '../../lib/daylight/__tests__/screen-scene'
import { type CpuTexture, compileWgsl } from '../../lib/daylight/__tests__/wgsl-cpu'
import type { RoomLamp } from '../../lib/daylight/rooms'
import { CELL_FAR, GRID_FAR } from '../../lib/daylight/ultra-sdf-scene'
import {
  aimRainBeams,
  placeRainGlows,
  RAIN_GLOWS,
  RAIN_SEEN_WGSL,
  RAIN_STRIKE_WGSL,
  RAIN_SUN_WGSL,
  RING,
  rainBeams,
  rainGlows,
  rainPhase,
  SPRAY,
  splashShape,
} from './rain-splashes'

type Matrix = { columns: number[][] }
const matrix = (elements: number[]): Matrix => ({
  columns: [0, 4, 8, 12].map((i) => elements.slice(i, i + 4)),
})

describe('a splash lands on what the view shows', () => {
  const size = [320, 180]
  const strike = compileWgsl(`${RAIN_SEEN_WGSL}\n${RAIN_STRIKE_WGSL}`).rainStrike! as unknown as (
    ...args: [number[], number[], Matrix, Matrix, Matrix, number, CpuTexture]
  ) => number[]

  /** Looks at `shapes` and returns where a drop meets them: height, x and z of the normal, found. */
  const view = (shapes: Shape[], eye: number[], target: number[]) => {
    const camera = new PerspectiveCamera(50, size[0]! / size[1]!, 0.1, 200)
    camera.position.fromArray(eye)
    camera.lookAt(...(target as [number, number, number]))
    camera.updateMatrixWorld()
    const toClip = camera.projectionMatrix.clone().multiply(camera.matrixWorldInverse)
    const depth: CpuTexture = {
      size,
      load([x, y]) {
        const ndc = [((x! + 0.5) / size[0]!) * 2 - 1, 1 - ((y! + 0.5) / size[1]!) * 2]
        const far = new Vector3(ndc[0]!, ndc[1]!, 0.5).unproject(camera)
        const ray = far.sub(camera.position).normalize()
        const hit = trace(shapes, eye, ray.toArray())
        if (!hit) return 1 as unknown as number[]
        const at = ray.multiplyScalar(hit.t).add(camera.position).project(camera)
        return at.z as unknown as number[]
      },
    }
    return (x: number, z: number) =>
      strike(
        [x, z],
        eye,
        matrix(toClip.elements),
        matrix(camera.projectionMatrixInverse.elements),
        matrix(camera.matrixWorld.elements),
        -1,
        depth,
      )
  }
  const ground = plane('ground', [0, 1, 0], 0)

  test('on the ground, and in the same place from anywhere', () => {
    for (const eye of [
      [0, 1.7, 8],
      [6, 3, 3],
      [0.1, 9, 0.1],
    ]) {
      const [height, nx, nz, found] = view([ground], eye, [0, 0, 0])(0.4, -0.7)
      expect(found).toBe(1)
      expect(Math.abs(height!)).toBeLessThan(0.05)
      expect(Math.hypot(nx!, nz!)).toBeLessThan(0.05)
    }
  })

  test('on the top of a rock and down its shoulders, which throw it outwards', () => {
    const rock = turned(
      'rock',
      [0, 0],
      [1.5, 1.5],
      [
        [0, 1.2],
        [0.5, 1.1],
        [1, 0.2],
        [1, 0],
      ],
    )
    const land = view([ground, rock], [0, 3, 6], [0, 0.6, 0])
    expect(land(0.1, 0.2)[3]).toBe(1)
    expect(land(0.1, 0.2)[0]).toBeCloseTo(1.17, 1)
    // Halfway down a face of 50 degrees that looks at the camera.
    const [height, nx, nz, found] = land(0, 1.1)
    expect(found).toBe(1)
    expect(height).toBeCloseTo(0.68, 1)
    expect(nz!).toBeGreaterThan(0.6)
    expect(Math.abs(nx!)).toBeLessThan(0.1)
    // Behind it the ground is out of sight.
    expect(land(0, -2)[3]).toBe(0)
  })

  test('on pitched roofs and hills, whatever their height', () => {
    const pitch = Math.SQRT1_2
    const hill = plane('hill', [0, pitch, pitch], 30 * pitch)
    const land = view([hill], [0, 34, 6], [0, 30, 0])
    for (const z of [-1, 0, 1]) {
      const [height, , nz, found] = land(0.3, z)
      expect(found).toBe(1)
      expect(height).toBeCloseTo(30 - z, 1)
      expect(nz).toBeCloseTo(pitch, 1)
    }
  })

  test('not on walls, on the sky or out of view', () => {
    const wall = plane('wall', [0, 0, 1], -2)
    expect(view([wall], [0, 1.7, 8], [0, 1.7, 0])(0, -2.01)[3]).toBe(0)
    expect(view([], [0, 1.7, 8], [0, 0, 0])(0, 0)[3]).toBe(0)
    const land = view([ground], [0, 1.7, 8], [0, 0, 0])
    for (const [x, z] of [
      [0, 12],
      [40, 0],
    ])
      expect(land(x!, z!)[3]).toBe(0)
  })
})

describe('the light on the rain', () => {
  const phase = cpuNode({ turn: 'float' }, ({ turn }) => vec3(rainPhase(turn)))
  const sent = (turn: number) => phase({ turn })[0]!

  test('goes on through a drop, some of it comes back, and little leaves to the sides', () => {
    expect(sent(1)).toBeGreaterThan(sent(0) * 20)
    expect(sent(-1)).toBeGreaterThan(sent(0) * 2)
    // No light is made: over all directions it is what came in.
    let total = 0
    for (let i = 0; i < 2000; i++) total += sent(((i + 0.5) / 2000) * 2 - 1) / 2000
    expect(total).toBeCloseTo(1, 2)
  })

  test('stops at the house on its way from the sun', () => {
    const sun = compileWgsl(RAIN_SUN_WGSL).rainSun! as unknown as (
      ...args: [number[], number[], number[], CpuTexture]
    ) => number
    // A wall 1 m thick that stands at x = 6.
    const field: CpuTexture = {
      size: [...GRID_FAR],
      load: ([x]) => {
        const at = (x! + 0.5 - GRID_FAR[0] / 2) * CELL_FAR
        return [0, 0, 0, Math.abs(at - 6) - 0.5]
      },
    }
    const centre = [0, 0, 0]
    expect(sun([0, 0, 0], [1, 0, 0], centre, field)).toBe(0)
    expect(sun([0, 0, 0], [-1, 0, 0], centre, field)).toBe(1)
    expect(sun([9, 0, 0], [1, 0, 0], centre, field)).toBe(1)
    // Out of the field there is nothing to stand in the way.
    expect(sun([0, 0, 0], [1, 0, 0], [500, 0, 0], field)).toBe(1)
  })

  test('follows the headlights, and forgets them once they are dark or gone', () => {
    const rig = new Group()
    for (const side of [-1, 1]) {
      const lamp = new SpotLight(0xffffff, 28, 48, 0.5, 0.5, 1.6)
      lamp.position.set(side, 0.6, 0)
      lamp.target.position.set(side, 0.6, -10)
      rig.add(lamp, lamp.target)
    }
    rig.position.set(5, 0, 0)
    rig.updateMatrixWorld()
    aimRainBeams(rig)
    expect(rainBeams.count.value).toBe(2)
    const [from, along, light] = [rainBeams.from, rainBeams.along, rainBeams.light].map(
      ({ array }) => (array as { toArray(): number[] }[])[0]!.toArray(),
    )
    for (const [i, value] of [4, 0.6, 0, 48].entries()) expect(from![i]).toBeCloseTo(value, 5)
    for (const [i, value] of [0, 0, -1, Math.cos(0.5)].entries())
      expect(along![i]).toBeCloseTo(value, 5)
    for (const [i, value] of [28, 28, 28, Math.cos(0.25)].entries())
      expect(light![i]).toBeCloseTo(value, 5)
    expect(rainBeams.decay.value).toBe(1.6)
    for (const lamp of rig.children) if (lamp instanceof SpotLight) lamp.intensity = 0
    aimRainBeams(rig)
    expect(rainBeams.count.value).toBe(0)
    aimRainBeams(null)
    expect(rainBeams.count.value).toBe(0)
  })
})

describe('every light close by has drops of its own', () => {
  const eye = new Vector3(0, 1.7, 0)
  const lamp = (x: number, y: number, more: Partial<RoomLamp> = {}): RoomLamp => ({
    position: new Vector3(x, y, 0),
    color: new Color('#ffe5b8'),
    intensity: 7,
    range: 9,
    on: true,
    ...more,
  })
  const down = { direction: new Vector3(0, -1, 0), cosOuter: 0.7, cosInner: 0.9 }
  const boxes = () =>
    (rainGlows.boxes.array as { toArray(): number[] }[])
      .map((box) => box.toArray())
      .filter((box) => box[3]! > 0)
  afterEach(() => aimRainBeams(null))

  test('the light of a street lamp that a plugin mounts, below it, and a bollard, around it', () => {
    // As the harvester of scene lights hands it over: a spot with no item to it.
    const street = lamp(10, 5.2, { itemId: 'scene-light:1', spot: down })
    placeRainGlows(eye, [street, lamp(-6, 0.9, { itemId: 'item_1' })])
    const [bollard, pole] = boxes()
    // Close around it, and mostly below its head: it lights nothing above.
    expect(bollard![0]).toBe(-6)
    expect(bollard![1]).toBeLessThan(0.6)
    expect(bollard![1]! - bollard![3]! / 2).toBeLessThan(0)
    expect(bollard![3]).toBeLessThan(4)
    const [x, y, , side] = pole!
    expect(x).toBe(10)
    // From its head down to the road.
    expect(y! + side! / 2).toBeGreaterThan(5.2)
    expect(y! - side! / 2).toBeLessThan(0.3)
  })

  test('none for a lamp that is off or far away, and one for the bulbs of one fitting', () => {
    placeRainGlows(eye, [lamp(3, 2, { on: false }), lamp(80, 5), lamp(9, 5), lamp(9.2, 5)])
    expect(boxes()).toHaveLength(1)
  })

  test('the nearest of many, whatever their order, after the headlights', () => {
    const many = Array.from({ length: 30 }, (_, i) => lamp(((i * 7) % 30) + 2, 3))
    placeRainGlows(eye, many)
    expect(boxes().map(([x]) => x)).toEqual(Array.from({ length: RAIN_GLOWS }, (_, i) => i + 2))
    // They have faded out where the next one would take over.
    expect(rainGlows.reach.value).toBeCloseTo(Math.hypot(RAIN_GLOWS + 2, 1.3), 5)
    const rig = new Group()
    const beam = new SpotLight(0xffffff, 28, 48, 0.5, 0.5, 1.6)
    beam.position.set(-9, 0.6, 0)
    beam.target.position.set(-9, 0.6, -10)
    rig.add(beam, beam.target)
    rig.updateMatrixWorld()
    aimRainBeams(rig)
    placeRainGlows(eye, many)
    expect(boxes()).toHaveLength(RAIN_GLOWS)
    expect(boxes()[0]![0]).toBe(-9)
    expect(boxes()[1]![0]).toBe(2)
  })

  test('drawn only for those in view, first in the list, and with no fade as the eye turns', () => {
    const camera = new PerspectiveCamera(50, 16 / 9, 0.1, 100)
    camera.position.copy(eye)
    const ring = [lamp(12, 3), lamp(-9, 3), lamp(20, 3), lamp(-15, 3)]
    const seen = (x: number) => {
      camera.lookAt(x, 1.7, 0)
      camera.updateMatrixWorld()
      placeRainGlows(eye, ring, camera)
      expect(rainGlows.count).toBe(boxes().length)
      return [boxes().map(([at]) => at), rainGlows.reach.value]
    }
    expect(seen(10)).toEqual([[12, 20], seen(-10)[1]])
    expect(seen(-10)[0]).toEqual([-9, -15])
  })
})

describe('the picture of a splash', () => {
  const [WIDE, HIGH] = SPRAY
  const [ACROSS, UP] = [18, 18]
  const shape = cpuNode({ corner: 'vec3', life: 'vec3', tilt: 'float' }, ({ corner, life, tilt }) =>
    vec3(splashShape(corner, vec3(WIDE, HIGH, 0).xy, vec4(life, tilt), vec3(0.006, 0, 0).x)),
  )
  const SEEN = 0.08
  const at = (i: number, j: number, age: number, tilt: number, seed: number) =>
    shape({ corner: [i / (ACROSS - 1), j / (UP - 1), 0], life: [age, seed, seed * 0.7], tilt })[0]!
  const drawn = new Map<string, number[][]>()
  /** What is lit at an age, as [x, height] in metres from where it landed. */
  const lit = (age: number, tilt = 0.4) => {
    const key = `${age} ${tilt}`
    const found = drawn.get(key) ?? []
    if (drawn.has(key)) return found
    const values: number[] = []
    for (let i = 0; i < ACROSS; i++)
      for (let j = 0; j < UP; j++) {
        values.push(at(i, j, age, tilt, 0.3))
        if (values.at(-1)! > SEEN)
          found.push([(i / (ACROSS - 1) - 0.5) * WIDE, (j / (UP - 1)) * HIGH - RING])
      }
    expect(Math.min(...values)).toBeGreaterThanOrEqual(0)
    expect(Math.max(...values)).toBeLessThanOrEqual(1)
    drawn.set(key, found)
    return found
  }
  const top = (points: number[][]) => Math.max(...points.map(([, y]) => y!))

  test('is a few centimetres of spray, which leaps up, falls back and is gone', () => {
    expect(top(lit(0.04))).toBeLessThan(0.025)
    const highest = top(lit(0.2))
    expect(highest).toBeGreaterThan(0.02)
    expect(highest).toBeLessThan(0.065)
    expect(top(lit(0.5))).toBeLessThan(highest)
    expect(lit(0.5).length).toBeGreaterThan(0)
    expect(lit(1)).toEqual([])
  }, 20_000)

  test('keeps inside of its box', () => {
    // Nothing is left at its sides and its top, where it would be cut.
    const edge = Array.from({ length: UP }, (_, j) => [
      [0, j],
      [ACROSS - 1, j],
      [j, UP - 1],
    ]).flat()
    for (const seed of [0.1, 0.45, 0.9])
      for (const age of [0.1, 0.25, 0.5, 0.8])
        for (const [i, j] of edge) expect(at(i!, j!, age, 1, seed)).toBeLessThanOrEqual(SEEN)
  }, 20_000)

  test('leaves most of what is behind it to be seen', () => {
    for (const age of [0.04, 0.2, 0.5]) {
      expect(lit(age).length).toBeGreaterThan(0)
      expect(lit(age).length).toBeLessThan((ACROSS * UP) / 5)
    }
  }, 20_000)

  test('opens a ring that is as flat as the surface is seen', () => {
    const below = (tilt: number) => Math.min(...lit(0.3, tilt).map(([, y]) => y!))
    expect(below(1)).toBeLessThan(-0.012)
    expect(below(0.2)).toBeGreaterThan(-0.008)
  }, 20_000)
})
