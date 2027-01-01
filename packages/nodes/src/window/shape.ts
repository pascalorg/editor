import { isCircularOpening, type WindowType } from '@pascal-app/core'
import { SHAPED_WINDOW_TYPES } from '@pascal-app/core/building'
import type { OpeningShape } from '../shared/opening-fields'
import type { WindowNode } from './schema'

const goesRound = (node: WindowNode, windowType: WindowType) =>
  isCircularOpening({ ...node, openingShape: 'circle', windowType })

/** The outlines `node` can take. A tilt-turn sash is rectangular or round, with nothing between. */
export function windowShapes(node: WindowNode): OpeningShape[] {
  const shaped = node.openingKind === 'opening' || SHAPED_WINDOW_TYPES.has(node.windowType)
  return [
    'rectangle',
    ...(shaped ? (['rounded', 'arch'] as const) : []),
    ...(goesRound(node, node.windowType) ? (['circle'] as const) : []),
  ]
}

/** What a round window takes of its shape to another type. */
export const roundShapeFor = (node: WindowNode, type: WindowType): Partial<WindowNode> =>
  node.openingShape === 'circle'
    ? { openingShape: goesRound(node, type) ? 'circle' : 'rectangle' }
    : {}

/** The outline as drawn: a circle on a type with no round form is a rectangle. */
export const drawnShape = (node: WindowNode): OpeningShape =>
  node.openingShape === 'circle' && !isCircularOpening(node) ? 'rectangle' : node.openingShape

/** A new size with the outline's own sizes kept inside it. */
export function sized(node: WindowNode, data: Partial<WindowNode>): Partial<WindowNode> {
  const width = Math.max(data.width ?? node.width, 0)
  const height = Math.max(data.height ?? node.height, 0)
  if (node.openingShape === 'arch')
    return {
      ...data,
      archHeight: Math.min(Math.max(node.archHeight, 0.05), Math.max(height, 0.05)),
    }
  if (node.openingShape !== 'rounded') return data
  if (node.openingRadiusMode !== 'individual')
    return {
      ...data,
      cornerRadius: Math.min(Math.max(node.cornerRadius, 0), width / 2, height / 2),
    }
  const radii = node.openingCornerRadii.map((radius) => Math.max(radius, 0)) as [
    number,
    number,
    number,
    number,
  ]
  const [topLeft, topRight, bottomRight, bottomLeft] = radii
  const fit = (room: number, taken: number) => room / Math.max(taken, 1e-6)
  const scale = Math.min(
    1,
    fit(width, topLeft + topRight),
    fit(width, bottomLeft + bottomRight),
    fit(height, topLeft + bottomLeft),
    fit(height, topRight + bottomRight),
  )
  return {
    ...data,
    openingCornerRadii: radii.map((radius) => radius * scale) as typeof radii,
  }
}
