import type { PlainGeometryBuilder } from '@pascal-app/core/geometry'
import { finishGeometryDraft } from '../shared/geometry-draft'
import type { RecipeDependencies } from '../shared/recipe-dependencies'
import { buildPipeFittingGeometry } from './recipe'
import type { PipeFittingNode } from './schema'

export const buildPlainPipeFittingGeometry: PlainGeometryBuilder<
  PipeFittingNode,
  RecipeDependencies
> = (input) => {
  const root = buildPipeFittingGeometry(input.node)
  return finishGeometryDraft(root, input)
}
