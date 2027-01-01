import { type AnyNode, isNativeWindow } from '@pascal-app/core'
import type { Box3 } from 'three'
import { openingReach } from '../shared/opening-reach'

/** A window with its shutters, in any pose of its sashes. */
export function windowInteractBounds(node: AnyNode): Box3 | null {
  if (!isNativeWindow(node)) return null
  return openingReach(node.width + (node.shutterWidth ?? node.width), node.height)
}
