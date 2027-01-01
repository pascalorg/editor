import {
  hash3,
  hashSeed,
  linearColor,
  type Rgb,
  randomStream,
  type TreeEstimate,
  type TreeMesh,
  type TreeParameters,
} from '@pascal-app/core'
import { type FoliagePalette, foliageTone } from '../shared/foliage'
import { branchingFactor } from './branching'
import { treeCircle, treeUnit } from './limb'
import { finishTreeMesh, treeWriter, writeTreeCard, writeTreeTube } from './mesh-writer'
import { PALM_SPRIG } from './palm-tiles'
import { seasonalPalette } from './season'

type PalmCounts = Pick<TreeParameters, 'density' | 'branchDensity'>
type Writer = ReturnType<typeof treeWriter>
type Level = {
  /** Integration steps at which a frond places a cross-section; both levels share the curve. */
  cuts: readonly number[]
  trunk: { sides: number; ringed: boolean }
  shaft: { sides: number; rows: number }
}

const STEPS = 14
const LEAF_SCARS = 17
const NEAR: Level = {
  cuts: [2, 4, 6, 8, 10, 12, 14],
  trunk: { sides: 8, ringed: true },
  shaft: { sides: 6, rows: 2 },
}
const FAR: Level = {
  cuts: [1, 5, 9, 14],
  trunk: { sides: 5, ringed: false },
  shaft: { sides: 4, rows: 1 },
}
const FAR_TRUNK_ROWS = 4
/** Petiole gutter (two faces) and the keel that gives the rachis a side view. */
const NEAR_STALK_CARDS = 2 + 3
const TRUNK_BARK = linearColor('#b8a58d')

const clamp01 = (value: number) => Math.max(0, Math.min(1, value))
const add = (p: Rgb, d: Rgb, by: number): Rgb => [
  p[0] + d[0] * by,
  p[1] + d[1] * by,
  p[2] + d[2] * by,
]
const cross = (a: Rgb, b: Rgb): Rgb => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
]

/** Past zero, where only trunk and bud stand, even a sparse palm holds enough fronds to live.
 * A palm has no limbs, so its branch density is a fuller or thinner head of fronds. */
function frondCount({ density, branchDensity }: PalmCounts): number {
  return density > 0 ? Math.max(5, Math.round(30 * density * branchingFactor(branchDensity))) : 0
}

const trunkRows = (level: Level) => (level.trunk.ringed ? 2 * LEAF_SCARS : FAR_TRUNK_ROWS)
const woodTriangles = (level: Level) => 2 * level.trunk.sides * trunkRows(level)
const nearFrondCards = 4 * (NEAR.cuts.length - 1) + NEAR_STALK_CARDS
const farFrondCards = 2 * (FAR.cuts.length - 1)

export function estimatePalm(input: PalmCounts): TreeEstimate {
  const fronds = frondCount(input)
  const leaves = fronds * nearFrondCards + NEAR.shaft.sides * NEAR.shaft.rows
  const farCards = fronds * farFrondCards + FAR.shaft.sides * FAR.shaft.rows
  return {
    triangles: woodTriangles(NEAR) + 2 * leaves,
    farTriangles: woodTriangles(FAR) + 2 * farCards,
    woodTriangles: woodTriangles(NEAR),
    leaves,
  }
}

type Stem = { crown: Rgb; foot: number; neck: number; heading: Rgb; lean: number; seed: number }

function palmStem(input: TreeParameters): Stem {
  const random = randomStream(hashSeed(input.seed, 0, 16, 41))
  const [dx, dz] = treeCircle(hash3(input.seed, 82, 1, 2))
  const h = input.heightM
  const lean = (0.012 + 0.04 * random()) * h
  const foot = 0.0165 * h * (0.9 + 0.2 * random()) * input.trunkThickness
  return {
    crown: [dx * lean, 0.77 * h, dz * lean],
    foot,
    neck: foot * 0.56,
    heading: [dx, 0, dz],
    lean,
    seed: input.seed,
  }
}

// A leaning palm straightens as it climbs, so the sweep is all in its lower half.
const stemAt = ({ crown, heading, lean }: Stem, t: number): Rgb => {
  const sweep = lean * t * (2 - t)
  return [heading[0] * sweep, crown[1] * t, heading[2] * sweep]
}

/** Every fallen frond leaves a raised scar: the trunk widens to it, then steps back in. */
function writeTrunk(out: Writer, stem: Stem, level: Level) {
  const { sides, ringed } = level.trunk
  const rows = trunkRows(level)
  writeTreeTube(out, rows, sides, (row) => {
    const scar = Math.floor(row / 2)
    const grain = ringed ? scar + (row % 2 === 0 ? 0 : 0.9) : row
    const t = ringed ? grain / LEAF_SCARS : row / rows
    const bole = Math.max(0, 1 - t * 5)
    const taper = stem.neck + (stem.foot - stem.neck) * (1 - t) * (1 - 0.3 * t)
    const lip = ringed ? (row % 2 === 0 ? 0.955 : 1.04) : 1
    const weather = 0.9 + 0.2 * hash3(stem.seed, scar, 5, 9)
    const shade = (ringed && row % 2 === 0 ? 0.6 : 1) * weather * (0.78 + 0.22 * clamp01(t * 6))
    return {
      center: stemAt(stem, t),
      radius: taper * lip * (1 + 0.55 * bole * bole),
      rise: ringed ? (row % 2 === 0 ? 0.3 : -0.22) : 0,
      color: [TRUNK_BARK[0] * shade, TRUNK_BARK[1] * shade, TRUNK_BARK[2] * shade],
      grain,
    }
  })
}

function writeCrownshaft(out: Writer, stem: Stem, level: Level, tone: Rgb, height: number) {
  const { sides, rows } = level.shaft
  const ring = (row: number, side: number) => {
    const t = row / rows
    const [x, z] = treeCircle(side / sides)
    // Tight sheaths swell over the newest leaf base, then close around the bud.
    const radius = stem.neck * (1.12 + 0.9 * t * (1 - t) - 0.5 * t)
    const point: Rgb = [
      stem.crown[0] + x * radius,
      stem.crown[1] + (t - 0.04) * height,
      stem.crown[2] + z * radius,
    ]
    return { point, normal: treeUnit(x, 0.15, z), color: scale(tone, 0.72 + 0.28 * t) }
  }
  for (let row = 0; row < rows; row++)
    for (let side = 0; side < sides; side++)
      writeTreeCard(out, PALM_SPRIG.sheath, [
        ring(row, side + 1),
        ring(row, side),
        ring(row + 1, side),
        ring(row + 1, side + 1),
      ])
}

const scale = (tone: Rgb, by: number): Rgb => [tone[0] * by, tone[1] * by, tone[2] * by]

type Frond = {
  points: Rgb[]
  along: Rgb[]
  side: Rgb[]
  face: Rgb[]
  leaflet: number
  /** 0 the spear still rising, 1 the oldest leaf before it drops. */
  age: number
  sag: number
  tone: Rgb
  tip: Rgb
  strip: number
}

function growFrond(
  stem: Stem,
  input: TreeParameters,
  palette: FoliagePalette,
  index: number,
  count: number,
): Frond {
  const seed = hashSeed(input.seed, 0, index, 59)
  const random = randomStream(seed)
  const spear = index === 0
  const age = spear ? 0 : clamp01((index - 0.2 + 0.4 * random()) / (count - 1))
  const young = 1 - age
  const [dx, dz] = treeCircle(
    hash3(input.seed, 83, 1, 2) + index * 0.381966 + (random() - 0.5) * 0.05,
  )
  const lift = spear ? 9 : 3.6 * young * young * young + 1.25 * young - 0.1 + 0.3 * random()
  const droop = spear ? 0.6 : 1.2 + 0.95 * young + 0.6 * random()
  const reach = (input.spreadM / 2) * (0.93 + 0.4 * (1 - (2 * age - 1) * (2 * age - 1)))
  const length = reach * (0.94 + 0.12 * random()) * (spear ? 0.86 : 1)
  const drift = (random() - 0.5) * 0.36
  const roll = (random() - 0.5) * 0.5
  const step = length / STEPS
  const root = stem.neck * (0.85 - 0.5 * young)
  let point: Rgb = [
    stem.crown[0] + dx * root,
    stem.crown[1] + stem.neck * (1.2 + 3.4 * young),
    stem.crown[2] + dz * root,
  ]
  const frond: Omit<Frond, 'leaflet' | 'age' | 'sag' | 'tone' | 'tip' | 'strip'> = {
    points: [],
    along: [],
    side: [],
    face: [],
  }
  for (let i = 0; i <= STEPS; i++) {
    const t = i / STEPS
    const rise = lift - droop * t * (0.35 + 0.65 * t) * (1 + 0.9 * t)
    const [rx, ry, rz] = treeUnit(dx - dz * drift * t, rise, dz + dx * drift * t)
    const run = Math.sqrt(rx * rx + rz * rz)
    const [ox, oz] = run > 1e-6 ? [rx / run, rz / run] : [dx, dz]
    const flat: Rgb = [-oz, 0, ox]
    const up: Rgb = [-ox * ry, run, -oz * ry]
    const turn = roll * t
    const side = treeUnit(flat[0] + up[0] * turn, flat[1] + up[1] * turn, flat[2] + up[2] * turn)
    const along: Rgb = [rx, ry, rz]
    frond.points.push(point)
    frond.along.push(along)
    frond.side.push(side)
    frond.face.push(cross(side, along))
    point = add(point, along, step)
  }
  const bright = 0.42 + 0.2 * young + 0.16 * random()
  const tone = foliageTone(palette, bright, 0.98)
  // The last leaves before the drop lose their green from the tip inward.
  const straw = clamp01((age - 0.84) / 0.16) * (0.35 + 0.65 * random())
  return {
    ...frond,
    leaflet: length * (spear ? 0.12 : 0.25) * (0.9 + 0.2 * random()) * input.leafScale,
    age,
    sag: 0.1 + 0.34 * age + 0.1 * random(),
    tone: [tone[0] * (1 + 0.3 * straw), tone[1], tone[2] * (0.86 - 0.2 * straw)],
    tip: [tone[0] * (1.18 + 0.95 * straw), tone[1] * 1.06, tone[2] * (0.8 - 0.25 * straw)],
    strip: Math.floor(random() * 4),
  }
}

/** Leaflets are long over the middle of the blade and close toward the tip, like a feather. */
function bladeSection(frond: Frond, step: number, hand: 1 | -1) {
  const t = step / STEPS
  const u = clamp01((t - 0.07) / 0.93)
  const reach = frond.leaflet * (0.5 + 2.1 * u * (1 - u) - 0.06 * u)
  const root = frond.points[step] as Rgb
  const along = frond.along[step] as Rgb
  const side = scale(frond.side[step] as Rgb, hand)
  const face = frond.face[step] as Rgb
  // Leaflets fold up from the rachis in a V; past the middle their own weight bends them.
  const sweep = 0.3 + 0.62 * u * u
  const spread = 1 - 0.68 * u * u * u
  const inner: Rgb = add(
    add(add(root, along, sweep * reach * 0.42), side, spread * reach * 0.47),
    face,
    0.2 * reach,
  )
  const outer = add(
    add(add(root, along, sweep * reach), side, spread * reach * 0.9),
    face,
    0.17 * reach,
  )
  outer[1] -= frond.sag * reach
  const leaf = (from: Rgb, to: Rgb) => {
    const [x, y, z] = cross([to[0] - from[0], to[1] - from[1], to[2] - from[2]], along)
    return treeUnit(x * hand, y * hand, z * hand)
  }
  const near = leaf(root, inner)
  const far = leaf(inner, outer)
  const lit = (a: Rgb, b: Rgb): Rgb => treeUnit(a[0] + b[0], a[1] + b[1] + 0.25, a[2] + b[2])
  // The bases of the blades sit in the shade of the crown above them.
  const shade = 0.6 + 0.4 * clamp01(t * 2.6)
  const fade = u * u
  const mixed: Rgb = [
    frond.tone[0] + (frond.tip[0] - frond.tone[0]) * fade,
    frond.tone[1] + (frond.tip[1] - frond.tone[1]) * fade,
    frond.tone[2] + (frond.tip[2] - frond.tone[2]) * fade,
  ]
  return {
    root: { point: root, normal: lit(face, near), color: scale(mixed, shade * 0.92) },
    inner: { point: inner, normal: lit(near, far), color: scale(mixed, shade) },
    outer: { point: outer, normal: lit(far, far), color: scale(frond.tip, shade * 1.04) },
  }
}

function writeBlade(out: Writer, frond: Frond, level: Level) {
  const fine = level === NEAR
  for (const hand of [1, -1] as const) {
    let from = bladeSection(frond, level.cuts[0] as number, hand)
    for (let i = 1; i < level.cuts.length; i++) {
      const to = bladeSection(frond, level.cuts[i] as number, hand)
      const tile = (frond.strip + i) % 4
      if (fine) {
        writeTreeCard(out, PALM_SPRIG.inner + tile, [from.root, to.root, to.inner, from.inner])
        writeTreeCard(out, PALM_SPRIG.outer + tile, [from.inner, to.inner, to.outer, from.outer])
      } else writeTreeCard(out, PALM_SPRIG.whole + tile, [from.root, to.root, to.outer, from.outer])
      from = to
    }
  }
}

function writeStalk(out: Writer, frond: Frond, thickness: number) {
  const color: Rgb = [frond.tone[0] * 1.35, frond.tone[1] * 1.08, frond.tone[2] * 0.8]
  const at = (step: number, across: number, down: number, normal: Rgb, shade: number) => ({
    point: add(
      add(frond.points[step] as Rgb, frond.side[step] as Rgb, across),
      frond.face[step] as Rgb,
      down,
    ),
    normal,
    color: scale(color, shade),
  })
  const first = NEAR.cuts[0] as number
  for (const hand of [1, -1] as const) {
    const lean = (step: number): Rgb => {
      const [s, f] = [frond.side[step] as Rgb, frond.face[step] as Rgb]
      return treeUnit(s[0] * hand - f[0], s[1] * hand - f[1], s[2] * hand - f[2])
    }
    writeTreeCard(out, PALM_SPRIG.sheath, [
      at(0, 0, -thickness * 1.3, lean(0), 0.62),
      at(first, 0, -thickness * 0.6, lean(first), 0.8),
      at(first, hand * thickness * 0.55, 0, lean(first), 0.92),
      at(0, hand * thickness * 1.5, 0, lean(0), 0.75),
    ])
  }
  for (let i = 0; i < NEAR_STALK_CARDS - 2; i++) {
    const [a, b] = [NEAR.cuts[i] as number, NEAR.cuts[i + 1] as number]
    const deep = (step: number) => thickness * 0.62 * (1 - step / (STEPS - 5))
    const normal = (step: number) => {
      const [s, f] = [frond.side[step] as Rgb, frond.face[step] as Rgb]
      return treeUnit(s[0] - 0.5 * f[0], s[1] - 0.5 * f[1], s[2] - 0.5 * f[2])
    }
    writeTreeCard(out, PALM_SPRIG.sheath, [
      at(a, 0, -deep(a), normal(a), 0.8),
      at(b, 0, -deep(b), normal(b), 0.85),
      at(b, 0, 0, normal(b), 0.95),
      at(a, 0, 0, normal(a), 0.9),
    ])
  }
}

/** The crown meets the requested diameter and height exactly, whatever the seed grew. */
function fitPalm(mesh: TreeMesh, horizontal: number, vertical: number): TreeMesh {
  for (let i = 0; i < mesh.position.length; i += 3) {
    mesh.position[i] = (mesh.position[i] as number) * horizontal
    mesh.position[i + 1] = (mesh.position[i + 1] as number) * vertical
    mesh.position[i + 2] = (mesh.position[i + 2] as number) * horizontal
    const normal = treeUnit(
      (mesh.normal[i] as number) / horizontal,
      (mesh.normal[i + 1] as number) / vertical,
      (mesh.normal[i + 2] as number) / horizontal,
    )
    mesh.normal.set(normal, i)
  }
  return mesh
}

function extent({ position }: TreeMesh) {
  let radius = 0
  let top = 0
  for (let i = 0; i < position.length; i += 3) {
    const [x, z] = [position[i] as number, position[i + 2] as number]
    radius = Math.max(radius, x * x + z * z)
    top = Math.max(top, position[i + 1] as number)
  }
  return { radius: Math.sqrt(radius), top }
}

export function buildPalm(input: TreeParameters) {
  const estimate = estimatePalm(input)
  const near = treeWriter(estimate.triangles, estimate.leaves, 4)
  const farCards = (estimate.farTriangles - woodTriangles(FAR)) / 2
  const far = treeWriter(estimate.farTriangles, farCards, 4)
  const stem = palmStem(input)
  writeTrunk(near, stem, NEAR)
  writeTrunk(far, stem, FAR)
  const sheath = foliageTone(seasonalPalette(input, input.seed), 0.52, 0.95)
  const shaft: Rgb = [sheath[0] * 1.12, sheath[1], sheath[2] * 0.72]
  writeCrownshaft(near, stem, NEAR, shaft, stem.neck * 5)
  writeCrownshaft(far, stem, FAR, shaft, stem.neck * 5)
  const count = frondCount(input)
  for (let i = 0; i < count; i++) {
    const palette = seasonalPalette(input, hashSeed(input.seed, 0, i, 61))
    const frond = growFrond(stem, input, palette, i, count)
    writeStalk(near, frond, stem.neck * 0.34)
    writeBlade(near, frond, NEAR)
    writeBlade(far, frond, FAR)
  }
  const grown = finishTreeMesh(near)
  const { radius, top } = extent(grown)
  // A bare trunk has no crown to fit to the spread.
  const horizontal = count > 0 ? input.spreadM / (2 * radius) : 1
  const vertical = input.heightM / top
  return {
    near: fitPalm(grown, horizontal, vertical),
    far: fitPalm(finishTreeMesh(far), horizontal, vertical),
    estimate,
  }
}
