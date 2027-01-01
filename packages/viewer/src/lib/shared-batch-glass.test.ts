import { expect, test } from 'bun:test'
import {
  AlwaysDepth,
  BatchedMesh,
  BoxGeometry,
  Color,
  LessEqualDepth,
  type Material,
  PerspectiveCamera,
  Scene,
  Texture,
} from 'three'
import NodeManager from 'three/src/renderers/common/nodes/NodeManager.js'
import RenderObject from 'three/src/renderers/common/RenderObject.js'
import { vec3 } from 'three/tsl'
import { LightsNode, MeshStandardNodeMaterial, NodeFrame, WebGPURenderer } from 'three/webgpu'
import { installDepthCutTest } from './cut-by-depth'
import { installDaylightMaterialHooks } from './daylight/material-hooks'
import { shareBatchBuilds } from './shared-batch-builds'

function headlessRenderer() {
  const canvas = { style: {}, width: 1, height: 1, addEventListener() {}, removeEventListener() {} }
  const renderer = new WebGPURenderer({ canvas: canvas as never })
  renderer.hasFeature = () => false
  renderer.backend.capabilities.getUniformBufferLimit = () => 65536
  // Never initialised headless: three reads an undefined `_bindings` as 'no shared bind groups'.
  Object.assign(renderer, { _bindings: undefined })
  return renderer
}

function batchOf(material: Material) {
  const batch = new BatchedMesh(1, 24, 36, material)
  batch.addInstance(batch.addGeometry(new BoxGeometry()))
  return batch
}

/** Three's own node manager with shared builds, and its draw of a batch of `material` alone. */
function sharedBuilds(renderer = headlessRenderer()) {
  const nodes = new NodeManager(renderer, renderer.backend)
  Object.assign(renderer, { _nodes: nodes })
  shareBatchBuilds(renderer)
  const [scene, camera, lights] = [new Scene(), new PerspectiveCamera(), new LightsNode()]
  const context = { stateKey: 0 } as never
  const draw = (material: Material) =>
    new RenderObject(
      nodes,
      {} as never,
      renderer,
      batchOf(material),
      material,
      scene,
      camera,
      lights,
      context,
      null,
    )
  return { nodes, draw }
}

/** The key that three looks a node build up by. */
function buildKeys() {
  const { nodes, draw } = sharedBuilds()
  return (material: Material) => nodes.getForRenderCacheKey(draw(material))
}

/** The glass of one curtain wall, as `createCurtainWallMaterials` makes it. */
function pane(color: number, opening = true) {
  const glass = new MeshStandardNodeMaterial({ color, transparent: true, opacity: 0.66 })
  glass.roughness = 0.1
  Object.assign(glass.userData, { isGlass: true, isOpeningGlass: opening })
  return glass
}

test('the panes of every curtain wall wait for one build, whatever their tint', () => {
  const key = buildKeys()
  const dark = key(pane(0x142232))
  expect(key(pane(0x304050))).toBe(dark)
  // A finish that the shader branches on, and glass indoors, are other programs.
  const frosted = pane(0x142232)
  frosted.roughness = 0.6
  expect(key(frosted)).not.toBe(dark)
  expect(key(pane(0x142232, false))).not.toBe(dark)
})

test('a pane with inputs of its own keeps its own build', () => {
  const key = buildKeys()
  const [noded, mapped, hooked] = [pane(0x142232), pane(0x142232), pane(0x142232)]
  noded.colorNode = vec3(1, 0, 0)
  mapped.map = new Texture()
  hooked.onBeforeCompile = () => {}
  const keys = [pane(0x142232), noded, mapped, hooked, mapped.clone()].map(key)
  expect(new Set(keys).size).toBe(5)
})

test('the shared build draws each pane in the tint and opacity of its own wall', () => {
  installDaylightMaterialHooks()
  const renderer = headlessRenderer()
  shareBatchBuilds(renderer)
  const built = (material: Material) => {
    const { backend } = renderer as any
    const builder = backend.createNodeBuilder(batchOf(material), renderer)
    Object.assign(builder, {
      camera: new PerspectiveCamera(),
      scene: new Scene(),
      clippingContext: null,
    })
    builder.build()
    return builder
  }
  const [dark, pale] = [pane(0x142232), pane(0x304050)]
  pale.opacity = 0.5
  const build = built(dark)
  expect(built(pale).fragmentShader).toBe(build.fragmentShader)
  /** What the build of the dark pane reads when it draws `material`. */
  const read = (material: Material) => {
    const frame = Object.assign(new NodeFrame(), {
      object: batchOf(material),
      material,
      camera: new PerspectiveCamera(),
    })
    const values: Record<string, unknown> = {}
    for (const node of build.updateNodes) {
      if (!node.isMaterialReferenceNode) continue
      node.updateReference(frame)
      node.update(frame)
      const { value } = node.node
      values[node.property] = value instanceof Color ? value.getHex() : value
    }
    return values
  }
  expect(read(pale)).toMatchObject({ color: 0x304050, opacity: 0.5 })
  expect(read(dark)).toMatchObject({ color: 0x142232, opacity: 0.66 })
})

for (const reversedDepthBuffer of [false, true]) {
  for (const order of [
    [LessEqualDepth, AlwaysDepth],
    [AlwaysDepth, LessEqualDepth],
  ] as const) {
    const names = order.map((test) => (test === AlwaysDepth ? 'always' : 'less-equal')).join(', ')
    const depth = reversedDepthBuffer ? 'reversed' : 'standard'
    test(`panes cut as their own depth test allows: ${names}, ${depth} depth`, () => {
      const { navigator: before } = globalThis
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: { ...before, gpu: { wgslLanguageFeatures: new Set(['fragment_depth']) } },
      })
      try {
        installDaylightMaterialHooks()
        const renderer = headlessRenderer()
        Object.assign(renderer, { reversedDepthBuffer })
        Object.assign(renderer.backend, { device: { adapterInfo: { vendor: 'apple' } } })
        installDepthCutTest(renderer)
        const { nodes, draw } = sharedBuilds(renderer)
        const cuts = (depthFunc: typeof LessEqualDepth | typeof AlwaysDepth) => {
          const glass = Object.assign(pane(0x142232), { alphaTest: 0.4, depthFunc })
          const { fragmentShader } = nodes.getForRender(draw(glass)) as { fragmentShader: string }
          return {
            depth: fragmentShader.includes('frag_depth'),
            discard: fragmentShader.includes('discard'),
          }
        }
        // A far depth hides nothing from a test that always passes.
        for (const depthFunc of order)
          expect(cuts(depthFunc)).toEqual({
            depth: depthFunc === LessEqualDepth,
            discard: depthFunc === AlwaysDepth,
          })
        // Panes of either kind still share theirs.
        const builds = nodes.nodeBuilderCache.size
        for (const depthFunc of order) cuts(depthFunc)
        expect([builds, nodes.nodeBuilderCache.size]).toEqual([2, 2])
      } finally {
        Object.defineProperty(globalThis, 'navigator', { configurable: true, value: before })
      }
    })
  }
}
