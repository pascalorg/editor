import type { Camera, Object3D, Scene } from 'three'
import { hasRenderCallbacks, onlyCullingHooks } from './layer-pass'
import { OVERLAY_LAYER } from './layers'

type DirectRenderer = {
  xr?: { isPresenting?: boolean }
  autoClear: boolean
  render(scene: Scene, camera: Camera): unknown
  clearDepth(): unknown
}

// Direct rendering runs without the pipeline's layer index. Check after the main
// draw because a callback can attach a new overlay. Layers never inherit.
function hasOverlay(object: Object3D): boolean {
  if (!object.visible) return false
  if (
    object.layers.isEnabled(OVERLAY_LAYER) &&
    ('material' in object || 'isLOD' in object || ('isLight' in object && object.castShadow))
  )
    return true
  for (const child of object.children) if (hasOverlay(child)) return true
  return false
}

/**
 * The frame without the post-processing pipeline (no WebGPU, or the pipeline failed): the scene
 * draws without the overlay layer, then overlays (selection highlights, room assemblies) draw over
 * it with no scene-depth test, like the composite, whether or not the camera already enables that
 * layer.
 *
 * The overlay draw leaves the scene's background out. A renderer draws the background on every
 * `render`, and after `clearDepth` it passes the depth test everywhere, so it would paint over the
 * scene and leave only the overlays on the sky.
 */
export function renderDirect(renderer: DirectRenderer, scene: Scene, camera: Camera): void {
  const mask = camera.layers.mask
  const autoClear = renderer.autoClear
  const sceneNodes = scene as Scene & { backgroundNode?: unknown }
  const background = scene.background
  const backgroundNode = sceneNodes.backgroundNode
  try {
    camera.layers.disable(OVERLAY_LAYER)
    renderer.render(scene, camera)
    if (
      !renderer.xr?.isPresenting &&
      !('isArrayCamera' in camera) &&
      (!hasRenderCallbacks(scene) || onlyCullingHooks(scene)) &&
      !hasOverlay(scene)
    )
      return
    camera.layers.set(OVERLAY_LAYER)
    renderer.autoClear = false
    renderer.clearDepth()
    scene.background = null
    sceneNodes.backgroundNode = null
    renderer.render(scene, camera)
  } finally {
    camera.layers.mask = mask
    renderer.autoClear = autoClear
    scene.background = background
    sceneNodes.backgroundNode = backgroundNode
  }
}
