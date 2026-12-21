import type { CupolaNode, RoofSegmentNode } from '@pascal-app/core'
import type {
  JsonValue,
  MaterialSlotDescriptor,
  PlainGeometryBuilder,
} from '@pascal-app/core/geometry'
import { groupedGeometryToPlain } from '@pascal-app/viewer/geometry'
import {
  roofAccessorySlotDescriptor,
  slopeSeatedSegmentLocalPose,
} from '../shared/roof-accessory-plain'
import { clipGeometryByHostSegmentTrim, segmentHasTrim } from '../shared/segment-trim-clip'
import { buildCupolaGeometry } from './geometry'

export type CupolaGeometryDeps = {
  segment?: JsonValue
}

const DEFAULT_FALLBACK = { color: '#ffffff', roughness: 0.7, metalness: 0.2 }

export function cupolaMaterialSlots(
  node: Pick<CupolaNode, 'slots' | 'material' | 'materialPreset'>,
): MaterialSlotDescriptor[] {
  return [
    roofAccessorySlotDescriptor('base', node.slots?.base, node, DEFAULT_FALLBACK),
    roofAccessorySlotDescriptor('body', node.slots?.body, node, DEFAULT_FALLBACK),
    roofAccessorySlotDescriptor('roof', node.slots?.roof, node, DEFAULT_FALLBACK),
    roofAccessorySlotDescriptor('louvers', node.slots?.louvers, node, DEFAULT_FALLBACK),
  ]
}

export const buildPlainCupolaGeometry: PlainGeometryBuilder<CupolaNode, CupolaGeometryDeps> = (
  input,
) => {
  const slots = cupolaMaterialSlots(input.node)
  const raw = buildCupolaGeometry(input.node)
  const segment = input.deps?.segment as RoofSegmentNode | undefined
  let active = raw
  if (segment && segmentHasTrim(segment)) {
    const pose = slopeSeatedSegmentLocalPose(input.node.position, input.node.rotation, segment)
    const clipped = clipGeometryByHostSegmentTrim(raw, segment, pose.matrix)
    if (clipped) {
      raw.dispose()
      active = clipped
    }
  }
  try {
    return groupedGeometryToPlain(active, input, slots, () => ({
      surfaceRole: 'roof',
      occluder: true,
    }))
  } finally {
    active.dispose()
  }
}
