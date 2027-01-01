import { capabilityOf } from '../registry/registry'
import type { SlotDeclaration } from '../registry/types'
import { isGeneralElement } from '../schema/element-class-names'
import type { AnyNode } from '../schema/types'

export * from './beam'
export * from './block'
export * from './cabinet'
export * from './ceiling'
export * from './column'
export * from './door'
export * from './duct'
export * from './elevator'
export * from './fence'
export * from './lean-to-extension'
export * from './procedural-item'
export * from './ramp'
export * from './roof'
export * from './roof-accessories'
export * from './shelf'
export * from './site'
export * from './slab'
export * from './stair'
export * from './terrain-break'
export * from './wall'
export * from './window'

/**
 * The paintable slots a node exposes — the keys its `slots` may carry. A node
 * built from a script exposes its manifest's slots. Null for a kind that
 * declares none here (an item's slots come from its GLB).
 */
export function nodeSlotDeclarations(node: AnyNode): SlotDeclaration[] | null {
  if (isGeneralElement(node)) return null
  const source = (node as { source?: { manifest?: { slots?: { id: string; label?: string }[] } } })
    .source
  if (source?.manifest?.slots) {
    return source.manifest.slots.map((slot) => ({ slotId: slot.id, label: slot.label ?? slot.id }))
  }
  return capabilityOf(node, 'slots')?.(node) ?? null
}
