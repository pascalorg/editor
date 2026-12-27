import type { DoorNode, WindowNode } from '../schema'
import { getDoorOpeningSize } from './door-opening'
import { getOpeningCutoutBottomPadding } from './opening-cutout'

type WallHeightInput =
  | { kind: 'prism'; bottom: number; top: number }
  | { kind: 'base-cutout'; bottom: number; top: number; slopeExtension?: number }
  | {
      kind: 'opening'
      opening: DoorNode | WindowNode
      datum: number
      bottom: number
      /** Wall-local ceiling of the opening cut. */
      top: number
    }

/**
 * The wall builder's vertical recipe and its resulting Float32 world bounds.
 * ExtrudeGeometry rounds depth before translation; opening profiles round their
 * coordinates directly. Keep both orders here, including the prism's translate guard.
 * Input elevations are level-local; worldBase places that level in the building.
 */
export function wallGeometryHeights(input: WallHeightInput, elevation = 0, worldBase = 0) {
  let bottom = input.bottom - elevation
  let top = input.top - elevation
  let depth: number
  let translateY: number
  if (input.kind === 'opening') {
    bottom -= getOpeningCutoutBottomPadding(input.opening, bottom)
    top = Math.min(
      input.opening.position[1] +
        input.datum -
        elevation -
        input.opening.height / 2 +
        getDoorOpeningSize(input.opening).height,
      input.top,
    )
    depth = top - bottom
    translateY = 0
  } else if (input.kind === 'base-cutout') {
    bottom = bottom - 0.01 - (input.slopeExtension ?? 0)
    depth = top - bottom
    translateY = bottom
  } else {
    depth = input.top - input.bottom
    translateY = Math.abs(bottom) > 1e-9 ? bottom : 0
  }
  const origin = worldBase + elevation
  return {
    bottom,
    top,
    depth,
    translateY,
    worldBottom: origin + Math.fround(input.kind === 'opening' ? bottom : translateY),
    worldTop:
      origin +
      (input.kind === 'opening' ? Math.fround(top) : Math.fround(Math.fround(depth) + translateY)),
  }
}
