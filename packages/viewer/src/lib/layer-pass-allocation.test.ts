import { expect, test } from 'bun:test'
import {
  BoxGeometry,
  Group,
  Layers,
  Mesh,
  MeshBasicMaterial,
  Object3D,
  PerspectiveCamera,
  PointLight,
  RenderTarget,
  Scene,
} from 'three'
import { type NodeFrame, PassNode, RenderPipeline } from 'three/webgpu'
import { createRecordedRenderer } from '../engine/__tests__/gpu-recorder'
import {
  getLayoutRevision,
  LAYER_RELEASE_FRAMES,
  LayerPassIndex,
  LayerPassNode,
} from './layer-pass'
import { OVERLAY_LAYER, SCENE_LAYER } from './layers'

const WIDTH = 1440
const HEIGHT = 810
/** 4x colour, its resolve and 4x depth: 8 bytes a colour sample, 4 a depth sample. */
const attachmentBytes = (width: number, height: number) => width * height * (4 * 8 + 8 + 4 * 4)
const FULL_SIZE = `${WIDTH}/${HEIGHT}`
const FULL = attachmentBytes(WIDTH, HEIGHT)
/** three creates no texture without a size, so the composite reads one pixel. */
const PLACEHOLDER = attachmentBytes(1, 1)

const only = (layer: number) => {
  const layers = new Layers()
  layers.set(layer)
  return layers
}

/** A viewer frame over an instrumented device: a beauty pass and one layer over it. */
async function viewer({ callbacks = true } = {}) {
  const { gpu, renderer } = await createRecordedRenderer({ antialias: true })
  renderer.setSize(WIDTH, HEIGHT, false)
  renderer.setClearColor(0x000000, 0)
  const live = new Map<object, number>()
  let created = 0
  const { createTexture } = gpu.device
  gpu.device.createTexture = (descriptor: any) => {
    const texture = createTexture(descriptor)
    if (!/^(PascalLayer|depth)/.test(descriptor.label ?? '')) return texture
    const { width, height } = descriptor.size
    const bytes = descriptor.format === 'rgba16float' ? 8 : 4
    live.set(texture, width * height * (descriptor.sampleCount ?? 1) * bytes)
    created++
    const { destroy } = texture
    texture.destroy = () => {
      live.delete(texture)
      destroy()
    }
    return texture
  }

  const scene = new Scene()
  const camera = new PerspectiveCamera(50, WIDTH / HEIGHT)
  camera.position.z = 5
  camera.updateMatrixWorld()
  if (callbacks) scene.onBeforeRender = () => {}
  const gizmo = new Mesh(new BoxGeometry(), new MeshBasicMaterial({ color: 0xff0000 }))
  gizmo.layers.set(OVERLAY_LAYER)
  gizmo.visible = false
  scene.add(gizmo)
  const index = new LayerPassIndex(scene, [OVERLAY_LAYER])
  // One sample and no depth texture, so that the only attachments counted are the layer's.
  const beauty = new PassNode(PassNode.COLOR, scene, camera, { samples: 0, depthBuffer: false })
  beauty.setLayers(only(SCENE_LAYER))
  const layer = new LayerPassNode(index, camera, OVERLAY_LAYER, beauty)
  layer.setLayers(only(OVERLAY_LAYER))
  const pipeline = new RenderPipeline(renderer, beauty.add(layer))
  const canvas = new RenderTarget(WIDTH, HEIGHT, { depthBuffer: false })
  renderer.setRenderTarget(canvas)
  const { nodeFrame } = (renderer as unknown as { _nodes: { nodeFrame: NodeFrame } })._nodes
  const frame = () => {
    nodeFrame.update()
    created = 0
    gpu.take()
    pipeline.render()
    const lines = gpu.take().submissions.flat()
    return {
      bytes: [...live.values()].reduce((sum, bytes) => sum + bytes, 0),
      created,
      /** The size of the layer's target in each of its passes: the only 4x ones. */
      passes: lines.flatMap(
        (line) => line.match(/^pass texture rgba16float\/(\d+\/\d+)\/1\/4 /)?.[1] ?? [],
      ),
      /** For each draw of the box, the part of the target it is limited to: '' is all of it. */
      draws: lines
        .filter((line) => line.startsWith('drawIndexed\n  36,1,'))
        .map((line) => line.slice(line.lastIndexOf('\n')).trim()),
    }
  }
  const dispose = () => {
    pipeline.dispose()
    canvas.dispose()
    layer.dispose()
    beauty.dispose()
    index.dispose()
  }
  return { scene, gizmo, layer, beauty, frame, live, dispose }
}

for (const callbacks of [false, true])
  test(`an empty layer has no attachments of the drawing size until its first draw, ${callbacks ? 'with' : 'without'} scene callbacks`, async () => {
    const { gizmo, frame, live, dispose } = await viewer({ callbacks })
    expect(live.size).toBe(0)
    for (let i = 0; i < 5; i++) expect(frame()).toMatchObject({ bytes: PLACEHOLDER, draws: [] })
    gizmo.visible = true
    expect(frame()).toEqual({ bytes: FULL, created: 3, passes: [FULL_SIZE], draws: [''] })
    expect(frame()).toMatchObject({ bytes: FULL, created: 0, draws: [''] })
    dispose()
    expect(live.size).toBe(0)
  })

test('a layer gives its attachments back once it has stayed empty, not at the first empty frame', async () => {
  const { gizmo, frame, dispose } = await viewer()
  gizmo.visible = true
  frame()
  for (let hover = 0; hover < 2; hover++) {
    gizmo.visible = false
    for (let i = 1; i < LAYER_RELEASE_FRAMES; i++)
      expect(frame()).toMatchObject({ bytes: FULL, created: 0, draws: [] })
    if (hover === 0) {
      gizmo.visible = true
      expect(frame()).toMatchObject({ bytes: FULL, created: 0, draws: [''] })
    }
  }
  expect(frame()).toMatchObject({ bytes: PLACEHOLDER, draws: [] })
  gizmo.visible = true
  expect(frame()).toMatchObject({ bytes: FULL, draws: [''] })
  dispose()
})

test('what a scene callback adds to a released layer is drawn at full size in the same frame', async () => {
  const { scene, gizmo, layer, frame, dispose } = await viewer()
  expect(frame().bytes).toBe(PLACEHOLDER)
  let renders = 0
  scene.onBeforeRender = (_renderer, _scene, camera) => {
    if (!camera.layers.isEnabled(OVERLAY_LAYER)) return
    renders++
    gizmo.visible = true
  }
  expect(frame()).toMatchObject({ bytes: FULL, passes: ['1/1', FULL_SIZE], draws: [''] })
  expect(renders).toBe(2)
  expect(frame()).toMatchObject({ bytes: FULL, created: 0, draws: [''] })
  expect(renders).toBe(3)
  expect(layer.scene).not.toBe(scene)
  dispose()
})

test('a layer that a scene callback fills for the length of its render keeps its attachments', async () => {
  const { scene, gizmo, frame, dispose } = await viewer()
  scene.onBeforeRender = (_renderer, _scene, camera) => {
    if (camera.layers.isEnabled(OVERLAY_LAYER)) gizmo.visible = true
  }
  scene.onAfterRender = () => {
    gizmo.visible = false
  }
  expect(frame()).toMatchObject({ bytes: FULL, draws: [''] })
  for (let i = 0; i < LAYER_RELEASE_FRAMES + 5; i++)
    expect(frame()).toMatchObject({ bytes: FULL, created: 0, passes: [FULL_SIZE], draws: [''] })
  dispose()
})

test('dynamic resolution neither wakes an empty layer nor rounds its placeholder to nothing', async () => {
  const { gizmo, layer, frame, dispose } = await viewer()
  layer.setResolutionScale(0.5)
  expect(frame()).toMatchObject({ bytes: PLACEHOLDER, draws: [] })
  gizmo.visible = true
  expect(frame()).toMatchObject({ bytes: attachmentBytes(WIDTH / 2, HEIGHT / 2), draws: [''] })
  layer.setResolutionScale(1)
  expect(frame()).toMatchObject({ bytes: FULL, draws: [''] })
  dispose()
})

const isField = (object: object, key: string) =>
  'value' in Object.getOwnPropertyDescriptor(object, key)!

test('a container keeps its fields, and its masks and children are still observed', () => {
  const scene = new Scene()
  const containers = [new Group(), new Object3D()]
  const mesh = new Mesh()
  scene.add(...containers.map((container) => container.add(new Group())), mesh)
  const index = new LayerPassIndex(scene, [OVERLAY_LAYER])
  for (const container of containers) {
    expect([isField(container, 'layers'), isField(container, 'castShadow')]).toEqual([true, true])
    const revision = getLayoutRevision()
    container.layers.set(OVERLAY_LAYER)
    expect(getLayoutRevision()).toBeGreaterThan(revision)
    const roots: Object3D[] = []
    index.prepare(OVERLAY_LAYER, roots)
    expect(roots).toEqual([container])
    const late = new Mesh()
    late.layers.set(OVERLAY_LAYER)
    container.add(late)
    expect(index.prepare(OVERLAY_LAYER, roots).drawable).toBe(true)
    container.clear()
    container.layers.set(SCENE_LAYER)
    expect(index.prepare(OVERLAY_LAYER, roots)).toEqual({ drawable: false, shadowLight: false })

    const { layers } = container
    container.layers = only(OVERLAY_LAYER)
    index.register(container)
    index.prepare(OVERLAY_LAYER, roots)
    expect(roots).toEqual([container])
    expect(layers.mask).toBe(1 << SCENE_LAYER)
    expect(isField(layers, 'mask')).toBe(true)
    container.layers.set(SCENE_LAYER)
  }
  index.dispose()
  for (const { layers } of [scene, ...containers, mesh]) expect(isField(layers, 'mask')).toBe(true)
})

test('whatever draws, lights or looks notices new Layers, and gets its fields back as they were', () => {
  const scene = new Scene()
  const objects = [new Mesh(), new PointLight(), new PerspectiveCamera()]
  const [mesh] = objects as [Mesh]
  Object.defineProperty(mesh, 'castShadow', { enumerable: false })
  scene.add(...objects)
  const before = objects.map((object) => Object.getOwnPropertyDescriptors(object))
  const index = new LayerPassIndex(scene, [OVERLAY_LAYER])
  for (const object of objects) {
    expect(isField(object, 'layers')).toBe(false)
    object.layers = only(OVERLAY_LAYER)
    const roots: Object3D[] = []
    index.prepare(OVERLAY_LAYER, roots)
    expect(roots).toEqual([object])
    object.layers.set(SCENE_LAYER)
  }
  const revision = getLayoutRevision()
  mesh.castShadow = true
  expect(getLayoutRevision()).toBe(revision + 1)
  index.dispose()
  for (const [i, object] of objects.entries()) {
    const { layers, castShadow } = Object.getOwnPropertyDescriptors(object)
    expect(layers).toEqual({ ...before[i]!.layers, value: object.layers })
    expect(castShadow).toEqual({ ...before[i]!.castShadow, value: object === mesh })
  }
})
