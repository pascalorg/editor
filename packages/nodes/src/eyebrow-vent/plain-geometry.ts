import type { EyebrowVentNode, RoofSegmentNode } from '@pascal-app/core'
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
import { buildEyebrowVentGeometry } from './geometry'

export type EyebrowVentGeometryDeps = {
  segment?: JsonValue
}

const DEFAULT_FALLBACK = { color: '#ffffff', roughness: 0.7, metalness: 0.2 }

export function eyebrowVentMaterialSlots(
  node: Pick<EyebrowVentNode, 'slots' | 'material' | 'materialPreset'>,
): MaterialSlotDescriptor[] {
  return [
    roofAccessorySlotDescriptor('hood', node.slots?.hood, node, DEFAULT_FALLBACK),
    roofAccessorySlotDescriptor('front', node.slots?.front, node, DEFAULT_FALLBACK),
  ]
}

export const buildPlainEyebrowVentGeometry: PlainGeometryBuilder<
  EyebrowVentNode,
  EyebrowVentGeometryDeps
> = (input) => {
  const slots = eyebrowVentMaterialSlots(input.node)
  const raw = buildEyebrowVentGeometry(input.node)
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
