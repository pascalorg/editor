import type { PlainGeometryBuilder } from '@pascal-app/core/geometry'
import { finishGeometryDraft } from '../shared/geometry-draft'
import type { RecipeDependencies } from '../shared/recipe-dependencies'
import { buildDuctTerminalGeometry } from './recipe'
import type { DuctTerminalNode } from './schema'

export const buildPlainDuctTerminalGeometry: PlainGeometryBuilder<
  DuctTerminalNode,
  RecipeDependencies
> = (input) => {
  const root = buildDuctTerminalGeometry(input.node)
  return finishGeometryDraft(root, input)
}
