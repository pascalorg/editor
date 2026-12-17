import {
  type PlantingNode,
  type PlantingPlacement,
  type PlantingSpecies,
  type Rgb,
  randomStream,
  valueNoise3,
} from '@pascal-app/core'
import { linearColor } from '../shared/foliage'
import { FLOWER_GAIN, LEAF_GAIN, SOLID_UV, SPRITES, type Sprite } from './plant-sprites'
import {
  CLUMP_TRIANGLES,
  cross,
  DOME_TRIANGLES,
  offset,
  type PlantWriter,
  shade,
  vertex,
  writeCard,
  writeClump,
  writeDome,
  writeStalk,
} from './plant-writer'
import { shell, unit } from './planting-bodies'

type Season = PlantingNode['season']
type Weather = PlantingNode['weather']

const CORE_SIDES = 9
const CORE_ROWS = 4
const CORE_TRIANGLES = (CORE_ROWS - 1) * CORE_SIDES * 2 + CORE_SIDES
const BLADE_ROWS = 5
const GOLDEN = Math.PI * (3 - Math.sqrt(5))
const UP: Rgb = [0, 1, 0]

/** What a plant is made of at full detail. Counts only, so a budget can be shared before writing. */
export type PlantParts = {
  sprigs: number
  /** Small upright shoots: the pile of a groundcover, the leaves on a flower stalk. */
  tips: number
  stems: number
  blades: number
  blooms: number
  /** Round flower heads, each a ball with loose florets around it. */
  heads: number
  /** Pillows of snow lying on the plant. */
  clumps: number
  fixed: number
}

/** A carpet raised past half its width has flanks like a shrub's, and is clothed like one. */
const isMat = (plant: PlantingSpecies) =>
  plant.habit === 'carpet' && plant.height <= plant.spread * 0.5

const isSmall = (plant: PlantingSpecies) => plant.layer === 'edge' || plant.height < 0.35
const roundHeads = (plant: PlantingSpecies) =>
  plant.habit !== 'ball' && !isMat(plant) && !isSmall(plant)

const shootLength = (plant: PlantingSpecies) =>
  Math.min(0.18, 0.04 + plant.height * 0.4 + plant.spread * 0.04)

const sprigLength = (plant: PlantingSpecies, scale: number) => {
  const reach = Math.min(plant.spread, plant.height * 1.4) * scale
  if (plant.habit === 'ball') return Math.min(0.17, Math.max(0.05, reach * 0.2))
  if (isMat(plant)) return Math.min(0.24, plant.spread * scale * 0.36)
  return Math.min(0.34, Math.max(0.07, reach * 0.33))
}

/** A leafy mound drops its leaves, unless it is the bed's evergreen backdrop. */
const isDeciduous = (plant: PlantingSpecies) =>
  plant.habit === 'mound' && (plant.layer !== 'back' || plant.flowerColor !== undefined)

/** How water and snow press each habit down and out: height, then spread. */
const PRESSED = {
  none: undefined,
  rain: { mound: [0.97, 1.02], ball: [1, 1], spike: [0.95, 1.04], tuft: [0.86, 1.1] },
  snow: { mound: [0.94, 1.03], ball: [0.98, 1], spike: [0.88, 1.06], tuft: [0.66, 1.2] },
} as const

/** How high and wide a plant stands today; its place in the bed is the mature one. */
function standing(plant: PlantingSpecies, season: Season, weather: Weather): PlantingSpecies {
  const grown = inSeason(plant, season)
  // A carpet has nowhere lower to go.
  if (plant.habit === 'carpet') return grown
  const [height, spread] = PRESSED[weather]?.[plant.habit] ?? [1, 1]
  return { ...grown, height: grown.height * height, spread: grown.spread * spread }
}

function inSeason(plant: PlantingSpecies, season: Season): PlantingSpecies {
  const mat = isMat(plant)
  const [height, spread] = {
    spring: {
      mound: isDeciduous(plant) ? [0.84, 0.9] : [1, 1],
      ball: [1, 1],
      spike: [0.6, 0.85],
      tuft: [0.48, 0.75],
      carpet: [1, 1],
    },
    summer: { mound: [1, 1], ball: [1, 1], spike: [1, 1], tuft: [1, 1], carpet: [1, 1] },
    autumn: { mound: [1, 1], ball: [1, 1], spike: [0.96, 1], tuft: [1, 1], carpet: [1, 1] },
    winter: {
      mound: isDeciduous(plant) ? [0.94, 0.94] : [0.97, 0.97],
      ball: [0.98, 0.98],
      spike: [0.88, 0.95],
      tuft: [0.86, 1.1],
      // A raised carpet is clothed like a shrub and must not cross back into a mat.
      carpet: mat ? [0.72, 0.96] : [1, 1],
    },
  }[season][plant.habit] as [number, number]
  return { ...plant, height: plant.height * height, spread: plant.spread * spread }
}

/** Counts against summer's, in the order sprigs, tips, stems, blades, blooms, heads. */
function seasonalParts(plant: PlantingSpecies, season: Season, parts: PlantParts): PlantParts {
  if (season === 'summer') return parts
  const { habit } = plant
  const scaled = (by: Partial<PlantParts>): PlantParts => {
    const of = (key: keyof PlantParts) => Math.round(parts[key] * (by[key] ?? 1))
    return {
      sprigs: of('sprigs'),
      tips: of('tips'),
      stems: of('stems'),
      blades: of('blades'),
      blooms: of('blooms'),
      heads: of('heads'),
      clumps: 0,
      fixed: of('fixed'),
    }
  }
  if (habit === 'tuft')
    return season === 'spring'
      ? scaled({ stems: 0, blades: 0.85 })
      : season === 'winter'
        ? scaled({ stems: 0.7, blades: 0.75 })
        : parts
  if (habit === 'spike')
    return season === 'spring'
      ? scaled({ stems: 0.6, tips: 0.6 })
      : season === 'winter'
        ? scaled({ sprigs: 0.6, stems: 0.75, tips: 0.35 })
        : scaled({ sprigs: 0.85, tips: 0.7 })
  if (isMat(plant))
    return season === 'spring'
      ? parts
      : season === 'winter'
        ? scaled({ tips: 0.5, blooms: 0 })
        : scaled({ tips: 0.9, blooms: 0 })
  if (!isDeciduous(plant))
    return scaled({
      blooms: season === 'spring' ? 1 : season === 'autumn' ? 0.3 : 0,
      heads: season === 'spring' ? 1 : 0,
    })
  const limbs = Math.round(Math.min(34, Math.max(9, plant.spread * 34)))
  if (season === 'winter')
    return {
      ...scaled({ sprigs: 0, blooms: 0, fixed: 0 }),
      stems: limbs,
      heads: Math.min(limbs, Math.round(parts.heads * 0.3)),
    }
  return season === 'spring'
    ? { ...scaled({ sprigs: 0.8, blooms: 0.6, heads: 0.3 }), stems: Math.round(limbs * 0.4) }
    : scaled({ sprigs: 0.85, blooms: 0, heads: 0.85 })
}

export function plantParts(
  mature: PlantingSpecies,
  placement: PlantingPlacement,
  season: Season = 'summer',
  weather: Weather = 'none',
): PlantParts {
  const plant = standing(mature, season, weather)
  const parts = seasonalParts(plant, season, summerParts(plant, placement))
  return weather === 'snow' ? { ...parts, clumps: clumpCount(plant, placement, parts) } : parts
}

const isBare = (plant: PlantingSpecies, parts: PlantParts) =>
  (plant.habit === 'mound' || plant.habit === 'ball') && parts.sprigs === 0

function clumpCount(plant: PlantingSpecies, placement: PlantingPlacement, parts: PlantParts) {
  const spread = plant.spread * placement.scale
  const between = (low: number, value: number, high: number) =>
    Math.round(Math.min(high, Math.max(low, value)))
  if (isMat(plant)) return between(8, spread ** 2 * 70, 80)
  if (plant.habit === 'tuft') return between(4, spread * 10, 10)
  if (plant.habit === 'spike') return between(10, spread * 44, 34)
  if (isBare(plant, parts)) return parts.stems
  return between(18, spread * (spread + plant.height) * 44, 160)
}

function summerParts(plant: PlantingSpecies, placement: PlantingPlacement): PlantParts {
  const spread = plant.spread * placement.scale
  const height = plant.height * placement.scale
  const clamp = (low: number, value: number, high: number) =>
    Math.round(Math.min(high, Math.max(low, value)))
  const none = { sprigs: 0, tips: 0, stems: 0, blades: 0, blooms: 0, heads: 0, clumps: 0, fixed: 0 }
  const flowers = plant.flowerColor ? 1 : 0
  if (plant.habit === 'tuft')
    return {
      ...none,
      sprigs: 12,
      blades: clamp(60, spread * 190, 190),
      stems: flowers * clamp(5, spread * 14, 14),
    }
  if (isMat(plant))
    return {
      ...none,
      sprigs: clamp(8, (1.7 * spread ** 2) / sprigLength(plant, placement.scale) ** 2, 90),
      tips: clamp(
        40,
        (4 * Math.PI * spread * (spread / 4 + height)) / shootLength(plant) ** 2,
        900,
      ),
      blooms: flowers * clamp(6, spread ** 2 * 37, 70),
      fixed: CORE_TRIANGLES,
    }
  if (plant.habit === 'spike')
    return {
      ...none,
      sprigs: clamp(30, spread * 104, 80),
      tips: 3 * clamp(9, spread * 38, 30),
      stems: clamp(9, spread * 38, 30),
      fixed: CORE_TRIANGLES,
    }
  const length = sprigLength(plant, placement.scale)
  const surface = Math.PI * spread * (height * 0.8 + spread * 0.25)
  return {
    ...none,
    sprigs: clamp(40, (surface / (length * length)) * (plant.habit === 'ball' ? 3.6 : 5.6), 620),
    ...(roundHeads(plant)
      ? { heads: flowers * clamp(7, spread * 22, 40) }
      : { blooms: flowers * clamp(7, spread * (plant.habit === 'ball' ? 46 : 22), 40) }),
    fixed: CORE_TRIANGLES,
  }
}

const SPRIG_TRIANGLES = 8
const HEAD_FLORETS = 18
const HEAD_TRIANGLES = DOME_TRIANGLES + HEAD_FLORETS * 2
const TIP_TRIANGLES = 4
const STEM_TRIANGLES = 2 * 4 + 2 * 3 * 2
const BLADE_TRIANGLES = (BLADE_ROWS - 2) * 2 + 1

export const plantTriangles = (parts: PlantParts, share: number) =>
  parts.fixed +
  SPRIG_TRIANGLES * Math.floor(parts.sprigs * share) +
  TIP_TRIANGLES * Math.floor(parts.tips * share) +
  STEM_TRIANGLES * Math.floor(parts.stems * share) +
  BLADE_TRIANGLES * Math.floor(parts.blades * share) +
  SPRIG_TRIANGLES * Math.floor(parts.blooms * share) +
  HEAD_TRIANGLES * Math.floor(parts.heads * share) +
  CLUMP_TRIANGLES * Math.floor(parts.clumps * share)

type Plant = {
  out: PlantWriter
  plant: PlantingSpecies
  placement: PlantingPlacement
  random: () => number
  leaf: Rgb
  flower: Rgb | null
  /** Fewer cards grow larger, so a thinned bed stays covered. */
  grow: number
  /** Which relative of its habit this species is, so two spikes in one bed differ. */
  variant: number
  season: Season
  weather: Weather
}

const mix = (a: Rgb, b: Rgb, t: number): Rgb => [
  a[0] + (b[0] - a[0]) * t,
  a[1] + (b[1] - a[1]) * t,
  a[2] + (b[2] - a[2]) * t,
]
/** A flower full of water or snow hangs its head. */
const NOD = { none: 0, rain: 0.45, snow: 0.3 } as const
const BOW = { none: 0, rain: 0.16, snow: 0.26 } as const
const STRAW: Rgb = [1.15, 0.82, 0.38]
const BROWN: Rgb = [0.5, 0.34, 0.2]
const BARK: Rgb = [0.42, 0.31, 0.22]
const FROST: Rgb = [1, 1, 1]

/** The owner's leaf colour as the season turns it. */
function seasonalLeaf(plant: PlantingSpecies, season: Season, leaf: Rgb): Rgb {
  if (season === 'summer') return leaf
  if (season === 'spring') return [leaf[0] * 1.28, leaf[1] * 1.26, leaf[2] * 0.8]
  const autumn = season === 'autumn'
  if (plant.habit === 'tuft') return mix(leaf, STRAW, autumn ? 0.62 : 0.92)
  if (plant.habit === 'spike')
    return autumn ? mix(leaf, shade(STRAW, 0.55), 0.4) : mix(leaf, BROWN, 0.85)
  if (plant.habit === 'carpet') return mix(leaf, BROWN, autumn ? 0.2 : 0.5)
  if (isDeciduous(plant)) return mix(leaf, BROWN, autumn ? 0.5 : 1)
  if (autumn) return mix(leaf, STRAW, 0.05)
  const grey = leaf[0] * 0.2126 + leaf[1] * 0.7152 + leaf[2] * 0.0722
  return shade(mix(leaf, [grey * 1.05, grey, grey * 0.95], 0.35), 0.82)
}

/** A sprite that kept its own colours only takes light, and a little of its neighbours' mood. */
function ownTone({ random, season, placement }: Plant, exposure: number, range = 0): Rgb {
  const value = (0.4 + 0.42 * exposure) * (0.84 + 0.32 * random())
  const mood = (valueNoise3(placement.seed, 8, 2, 5) + random() - 1) * range
  const faded = season === 'winter' ? 0.9 : 1
  return [
    value * (1 + Math.min(0, mood) * 0.5),
    value * (1 - Math.max(0, mood) * 0.9),
    value * (1 - Math.abs(mood) * 0.7) * faded,
  ]
}

/** Small evergreen leaves burn toward burgundy in the cold, never bright orange. */
function bronzeTone(self: Plant, exposure: number): Rgb {
  const own = ownTone(self, exposure)
  return [own[0] * 0.78, own[1] * 0.66, own[2] * 0.8]
}

/** Rime on the outermost growth. */
const rimed = ({ season }: Plant, tone: Rgb, by = 0.1): Rgb =>
  season === 'winter' ? mix(tone, FROST, by) : tone

/** One sprig's own green: mostly value, a little warm or cool, and paler fresh growth outside. */
function leafTone({ leaf, random }: Plant, exposure: number): Rgb {
  const value = (0.68 + 0.56 * exposure) * (0.84 + 0.32 * random())
  const warm = (random() - 0.45) * 0.22
  const fresh = exposure > 0.6 && random() < 0.22 ? 0.16 : 0
  return [
    leaf[0] * value * (1 + warm + fresh * 1.2),
    leaf[1] * value * (1 + fresh * 0.7),
    leaf[2] * value * (1 - warm * 0.6),
  ]
}

/** The unlit interior behind the sprigs, well inside the silhouette. */
function writeCore(
  { out, plant, placement, leaf }: Plant,
  size: number,
  rise = 0.16 + size * 0.84,
) {
  const first = out.sway.length
  const dark = shade(leaf, 0.13)
  const place = (angle: number, t: number) => {
    const { point, normal } = shell(plant, placement, angle, t)
    // Drawn in at the soil, where a crown's lowest sprigs do not hide it.
    const foot = plant.habit === 'ball' ? 1 : Math.min(1, 0.55 + t * 1.5)
    const p: Rgb = [
      placement.x + (point[0] - placement.x) * size * foot,
      placement.y + (point[1] - placement.y) * rise * (t > 0 ? 1 : 0),
      placement.z + (point[2] - placement.z) * size * foot,
    ]
    vertex(out, p, normal, shade(dark, 0.6 + 0.7 * t), SOLID_UV, 0)
  }
  for (let row = 0; row < CORE_ROWS; row++)
    for (let side = 0; side < CORE_SIDES; side++)
      place((side * Math.PI * 2) / CORE_SIDES, (row / CORE_ROWS) * 0.96)
  place(0, 0.97)
  for (let row = 0; row + 1 < CORE_ROWS; row++)
    for (let side = 0; side < CORE_SIDES; side++) {
      const a = first + row * CORE_SIDES + side
      const b = first + row * CORE_SIDES + ((side + 1) % CORE_SIDES)
      out.index.push(a, a + CORE_SIDES, b + CORE_SIDES, a, b + CORE_SIDES, b)
    }
  const last = first + (CORE_ROWS - 1) * CORE_SIDES
  for (let side = 0; side < CORE_SIDES; side++)
    out.index.push(last + side, last + CORE_SIDES, last + ((side + 1) % CORE_SIDES))
}

/** Up the crown's surface, turned about its normal, then leaned out of it. */
function growth(normal: Rgb, turn: number, lean: number, random: () => number): Rgb {
  const steep = 1 - normal[1] * normal[1]
  let up: Rgb
  if (steep < 0.06) {
    const angle = random() * Math.PI * 2
    up = [Math.cos(angle), 0, Math.sin(angle)]
  } else up = [-normal[0] * normal[1], steep, -normal[2] * normal[1]]
  up = unit(...up)
  const side = cross(normal, up)
  const [c, s] = [Math.cos(turn), Math.sin(turn)]
  return unit(
    (up[0] * c + side[0] * s) * (1 - lean) + normal[0] * lean,
    (up[1] * c + side[1] * s) * (1 - lean) + normal[1] * lean,
    (up[2] * c + side[2] * s) * (1 - lean) + normal[2] * lean,
  )
}

/** A shrub grows in billows; the bare envelope reads as clipped topiary. */
function crown(plant: PlantingSpecies, placement: PlantingPlacement, angle: number, t: number) {
  const at = shell(plant, placement, angle, t)
  if (plant.habit !== 'mound') return at
  const [dx, dz] = [Math.cos(angle), Math.sin(angle)]
  const broad = valueNoise3(placement.seed + 5, dx * 2.1 + 9, t * 3.4, dz * 2.1 + 9)
  const fine = valueNoise3(placement.seed + 11, dx * 4.6 + 9, t * 7, dz * 4.6 + 9)
  const billow = 0.2 * broad + 0.1 * fine
  const r = Math.hypot(at.point[0] - placement.x, at.point[2] - placement.z)
  // Fullest around the middle: narrow at the stems, broad-shouldered below the top.
  const out = (0.8 + 0.62 * t - 0.1 * t * t) * (1 + billow * (1 - 0.4 * t))
  const point: Rgb = [
    placement.x + dx * r * out,
    at.point[1] + plant.height * placement.scale * billow * 0.35 * t,
    placement.z + dz * r * out,
  ]
  // Undersides of a billow turn down and tops turn up, so light models each clump.
  const slope = valueNoise3(placement.seed + 5, dx * 2.1 + 9, t * 3.4 + 0.35, dz * 2.1 + 9) - broad
  return {
    point,
    normal: unit(at.normal[0], at.normal[1] - slope * 0.7, at.normal[2]),
  }
}

function shrub(self: Plant, count: number) {
  const { out, plant, placement, random } = self
  const ball = plant.habit === 'ball'
  const broad = !ball && plant.layer !== 'back'
  const deciduous = isDeciduous(plant)
  const { season } = self
  // Young leaves are too few to hide much of an interior.
  writeCore(self, ball ? 0.86 : deciduous && season === 'spring' ? 0.5 : 0.76)
  // How much of the crown is this season's own growth.
  const turned =
    season === 'spring'
      ? deciduous
        ? 0.8
        : 0.2
      : deciduous && season === 'autumn'
        ? 1
        : ball
          ? season === 'winter'
            ? 0.24
            : season === 'autumn'
              ? 0.1
              : 0
          : 0
  const growing = season === 'spring' ? SPRITES.springSprig : SPRITES.autumnSprig
  const length = sprigLength(plant, placement.scale) * self.grow
  const sprites: readonly Sprite[] = ball
    ? [SPRITES.boxwood]
    : plant.layer === 'back'
      ? [SPRITES.shrubB, SPRITES.shrubA, SPRITES.shrubB]
      : [SPRITES.perennial]
  const start = random() * Math.PI * 2
  for (let i = 0; i < count; i++) {
    // An even spiral over the crown: no bald patch, however few sprigs the budget leaves.
    const t = Math.min(0.985, 0.03 + 0.955 * Math.sqrt((i + random()) / count) ** 1.6)
    const { point, normal } = crown(plant, placement, start + i * GOLDEN + random() * 0.5, t)
    const inner = i % 5 < 2
    const size = length * (0.74 + 0.5 * random()) * (inner ? 1.12 : 1)
    const axis = growth(
      normal,
      (random() - 0.5) * 2,
      (inner ? 0.12 : broad ? 0.36 : 0.26) + (ball ? 0.16 : 0.34) * random(),
      random,
    )
    const exposure = (inner ? 0.1 : 0.45) + 0.5 * t * (0.7 + 0.3 * random())
    // Broad leaves lie in tiers, so the lower ones sit in the shade of those above.
    const seasonal = turned > 0 && random() < turned
    const kept = seasonal && season !== 'spring'
    const tone = shade(
      kept
        ? ball
          ? bronzeTone(self, exposure)
          : ownTone(self, exposure, 0.75)
        : leafTone(self, exposure),
      broad ? (inner ? 0.42 : (seasonal ? 0.66 : 0.5) + 0.22 * t) : 1,
    )
    const root = offset(
      offset(point, normal, -size * (inner ? 0.3 : ball ? 0.22 : 0.06)),
      axis,
      -size * 0.42,
    )
    root[1] = Math.max(placement.y + 0.005, root[1])
    const sway = 0.018 * (point[1] - placement.y) * (ball ? 0.3 : 1)
    writeCard(out, {
      sprite: seasonal
        ? ball && kept
          ? SPRITES.bronzeSprig
          : growing
        : (sprites[Math.floor(random() * sprites.length)] as Sprite),
      root,
      axis,
      facing: normal,
      massNormal: unit(normal[0], normal[1] + 0.45, normal[2]),
      mass: broad ? 0.35 : 0.55,
      length: size,
      droop: (broad ? 0.22 : 0.1) + 0.2 * random(),
      cup: 0.05 + 0.07 * random(),
      foot: shade(tone, 0.42),
      tip: rimed(self, tone, 0.06),
      swayFoot: sway * 0.5,
      swayTip: sway + size * 0.05,
      mirror: random() < 0.5,
    })
  }
}

/** Where a leafless shrub's branches end, and so where its old flower heads still hang. */
function limb({ plant, placement }: Plant, i: number, count: number) {
  const t = 0.34 + 0.6 * Math.sqrt((i + 0.5) / count)
  return crown(plant, placement, (placement.seed % 7) + i * GOLDEN, t)
}

/** The branches themselves: a stalk from the base, then a fan of twigs crossed on itself. */
function limbs(self: Plant, count: number) {
  const { out, placement, random, season } = self
  for (let i = 0; i < count; i++) {
    const { point } = limb(self, i, count)
    const foot: Rgb = [
      placement.x + (point[0] - placement.x) * 0.12,
      placement.y,
      placement.z + (point[2] - placement.z) * 0.12,
    ]
    const at = (t: number): Rgb => [
      // Branches leave the ground steeply and arch outward.
      foot[0] + (point[0] - foot[0]) * t ** 1.5,
      foot[1] + (point[1] - foot[1]) * t,
      foot[2] + (point[2] - foot[2]) * t ** 1.5,
    ]
    const fork = at(0.36 + 0.12 * random())
    const reach: Rgb = [point[0] - fork[0], point[1] - fork[1], point[2] - fork[2]]
    const length = Math.hypot(...reach) * (0.95 + 0.2 * random())
    const tone = shade(BARK, 0.8 + 0.4 * random())
    const sway = 0.02 * (fork[1] - placement.y)
    writeStalk(
      out,
      [foot, at(0.2), fork],
      Math.min(0.006, 0.002 + length * 0.007),
      shade(tone, 0.6),
      tone,
      sway,
    )
    const axis = unit(...reach)
    const turn = random() * Math.PI
    const side = unit(...cross(axis, Math.abs(axis[1]) < 0.9 ? UP : [1, 0, 0]))
    const other = cross(side, axis)
    const bark = shade([1, 0.9, 0.82], 0.34 + 0.2 * random())
    for (const quarter of [0, Math.PI / 2]) {
      const [c, s] = [Math.cos(turn + quarter), Math.sin(turn + quarter)]
      writeCard(out, {
        sprite: season === 'spring' ? SPRITES.budTwig : SPRITES.bareTwig,
        root: offset(fork, axis, -length * 0.04),
        axis,
        facing: unit(
          side[0] * c + other[0] * s,
          side[1] * c + other[1] * s,
          side[2] * c + other[2] * s,
        ),
        massNormal: unit(axis[0], axis[1] + 0.6, axis[2]),
        length,
        droop: 0.06,
        foot: shade(bark, 0.7),
        tip: rimed(self, bark, 0.15),
        swayFoot: sway,
        swayTip: sway + length * 0.04,
        mirror: random() < 0.5,
        rows: 2,
        columns: 1,
      })
    }
  }
}

/** Flower heads held just clear of the leaves, mostly where the light is. */
function blooms(self: Plant, count: number) {
  const { out, plant, placement, random } = self
  const flower = self.flower as Rgb
  const carpet = isMat(plant)
  const small = carpet || isSmall(plant)
  const sprite = plant.habit === 'ball' ? SPRITES.daisy : SPRITES.fivePetal
  const reach = plant.spread * placement.scale
  const size =
    self.grow *
    (plant.habit === 'ball'
      ? Math.min(0.085, reach * 0.16)
      : carpet
        ? Math.min(0.11, reach * 0.2)
        : Math.min(0.16, reach * 0.34))
  const nod = carpet ? 0 : NOD[self.weather]
  const start = random() * Math.PI * 2
  for (let i = 0; i < count; i++) {
    const t = carpet
      ? Math.max(0, 1 - (0.88 * (i + random())) / count) ** 0.25
      : 0.4 + 0.58 * Math.sqrt((i + random()) / count)
    const { point, normal } = crown(plant, placement, start + i * GOLDEN + random() * 0.6, t)
    const facing = unit(
      normal[0] + (random() - 0.5) * 0.5,
      normal[1] + (carpet ? 1 : 0.35) - nod,
      normal[2] + (random() - 0.5) * 0.5,
    )
    const length = size * (0.72 + 0.45 * random())
    const axis = growth(facing, random() * Math.PI * 2, 0, random)
    const centre = offset(point, carpet ? UP : normal, length * (small ? 0.22 : 0.3))
    const value = 0.84 + 0.22 * random()
    const tone: Rgb = [
      flower[0] * value,
      flower[1] * value * (0.96 + 0.08 * random()),
      flower[2] * value,
    ]
    writeCard(out, {
      sprite,
      root: offset(centre, axis, -length / 2),
      axis,
      facing,
      massNormal: facing,
      mass: 0.35,
      length,
      cup: 0.05,
      foot: shade(tone, 0.7),
      tip: tone,
      swayFoot: 0.022 * (point[1] - placement.y),
      swayTip: 0.026 * (point[1] - placement.y),
      mirror: random() < 0.5,
    })
  }
}

/** Hydrangea heads: full balls of florets nested in the leaves, no two quite the same age. */
function roundBlooms(self: Plant, count: number, branches: number) {
  const { out, plant, placement, random, season } = self
  const dried = season === 'autumn' || season === 'winter'
  const flower = self.flower as Rgb
  const reach = plant.spread * placement.scale
  const size =
    self.grow *
    Math.min(0.1, Math.max(0.03, reach * 0.135)) *
    // Still opening in spring, shrunken by winter.
    { spring: 0.6, summer: 1, autumn: 0.9, winter: 0.62 }[season]
  const start = random() * Math.PI * 2
  for (let i = 0; i < count; i++) {
    const t = 0.3 + 0.66 * Math.sqrt((i + 0.2 + 0.6 * random()) / count)
    const held = season === 'winter' && branches > 0
    const { point, normal } = held
      ? limb(self, Math.floor(((i + random()) * branches) / count), branches)
      : crown(plant, placement, start + i * GOLDEN + random() * 0.3, t)
    const facing = unit(
      normal[0] + (random() - 0.5) * 0.3,
      normal[1] + 0.4 - NOD[self.weather],
      normal[2] + (random() - 0.5) * 0.3,
    )
    const radius = size * (0.68 + 0.62 * random())
    // On a bare shrub the head sits down among the twig tips that carry it.
    const centre: Rgb = held
      ? [
          placement.x + (point[0] - placement.x) * 0.86,
          placement.y + (point[1] - placement.y) * 0.9,
          placement.z + (point[2] - placement.z) * 0.86,
        ]
      : offset(point, normal, radius * 0.12)
    centre[1] -= radius * NOD[self.weather]
    const value = 0.86 + 0.16 * random()
    // The youngest heads are still a little green.
    const young = random() < 0.25 ? 0.08 : 0.02
    const fresh: Rgb = [
      flower[0] * value * (1 - young),
      flower[1] * value,
      flower[2] * value * (1 - young * 1.5),
    ]
    const petals = Math.max(...flower, 0.01)
    const tone = dried
      ? // A dried head keeps a memory of the colour it was.
        mix(
          ownTone(self, 0.8),
          shade(flower, (0.62 * value) / petals),
          season === 'autumn' ? 0.4 : 0.15,
        )
      : season === 'spring'
        ? mix(fresh, shade(self.leaf, 0.9), 0.55)
        : fresh
    const sway = 0.022 * (point[1] - placement.y)
    writeDome(out, {
      sprite: dried ? SPRITES.driedHead : SPRITES.cluster,
      centre,
      facing,
      radius: dried ? radius * 0.8 : radius,
      turn: random() * Math.PI * 2,
      crown: tone,
      rim: [tone[0] * 0.5, tone[1] * 0.56, tone[2] * 0.46],
      sway,
      random,
    })
    // Loose florets break the ball's outline.
    const twist = random() * Math.PI * 2
    for (let k = 0; k < HEAD_FLORETS; k++) {
      const polar = 0.3 + 1.35 * Math.sqrt((k + 0.5) / HEAD_FLORETS)
      const around = twist + k * GOLDEN
      const east = unit(...cross(facing, Math.abs(facing[1]) < 0.9 ? UP : [1, 0, 0]))
      const north = cross(east, facing)
      const outward = unit(
        ...offset(
          offset(
            offset([0, 0, 0], facing, Math.cos(polar)),
            east,
            Math.sin(polar) * Math.cos(around),
          ),
          north,
          Math.sin(polar) * Math.sin(around),
        ),
      )
      // Papery bracts curl every way and leave the ball ragged.
      const length = radius * ((dried ? 0.58 : 0.42) + 0.18 * random())
      const ruffle = dried ? 1.7 : 0.7
      const tilt = unit(
        outward[0] + (random() - 0.5) * ruffle,
        outward[1] + (random() - 0.5) * ruffle,
        outward[2] + (random() - 0.5) * ruffle,
      )
      const axis = growth(tilt, random() * Math.PI * 2, 0, random)
      const petal = shade(tone, (0.98 - 0.2 * (polar / 1.5)) * (0.92 + 0.12 * random()))
      writeCard(out, {
        sprite: dried ? SPRITES.driedBract : SPRITES.floret,
        root: offset(
          offset(offset(centre, outward, radius * 1.04), facing, -0.2 * radius * Math.cos(polar)),
          axis,
          -length / 2,
        ),
        axis,
        facing: tilt,
        massNormal: outward,
        mass: 0.7,
        length,
        foot: petal,
        tip: petal,
        swayFoot: sway,
        swayTip: sway,
        rows: 1,
        columns: 1,
      })
    }
  }
}

/** Perennial leaves give out from autumn on, and by winter none is left green. */
const isWithered = ({ season, random }: Plant, autumn: number) =>
  season === 'winter' || (season === 'autumn' && random() < autumn)

/** A flower held on its own stalk: two crossed cards, so it has a body from every side. */
function flowerStem(
  self: Plant,
  sprite: Sprite,
  angle: number,
  foot: number,
  lean: number,
  height: number,
  head: number,
  headColor: Rgb,
  leaves = 0,
) {
  const { out, placement, random } = self
  const [dx, dz] = [Math.cos(angle), Math.sin(angle)]
  const bent = lean + height * BOW[self.weather]
  const at = (t: number): Rgb => [
    placement.x + dx * (foot + bent * t * t),
    placement.y + height * t,
    placement.z + dz * (foot + bent * t * t),
  ]
  const stalkEnd = Math.max(0.1, 1 - (head * 0.88) / height)
  const green = shade(self.leaf, 0.62)
  const top = at(stalkEnd)
  const sway = 0.07 * height
  writeStalk(
    out,
    [at(0), at(stalkEnd * 0.55), top],
    Math.min(0.0045, 0.0022 + height * 0.0014),
    shade(green, 0.45),
    green,
    sway * stalkEnd * stalkEnd,
  )
  for (let i = 0; i < leaves; i++) {
    const t = stalkEnd * (0.3 + (0.6 * (i + random() * 0.7)) / leaves)
    const spin = i * 2.2 + angle + random()
    const size = Math.min(0.16, height * 0.2) * (1.15 - 0.5 * t) * (0.8 + 0.4 * random())
    const withered = isWithered(self, 0.6)
    const tone = withered ? ownTone(self, 0.3 + 0.4 * t) : leafTone(self, 0.4 + 0.4 * t)
    writeCard(out, {
      sprite: withered ? SPRITES.witheredSprig : SPRITES.salvia,
      root: at(t),
      axis: unit(Math.cos(spin), 0.75, Math.sin(spin)),
      facing: unit(-Math.cos(spin) * 0.6, 1, -Math.sin(spin) * 0.6),
      massNormal: unit(Math.cos(spin), 0.9, Math.sin(spin)),
      length: size,
      droop: 0.22,
      foot: shade(tone, 0.5),
      tip: tone,
      swayFoot: sway * t * t,
      swayTip: sway * t * t + size * 0.05,
      mirror: random() < 0.5,
      rows: 2,
      columns: 1,
    })
  }
  const end = at(1)
  const axis = unit(end[0] - top[0], end[1] - top[1], end[2] - top[2])
  const turn = random() * Math.PI
  for (const quarter of [0, Math.PI / 2]) {
    const facing: Rgb = [Math.cos(turn + quarter), 0, Math.sin(turn + quarter)]
    writeCard(out, {
      sprite,
      root: offset(top, axis, -head * 0.06),
      axis,
      facing,
      massNormal: unit(dx * 0.5, 0.8, dz * 0.5),
      mass: 0.6,
      length: head,
      broad: sprite === SPRITES.plume || sprite === SPRITES.dryPlume ? 0.6 : 1,
      // Colour starts at the top of a spike and works down; the lowest buds are still green.
      foot: sprite === SPRITES.budSpike ? shade(self.leaf, 0.6) : shade(headColor, 0.72),
      tip: headColor,
      swayFoot: sway * stalkEnd * stalkEnd,
      swayTip: sway,
      mirror: random() < 0.5,
      rows: 2,
      columns: 1,
    })
  }
}

function spike(self: Plant, sprigs: number, stems: number, tips: number) {
  const { out, plant, placement, random, season } = self
  const winter = season === 'winter'
  const seeding = winter || season === 'autumn'
  writeCore(self, winter ? 0.42 : 0.62)
  const height = plant.height * placement.scale
  const reach = (plant.spread * placement.scale) / 2
  for (let i = 0; i < sprigs; i++) {
    const ring = Math.sqrt((i + 0.5) / sprigs)
    const angle = i * GOLDEN + random() * 0.4
    const [dx, dz] = [Math.cos(angle), Math.sin(angle)]
    const size = Math.min(height * 0.52, reach * 1.25) * (0.72 + 0.45 * random()) * self.grow
    // Winter lays the dead leaves out on the ground.
    const lean = (winter ? 0.7 : 0.2) + (winter ? 1.9 : 0.85) * ring * (0.7 + 0.5 * random())
    const axis = unit(dx * lean, 1, dz * lean)
    const withered = isWithered(self, 0.3 + 0.3 * ring)
    const tone = withered ? ownTone(self, 0.1 + 0.6 * ring) : leafTone(self, 0.25 + 0.6 * ring)
    const outward = unit(dx, 0.35 + (1 - ring), dz)
    writeCard(out, {
      sprite: withered ? SPRITES.witheredSprig : SPRITES.salvia,
      root: [
        placement.x + dx * reach * 0.62 * ring,
        placement.y + 0.002 + height * 0.07 * (1 - ring) * random(),
        placement.z + dz * reach * 0.62 * ring,
      ],
      axis,
      facing: unit(dx + (random() - 0.5) * 1.1, 0.25, dz + (random() - 0.5) * 1.1),
      massNormal: outward,
      length: size,
      droop: 0.12 + 0.24 * random(),
      cup: 0.06,
      foot: shade(tone, 0.34),
      tip: tone,
      swayFoot: 0,
      swayTip: size * 0.05,
      mirror: random() < 0.5,
    })
  }
  const kind = self.variant % 3
  const sprite = (
    seeding
      ? [SPRITES.seedSpikeA, SPRITES.seedSpikeB, SPRITES.alliumSeed]
      : season === 'spring'
        ? [SPRITES.budSpike, SPRITES.budSpike, SPRITES.allium]
        : [SPRITES.spikeA, SPRITES.spikeB, SPRITES.allium]
  )[kind] as Sprite
  for (let i = 0; i < stems; i++) {
    const ring = Math.sqrt((i + 0.4) / stems)
    const tall = height * (1 - 0.3 * ring * random()) * (0.86 + 0.14 * random())
    const head = kind === 2 ? Math.min(0.13, reach * 0.42) : tall * (0.4 + 0.1 * random())
    const picked = self.flower ?? shade(self.leaf, 0.8)
    const color: Rgb = seeding ? [0.6, 0.53, 0.47] : picked
    const value = 0.82 + 0.26 * random()
    flowerStem(
      self,
      sprite,
      i * GOLDEN + random() * 0.5,
      reach * 0.42 * ring,
      reach * (0.18 + (winter ? 0.95 : 0.5) * ring) * (0.7 + 0.5 * random()),
      tall,
      head,
      [color[0] * value * (0.92 + 0.16 * random()), color[1] * value, color[2] * value],
      Math.floor(((i + 1) * tips) / stems) - Math.floor((i * tips) / stems),
    )
  }
}

/** Real arching blades: a tapered strip each, all leaving one crown. */
function grass(self: Plant, sprigs: number, blades: number, stems: number) {
  const { out, plant, placement, random, season } = self
  const dry = season === 'autumn' || season === 'winter'
  const height = plant.height * placement.scale
  const radius = (plant.spread * placement.scale) / 2
  for (let i = 0; i < sprigs; i++) {
    const angle = i * GOLDEN + random() * 0.6
    const [dx, dz] = [Math.cos(angle), Math.sin(angle)]
    const size = height * (0.5 + 0.2 * random())
    // Spring grows through what is left of last year's clump.
    const old = season !== 'summer' && (dry || i % 2 === 0)
    const tone = old ? ownTone(self, 0.7) : leafTone(self, 0.3)
    writeCard(out, {
      sprite: old ? SPRITES.dryGrass : SPRITES.grass,
      root: [placement.x + dx * radius * 0.08, placement.y, placement.z + dz * radius * 0.08],
      axis: unit(dx * 0.22, 1, dz * 0.22),
      facing: unit(dx + (random() - 0.5), 0.1, dz + (random() - 0.5)),
      massNormal: unit(dx, 0.8, dz),
      length: size,
      broad: Math.min(1, (radius * 2) / size),
      droop: 0.12,
      foot: shade(tone, 0.4),
      tip: tone,
      swayFoot: 0,
      swayTip: size * 0.07,
      mirror: random() < 0.5,
    })
  }
  for (let i = 0; i < blades; i++) {
    const angle = i * GOLDEN + random() * 0.5
    const [dx, dz] = [Math.cos(angle), Math.sin(angle)]
    const ring = Math.sqrt((i + 0.5) / blades)
    const tall = height * (0.66 + 0.4 * random()) * (1 - 0.22 * ring)
    const reach = radius * (0.35 + 1.05 * ring) * (0.75 + 0.4 * random())
    const droop =
      0.18 + BOW[self.weather] * 0.8 + (season === 'winter' ? 0.62 : 0.36) * ring * random()
    const twist = (random() - 0.5) * 0.9
    const half = Math.min(0.0065, 0.0028 + height * 0.0022) * (0.7 + 0.6 * random()) * self.grow
    // A few blades have already turned straw-coloured, as on any living clump.
    const straw = random() < (season === 'spring' ? 0 : 0.1)
    const base = leafTone(self, 0.4 + 0.5 * ring)
    const tone = rimed(self, straw ? [base[1] * 1.25, base[1] * 0.98, base[2] * 1.5] : base)
    const first = out.sway.length
    const startX = placement.x + dx * radius * 0.16 * ring
    const startZ = placement.z + dz * radius * 0.16 * ring
    for (let row = 0; row < BLADE_ROWS; row++) {
      const t = row / (BLADE_ROWS - 1)
      const r = reach * t * t * (1.15 - 0.15 * t)
      const y = tall * (1.28 * t - (0.28 + droop) * t * t * t) * (1 / (1 - droop * 0.35))
      const p: Rgb = [startX + dx * r, placement.y + Math.max(0.002, y), startZ + dz * r]
      const side: Rgb = [
        -dz * Math.cos(twist * t) + dx * Math.sin(twist * t) * 0.4,
        0.16 * Math.sin(twist * t),
        dx * Math.cos(twist * t) + dz * Math.sin(twist * t) * 0.4,
      ]
      const normal = unit(dx * 0.5 * (1 - t), 0.55 + 0.6 * t, dz * 0.5 * (1 - t))
      const color = shade(tone, 0.28 + 0.82 * t ** 0.8)
      const sway = tall * 0.09 * t * t
      const width = half * (t < 0.25 ? 0.75 + t : 1.08 * (1 - ((t - 0.25) / 0.75) ** 2))
      if (row === BLADE_ROWS - 1) vertex(out, p, normal, color, SOLID_UV, sway)
      else
        for (const sign of [-1, 1])
          vertex(out, offset(p, side, width * sign), normal, color, SOLID_UV, sway)
    }
    for (let row = 0; row < BLADE_ROWS - 2; row++) {
      const a = first + row * 2
      out.index.push(a, a + 1, a + 3, a, a + 3, a + 2)
    }
    const a = first + (BLADE_ROWS - 2) * 2
    out.index.push(a, a + 1, a + 2)
  }
  for (let i = 0; i < stems; i++) {
    const ring = Math.sqrt((i + 0.4) / stems)
    const tall = height * (1.02 + 0.16 * random())
    const value = 0.62 + 0.24 * random()
    flowerStem(
      self,
      dry ? SPRITES.dryPlume : SPRITES.plume,
      i * GOLDEN + random() * 0.6,
      radius * 0.08,
      radius * (0.25 + 0.75 * ring),
      tall,
      Math.min(0.42, tall * 0.3),
      dry
        ? mix(shade(FROST, value * 0.95), self.flower as Rgb, 0.2)
        : shade(self.flower as Rgb, value),
    )
  }
}

/** Low trailing shoots laid over one another, close enough that the mat has no soil showing. */
function carpet(self: Plant, pads: number, shoots: number) {
  const { out, plant, placement, random, season } = self
  const dormant = season === 'winter'
  const bronzed = dormant ? 0.55 : season === 'autumn' ? 0.26 : 0
  writeCore(self, 0.7, 0.5)
  // Equal shares of the mat's plan area; an even step in height would leave the flat top bare.
  const over = (share: number, angle: number) =>
    shell(plant, placement, angle, Math.max(0, 1 - share) ** 0.25)
  // Dark growth hugging the mound fills what is seen between the shoots.
  for (let i = 0; i < pads; i++) {
    const { point, normal } = over((i + 0.5) / pads, i * GOLDEN)
    const size = sprigLength(plant, placement.scale) * (0.8 + 0.4 * random()) * self.grow
    const turn = random() * Math.PI * 2
    const facing = unit(normal[0] * 0.5, 1, normal[2] * 0.5)
    const axis = unit(...cross([Math.cos(turn), 0, Math.sin(turn)], facing))
    const reach = 1 - (size * 0.3) / Math.max(size, plant.spread * placement.scale * 0.48)
    const centre: Rgb = [
      placement.x + (point[0] - placement.x) * reach,
      placement.y + Math.max(0.014, (point[1] - placement.y) * 0.68),
      placement.z + (point[2] - placement.z) * reach,
    ]
    const tone = dormant ? ownTone(self, 0.3) : shade(leafTone(self, 0.2), 0.42)
    writeCard(out, {
      sprite: dormant ? SPRITES.dormantMat : SPRITES.carpetA,
      root: offset(centre, axis, -size / 2),
      axis,
      facing,
      massNormal: facing,
      length: size,
      cup: -0.08,
      foot: tone,
      tip: tone,
      swayFoot: 0,
      swayTip: 0,
    })
  }
  const fine = self.variant % 2 === 1
  const base = shootLength(plant) * (fine ? 0.85 : 1)
  const hanging = Math.round(
    (shoots * 2 * plant.height) / (2 * plant.height + plant.spread * placement.scale),
  )
  for (let i = 0; i < shoots; i++) {
    // The first of them hang down the flank like shingles; the rest lie over the top.
    const flank = i < hanging
    const share = flank ? 1 : (i - hanging + 0.5) / (shoots - hanging)
    const angle = i * GOLDEN + random() * 0.6
    const { point, normal } = flank
      ? shell(plant, placement, angle, 0.12 + 0.78 * random())
      : over(share, angle)
    const size = base * (0.75 + 0.5 * random()) * self.grow
    // Every shoot runs outward from the crown, wandering more near the middle.
    const outward = Math.atan2(point[2] - placement.z, point[0] - placement.x)
    const heading = outward + (random() - 0.5) * (3.6 - 2.2 * share)
    const rise = flank
      ? Math.max(-0.9, ((placement.y - point[1]) / size) * 0.9)
      : 0.45 + 0.6 * random() - 0.3 * share
    // Hanging shoots end at the rim, so none grows through the bed's edging.
    const back = flank ? 1.1 : 0.55
    const run: Rgb = [Math.cos(heading), 0, Math.sin(heading)]
    const axis = unit(run[0], rise, run[2])
    const roll = (random() - 0.5) * 0.7
    const facing = unit(-run[0] * rise - run[2] * roll, 1, -run[2] * rise + run[0] * roll)
    const bronze = bronzed > 0 && random() < bronzed
    const exposure = (flank ? 0.1 : 0.3) + 0.6 * random()
    const tone = shade(bronze ? bronzeTone(self, exposure) : leafTone(self, exposure), 0.78)
    writeCard(out, {
      sprite: bronze
        ? SPRITES.bronzeSprig
        : fine
          ? SPRITES.boxwood
          : random() < 0.6
            ? SPRITES.shrubB
            : SPRITES.shrubA,
      root: [
        point[0] - run[0] * size * back,
        Math.max(placement.y + 0.008, point[1] - size * Math.max(0, rise) * 0.45),
        point[2] - run[2] * size * back,
      ],
      axis,
      facing,
      massNormal: unit(normal[0] * 0.8, 1, normal[2] * 0.8),
      mass: 0.5,
      length: size,
      droop: flank ? 0.1 : 0.22,
      foot: shade(tone, 0.42),
      tip: tone,
      swayFoot: 0,
      swayTip: size * 0.05,
      mirror: random() < 0.5,
      rows: 2,
      columns: 1,
    })
  }
}

/** Snow lies where a plant offers it a level: the top of a crown, the heart of a clump, a fork. */
function snowfall(self: Plant, count: number, branches: number) {
  const { out, plant, placement } = self
  // Its own stream, so a plant under snow is the same plant.
  const random = randomStream(placement.seed + 463)
  const height = plant.height * placement.scale
  const radius = (plant.spread * placement.scale) / 2
  const mat = isMat(plant)
  const low = plant.habit === 'spike' || plant.habit === 'tuft'
  const size = mat
    ? Math.min(0.17, radius * 0.5)
    : low
      ? Math.min(0.075, radius * 0.28)
      : Math.min(0.1, 0.035 + radius * 0.1)
  for (let i = 0; i < count; i++) {
    const share = (i + random()) / count
    const angle = i * GOLDEN + random() * 0.8
    const held = branches > 0
    let centre: Rgb
    let up: Rgb = UP
    if (low) {
      const ring = Math.sqrt(share)
      const tuft = plant.habit === 'tuft'
      const reach = radius * (tuft ? 0.5 : 0.8) * ring
      centre = [
        placement.x + Math.cos(angle) * reach,
        placement.y + height * (tuft ? 0.5 - 0.22 * ring : 0.36 - 0.24 * ring * random()),
        placement.z + Math.sin(angle) * reach,
      ]
    } else {
      const { point, normal } = held
        ? limb(self, i % branches, branches)
        : mat
          ? shell(plant, placement, angle, Math.max(0, 1 - share * 0.9) ** 0.25)
          : crown(plant, placement, angle, 0.5 + 0.49 * Math.sqrt(share))
      const inward = held ? 0.72 + 0.2 * random() : 1
      centre = [
        placement.x + (point[0] - placement.x) * inward,
        placement.y + (point[1] - placement.y) * inward + (mat ? 0.012 : 0),
        placement.z + (point[2] - placement.z) * inward,
      ]
      up = held ? UP : unit(normal[0] * 0.45, normal[1] + 0.7, normal[2] * 0.45)
    }
    const wide = size * (0.55 + 0.75 * random()) * self.grow * (held ? 0.42 : 1)
    const depth = wide * (mat ? 0.2 : 0.42)
    writeClump(
      out,
      {
        centre: offset(centre, up, -depth * 0.1),
        up,
        radius: wide,
        depth,
        sway: 0.018 * (centre[1] - placement.y),
      },
      random,
    )
  }
}

export function writePlant(
  out: PlantWriter,
  mature: PlantingSpecies,
  placement: PlantingPlacement,
  variant: number,
  share: number,
  season: Season = 'summer',
  weather: Weather = 'none',
) {
  const parts = plantParts(mature, placement, season, weather)
  const plant = standing(mature, season, weather)
  const some = (count: number) => Math.floor(count * share)
  const tone = 0.93 + 0.16 * valueNoise3(placement.seed, 3, 7, 1)
  const self: Plant = {
    out,
    plant,
    placement,
    random: randomStream(placement.seed + 211),
    leaf: seasonalLeaf(plant, season, shade(linearColor(plant.leafColor), LEAF_GAIN * tone)),
    flower: plant.flowerColor ? shade(linearColor(plant.flowerColor), FLOWER_GAIN) : null,
    grow: Math.min(1.8, share ** -0.45),
    variant,
    season,
    weather,
  }
  out.bow = plant.habit === 'carpet' ? 0 : BOW[weather]
  if (parts.clumps) snowfall(self, some(parts.clumps), isBare(plant, parts) ? some(parts.stems) : 0)
  if (plant.habit === 'tuft')
    return grass(self, some(parts.sprigs), some(parts.blades), some(parts.stems))
  if (plant.habit === 'spike')
    return spike(self, some(parts.sprigs), some(parts.stems), some(parts.tips))
  if (isMat(plant)) carpet(self, some(parts.sprigs), some(parts.tips))
  else {
    const branches = some(parts.stems)
    if (parts.sprigs) shrub(self, some(parts.sprigs))
    limbs(self, branches)
    if (parts.heads) roundBlooms(self, some(parts.heads), branches)
  }
  if (!self.flower || parts.heads) return
  blooms(self, some(parts.blooms))
}
