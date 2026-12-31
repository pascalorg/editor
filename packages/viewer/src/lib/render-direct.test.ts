// @ts-expect-error — bun:test is provided by the Bun runtime; viewer does not
// depend on @types/bun so the import type is unresolved at compile time.
import { describe, expect, test } from 'bun:test'
import { Color, Group, Mesh, PerspectiveCamera, Scene } from 'three'
import { OVERLAY_LAYER, SCENE_LAYER } from './layers'
import { renderDirect } from './render-direct'

type Draw = { background: unknown; backgroundNode: unknown; mask: number; autoClear: boolean }

function recordingRenderer(scene: Scene & { backgroundNode?: unknown }, camera: PerspectiveCamera) {
  const draws: Draw[] = []
  const renderer = {
    autoClear: true,
    clearDepth: () => {},
    render: () => {
      draws.push({
        background: scene.background,
        backgroundNode: scene.backgroundNode,
        mask: camera.layers.mask,
        autoClear: renderer.autoClear,
      })
    },
  }
  return { renderer, draws }
}

describe('renderDirect', () => {
  test('skips the empty pass but observes nested overlays and custom callbacks', () => {
    const scene = new Scene()
    const camera = new PerspectiveCamera()
    const { renderer, draws } = recordingRenderer(scene, camera)
    let clears = 0
    renderer.clearDepth = () => {
      clears++
    }
    const group = new Group()
    const mesh = new Mesh()
    scene.add(group)
    group.add(mesh)
    const draw = () => {
      draws.length = 0
      renderDirect(renderer, scene, camera)
      return draws.length
    }
    expect(draw()).toBe(1)
    expect(clears).toBe(0)
    mesh.layers.set(OVERLAY_LAYER)
    expect(draw()).toBe(2)
    expect(clears).toBe(1)
    group.visible = false
    expect(draw()).toBe(1)
    scene.onBeforeRender = () => {}
    expect(draw()).toBe(2)
    expect(camera.layers.mask).toBe(1 << SCENE_LAYER)
  })

  test('draws the background under the scene, not over it with the overlays', () => {
    const scene = new Scene() as Scene & { backgroundNode?: unknown }
    const overlay = new Mesh()
    overlay.layers.set(OVERLAY_LAYER)
    scene.add(overlay)
    const sky = new Color(0x88aacc)
    const skyNode = { isNode: true }
    scene.background = sky
    scene.backgroundNode = skyNode
    const camera = new PerspectiveCamera()
    camera.layers.enable(OVERLAY_LAYER)
    const { renderer, draws } = recordingRenderer(scene, camera)

    renderDirect(renderer, scene, camera)

    expect(draws).toHaveLength(2)
    const [scenePass, overlayPass] = draws
    expect(scenePass?.background).toBe(sky)
    expect(scenePass?.backgroundNode).toBe(skyNode)
    expect(scenePass?.mask).toBe(1 << SCENE_LAYER)
    expect(scenePass?.autoClear).toBe(true)
    expect(overlayPass?.background).toBeNull()
    expect(overlayPass?.backgroundNode).toBeNull()
    expect(overlayPass?.mask).toBe(1 << OVERLAY_LAYER)
    expect(overlayPass?.autoClear).toBe(false)
  })

  test('puts the background, layers and autoClear back, also when a draw throws', () => {
    const scene = new Scene() as Scene & { backgroundNode?: unknown }
    const overlay = new Mesh()
    overlay.layers.set(OVERLAY_LAYER)
    scene.add(overlay)
    const sky = new Color(0x88aacc)
    const skyNode = { isNode: true }
    scene.background = sky
    scene.backgroundNode = skyNode
    const camera = new PerspectiveCamera()
    camera.layers.enable(OVERLAY_LAYER)
    const mask = camera.layers.mask
    let calls = 0
    const renderer = {
      autoClear: true,
      clearDepth: () => {},
      render: () => {
        calls++
        if (calls === 2) throw new Error('lost context')
      },
    }

    expect(() => renderDirect(renderer, scene, camera)).toThrow('lost context')

    expect(scene.background).toBe(sky)
    expect(scene.backgroundNode).toBe(skyNode)
    expect(camera.layers.mask).toBe(mask)
    expect(renderer.autoClear).toBe(true)
  })
})
