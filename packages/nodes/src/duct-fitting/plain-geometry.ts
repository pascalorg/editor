import type { PlainGeometryBuilder } from '@pascal-app/core/geometry'
import { finishGeometryDraft } from '../shared/geometry-draft'
import type { RecipeDependencies } from '../shared/recipe-dependencies'
import { buildDuctFittingGeometry } from './recipe'
import type { DuctFittingNode } from './schema'

export const buildPlainDuctFittingGeometry: PlainGeometryBuilder<
  DuctFittingNode,
  RecipeDependencies
> = (input) => {
  const root = buildDuctFittingGeometry(input.node)
  return finishGeometryDraft(root, input)
}
