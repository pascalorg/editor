import {
  BoxGeometry,
  type BufferGeometry,
  Mesh,
  MeshBasicMaterial,
  PerspectiveCamera,
  Scene,
} from 'three'
import Geometries from 'three/src/renderers/common/Geometries.js'
import NodeManager from 'three/src/renderers/common/nodes/NodeManager.js'
import Pipelines from 'three/src/renderers/common/Pipelines.js'
import Renderer from 'three/src/renderers/common/Renderer.js'
import RenderObjects from 'three/src/renderers/common/RenderObjects.js'
import { LightsNode } from 'three/webgpu'
import { installDeferredPrograms } from '../deferred-programs'

export type Loose = Record<string, any>

/** Three's own draw of an object, over a backend that only notes what it is asked for. */
export function deferredFixture() {
  let time = 0
  /** The outputs of the pass that each program was built in. */
  const builds: unknown[] = []
  const drawn: string[] = []
  const compiling: (() => void)[] = []
  const data = new WeakMap<object, Loose>()
  const renderer: Loose = Object.create(Renderer.prototype)
  const backend: Loose = {
    isWebGPUBackend: true,
    get: (key: object) => data.get(key) ?? data.set(key, {}).get(key),
    // A build takes 20 ms.
    createNodeBuilder: (object: Mesh) => ({
      context: {},
      objectSpecific: false,
      vertexShader: `v ${object.name}`,
      fragmentShader: `f ${object.name}`,
      observer: { needsRefresh: () => 0 },
      build() {
        time += 20
        builds.push(renderer.outputs)
      },
      getAttributesArray: () => [],
      getBindings: () => [],
      updateNodes: [],
      updateBeforeNodes: [],
      updateAfterNodes: [],
    }),
    createProgram() {},
    createRenderPipeline({ pipeline }: Loose, promises: Promise<void>[] | null) {
      const compiled = () => {
        // As three marks one that the device refuses.
        if (renderer.refused) backend.get(pipeline).error = true
        else backend.get(pipeline).pipeline = {}
      }
      if (!promises) return compiled()
      promises.push(new Promise<void>((done) => compiling.push(() => done(compiled()))))
    },
    needsRenderUpdate: () => false,
    getRenderCacheKey: () => 'state',
    destroyProgram() {},
    destroyPipeline() {},
    deleteVertexState() {},
    draw: ({ object }: Loose) => drawn.push(object.name),
  }
  const info = { calls: 0, createProgram() {}, destroyProgram() {}, createPipeline() {} }
  const nodes = new (NodeManager as any)(renderer, backend) as Loose
  Object.assign(nodes, { getEnvironmentNode: () => null, getFogNode: () => null })
  const pipelines = new (Pipelines as any)(backend, nodes, info) as Loose
  const geometries = Object.assign(Object.create(Geometries.prototype), { backend })
  const bindings = { deleteForRender: (renderObject: Loose) => renderObject.getBindings() }
  const context: Loose = { id: 1, stateKey: 'view', mrt: {} }
  Object.assign(renderer, {
    backend,
    info,
    debug: { onNodeBuilderCreated: null },
    lighting: { enabled: false },
    contextNode: { id: 1, version: 0 },
    getOutputRenderTarget: () => null,
    _currentSourceMaterial: null,
    _currentRenderContext: context,
    _currentRenderBundle: null,
    outputs: null,
    _nodes: nodes,
    _pipelines: pipelines,
    _objects: new (RenderObjects as any)(renderer, nodes, geometries, pipelines, bindings, info),
  })
  installDeferredPrograms(renderer, () => time)
  const [scene, camera, lights] = [new Scene(), new PerspectiveCamera(), new LightsNode()]
  /** Draws `meshes` as one frame and says which of them made it to the picture. */
  const frame = (...meshes: Mesh[]) => {
    nodes.nodeFrame.frameId++
    drawn.length = 0
    renderer.outputs = context.mrt
    for (const mesh of meshes)
      renderer._renderObjectDirect(mesh, mesh.material, scene, camera, lights, null, null, 'pass')
    renderer.outputs = null
    return [...drawn]
  }
  const compile = async () => {
    for (const done of compiling.splice(0)) done()
    await Promise.resolve()
  }
  return { renderer, context, builds, compiling, compile, frame, scene }
}

/** Surfaces of a program each. */
export const surfaces = (...names: string[]) =>
  names.map((name) => {
    const material = new MeshBasicMaterial()
    material.customProgramCacheKey = () => name
    const mesh = new Mesh<BufferGeometry, MeshBasicMaterial>(new BoxGeometry(), material)
    mesh.name = name
    return mesh
  })
