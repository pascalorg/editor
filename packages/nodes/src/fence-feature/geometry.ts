import type { FenceFeatureNode, GeometryContext } from '@pascal-app/core'
import { type ColorPreset, plainGeometryToObject3D, type RenderShading } from '@pascal-app/viewer'
import type { Group } from 'three'
import {
  buildPlainFenceFeatureGeometry,
  resolveFenceFeatureGeometryDependencies,
} from './plain-geometry'

export function buildFenceFeatureGeometry(
  node: FenceFeatureNode,
  ctx?: GeometryContext,
  shading: RenderShading = 'rendered',
  textures = true,
  colorPreset: ColorPreset = 'clay',
  sceneTheme?: string,
): Group {
  const deps = resolveFenceFeatureGeometryDependencies(node, ctx)
  const result = buildPlainFenceFeatureGeometry({
    node,
    detail: 'high',
    deps,
    depsVersion: 'inline',
  })
  return plainGeometryToObject3D(result, node.id, {
    materials: ctx?.materials,
    shading,
    textures,
    colorPreset,
    sceneTheme,
  })
}
