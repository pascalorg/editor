import { describe, expect, test } from 'bun:test'
import { Color, PerspectiveCamera, Scene, Vector3, WebGPUCoordinateSystem } from 'three'
import { mrt, output, vec4, velocity } from 'three/tsl'
import { type Node, PassNode } from 'three/webgpu'
import { buildFragment } from './__tests__/node-cpu'
import { matrix, plane, type Shape, screen, turned } from './__tests__/screen-scene'
import { compileWgsl } from './__tests__/wgsl-cpu'
import { BEVEL_PIXELS, BEVEL_RADIUS, createEdgeBevel, edgeBevelWgsl } from './ultra-edge-bevel'
import { createSdfTrace } from './ultra-sdf-trace'

const SIZE: [number, number] = [1600, 900]
const LUMA = [0.2126, 0.7152, 0.0722]
const luma = (c: readonly number[]) => c.reduce((sum, v, i) => sum + v * LUMA[i]!, 0)
const kernels = {
  standard: compileWgsl(edgeBevelWgsl(false)).edgeBevel!,
  reversed: compileWgsl(edgeBevelWgsl(true)).edgeBevel!,
}

type Finish = {
  light: number[]
  mirror?: number[]
  rough?: number
  f0?: number
  sun?: number
  alpha?: number
}
type Hit = { p: number[]; n: readonly number[]; name: string }
type Look = (hit: Hit) => Finish

/** The faces of a box that `sides` names, each under its own name: `top`, `front` or `right`. */
const box = (min: number[], max: number[], sides = ['top', 'front', 'right']): Shape[] => {
  const inside = (axis: number) => (p: readonly number[]) =>
    p.every((v, i) => i === axis || (v >= min[i]! && v <= max[i]!))
  const faces = { right: 0, top: 1, front: 2 }
  return Object.entries(faces).flatMap(([name, axis]) =>
    sides.includes(name)
      ? [
          plane(
            name,
            [0, 1, 2].map((i) => Number(i === axis)),
            max[axis]!,
            inside(axis),
          ),
        ]
      : [],
  )
}
const wall = plane('wall', [0, 0, 1], -1)

function photograph(
  shapes: Shape[],
  look: Look,
  {
    from = [0.6, 1.5, 1.7],
    to = [0, 0.9, 0],
    relief = (hit: Hit): readonly number[] => hit.n,
    reversed = false,
    sun = [0, 1, 0],
    key = [0, 0, 0],
    size = SIZE,
  } = {},
) {
  const camera = new PerspectiveCamera(46, 16 / 9, 0.1, 1000)
  camera.coordinateSystem = WebGPUCoordinateSystem
  Object.assign(camera, { _reversedDepth: reversed })
  camera.position.fromArray(from)
  camera.lookAt(new Vector3(...to))
  camera.updateMatrixWorld()
  camera.updateProjectionMatrix()
  const view = screen(shapes, camera, size)
  const paint = (of: (hit: Hit) => number[], none = [0, 0, 0, 0]) =>
    view.image((x, y) => (view.at(x, y) ? of(view.at(x, y)!) : none))
  const eightBits = (v: number) => Math.round(v * 255) / 255
  const normal = paint((hit) => {
    const n = new Vector3(...(relief(hit) as [number, number, number]))
    return [
      ...n
        .normalize()
        .transformDirection(camera.matrixWorldInverse)
        .toArray()
        .map((v) => eightBits(v * 0.5 + 0.5)),
      1,
    ]
  })
  const mirror = (hit: Hit) => look(hit).mirror ?? [0, 0, 0]
  const images = [
    view.image((x, y) => view.at(x, y)?.depth ?? (reversed ? 0 : 1)),
    normal,
    paint((hit) => [...look(hit).light.map((v, i) => v + mirror(hit)[i]!), look(hit).alpha ?? 1]),
    paint((hit) => [...mirror(hit), look(hit).rough ?? 0.9]),
    paint((hit) => [look(hit).sun ?? 0, look(hit).f0 ?? 0.04, 0, 0]),
  ]
  const lens = [camera.projectionMatrix, camera.projectionMatrixInverse, camera.matrixWorld].map(
    matrix,
  )
  const kernel = kernels[reversed ? 'reversed' : 'standard']
  const bevel = (x: number, y: number) =>
    kernel([(x + 0.5) / size[0], (y + 0.5) / size[1]], ...images, ...lens, sun, key) as number[]
  /** Pixels of a straight line on screen, across the image of the world point `p`. */
  const across = (p: number[], reach: number, [dx, dy] = [0, 1]) => {
    const [x, y] = view.pixel(p)
    return Array.from({ length: 2 * reach + 1 }, (_, i) => {
      const at = [x + dx! * (i - reach), y + dy! * (i - reach)] as [number, number]
      return { at, hit: view.at(...at)!, light: bevel(...at) }
    })
  }
  /** The most the bevel changes any pixel of a window around the image of `p`. */
  const most = (p: number[], reach = 24, step = 1) => {
    const [cx, cy] = view.pixel(p)
    let [found, seen] = [0, 0]
    const names = new Set<string>()
    for (let y = cy - reach; y <= cy + reach; y += step)
      for (let x = cx - reach; x <= cx + reach; x++) {
        if (x < 0 || y < 0 || x >= size[0] || y >= size[1]) continue
        const change = bevel(x, y)
        names.add(view.at(x, y)?.name ?? 'sky')
        for (const v of change) {
          expect(Number.isFinite(v)).toBe(true)
          if (v !== 0) seen++
          found = Math.max(found, Math.abs(v))
        }
      }
    return { found, seen, names }
  }
  return { view, bevel, across, most, camera }
}

const COUNTER = [0, 0.9, 0.3]
const counter = box([-1, 0.6, -0.4], [0.5, 0.9, 0.3])
/** White marble whose top is in the light of a window, over a front in shade. */
const marble =
  (rough = 0.9, mirror?: number[]): Look =>
  ({ name }) => ({
    light: name === 'top' ? [0.62, 0.61, 0.58] : [0.16, 0.15, 0.13],
    rough,
    mirror,
    f0: 0.045,
  })

describe('an edge between two faces of a solid', () => {
  test('of matte marble turns from one light to the other, and never leaves the two', () => {
    const { across } = photograph(counter, marble())
    const line = across(COUNTER, 9).map(({ hit, light }) => {
      const own = marble()(hit).light
      return { name: hit.name, own: own[1]!, now: own[1]! + light[1]! }
    })
    const [top, front] = [
      line.filter(({ name }) => name === 'top'),
      line.filter(({ name }) => name === 'front'),
    ]
    expect(top.length).toBeGreaterThan(5)
    expect(front.length).toBeGreaterThan(5)
    // From the light of the top to that of the front without a step back: no bright line, no dark one.
    for (let i = 1; i < line.length; i++)
      expect(line[i]!.now).toBeLessThanOrEqual(line[i - 1]!.now + 1e-9)
    // The cliff of one pixel was 0.46. What is left of it at the edge is less than half.
    expect(top.at(-1)!.now - front[0]!.now).toBeLessThan(0.23)
    expect(front[0]!.now).toBeWithin(0.25, 0.4)
    // And it is a bevel, not a blur: a few pixels off nothing has changed.
    for (const { own, now } of [...top.slice(0, 4), ...front.slice(5)]) expect(now).toBe(own)
  })

  test('glints if it is polished, more with its F0, and not at all if it is matte', () => {
    // Both faces in the same light: all that shows is the glint.
    const even =
      (rough: number, f0: number): Look =>
      () => ({ light: [0.4, 0.38, 0.33], rough, f0 })
    const glint = (rough: number, f0 = 0.045) =>
      Math.max(
        ...photograph(counter, even(rough, f0))
          .across(COUNTER, 5)
          .map(({ light }) => luma(light)),
      )
    const [polished, satin, plaster] = [glint(0.18), glint(0.6), glint(0.9)]
    expect(polished).toBeWithin(0.01, 0.12)
    expect(satin).toBeWithin(0.0005, polished * 0.6)
    expect(plaster).toBeLessThan(1e-15) // What rounding leaves.
    expect(glint(0.18, 0.09)).toBeGreaterThan(1.6 * polished)
  })

  test('of steel catches the light its faces mirror', () => {
    const steel: Look = ({ name }) => ({
      light: [0, 0, 0],
      mirror: name === 'top' ? [0.3, 0.3, 0.3] : [0.12, 0.12, 0.12],
      rough: 0.25,
      f0: 0.56,
    })
    const line = photograph(counter, steel).across(COUNTER, 6)
    const shown = line.map(({ hit, light }) => steel(hit).mirror![1]! + light[1]!)
    expect(Math.max(...shown)).toBeWithin(0.33, 0.9)
  })

  test('shows the sun only where the sun is, on the side that faces it', () => {
    const lit =
      (sun: number): Look =>
      () => ({ light: [0.4, 0.4, 0.4], rough: 0.2, f0: 0.045, sun })
    const glint = (sun: number, way: number[]) =>
      Math.max(
        ...photograph(counter, lit(sun), { sun: way, key: [3, 3, 3] })
          .across(COUNTER, 5)
          .map(({ light }) => light[1]!),
      )
    // Half way between the two faces, seen from the side of the camera.
    const facing = new Vector3(-0.35, 0.75, 0.55).normalize().toArray()
    const behind = [0, 0.2, -0.98]
    const shade = photograph(counter, () => ({
      light: [0.4, 0.4, 0.4],
      rough: 0.2,
      f0: 0.045,
    })).across(COUNTER, 5)
    const room = Math.max(...shade.map(({ light }) => light[1]!))
    expect(glint(0, facing)).toBeCloseTo(room, 9)
    expect(glint(0.5, facing)).toBeGreaterThan(room + 0.05)
    expect(glint(0.5, behind)).toBeLessThan(room)
  })

  test('has no holes: each pixel along it turns, on both sides, in a single image', () => {
    const { view, bevel } = photograph(counter, marble(), { from: [0.3, 1.35, 1.1] })
    let edge = 0
    for (let x = -0.4; x < 0.4; x += 0.004) {
      const [px, py] = view.pixel([x, 0.9, 0.3])
      const first = [py - 1, py, py + 1].find((y) => view.at(px, y)?.name === 'front')!
      expect(view.at(px, first - 1)?.name).toBe('top')
      expect(bevel(px, first)[1]!).toBeGreaterThan(0.05)
      expect(bevel(px, first - 1)[1]!).toBeLessThan(-0.05)
      edge++
    }
    expect(edge).toBeGreaterThan(190)
  })

  test.each([5, 8, 16])(
    'has none seen from %d degrees over the counter, where its pixels are long',
    (degrees) => {
      const angle = (degrees * Math.PI) / 180
      const from = [0.05, 0.9 + 2 * Math.sin(angle), 0.3 + 2 * Math.cos(angle)]
      const { view, bevel } = photograph(counter, marble(), { from, to: [0.15, 0.9, 0.3] })
      for (let x = -0.4; x < 0.4; x += 0.004) {
        const [px, py] = view.pixel([x, 0.9, 0.3])
        const first = [py - 1, py, py + 1].find((y) => view.at(px, y)?.name === 'front')!
        expect(bevel(px, first)[1]!).toBeGreaterThan(0.02)
      }
    },
  )

  test('under another material takes the level of its light, not its colour', () => {
    const oak = [0.12, 0.07, 0.035]
    const look: Look = ({ name }) =>
      name === 'top'
        ? { light: [0.7, 0.7, 0.68], rough: 0.15, f0: 0.045 }
        : { light: oak, rough: 0.6 }
    const front = photograph(counter, look)
      .across(COUNTER, 6)
      .filter(({ hit }) => hit.name === 'front')
    const [r, g, b] = front[0]!.light as [number, number, number]
    expect(g).toBeGreaterThan(0.01)
    expect((oak[0]! + r) / (oak[2]! + b)).toBeGreaterThan(2.4)
    expect(oak[1]! + g).toBeLessThan(2 * oak[1]!)
  })

  test('where three faces meet stays between them', () => {
    const lights: Record<string, number> = { top: 0.6, front: 0.2, right: 0.35 }
    const look: Look = ({ name }) => ({ light: [1, 1, 1].map(() => lights[name]!) })
    const { view, bevel } = photograph(counter, look, {
      from: [1.4, 1.5, 1.4],
      to: [0.5, 0.85, 0.3],
    })
    const [cx, cy] = view.pixel([0.5, 0.9, 0.3])
    let turned = 0
    for (let y = cy - 8; y <= cy + 8; y++)
      for (let x = cx - 8; x <= cx + 8; x++) {
        const hit = view.at(x, y)
        if (!hit) continue
        const now = lights[hit.name]! + bevel(x, y)[1]!
        expect(now).toBeWithin(0.2 - 1e-9, 0.6 + 1e-9)
        if (bevel(x, y)[1] !== 0) turned++
      }
    expect(turned).toBeGreaterThan(30)
  })
})

describe('nothing at all, to the last bit,', () => {
  const bright: Look = ({ name }) => ({
    light: name === 'wall' || name === 'top' ? [0.8, 0.8, 0.8] : [0.05, 0.05, 0.05],
    rough: 0.15,
    mirror: [0.1, 0.1, 0.1],
  })

  test('in the corner of two walls, or of a wall and a floor', () => {
    const room = [
      plane('wall', [0, 0, 1], 0),
      plane('side', [1, 0, 0], 0),
      plane('floor', [0, 1, 0], 0),
    ]
    const { most } = photograph(room, bright, { from: [1.2, 1.3, 1.3], to: [0, 0.2, 0] })
    for (const at of [
      [0, 0.5, 0],
      [0.4, 0, 0],
      [0, 0, 0.4],
      [0, 0, 0],
    ]) {
      const { found, names } = most(at, 16, 3)
      expect(names.size).toBeGreaterThan(1)
      expect(found).toBe(0)
    }
  })

  test.each([0.04, 0.15, 0.8])('around an outline %d m in front of a bright wall', (gap) => {
    // Only its front shows: what lies beside it on screen is the wall behind.
    const post = plane('post', [0, 0, 1], 0.3, ([x]) => Math.abs(x!) < 0.05)
    const { most } = photograph([post, plane('wall', [0, 0, 1], 0.3 - gap)], bright, {
      from: [0, 1, 1.6],
      to: [0, 1, 0],
    })
    const { found, names } = most([0.05, 1, 0.3])
    expect([...names].sort()).toEqual(['post', 'wall'])
    expect(found).toBe(0)
  })

  test.each([
    [1.4, 1.02],
    [0.9, 1.4],
    [-1.2, 1.1],
    [0.25, 0.97],
  ])('around a solid on a slant, over a floor and before a wall (%d, %d)', (x, y) => {
    const room = [plane('floor', [0, 1, 0], 0.72), plane('wall', [0, 0, 1], 0.12)]
    const left = plane(
      'left',
      [-1, 0, 0],
      0.1,
      ([, h, z]) => h! > 0.8 && h! < 0.95 && z! > 0.2 && z! < 0.3,
    )
    const solid = [...box([-0.1, 0.8, 0.2], [0.1, 0.95, 0.3]), left]
    const lights: Record<string, number> = {
      top: 0.6,
      front: 0.1,
      right: 0.3,
      left: 0.4,
      floor: 0.2,
      wall: 0.8,
    }
    const look: Look = ({ name }) => ({
      light: [1, 1, 1].map(() => lights[name]!),
      rough: 0.15,
      mirror: [0.02, 0.02, 0.02],
    })
    const { view, bevel } = photograph([...solid, ...room], look, {
      from: [x, y, 1.3],
      to: [0, 0.87, 0.25],
    })
    const [cx, cy] = view.pixel([0, 0.87, 0.25])
    const isRoom = (name: string) => name === 'floor' || name === 'wall'
    const seen = { edge: 0, outline: 0, behind: 0 }
    for (let j = cy - 90; j <= cy + 90; j += 5)
      for (let i = cx - 130; i <= cx + 130; i++) {
        const { name } = view.at(i, j)!
        const near = new Set<string>()
        for (let v = -5; v <= 5; v++)
          for (let u = -5; u <= 5; u++) near.add(view.at(i + u, j + v)!.name)
        if (near.size < 2) continue
        const change = Math.max(...bevel(i, j).map(Math.abs))
        // Two faces of the solid close by: here is an edge that turns, or may.
        if (!isRoom(name) && [...near].some((other) => other !== name && !isRoom(other))) {
          if (change > 0) seen.edge++
          continue
        }
        seen[isRoom(name) ? 'behind' : 'outline']++
        expect(change).toBe(0)
      }
    expect(seen.edge).toBeGreaterThan(50)
    expect(seen.outline).toBeGreaterThan(100)
    expect(seen.behind).toBeGreaterThan(300)
  })

  test('behind the far edge of a counter, whose hidden side no pixel shows', () => {
    const scene = [...counter, plane('wall', [0, 0, 1], -0.9)]
    const { most } = photograph(scene, bright)
    const { found, names } = most([0, 0.9, -0.4])
    expect([...names].sort()).toEqual(['top', 'wall'])
    expect(found).toBe(0)
  })

  test.each([0.004, 0.006, 0.008, 0.011, 0.015, 0.02, 0.04, 0.12])(
    'on a pipe or a basin of %d m of radius, near or far',
    (radius) => {
      for (const z of [0.7, 1.2, 2, 2.8]) {
        const pipe = turned(
          'pipe',
          [0, 0],
          [radius, radius],
          [
            [1, 0],
            [1, 2],
          ],
        )
        const { most } = photograph([pipe, wall], bright, { from: [0.1, 1.1, z], to: [0, 1, 0] })
        for (const x of [-radius, 0, radius]) expect(most([x, 1, 0], 14, 5).found).toBe(0)
      }
    },
  )

  test('on the ripples of a handmade tile, 4 degrees either way', () => {
    const relief = ({ p }: Hit) => {
      const lean = (4 * Math.PI) / 180
      return [
        Math.sin(lean) * Math.sign(Math.sin(p[0]! * 900)),
        Math.sin(lean) * Math.sin(p[1]! * 700),
        Math.cos(lean),
      ]
    }
    const { most } = photograph([plane('tile', [0, 0, 1], 0)], bright, {
      from: [0.4, 1, 1],
      to: [0, 1, 0],
      relief,
    })
    expect(most([0, 1, 0], 50, 7).found).toBe(0)
  })

  test('on a flat rug whose normal map has ridges of 60 degrees', () => {
    const relief = ({ p }: Hit) => [Math.sin(p[0]! * 1200) > 0 ? 0.5 : -0.5, 0, 0.866]
    for (const from of [
      [0.05, 1, 0.8],
      [0.7, 1.2, 0.9],
    ]) {
      const { most } = photograph([plane('rug', [0, 0, 1], 0)], bright, {
        from,
        to: [0, 1, 0],
        relief,
      })
      expect(most([0, 1, 0], 40, 8).found).toBe(0)
    }
  })

  test('once the bevel is too small to draw, after fading out', () => {
    const at = (z: number) => {
      const photo = photograph(counter, marble(), {
        from: [0.1, 0.9 + z / 2, 0.3 + z],
        to: [0, 0.9, 0.3],
      })
      const texel = (2 * Math.hypot(z, z / 2) * Math.tan((23 * Math.PI) / 180)) / 900
      const lift = Math.max(...photo.across(COUNTER, 6).map(({ light }) => light[1]!))
      return { pixels: BEVEL_RADIUS / texel, lift }
    }
    const [near, fading, far] = [at(1.5), at(3), at(4.5)]
    expect(near!.pixels).toBeGreaterThan(BEVEL_PIXELS[1])
    expect(fading!.pixels).toBeWithin(BEVEL_PIXELS[0], BEVEL_PIXELS[1])
    expect(far!.pixels).toBeLessThan(BEVEL_PIXELS[0])
    expect(near!.lift).toBeGreaterThan(0.08)
    expect(fading!.lift).toBeWithin(1e-6, 0.6 * near!.lift)
    expect(far!.lift).toBe(0)
  })

  test.each([
    ['a lamp', { light: [6, 5, 4] }],
    ['glass', { light: [0.4, 0.4, 0.4], rough: -1 }],
    ['an unlit picture', { light: [0.4, 0.4, 0.4], rough: 256 }],
    ['what the pass did not draw', { light: [0.4, 0.4, 0.4], alpha: 0 }],
  ] as [string, Finish][])('from %s, nor on it', (_, odd) => {
    const look: Look = (hit) => (hit.name === 'top' ? odd : marble(0.2)(hit))
    expect(photograph(counter, look).most(COUNTER, 8).found).toBe(0)
  })
})

test('is finite, takes no more than there is and adds no more than a lamp, on any image', () => {
  const values = [0, 1e-8, 0.02, 0.5, 2.3, 70, Number.POSITIVE_INFINITY]
  let turned = 0
  for (const top of values)
    for (const front of values)
      for (const [rough, f0] of [
        [0, 1],
        [0.05, 0.56],
        [0.3, 0.04],
        [1, 0.02],
      ] as const) {
        const grey = (v: number) => [v, v, v]
        const look: Look = ({ name }) => ({
          light: grey(name === 'top' ? top : front),
          mirror: grey(name === 'top' ? front : top),
          rough,
          f0,
          sun: 1,
        })
        const line = photograph(counter, look, { sun: [0.3, 0.7, 0.6], key: [30, 30, 30] }).across(
          COUNTER,
          3,
        )
        for (const { hit, light } of line) {
          const own = hit.name === 'top' ? top : front
          for (const v of light) {
            expect(Number.isFinite(v)).toBe(true)
            expect(v).toBeWithin(-Math.min(own, 2.4) - 1e-9, 2.4 * 1.4 + 1e-9)
            if (v !== 0) turned++
          }
        }
      }
  expect(turned).toBeGreaterThan(500)
})

test('reversed depth draws the same edge', () => {
  const [a, b] = [false, true].map((reversed) =>
    photograph(counter, marble(0.2, [0.02, 0.02, 0.02]), { reversed }).across(COUNTER, 8),
  )
  expect(Math.max(...a!.map(({ light }) => light[1]!))).toBeGreaterThan(0.08)
  for (const [i, { light }] of a!.entries())
    for (const [k, v] of light.entries()) expect(b![i]!.light[k]!).toBeCloseTo(v, 6)
})

test.each([false, true])(
  'the image binds nothing more for it, and no sampler (reversed depth: %s)',
  (reversedDepth) => {
    const pass = new PassNode('color', new Scene(), new PerspectiveCamera())
    pass.setMRT(mrt({ output, velocity }))
    const light = { sunDirection: new Vector3(1, 1, 1), sunIntensity: 2, sunColor: new Color() }
    const { delta, contact, volume, dispose } = createSdfTrace(pass, light, true, {
      reversedDepth,
      createWorker: () => null,
      allowTestFallback: true,
    })
    const bound = (node: Node<'vec3'>) => {
      const wgsl = buildFragment(vec4(node, 1), reversedDepth).fragmentShader
      return [...wgsl.matchAll(/@binding.* var (\w+) : (texture_\w+|sampler)/g)]
        .map(([, name, type]) => `${type} ${name}`)
        .sort()
    }
    try {
      const { sun, key } = volume
      const bevel = createEdgeBevel(pass, { reversedDepth, sun, key })
      const image = delta.mul(contact) as Node<'vec3'>
      expect(bound(image.add(bevel) as Node<'vec3'>)).toEqual(bound(image))
      // three.js binds a sampler with each colour texture it hands to WGSL. The image has all of them.
      expect(bound(bevel).filter((name) => name.startsWith('texture'))).toHaveLength(5)
      expect(edgeBevelWgsl(reversedDepth)).not.toMatch(/textureSample|textureGather|: *sampler/)
    } finally {
      dispose()
      pass.dispose()
    }
  },
)
