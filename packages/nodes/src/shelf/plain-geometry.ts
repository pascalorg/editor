import type { ShelfNode } from '@pascal-app/core'
import type { PlainGeometryBuilder } from '@pascal-app/core/geometry'
import { finishGeometryDraft } from '../shared/geometry-draft'
import type { RecipeDependencies } from '../shared/recipe-dependencies'
import { buildShelfGeometry } from './recipe'

export const buildPlainShelfGeometry: PlainGeometryBuilder<ShelfNode, RecipeDependencies> = (
  input,
) => finishGeometryDraft(buildShelfGeometry(input.node), input)
