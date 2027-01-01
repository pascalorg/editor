import type { BufferGeometry, Camera, Light, Material, Mesh, Scene, Texture } from 'three'
import type {
  BundleGroup,
  Node,
  NodeFrame,
  StandardDrawingPipeline,
  WebGPURenderer,
} from 'three/webgpu'
import type { LinkedDrawCell } from '../lib/linked-visual'
import type { TextureUpdater } from './render-bundles-stability'

// r187 exposes finishRenderList/project as drawing-pipeline hooks but types the list as unknown.
export type DrawGroup = NonNullable<Parameters<StandardDrawingPipeline['pushRenderItem']>[6]>
export type BorrowedRun = Item & { source: Mesh; group: DrawGroup; range: DrawGroup }

export type Item = {
  group?: DrawGroup | null
  original?: Item
  source?: Mesh
  geometry?: BufferGeometry
  object: Mesh
  material: Material
  groupOrder: number
  z: number
  clippingContext: Parameters<StandardDrawingPipeline['project']>[4]
}
export type List = {
  scene: Scene
  camera: Camera
  opaque: Item[]
  transparent?: Item[]
  transparentDoublePass?: Item[]
  bundles: unknown[]
  lightsNode: Parameters<WebGPURenderer['renderObject']>[6]
  lightsArray: Light[]
  occlusionQueryCount: number
}
export type Backend = {
  __pascalDrawGuard?: boolean
  beginBundle(context: object): void
  finishBundle(context: object, bundle: object): void
  updateBinding(binding: object): void
  draw(renderObject: object, info: WebGPURenderer['info']): void
  addBundle(context: object, bundle: { bundleGroup: BundleGroup }): void
  get(context: object): {
    currentPass: { executeBundles(bundles: unknown[]): void }
    currentSets?: object
    buffer?: object
    bundleGPU?: object
    renderObjects?: Draw[]
    group?: object
    renderBundles: unknown[]
  }
}

export type Cell = LinkedDrawCell<Item>

export type ArrayBinding = {
  isNodeUniformBuffer?: boolean
  nodeUniform?: { isArrayBufferNode?: boolean; updateType: string }
  buffer: Float32Array
  updateRanges: readonly unknown[]
}

export type Uniform = { nodeUniform: { node: Node }; offset: number; itemSize: number }
export type ObjectBuffer = ArrayBinding & {
  isNodeUniformsGroup: boolean
  isSampler?: boolean
  textureNode?: Node & { value: Texture }
  texture?: Texture
  version?: number
  generation?: number | null
  store?: boolean
  groupNode?: { shared?: boolean }
  uniforms: Uniform[]
  updateByType(uniform: Uniform): boolean
  clearUpdateRanges(): void
}
export type Draw = {
  bundle: BundleGroup | null
  object: Mesh
  material: Material
  getBindings(): { name: string; bindings: ObjectBuffer[] }[]
  getNodeBuilderState(): {
    updateNodes: Node[]
    updateBeforeNodes: Node[]
    updateAfterNodes: Node[]
  }
}
export type NodeManager = {
  nodeFrame?: NodeFrame
  needsRefresh(draw: Draw): number
  updateBefore?(draw: Draw): void
  updateForRender?(draw: Draw): void
  updateAfter(draw: Draw): void
  getNodeFrameForRender(draw: Draw): NodeFrame
}
export type ReplayRenderer = {
  _nodes?: NodeManager
  _bindings?: { updateSharedForRender(draw: Draw): void }
  _textures?: TextureUpdater
  _currentRenderBundle: object | null
  _currentRenderContext: object
  _bundles?: {
    get(group: BundleGroup, camera: Camera, context: object): { bundleGroup: BundleGroup }
  }
  _bundleNeedsUpdate(group: BundleGroup, data: object): boolean
  _renderBundle?(
    bundle: { bundleGroup: BundleGroup; camera?: Camera; renderList?: Partial<List> },
    scene: Scene,
    lights: List['lightsNode'],
  ): void
  _renderObjects?(
    items: Item[],
    camera: Camera,
    scene: Scene,
    lights: List['lightsNode'],
    pass?: string,
  ): void
  _opaqueSort?: unknown
}
