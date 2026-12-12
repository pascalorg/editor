import type { SurfaceBinding } from '@pascal-app/core'

/** Legacy roof geometry reads its segment reference alongside the canonical binding. */
export function roofBindingFields(node: { surfaceBinding?: SurfaceBinding }) {
  return { roofSegmentId: node.surfaceBinding?.target }
}
