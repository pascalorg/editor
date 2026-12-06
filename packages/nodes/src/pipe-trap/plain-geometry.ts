import type { PlainGeometryBuilder } from '@pascal-app/core/geometry'
import { finishGeometryDraft } from '../shared/geometry-draft'
import type { RecipeDependencies } from '../shared/recipe-dependencies'
import { buildPipeTrapGeometry } from './recipe'
import type { PipeTrapNode } from './schema'

export const buildPlainPipeTrapGeometry: PlainGeometryBuilder<PipeTrapNode, RecipeDependencies> = (
  input,
) => {
  const root = buildPipeTrapGeometry(input.node)
  return finishGeometryDraft(root, input)
}
