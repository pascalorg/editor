import { CEILING_RIBS_ROLE, CEILING_RIBS_SLOT_DEFAULT, type CeilingNode } from '@pascal-app/core'
import type { MaterialSlotDescriptor } from '@pascal-app/core/geometry'

/** The slot of a ribbed barrel's ribs; none on any other ceiling. */
export function ceilingRibsSlots(node: CeilingNode): MaterialSlotDescriptor[] {
  if (node.vault?.kind !== 'barrel' || !node.vault.ribs) return []
  return [
    {
      slotId: CEILING_RIBS_ROLE,
      surfaceRole: 'ceiling',
      materialRef: node.slots?.ribs,
      defaultRef: CEILING_RIBS_SLOT_DEFAULT,
    },
  ]
}

/** How the ribs' one part is drawn: they face the room, unlike the underside they hang from. */
export const CEILING_RIBS_PART = {
  partId: CEILING_RIBS_ROLE,
  name: CEILING_RIBS_ROLE,
  materialSlot: CEILING_RIBS_ROLE,
  side: 'front' as const,
  userData: { paintRole: CEILING_RIBS_ROLE, __fromGeometry: true },
}
