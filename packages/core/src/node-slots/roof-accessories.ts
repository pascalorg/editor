import type { SlotDeclaration } from '../registry/types'
import { elementBaseKind, isNativeConstruction } from '../schema/element-base-kinds'
import type { AnyNode } from '../schema/types'

const ACCESSORY_DEFAULT = 'library:preset-softwhite'
export const CUPOLA_LOUVERS_DEFAULT = 'library:preset-metal'

export function boxVentSlots(): SlotDeclaration[] {
  return [
    { slotId: 'base', label: 'Base', default: ACCESSORY_DEFAULT },
    { slotId: 'top', label: 'Top', default: ACCESSORY_DEFAULT },
  ]
}

export function cupolaSlots(): SlotDeclaration[] {
  return [
    { slotId: 'base', label: 'Base', default: ACCESSORY_DEFAULT },
    { slotId: 'body', label: 'Body', default: ACCESSORY_DEFAULT },
    { slotId: 'roof', label: 'Roof', default: ACCESSORY_DEFAULT },
    { slotId: 'louvers', label: 'Louvers', default: CUPOLA_LOUVERS_DEFAULT },
  ]
}

export function eyebrowVentSlots(): SlotDeclaration[] {
  return [
    { slotId: 'hood', label: 'Hood', default: ACCESSORY_DEFAULT },
    { slotId: 'front', label: 'Louvers', default: ACCESSORY_DEFAULT },
  ]
}

export function turbineVentSlots(): SlotDeclaration[] {
  return [
    { slotId: 'base', label: 'Base', default: ACCESSORY_DEFAULT },
    { slotId: 'head', label: 'Head', default: ACCESSORY_DEFAULT },
  ]
}

export function gutterSlots(): SlotDeclaration[] {
  return [{ slotId: 'gutter', label: 'Gutter', default: ACCESSORY_DEFAULT }]
}

export function downspoutSlots(): SlotDeclaration[] {
  return [{ slotId: 'surface', label: 'Surface', default: ACCESSORY_DEFAULT }]
}

const recipeSlots: Record<string, () => SlotDeclaration[] | null> = {
  'box-vent': boxVentSlots,
  'eyebrow-vent': eyebrowVentSlots,
  'turbine-vent': turbineVentSlots,
  'ridge-vent': () => [{ slotId: 'surface', label: 'Surface' }],
}
export function nativeAccessorySlots(node: AnyNode) {
  if (!isNativeConstruction(node) || elementBaseKind(node.type)?.frame !== 'feature') return null
  const { recipeId } = node.shapeSource
  return Object.hasOwn(recipeSlots, recipeId) ? recipeSlots[recipeId]!() : null
}
