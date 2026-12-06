import type { FenceWithFeatures, GeometryContext } from '@pascal-app/core'
import { type ColorPreset, plainGeometryToObject3D, type RenderShading } from '@pascal-app/viewer'
import type { Group } from 'three'
import { buildPlainFenceGeometry, resolveFenceGeometryDependencies } from './plain-geometry'

/**
 * Fence geometry adapter. Delegates to `buildPlainFenceGeometry` and converts
 * the plain buffers into a scene Group through the shared viewer adapter so
 * identical fences share GPU buffers and resolve materials through the cached
 * viewer material library.
 */
export function buildFenceGeometry(
  node: FenceWithFeatures,
  ctx?: GeometryContext,
  shading: RenderShading = 'rendered',
  textures = true,
  colorPreset: ColorPreset = 'clay',
  sceneTheme?: string,
  mode: 'body' | 'features' = 'body',
): Group {
  const deps = resolveFenceGeometryDependencies(node, ctx, mode)
  const result = buildPlainFenceGeometry({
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
