import type { BlockNode } from '@pascal-app/core'
import type { PlainGeometryBuilder } from '@pascal-app/core/geometry'
import { finishGeometryDraft } from '../shared/geometry-draft'
import type { RecipeDependencies } from '../shared/recipe-dependencies'
import { buildBlockGeometry } from './recipe'
export const buildPlainBlockGeometry: PlainGeometryBuilder<BlockNode, RecipeDependencies> = (
  input,
) => finishGeometryDraft(buildBlockGeometry(input.node), input)
