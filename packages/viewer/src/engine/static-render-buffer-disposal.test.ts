import { afterEach, expect, test } from 'bun:test'
import {
  BoxGeometry,
  type BufferAttribute,
  InstancedMesh,
  type Material,
  Mesh,
  MeshStandardMaterial,
  RenderObjectRefreshType,
  RenderTarget,
} from 'three'
import type { WebGPURenderer } from 'three/webgpu'
import { holdsBuffers } from './static-render-buffer-disposal'
import {
  RenderImmutabilityController,
  setMainBeautyRenderTarget,
} from './static-render-immutability'

const { FULL, NONE, SHARED } = RenderObjectRefreshType

afterEach(() => setMainBeautyRenderTarget(null))

/** The renderer's own bookkeeping: `delete` is what the disposal of a geometry comes down to. */
class Attributes {
  disposeVersion = 0
  checks = 0
  private readonly held = new Set<object>()
  has(buffer: object): boolean {
    this.checks++
    return this.held.has(buffer)
  }
  update(buffer: object): void {
    this.held.add(buffer)
  }
  delete(buffer: object): void {
    if (this.held.delete(buffer)) this.disposeVersion++
  }
}

function setup() {
  const attributes = new Attributes()
  const target = new RenderTarget(8, 8)
  setMainBeautyRenderTarget(target)
  const state = {
    bindings: [{ bindings: [] as object[] }],
    updateNodes: [],
    updateBeforeNodes: [],
    updateAfterNodes: [],
  }
  const drawOf = (object: Mesh, material: Material) => {
    const { geometry } = object
    const buffers = [geometry.attributes.position as BufferAttribute]
    if (object instanceof InstancedMesh) buffers.push(object.instanceMatrix)
    const draw = {
      object,
      material,
      geometry: geometry as typeof geometry & { indirect: BufferAttribute | null },
      context: { renderTarget: target, width: 8, height: 8 },
      _geometries: { attributes },
      getNodeBuilderState: () => state,
      getVertexBuffers: () => buffers,
      getIndex: () => geometry.index,
    }
    /** What a refresh in full does to the buffers. */
    const upload = () => [...buffers, geometry.index!].forEach((b) => void attributes.update(b))
    return { ...draw, upload }
  }
  const nodes = {
    nodeFrame: { renderId: 0 },
    needsRefresh: (_: object): number => -1,
    getNodeFrameForRender: () => ({}),
  }
  const renderer = { _nodes: nodes, getMRT: () => null } as unknown as WebGPURenderer
  const controller = new RenderImmutabilityController()
  const render = (draws: ReturnType<typeof drawOf>[]) => {
    nodes.nodeFrame.renderId++
    controller.begin(renderer)
    try {
      return draws.map((draw) => {
        const refresh = nodes.needsRefresh(draw)
        if (refresh === FULL) draw.upload()
        return refresh
      })
    } finally {
      controller.end()
    }
  }
  return { attributes, state, drawOf, render, controller }
}

for (const fast of [false, true]) {
  test(`a disposal refreshes the ${fast ? 'baked ' : ''}draws that lost a buffer, and no other`, () => {
    const { attributes, drawOf, render, controller } = setup()
    const material = new MeshStandardMaterial()
    const draws = [0, 1, 2].map(() => {
      const mesh = new InstancedMesh(new BoxGeometry(), material, 2)
      mesh.userData.staticBakedMesh = fast
      return drawOf(mesh, material)
    })
    const stranger = new BoxGeometry()
    attributes.update(stranger.index!)
    for (let i = 0; i < 3; i++) render(draws)
    expect(render(draws)).toEqual([SHARED, NONE, NONE])

    attributes.delete(stranger.index!)
    expect(render(draws)).toEqual([SHARED, NONE, NONE])
    const { checks } = attributes
    expect(checks).toBeGreaterThan(0)
    expect(render(draws)).toEqual([SHARED, NONE, NONE])
    expect(attributes.checks).toBe(checks)

    const lost = draws[1]!
    for (const buffer of [lost.getIndex()!, ...lost.getVertexBuffers()]) {
      attributes.delete(buffer)
      expect(render(draws)).toEqual([SHARED, FULL, NONE])
      expect(controller.stats.reasons).toEqual({ 'disposed attributes': 1 })
      expect(render(draws)).toEqual([SHARED, NONE, NONE])
    }
  })
}

test('an indirect or storage buffer counts, and an unknown renderer holds nothing', () => {
  const { attributes, state, drawOf } = setup()
  const material = new MeshStandardMaterial()
  const draw = drawOf(new Mesh(new BoxGeometry(), material), material)
  expect(holdsBuffers(draw)).toBe(false)
  draw.upload()
  expect(holdsBuffers(draw)).toBe(true)

  const { position, normal } = new BoxGeometry().attributes
  draw.geometry.indirect = position as BufferAttribute
  expect(holdsBuffers(draw)).toBe(false)
  attributes.update(position!)
  expect(holdsBuffers(draw)).toBe(true)

  state.bindings[0]!.bindings.push({ isStorageBuffer: true, attribute: normal })
  expect(holdsBuffers(draw)).toBe(false)
  attributes.update(normal!)
  expect(holdsBuffers(draw)).toBe(true)
  expect(holdsBuffers({ ...draw, _geometries: { attributes: { disposeVersion: 1 } } })).toBe(false)
})
