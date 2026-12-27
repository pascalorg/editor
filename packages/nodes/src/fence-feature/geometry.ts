import type { FenceFeatureNode, GeometryContext } from '@pascal-app/core'
import { type ColorPreset, plainGeometryToObject3D, type RenderShading } from '@pascal-app/viewer'
import type { Group } from 'three'
import {
  buildPlainFenceFeatureGeometry,
  resolveFenceFeatureGeometryDependencies,
} from './plain-geometry'
import { withFenceGatePose } from './walk-pose'

export function buildFenceFeatureGeometry(
  node: FenceFeatureNode,
  ctx?: GeometryContext,
  shading: RenderShading = 'rendered',
  textures = true,
  colorPreset: ColorPreset = 'clay',
  sceneTheme?: string,
): Group {
  // A gate opened in the walkthrough is drawn at its pose, not its saved angle.
  const shown = withFenceGatePose(node)
  const deps = resolveFenceFeatureGeometryDependencies(shown, ctx)
  const result = buildPlainFenceFeatureGeometry({
    node: shown,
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
