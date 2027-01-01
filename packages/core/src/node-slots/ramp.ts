import type { SlotDeclaration } from '../registry/types'

export type RampSlotId = 'surface' | 'edge' | 'retaining'

/** What each part of a ramp wears until it is painted. */
export const RAMP_SLOT_COLORS: Record<RampSlotId, string> = {
  surface: '#aaa69c',
  edge: '#88857e',
  retaining: '#88857e',
}

/** A ramp exposes its roadway, the solid's other faces, and its retaining sides. */
export function rampSlots(): SlotDeclaration[] {
  return [
    { slotId: 'surface', label: 'Surface', default: RAMP_SLOT_COLORS.surface },
    { slotId: 'edge', label: 'Solid edges', default: RAMP_SLOT_COLORS.edge },
    { slotId: 'retaining', label: 'Retaining sides', default: RAMP_SLOT_COLORS.retaining },
  ]
}
