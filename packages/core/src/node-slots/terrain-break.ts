import type { SlotDeclaration } from '../registry/types'

export type TerrainBreakSlotId = 'face'

/** A TerrainBreak exposes its vertical/battered face for painting. */
export function terrainBreakSlots(): SlotDeclaration[] {
  return [{ slotId: 'face', label: 'Face' }]
}
