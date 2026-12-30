import { LessDepth, LessEqualDepth, type Material } from 'three'
import { assign, float, select } from 'three/tsl'
import { Node, type NodeBuilder } from 'three/webgpu'

/**
 * The cut of a lit surface (a leaf's outline, a masked ground) on an Apple GPU, made by the depth test.
 *
 * Three cuts with `discard`. Apple's shader compiler aborts on some of the large lit programs that
 * hold one: "Failed to encode", then `XPC_ERROR_CONNECTION_INTERRUPTED`. Which ones follows from its
 * register layout, so any edit to the lighting can move it from one material to another. The abort
 * also takes the programs compiling beside it, whose walls are then never drawn, and in a build on
 * the GPU's own thread it loses the device. `sample_mask`, or a `discard` after the lighting, aborts
 * the same. A depth that fails the test hides the fragment as well, in every attachment, and compiles.
 *
 * The depth is declared as one that only moves away from the eye (WGSL `fragment_depth`), so the GPU
 * still skips what is hidden before it is lit. Without that, a lawn takes five times as long to draw.
 */

type Conditional = Node & { condNode: Node<'bool'>; ifNode: Node; elseNode: Node | null }
type Builder = NodeBuilder & {
  stack: { nodes: Node[] }
  getBuiltin(name: string, property: string, type: string, stage?: string): string
}
type BuildRenderer = {
  backend: { device?: { adapterInfo?: { vendor: string } } | null }
  currentSamples: number
  depth: boolean
  logarithmicDepthBuffer: boolean
  reversedDepthBuffer: boolean
  getRenderTarget(): { depthBuffer: boolean } | null
}

/** Opens the declaration of a cut's depth; a program that writes one of its own declares it bare. */
const CUT_DEPTH = 'frag_depth, '

/** The fragment's depth: as rasterized, or the one the program writes. */
class FragmentDepthNode extends Node<'float'> {
  static get type() {
    return 'FragmentDepthNode'
  }

  constructor(readonly written: boolean) {
    super('float')
  }

  // A read after a write is another value.
  override isCacheable() {
    return false
  }

  override generate(builder: NodeBuilder): string {
    const wgsl = builder as Builder
    if (!this.written) return `${wgsl.getBuiltin('position', 'fragCoord', 'vec4<f32>')}.z`
    const { reversedDepthBuffer } = builder.renderer as unknown as BuildRenderer
    const away = reversedDepthBuffer ? 'less' : 'greater'
    return `output.${wgsl.getBuiltin(CUT_DEPTH + away, 'depth', 'f32', 'output')}`
  }
}

function isDiscard(node: Node): node is Conditional {
  const { type, ifNode, elseNode } = node as Conditional
  return (
    type === 'ConditionalNode' &&
    !elseNode &&
    (ifNode as Node & { snippet?: string }).snippet === 'discard'
  )
}

/** The renderers whose pipelines give a cut its strict test. On any other, a far depth would show. */
const strictRenderers = new WeakSet<object>()

function cutsByDepth(material: Material, renderer: BuildRenderer): boolean {
  const target = renderer.getRenderTarget()
  return (
    strictRenderers.has(renderer) &&
    renderer.backend.device?.adapterInfo?.vendor === 'apple' &&
    navigator.gpu.wgslLanguageFeatures.has('fragment_depth') &&
    (target ? target.depthBuffer : renderer.depth) &&
    // One depth is written for the whole pixel, and it carries no polygon offset.
    renderer.currentSamples <= 1 &&
    !renderer.logarithmicDepthBuffer &&
    !material.polygonOffset &&
    !material.stencilWrite &&
    material.depthTest &&
    material.depthFunc === LessEqualDepth &&
    !(material as Material & { depthNode?: Node | null }).depthNode
  )
}

/** Runs `setup`, which may cut `material`'s fragments, and turns its discards into far depths. */
export function cutByDepth(material: Material, builder: NodeBuilder, setup: () => void): void {
  const { nodes } = (builder as Builder).stack
  const start = nodes.length
  setup()
  const renderer = builder.renderer as unknown as BuildRenderer
  if (!cutsByDepth(material, renderer)) return
  const far = float(renderer.reversedDepthBuffer ? 0 : 1)
  let written = false
  for (let i = start; i < nodes.length; i++) {
    const node = nodes[i]!
    if (!isDiscard(node)) continue
    const kept = new FragmentDepthNode(written)
    nodes[i] = assign(new FragmentDepthNode(true), select(node.condNode, far, kept))
    written = true
  }
}

type RenderObjectLike = {
  material: Material
  pipeline: { fragmentProgram: { code: string } }
}
type Backend = {
  isWebGPUBackend?: boolean
  createRenderPipeline?(renderObject: RenderObjectLike, promises: Promise<unknown>[] | null): void
}

/**
 * Over cleared sky a far depth equals what is there, so a program that cuts by depth needs the
 * strict test. Set where Three builds the pipeline, whose key holds the program: materials share
 * programs, and the ones that cut by `discard` in another pass keep their own test there.
 */
export function installDepthCutTest(renderer: object): void {
  const { backend } = renderer as { backend?: Backend }
  const createRenderPipeline = backend?.createRenderPipeline
  if (!backend?.isWebGPUBackend || typeof createRenderPipeline !== 'function') return
  backend.createRenderPipeline = (renderObject, promises) => {
    const { material, pipeline } = renderObject
    const strict =
      material.depthFunc === LessEqualDepth && pipeline.fragmentProgram.code.includes(CUT_DEPTH)
    if (strict) material.depthFunc = LessDepth
    try {
      createRenderPipeline.call(backend, renderObject, promises)
    } finally {
      if (strict) material.depthFunc = LessEqualDepth
    }
  }
  strictRenderers.add(renderer)
}
