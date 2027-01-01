import { describe, expect, test } from 'bun:test'
import {
  DepthTexture,
  type Matrix4,
  type PerspectiveCamera,
  RenderTarget,
  Scene,
  Texture,
  Vector3,
} from 'three'
import { bool, float, int, screenUV, texture, uniform, vec2, vec3, vec4 } from 'three/tsl'
import type { TextureNode } from 'three/webgpu'
import { bathroom, COUNTER, eye } from './__tests__/bathroom'
import { cpuNode, cpuPass } from './__tests__/node-cpu'
import { openness, screen } from './__tests__/screen-scene'
import type { CpuTexture } from './__tests__/wgsl-cpu'
import { IndirectAOScenePass } from './indirect-ao'
import { aoHistoryTexel, creaseBounce, readHistoryAo } from './ultra-ao-history'

const FULL: [number, number] = [1600, 900]
const HALF: [number, number] = [800, 450]
const half = (x: number) => Math.floor(x / 2)

type View = ReturnType<typeof screen>
/** A texture as a render target gives it, with no transform of its own. */
const load = (map: Texture) => texture(map, screenUV) as unknown as TextureNode

/** The surface the GTAO starts from at a half-resolution texel: the nearest of the four under it. */
const nearest = (view: View, x: number, y: number) =>
  [0, 1, 2, 3]
    .map((i) => view.at(2 * x + (i % 2), 2 * y + (i >> 1))!)
    .reduce((a, b) => (b.depth < a.depth ? b : a))

/** Grain as strong as the AO captured on the counter shows, with the period of the GTAO. */
const grain = (x: number, y: number) => ((((x % 5) * 5 + (y % 5)) * 7) % 25) / 48 - 0.25

/** What the pass keeps of a frame, with a rough GTAO of the true openness of each surface. */
function history(camera: PerspectiveCamera, noise = grain) {
  const view = screen(bathroom, camera, FULL)
  const known = new Map<number, number>()
  const rough: CpuTexture = {
    size: HALF,
    load: ([x, y]) => {
      const key = y! * HALF[0] + x!
      if (!known.has(key)) {
        const from = nearest(view, x!, y!)
        const { n } = view.at(2 * x! + 1, 2 * y! + 1)!
        known.set(key, openness(bathroom, from.p, n, 0.24, 48))
      }
      return [known.get(key)! + noise(x!, y!), 0, 0, 1]
    },
  }
  const [near, broad] = [new Texture(), new Texture()]
  const depth = new DepthTexture(...FULL)
  new RenderTarget(...FULL, { depthTexture: depth })
  const pass = cpuPass(
    aoHistoryTexel({
      depth: load(depth),
      near: load(near),
      broad: load(broad),
      broadUv: screenUV,
      broadKnown: bool(false),
      fade: float(0),
      inverse: uniform(camera.projectionMatrixInverse),
      perspective: true,
      authored: null,
    }),
    HALF,
    new Map<Texture, CpuTexture>([
      [depth, view.depth],
      [near, rough],
      [broad, rough],
    ]),
  )
  const kept = new Map<number, number[]>()
  const at = (x: number, y: number) => {
    const key = y * HALF[0] + x
    if (!kept.has(key)) kept.set(key, pass(x, y))
    return kept.get(key)!
  }
  return { view, rough, at, camera }
}

const decode = ([, , x, y]: number[]) => {
  const square = x! * x! + y! * y!
  return [x! * 2 * Math.sqrt(1 - square), y! * 2 * Math.sqrt(1 - square), 1 - 2 * square]
}
const viewSpace = (n: readonly number[], matrix: Matrix4) =>
  new Vector3(...n).transformDirection(matrix).toArray()
const dot = (a: readonly number[], b: readonly number[]) =>
  a.reduce((sum, v, i) => sum + v * b[i]!, 0)

const day = history(eye('day'))
const night = history(eye('night'))

/** Points in front of each prop's foot, and in the open, in both photographs. */
const open: [string, number[]][] = [
  ['counter', [0.42, COUNTER, 2.2]],
  ['counter', [0.3, COUNTER, 1.55]],
  ['left', [0, 1.3, 2.3]],
]

describe('what a frame keeps of its AO', () => {
  test('is of the surface it lies on, however low the view: counters, floors and walls alike', () => {
    for (const { view, at, camera } of [day, night])
      for (const [name, p] of [...open, ['floor', [1, 0, 1.6]] as const]) {
        const [x, y] = view.pixel(p)
        const seen = view.at(x, y)
        // The floor is behind the counter for the camera of the night.
        if (seen?.name !== name) continue
        const texel = at(half(x), half(y))
        const [cx, cy] = [half(x) * 2 + 1, half(y) * 2 + 1]
        const facing = viewSpace(view.at(cx, cy)!.n, camera.matrixWorldInverse)
        expect(dot(decode(texel), facing)).toBeGreaterThan(0.999)
        // On the ray between four pixels, where a pixel of its own never lies.
        const ray = new Vector3((cx / FULL[0]) * 2 - 1, 1 - (cy / FULL[1]) * 2, 0.5)
        const local = ray.applyMatrix4(camera.projectionMatrixInverse)
        const origin = new Vector3(...p).applyMatrix4(camera.matrixWorldInverse)
        const plane = dot(facing, origin.toArray())
        const z = (local.z * plane) / dot(facing, local.toArray())
        expect(texel[1]!).toBeCloseTo(z, 3)
      }
  })

  test('is without the grain of the GTAO, and keeps the shade a prop throws', () => {
    for (const { view, rough, at } of [day, night])
      for (const [name, p] of open) {
        const [x, y] = view.pixel(p).map(half) as [number, number]
        const patch = Array.from({ length: 49 }, (_, i) => [x - 3 + (i % 7), y - 3 + ((i / 7) | 0)])
        const off = (load: (x: number, y: number) => number) =>
          Math.max(
            ...patch.map(([i, j]) =>
              Math.abs(load(i!, j!) - (rough.load!([i!, j!])[0]! - grain(i!, j!))),
            ),
          )
        expect(view.at(2 * x, 2 * y)!.name).toBe(name)
        expect(off((i, j) => rough.load!([i, j])[0]!)).toBeCloseTo(0.25, 5)
        expect(off((i, j) => at(i, j)[0]!)).toBeLessThan(0.06)
      }
  })
})

/** The AO a surface reads back at `uv`, in a frame the camera has not moved in. */
function reader({ at, camera }: typeof day) {
  const sample = ([u, v]: number[]) => {
    const [x, y] = [u! * HALF[0] - 0.5, v! * HALF[1] - 0.5]
    const [i, j] = [Math.floor(x), Math.floor(y)]
    const mix = (a: number[], b: number[], t: number) => a.map((c, k) => c + (b[k]! - c) * t)
    const row = (y: number) => mix(at(i, y), at(i + 1, y), x - i)
    return mix(row(j), row(j + 1), y - j)
  }
  const map = new Texture()
  const texels = new Map<Texture, CpuTexture>([
    [map, { size: HALF, load: ([x, y]) => at(x!, y!), sample }],
  ])
  return (at: number[], p: Vector3, n: number[], known = true) => {
    const uv = vec2(at[0]!, at[1]!)
    const sampled = texture(map, uv).level(int(0)) as unknown as TextureNode<'vec4'>
    const receiver = { uv, position: vec3(...p.toArray()), normal: vec3(n[0]!, n[1]!, n[2]!) }
    const projection = uniform(camera.projectionMatrix)
    const read = readHistoryAo(sampled, bool(known), projection, receiver)
    return cpuPass(vec4(read, 0, 0, 1), HALF, texels)(0, 0)[0]!
  }
}

describe('the AO a surface reads back', () => {
  test('leaves neither a bright rim nor a dark halo along an outline', () => {
    for (const frame of [day, night]) {
      const { view, camera } = frame
      const read = reader(frame)
      const ao = (x: number, y: number) => {
        const { p, n } = view.at(x, y)!
        const local = new Vector3(...p).applyMatrix4(camera.matrixWorldInverse)
        const facing = viewSpace(n, camera.matrixWorldInverse)
        const value = read([(x + 0.5) / FULL[0], (y + 0.5) / FULL[1]], local, facing)
        return { value, truth: openness(bathroom, p, n, 0.24, 96) }
      }
      const outline = (height: number) => {
        const [cx, cy] = view.pixel([0.18, COUNTER + height, 2.3])
        const row = Array.from({ length: 80 }, (_, i) => cx - 40 + i)
        return row
          .filter((x) => view.at(x, cy)!.name !== view.at(x + 1, cy)!.name)
          .flatMap((x) => [-3, -2, -1, 0, 1, 2, 3, 4].map((beside) => ao(x + beside, cy)))
      }
      // A third of the way up the bottle, the wall and the counter are far behind it.
      const body = outline(0.045)
      expect(body.length).toBeGreaterThanOrEqual(16)
      for (const { value, truth } of body) expect(Math.abs(value - truth)).toBeLessThan(0.07)
      // At its foot the shade is finer than a texel. It may be too light, and never a bright line.
      for (const { value, truth } of outline(0.006)) {
        expect(value).toBeGreaterThan(truth - 0.07)
        expect(value).toBeLessThan(0.8)
      }
    }
  })

  test('is of a face seen from behind too, and of nothing when all around is another surface', () => {
    const read = reader(day)
    const [x, y] = day.view.pixel(open[0]![1])
    const { p, n } = day.view.at(x, y)!
    const uv = [(x + 0.5) / FULL[0], (y + 0.5) / FULL[1]]
    const local = new Vector3(...p).applyMatrix4(day.camera.matrixWorldInverse)
    const facing = viewSpace(n, day.camera.matrixWorldInverse)
    const front = read(uv, local, facing)
    expect(front).toBeLessThan(0.99)
    const behind = facing.map((v) => -v)
    expect(read(uv, local, behind)).toBeCloseTo(front, 6)
    // A leaf 20 cm in front of the counter, newly in view.
    expect(read(uv, local.clone().multiplyScalar(0.93), facing)).toBe(1)
    expect(read(uv, local, facing, false)).toBe(1)
  })
})

describe('the light bounced in a crease', () => {
  const gain = cpuNode({ visibility: 'float', albedo: 'vec3' }, ({ visibility, albedo }) =>
    creaseBounce(visibility, albedo),
  )
  const kept = (visibility: number, albedo: number) =>
    visibility * gain({ visibility, albedo: [albedo, albedo, albedo] })[0]!

  test('gives white porcelain most of its AO back, and a dark floor next to none', () => {
    expect(kept(0.5, 0.9)).toBeCloseTo(0.8545, 3)
    expect(kept(0.5, 0.12)).toBeCloseTo(0.516, 2)
    for (const albedo of [0.05, 0.12, 0.4, 0.72, 0.9])
      for (const visibility of [0.32, 0.5, 0.8, 1]) {
        expect(kept(visibility, albedo)).toBeGreaterThanOrEqual(visibility)
        expect(kept(visibility, albedo)).toBeLessThanOrEqual(1.0001)
      }
  })

  test('takes the hue of the surface', () => {
    const [r, g, b] = gain({ visibility: 0.5, albedo: [0.6, 0.3, 0.1] })
    expect(r!).toBeGreaterThan(g!)
    expect(g!).toBeGreaterThan(b!)
  })
})

test('only the Ultra viewport changes: High, Medium, Low and snapshots keep their light', () => {
  const flags = (options?: { frameHistory: boolean }) => {
    const pass = new IndirectAOScenePass('color', new Scene(), eye('day'))
    pass.contextNode = vec3(0).context({ getSkyEnclosure: () => float(1) }) as never
    if (options) pass.enableIndirectAO(undefined, options)
    const { creaseBounces, lowRoomFill } = (
      pass.contextNode as unknown as { value: Record<string, unknown> }
    ).value
    pass.dispose()
    return [creaseBounces, lowRoomFill]
  }
  expect(flags({ frameHistory: true })).toEqual([true, true])
  for (const options of [undefined, { frameHistory: false }])
    expect(flags(options)).toEqual([undefined, undefined])
})
