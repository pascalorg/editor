import * as THREE from 'three'
import { Brush } from 'three-bvh-csg'
import { addVertex, type Surface, weldPoints } from './weathering-surface'

/** Dirt gathers where another surface stands closer than this (m). */
const REACH = 0.075
/** Rays start this far (m) off the surface, clear of the steps of a round. */
const LIFT = 0.0012
/** Share of the hemisphere that is closed off, where dirt starts and where it is thick. */
const CLOSED = [0.05, 0.34] as const
/** Sides are not cut below twice this length (m). */
const LEAST = 0.022
/** Faces are read at least this often (m), in at most this many steps a side. */
const PROBE = { step: 0.055, most: 7 } as const
/** A side is cut where its middle is this far from what its ends would draw. */
const MISFIT = 0.2

const { smoothstep } = THREE.MathUtils

/**
 * Even directions of a cosine lobe around +z. Fixed, so a script always bakes the same mask, and
 * shuffled, so that the first few already look all around.
 */
const LOBE = Array.from({ length: 14 }, (_, each) => {
  const i = (each * 5) % 14
  const out = Math.sqrt((i + 0.5) / 14)
  const turn = i * Math.PI * (3 - Math.sqrt(5))
  return new THREE.Vector3(Math.cos(turn) * out, Math.sin(turn) * out, Math.sqrt(1 - out * out))
})

/** The tree a `Brush` builds over its geometry. */
type RayTree = {
  raycastFirst(
    ray: THREE.Ray,
    side: THREE.Side,
    near: number,
    far: number,
  ): { distance: number } | null
}

/** How closed-in the build is around a point, 0 … 1, by short rays against all of its surfaces. */
export function createOcclusion(surfaces: readonly Surface[]) {
  const positions: number[] = []
  for (const { points, corners } of surfaces)
    for (const v of corners) positions.push(points[v * 3]!, points[v * 3 + 1]!, points[v * 3 + 2]!)
  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3))
  new Brush(geometry).prepareGeometry()
  const { boundsTree: tree } = geometry as unknown as { boundsTree: RayTree }
  const known = new Map<string, number>()
  const ray = new THREE.Ray()
  const normal = new THREE.Vector3()
  const frame = new THREE.Quaternion()
  const Z = new THREE.Vector3(0, 0, 1)
  return (point: readonly number[], direction: readonly number[]): number => {
    const key = `${point.map((v) => Math.round(v * 1e4)).join()},${direction.map((v) => Math.round(v * 20)).join()}`
    const cached = known.get(key)
    if (cached !== undefined) return cached
    normal.fromArray(direction as number[]).normalize()
    frame.setFromUnitVectors(Z, normal)
    ray.origin.fromArray(point as number[]).addScaledVector(normal, LIFT)
    let closed = 0
    for (const [i, each] of LOBE.entries()) {
      // Most of a build is open, and a few rays tell.
      if (i === 5 && closed === 0) break
      ray.direction.copy(each).applyQuaternion(frame)
      const hit = tree.raycastFirst(ray, THREE.DoubleSide, 0, REACH)
      if (hit) closed += 1 - hit.distance / REACH
    }
    const value = smoothstep(closed / LOBE.length, ...CLOSED)
    known.set(key, value)
    return value
  }
}

/** What a point of the surface gathers: grime in the joints, dirt at the foot, dust on the ledges. */
export type Dirt = readonly [cavity: number, ground: number, dust: number]
export type DirtField = (point: readonly number[], normal: readonly number[]) => Dirt

/**
 * The dirt at each vertex of a surface. `refine` halves the sides that draw it wrong, the worst
 * first, and returns how many triangles that added: call it on every part of a build in turn, so a
 * large plain one cannot spend what the fittings need. A side is cut for both of its triangles, at
 * the same point, so the surface stays closed.
 */
export function gatherDirt(
  surface: Surface,
  normals: (vertex: number) => number[],
  field: DirtField,
): { dirt: readonly Dirt[]; refine: (budget: number) => number } {
  const { points, corners, slots, edge } = surface
  const at = (v: number) => points.slice(v * 3, v * 3 + 3)
  const dirt: Dirt[] = []
  const read = () => {
    for (let v = dirt.length; v < points.length / 3; v++) dirt.push(field(at(v), normals(v)))
  }
  read()
  // Only what the last pass cut has to be read again.
  let fresh = slots.map((_, t) => t)
  const refine = (budget: number) => {
    const welded = weldPoints(points)
    const span = points.length / 3
    const keyOf = (a: number, b: number) => {
      const [p, q] = [welded[a]!, welded[b]!]
      return p < q ? p * span + q : q * span + p
    }
    const wanted = new Map<number, number>()
    for (const t of fresh) {
      const tri = [0, 1, 2].map((k) => corners[t * 3 + k]!) as [number, number, number]
      const keys = tri.map((v, k) => keyOf(v, tri[(k + 1) % 3]!))
      const places = tri.map(at)
      const lengths = places.map((p, k) => {
        const q = places[(k + 1) % 3]!
        return Math.hypot(p[0]! - q[0]!, p[1]! - q[1]!, p[2]! - q[2]!)
      })
      const longest = Math.max(...lengths)
      if (longest < LEAST * 2) continue
      const ups = tri.map(normals)
      const steps = Math.max(2, Math.min(PROBE.most, Math.ceil(longest / PROBE.step)))
      const rest = (lengths[0]! + lengths[1]! + lengths[2]!) / 2
      const area = Math.sqrt(
        Math.max(0, rest * lengths.reduce((product, length) => product * (rest - length), 1)),
      )
      // The sides of a sliver tell all of it.
      const narrow = (2 * area) / longest < PROBE.step / 2
      const need = [0, 0, 0, 0]
      for (let i = 0; i <= steps; i++)
        for (let j = 0; i + j <= steps; j++) {
          const parts = [i, j, steps - i - j]
          if (parts.includes(steps)) continue
          // A probe on a side speaks for that side, so both of its triangles hear the same.
          const side = parts.indexOf(0)
          const slot = side < 0 ? 3 : (side + 1) % 3
          if (slot < 3 ? lengths[slot]! < LEAST * 2 : narrow) continue
          const blend = (rows: readonly (readonly number[])[]) =>
            [0, 1, 2].map((k) =>
              rows.reduce((sum, row, m) => sum + (row[k]! * parts[m]!) / steps, 0),
            )
          const drawn = blend(tri.map((v) => dirt[v]!))
          const misfit = Math.max(
            ...field(blend(places), blend(ups)).map((v, k) => Math.abs(v - drawn[k]!)),
          )
          need[slot] = Math.max(need[slot]!, misfit)
        }
      for (let k = 0; k < 3; k++) {
        const misfit = Math.max(need[k]!, lengths[k] === longest ? need[3]! : 0)
        if (misfit > MISFIT && lengths[k]! >= LEAST * 2)
          wanted.set(keys[k]!, Math.max(wanted.get(keys[k]!) ?? 0, misfit * lengths[k]!))
      }
    }
    const cut = new Set<number>()
    // Each cut side makes one more triangle on each of its two sides.
    const worst = [...wanted].sort((a, b) => b[1] - a[1]).slice(0, Math.max(0, budget / 2))
    for (const [key] of worst) cut.add(key)
    fresh = []
    if (!cut.size) return 0
    const middles = new Map<string, number>()
    const middleOf = (a: number, b: number) => {
      const [from, to] = a < b ? [a, b] : [b, a]
      const name = `${from},${to}`
      let id = middles.get(name)
      if (id === undefined) {
        const [p, q] = [at(from), at(to)]
        id = addVertex(
          surface,
          p.map((v, k) => (v + q[k]!) / 2),
          [from, to],
          [0.5, 0.5],
        )
        middles.set(name, id)
      }
      return id
    }
    const count = slots.length
    for (let t = 0; t < count; t++) if (divide(surface, t, cut, keyOf, middleOf)) fresh.push(t)
    for (let t = count; t < slots.length; t++) fresh.push(t)
    read()
    return slots.length - count
  }
  return { dirt, refine }
}

/** Cuts one triangle at the middles of the sides in `cut`. */
function divide(
  { corners, slots, edge }: Surface,
  t: number,
  cut: ReadonlySet<number>,
  keyOf: (a: number, b: number) => number,
  middleOf: (a: number, b: number) => number,
): boolean {
  const vertices = corners.slice(t * 3, t * 3 + 3)
  const wear = edge.slice(t * 3, t * 3 + 3)
  // The outline with its new middles, then ears off the corners between two of them.
  const outline: { vertex: number; wear: number; middle: boolean }[] = []
  for (let s = 0; s < 3; s++) {
    const [a, b] = [vertices[s]!, vertices[(s + 1) % 3]!]
    outline.push({ vertex: a, wear: wear[s]!, middle: false })
    if (cut.has(keyOf(a, b)))
      outline.push({
        vertex: middleOf(a, b),
        wear: (wear[s]! + wear[(s + 1) % 3]!) / 2,
        middle: true,
      })
  }
  if (outline.length === 3) return false
  const pieces: (typeof outline)[] = []
  while (outline.length > 3) {
    const n = outline.length
    const ear = outline.findIndex(
      (point, i) =>
        !point.middle && outline[(i + 1) % n]!.middle && outline[(i + n - 1) % n]!.middle,
    )
    // One cut side only: the new middle joins the corner opposite.
    const tip = ear >= 0 ? ear : (outline.findIndex(({ middle }) => middle) + 1) % n
    pieces.push([outline[(tip + n - 1) % n]!, outline[tip]!, outline[(tip + 1) % n]!])
    outline.splice(tip, 1)
  }
  pieces.push(outline)
  pieces.forEach((piece, i) => {
    const to = i === 0 ? t : corners.length / 3
    piece.forEach((point, s) => {
      corners[to * 3 + s] = point.vertex
      edge[to * 3 + s] = point.wear
    })
    slots[to] = slots[t]!
  })
  return true
}
