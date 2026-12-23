import {
  HEDGE_BRANCH_RINGS,
  HEDGE_BRANCH_SIDES,
  HEDGE_EMBED,
  HEDGE_TRUNK_BRANCHES,
  HEDGE_TRUNK_RINGS,
  HEDGE_TRUNK_SIDES,
  HEDGE_TRUNK_TRIANGLES,
  HEDGE_TRUNK_VERTICES,
  type HedgeMesh,
} from '@pascal-app/core'
import { linearColor, type MeshWriter, writeTriangle, writeVertex } from '../shared/foliage'

/** Bark, in linear RGB, under the bark picture: the trees' own, so a hedge's trunks match theirs. */
const BARK = linearColor('#a39785')
/** Metres of bark a tile of the picture covers, round a trunk and up it. */
const BARK_TILE = 0.32
const mix = (a: number, b: number, t: number) => a + (b - a) * t

/** Where one trunk stands: on the ground at its foot, up to the underside of the body over it. */
export type HedgeTrunkSite = {
  x: number
  z: number
  /** The ground at its foot. */
  ground: number
  /** The underside of the leafy part over it. */
  under: number
  /** The run's direction there, level and of unit length. */
  tx: number
  tz: number
}

type Look = {
  radius: number
  /** The hedge's height, its width, and how far apart its trunks stand. */
  height: number
  width: number
  spacing: number
}

/**
 * A ring of a tube: `sides` vertices round `(cx, cy, cz)` in the plane of `(ax, ay, az)` and
 * `(bx, by, bz)`, plus the first again so the bark wraps without a seam. `radiusAt` gives each
 * side's radius; `v` is how far up the bark this ring reads.
 */
function writeRing(
  out: MeshWriter,
  uv: Float32Array,
  sides: number,
  [cx, cy, cz]: readonly [number, number, number],
  [ax, ay, az]: readonly [number, number, number],
  [bx, by, bz]: readonly [number, number, number],
  radiusAt: (side: number) => number,
  around: number,
  v: number,
  shade: number,
) {
  for (let side = 0; side <= sides; side++) {
    const angle = (side / sides) * Math.PI * 2
    const [c, s] = [Math.cos(angle), Math.sin(angle)]
    const r = radiusAt(side % sides)
    const [nx, ny, nz] = [ax * c + bx * s, ay * c + by * s, az * c + bz * s]
    const k = writeVertex(
      out,
      cx + nx * r,
      cy + ny * r,
      cz + nz * r,
      nx,
      ny,
      nz,
      BARK[0] * shade,
      BARK[1] * shade,
      BARK[2] * shade,
    )
    uv[k * 2] = (side / sides) * around
    uv[k * 2 + 1] = v
  }
}

/** Joins `rings` rings of `sides + 1` vertices from `base`, outward faces counter-clockwise. */
function stitch(out: MeshWriter, base: number, sides: number, rings: number) {
  const row = sides + 1
  for (let ring = 0; ring < rings - 1; ring++)
    for (let side = 0; side < sides; side++) {
      const a = base + ring * row + side
      writeTriangle(out, a, a + 1, a + row + 1)
      writeTriangle(out, a, a + row + 1, a + row)
    }
}

/** A unit vector square to the unit `(dx, dy, dz)`. */
function frame(dx: number, dy: number, dz: number) {
  // Across the limb, level: square to its direction and to the vertical, or to x if it stands up.
  let [ax, ay, az] = Math.abs(dy) > 0.95 ? [0, -dz, dy] : [dz, 0, -dx]
  const d = Math.hypot(ax, ay, az) || 1
  return { a: [ax / d, ay / d, az / d] as const }
}

/**
 * One trunk of a hedge on stilts: rooted under the ground with buttresses at its foot, crooked and
 * knotted on the way up, tapering into the body, where it forks into limbs that spread along the
 * run and up through the leaves. Every vertex is seeded from `random`.
 */
function writeTrunk(
  out: MeshWriter,
  uv: Float32Array,
  site: HedgeTrunkSite,
  look: Look,
  random: () => number,
) {
  const { x, z, ground, under, tx, tz } = site
  const radius = look.radius * mix(0.85, 1.15, random())
  const top = under + 0.3 * Math.min(look.height, 1.5)
  const tone = 0.85 + 0.25 * random()
  const sides = HEDGE_TRUNK_SIDES
  // Its roots: three or four buttresses, the bark knotted unevenly round it.
  const roots = 3 + Math.floor(random() * 2)
  const rootTurn = random() * Math.PI * 2
  const knots = Array.from({ length: sides }, () => 0.9 + 0.2 * random())
  // The way up: a lean, then a wander a ring at a time, kept within the trunk's own width or so.
  const lean = radius * 1.4
  const [leanX, leanZ] = [(random() - 0.5) * lean, (random() - 0.5) * lean]
  const centres: [number, number, number][] = []
  let [wx, wz] = [0, 0]
  for (let ring = 0; ring < HEDGE_TRUNK_RINGS; ring++) {
    const t = ring / (HEDGE_TRUNK_RINGS - 1)
    if (ring > 1) {
      wx += (random() - 0.5) * radius * 0.7
      wz += (random() - 0.5) * radius * 0.7
    }
    const y =
      ring === 0 ? ground - HEDGE_EMBED : mix(ground, top, (ring - 1) / (HEDGE_TRUNK_RINGS - 2))
    centres.push([x + leanX * t * t + wx * t, y, z + leanZ * t * t + wz * t])
  }
  const base = out.vertices
  // The bark repeats mirrored, so it meets itself only after an even number of tiles round.
  const around = 2 * Math.max(1, Math.round((Math.PI * radius) / BARK_TILE))
  let v = 0
  for (let ring = 0; ring < HEDGE_TRUNK_RINGS; ring++) {
    const t = ring / (HEDGE_TRUNK_RINGS - 1)
    const centre = centres[ring] as [number, number, number]
    if (ring > 0) v += (centre[1] - (centres[ring - 1] as [number, number, number])[1]) / BARK_TILE
    // Flared at the foot, then tapering; the buttresses fade out a third of the way up.
    const girth = radius * mix(1, 0.62, t) * (1 + 0.55 * Math.exp(-t * 9))
    const buttress = 0.75 * Math.max(0, 1 - t * 3)
    const radiusAt = (side: number) => {
      const angle = (side / sides) * Math.PI * 2
      const ridge = Math.max(0, Math.cos(roots * (angle - rootTurn)))
      return girth * (1 + buttress * ridge * ridge) * (knots[side] as number)
    }
    // Darker at the foot, where it is damp and in the body's shade.
    const shade = tone * mix(0.6, 1, Math.min(1, t * 2.5))
    // z then x: round it counter-clockwise seen from above, so its faces look out.
    writeRing(out, uv, sides, centre, [0, 0, 1], [1, 0, 0], radiusAt, around, v, shade)
  }
  stitch(out, base, sides, HEDGE_TRUNK_RINGS)

  // The limbs: from high on the trunk, out along the run to either side and up into the leaves.
  const lowest = mix(ground, under, 0.55)
  for (let n = 0; n < HEDGE_TRUNK_BRANCHES; n++) {
    const side = n % 2 === 0 ? 1 : -1
    const from = mix(lowest, top - 0.1, (n + random()) / HEDGE_TRUNK_BRANCHES)
    // Where the trunk is at that height.
    let ring = 1
    while (ring < HEDGE_TRUNK_RINGS - 1 && (centres[ring] as [number, number, number])[1] < from)
      ring++
    const lo = centres[ring - 1] as [number, number, number]
    const hi = centres[ring] as [number, number, number]
    const f = hi[1] > lo[1] ? Math.min(1, Math.max(0, (from - lo[1]) / (hi[1] - lo[1]))) : 0
    const start: [number, number, number] = [mix(lo[0], hi[0], f), from, mix(lo[2], hi[2], f)]
    const t = Math.min(1, Math.max(0, (from - ground) / Math.max(0.1, top - ground)))
    const trunkGirth = radius * mix(1, 0.62, t)
    // Mostly along the run, a little across it, never out of the body's sides.
    const reach = Math.min(0.48 * look.spacing, 0.3 + 0.35 * look.height) * mix(0.6, 1, random())
    const across = (random() - 0.5) * 0.5 * look.width
    const rise = mix(0.15, 0.55, random()) * Math.min(look.height, 1.5)
    const end: [number, number, number] = [
      start[0] + tx * side * reach - tz * across,
      Math.max(under + 0.1, from) + rise,
      start[2] + tz * side * reach + tx * across,
    ]
    // Out first, then up: a curve through a point level with the start, most of the way out.
    const bend: [number, number, number] = [
      mix(start[0], end[0], 0.6),
      mix(start[1], end[1], 0.25),
      mix(start[2], end[2], 0.6),
    ]
    const at = (u: number): [number, number, number] => {
      const [p, q, r] = [(1 - u) * (1 - u), 2 * u * (1 - u), u * u]
      return [
        p * start[0] + q * bend[0] + r * end[0],
        p * start[1] + q * bend[1] + r * end[1],
        p * start[2] + q * bend[2] + r * end[2],
      ]
    }
    const thick = trunkGirth * mix(0.4, 0.6, random())
    const limbBase = out.vertices
    let limbV = 0
    let previous = start
    let carried: readonly [number, number, number] | undefined
    for (let k = 0; k < HEDGE_BRANCH_RINGS; k++) {
      const u = k / (HEDGE_BRANCH_RINGS - 1)
      const centre = at(u)
      const ahead = at(Math.min(1, u + 0.05))
      const behind = at(Math.max(0, u - 0.05))
      let [dx, dy, dz] = [ahead[0] - behind[0], ahead[1] - behind[1], ahead[2] - behind[2]]
      const d = Math.hypot(dx, dy, dz) || 1
      ;[dx, dy, dz] = [dx / d, dy / d, dz / d]
      // The first ring's frame, then each carried on to the next, so the limb never twists.
      let a = carried ?? frame(dx, dy, dz).a
      const along = a[0] * dx + a[1] * dy + a[2] * dz
      const [ax, ay, az] = [a[0] - dx * along, a[1] - dy * along, a[2] - dz * along]
      const length = Math.hypot(ax, ay, az) || 1
      a = [ax / length, ay / length, az / length] as const
      carried = a
      const b = [dy * a[2] - dz * a[1], dz * a[0] - dx * a[2], dx * a[1] - dy * a[0]] as const
      limbV +=
        Math.hypot(centre[0] - previous[0], centre[1] - previous[1], centre[2] - previous[2]) /
        BARK_TILE
      previous = centre
      const r = thick * mix(1, 0.3, u)
      writeRing(
        out,
        uv,
        HEDGE_BRANCH_SIDES,
        centre,
        a,
        b,
        () => r,
        2,
        limbV,
        tone * mix(0.85, 1, u),
      )
    }
    stitch(out, limbBase, HEDGE_BRANCH_SIDES, HEDGE_BRANCH_RINGS)
  }
}

/**
 * A run's trunks as one mesh, drawn in bark: `sites` where each stands, each seeded by
 * `randomOf(k)`. None when there are none.
 */
export function buildTrunks(
  sites: readonly HedgeTrunkSite[],
  look: Look,
  randomOf: (k: number) => () => number,
): HedgeMesh | undefined {
  if (!sites.length) return undefined
  const vertices = sites.length * HEDGE_TRUNK_VERTICES
  const triangles = sites.length * HEDGE_TRUNK_TRIANGLES
  const out: MeshWriter = {
    position: new Float32Array(vertices * 3),
    normal: new Float32Array(vertices * 3),
    color: new Float32Array(vertices * 3),
    index: vertices > 65535 ? new Uint32Array(triangles * 3) : new Uint16Array(triangles * 3),
    vertices: 0,
    indices: 0,
  }
  const uv = new Float32Array(vertices * 2)
  sites.forEach((site, k) => {
    writeTrunk(out, uv, site, look, randomOf(k))
  })
  return {
    position: out.position,
    normal: out.normal,
    color: out.color,
    index: out.index,
    bodyIndexCount: out.index.length,
    uv,
    bark: true,
  }
}
