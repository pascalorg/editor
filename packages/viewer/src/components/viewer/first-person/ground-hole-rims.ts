import type { Ring } from '@pascal-app/core'

/** A hole in the ground, and the height of the floor that slopes up to its edge, if one does. */
export type GroundHole = { ring: Ring; floorAt?: (x: number, z: number) => number }

/** Where the edge of a piece of ground runs along that of a hole, and the two heights there. */
export type RimFace = {
  a: { x: number; z: number; ground: number; floor: number }
  b: { x: number; z: number; ground: number; floor: number }
  /** In plan, from the ground into the hole. */
  inward: [number, number]
}

/** How far a clipped edge lies off the ring it was clipped on: the clipper has a lattice of 0.1 mm. */
const ON_RING = 2e-4
const MIN_LENGTH = 1e-3

type RimEdge = {
  p: [number, number]
  /** Unit direction and length. */
  along: [number, number]
  length: number
  floorAt: (x: number, z: number) => number
}

function signedArea(ring: Ring): number {
  let area = 0
  for (const [i, [x0, z0]] of ring.entries()) {
    const [x1, z1] = ring[(i + 1) % ring.length]!
    area += x0 * z1 - x1 * z0
  }
  return area / 2
}

/**
 * Reads where pieces of ground end at a hole with a sloping floor. Nothing else stands there: the
 * ground ends up to a cell's fall above or below such a floor, and a walker would go through between
 * the two.
 */
export function groundHoleRims(holes: readonly GroundHole[]) {
  const edges = holes.flatMap(({ ring, floorAt }): RimEdge[] =>
    floorAt
      ? ring.flatMap((p, i) => {
          const q = ring[(i + 1) % ring.length]!
          const length = Math.hypot(q[0] - p[0], q[1] - p[1])
          if (length < MIN_LENGTH) return []
          return [{ p, along: [(q[0] - p[0]) / length, (q[1] - p[1]) / length], length, floorAt }]
        })
      : [],
  )

  return {
    empty: edges.length === 0,
    /** The faces along one ring of a piece. `solid`: the ground is inside it, not around it. */
    *facesOf(
      piece: Ring,
      solid: boolean,
      groundAt: (x: number, z: number) => number,
    ): Generator<RimFace> {
      const groundOnLeft = signedArea(piece) > 0 === solid
      for (const [i, from] of piece.entries()) {
        const to = piece[(i + 1) % piece.length]!
        const length = Math.hypot(to[0] - from[0], to[1] - from[1])
        if (length < MIN_LENGTH) continue
        const turn = groundOnLeft ? 1 : -1
        const inward: [number, number] = [
          (turn * (to[1] - from[1])) / length,
          (-turn * (to[0] - from[0])) / length,
        ]
        for (const { p, along, length: reach, floorAt } of edges) {
          const off = ([x, z]: [number, number]) =>
            Math.abs((x - p[0]) * along[1] - (z - p[1]) * along[0])
          const at = ([x, z]: [number, number]) => (x - p[0]) * along[0] + (z - p[1]) * along[1]
          if (off(from) > ON_RING || off(to) > ON_RING) continue
          const start = Math.max(0, Math.min(at(from), at(to)))
          const end = Math.min(reach, Math.max(at(from), at(to)))
          if (end - start < MIN_LENGTH) continue
          const corner = (t: number) => {
            const x = p[0] + along[0] * t
            const z = p[1] + along[1] * t
            return { x, z, ground: groundAt(x, z), floor: floorAt(x, z) }
          }
          const [a, b] = [corner(start), corner(end)]
          if (Math.max(Math.abs(a.ground - a.floor), Math.abs(b.ground - b.floor)) < MIN_LENGTH)
            continue
          yield { a, b, inward }
        }
      }
    },
  }
}
