import type { Camera, Scene } from 'three'
import { OVERLAY_LAYER } from './layers'

type DirectRenderer = {
  autoClear: boolean
  render(scene: Scene, camera: Camera): unknown
  clearDepth(): unknown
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
