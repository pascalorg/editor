import { MIN_ROOF_SEGMENT_DIMENSION, type RoofSegmentNode } from '@pascal-app/core'

/** A measured sheet drawn as it is. It applies to an unglazed shed plane only. */
export const isFittedPlane = (
  node: Pick<RoofSegmentNode, 'fittedSurface' | 'roofType' | 'roofSystem'>,
) => !!node.fittedSurface && node.roofType === 'shed' && node.roofSystem !== 'glazed'

// An imported plane can be a small infill at a ridge. Applying the generated
// roof minimum to such a patch makes even a zero-distance drag enlarge it.
export function roofResizeMinimum(node: RoofSegmentNode) {
  return isFittedPlane(node)
    ? Math.min(0.01, node.fittedSurface!.width, node.fittedSurface!.depth)
    : MIN_ROOF_SEGMENT_DIMENSION
}
