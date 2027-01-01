import { afterEach, beforeEach, expect, mock, test } from 'bun:test'
import {
  BoxGeometry,
  BufferAttribute,
  DynamicDrawUsage,
  InstancedMesh,
  Mesh,
  MeshStandardMaterial,
  type Object3D,
  RenderTarget,
  Texture,
  VideoTexture,
} from 'three'
import { modelViewPosition, renderGroup, texture, uniform } from 'three/tsl'
import type { WebGPURenderer } from 'three/webgpu'
import { sceneLightingMask } from '../lib/scene-pass-mrt'
import { createViewerEngine } from './index'
import {
  bumpRenderImmutabilityEpoch,
  getMainBeautyRenderTarget,
  getRenderImmutabilityEpoch,
  type ImmutabilityFrame,
  RenderImmutabilityController,
  setMainBeautyRenderTarget,
} from './static-render-immutability'

type Loose = Record<string, any>
const [NONE, SHARED, FULL] = [0, 1, 2]
/** What the stock method returns here, to tell a bypass from a decision. */
const STOCK = 42

let target: RenderTarget
let nodes: Loose
let renderer: Loose
let controller: RenderImmutabilityController

class NodeManager {
  nodeFrame: Loose = { renderId: 0 }
  needsRefresh() {
    return STOCK
  }
  getNodeFrameForRender(draw: Loose) {
    return Object.assign(this.nodeFrame, { object: draw.object, material: draw.material })
  }
}

beforeEach(() => {
  target = new RenderTarget(8, 8)
  setMainBeautyRenderTarget(target)
  nodes = new NodeManager()
  Object.assign(nodes.nodeFrame, {
    camera: {},
    time: 0,
    updateNode: (node: Loose) => node.update(nodes.nodeFrame),
    updateBeforeNode: (node: Loose) => node.updateBefore(nodes.nodeFrame),
  })
  renderer = { _nodes: nodes, getMRT: () => null }
  controller = new RenderImmutabilityController()
})

afterEach(() => {
  controller.end()
  setMainBeautyRenderTarget(null)
})

type Inputs = {
  updateNodes?: unknown[]
  updateBeforeNodes?: unknown[]
  updateAfterNodes?: unknown[]
}

/** A program: `uniforms` land in the draw's own buffer, as three's bindings describe them. */
function program(uniforms: unknown[] = [], inputs: Inputs = {}, textures: unknown[] = []) {
  const updated = uniforms.filter((node) => (node as Loose).updateType === 'object')
  return {
    bindings: [
      {
        bindings: [
          {
            isNodeUniformsGroup: true,
            uniforms: uniforms.map((node) => ({ nodeUniform: { node } })),
          },
          ...textures.map((textureNode) => ({ textureNode })),
        ],
      },
    ],
    updateNodes: updated,
    updateBeforeNodes: [],
    updateAfterNodes: [],
    ...inputs,
  }
}

function drawOf(state: Loose, material = new MeshStandardMaterial(), object?: Object3D): Loose {
  const mesh = (object ?? new Mesh(new BoxGeometry(), material)) as Mesh
  return {
    object: mesh,
    material,
    geometry: mesh.geometry,
    context: { renderTarget: target, width: 8, height: 8 },
    _geometries: { attributes: { disposeVersion: 0 } },
    getNodeBuilderState: () => state,
    getVertexBuffers: () => [mesh.geometry.attributes.position],
    getIndex: () => mesh.geometry.index,
  }
}

function render(draws: Loose[], inputs?: ImmutabilityFrame): number[] {
  nodes.nodeFrame.renderId++
  controller.begin(renderer as WebGPURenderer, inputs)
  try {
    return draws.map((draw) => nodes.needsRefresh(draw))
  } finally {
    controller.end()
  }
}

/** Two draws of one program and material, already on the GPU. */
function settledPair(state: Loose = program()) {
  const first = drawOf(state)
  const second = drawOf(state, first.material)
  render([first, second])
  return [first, second] as const
}

test('a draw refreshes in full, then one per program and material is shared, the rest nothing', () => {
  const state = program()
  const draws = [drawOf(state)]
  draws.push(drawOf(state, draws[0]!.material), drawOf(state, draws[0]!.material), drawOf(state))
  expect(render(draws)).toEqual([FULL, FULL, FULL, FULL])
  // The last draw has another material.
  expect(render(draws)).toEqual([SHARED, NONE, NONE, SHARED])
  expect(controller.stats).toMatchObject({ mode: 'full', noneDraws: 2, sharedDraws: 2 })
  expect(controller.stats).toMatchObject({ fullDraws: 0, bypassDraws: 0, lastReason: '' })
  // A full refresh uploads the shared uniforms too: no other draw has to.
  draws[0]!.object.matrixWorld.elements[12] = 1
  expect(render(draws)).toEqual([FULL, NONE, NONE, SHARED])
})

test('an epoch bump refreshes every draw once', () => {
  const draws = settledPair()
  const before = getRenderImmutabilityEpoch()
  expect(bumpRenderImmutabilityEpoch('pmrem')).toBe(before + 1)
  expect(render([...draws])).toEqual([FULL, FULL])
  expect(controller.stats).toMatchObject({ epochReason: 'pmrem', reasons: { epoch: 2 } })
  expect(render([...draws])).toEqual([SHARED, NONE])
})

test('a moved draw refreshes while it moves and on one trailing frame', () => {
  const [first, second] = settledPair()
  const move = (x: number) => {
    second.object.matrixWorld.elements[12] = x
    return render([first, second])
  }
  expect(move(1)).toEqual([SHARED, FULL])
  expect(controller.stats.lastReason).toBe('moved')
  expect(move(2)).toEqual([SHARED, FULL])
  expect(render([first, second])).toEqual([SHARED, FULL])
  expect(controller.stats.lastReason).toBe('settle')
  expect(render([first, second])).toEqual([SHARED, NONE])
})

test('a move during an epoch refresh still gets its trailing frame', () => {
  const [first, second] = settledPair()
  second.object.matrixWorld.elements[13] = 3
  bumpRenderImmutabilityEpoch('gi')
  expect(render([first, second])).toEqual([FULL, FULL])
  expect(render([first, second])).toEqual([SHARED, FULL])
  expect(render([first, second])).toEqual([SHARED, NONE])
})

test('with a velocity target, a draw it has not seen settles as well', () => {
  renderer.getMRT = () => ({ has: (name: string) => name === 'velocity' })
  const [first, second] = settledPair()
  expect(render([first, second])).toEqual([FULL, FULL])
  expect(render([first, second])).toEqual([SHARED, NONE])
})

test('live edits refresh every frame in hybrid mode only', () => {
  const [first, second] = settledPair()
  const isLive = (object: Object3D) => object === second.object
  expect(render([first, second], { mode: 'full', isLive })).toEqual([SHARED, NONE])
  expect(render([first, second], { mode: 'full', globalLiveEdit: true })).toEqual([SHARED, NONE])
  for (let i = 0; i < 2; i++)
    expect(render([first, second], { mode: 'hybrid', isLive })).toEqual([SHARED, FULL])
  expect(controller.stats).toMatchObject({ mode: 'hybrid', lastReason: 'live edit' })
  // One trailing frame, then idle again.
  expect(render([first, second], { mode: 'hybrid' })).toEqual([SHARED, FULL])
  expect(render([first, second], { mode: 'hybrid' })).toEqual([SHARED, NONE])
  expect(render([first, second], { mode: 'hybrid', globalLiveEdit: true })).toEqual([FULL, FULL])
})

test('only the declared beauty target is touched', () => {
  const [first] = settledPair()
  const capture = drawOf(program())
  capture.context.renderTarget = new RenderTarget(8, 8)
  const screen = drawOf(program())
  screen.context.renderTarget = null
  expect(render([capture, screen, first])).toEqual([STOCK, STOCK, SHARED])
  expect(controller.stats.bypassDraws).toBe(2)
  setMainBeautyRenderTarget(null)
  expect(getMainBeautyRenderTarget()).toBe(null)
  expect(render([first])).toEqual([STOCK])
  // The stock refreshes went unrecorded: start over.
  setMainBeautyRenderTarget(target)
  expect(render([first])).toEqual([FULL])
})

test('bundles, array cameras, overrides and high precision keep the stock refresh', () => {
  const [first] = settledPair()
  const cases: [Loose, Loose][] = [
    [{ bundle: {} }, {}],
    [{ camera: { isArrayCamera: true } }, {}],
    [{ scene: { overrideMaterial: {} } }, {}],
    [{}, { _currentRenderBundle: {} }],
    [{}, { highPrecision: true }],
  ]
  for (const [draw, state] of cases) {
    Object.assign(renderer, state)
    expect(render([{ ...first, ...draw }])).toEqual([STOCK])
    for (const key of Object.keys(state)) delete renderer[key]
  }
  expect(render([first], { bypass: true })).toEqual([STOCK])
  expect(render([first], { mode: 'off' })).toEqual([STOCK])
  expect(controller.stats).toMatchObject({ mode: 'off', bypassDraws: 1 })
  expect(render([first])).toEqual([FULL])
})

test('a bundle left over from an earlier recording does not hold a draw back', () => {
  const [first] = settledPair()
  first.bundle = {}
  expect(render([first])).toEqual([STOCK])
  expect(first.bundle).not.toBe(null)
  expect(render([first], { bundlesBypassed: true })).toEqual([FULL])
  // Three's own observer reads the flag too.
  expect(first.bundle).toBe(null)
  expect(render([first], { bundlesBypassed: true })).toEqual([SHARED])
  // One being recorded keeps the stock refresh whatever the caller says.
  first.bundle = {}
  renderer._currentRenderBundle = {}
  expect(render([first], { bundlesBypassed: true })).toEqual([STOCK])
  expect(first.bundle).not.toBe(null)
})

test('a resized output or a disposed attribute refreshes', () => {
  const [first, second] = settledPair()
  first.context.width = 16
  expect(render([first, second])).toEqual([FULL, NONE])
  expect(controller.stats.lastReason).toBe('output target')
  second._geometries.attributes.disposeVersion++
  expect(render([first, second])).toEqual([SHARED, FULL])
  expect(controller.stats.lastReason).toBe('disposed attributes')
  // The same draw in a new beauty target.
  const next = new RenderTarget(8, 8)
  setMainBeautyRenderTarget(next)
  first.context.renderTarget = next
  expect(render([first])).toEqual([FULL])
})

test('geometry edits refresh the draws that use it', () => {
  const [first, second] = settledPair()
  first.geometry.attributes.position.needsUpdate = true
  expect(render([first, second])).toEqual([FULL, NONE])
  expect(controller.stats.lastReason).toBe('geometry')
  first.geometry.setIndex(new BufferAttribute(new Uint16Array([0, 1, 2]), 1))
  expect(render([first, second])).toEqual([FULL, NONE])
  expect(render([first, second])).toEqual([SHARED, NONE])
})

test('a new instance matrix refreshes, then settles', () => {
  const material = new MeshStandardMaterial()
  const mesh = new InstancedMesh(new BoxGeometry(), material, 2)
  const draw = drawOf(program(), material, mesh)
  draw.getVertexBuffers = () => [mesh.geometry.attributes.position, mesh.instanceMatrix]
  render([draw])
  expect(render([draw])).toEqual([SHARED])
  mesh.instanceMatrix.needsUpdate = true
  expect(render([draw])).toEqual([FULL])
  expect(render([draw])).toEqual([FULL])
  expect(controller.stats.lastReason).toBe('settle')
  expect(render([draw])).toEqual([SHARED])
})

/** A pooled mesh its builder vouches for, idle. `reads` counts the buffer walks it still costs. */
function bakedPool(state: Loose = program()) {
  const material = new MeshStandardMaterial()
  const mesh = new InstancedMesh(new BoxGeometry(), material, 2)
  mesh.userData.staticBakedMesh = true
  const draw = drawOf(state, material, mesh)
  const cost = { reads: 0 }
  draw.getVertexBuffers = () => {
    cost.reads++
    return [mesh.geometry.attributes.position, mesh.instanceMatrix]
  }
  render([draw])
  render([draw])
  cost.reads = 0
  return { draw, mesh, material, cost }
}

test('an idle baked mesh is decided without reading its buffers', () => {
  const state = program()
  const { draw, material, cost } = bakedPool(state)
  const plain = drawOf(state, material)
  render([plain])
  for (let i = 0; i < 3; i++) expect(render([plain, draw])).toEqual([SHARED, NONE])
  expect(render([draw, plain])).toEqual([SHARED, NONE])
  expect(controller.stats).toMatchObject({ sharedDraws: 1, noneDraws: 1, fullDraws: 0 })
  expect(cost.reads).toBe(0)
})

test('a baked mesh follows its instances and every shared input', () => {
  const own = uniform(1)
  const { draw, mesh, material, cost } = bakedPool(program([own]))
  const cases: [string, () => unknown][] = [
    ['epoch', () => bumpRenderImmutabilityEpoch('gi')],
    ['program inputs', () => own.value++],
    ['material', () => material.color.setRGB(0.1, 0.2, 0.3)],
    ['geometry', () => mesh.instanceMatrix.version++],
    ['geometry', () => mesh.geometry.index!.version++],
    ['output target', () => draw.context.height++],
    ['disposed attributes', () => draw._geometries.attributes.disposeVersion++],
  ]
  for (const [reason, edit] of cases) {
    edit()
    expect(render([draw])).toEqual([FULL])
    expect(controller.stats.lastReason).toBe(reason)
    // One trailing frame for the motion vectors after a buffer changed.
    if (reason === 'geometry') expect(render([draw])).toEqual([FULL])
    expect(render([draw])).toEqual([SHARED])
    cost.reads = 0
    expect(render([draw])).toEqual([SHARED])
    expect(cost.reads).toBe(0)
  }
  expect(render([draw], { mode: 'hybrid', isLive: () => true })).toEqual([FULL])
  expect(render([draw])).toEqual([FULL])
  expect(render([draw])).toEqual([SHARED])
  material.map = new VideoTexture({} as HTMLVideoElement)
  for (let i = 0; i < 2; i++) expect(render([draw])).toEqual([FULL])
})

test('a baked mesh with an input of its own keeps the full checks', () => {
  let gain = 1
  const node = uniform(1).onObjectUpdate(({ object }) => (object ? gain : 0))
  const { draw, cost } = bakedPool(program([node]))
  expect(render([draw])).toEqual([SHARED])
  expect(cost.reads).toBe(1)
  gain = 2
  expect(render([draw])).toEqual([FULL])
})

test('a new compiled page leaves the other draws alone, a new document does not', async () => {
  const canvas = Object.assign(new EventTarget(), { getContext: () => ({}) }) as never
  const info = { render: {}, memory: {}, reset() {} }
  const drawn = mock(() => {})
  const stub = { info, domElement: canvas, shadowMap: {}, render: drawn }
  const methods = { init: async () => {}, dispose() {}, setSize() {}, setPixelRatio() {} }
  const engine = await createViewerEngine({
    canvas,
    probeCanvas: canvas,
    createRenderer: () => ({ ...stub, ...methods }) as never,
    gpu: null,
    externalLoop: true,
    bridgeGlobalDemand: false,
  })
  try {
    engine.step(0)
    const before = getRenderImmutabilityEpoch()
    engine.compiler.pageGeneration++
    engine.step(16)
    expect(drawn).toHaveBeenCalledTimes(2)
    expect(getRenderImmutabilityEpoch()).toBe(before)
    engine.residency.setEpoch({ epoch: 'next', sequence: 1, generation: 1 })
    engine.step(32)
    expect(getRenderImmutabilityEpoch()).toBe(before + 1)
  } finally {
    await engine.dispose()
  }
})

test('a material edit refreshes its own draws', () => {
  const state = program()
  const draws = [drawOf(state), drawOf(state)]
  const material = draws[0]!.material as MeshStandardMaterial
  render(draws)
  for (const edit of [
    () => material.color.setRGB(0.1, 0.2, 0.3),
    () => {
      material.opacity = 0.5
    },
    () => {
      material.map = new Texture()
    },
    () => {
      material.map!.needsUpdate = true
    },
    () => {
      material.needsUpdate = true
    },
  ]) {
    edit()
    expect(render(draws)).toEqual([FULL, SHARED])
    expect(controller.stats.lastReason).toBe('material')
    expect(render(draws)).toEqual([SHARED, SHARED])
  }
})

test('objects three rewrites on every draw always refresh', () => {
  const plain = (own: Loose) =>
    drawOf(program(), undefined, Object.assign(new Mesh(new BoxGeometry()), own))
  const dynamic = new InstancedMesh(new BoxGeometry(), new MeshStandardMaterial(), 1)
  dynamic.instanceMatrix.setUsage(DynamicDrawUsage)
  const cases: [string, Loose][] = [
    ['skinned mesh', plain({ isSkinnedMesh: true })],
    ['batched mesh', plain({ isBatchedMesh: true })],
    ['morph targets', plain({ morphTargetInfluences: [0] })],
    ['onBeforeRender', plain({ onBeforeRender: () => {} })],
    ['dynamic instances', drawOf(program(), undefined, dynamic)],
  ]
  for (const [reason, draw] of cases) {
    render([draw])
    expect(render([draw])).toEqual([FULL])
    expect(controller.stats).toMatchObject({ ineligibleDraws: 1, lastReason: reason })
  }
})

test('a video on the material always refreshes', () => {
  const draw = drawOf(program())
  render([draw])
  draw.material.map = new VideoTexture({} as HTMLVideoElement)
  for (let i = 0; i < 2; i++) expect(render([draw])).toEqual([FULL])
  expect(controller.stats.lastReason).toBe('live texture')
})

test('programs with inputs that cannot be followed are rejected', () => {
  const object = (callback: (frame: any) => unknown) => uniform(1).onObjectUpdate(callback as never)
  const cases: [string, Loose][] = [
    ['view position', program([], { updateNodes: [modelViewPosition] })],
    ['unknown object update', program([object(({ camera }) => (camera ? 1 : 0))])],
    ['unknown object update', program([object(({ time }) => time)])],
    ['unknown object update', program([object(() => 1)])],
    [
      'object update before the draw',
      program([], { updateBeforeNodes: [{ updateBeforeType: 'object' }] }),
    ],
    [
      'object update after the draw',
      program([], { updateAfterNodes: [{ updateAfterType: 'object' }] }),
    ],
    ['storage texture', { ...program(), bindings: [{ bindings: [{ store: true }] }] }],
  ]
  for (const [reason, state] of cases) {
    const draw = drawOf(state)
    render([draw])
    expect(render([draw])).toEqual([FULL])
    expect(controller.stats.lastReason).toBe(reason)
  }
})

test('the lighting mask is driven by the material, so it is accepted', () => {
  const mask: Loose[] = []
  sceneLightingMask().traverse((node: Loose) => {
    if (node.isUniformNode && node.updateType === 'object') mask.push(node)
  })
  expect(mask).toHaveLength(2)
  const [first, second] = settledPair(program(mask))
  expect(render([first, second])).toEqual([SHARED, NONE])
})

test('an input driven by the object refreshes only the draw whose value changed', () => {
  const gain = new Map<Object3D, number>()
  const node = uniform(1).onObjectUpdate(({ object }) => gain.get(object!) ?? 1)
  const [first, second] = settledPair(program([node]))
  expect(render([first, second])).toEqual([SHARED, NONE])
  gain.set(second.object, 0)
  expect(render([first, second])).toEqual([SHARED, FULL])
  expect(controller.stats.lastReason).toBe('object inputs')
  expect(render([first, second])).toEqual([SHARED, NONE])
})

test('a callback that starts to read the object moves to per-draw checks', () => {
  let branch = false
  const gain = new Map<Object3D, number>()
  const node = uniform(1).onObjectUpdate((frame) =>
    branch ? (gain.get(frame.object!) ?? 1) : frame.material!.opacity,
  )
  const [first, second] = settledPair(program([node]))
  expect(render([first, second])).toEqual([SHARED, NONE])
  branch = true
  expect(render([first, second])).toEqual([FULL, FULL])
  // The input leaves the material's own list one render later.
  expect(render([first, second])).toEqual([FULL, FULL])
  expect(render([first, second])).toEqual([SHARED, NONE])
  gain.set(second.object, 0.5)
  expect(render([first, second])).toEqual([SHARED, FULL])
})

test('a value outside the render group refreshes when it changes, inside it does not', () => {
  const own = uniform(1)
  const shared = uniform(1).setGroup(renderGroup)
  const state = program([own])
  state.bindings[0]!.bindings.push({
    isNodeUniformsGroup: true,
    groupNode: renderGroup,
    uniforms: [{ nodeUniform: { node: shared } }],
  } as never)
  const [first, second] = settledPair(state)
  shared.value = 2
  expect(render([first, second])).toEqual([SHARED, NONE])
  own.value = 2
  expect(render([first, second])).toEqual([FULL, FULL])
  expect(controller.stats.lastReason).toBe('program inputs')
})

test('a swapped, rewritten or resized texture reaches every draw of the program', () => {
  const attachment = new RenderTarget(4, 4)
  const node = texture(new Texture())
  const [first, second] = settledPair(program([], {}, [node]))
  for (const change of [
    () => {
      node.value = new Texture()
    },
    () => {
      node.value.needsUpdate = true
    },
    () => {
      node.value = attachment.texture
    },
    // Same texture object, same version.
    () => attachment.setSize(9, 9),
  ]) {
    expect(render([first, second])).toEqual([SHARED, NONE])
    change()
    expect(render([first, second])).toEqual([FULL, FULL])
  }
})

test('a texture replaced by a render update reaches the draws of that same render', () => {
  const node = texture(new Texture()) as Loose
  let next: Texture | null = null
  const source = uniform(0).onRenderUpdate(() => {
    if (next) node.value = next
    return 0
  })
  const [first, second] = settledPair(program([], { updateNodes: [source] }, [node]))
  next = new Texture()
  expect(render([first, second])).toEqual([FULL, FULL])
  expect(render([first, second])).toEqual([SHARED, NONE])
})

test('the hook leaves the node manager exactly as it was', () => {
  expect(Object.hasOwn(nodes, 'needsRefresh')).toBe(false)
  render([])
  expect(Object.hasOwn(nodes, 'needsRefresh')).toBe(false)

  const own = { value: () => STOCK, configurable: true, enumerable: false, writable: false }
  Object.defineProperty(nodes, 'needsRefresh', own)
  controller.begin(renderer as WebGPURenderer)
  expect(nodes.needsRefresh).not.toBe(own.value)
  controller.end()
  controller.end()
  expect(Object.getOwnPropertyDescriptor(nodes, 'needsRefresh')).toEqual(own)
})

test('a second hook nests inside, and one left on top only sees the stock method', () => {
  const [first] = settledPair()
  controller.begin(renderer as WebGPURenderer)
  const mine = nodes.needsRefresh
  const wrap = function (this: unknown, draw: Loose) {
    return draw.bundle ? NONE : mine.call(this, draw)
  }
  nodes.needsRefresh = wrap
  nodes.nodeFrame.renderId++
  expect(nodes.needsRefresh(first)).toBe(SHARED)
  // Ended out of order: the outer hook stays, and this one only forwards.
  controller.end()
  expect(nodes.needsRefresh).toBe(wrap)
  expect(nodes.needsRefresh(first)).toBe(STOCK)
})

test('the page can force a mode', () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'location')
  Object.defineProperty(globalThis, 'location', {
    configurable: true,
    value: { search: '?immutability=off' },
  })
  try {
    controller = new RenderImmutabilityController()
    expect(render([drawOf(program())], { mode: 'full' })).toEqual([STOCK])
    expect(controller.stats.mode).toBe('off')
  } finally {
    if (original) Object.defineProperty(globalThis, 'location', original)
    else delete (globalThis as Loose).location
  }
})
