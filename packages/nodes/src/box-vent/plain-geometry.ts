import type { BoxVentNode, RoofSegmentNode } from '@pascal-app/core'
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
import { buildBoxVentGeometry } from './geometry'

export type BoxVentGeometryDeps = {
  segment?: JsonValue
}

const DEFAULT_FALLBACK = { color: '#ffffff', roughness: 0.85, metalness: 0.1 }

export function boxVentMaterialSlots(
  node: Pick<BoxVentNode, 'slots' | 'material' | 'materialPreset'>,
): MaterialSlotDescriptor[] {
  return [
    roofAccessorySlotDescriptor('base', node.slots?.base, node, DEFAULT_FALLBACK),
    roofAccessorySlotDescriptor('top', node.slots?.top, node, DEFAULT_FALLBACK),
  ]
}

export const buildPlainBoxVentGeometry: PlainGeometryBuilder<BoxVentNode, BoxVentGeometryDeps> = (
  input,
) => {
  const slots = boxVentMaterialSlots(input.node)
  const raw = buildBoxVentGeometry(input.node)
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
