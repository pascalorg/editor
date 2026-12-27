import type { z } from 'zod'
import { recipeConstruction } from '../construction'
import { isNativeConstruction } from '../element-base-kinds'
import { elementRole } from '../element-classes'
import { BoxVentConstruction, BoxVentNode } from './box-vent'
import { ElementTypeNode } from './element'
import { EyebrowVentConstruction, EyebrowVentNode } from './eyebrow-vent'
import { RidgeVentConstruction, RidgeVentNode } from './ridge-vent'
import { TurbineVentConstruction, TurbineVentNode } from './turbine-vent'

export const roofVentConstructors = {
  'box-vent': BoxVentNode,
  'eyebrow-vent': EyebrowVentNode,
  'ridge-vent': RidgeVentNode,
  'turbine-vent': TurbineVentNode,
}
export const roofVentRecipes = {
  'box-vent': BoxVentConstruction,
  'eyebrow-vent': EyebrowVentConstruction,
  'ridge-vent': RidgeVentConstruction,
  'turbine-vent': TurbineVentConstruction,
}
export type RoofVentRecipe = keyof typeof roofVentRecipes
export const RoofVentNode = recipeConstruction('roof-vent', roofVentRecipes)
export type RoofVentNode = z.infer<typeof RoofVentNode>

export function isRidgeVent(node: unknown): node is RidgeVentNode {
  return (
    isNativeConstruction(node) && node.shapeSource.recipeId === 'ridge-vent' && 'position' in node
  )
}

/** Resolve a stable type id without overwriting an unrelated definition. */
export function roofVentType(
  recipeId: RoofVentRecipe,
  get: (id: string) => unknown,
  types?: Iterable<unknown>,
) {
  const canonical = matchingVentType(get(`element-type_${recipeId}`), recipeId)
  if (canonical) return canonical
  let match: ElementTypeNode | undefined
  if (types)
    for (const type of types) {
      const candidate = matchingVentType(type, recipeId)
      if (candidate && (!match || candidate.id < match.id)) match = candidate
    }
  if (match) return match
  const base = `element-type_${recipeId}` as const
  for (let i = 0; ; i++) {
    const id: ElementTypeNode['id'] = i ? `${base}-${i}` : base
    const existing = get(id)
    if (!existing)
      return ElementTypeNode.parse({
        id,
        bimClass: 'air-terminal',
        predefinedType: 'USERDEFINED',
        name: recipeId[0]!.toUpperCase() + recipeId.slice(1).replace('-', ' '),
        shapeSource: { kind: 'native', recipeId },
      })
    const candidate = matchingVentType(existing, recipeId)
    if (candidate) return candidate
  }
}
export function matchingVentType(value: unknown, recipeId: string): ElementTypeNode | undefined {
  return isNativeConstruction(value) &&
    value.shapeSource.recipeId === recipeId &&
    'type' in value &&
    elementRole(value) === 'definition' &&
    'bimClass' in value &&
    value.bimClass === 'air-terminal'
    ? (value as ElementTypeNode)
    : undefined
}
