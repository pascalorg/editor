import {
  fractalNoise3,
  type GroundRead,
  HEDGE_CHUNK_ROWS,
  HEDGE_EMBED,
  HEDGE_FOLIAGE,
  HEDGE_PLANTS,
  HEDGE_SPECIES,
  HEDGE_TRUNK_RINGS,
  HEDGE_TRUNK_SIDES,
  type HedgeFoliage,
  type HedgeFootRun,
  type HedgeFootStation,
  type HedgeFormInput,
  type HedgeMesh,
  type HedgeNode,
  type HedgePlan,
  type HedgePlant,
  type HedgeProfile,
  hashSeed,
  hedgeBudgetOf,
  hedgeEndScale,
  hedgeLateral,
  hedgeNormal,
  hedgeTrunkAt,
  hedgeTrunksOf,
  planHedge,
  randomStream,
  valueNoise3,
} from '@pascal-app/core'
import {
  foliagePalette,
  foliageTone,
  gridNormals,
  type LeafLook,
  linearColor,
  type MeshWriter,
  type Rgb,
  writeLeaf,
  writeTriangle,
  writeVertex,
} from '../shared/foliage'
import { buildEdging } from './edging'

/**
 * Finer foliage and a loose arch with growing tips above and beside the body.
 *
 * A body, then leaves on it. The body is a section swept along the stations: straight battered
 * sides and a flat top with rounded arrises when clipped, a rounded arch when left to
 * grow, with seeded bulges, a height and a width that wander along a loose run, and rounded
 * ends. It is colored like foliage in shade, darker toward the base. The leaves are small kites
 * (two triangles) scattered over it, shaded mostly by the body's own normal so the mass reads as
 * one soft form, lying close when clipped and standing out when loose. Local growth lobes carry
 * tufts of three fanned sprigs, not isolated tall leaf chains on an otherwise smooth shell.
 * See `hedge-form.ts` for the mesh contract.
 */

const LEAF_SCALE = 0.65
const SPRIG_LEAVES = 7
const SHOOT_LEAVES = 3 * SPRIG_LEAVES

const mix = (a: number, b: number, t: number) => a + (b - a) * t
const clamp01 = (value: number) => Math.min(1, Math.max(0, value))
const smooth = (t: number) => t * t * (3 - 2 * t)
const stretch = (n: number) => Math.min(1, Math.max(-1, n * 1.8))

const cellRowsOf = (run: HedgeFootRun) => (run.ring ? run.stations.length : run.stations.length - 1)
const lengthOf = (run: HedgeFootRun) => run.to - run.from
const leavesOf = (run: HedgeFootRun, perM: number) =>
  cellRowsOf(run) > 0 ? Math.floor(perM * lengthOf(run)) : 0
const shootsOf = (run: HedgeFootRun, perM: number) =>
  cellRowsOf(run) > 0 ? Math.floor(perM * lengthOf(run)) : 0

/**
 * What each profile is clipped to: the radius of its arrises (a share of the smaller of the half
 * width and the height), how much narrower its top is than its foot, and whether it is the arch
 * itself. Left to grow, every profile loosens toward the same arch.
 */
const PROFILES: Record<HedgeProfile, { corner: number; batter: number; arched: boolean }> = {
  box: { corner: 0.22, batter: 0.12, arched: false },
  tapered: { corner: 0.22, batter: 0.4, arched: false },
  rounded: { corner: 0.85, batter: 0.08, arched: false },
  arched: { corner: 0.22, batter: 0, arched: true },
}

/**
 * The section, as `columns` points from the foot of one side over the top to the foot of the
 * other: [across, up], each in -1..1 and 0..1 of the half width and the height. A clipped section
 * has the profile's rounded arrises; a loose one, and an arched one, is an arch all the way from
 * foot to crown. Both arcs use a rational circle so no engine-dependent trigonometry is taken.
 */
function sectionOf(input: HedgeFormInput, columns: number): Float64Array {
  const profile = PROFILES[input.profile]
  const firm = profile.arched ? 0 : input.clip
  const half = input.width / 2
  const corner = Math.min(half, input.height) * mix(0.92, profile.corner, input.clip)
  const side = input.height - corner
  const arc = 1.5707963267948966 * corner
  const top = half - corner
  const whole = side + arc + top
  const points = new Float64Array(columns * 2)
  for (let j = 0; j < columns; j++) {
    const u = j / (columns - 1)
    const d = (u <= 0.5 ? u : 1 - u) * 2 * whole
    let [across, up] = [-half, d]
    if (d > side + arc) {
      across = -half + corner + (d - side - arc)
      up = input.height
    } else if (d > side) {
      const t = (d - side) / arc
      across = -half + corner - (corner * (1 - t * t)) / (1 + t * t)
      up = side + (corner * 2 * t) / (1 + t * t)
    }
    const t = (u <= 0.5 ? u : 1 - u) * 2
    const archAcross = (1 - t * t) / (1 + t * t)
    const archUp = (2 * t) / (1 + t * t)
    points[j * 2] = mix(
      u <= 0.5 ? -archAcross : archAcross,
      (u <= 0.5 ? across : -across) / half,
      firm,
    )
    points[j * 2 + 1] = mix(archUp, up / input.height, firm)
  }
  return points
}

/** Indices of one end cap: a strip zipping each column of a section to its mirror across the top. */
const endCapIndices = (columns: number) => {
  const pairs = Math.floor((columns - 1) / 2)
  return (2 * pairs - (columns % 2 === 1 ? 1 : 0)) * 3
}

/**
 * Closes an open run's end section, whose sides the end taper brings close but never together
 * (and the bulges may push apart): each column is joined to its mirror, from the foot to the top.
 * The two ends face opposite ways, so the first is wound the other way round: a cap facing into the
 * body is culled by anything drawn front faces only, such as the selection outline's mask.
 */
function writeEndCap(out: MeshWriter, base: number, columns: number, first: boolean) {
  const pairs = Math.floor((columns - 1) / 2)
  for (let j = 0; j < pairs; j++) {
    const [left, nextLeft] = [base + j, base + j + 1]
    const [right, nextRight] = [base + columns - 1 - j, base + columns - 2 - j]
    const [b, c] = first ? [nextRight, nextLeft] : [nextLeft, nextRight]
    if (nextLeft !== nextRight) writeTriangle(out, left, b, c)
    const [d, e] = first ? [right, nextRight] : [nextRight, right]
    writeTriangle(out, left, d, e)
  }
}

/** The six directions round a trunk, without trigonometry. */
const ROUND: readonly (readonly [number, number])[] = [
  [1, 0],
  [0.5, 0.8660254037844386],
  [-0.5, 0.8660254037844386],
  [-1, 0],
  [-0.5, -0.8660254037844386],
  [0.5, -0.8660254037844386],
]
const TRUNK_VERTICES = HEDGE_TRUNK_SIDES * HEDGE_TRUNK_RINGS
const TRUNK_TRIANGLES = HEDGE_TRUNK_SIDES * 2 * (HEDGE_TRUNK_RINGS - 1)
/** Bark, in linear RGB: a grey brown, darker at the foot. */
const BARK: Rgb = [0.085, 0.066, 0.05]

/**
 * One bare trunk of a hedge on stilts: from under the ground, flared at its foot, a little crooked
 * on the way up, into the leafy part above, where its top is hidden. `at` holds its x, the ground
 * under it, its z and the underside of the leafy part over it.
 */
function writeTrunk(
  out: MeshWriter,
  at: Float64Array,
  k: number,
  radius: number,
  height: number,
  random: () => number,
) {
  const [x, ground, z, under] = [
    at[k * 4] as number,
    at[k * 4 + 1] as number,
    at[k * 4 + 2] as number,
    at[k * 4 + 3] as number,
  ]
  const tone = 0.85 + 0.3 * random()
  const lean = radius * 0.8
  const rings = [
    { y: ground - HEDGE_EMBED, r: radius * 1.25, dx: 0, dz: 0, lit: 0.75 },
    {
      y: mix(ground, under, 0.55),
      r: radius * 0.95,
      dx: (random() - 0.5) * lean,
      dz: (random() - 0.5) * lean,
      lit: 1,
    },
    {
      y: under + 0.3 * Math.min(height, 1.5),
      r: radius * 0.75,
      dx: (random() - 0.5) * 2 * lean,
      dz: (random() - 0.5) * 2 * lean,
      lit: 1,
    },
  ]
  const base = out.vertices
  for (const ring of rings)
    for (const [cx, cz] of ROUND)
      writeVertex(
        out,
        x + ring.dx + cx * ring.r,
        ring.y,
        z + ring.dz + cz * ring.r,
        cx,
        0,
        cz,
        BARK[0] * tone * ring.lit,
        BARK[1] * tone * ring.lit,
        BARK[2] * tone * ring.lit,
      )
  const sides = HEDGE_TRUNK_SIDES
  for (let ring = 0; ring < HEDGE_TRUNK_RINGS - 1; ring++)
    for (let side = 0; side < sides; side++) {
      const a = base + ring * sides + side
      const b = base + ring * sides + ((side + 1) % sides)
      writeTriangle(out, a, b + sides, b)
      writeTriangle(out, a, a + sides, b + sides)
    }
}

const normalize = (v: Rgb, fallback: Rgb): Rgb => {
  const d = Math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2])
  return d > 1e-6 ? [v[0] / d, v[1] / d, v[2] / d] : fallback
}
const cross = (a: Rgb, b: Rgb): Rgb => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
]
/** `v` without its part along the unit `n`: laid into the plane `n` faces. */
const flatten = (v: Rgb, n: Rgb): Rgb => {
  const along = v[0] * n[0] + v[1] * n[1] + v[2] * n[2]
  return [v[0] - n[0] * along, v[1] - n[1] * along, v[2] - n[2] * along]
}

/**
 * One shoot of a plant and the leaves along it, as the plant carries them: the shoot lies in a
 * plane between the body's face and level (by `layer`), grows out of the body, turned up by `lean`,
 * and starts inside it, so its first leaves are tucked in and its last stand out over the next.
 * Its leaves alternate either side, each turned off the shoot by `splay`, shaped by `aspect` and
 * `widest`. Each is a kite of four vertices and two triangles, as a plain leaf is.
 */
function writeSpray(
  out: MeshWriter,
  random: () => number,
  foliage: HedgeFoliage,
  look: LeafLook,
  point: Rgb,
  normal: Rgb,
  leaves: number,
  colorOf: (k: number, leaves: number) => Rgb,
) {
  const layer = foliage.layer
  const plane = normalize(
    [normal[0] * (1 - layer), normal[1] * (1 - layer) + layer, normal[2] * (1 - layer)],
    normal,
  )
  const outward = flatten(normal, plane)
  const wander = flatten([random() - 0.5, random() - 0.5, random() - 0.5], plane)
  const upward = flatten([0, 1, 0], plane)
  const level = flatten(
    [1 - plane[0] * plane[0], -plane[0] * plane[1], -plane[0] * plane[2]],
    plane,
  )
  const shoot = normalize(
    [
      outward[0] + wander[0] * foliage.wander + upward[0] * foliage.lean,
      outward[1] + wander[1] * foliage.wander + upward[1] * foliage.lean,
      outward[2] + wander[2] * foliage.wander + upward[2] * foliage.lean,
    ],
    normalize(level, [1, 0, 0]),
  )
  const side = normalize(cross(plane, shoot), [0, 0, 1])
  const spacing = look.size * (0.2 + 0.8 * foliage.aspect) * 0.5
  const reach = spacing * leaves
  const lift = look.lift * random()
  const start: Rgb = [
    point[0] - shoot[0] * reach * 0.35 + normal[0] * lift,
    point[1] - shoot[1] * reach * 0.35 + normal[1] * lift,
    point[2] - shoot[2] * reach * 0.35 + normal[2] * lift,
  ]
  for (let k = 0; k < leaves; k++) {
    const way = k % 2 === 0 ? 1 : -1
    const t = foliage.splay * (0.8 + 0.4 * random())
    const [ahead, aside] = [(1 - t * t) / (1 + t * t), (2 * t) / (1 + t * t)]
    const axis: Rgb = [
      shoot[0] * ahead + side[0] * aside * way,
      shoot[1] * ahead + side[1] * aside * way,
      shoot[2] * ahead + side[2] * aside * way,
    ]
    // Across the leaf, in the shoot's plane, then rolled a little out of it.
    const across = normalize(cross(plane, axis), side)
    const roll = (random() - 0.5) * 0.5
    const width = normalize(
      [across[0] + plane[0] * roll, across[1] + plane[1] * roll, across[2] + plane[2] * roll],
      across,
    )
    let face = normalize(cross(axis, width), plane)
    if (face[0] * normal[0] + face[1] * normal[1] + face[2] * normal[2] < 0)
      face = [-face[0], -face[1], -face[2]]
    const lit = normalize(
      [
        mix(face[0], normal[0], look.bodyNormal),
        mix(face[1], normal[1], look.bodyNormal),
        mix(face[2], normal[2], look.bodyNormal),
      ],
      normal,
    )
    const along = spacing * (k + 0.5)
    const base: Rgb = [
      start[0] + shoot[0] * along,
      start[1] + shoot[1] * along,
      start[2] + shoot[2] * along,
    ]
    const length = look.size * (0.75 + 0.5 * random())
    const half = (length * foliage.aspect) / 2
    const wide = length * foliage.widest
    const [r, g, b] = colorOf(k, leaves)
    const vertex = (x: number, y: number, z: number, by: number) =>
      writeVertex(out, x, y, z, lit[0], lit[1], lit[2], r * by, g * by, b * by)
    const stalk = vertex(base[0], base[1], base[2], 0.8)
    const one = vertex(
      base[0] + axis[0] * wide + width[0] * half,
      base[1] + axis[1] * wide + width[1] * half,
      base[2] + axis[2] * wide + width[2] * half,
      1,
    )
    const tip = vertex(
      base[0] + axis[0] * length,
      base[1] + axis[1] * length,
      base[2] + axis[2] * length,
      1.1,
    )
    const other = vertex(
      base[0] + axis[0] * wide - width[0] * half,
      base[1] + axis[1] * wide - width[1] * half,
      base[2] + axis[2] * wide - width[2] * half,
      1,
    )
    writeTriangle(out, stalk, one, tip)
    writeTriangle(out, stalk, tip, other)
  }
}

/** The leaf atlas is four tiles across and two down, a plant's after another's, `default` none. */
export const HEDGE_ATLAS_COLUMNS = 4
export const HEDGE_ATLAS_ROWS = 2

/**
 * One spray of a plant as a card: a square bearing the atlas's picture of a real sprig of it, cut
 * out round its leaves by the material. It lies as `writeSpray`'s shoot does, in a plane between
 * the body's face and level, its stalk tucked into the body and its tip standing a little out, and
 * is shaded mostly by the body's normal. Four vertices and two triangles, as a leaf is; `tile` is
 * the plant's place in the atlas, and every vertex gets its reading of it in `uv`.
 */
function writeCard(
  out: MeshWriter,
  uv: Float32Array,
  random: () => number,
  foliage: HedgeFoliage,
  look: LeafLook,
  point: Rgb,
  normal: Rgb,
  tile: number,
  scale: number,
  [r, g, b]: Rgb,
) {
  // A card is a whole spray: laid level, its foot would cut a line into the face, so only a plant
  // that carries level sprays tilts its cards far, and tucks their feet the deeper for it.
  const layer = foliage.tilt
  const plane = normalize(
    [normal[0] * (1 - layer), normal[1] * (1 - layer) + layer, normal[2] * (1 - layer)],
    normal,
  )
  const wander = flatten([random() - 0.5, random() - 0.5, random() - 0.5], plane)
  const upward = flatten([0, 1, 0], plane)
  const outward = flatten(normal, plane)
  const level = flatten(
    [1 - plane[0] * plane[0], -plane[0] * plane[1], -plane[0] * plane[2]],
    plane,
  )
  const shoot = normalize(
    [
      outward[0] + wander[0] * foliage.wander + upward[0] * foliage.lean,
      outward[1] + wander[1] * foliage.wander + upward[1] * foliage.lean,
      outward[2] + wander[2] * foliage.wander + upward[2] * foliage.lean,
    ],
    normalize(level, [1, 0, 0]),
  )
  // Across the card, rolled a little out of the shoot's plane.
  const across = normalize(cross(plane, shoot), [0, 0, 1])
  const roll = (random() - 0.5) * look.roll * 0.4
  const width = normalize(
    [across[0] + plane[0] * roll, across[1] + plane[1] * roll, across[2] + plane[2] * roll],
    across,
  )
  let face = normalize(cross(shoot, width), plane)
  if (face[0] * normal[0] + face[1] * normal[1] + face[2] * normal[2] < 0)
    face = [-face[0], -face[1], -face[2]]
  const lit = normalize(
    [
      mix(face[0], normal[0], look.bodyNormal),
      mix(face[1], normal[1], look.bodyNormal),
      mix(face[2], normal[2], look.bodyNormal),
    ],
    normal,
  )
  const side = look.size * foliage.card * scale * (0.8 + 0.4 * random())
  const half = side / 2
  // The stalk end sits a little inside the body and the tip stands out over its neighbours.
  const [sink, rise] = [side * (0.08 + look.lift * random()), side * (0.12 + 0.2 * random())]
  const tuck = 0.3 + 0.4 * layer
  const base: Rgb = [
    point[0] - shoot[0] * side * tuck - normal[0] * sink,
    point[1] - shoot[1] * side * tuck - normal[1] * sink,
    point[2] - shoot[2] * side * tuck - normal[2] * sink,
  ]
  const tip: Rgb = [
    base[0] + shoot[0] * side + normal[0] * (sink + rise),
    base[1] + shoot[1] * side + normal[1] * (sink + rise),
    base[2] + shoot[2] * side + normal[2] * (sink + rise),
  ]
  // The atlas's rows run down the picture: a tile's stalk is at its foot, its larger v.
  const [u0, u1] = [
    (tile % HEDGE_ATLAS_COLUMNS) / HEDGE_ATLAS_COLUMNS,
    ((tile % HEDGE_ATLAS_COLUMNS) + 1) / HEDGE_ATLAS_COLUMNS,
  ]
  const row = (tile - (tile % HEDGE_ATLAS_COLUMNS)) / HEDGE_ATLAS_COLUMNS
  const [vTip, vStalk] = [row / HEDGE_ATLAS_ROWS, (row + 1) / HEDGE_ATLAS_ROWS]
  // Half the cards show the sprig mirrored, so a hedge of one picture does not repeat it.
  const [left, right] = random() < 0.5 ? [u0, u1] : [u1, u0]
  const corner = (at: Rgb, sign: number, u: number, v: number, by: number) => {
    const k = writeVertex(
      out,
      at[0] + width[0] * half * sign,
      at[1] + width[1] * half * sign,
      at[2] + width[2] * half * sign,
      lit[0],
      lit[1],
      lit[2],
      r * by,
      g * by,
      b * by,
    )
    uv[k * 2] = u
    uv[k * 2 + 1] = v
    return k
  }
  const a = corner(base, -1, left, vStalk, 0.85)
  const c = corner(base, 1, right, vStalk, 0.85)
  const d = corner(tip, 1, right, vTip, 1.05)
  const e = corner(tip, -1, left, vTip, 1.05)
  writeTriangle(out, a, c, d)
  writeTriangle(out, a, d, e)
}

/**
 * The body's own colour, linear, when the hedge sets none: its leaf colour in shade, still
 * shaded inside but not the near-black gaps of the first generator. A plant of dense sprays
 * fills the shade between them toward its leaves.
 */
export function hedgeBodyShade(leafColor: string, species: HedgePlant): Rgb {
  const [r, g, b] = linearColor(leafColor)
  const shade: Rgb = [r * 0.34, g * 0.32, b * 0.4]
  const foliage = HEDGE_FOLIAGE[species]
  if (foliage.spray <= 1) return shade
  return [
    mix(shade[0], r * 0.5, foliage.velvet),
    mix(shade[1], g * 0.5, foliage.velvet),
    mix(shade[2], b * 0.5, foliage.velvet),
  ]
}

/** A linear colour as `#rrggbb`, the inverse of `linearColor` near enough for a picker. */
export function hexOfLinear([r, g, b]: Rgb): string {
  const channel = (c: number) => {
    const v = Math.min(1, Math.max(0, c))
    const s = v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055
    return Math.round(s * 255)
      .toString(16)
      .padStart(2, '0')
  }
  return `#${channel(r)}${channel(g)}${channel(b)}`
}

function buildRun(
  input: HedgeFormInput,
  run: HedgeFootRun,
  runIndex: number,
  meshes: HedgeMesh[],
  bodyOnly = false,
) {
  const cellRows = cellRowsOf(run)
  if (cellRows <= 0) return
  const { columns, leavesPerM, shootsPerM } = hedgeBudgetOf(input)
  const { clip, seed, height, width } = input
  const rows = run.stations.length
  const section = sectionOf(input, columns)
  const profileBatter = PROFILES[input.profile].batter
  const palette = foliagePalette(input.leafColor)
  palette.shade = input.bodyColor
    ? linearColor(input.bodyColor)
    : hedgeBodyShade(input.leafColor, input.species)
  // A plant spreads its leaf tones wider or narrower.
  // Which way its leaves point is the hedge's own, where it sets it (`hedgeLeafDirectionOf`).
  const foliage: HedgeFoliage = {
    ...HEDGE_FOLIAGE[input.species],
    tilt: input.leafTilt,
    lean: input.leafLean,
    wander: input.leafWander,
  }
  const sprays = foliage.spray > 1
  if (sprays) {
    for (const tone of [palette.dark, palette.light])
      for (let k = 0; k < 3; k++)
        tone[k] = Math.max(
          0,
          (palette.mid[k] as number) +
            ((tone[k] as number) - (palette.mid[k] as number)) * foliage.contrast,
        )
  }
  const fresh = linearColor(foliage.fresh)
  // A plant with cards shows its sprig's own colours, turned by however far its leaf colour has
  // been moved off its usual one.
  const cards = foliage.card > 0
  const tile = HEDGE_PLANTS.indexOf(input.species) - 1
  const tint: Rgb = [1, 1, 1]
  if (cards && input.species !== 'default') {
    const [own, usual] = [
      linearColor(input.leafColor),
      linearColor(HEDGE_SPECIES[input.species].leafColor),
    ]
    for (let k = 0; k < 3; k++)
      tint[k] = Math.min(2.5, (own[k] as number) / Math.max(1e-4, usual[k] as number))
  }
  // The shared writer brightens leaf tips by 10%; reserve that headroom for any input colour.
  for (const tone of [palette.dark, palette.mid, palette.light]) {
    tone[0] = Math.min(1 / 1.1, tone[0])
    tone[1] = Math.min(1 / 1.1, tone[1])
    tone[2] = Math.min(1 / 1.1, tone[2])
  }
  const bulge = mix(0.2, 0.012, clip) * Math.min(1.6, width / 0.7)
  const grain = mix(0.05, 0.012, clip)
  const [heightWander, widthWander] = [0.2 * (1 - clip), 0.25 * (1 - clip) + 0.02]

  // 1. The section at every station, standing on the ground under it, or raised on stilts.
  const lift = input.stilts ? input.trunkHeight : 0
  const points = new Float64Array(rows * columns * 3)
  const floor = new Float64Array(rows * columns)
  const rise = new Float64Array(rows)
  const taper = new Float64Array(rows)
  for (let i = 0; i < rows; i++) {
    const station = run.stations[i] as HedgeFootStation
    const end = hedgeEndScale(run, station.s, input.endRadius)
    const [endAcross, endUp] = [Math.max(0.02, end), 0.55 + 0.45 * end]
    const tall =
      height *
      (1 + heightWander * valueNoise3(seed, station.x * 0.55, 1.3, station.z * 0.55)) *
      endUp
    const wide =
      (width / 2) *
      (1 + widthWander * valueNoise3(seed, station.x * 0.8, 5.1, station.z * 0.8)) *
      endAcross
    const [nx, nz] = hedgeNormal(station)
    rise[i] = tall
    taper[i] = end
    for (let j = 0; j < columns; j++) {
      const [across, up] = [section[j * 2] as number, section[j * 2 + 1] as number]
      const middle = 1 - (2 * up - 1) * (2 * up - 1)
      const batter = mix(0.78 + 0.3 * middle, 1 - profileBatter * up, clip)
      const lateral = hedgeLateral(station, across * wide * batter)
      const reach = station.half > 1e-6 ? Math.min(1, Math.abs(lateral) / station.half) : 0
      // On stilts the foot is the level underside, the trunks' height over the evened ground.
      const ground =
        lift > 0
          ? station.yTop + lift
          : mix(station.yC, lateral > 0 ? station.yR : station.yL, reach) - HEDGE_EMBED
      const at = (i * columns + j) * 3
      points[at] = station.x + nx * lateral
      points[at + 1] = mix(ground, station.yTop + lift, up) + up * tall
      points[at + 2] = station.z + nz * lateral
      floor[i * columns + j] = ground
    }
  }

  // 2. Bulges and grain along the normal, none at the foot, less over a rounded end.
  let normals = gridNormals(points, rows, columns, run.ring)
  for (let i = 0; i < rows; i++)
    for (let j = 0; j < columns; j++) {
      const at = (i * columns + j) * 3
      const [x, y, z] = [points[at] as number, points[at + 1] as number, points[at + 2] as number]
      const base = floor[i * columns + j] as number
      // Local growth, separate from the long-wave wander: broad leafy lobes break the crown.
      const growth =
        0.2 *
        (1 - clip) *
        (1 - clip) *
        Math.min(1.4, height / 1.2, width / 0.7) *
        smooth(clamp01((valueNoise3(seed + 47, x * 2.8, y * 2.8, z * 2.8) + 0.2) / 0.7))
      const push =
        (bulge * fractalNoise3(seed, x * 1.1, y * 1.1, z * 1.1, 2) +
          grain * fractalNoise3(seed + 5, x * 6, y * 6, z * 6, 2) +
          growth +
          // The knobbles a plant keeps however closely it is clipped.
          (sprays
            ? foliage.coarse *
              fractalNoise3(seed + 211, x * foliage.lumps, y * foliage.lumps, z * foliage.lumps, 2)
            : 0)) *
        smooth(clamp01((y - base) / 0.2)) *
        (0.35 + 0.65 * (taper[i] as number))
      points[at] = x + (normals[at] as number) * push
      points[at + 1] = Math.max(base, y + (normals[at + 1] as number) * push)
      points[at + 2] = z + (normals[at + 2] as number) * push
    }
  normals = gridNormals(points, rows, columns, run.ring)

  /** Darker toward the base: the shade a hedge keeps under itself. */
  const shade = (i: number, j: number, y: number) =>
    0.68 +
    0.32 *
      smooth(
        clamp01((y - (floor[i * columns + j] as number)) / (0.75 * (rise[i] as number) + 1e-6)),
      )
  const patch = (x: number, y: number, z: number) =>
    0.5 + 0.5 * valueNoise3(seed + 91, x * 0.9, y * 0.9, z * 0.9)
  /**
   * One plant to the next along the line: a lighter or darker, yellower or bluer green, over about
   * a metre. Read on the ground plane, so a plant keeps one colour from foot to crown. None at 0,
   * where the tone passes through untouched.
   */
  const variation = input.colorVariation
  const plant = (x: number, z: number, tone: Rgb): Rgb => {
    if (!(variation > 0)) return tone
    // Value noise rarely nears its ends: stretched, most plants differ, not only a few.
    const light = 1 + 0.45 * variation * stretch(valueNoise3(seed + 131, x * 0.85, 0.4, z * 0.85))
    const warm = 0.5 * variation * stretch(valueNoise3(seed + 173, x * 0.7, 2.6, z * 0.7))
    return [
      Math.min(1 / 1.1, tone[0] * light * (1 + warm)),
      Math.min(1 / 1.1, tone[1] * light * (1 + 0.3 * warm)),
      Math.min(1 / 1.1, tone[2] * light * (1 - warm)),
    ]
  }

  // 3. How many leaves stand on each cell: by its share of the run's surface, to the leaf.
  const cells = cellRows * (columns - 1)
  const leafCount = new Int32Array(cells)
  if (!bodyOnly) {
    const area = new Float64Array(cells)
    let surface = 0
    for (let i = 0; i < cellRows; i++)
      for (let j = 0; j < columns - 1; j++) {
        const a = (i * columns + j) * 3
        const d = (((i + 1) % rows) * columns + j) * 3
        const [ux, uy, uz] = [
          (points[a + 3] as number) - (points[a] as number),
          (points[a + 4] as number) - (points[a + 1] as number),
          (points[a + 5] as number) - (points[a + 2] as number),
        ]
        const [vx, vy, vz] = [
          (points[d] as number) - (points[a] as number),
          (points[d + 1] as number) - (points[a + 1] as number),
          (points[d + 2] as number) - (points[a + 2] as number),
        ]
        const [cx, cy, cz] = [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx]
        const size = Math.sqrt(cx * cx + cy * cy + cz * cz)
        area[i * (columns - 1) + j] = size
        surface += size
      }
    const leafTotal = leavesOf(run, leavesPerM)
    let [covered, placed] = [0, 0]
    for (let cell = 0; cell < cells; cell++) {
      covered += area[cell] as number
      const upTo =
        cell === cells - 1 || !(surface > 0)
          ? leafTotal
          : Math.floor((leafTotal * covered) / surface)
      leafCount[cell] = Math.max(0, upTo - placed)
      placed += leafCount[cell] as number
    }
  }

  // 4. Tufts above and beside the loose body, with an independent seed per tuft.
  const shootTotal = bodyOnly ? 0 : shootsOf(run, shootsPerM)
  const shootRow = new Int32Array(shootTotal)
  for (let q = 0; q < shootTotal; q++)
    shootRow[q] = Math.min(
      cellRows - 1,
      Math.floor(randomStream(hashSeed(seed, runIndex, -7, q))() * cellRows),
    )

  // 4b. On stilts, the trunks: evenly along the run, each in the row of stations it stands in.
  const trunkTotal = hedgeTrunksOf(run, input)
  const trunkRow = new Int32Array(trunkTotal)
  const trunkAt = new Float64Array(trunkTotal * 4)
  for (let k = 0; k < trunkTotal; k++) {
    const s = hedgeTrunkAt(run, trunkTotal, k)
    let i = 0
    while (i < cellRows - 1 && (run.stations[i + 1] as HedgeFootStation).s <= s) i++
    const [a, b] = [
      run.stations[i] as HedgeFootStation,
      run.stations[(i + 1) % rows] as HedgeFootStation,
    ]
    const span = b.s > a.s ? b.s - a.s : b.s + lengthOf(run) - a.s
    const t = span > 0 ? clamp01((s - a.s) / span) : 0
    trunkRow[k] = i
    trunkAt[k * 4] = mix(a.x, b.x, t)
    const foot = mix(a.yC, b.yC, t)
    trunkAt[k * 4 + 1] = foot
    trunkAt[k * 4 + 2] = mix(a.z, b.z, t)
    // On a crest the evened underside can come down to the ground under the trunk: the trunk
    // still rises from its foot, so it never folds back over itself.
    trunkAt[k * 4 + 3] = Math.max(mix(a.yTop, b.yTop, t) + lift, foot + 0.1)
  }
  const trunkRadius = Math.min(0.14, Math.max(0.035, 0.1 * width))

  // Clipped, a leaf lies close to the body and keeps its face out; loose, it is larger, leans out
  // and turns about itself, so its face shows from the side as well as from above.
  const leafLook: LeafLook = {
    size: input.leafSize * LEAF_SCALE * mix(1.4, 1, clip),
    tiltLow: mix(0.12, 0.05, clip),
    tiltHigh: mix(0.55, 0.22, clip),
    roll: mix(1.8, 0.7, clip),
    lift: mix(0.055, 0.008, clip),
    bodyNormal: mix(0.5, 0.75, clip),
    ...(sprays ? { aspect: foliage.aspect } : {}),
  }
  // Overlapping small leaves follow three short, fanned growing tips per tuft.
  const shootLook: LeafLook = {
    size: leafLook.size * 1.05,
    tiltLow: 0.35,
    tiltHigh: 0.75,
    roll: 1.8,
    lift: 0.008,
    bodyNormal: 0.45,
    ...(sprays ? { aspect: foliage.aspect } : {}),
  }
  // 5. One mesh a chunk of rows; neighbours share the ring of points and normals between them.
  for (let first = 0; first < cellRows; first += HEDGE_CHUNK_ROWS) {
    const chunkRows = Math.min(HEDGE_CHUNK_ROWS, cellRows - first)
    let leaves = 0
    for (let i = first; i < first + chunkRows; i++)
      for (let j = 0; j < columns - 1; j++) leaves += leafCount[i * (columns - 1) + j] as number
    let shoots = 0
    for (let q = 0; q < shootTotal; q++) {
      const row = shootRow[q] as number
      if (row >= first && row < first + chunkRows) shoots++
    }
    leaves += shoots * SHOOT_LEAVES
    // An open run's end sections are pinched, not closed: stitch their two sides together.
    const caps: number[] = []
    if (!run.ring && first === 0) caps.push(0)
    if (!run.ring && first + chunkRows === cellRows) caps.push(chunkRows)
    let trunks = 0
    for (let k = 0; k < trunkTotal; k++) {
      const row = trunkRow[k] as number
      if (row >= first && row < first + chunkRows) trunks++
    }
    const vertices = (chunkRows + 1) * columns + trunks * TRUNK_VERTICES + leaves * 4
    const bodyIndexCount =
      chunkRows * (columns - 1) * 6 +
      caps.length * endCapIndices(columns) +
      (input.stilts ? chunkRows * 6 : 0) +
      trunks * TRUNK_TRIANGLES * 3
    const indices = bodyIndexCount + leaves * 6
    const uv = cards ? new Float32Array(vertices * 2) : undefined
    const out: MeshWriter = {
      position: new Float32Array(vertices * 3),
      normal: new Float32Array(vertices * 3),
      color: new Float32Array(vertices * 3),
      index: vertices > 65535 ? new Uint32Array(indices) : new Uint16Array(indices),
      vertices: 0,
      indices: 0,
    }
    for (let r = 0; r <= chunkRows; r++) {
      const i = (first + r) % rows
      for (let j = 0; j < columns; j++) {
        const at = (i * columns + j) * 3
        const [x, y, z] = [points[at] as number, points[at + 1] as number, points[at + 2] as number]
        // The body is the shade between the leaves, a little lighter toward the top.
        const lit =
          (0.7 +
            0.5 *
              smooth(
                clamp01((y - (floor[i * columns + j] as number)) / ((rise[i] as number) + 1e-6)),
              )) *
          (0.9 + 0.2 * valueNoise3(seed + 33, x * 7, y * 7, z * 7))
        const tone = plant(x, z, [
          palette.shade[0] * lit,
          palette.shade[1] * lit,
          palette.shade[2] * lit,
        ])
        writeVertex(
          out,
          x,
          y,
          z,
          normals[at] as number,
          normals[at + 1] as number,
          normals[at + 2] as number,
          tone[0],
          tone[1],
          tone[2],
        )
      }
    }
    for (let r = 0; r < chunkRows; r++)
      for (let j = 0; j < columns - 1; j++) {
        const a = r * columns + j
        const d = a + columns
        writeTriangle(out, a, a + 1, d + 1)
        writeTriangle(out, a, d + 1, d)
      }
    for (const r of caps) writeEndCap(out, r * columns, columns, first + r === 0)
    // Raised, the section's two feet are joined underneath, facing down.
    if (input.stilts)
      for (let r = 0; r < chunkRows; r++) {
        const [a0, b0] = [r * columns, (r + 1) * columns]
        const [aL, bL] = [a0 + columns - 1, b0 + columns - 1]
        writeTriangle(out, a0, b0, aL)
        writeTriangle(out, b0, bL, aL)
      }
    for (let k = 0; k < trunkTotal; k++) {
      const row = trunkRow[k] as number
      if (row < first || row >= first + chunkRows) continue
      writeTrunk(
        out,
        trunkAt,
        k,
        trunkRadius,
        height,
        randomStream(hashSeed(seed, runIndex, -9, k)),
      )
    }
    for (let r = 0; r < chunkRows; r++) {
      const i = first + r
      const next = (i + 1) % rows
      for (let j = 0; j < columns - 1; j++) {
        const count = leafCount[i * (columns - 1) + j] as number
        if (!count) continue
        const random = randomStream(hashSeed(seed, runIndex, i, j))
        const c0 = (i * columns + j) * 3
        const c1 = (i * columns + j + 1) * 3
        const c2 = (next * columns + j + 1) * 3
        const c3 = (next * columns + j) * 3
        // Plain foliage stands leaf by leaf; a plant's grows a shoot at a time, its leaves along it.
        // A card is a whole spray, counted as one leaf.
        const step = sprays && !cards ? foliage.spray : 1
        for (let n = 0; n < count; n += step) {
          // Not on the very foot: a leaf there would lie in the ground.
          const [u, v] = [
            random(),
            j === 0 ? 0.2 + 0.8 * random() : j === columns - 2 ? 0.8 * random() : random(),
          ]
          // The cell's four corners, weighted; summed in corner order from 0, as always.
          const w0 = (1 - u) * (1 - v)
          const w1 = (1 - u) * v
          const w2 = u * v
          const w3 = u * (1 - v)
          const blend = (from: Float64Array, axis: number) =>
            0 +
            (from[c0 + axis] as number) * w0 +
            (from[c1 + axis] as number) * w1 +
            (from[c2 + axis] as number) * w2 +
            (from[c3 + axis] as number) * w3
          const point: Rgb = [blend(points, 0), blend(points, 1), blend(points, 2)]
          const normal: Rgb = [blend(normals, 0), blend(normals, 1), blend(normals, 2)]
          const d =
            Math.sqrt(normal[0] * normal[0] + normal[1] * normal[1] + normal[2] * normal[2]) || 1
          normal[0] /= d
          normal[1] /= d
          normal[2] /= d
          const tone = clamp01(0.15 + 0.42 * random() + 0.4 * patch(point[0], point[1], point[2]))
          if (uv) {
            const by = shade(i, j, point[1]) * (0.9 + 0.25 * tone)
            writeCard(
              out,
              uv,
              random,
              foliage,
              leafLook,
              point,
              normal,
              tile,
              1,
              plant(point[0], point[2], [by * tint[0], by * tint[1], by * tint[2]]),
            )
          } else if (sprays) {
            const shadeBy = shade(i, j, point[1])
            const young = random() < foliage.freshShare
            writeSpray(
              out,
              random,
              foliage,
              leafLook,
              point,
              normal,
              Math.min(step, count - n),
              (k, leaves) => {
                const own = foliageTone(palette, clamp01(tone + (random() - 0.5) * 0.24), shadeBy)
                // New growth is at the tip of a shoot: the last leaves on it are the freshest.
                const share = young ? (0.85 * (k + 1)) / leaves : 0
                return plant(point[0], point[2], [
                  Math.min(1 / 1.1, mix(own[0], fresh[0] * shadeBy, share)),
                  Math.min(1 / 1.1, mix(own[1], fresh[1] * shadeBy, share)),
                  Math.min(1 / 1.1, mix(own[2], fresh[2] * shadeBy, share)),
                ])
              },
            )
          } else
            writeLeaf(
              out,
              random,
              leafLook,
              point,
              normal,
              plant(point[0], point[2], foliageTone(palette, tone, shade(i, j, point[1]))),
            )
        }
      }
    }
    for (let q = 0; q < shootTotal; q++) {
      const row = shootRow[q] as number
      if (row < first || row >= first + chunkRows) continue
      const random = randomStream(hashSeed(seed, runIndex, -7, q))
      random()
      const upper = random() < 0.7
      const side = random() < 0.5 ? -1 : 1
      const share = upper ? mix(0.3, 0.7, random()) : mix(0.12, 0.28, random())
      const column = Math.round((upper || side < 0 ? share : 1 - share) * (columns - 1))
      const at = (row * columns + column) * 3
      const station = run.stations[row] as HedgeFootStation
      const [nx, ny, nz] = [
        normals[at] as number,
        normals[at + 1] as number,
        normals[at + 2] as number,
      ]
      const drift = (random() - 0.5) * 0.35
      let [ux, uy, uz] = [
        nx * (upper ? 0.45 : 1) + station.tx * drift,
        Math.max(0, ny) * 0.5 + (upper ? 0.85 : 0.35),
        nz * (upper ? 0.45 : 1) + station.tz * drift,
      ]
      const d = Math.sqrt(ux * ux + uy * uy + uz * uz) || 1
      ux /= d
      uy /= d
      uz /= d
      const length =
        mix(0.1, 0.22, random()) *
        Math.min(1.4, height / 1.2, width / 0.7) *
        (1 - clip) *
        (taper[row] as number)
      for (let branch = -1; branch <= 1; branch++) {
        const spread = branch * mix(0.5, 0.85, random())
        let [bx, by, bz] = [
          ux + station.tx * spread,
          uy * (branch === 0 ? 1 : 0.8),
          uz + station.tz * spread,
        ]
        const span = Math.sqrt(bx * bx + by * by + bz * bz) || 1
        bx /= span
        by /= span
        bz /= span
        const reach = length * mix(0.7, 1, random())
        for (let n = 0; n < SPRIG_LEAVES; n++) {
          const along = (reach * n) / (SPRIG_LEAVES - 1)
          const fan = (n % 2 === 0 ? -1 : 1) * leafLook.size * 0.3
          const point: Rgb = [
            (points[at] as number) + bx * along + station.tx * fan,
            (points[at + 1] as number) + by * along - 0.01,
            (points[at + 2] as number) + bz * along + station.tz * fan,
          ]
          const tone = shade(row, column, point[1])
          if (uv) {
            const lit = tone * (0.95 + 0.2 * random())
            writeCard(
              out,
              uv,
              random,
              foliage,
              shootLook,
              point,
              [bx, by, bz],
              tile,
              0.55,
              plant(point[0], point[2], [lit * tint[0], lit * tint[1], lit * tint[2]]),
            )
          } else
            writeLeaf(
              out,
              random,
              shootLook,
              point,
              [bx, by, bz],
              plant(point[0], point[2], foliageTone(palette, 0.55 + 0.35 * random(), tone)),
            )
        }
      }
    }
    meshes.push({
      position: out.position,
      normal: out.normal,
      color: out.color,
      index: out.index,
      bodyIndexCount,
      ...(sprays ? { roughness: foliage.roughness } : {}),
      ...(uv ? { uv } : {}),
    })
  }
}

export function buildHedge(
  node: HedgeNode,
  ground: GroundRead,
  options?: { bodyOnly?: boolean },
): { plan: HedgePlan; meshes: HedgeMesh[] } {
  const plan = planHedge(node, ground)
  if (!plan.withinBudget) return { plan, meshes: [] }
  const meshes: HedgeMesh[] = []
  const bodyOnly = options?.bodyOnly ?? false
  plan.input.runs.forEach((run, index) => {
    buildRun(plan.input, run, index, meshes, bodyOnly)
  })
  plan.input.runs.forEach((run, index) => {
    buildEdging(plan.input, run, index, ground, meshes)
  })
  return { plan, meshes }
}
