import { expect, test } from 'bun:test'
import { BoxGeometry, Color, Mesh, MeshBasicMaterial, PerspectiveCamera, Scene } from 'three'
import { pass } from 'three/tsl'
import { NodeFrame } from 'three/webgpu'
import { installDeferredPrograms } from './deferred-programs'
import { subscribeViewerFrameRequests } from './frame-demand'
import { mergedOutline } from './merged-outline-node'

type Loose = Record<string, any>

/** A renderer that compiles as three does: at once for a draw that waits, on the side for promises. */
function compilingRenderer() {
  const ready = new Set<string>()
  const waited: string[] = []
  const compiling = new Map<string, () => void>()
  const color = new Color()
  let clearColor = new Color()
  let target: Loose | null = null
  let submit: ((...args: any[]) => void) | null = null
  /** What each target holds: the colour it was cleared to, then what was drawn over it. */
  const image = new Map<Loose | null, string[]>()
  const pipelines: Loose = {
    get: () => ({ pipeline: {} }),
    isReady: (name: string) => ready.has(name),
    getForRender(name: string, promises: Promise<void>[] | null = null) {
      if (ready.has(name) || compiling.has(name)) return
      if (!promises) {
        waited.push(name)
        ready.add(name)
      } else promises.push(new Promise((done) => compiling.set(name, done)))
    },
    updateForRender(name: string) {
      this.getForRender(name)
    },
  }
  const draw = (name: string) => {
    pipelines.updateForRender(name)
    if (pipelines.isReady(name)) image.get(target)!.push(name)
  }
  const clear = () => image.set(target, [`#${clearColor.getHexString()}`])
  const renderer: Loose = {
    backend: { isWebGPUBackend: true, get: () => ({}) },
    _nodes: { nodeBuilderCache: new Map(), nodeFrame: { frameId: 0 } },
    _pipelines: pipelines,
    _objects: {},
    _renderObjectDirect() {},
    samples: 4,
    getRenderTarget: () => target,
    setRenderTarget: (next: Loose | null) => {
      target = next
    },
    getActiveCubeFace: () => 0,
    getActiveMipmapLevel: () => 0,
    getOutputRenderTarget: () => null,
    getRenderObjectFunction: () => submit,
    setRenderObjectFunction: (next: typeof submit) => {
      submit = next
    },
    getPixelRatio: () => 1,
    setPixelRatio() {},
    getMRT: () => null,
    setMRT() {},
    getClearColor: () => color.copy(clearColor),
    getClearAlpha: () => 1,
    setClearColor: (next: Color | number) => {
      clearColor = new Color(next)
    },
    getScissorTest: () => false,
    setScissorTest() {},
    getDrawingBufferSize: (size: Loose) => size.set(100, 100),
    clearColor: clear,
    renderObject: (_o: any, _s: any, _c: any, _g: any, material: Loose) => draw(material.name),
    render(root: Loose, camera: any) {
      clear()
      root.traverseVisible((object: Loose) => {
        if (object.isQuadMesh) draw(object.material.name)
        else if (object.isMesh && submit)
          submit(object, root, camera, object.geometry, object.material, null)
      })
    },
  }
  installDeferredPrograms(renderer)
  return {
    renderer,
    waited,
    compiling,
    shown: (composite: Loose) => image.get(composite),
    async compile() {
      for (const [name, done] of compiling) {
        ready.add(name)
        done()
      }
      compiling.clear()
      await Promise.resolve()
    },
  }
}

test('the first outline compiles beside the frames, and shows once it is whole', async () => {
  const { renderer, waited, compiling, compile, shown } = compilingRenderer()
  const requested: string[] = []
  const stop = subscribeViewerFrameRequests((reason) => requested.push(reason))
  const scene = new Scene()
  const camera = new PerspectiveCamera()
  const mesh = new Mesh(new BoxGeometry(), new MeshBasicMaterial())
  scene.add(mesh)
  const outline = mergedOutline(scene, camera, {
    secondaryObjects: [mesh],
    sceneDepthNode: pass(scene, camera).getTextureNode('depth'),
  })
  const { _groupA: selected, _groupB: hovered } = outline as unknown as Record<string, Loose>
  const frame = Object.assign(new NodeFrame(), { renderer })
  const tick = () => {
    frame.update()
    frame.updateBeforeNode(outline)
  }

  tick()
  // One pipeline that a frame waits for stops the GPU process, and with it the orbit.
  expect(waited).toEqual([])
  expect([...compiling.keys()].sort()).toEqual([
    'MergedOutline.blur1B',
    'MergedOutline.compositeB',
    'MergedOutline.copyB',
    'MergedOutline.edgeB',
    'MergedOutline.maskB',
  ])
  // The passes clear to white, which the composite would show as an outline over the whole view.
  expect(shown(hovered!.composite)).toEqual(['#000000'])

  await compile()
  expect(requested).toContain('deferred-program')
  tick()
  expect(shown(hovered!.composite)).toEqual(['#ffffff', 'MergedOutline.compositeB'])

  // A group that waits takes nothing from the one that is there.
  outline.primaryObjects.push(mesh)
  tick()
  expect(shown(hovered!.composite)).toEqual(['#ffffff', 'MergedOutline.compositeB'])
  expect(shown(selected!.composite)).toEqual(['#000000'])
  await compile()
  tick()
  expect(shown(selected!.composite)).toEqual(['#ffffff', 'MergedOutline.compositeA'])
  expect(waited).toEqual([])
  outline.dispose()
  stop()
})
