import type { PlainGeometryBuilder } from '@pascal-app/core/geometry'
import { finishGeometryDraft } from '../shared/geometry-draft'
import type { RecipeDependencies } from '../shared/recipe-dependencies'
import { buildHvacEquipmentGeometry } from './recipe'
import type { HvacEquipmentNode } from './schema'

export const buildPlainHvacEquipmentGeometry: PlainGeometryBuilder<
  HvacEquipmentNode,
  RecipeDependencies
> = (input) => {
  const root = buildHvacEquipmentGeometry(input.node)
  return finishGeometryDraft(root, input)
}
