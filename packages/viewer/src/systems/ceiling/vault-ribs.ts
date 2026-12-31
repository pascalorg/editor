import type { CeilingVaultShape } from '@pascal-app/core'
import {
  cross,
  dot,
  MeshBuilder,
  normalize,
  type Point,
  subtract,
  type Vec3,
  type Vertex,
} from './vault-mesh'

type Barrel = Extract<CeilingVaultShape, { kind: 'barrel' }>

/** Where the line `along = t` runs inside the ceiling, as [from, to] across the span. */
function insideRuns(shape: Barrel, rims: readonly (readonly Point[])[], t: number) {
  const crossings: number[] = []
  for (const rim of rims) {
    const local = rim.map(([x, z]): Point => {
      const dx = x - shape.origin[0]
      const dz = z - shape.origin[1]
      return [dx * shape.span[0] + dz * shape.span[1], dx * shape.along[0] + dz * shape.along[1]]
    })
    local.forEach(([as, at], i) => {
      const [bs, bt] = local[(i + 1) % local.length]!
      if (at > t !== bt > t) crossings.push(as + ((t - at) * (bs - as)) / (bt - at))
    })
  }
  crossings.sort((a, b) => a - b)
  const runs: [number, number][] = []
  for (let i = 1; i < crossings.length; i += 2) runs.push([crossings[i - 1]!, crossings[i]!])
  return runs
}

function overlapRuns(a: readonly [number, number][], b: readonly [number, number][]) {
  return a.flatMap(([from, to]) =>
    b.flatMap(([start, end]): [number, number][] =>
      Math.min(to, end) > Math.max(from, start) ? [[Math.max(from, start), Math.min(to, end)]] : [],
    ),
  )
}

export function ribGeometry(shape: Barrel, rims: readonly (readonly Point[])[]) {
  const { spacing, width } = shape.ribs!
  const room = shape.halfLength * 2 - width - 0.04
  if (room < 0) return null
  const count = Math.floor(room / spacing + 1e-6) + 1
  const mesh = new MeshBuilder()
  let built = 0
  for (let i = 0; i < count; i += 1) {
    const t = (i - (count - 1) / 2) * spacing
    // Both faces and the middle must be in the room: no rib pokes through a wall or into a hole.
    const runs = [t - width / 2, t, t + width / 2]
      .map((line) => insideRuns(shape, rims, line))
      .reduce(overlapRuns)
    for (const run of runs) {
      if (run[1] - run[0] < 0.05) continue
      addRib(mesh, shape, t, run, i)
      built += 1
    }
  }
  return built > 0 ? mesh.build() : null
}

function addRib(
  mesh: MeshBuilder,
  shape: Barrel,
  t: number,
  [from, to]: readonly [number, number],
  index: number,
) {
  const { origin, span, along, halfSpan, drop, segments } = shape
  const { width } = shape.ribs!
  const depth = Math.min(shape.ribs!.depth, drop * 0.45, halfSpan * 0.45)
  const chamfer = Math.min(0.02, width * 0.2, depth * 0.3)
  const half = width / 2
  // The section, from the vault round the rib and back: [along the vault, proud of it].
  const section: Point[] = [
    [-half, 0],
    [-half, depth - chamfer],
    [-half + chamfer, depth],
    [half - chamfer, depth],
    [half, depth - chamfer],
    [half, 0],
  ]
  const world = (s: number, y: number, across: number): Vec3 => [
    origin[0] + span[0] * s + along[0] * (t + across),
    y,
    origin[1] + span[1] * s + along[1] * (t + across),
  ]
  const direction = (s: number, y: number, across: number): Vec3 =>
    normalize([span[0] * s + along[0] * across, y, span[1] * s + along[1] * across])
  const limit = (s: number, proud: number) =>
    Math.acos(Math.min(1, Math.max(-1, s / (halfSpan - proud))))
  // The vault's own stations, so an unclipped rib seats exactly on its facets.
  const [low, high] = [limit(to, 0), limit(from, 0)]
  const angles = Array.from({ length: segments - 1 }, (_, k) => (Math.PI * (k + 1)) / segments)
  const steps = [low, ...angles.filter((angle) => angle > low + 1e-3 && angle < high - 1e-3), high]
  const rail = ([across, proud]: Point) => {
    const first = limit(to, proud)
    const last = limit(from, proud)
    return steps.map((step, k) => {
      const angle =
        k === 0 ? first : k === steps.length - 1 ? last : Math.min(last, Math.max(first, step))
      const a = halfSpan - proud
      const b = drop - proud
      return {
        position: world(a * Math.cos(angle), -drop + b * Math.sin(angle), across),
        inward: [-Math.cos(angle) / a, -Math.sin(angle) / b] as Point,
      }
    })
  }
  const rails = section.map(rail)
  // Grain runs with the arch (U), starting elsewhere on each rib.
  const arc: number[] = [index * 0.37]
  for (let k = 1; k < steps.length; k += 1)
    arc.push(
      arc[k - 1]! + Math.hypot(...subtract(rails[2]![k]!.position, rails[2]![k - 1]!.position)),
    )
  let girth = 0
  for (let r = 1; r < section.length; r += 1) {
    const [a0, p0] = section[r - 1]!
    const [a1, p1] = section[r]!
    const run = Math.hypot(a1 - a0, p1 - p0)
    // This face's normal in the section: across the rib, and into the room.
    const across = -(p1 - p0) / run
    const inward = (a1 - a0) / run
    const vertex = (railIndex: number, k: number, v: number): Vertex => {
      const { position, inward: into } = rails[railIndex]![k]!
      const length = Math.hypot(...into)
      return {
        position,
        normal: direction((into[0] / length) * inward, (into[1] / length) * inward, across),
        uv: [arc[k]!, v],
      }
    }
    for (let k = 1; k < steps.length; k += 1) {
      const a = vertex(r - 1, k - 1, girth)
      const b = vertex(r, k - 1, girth + run)
      const c = vertex(r, k, girth + run)
      const d = vertex(r - 1, k, girth)
      mesh.triangle(a, b, c)
      mesh.triangle(a, c, d)
    }
    girth += run
  }
  for (const k of [0, steps.length - 1]) {
    const next = k === 0 ? 1 : k - 1
    const points = rails.map((points) => points[k]!.position)
    let normal = normalize(
      cross(subtract(points[1]!, points[0]!), subtract(points[4]!, points[0]!)),
    )
    if (dot(normal, subtract(rails[0]![next]!.position, points[0]!)) > 0)
      normal = [-normal[0], -normal[1], -normal[2]]
    const cap = points.map(
      (position, r): Vertex => ({ position, normal, uv: [section[r]![1], section[r]![0]] }),
    )
    for (let r = 2; r < cap.length; r += 1) mesh.triangle(cap[0]!, cap[r - 1]!, cap[r]!)
  }
}
