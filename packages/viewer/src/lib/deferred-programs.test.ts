import { beforeEach, expect, test } from 'bun:test'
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
import {
  deferNewPrograms,
  hurryNearPrograms,
  installDeferredPrograms,
  isLeftOut,
  skippedDraws,
} from './deferred-programs'
import { subscribeViewerFrameRequests } from './frame-demand'

type Loose = Record<string, any>

let time = 0
beforeEach(() => {
  time = 0
})

/** Three's own draw of an object, over a backend that only notes what it is asked for. */
function fixture() {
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
  return { renderer, context, builds, compiling, compile, frame }
}

/** Surfaces of a program each. */
const surfaces = (...names: string[]) =>
  names.map((name) => {
    const material = new MeshBasicMaterial()
    material.customProgramCacheKey = () => name
    const mesh = new Mesh<BufferGeometry, MeshBasicMaterial>(new BoxGeometry(), material)
    mesh.name = name
    return mesh
  })

test('a held view draws new surfaces when their pipeline is there, and asks for the frame', async () => {
  const { frame, compile, compiling, builds } = fixture()
  const release = deferNewPrograms()
  const requested: string[] = []
  const stop = subscribeViewerFrameRequests((reason) => requested.push(reason))
  const meshes = surfaces('road', 'gate')
  const before = skippedDraws()

  // The time of the frame goes to one build, and none to its pipeline.
  expect(frame(...meshes)).toEqual([])
  expect([builds.length, compiling.length, skippedDraws() - before]).toEqual([1, 1, 2])
  expect(requested).toContain('deferred-program')
  requested.length = 0
  await compile()
  expect(requested).toEqual(['deferred-program'])

  expect(frame(...meshes)).toEqual(['road'])
  await compile()
  expect(frame(...meshes)).toEqual(['road', 'gate'])
  const settled = skippedDraws()
  expect(frame(...meshes)).toEqual(['road', 'gate'])
  expect([builds.length, skippedDraws()]).toEqual([2, settled])
  stop()
  release()
})

test('a surface with the program of another waits for no build', async () => {
  const { frame, compile, builds } = fixture()
  const release = deferNewPrograms()
  const [first] = surfaces('road')
  const second = new Mesh(first!.geometry, first!.material)
  second.name = 'lane'
  frame(first!, second)
  await compile()
  expect(frame(first!, second)).toEqual(['road', 'lane'])
  expect(builds).toHaveLength(1)
  release()
})

test('any other view, a shadow map and the quad of an effect draw everything at once', () => {
  const { frame, context } = fixture()
  const [road, wall, quad] = surfaces('road', 'wall', 'quad')
  expect(frame(road!)).toEqual(['road'])
  const release = deferNewPrograms()
  Object.assign(quad!, { isQuadMesh: true })
  expect(frame(quad!)).toEqual(['quad'])
  Object.assign(context, { id: 2, mrt: null })
  expect(frame(wall!)).toEqual(['wall'])
  release()
  release()
  // Two holders: the second still holds after the first let go, however often it did.
  const releases = [deferNewPrograms(), deferNewPrograms()]
  releases[0]!()
  releases[0]!()
  Object.assign(context, { id: 3, mrt: {} })
  const [late] = surfaces('late')
  expect(frame(late!)).toEqual([])
  releases[1]!()
})

test('a surface that goes away unbuilt is never built, least of all outside its pass', () => {
  for (const goes of [
    (mesh: Mesh) => mesh.geometry.dispose(),
    (mesh: Mesh) => (mesh.material as MeshBasicMaterial).dispose(),
  ]) {
    const { frame, builds, context } = fixture()
    const release = deferNewPrograms()
    const [road, page] = surfaces('road', 'page')
    frame(road!, page!)
    goes(page!)
    // Its program would have the outputs of no pass, under the key of the draw in the view.
    expect(builds).toEqual([context.mrt])
    release()
  }
})

test('near a hurried view two surfaces are built per frame, and none waits for its pipeline', async () => {
  const { frame, compile, compiling, builds } = fixture()
  const release = deferNewPrograms()
  const calm = hurryNearPrograms()
  const placed = (z: number, ...names: string[]) =>
    surfaces(...names).map((mesh) => {
      mesh.geometry.computeBoundingSphere()
      mesh.position.z = z
      mesh.updateMatrixWorld()
      return mesh
    })
  const near = placed(-6, 'path', 'lamp', 'step')
  // The budget is for the frame: three near builds would be a longer one than the driver's.
  expect(frame(...near)).toEqual([])
  expect([builds.length, compiling.length]).toEqual([2, 2])
  await compile()
  expect(frame(...near)).toEqual(['path', 'lamp'])
  await compile()
  expect(frame(...near)).toEqual(['path', 'lamp', 'step'])

  const far = placed(-80, 'hill', 'tree')
  frame(...far)
  expect(builds).toHaveLength(4)
  frame(...far)
  expect(builds).toHaveLength(5)
  calm()
  calm()
  frame(...placed(-6, 'gate', 'door'))
  expect(builds).toHaveLength(6)
  release()
})

test('a recording made while a surface is held back is made again', async () => {
  const { renderer, frame, compile } = fixture()
  const release = deferNewPrograms()
  const meshes = surfaces('road', 'gate')
  const bundle = {}
  const record = () => {
    renderer._currentRenderBundle = bundle
    // Three gives the recording the version of its group first, and a missing draw takes it back.
    const recording = renderer.backend.get(bundle)
    recording.renderObjects = []
    recording.version = 1
    const drawn = frame(...meshes)
    renderer._currentRenderBundle = null
    return [drawn, recording.version, meshes.map(isLeftOut)]
  }
  expect(record()).toEqual([[], -1, [true, true]])
  await compile()
  expect(record()).toEqual([['road'], -1, [false, true]])
  await compile()
  expect(record()).toEqual([['road', 'gate'], 1, [false, false]])
  release()
})

test('a surface whose program the device refuses is not waited for', async () => {
  const { renderer, frame, compile } = fixture()
  const release = deferNewPrograms()
  const [road] = surfaces('road')
  renderer.refused = true
  frame(road!)
  await compile()
  const before = skippedDraws()
  expect(frame(road!)).toEqual([])
  expect([skippedDraws() - before, isLeftOut(road!)]).toEqual([0, false])
  release()
})

test('a loading scene builds more per frame, but not in a view that moves on by itself', () => {
  const { frame, builds } = fixture()
  const loading = deferNewPrograms(50)
  frame(...surfaces('a', 'b', 'c', 'd'))
  expect(builds).toHaveLength(3)
  const walking = deferNewPrograms()
  frame(...surfaces('e', 'f', 'g', 'h'))
  expect(builds).toHaveLength(4)
  walking()
  loading()
})
