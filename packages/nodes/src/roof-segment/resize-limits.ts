import { MIN_ROOF_SEGMENT_DIMENSION, type RoofSegmentNode } from '@pascal-app/core'

// An imported plane can be a small infill at a ridge. Applying the generated
// roof minimum to such a patch makes even a zero-distance drag enlarge it.
export function roofResizeMinimum(node: RoofSegmentNode) {
  return node.fittedSurface && node.roofType === 'shed' && node.roofSystem !== 'glazed'
    ? Math.min(0.01, node.fittedSurface.width, node.fittedSurface.depth)
    : MIN_ROOF_SEGMENT_DIMENSION
}
