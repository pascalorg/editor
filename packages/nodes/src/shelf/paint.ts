import type { ShelfNode } from '@pascal-app/core'
import { createSlotPaintCapability, previewGeometrySlot } from '../shared/slot-paint'

type ShelfSlotUserData = {
  slotId?: string | null
}

export const shelfPaint = createSlotPaintCapability({
  resolveRole: ({ hitObject }) => {
    const slotId = (hitObject?.userData as ShelfSlotUserData | undefined)?.slotId
    return typeof slotId === 'string' ? slotId : null
  },
  applyPreview: previewGeometrySlot,
  legacyEffective: (node) => {
    const shelf = node as ShelfNode
    // No (or dangling) slot ref — surface the legacy whole-shelf paint the
    // geometry builder still falls back to, so the picker matches what renders.
    return shelf.materialPreset || shelf.material
      ? { material: shelf.material, materialPreset: shelf.materialPreset }
      : null
  },
})
