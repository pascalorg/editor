import type { PlainGeometryBuilder } from '@pascal-app/core/geometry'
import { finishGeometryDraft } from '../shared/geometry-draft'
import type { RecipeDependencies } from '../shared/recipe-dependencies'
import { buildLinesetGeometry } from './recipe'
import type { LinesetNode } from './schema'

export const buildPlainLinesetGeometry: PlainGeometryBuilder<LinesetNode, RecipeDependencies> = (
  input,
) => {
  const root = buildLinesetGeometry(input.node)
  return finishGeometryDraft(root, input, input.node.path[0])
}
