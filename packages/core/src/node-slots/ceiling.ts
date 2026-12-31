import type { SlotDeclaration } from '../registry/types'
import type { CeilingNode } from '../schema/nodes/ceiling'

export type CeilingSlotId = 'surface' | 'ribs'

/** Slot, paint role and part id of the arches under a ribbed barrel vault. */
export const CEILING_RIBS_ROLE = 'ribs'

// Soft white — the default underside colour for an unpainted ceiling. (A
// ceiling renders flat-tinted, so this is a colour, not a `library:` finish.)
export const CEILING_SLOT_DEFAULT_COLOR = '#f2eee6'
export const CEILING_RIBS_SLOT_DEFAULT = 'library:wood-woodfine1'

/** A ceiling exposes its underside, and the ribs of a barrel vault when it has some. */
export function ceilingSlots(node?: Pick<CeilingNode, 'vault'>): SlotDeclaration[] {
  const slots: SlotDeclaration[] = [
    { slotId: 'surface', label: 'Surface', default: CEILING_SLOT_DEFAULT_COLOR },
  ]
  if (node?.vault?.kind === 'barrel' && node.vault.ribs)
    slots.push({ slotId: CEILING_RIBS_ROLE, label: 'Ribs', default: CEILING_RIBS_SLOT_DEFAULT })
  return slots
}
