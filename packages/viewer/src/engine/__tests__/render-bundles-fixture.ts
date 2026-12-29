import { expect } from 'bun:test'
import {
  BoxGeometry,
  Group,
  InstancedMesh,
  Mesh,
  MeshStandardMaterial,
  PerspectiveCamera,
  Scene,
} from 'three'
import type { BundleGroup, WebGPURenderer } from 'three/webgpu'
import type { IndirectAOScenePass } from '../../lib/daylight/indirect-ao'
import { RenderBundles } from '../render-bundles'

/** A floor of ten meshes and an instanced one, drawn through a stand-in for the r187 renderer. */
export function fixture(guard: (() => void) | null = null) {
  const scene = new Scene()
  const camera = new PerspectiveCamera()
  const floor = new Group()
  const geometry = new BoxGeometry()
  const material = new MeshStandardMaterial()
  const meshes: Mesh[] = Array.from({ length: 10 }, () => new Mesh(geometry, material))
  const instances = new InstancedMesh(geometry, material, 3)
  floor.add(...meshes, instances)
  scene.add(floor)
  const groups: { bundleGroup: BundleGroup; members: Mesh[] }[] = []
  const data = {
    renderBundles: [] as unknown[],
    currentPass: {
      executeBundles(bundles: unknown[]) {
        expect(bundles.length).toBe(groups.length)
      },
    },
  }
  const recorded = (object: Mesh) => ({
    object,
    getBindings: () => [],
    getNodeBuilderState: () => ({}),
  })
  type BeforeAdd = (group: BundleGroup, draws: ReturnType<typeof recorded>[]) => void
  let beforeAdd: BeforeAdd | undefined
  const clipped = new Set<Mesh>()
  const encoded: Mesh[] = []
  const handles = new WeakMap<
    BundleGroup,
    { version: number; bundleGPU: object; renderObjects: ReturnType<typeof recorded>[] }
  >()
  const backend = {
    __pascalDrawGuard: !!guard,
    beginBundle() {},
    draw(draw: ReturnType<typeof recorded>) {
      encoded.push(draw.object)
    },
    finishBundle(_context: object, bundle: { bundleGroup: BundleGroup }) {
      handles.get(bundle.bundleGroup)!.bundleGPU = {}
    },
    get: (target: { bundleGroup?: BundleGroup; members?: Mesh[] }) => {
      if ('bindings' in target) return target
      const group = target.bundleGroup
      if (!group) return data
      if (handles.get(group)?.version !== group.version)
        handles.set(group, {
          version: group.version,
          bundleGPU: {},
          renderObjects: target.members!.map(recorded),
        })
      return handles.get(group)!
    },
    addBundle(_context: object, bundle: unknown) {
      data.renderBundles.push(bundle)
    },
  }
  const pipeline = {
    finishRenderList(_list: unknown) {},
    project(group: BundleGroup) {
      expect(group.static).toBe(true)
      groups.push({ bundleGroup: group, members: group.children.slice() as Mesh[] })
    },
  }
  const domElement = { width: 1024, height: 768 }
  let mrt: { has(name: string): boolean } | null = null
  let hook: ReturnType<WebGPURenderer['getRenderObjectFunction']> = guard
  let beauty: IndirectAOScenePass | undefined
  let passHook: ReturnType<WebGPURenderer['getRenderObjectFunction']> = null
  const nodes = {
    needsRefresh(_draw: object) {
      return 1
    },
  }
  const renderer = {
    _nodes: nodes,
    getDrawingBufferSize: (out: { set(w: number, h: number): void }) => out.set(1024, 768),
    getOutputRenderTarget: () => null,
    setRenderTarget() {},
    setMRT() {},
    renderObject() {},
    backend,
    drawingPipeline: pipeline,
    opaque: true,
    sortObjects: true,
    domElement,
    contextNode: { version: 0 },
    shadowMap: { enabled: true },
    getMRT: () => mrt,
    getRenderTarget: () => null,
    getRenderObjectFunction: () => hook,
    setRenderObjectFunction: (next: typeof hook) => {
      hook = next
    },
  } as unknown as WebGPURenderer
  const bundles = RenderBundles.create(renderer, guard)!
  const finish = pipeline.finishRenderList
  const add = backend.addBundle
  function frame(bypass = false, passCamera = camera, depthDirection = -1, passes = 1) {
    groups.length = 0
    encoded.length = 0
    scene.updateMatrixWorld()
    const visible: Mesh[] = []
    scene.traverseVisible((object) => {
      if (object instanceof Mesh && !clipped.has(object) && object.layers.test(passCamera.layers))
        visible.push(object)
    })
    const projected = visible.map((object, i) => ({
      object,
      material: object.material,
      groupOrder: 0,
      clippingContext: { cacheKey: '' },
      z: i * depthDirection,
    }))
    let opaque = projected
    const previous = renderer.getRenderObjectFunction()
    bundles.begin(renderer, scene, camera, bypass)
    const draw = () => {
      if (passHook) renderer.setRenderObjectFunction(passHook)
      for (let pass = 0; pass < passes; pass++) {
        groups.length = 0
        opaque = projected.slice()
        pipeline.finishRenderList({
          scene,
          camera: passCamera,
          opaque,
          bundles: groups,
          lightsArray: [],
        })
        for (const group of groups) {
          if (beforeAdd) {
            backend.get(group)
            beforeAdd(group.bundleGroup, handles.get(group.bundleGroup)!.renderObjects)
          }
          backend.addBundle(data, group)
        }
      }
    }
    try {
      if (beauty) {
        // SceneComposite (RTTNode) resets the renderer before its nested scene producer.
        renderer.setRenderObjectFunction(null)
        beauty.transparent = renderer.transparent
        beauty.opaque = renderer.opaque
        renderer.render = draw
        beauty.updateBefore({ renderer } as never)
      } else draw()
    } finally {
      renderer.setRenderObjectFunction(previous)
      bundles.end(true)
    }
    expect(pipeline.finishRenderList).toBe(finish)
    expect(backend.addBundle).toBe(add)
    expect(data.renderBundles).toHaveLength(0)
    return {
      native: opaque.map((i) => i.object),
      members: groups.flatMap((group) => group.members),
      encoded: encoded.slice(),
      group: groups[0]?.bundleGroup,
      groups: groups.map((entry) => entry.bundleGroup),
    }
  }
  function settle() {
    frame()
    frame()
    frame()
    return frame()
  }
  return {
    scene,
    camera,
    floor,
    clipped,
    meshes,
    material,
    geometry,
    instances,
    renderer,
    domElement,
    setBeforeAdd(callback: BeforeAdd) {
      beforeAdd = callback
    },
    setBeautyPass(next: IndirectAOScenePass, track = true) {
      if (track) next.trackBeautyDraws()
      beauty = next
    },
    setPassHook(next: () => void) {
      passHook = next
    },
    setMrt(name: string) {
      mrt = { has: (key) => key === name }
    },
    frame,
    settle,
    pipeline,
    bundles,
  }
}
