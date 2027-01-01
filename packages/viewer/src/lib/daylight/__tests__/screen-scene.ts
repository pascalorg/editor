import { type PerspectiveCamera, Vector3 } from 'three'
import type { CpuTexture } from './wgsl-cpu'

type Vec = readonly number[]
/** Distance along a ray to a surface and its normal there, or nothing. */
type Hit = { t: number; n: Vec } | null
export type Shape = { name: string; hit(o: Vec, d: Vec): Hit }

const dot = (a: Vec, b: Vec) => a[0]! * b[0]! + a[1]! * b[1]! + a[2]! * b[2]!

/** One side of a plane: the points with `dot(p, n) = at`. */
export const plane = (name: string, n: Vec, at: number, within?: (p: Vec) => boolean): Shape => ({
  name,
  hit(o, d) {
    const t = (at - dot(o, n)) / dot(d, n)
    if (!(t > 1e-6)) return null
    const p = o.map((v, i) => v + d[i]! * t)
    return within && !within(p) ? null : { t, n: dot(d, n) < 0 ? n : n.map((v) => -v) }
  },
})

/**
 * A body of revolution about the vertical at `[x, z]`, stretched to half-axes `a` and `b`: `profile`
 * lists [share of the half-axes, height] and is drawn as cones.
 */
export function turned(
  name: string,
  [x, z]: Vec,
  [a, b]: Vec,
  profile: readonly (readonly [number, number])[],
): Shape {
  return {
    name,
    hit(o, d) {
      const [ox, oz, dx, dz] = [(o[0]! - x!) / a!, (o[2]! - z!) / b!, d[0]! / a!, d[2]! / b!]
      let best: Hit = null
      for (let i = 1; i < profile.length; i++) {
        const [r0, y0] = profile[i - 1]!
        const [r1, y1] = profile[i]!
        const flat = Math.abs(y1 - y0) < 1e-9
        const roots: number[] = []
        const k = flat ? 0 : (r1 - r0) / (y1 - y0)
        if (flat) roots.push((y0 - o[1]!) / d[1]!)
        else {
          // |xz| = r0 + k (y - y0)
          const c = r0 + k * (o[1]! - y0)
          const A = dx * dx + dz * dz - k * k * d[1]! * d[1]!
          const B = ox * dx + oz * dz - k * d[1]! * c
          const C = ox * ox + oz * oz - c * c
          const root = Math.sqrt(B * B - A * C)
          roots.push((-B - root) / A, (-B + root) / A)
        }
        for (const t of roots) {
          if (!(t > 1e-6) || (best && t >= best.t)) continue
          const y = o[1]! + d[1]! * t
          const [px, pz] = [ox + dx * t, oz + dz * t]
          const r = Math.hypot(px, pz)
          if (
            flat
              ? r < Math.min(r0, r1) || r > Math.max(r0, r1)
              : y < Math.min(y0, y1) || y > Math.max(y0, y1)
          )
            continue
          let n = flat ? [0, 1, 0] : [px / r / a!, -k, pz / r / b!]
          const length = Math.hypot(...n)
          n = n.map((v) => v / length)
          best = { t, n: dot(n, d) < 0 ? n : n.map((v) => -v) }
        }
      }
      return best
    },
  }
}

export function trace(shapes: Shape[], o: Vec, d: Vec) {
  let best: { t: number; n: Vec; name: string } | null = null
  for (const { name, hit } of shapes) {
    const found = hit(o, d)
    if (found && (!best || found.t < best.t)) best = { ...found, name }
  }
  return best
}

/**
 * Cosine-weighted share of the hemisphere at `p` that `shapes` leave open, where what is closer than
 * `radius` blocks in full near `p` and not at all at `radius`.
 */
export function openness(shapes: Shape[], p: Vec, n: Vec, radius: number, count = 256) {
  const up = Math.abs(n[1]!) > 0.9 ? [1, 0, 0] : [0, 1, 0]
  const [normal, tangent] = [new Vector3(...n), new Vector3()]
  tangent.crossVectors(new Vector3(...up), normal).normalize()
  const other = normal.clone().cross(tangent)
  const from = p.map((v, i) => v + n[i]! * 1e-4)
  let open = 0
  for (let i = 0; i < count; i++) {
    const r = Math.sqrt((i + 0.5) / count)
    const angle = i * 2.39996323
    const way = normal.clone().multiplyScalar(Math.sqrt(1 - r * r))
    way.addScaledVector(tangent, r * Math.cos(angle)).addScaledVector(other, r * Math.sin(angle))
    const found = trace(shapes, from, way.toArray())
    open += found && found.t < radius ? (found.t / radius) ** 2 : 1
  }
  return open / count
}

/** What `camera` sees of `shapes`, as the render targets of a `size` image hold it. */
export function screen(
  shapes: Shape[],
  camera: PerspectiveCamera,
  [width, height]: [number, number],
) {
  const eye = camera.position.toArray()
  const cache = new Map<number, ReturnType<typeof look>>()
  function look(x: number, y: number) {
    const ndc = [((x + 0.5) / width) * 2 - 1, 1 - ((y + 0.5) / height) * 2]
    const way = new Vector3(ndc[0], ndc[1], 0.5).unproject(camera).sub(camera.position).normalize()
    const found = trace(shapes, eye, way.toArray())
    if (!found) return null
    const p = way.clone().multiplyScalar(found.t).add(camera.position)
    return { p: p.toArray(), n: found.n, name: found.name, depth: p.clone().project(camera).z }
  }
  const at = (x: number, y: number) => {
    const key = y * width + x
    if (!cache.has(key)) cache.set(key, look(x, y))
    return cache.get(key)!
  }
  const image = (value: (x: number, y: number) => number | number[]): CpuTexture => ({
    size: [width, height],
    load: ([x, y]: number[]) => value(x!, y!) as number[],
  })
  /** The pixel that shows the world point `p`. */
  const pixel = (p: Vec) => {
    const ndc = new Vector3(...p).project(camera)
    return [Math.floor(((ndc.x + 1) / 2) * width), Math.floor(((1 - ndc.y) / 2) * height)] as [
      number,
      number,
    ]
  }
  return { at, image, pixel, depth: image((x, y) => at(x, y)?.depth ?? 1) }
}

/** A three.js matrix for the CPU runner. */
export const matrix = ({ elements }: { elements: number[] }) => {
  const columns = [0, 1, 2, 3].map((i) => elements.slice(i * 4, i * 4 + 4))
  return Object.assign([...columns], { columns })
}
