import {
  getEffectiveStairSurfaceMaterial,
  STAIR_BODY_SLOT_DEFAULT,
  STAIR_RAILING_SLOT_DEFAULT,
  STAIR_TREADS_SLOT_DEFAULT,
  type StairNode,
  type StairSegmentNode,
} from '@pascal-app/core'
import type { MaterialSlotDescriptor } from '@pascal-app/core/geometry'
export function stairMaterialSlots(
  stair?: StairNode,
  segment?: StairSegmentNode,
): MaterialSlotDescriptor[] {
  return (['treads', 'body', 'railing', 'infill'] as const).map((slotId, i) => {
    const spec =
      stair && i < 3
        ? getEffectiveStairSurfaceMaterial(stair, i === 0 ? 'tread' : i === 1 ? 'side' : 'railing')
        : undefined
    const override =
      i < 2 && segment && (segment.material !== undefined || segment.materialPreset !== undefined)
        ? segment
        : undefined
    return {
      slotId,
      materialRef:
        (i < 2 ? segment?.slots?.[slotId as 'treads' | 'body'] : undefined) ??
        (!override ? stair?.slots?.[slotId] : undefined),
      material: override ? override.material : spec?.material,
      presetRef: override ? override.materialPreset : spec?.materialPreset,
      defaultRef: [
        STAIR_TREADS_SLOT_DEFAULT,
        STAIR_BODY_SLOT_DEFAULT,
        STAIR_RAILING_SLOT_DEFAULT,
        'library:preset-glass',
      ][i],
      surfaceRole: 'joinery',
      shader: 'default',
    }
  })
}
