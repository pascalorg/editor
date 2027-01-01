import { createSlotPaintCapability, previewSlotByUserData } from '../shared/slot-paint'

export const beamPaint = createSlotPaintCapability({
  resolveRole: ({ hitObject }) => {
    const slotId = hitObject?.userData?.slotId
    return typeof slotId === 'string' ? slotId : null
  },
  applyPreview: previewSlotByUserData,
})
