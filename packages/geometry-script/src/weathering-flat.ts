import * as THREE from 'three'
import { type Surface, weldPoints } from './weathering-surface'

/** Two triangles are one plane under this turn (rad). */
const PLANE = 1e-3
/** A normal smoothed over the rim of a face leans this much (rad) from one side to the other. */
const SHADED = 0.45
const PASSES = 12

/**
 * Turns the inner sides of flat faces until their triangles are as round as their corners allow
 * (Delaunay). An outline is filled with slivers, and dirt drawn on slivers is a hatching. No vertex
 * moves, and a side stays where its triangles do not share one texture mapping.
 */
export function relaxFlats(surface: Surface): void {
  const { points, attributes, corners, slots, edge } = surface
  const welded = weldPoints(points)
  const span = points.length / 3
  const at = (v: number) => new THREE.Vector3().fromArray(points, v * 3)
  const normalOf = (t: number) => {
    const [a, b, c] = [0, 1, 2].map((s) => at(corners[t * 3 + s]!)) as [
      THREE.Vector3,
      THREE.Vector3,
      THREE.Vector3,
    ]
    return b.sub(a).cross(c.sub(a))
  }
  const angle = (apex: THREE.Vector3, a: THREE.Vector3, b: THREE.Vector3) =>
    a.clone().sub(apex).angleTo(b.clone().sub(apex))
  /** Whether the values of `t` run on, unbroken, to the vertex `far` of its neighbour. */
  const runsOn = (tri: readonly number[], twins: readonly number[], far: number) => {
    const triangle = new THREE.Triangle(at(tri[0]!), at(tri[1]!), at(tri[2]!))
    const weights = triangle.getBarycoord(at(far), new THREE.Vector3())?.toArray()
    if (!weights) return false
    return attributes.every(({ name, size, values }) => {
      const read = (v: number) => values.slice(v * size, v * size + size)
      const near = (a: number[], b: number[], slack: number) =>
        a.every((v, k) => Math.abs(v - b[k]!) < slack)
      const slack = name === 'normal' ? SHADED : 1e-3
      if (![0, 1].every((s) => near(read(tri[s]!), read(twins[s]!), slack))) return false
      if (name === 'normal') return near(read(tri[2]!), read(far), slack)
      const drawn = read(far).map((_, k) =>
        tri.reduce((sum, v, s) => sum + values[v * size + k]! * weights[s]!, 0),
      )
      return near(drawn, read(far), slack)
    })
  }

  // The worn border of a face keeps its shape.
  const plain = (t: number) => !edge[t * 3] && !edge[t * 3 + 1] && !edge[t * 3 + 2]
  let active = new Set([...slots.keys()].filter(plain))
  for (let pass = 0; pass < PASSES && active.size; pass++) {
    const sides = new Map<number, number>()
    for (let i = 0; i < corners.length; i++) {
      const from = welded[corners[i]!]!
      const to = welded[corners[i - (i % 3) + ((i + 1) % 3)]!]!
      sides.set(from * span + to, i)
    }
    const turned = new Set<number>()
    for (const [key, side] of sides) {
      const twin = sides.get((key % span) * span + Math.floor(key / span))
      if (twin === undefined || twin < side) continue
      const [t, u] = [Math.floor(side / 3), Math.floor(twin / 3)]
      if (t === u || slots[t] !== slots[u] || turned.has(t) || turned.has(u)) continue
      if ((!active.has(t) && !active.has(u)) || !plain(t) || !plain(u)) continue
      // t = a b c and u = b' a' d, on the two sides of a-b.
      const corner = (from: number, step: number) =>
        corners[from - (from % 3) + ((from + step) % 3)]!
      const [a, b, c] = [corner(side, 0), corner(side, 1), corner(side, 2)]
      const [b2, a2, d] = [corner(twin, 0), corner(twin, 1), corner(twin, 2)]
      const [pa, pb, pc, pd] = [at(a), at(b), at(c), at(d)]
      if (angle(pc, pa, pb) + angle(pd, pa, pb) < Math.PI + 1e-4) continue
      const [n, m] = [normalOf(t), normalOf(u)]
      if (n.lengthSq() < 1e-20 || m.lengthSq() < 1e-20 || n.angleTo(m) > PLANE) continue
      const inside = (p: THREE.Vector3, q: THREE.Vector3, r: THREE.Vector3) =>
        q.clone().sub(p).cross(r.clone().sub(p)).dot(n) > 1e-9 * n.length()
      if (!inside(pa, pd, pc) || !inside(pd, pb, pc)) continue
      if (!runsOn([a, b, c], [a2, b2], d)) continue
      corners.splice(t * 3, 3, a, d, c)
      corners.splice(u * 3, 3, d, b, c)
      turned.add(t).add(u)
    }
    active = turned
  }
}
