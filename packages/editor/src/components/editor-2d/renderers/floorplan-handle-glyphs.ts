/**
 * Plan handle glyph geometry, in plan metres, shared by the registry layer's
 * per-kind shapes and the descriptor handle layer so both draw one look.
 */

/** Indigo fill of the plan handle glyphs (the 3D arrow colours). */
export const PLAN_HANDLE_FILL = '#8381ed'
export const PLAN_HANDLE_HOVER_FILL = '#a5b4fc'

/** A shaft-and-head arrow pointing along local +X, scaled by `k`. */
export function moveArrowPath(k = 1): string {
  const sl = 0.1 * k // shaft length
  const hl = 0.12 * k // head length
  const sh = 0.04 * k // shaft half-height
  const hh = 0.1 * k // head half-height
  const bi = 0.03 * k // base inset, so the arrow sits a little off the body
  return `M ${bi},${-sh} L ${bi + sl},${-sh} L ${bi + sl},${-hh} L ${bi + sl + hl},0 L ${bi + sl},${hh} L ${bi + sl},${sh} L ${bi},${sh} Z`
}

/**
 * A 72° arc bowing along local +X (radially out from the pivot) with an
 * arrowhead at each end pointing tangentially: "rotate either way".
 */
export function rotateArrowPaths(): { arc: string; heads: [string, string] } {
  const R = 0.13
  const halfSpan = Math.PI / 5
  const cosH = Math.cos(halfSpan)
  const sinH = Math.sin(halfSpan)
  const endY = R * sinH
  const headLen = 0.06
  const headHalfBase = 0.045
  const t1x = -sinH * headLen
  const t1y = endY + cosH * headLen
  const b1ax = cosH * headHalfBase
  const b1ay = endY + sinH * headHalfBase
  const b1bx = -cosH * headHalfBase
  const b1by = endY - sinH * headHalfBase
  const t2x = -sinH * headLen
  const t2y = -endY - cosH * headLen
  const b2ax = cosH * headHalfBase
  const b2ay = -endY - sinH * headHalfBase
  const b2bx = -cosH * headHalfBase
  const b2by = -endY + sinH * headHalfBase
  return {
    arc: `M 0 ${-endY} A ${R} ${R} 0 0 1 0 ${endY}`,
    heads: [
      `M ${t1x} ${t1y} L ${b1ax} ${b1ay} L ${b1bx} ${b1by} Z`,
      `M ${t2x} ${t2y} L ${b2ax} ${b2ay} L ${b2bx} ${b2by} Z`,
    ],
  }
}

/** The move dot's radii (plan metres): resting, hovered, inner dot. */
export const MOVE_DOT_RADIUS = { base: 0.1, hover: 0.115, dot: 0.045 } as const
