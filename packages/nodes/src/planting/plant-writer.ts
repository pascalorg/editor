import type { Rgb } from '@pascal-app/core'
import { isSeasonal, SOLID_UV, type Sprite, spriteAspect, spriteUV } from './plant-sprites'
import { unit } from './planting-bodies'

/** Growing arrays: how many cards a crown takes depends on its size, habit and the bed's budget. */
export type PlantWriter = {
  position: number[]
  normal: number[]
  color: number[]
  uv: number[]
  /** How far wind carries the vertex, in metres at full gust. */
  sway: number[]
  index: number[]
  /** What the `seasons` atlas draws, created by the first card that needs it. */
  seasonal?: PlantWriter
  /** Clumps of settled snow, drawn untextured. */
  snow?: PlantWriter
  /** How far the weather pulls a sprig's tip down, as a fraction of its length. */
  bow?: number
}

export const plantWriter = (): PlantWriter => ({
  position: [],
  normal: [],
  color: [],
  uv: [],
  sway: [],
  index: [],
})

function writerFor(out: PlantWriter, sprite: Sprite): PlantWriter {
  if (!isSeasonal(sprite)) return out
  out.seasonal ??= plantWriter()
  return out.seasonal
}

const clamp = (value: number) => Math.min(1, Math.max(0, value))
export const shade = (color: Rgb, by: number): Rgb => [color[0] * by, color[1] * by, color[2] * by]
export const cross = (a: Rgb, b: Rgb): Rgb => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
]
export const offset = (p: Rgb, d: Rgb, by: number): Rgb => [
  p[0] + d[0] * by,
  p[1] + d[1] * by,
  p[2] + d[2] * by,
]

export function vertex(
  out: PlantWriter,
  p: Rgb,
  n: Rgb,
  color: Rgb,
  [u, v]: readonly [number, number],
  sway: number,
): number {
  out.position.push(...p)
  out.normal.push(...n)
  out.color.push(clamp(color[0]), clamp(color[1]), clamp(color[2]))
  out.uv.push(u, v)
  out.sway.push(sway)
  return out.sway.length - 1
}

export type Card = {
  sprite: Sprite
  /** The foot of the stem; the sprite grows from here along `axis`. */
  root: Rgb
  axis: Rgb
  /** The side the card shows. */
  facing: Rgb
  length: number
  /** Width against the sprite's own proportions. */
  broad?: number
  /** Tip droop and edge cupping, as fractions of the length. */
  droop?: number
  cup?: number
  /** Share of the crown's own normal in the shading, which lights a mass instead of sheets. */
  mass?: number
  massNormal?: Rgb
  foot: Rgb
  tip: Rgb
  swayFoot: number
  swayTip: number
  mirror?: boolean
  rows?: 1 | 2
  columns?: 1 | 2
}

export const cardTriangles = (card: Pick<Card, 'rows' | 'columns'>) =>
  2 * (card.rows ?? 2) * (card.columns ?? 2)

/** One sprig, bent along its stem and cupped across it, so no card reads as a flat sheet. */
export function writeCard(plant: PlantWriter, card: Card) {
  const out = writerFor(plant, card.sprite)
  const { sprite, root, axis, facing, length, droop = 0, cup = 0, mass = 0.55 } = card
  const { rows = 2, columns = 2 } = card
  let side = cross(axis, facing)
  if (Math.hypot(...side) < 1e-5)
    side = cross(axis, Math.abs(axis[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0])
  side = unit(...side)
  const face = cross(side, axis)
  const half = (length * spriteAspect(sprite) * (card.broad ?? 1)) / 2
  const about = card.massNormal ?? facing
  const first = out.sway.length
  for (let row = 0; row <= rows; row++) {
    const v = row / rows
    for (let column = 0; column <= columns; column++) {
      const u = column / columns
      const s = 2 * u - 1
      const lift = -droop * v * v + cup * s * s * Math.min(1, 0.4 + v)
      let p = offset(root, axis, length * v * (1 - 0.35 * droop * v))
      p = offset(p, side, s * half)
      p = offset(p, face, lift * length)
      if (plant.bow) p[1] -= plant.bow * length * v * v
      // The surface's own slope along and across, then drawn toward the crown's normal.
      const along = 2 * droop * v
      const across = (-2 * cup * s * length) / half
      const own = unit(
        face[0] + axis[0] * along + side[0] * across,
        face[1] + axis[1] * along + side[1] * across,
        face[2] + axis[2] * along + side[2] * across,
      )
      const n = unit(
        own[0] * (1 - mass) + about[0] * mass,
        own[1] * (1 - mass) + about[1] * mass,
        own[2] * (1 - mass) + about[2] * mass,
      )
      const color: Rgb = [
        card.foot[0] + (card.tip[0] - card.foot[0]) * v,
        card.foot[1] + (card.tip[1] - card.foot[1]) * v,
        card.foot[2] + (card.tip[2] - card.foot[2]) * v,
      ]
      const sway = card.swayFoot + (card.swayTip - card.swayFoot) * v
      vertex(out, p, n, color, spriteUV(sprite, card.mirror ? 1 - u : u, v), sway)
    }
  }
  const stride = columns + 1
  for (let row = 0; row < rows; row++)
    for (let column = 0; column < columns; column++) {
      const a = first + row * stride + column
      out.index.push(a, a + 1, a + stride + 1, a, a + stride + 1, a + stride)
    }
}

export const DOME_SIDES = 8
const DOME_RINGS = [0.4, 0.72, 1] as const
export const DOME_TRIANGLES = DOME_SIDES * (1 + 2 * (DOME_RINGS.length - 1))
/** How far around the ball the sprite wraps: past the equator, so no rim is seen from the side. */
const DOME_WRAP = 1.95

/** A round flower head: the sprite wrapped over a ball, its outline tucked underneath. */
export function writeDome(
  plant: PlantWriter,
  head: {
    sprite: Sprite
    centre: Rgb
    facing: Rgb
    radius: number
    turn: number
    crown: Rgb
    rim: Rgb
    sway: number
    random: () => number
  },
) {
  const { sprite, centre, facing, radius, random } = head
  const out = writerFor(plant, sprite)
  const side = unit(...cross(facing, Math.abs(facing[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0]))
  const up = cross(side, facing)
  const first = out.sway.length
  const place = (ring: number, angle: number, lump: number) => {
    const polar = ring * DOME_WRAP
    const [c, s] = [Math.cos(angle), Math.sin(angle)]
    let n = offset([0, 0, 0], facing, Math.cos(polar))
    n = offset(offset(n, side, c * Math.sin(polar)), up, s * Math.sin(polar))
    const t = ring ** 2.2
    const color: Rgb = [
      head.crown[0] + (head.rim[0] - head.crown[0]) * t,
      head.crown[1] + (head.rim[1] - head.crown[1]) * t,
      head.crown[2] + (head.rim[2] - head.crown[2]) * t,
    ]
    const [uc, us] = [Math.cos(angle + head.turn), Math.sin(angle + head.turn)]
    const at = spriteUV(sprite, 0.5 + 0.5 * ring * uc, 0.5 + 0.5 * ring * us)
    // A little flatter than a ball, as a heavy head settles on its stem.
    const p = offset(offset(centre, n, radius * lump), facing, -0.2 * radius * Math.cos(polar))
    vertex(out, p, unit(...n), color, at, head.sway)
  }
  place(0, 0, 1)
  for (const ring of DOME_RINGS)
    for (let k = 0; k < DOME_SIDES; k++)
      place(ring, ((k + ring) * Math.PI * 2) / DOME_SIDES, 0.92 + 0.16 * random())
  for (let k = 0; k < DOME_SIDES; k++) {
    const next = (k + 1) % DOME_SIDES
    out.index.push(first, first + 1 + k, first + 1 + next)
    for (let ring = 0; ring + 1 < DOME_RINGS.length; ring++) {
      const a = first + 1 + ring * DOME_SIDES
      const b = a + DOME_SIDES
      out.index.push(a + k, b + k, b + next, a + k, b + next, a + next)
    }
  }
}

const CLUMP_SIDES = 8
/** Reach and rise of each ring; the rim is drawn under whatever the snow lies on. */
const CLUMP_RINGS = [
  [0.55, 0.78],
  [1, -0.35],
] as const
export const CLUMP_TRIANGLES = CLUMP_SIDES * (1 + 2 * (CLUMP_RINGS.length - 1))
const SNOW: Rgb = [0.76, 0.81, 0.89]

/** Snow that has settled on something: a soft uneven pillow. Its `u` runs from middle to rim. */
export function writeClump(
  plant: PlantWriter,
  clump: { centre: Rgb; up: Rgb; radius: number; depth: number; sway: number },
  random: () => number,
) {
  plant.snow ??= plantWriter()
  const out = plant.snow
  const { centre, up, radius, depth, sway } = clump
  const side = unit(...cross(up, Math.abs(up[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0]))
  const other = cross(side, up)
  const turn = random() * Math.PI * 2
  const stretch = 0.7 + 0.6 * random()
  const first = vertex(out, offset(centre, up, depth), up, SNOW, [0, 0], sway)
  for (const [ring, rise] of CLUMP_RINGS)
    for (let k = 0; k < CLUMP_SIDES; k++) {
      const angle = turn + (k * Math.PI * 2) / CLUMP_SIDES
      const r = radius * ring * (0.72 + 0.5 * random())
      const along = offset(
        offset([0, 0, 0], side, Math.cos(angle) * stretch),
        other,
        Math.sin(angle) / stretch,
      )
      const p = offset(offset(centre, along, r), up, depth * rise * (0.8 + 0.4 * random()))
      const n = unit(...offset(offset([0, 0, 0], up, 1.2 - ring * 0.5), along, ring * 0.7))
      vertex(out, p, n, SNOW, [ring, 0], sway)
    }
  for (let k = 0; k < CLUMP_SIDES; k++) {
    const next = (k + 1) % CLUMP_SIDES
    const [a, b] = [first + 1, first + 1 + CLUMP_SIDES]
    out.index.push(first, a + next, a + k)
    out.index.push(a + k, a + next, b + next, a + k, b + next, b + k)
  }
}

/** A thin three-sided stalk through a few points. */
export function writeStalk(
  out: PlantWriter,
  points: readonly Rgb[],
  radius: number,
  foot: Rgb,
  tip: Rgb,
  swayTip: number,
) {
  const first = out.sway.length
  points.forEach((point, row) => {
    const t = row / (points.length - 1)
    const r = radius * (1 - 0.45 * t)
    for (let side = 0; side < 3; side++) {
      const angle = (side * Math.PI * 2) / 3
      const n: Rgb = [Math.cos(angle), 0, Math.sin(angle)]
      const color: Rgb = [
        foot[0] + (tip[0] - foot[0]) * t,
        foot[1] + (tip[1] - foot[1]) * t,
        foot[2] + (tip[2] - foot[2]) * t,
      ]
      vertex(out, offset(point, n, r), n, color, SOLID_UV, swayTip * t * t)
    }
  })
  for (let row = 0; row + 1 < points.length; row++)
    for (let side = 0; side < 3; side++) {
      const a = first + row * 3 + side
      const b = first + row * 3 + ((side + 1) % 3)
      out.index.push(a, a + 3, b + 3, a, b + 3, b)
    }
}
