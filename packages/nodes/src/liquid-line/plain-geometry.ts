import type { PlainGeometryBuilder } from '@pascal-app/core/geometry'
import { finishGeometryDraft } from '../shared/geometry-draft'
import type { RecipeDependencies } from '../shared/recipe-dependencies'
import { buildLiquidLineGeometry } from './recipe'
import type { LiquidLineNode } from './schema'

export const buildPlainLiquidLineGeometry: PlainGeometryBuilder<
  LiquidLineNode,
  RecipeDependencies
> = (input) => {
  const root = buildLiquidLineGeometry(input.node)
  return finishGeometryDraft(root, input, input.node.path[0])
}
