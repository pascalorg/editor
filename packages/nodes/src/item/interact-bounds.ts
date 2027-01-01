import type { AnyNode } from '@pascal-app/core'
import { Box3, Vector3 } from 'three'

/** Metres that a part of a model may move out of its box by. */
const MOVES = 0.35

/** A catalog item, wherever the origin of its model is. */
export function itemInteractBounds(node: AnyNode): Box3 | null {
  if (node.type !== 'item') return null
  const [w, h, d] = node.asset.dimensions
  const [x, y, z] = node.scale
  const max = new Vector3(Math.abs(w * x), Math.abs(h * y), Math.abs(d * z)).addScalar(MOVES)
  return new Box3(max.clone().negate(), max)
}
