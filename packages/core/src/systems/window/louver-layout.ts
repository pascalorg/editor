import type { WindowNode } from '../../schema'

const DEFAULT_ANGLE_DEG = 42
const MIN_SLATS = 6
const MAX_SLATS = 32
/** Slats keep this share of the frame's depth, so none stands proud of it or of a mullion. */
const SLAT_DEPTH = 0.88
/**
 * How much further a slat falls than the spacing where the wall is deep enough: seen from the street,
 * a belfry's slats then hide the chamber behind them.
 */
const OVERLAP = 1.35

/** A louver as drawn: its frame as deep as the wall it stands in gives. */
export type LouverNode = WindowNode & { frameDepth: number }

const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), max)

/**
 * The least face width of the frame and mullions: a section that carries its slats, from 0.04 m on a
 * small vent to 0.14 m on a belfry. New windows get a glazed window's slim frame, a hairline here.
 */
export function louverMemberWidth({ width, height }: Pick<WindowNode, 'width' | 'height'>) {
  return clamp(Math.min(width, height) * 0.045, 0.04, 0.14)
}

/** How the slats fill `clearHeight`: their number, spacing, slope and section. */
export function louverLayout(node: LouverNode, clearHeight: number) {
  const angle = (clamp(node.louverAngleDeg ?? DEFAULT_ANGLE_DEG, 0, 80) * Math.PI) / 180
  const depth = node.frameDepth * SLAT_DEPTH
  // 0.12 m on a house window, growing to 0.55 m on a 15 m bay, but never further apart than a slat
  // in this wall can fall: the sky would show between them. Flat slats hide nothing at any spacing.
  const byHeight = clamp(0.12 + (node.height - 1.6) * 0.032, 0.12, 0.55)
  const fall = depth * Math.tan(angle) * 0.75
  const pitch = node.louverPitch ?? (angle > 0.2 ? Math.min(byHeight, fall) : byHeight)
  const count = clamp(Math.round(clearHeight / pitch), MIN_SLATS, MAX_SLATS)
  const spacing = clearHeight / count
  const thickness = Math.min(clamp(spacing * 0.12, 0.008, 0.05), spacing / 3, depth / 3)
  const inDepth = (depth - thickness * Math.sin(angle)) / Math.cos(angle)
  const length = Math.min((spacing * OVERLAP) / Math.max(Math.sin(angle), 1e-3), inDepth)
  return { angle, count, spacing, thickness, length }
}

/** The frame's drawn face width, and the height it leaves the slats. */
export function louverFrame(node: WindowNode) {
  const { frameThickness, width, height } = node
  const member = louverMemberWidth(node)
  const rail = clamp(Math.max(frameThickness, member), 0, Math.min(width, height) / 2 - 0.005)
  return { member, rail, clearHeight: height - 2 * rail }
}

/** How far apart the slats stand as drawn, and the least and most the frame's height allows. */
export function louverSpacing(node: LouverNode) {
  const { clearHeight } = louverFrame(node)
  return {
    spacing: louverLayout(node, clearHeight).spacing,
    min: clearHeight / MAX_SLATS,
    max: clearHeight / MIN_SLATS,
  }
}
