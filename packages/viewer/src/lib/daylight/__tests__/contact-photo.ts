import { expect } from 'bun:test'
import { type PerspectiveCamera, Vector3 } from 'three'
import { microContactWgsl } from '../ultra-micro-contact'
import { bathroom, eye } from './bathroom'
import { matrix, screen, trace } from './screen-scene'
import { compileWgsl } from './wgsl-cpu'

export const SIZE: [number, number] = [1600, 900]
export const { microContact } = compileWgsl(microContactWgsl(false))

export type Pose = 'day' | 'night'
/** What the counter sends back by the lamps of the night, and by the window. */
export const LIGHT = { night: [0.46, 0.41, 0.33], day: [0.079, 0.077, 0.071] }
/** The exposure that shows this light as the photographs do. */
const EXPOSURE = { night: 2.3, day: 5.3 }
/** Shares of that light measured on both photographs, before the contact. */
const FINISH: Record<string, number> = { counter: 1, bottle: 0.03, floor: 0.15 }
/** That of white porcelain: the room lights its underside as if no counter lay below. */
export const porcelain = (pose: Pose, n: readonly number[]) =>
  pose === 'night' ? Math.min(0.95, Math.max(0.18, 0.6 + 0.6 * n[1]!)) : 0.675 + 0.25 * n[1]!

export const lit =
  (pose: Pose, change: Record<string, number | number[]> = {}) =>
  ({ name, n }: Hit) => {
    const own = change[name] ?? FINISH[name]
    if (Array.isArray(own)) return own
    const white = ['basin', 'bath', 'tumbler'].includes(name)
    const share = own ?? (white ? porcelain(pose, n) : 0.25)
    return LIGHT[pose].map((c) => c * share)
  }

export type Hit = { p: number[]; n: readonly number[]; name: string }
export type Surface = {
  beauty?: number[] | ((hit: Hit) => number[])
  reflection?: number[] | ((hit: Hit) => number[])
  keyRG?: number[] | ((hit: Hit) => number[])
  surface?: number[] | ((hit: Hit) => number[])
  sun?: number
  delta?: number[]
  exposure?: number
}

/** The same photograph with `times` its own light from the sun on what `where` picks. */
export const sunlit = (
  beauty: (hit: Hit) => number[],
  where: (hit: Hit) => boolean,
  times: number,
): Surface => {
  const key = (hit: Hit) => (where(hit) ? times / (1 + times) : 0)
  return {
    beauty: (hit) => beauty(hit).map((c) => c / (1 - key(hit))),
    keyRG: (hit) => [key(hit), key(hit), 0, 0],
    surface: (hit) => [key(hit), 0, 0, 0],
  }
}

/** The normals of an image, in view space as the pass writes them, with the relief of a finish. */
export const normals = (
  view: ReturnType<typeof screen>,
  camera: PerspectiveCamera,
  relief = (hit: Hit) => hit.n,
) =>
  view.image((x, y) => {
    const hit = view.at(x, y)
    const [a, b, c] = hit ? relief(hit) : [0, 0, 0]
    const n = new Vector3(a, b, c).transformDirection(camera.matrixWorldInverse)
    return [...n.toArray().map((v) => v * 0.5 + 0.5), 1]
  })

/** The factor on each pixel of a photograph of white, unlit by the sun and without reflections. */
export function photograph(pose: Pose, shapes = bathroom, relief?: (hit: Hit) => number[]) {
  const camera = eye(pose)
  const view = screen(shapes, camera, SIZE)
  const flat = (texel: number[]) => view.image(() => texel)
  const painted = (of: (hit: Hit) => number[], alpha: number[] = []) =>
    view.image((x, y) => (view.at(x, y) ? [...of(view.at(x, y)!), ...alpha] : [0, 0, 0, 0]))
  const image = (of: number[] | ((hit: Hit) => number[])) =>
    typeof of === 'function' ? painted(of) : flat(of)
  const normal = normals(view, camera, relief)
  const factor = (x: number, y: number, { beauty = [0.3, 0.3, 0.3, 1], ...look }: Surface = {}) =>
    microContact!(
      [(x + 0.5) / SIZE[0], (y + 0.5) / SIZE[1]],
      view.depth,
      typeof beauty === 'function' ? painted(beauty, [1]) : flat(beauty),
      image(look.reflection ?? [0, 0, 0, 0.4]),
      image(look.keyRG ?? [0, 0, 0, 0]),
      image(look.surface ?? [0, 0, 0, 0]),
      look.sun ?? 1,
      matrix(camera.projectionMatrix),
      matrix(camera.projectionMatrixInverse),
      normal,
      matrix(camera.matrixWorld),
      look.delta ?? [0, 0, 0],
      look.exposure ?? EXPOSURE[pose],
    ) as number[]
  /** The factor where the image shows a point, which has to be on `name`. */
  const on = (name: string, p: number[], look?: Surface) => {
    const [x, y] = view.pixel(p)
    expect(view.at(x, y)?.name).toBe(name)
    return factor(x, y, look)[0]!
  }
  /** A line on a level surface from the foot of a prop towards the camera, in centimetres. */
  const walk = (name: string, y: number, [cx, cz]: number[], [a, b]: number[], look?: Surface) => {
    const [dx, dz] = [camera.position.x - cx!, camera.position.z - cz!]
    const length = Math.hypot(dx, dz)
    const foot = 1 / Math.hypot(dx / length / a!, dz / length / b!)
    return (cm: number) => {
      const reach = foot + cm / 100
      return on(name, [cx! + (dx / length) * reach, y, cz! + (dz / length) * reach], look)
    }
  }
  return { view, factor, on, walk }
}

/**
 * The light of the front of the basin before the contact, in shares of that of the counter, from the
 * captures of 23 December: [cm above the counter, share]. The wider AO has already darkened its foot.
 */
export const FRONT = {
  night: {
    column: 900,
    light: [
      [0, 0.41],
      [0.6, 0.43],
      [1.7, 0.45],
      [2.9, 0.48],
      [5, 0.51],
      [7, 0.48],
      [10, 0.42],
      [15, 0.41],
    ],
  },
  day: {
    column: 420,
    light: [
      [0, 0.76],
      [0.4, 0.76],
      [1.1, 0.84],
      [2.5, 0.87],
      [3.9, 0.89],
      [5.4, 0.915],
      [15, 0.92],
    ],
  },
} as const
/** The share a table gives at a height. */
export const between = (table: readonly (readonly [number, number])[], at: number) => {
  const next = Math.max(
    1,
    table.findIndex(([cm]) => cm >= at),
  )
  const [[a, from], [b, to]] = [table[next - 1]!, table[next]!]
  return from + ((to - from) * (at - a)) / (b - a)
}

/** Share of its view that the counter closer than `reach` fills, by rays through the scene. */
export function counterShare({ p, n }: Hit, reach: number, count = 1200) {
  const normal = new Vector3(n[0], n[1], n[2])
  const side = new Vector3(0, 1, 0).cross(normal).normalize()
  const other = normal.clone().cross(side)
  const from = p.map((v, i) => v + n[i]! * 1e-4)
  let seen = 0
  for (let i = 0; i < count; i++) {
    const r = Math.sqrt((i + 0.5) / count)
    const way = normal.clone().multiplyScalar(Math.sqrt(1 - r * r))
    way.addScaledVector(side, r * Math.cos(i * 2.39996323))
    way.addScaledVector(other, r * Math.sin(i * 2.39996323))
    const hit = trace(bathroom, from, way.toArray())
    if (hit?.name === 'counter' && hit.n[1]! > 0.9 && hit.t < reach) seen++
  }
  return seen / count
}
