import { type AnyNode, isNativeDoor } from '@pascal-app/core'
import type { Box3 } from 'three'
import { openingReach } from '../shared/opening-reach'

/** A door with its sidelights and transom, in any pose of its leaves. */
export function doorInteractBounds(node: AnyNode): Box3 | null {
  if (!isNativeDoor(node)) return null
  const { width, height, sidelightLeft = 0, sidelightRight = 0, transomHeight = 0 } = node
  return openingReach(width + sidelightLeft + sidelightRight, height + transomHeight)
}
