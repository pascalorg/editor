import { type AnyNode, isNativeSlab } from '@pascal-app/core'
import type { WalkFloor } from '@pascal-app/viewer'

/** The plate that is stood on, open where a hole is no shaft: every storey of a tower has those. */
export function slabWalkFloor(node: AnyNode): WalkFloor | null {
  if (!isNativeSlab(node) || node.polygon.length < 3) return null
  const { polygon: outline, holes, holeMetadata } = node
  const open = holes.some((_, i) => {
    const source = holeMetadata?.[i]?.source
    return source !== 'elevator' && source !== 'stair'
  })
  return { plate: { outline, holes }, open }
}
