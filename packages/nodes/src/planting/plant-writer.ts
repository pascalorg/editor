import type { Rgb } from '@pascal-app/core'
import { SOLID_UV, type Sprite, spriteAspect, spriteUV } from './plant-sprites'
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
}

export const plantWriter = (): PlantWriter => ({
  position: [],
  normal: [],
  color: [],
  uv: [],
  sway: [],
  index: [],
})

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
export function writeCard(out: PlantWriter, card: Card) {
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
