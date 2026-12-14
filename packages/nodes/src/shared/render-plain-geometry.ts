import type { AnyNode, GeometryContext } from '@pascal-app/core'
import type { PlainGeometryBuilder } from '@pascal-app/core/geometry'
import { type ColorPreset, plainGeometryToObject3D, type RenderShading } from '@pascal-app/viewer'
import { type RecipeDependencies, resolveRecipeDependencies } from './recipe-dependencies'

export function renderPlainGeometry<N extends AnyNode>(
  builder: PlainGeometryBuilder<N, RecipeDependencies>,
) {
  return (
    node: N,
    ctx?: Partial<GeometryContext>,
    shading: RenderShading = 'rendered',
    textures = true,
    colorPreset: ColorPreset = 'clay',
    sceneTheme?: string,
  ) =>
    plainGeometryToObject3D(
      builder({
        node,
        detail: 'high',
        deps: resolveRecipeDependencies(node, ctx),
        depsVersion: 'inline',
      }),
      node.id,
      { materials: ctx?.materials, shading, textures, colorPreset, sceneTheme },
    )
}
