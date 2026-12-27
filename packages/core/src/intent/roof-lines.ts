import type { RoofSurfaceLine } from '../node-behaviors/roof-segment-lines'
import { surfaceHostOf } from '../registry/surface-host'
import type { AnyNode } from '../schema/types'

export * from '../node-behaviors/roof-segment-lines'

/** Semantic line identities are independent of tessellation and survive host edits. */
export function roofSurfaceLines(segment: AnyNode): RoofSurfaceLine[] {
  return surfaceHostOf(segment)?.lines?.(segment) ?? []
}
