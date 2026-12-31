import type { SlotDeclaration } from '../registry/types'
import type { BeamMaterial, BeamNode } from '../schema/nodes/beam'

export type BeamSlotId = 'body'

/**
 * How each material looks, from the material library: fir for sawn lumber, a weathered grey-brown
 * for treated, the pale veneer of an LVL, the warm laminations of a glulam, steel.
 */
export const BEAM_MATERIAL_LIBRARY_REFS: Record<BeamMaterial, string> = {
  sawn: 'library:wood-woodfine2',
  'pressure-treated': 'library:wood-woodplank19',
  lvl: 'library:wood-woodfine22',
  glulam: 'library:wood-woodfine13',
  steel: 'library:metal-steel',
}

/** A beam is one paintable surface; unpainted, it looks like what it is made of. */
export function beamSlots(node: Pick<BeamNode, 'material'>): SlotDeclaration[] {
  return [{ slotId: 'body', label: 'Beam', default: BEAM_MATERIAL_LIBRARY_REFS[node.material] }]
}
