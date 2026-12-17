import {
  type PlantingPlacement,
  type PlantingSpecies,
  type Rgb,
  randomStream,
  valueNoise3,
} from '@pascal-app/core'
import { linearColor } from '../shared/foliage'
import { FLOWER_GAIN, LEAF_GAIN, SOLID_UV, SPRITES, type Sprite } from './plant-sprites'
import {
  cross,
  DOME_TRIANGLES,
  offset,
  type PlantWriter,
  shade,
  vertex,
  writeCard,
  writeDome,
  writeStalk,
} from './plant-writer'
import { shell, unit } from './planting-bodies'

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

export function plantParts(plant: PlantingSpecies, placement: PlantingPlacement): PlantParts {
  const spread = plant.spread * placement.scale
  const height = plant.height * placement.scale
  const clamp = (low: number, value: number, high: number) =>
    Math.round(Math.min(high, Math.max(low, value)))
  const none = { sprigs: 0, tips: 0, stems: 0, blades: 0, blooms: 0, heads: 0, fixed: 0 }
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
  HEAD_TRIANGLES * Math.floor(parts.heads * share)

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
}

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
  writeCore(self, ball ? 0.86 : 0.76)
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
    const tone = shade(leafTone(self, exposure), broad ? (inner ? 0.42 : 0.5 + 0.22 * t) : 1)
    const root = offset(
      offset(point, normal, -size * (inner ? 0.3 : ball ? 0.22 : 0.06)),
      axis,
      -size * 0.42,
    )
    root[1] = Math.max(placement.y + 0.005, root[1])
    const sway = 0.018 * (point[1] - placement.y) * (ball ? 0.3 : 1)
    writeCard(out, {
      sprite: sprites[Math.floor(random() * sprites.length)] as Sprite,
      root,
      axis,
      facing: normal,
      massNormal: unit(normal[0], normal[1] + 0.45, normal[2]),
      mass: broad ? 0.35 : 0.55,
      length: size,
      droop: (broad ? 0.22 : 0.1) + 0.2 * random(),
      cup: 0.05 + 0.07 * random(),
      foot: shade(tone, 0.42),
      tip: tone,
      swayFoot: sway * 0.5,
      swayTip: sway + size * 0.05,
      mirror: random() < 0.5,
    })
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
  const start = random() * Math.PI * 2
  for (let i = 0; i < count; i++) {
    const t = carpet
      ? Math.max(0, 1 - (0.88 * (i + random())) / count) ** 0.25
      : 0.4 + 0.58 * Math.sqrt((i + random()) / count)
    const { point, normal } = crown(plant, placement, start + i * GOLDEN + random() * 0.6, t)
    const facing = unit(
      normal[0] + (random() - 0.5) * 0.5,
      normal[1] + (carpet ? 1 : 0.35),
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
function roundBlooms(self: Plant, count: number) {
  const { out, plant, placement, random } = self
  const flower = self.flower as Rgb
  const reach = plant.spread * placement.scale
  const size = self.grow * Math.min(0.1, Math.max(0.03, reach * 0.135))
  const start = random() * Math.PI * 2
  for (let i = 0; i < count; i++) {
    const t = 0.3 + 0.66 * Math.sqrt((i + 0.2 + 0.6 * random()) / count)
    const { point, normal } = crown(plant, placement, start + i * GOLDEN + random() * 0.3, t)
    const facing = unit(
      normal[0] + (random() - 0.5) * 0.3,
      normal[1] + 0.4,
      normal[2] + (random() - 0.5) * 0.3,
    )
    const radius = size * (0.68 + 0.62 * random())
    const centre = offset(point, normal, radius * 0.12)
    const value = 0.86 + 0.16 * random()
    // The youngest heads are still a little green.
    const young = random() < 0.25 ? 0.08 : 0.02
    const tone: Rgb = [
      flower[0] * value * (1 - young),
      flower[1] * value,
      flower[2] * value * (1 - young * 1.5),
    ]
    const sway = 0.022 * (point[1] - placement.y)
    writeDome(out, {
      sprite: SPRITES.cluster,
      centre,
      facing,
      radius,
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
      const length = radius * (0.42 + 0.18 * random())
      const tilt = unit(
        outward[0] + (random() - 0.5) * 0.7,
        outward[1] + (random() - 0.5) * 0.7,
        outward[2] + (random() - 0.5) * 0.7,
      )
      const axis = growth(tilt, random() * Math.PI * 2, 0, random)
      const petal = shade(tone, (0.98 - 0.2 * (polar / 1.5)) * (0.92 + 0.12 * random()))
      writeCard(out, {
        sprite: SPRITES.floret,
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
  const at = (t: number): Rgb => [
    placement.x + dx * (foot + lean * t * t),
    placement.y + height * t,
    placement.z + dz * (foot + lean * t * t),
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
    const tone = leafTone(self, 0.4 + 0.4 * t)
    writeCard(out, {
      sprite: SPRITES.salvia,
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
      broad: sprite === SPRITES.plume ? 0.6 : 1,
      foot: shade(headColor, 0.72),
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
  const { out, plant, placement, random } = self
  writeCore(self, 0.62)
  const height = plant.height * placement.scale
  const reach = (plant.spread * placement.scale) / 2
  for (let i = 0; i < sprigs; i++) {
    const ring = Math.sqrt((i + 0.5) / sprigs)
    const angle = i * GOLDEN + random() * 0.4
    const [dx, dz] = [Math.cos(angle), Math.sin(angle)]
    const size = Math.min(height * 0.52, reach * 1.25) * (0.72 + 0.45 * random()) * self.grow
    const lean = 0.2 + 0.85 * ring * (0.7 + 0.5 * random())
    const axis = unit(dx * lean, 1, dz * lean)
    const tone = leafTone(self, 0.25 + 0.6 * ring)
    const outward = unit(dx, 0.35 + (1 - ring), dz)
    writeCard(out, {
      sprite: SPRITES.salvia,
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
  const sprite = [SPRITES.spikeA, SPRITES.spikeB, SPRITES.allium][kind] as Sprite
  for (let i = 0; i < stems; i++) {
    const ring = Math.sqrt((i + 0.4) / stems)
    const tall = height * (1 - 0.3 * ring * random()) * (0.86 + 0.14 * random())
    const head = kind === 2 ? Math.min(0.13, reach * 0.42) : tall * (0.4 + 0.1 * random())
    const color = self.flower ?? shade(self.leaf, 0.8)
    const value = 0.82 + 0.26 * random()
    flowerStem(
      self,
      sprite,
      i * GOLDEN + random() * 0.5,
      reach * 0.42 * ring,
      reach * (0.18 + 0.5 * ring) * (0.7 + 0.5 * random()),
      tall,
      head,
      [color[0] * value * (0.92 + 0.16 * random()), color[1] * value, color[2] * value],
      Math.floor(tips / Math.max(1, stems)),
    )
  }
}

/** Real arching blades: a tapered strip each, all leaving one crown. */
function grass(self: Plant, sprigs: number, blades: number, stems: number) {
  const { out, plant, placement, random } = self
  const height = plant.height * placement.scale
  const radius = (plant.spread * placement.scale) / 2
  for (let i = 0; i < sprigs; i++) {
    const angle = i * GOLDEN + random() * 0.6
    const [dx, dz] = [Math.cos(angle), Math.sin(angle)]
    const size = height * (0.5 + 0.2 * random())
    const tone = leafTone(self, 0.3)
    writeCard(out, {
      sprite: SPRITES.grass,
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
    const droop = 0.18 + 0.36 * ring * random()
    const twist = (random() - 0.5) * 0.9
    const half = Math.min(0.0065, 0.0028 + height * 0.0022) * (0.7 + 0.6 * random()) * self.grow
    // A few blades have already turned straw-coloured, as on any living clump.
    const straw = random() < 0.1
    const base = leafTone(self, 0.4 + 0.5 * ring)
    const tone: Rgb = straw ? [base[1] * 1.25, base[1] * 0.98, base[2] * 1.5] : base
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
      SPRITES.plume,
      i * GOLDEN + random() * 0.6,
      radius * 0.08,
      radius * (0.25 + 0.75 * ring),
      tall,
      Math.min(0.42, tall * 0.3),
      shade(self.flower as Rgb, value),
    )
  }
}

/** Rosettes laid over a low dome like shingles, each tilted its own way. */
/** Low trailing shoots laid over one another, close enough that the mat has no soil showing. */
function carpet(self: Plant, pads: number, shoots: number) {
  const { out, plant, placement, random } = self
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
    const tone = shade(leafTone(self, 0.2), 0.42)
    writeCard(out, {
      sprite: SPRITES.carpetA,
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
    const tone = shade(leafTone(self, (flank ? 0.1 : 0.3) + 0.6 * random()), 0.78)
    writeCard(out, {
      sprite: fine ? SPRITES.boxwood : random() < 0.6 ? SPRITES.shrubB : SPRITES.shrubA,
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

export function writePlant(
  out: PlantWriter,
  plant: PlantingSpecies,
  placement: PlantingPlacement,
  variant: number,
  share: number,
) {
  const parts = plantParts(plant, placement)
  const some = (count: number) => Math.floor(count * share)
  const tone = 0.93 + 0.16 * valueNoise3(placement.seed, 3, 7, 1)
  const self: Plant = {
    out,
    plant,
    placement,
    random: randomStream(placement.seed + 211),
    leaf: shade(linearColor(plant.leafColor), LEAF_GAIN * tone),
    flower: plant.flowerColor ? shade(linearColor(plant.flowerColor), FLOWER_GAIN) : null,
    grow: Math.min(1.8, share ** -0.45),
    variant,
  }
  if (plant.habit === 'tuft')
    return grass(self, some(parts.sprigs), some(parts.blades), some(parts.stems))
  if (plant.habit === 'spike')
    return spike(self, some(parts.sprigs), some(parts.stems), some(parts.tips))
  if (isMat(plant)) carpet(self, some(parts.sprigs), some(parts.tips))
  else shrub(self, some(parts.sprigs))
  if (!self.flower) return
  if (parts.heads) roundBlooms(self, some(parts.heads))
  else blooms(self, some(parts.blooms))
}
