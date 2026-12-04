import { type GeometryContext, type SlabNode } from '@pascal-app/core'
import type { JsonValue } from '@pascal-app/core/geometry'
import {
  type ColorPreset,
  plainGeometryToObject3D,
  type RenderShading,
  registerMaterialCacheCleanup,
} from '@pascal-app/viewer'
import type { Group } from 'three'
import { buildPlainSlabGeometry } from './plain-geometry'

registerMaterialCacheCleanup(() => {}, { rebuild: 'slab' })

/**
 * Slab geometry builder backed by the pure plain-buffer recipe and the viewer's
 * shared material and geometry buffer caches.
 */
export function buildSlabGeometry(
  node: SlabNode,
  ctx?: GeometryContext,
  shading: RenderShading = 'rendered',
  textures = true,
  colorPreset: ColorPreset = 'clay',
  sceneTheme?: string,
): Group {
  const result = buildPlainSlabGeometry({
    node,
    deps: { context: ctx } as unknown as JsonValue,
    detail: 'high',
    depsVersion: 'live',
  })
  return plainGeometryToObject3D(result, node.id, {
    materials: ctx?.materials,
    shading,
    textures,
    colorPreset,
    sceneTheme,
  }) as Group
}
