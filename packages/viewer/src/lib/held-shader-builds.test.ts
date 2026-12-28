import { expect, test } from 'bun:test'
import {
  BatchedMesh,
  BoxGeometry,
  type Material,
  Matrix4,
  Mesh,
  PerspectiveCamera,
  Scene,
} from 'three'
import NodeManager from 'three/src/renderers/common/nodes/NodeManager.js'
import RenderObject from 'three/src/renderers/common/RenderObject.js'
import { LightsNode, MeshStandardNodeMaterial, WebGPURenderer } from 'three/webgpu'
import { holdShaderBuilds, MAX_HELD_BUILDS, releaseHeldShaderBuilds } from './held-shader-builds'
import { shareBatchBuilds } from './shared-batch-builds'

function fixture() {
  const canvas = { width: 64, height: 64, style: {}, addEventListener() {} }
  const renderer = new WebGPURenderer({ canvas: canvas as unknown as HTMLCanvasElement })
  renderer.hasFeature = () => false
  renderer.backend.capabilities.getUniformBufferLimit = () => 65536
  ;(renderer as unknown as { _bindings?: unknown })._bindings = undefined
  const nodes = new NodeManager(renderer, renderer.backend)
  ;(renderer as unknown as { _nodes: unknown })._nodes = nodes
  shareBatchBuilds(renderer)
  holdShaderBuilds(renderer)
  const counted = { builds: 0 }
  renderer.debug.onNodeBuilderCreated = () => {
    counted.builds++
  }
  const scene = new Scene()
  const camera = new PerspectiveCamera()
  const lights = new LightsNode()
  /** What three does the first time it draws an object. */
  const draw = (mesh: Mesh) => {
    const renderObject = new RenderObject(
      nodes,
      {} as never,
      renderer,
      mesh,
      mesh.material as Material,
      scene,
      camera,
      lights,
      { stateKey: 0 } as never,
      null,
    )
    ;(nodes as unknown as { getForRender(o: unknown): unknown }).getForRender(renderObject)
    return () => {
      nodes.delete(renderObject)
    }
  }
  return {
    renderer,
    counted,
    draw,
    cache: () => (nodes as unknown as { nodeBuilderCache: Map<unknown, unknown> }).nodeBuilderCache,
  }
}

const batched = (material: Material, step: number) => {
  const mesh = new BatchedMesh(2, 64, 64, material)
  mesh.setMatrixAt(
    mesh.addInstance(mesh.addGeometry(new BoxGeometry())),
    new Matrix4().makeTranslation(step, 0, 0),
  )
  return mesh
}
const plain = (material: Material, step: number) =>
  new Mesh(new BoxGeometry(1 + step, 1, 1), material)

test.each([
  ['a batched page', batched],
  ['a merged page or a single mesh', plain],
])('replacing %s at every step of a drag builds its shader once', (_, make) => {
  const { counted, draw } = fixture()
  const material = new MeshStandardNodeMaterial()
  let release = draw(make(material, 0))
  expect(counted.builds).toBe(1)
  for (let step = 1; step <= 20; step++) {
    release()
    release = draw(make(material, step))
  }
  expect(counted.builds).toBe(1)
})

test('a rebuilt material still builds anew, and what is kept has a limit', () => {
  const { counted, draw, cache } = fixture()
  const material = new MeshStandardNodeMaterial()
  draw(batched(material, 0))()
  material.needsUpdate = true
  draw(batched(material, 0))()
  expect(counted.builds).toBe(2)
  const inUse = batched(new MeshStandardNodeMaterial(), 0)
  draw(inUse)
  for (let i = 0; i < MAX_HELD_BUILDS + 5; i++) draw(batched(new MeshStandardNodeMaterial(), i))()
  expect(cache().size).toBe(MAX_HELD_BUILDS + 1)
  const before = counted.builds
  draw(inUse)
  expect(counted.builds).toBe(before)
}, 120_000)

test('switching projects over and over keeps no build of the ones that went', () => {
  const { renderer, counted, draw, cache } = fixture()
  const lasting = batched(new MeshStandardNodeMaterial(), 0)
  draw(lasting)
  for (let project = 0; project < 12; project++) {
    for (let i = 0; i < 4; i++) draw(batched(new MeshStandardNodeMaterial(), i))()
    expect(cache().size).toBe(5)
    releaseHeldShaderBuilds(renderer)
    expect(cache().size).toBe(1)
  }
  const before = counted.builds
  draw(lasting)
  expect(counted.builds).toBe(before)
}, 120_000)
