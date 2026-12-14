import type { CabinetModuleNode, CabinetNode } from '@pascal-app/core'
import type { PlainGeometryBuilder } from '@pascal-app/core/geometry'
import { finishGeometryDraft } from '../shared/geometry-draft'
import { type RecipeDependencies, recipeContext } from '../shared/recipe-dependencies'
import { buildCabinetGeometry } from './recipe'

export const buildPlainCabinetGeometry: PlainGeometryBuilder<
  CabinetNode | CabinetModuleNode,
  RecipeDependencies
> = (input) =>
  finishGeometryDraft(
    buildCabinetGeometry(input.node, recipeContext(input.node, input.deps)),
    input,
  )
