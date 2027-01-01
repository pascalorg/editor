import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  BoxGeometry,
  type Camera,
  Layers,
  type Material,
  Matrix4,
  Mesh,
  MeshStandardMaterial,
  type Object3D,
  PerspectiveCamera,
  RenderTarget,
} from 'three'
import { ClippingGroup, StandardDrawingPipeline, type WebGPURenderer } from 'three/webgpu'
import { withSuppressedLayoutRevision } from '../lib/layer-pass'
import {
  type Arm,
  type Arms,
  createArms,
  createSettledArms,
  drawBoth,
  expectSame,
} from './__tests__/retained-arms'
import {
  bake,
  HELD,
  REPLAYED,
  type RetainedWorld,
  retainedWorld,
  watchLayers,
} from './__tests__/retained-world'

let arms: Arms<RetainedWorld>
const draw = () => drawBoth(arms)
/** Instead of the arms that each test starts with. */
const settle = async (build: () => RetainedWorld) => {
  arms.retained.controller.dispose()
  arms = await createSettledArms(build)
}

beforeEach(async () => {
  arms = await createSettledArms(retainedWorld)
})
afterEach(() => arms.retained.controller.dispose())

/** The opaque draws of the last frame. */
const opaqueItems = ({ renderer, world: { scene, camera } }: Arm<RetainedWorld>): Item[] => [
  ...renderer._renderLists.get(scene, camera, renderer.lighting).opaque,
]
type Item = { object: Object3D }
/** Whether plain Three draws the mesh, and so the viewer: the frames are compared. */
const isDrawn = (mesh: 'mover' | 'instanced') =>
  opaqueItems(arms.stock).some(({ object }) => object === arms.stock.world[mesh])

test('only the beauty pass is submitted again', () => {
  const side = new PerspectiveCamera(60, 1, 0.1, 100)
  side.position.set(1, 1, 9)
  const other = new RenderTarget(16, 16, { depthBuffer: false })
  const passes = [arms.stock, arms.retained].map((arm) =>
    arm.frame({}, ({ renderer, world: { scene, camera, target } }) => {
      const { drawingPipeline: pipeline } = renderer
      const push = pipeline.pushRenderItem
      const lists = new Set<Record<string, unknown>>()
      pipeline.pushRenderItem = function (list: Record<string, unknown>, ...item: unknown[]) {
        lists.add(list)
        push.call(this, list, ...item)
      }
      // The same list of Three serves every pass with the camera of the beauty pass.
      for (const [view, from] of [
        [other, camera],
        [target, side],
        [target, camera],
        [other, camera],
      ] as const) {
        lists.clear()
        renderer.setRenderTarget(view)
        renderer.render(scene, from)
        const stock = [...lists].every((list) => list.renderItems)
        expect(stock).toBe(arm === arms.stock || view === other || from === side)
      }
      delete pipeline.pushRenderItem
    }),
  )
  expectSame(passes[1]!, passes[0]!)
  // The frame draws the beauty pass once more after these.
  const { replayedDraws, fallbackReasons } = arms.retained.controller.stats
  expect(replayedDraws).toBe(2 * REPLAYED)
  expect(fallbackReasons).toEqual(HELD)
})

/** With these, the order in which Three collects the draws counts: they are left to it. */
const orders: [string, (renderer: WebGPURenderer) => unknown][] = [
  ['its own sort', (renderer) => renderer.setOpaqueSort((a, b) => a.groupOrder - b.groupOrder)],
  ['no sort', (renderer) => Object.assign(renderer, { sortObjects: false })],
]

test.each(orders)('a host with %s gets the draws as Three collects them', (_name, order) => {
  for (const { renderer } of [arms.stock, arms.retained]) order(renderer)
  for (let i = 0; i < 2; i++) expect(draw()).toEqual({ replayed: 0, reasons: {} })
})

type Step = (world: RetainedWorld) => void
const setMask: Step = ({ baked }) => baked[3]!.layers.set(3)
const setMaskInSilence: Step = (world) => withSuppressedLayoutRevision(() => setMask(world))
const replaceLayers: Step = ({ baked }) => {
  const layers = new Layers()
  layers.set(3)
  baked[3]!.layers = layers
}
/** The lists of the static pass still have it. */
const leaveScene: Step = ({ scene, baked }) => {
  baked[3]!.removeFromParent()
  scene.children.push(baked[3]!)
}
const stopWatching: Step = ({ index }) => index!.dispose()
const watchAgain: Step = (world) => {
  stopWatching(world)
  watchLayers(world)
}
const hidings: [string, Step | null, Step][] = [
  ['its mask', null, setMask],
  ['its mask, unannounced', null, setMaskInSilence],
  ['other layers', null, replaceLayers],
  ['its mask, out of the scene', leaveScene, setMask],
  ['other layers, out of the scene', leaveScene, replaceLayers],
  ['its mask, no longer watched', stopWatching, setMask],
  ['other layers, no longer watched', stopWatching, replaceLayers],
  ['its mask, unannounced to a new index', watchAgain, setMaskInSilence],
]

test.each(hidings)('a mesh of a watched scene is hidden by %s', async (_name, before, hide) => {
  await settle(() => {
    const world = retainedWorld()
    watchLayers(world)
    return world
  })
  expect(drawBoth(arms, before ?? undefined).replayed).toBe(REPLAYED)
  expect(drawBoth(arms, hide).replayed).toBe(REPLAYED - 1)
})

test.each([
  ['a watched', true],
  ['any other', false],
])('the group that cuts the building in %s scene can get other children', async (_, watched) => {
  // As the static pass does it, without a word to the index of the layers.
  await settle(() => {
    const world = retainedWorld()
    if (watched) watchLayers(world)
    const { scene, baked } = world
    const cut = new ClippingGroup()
    cut.children = baked.slice(0, 4)
    scene.children = [...scene.children.filter((child) => !cut.children.includes(child)), cut]
    return world
  })
  expect(draw().replayed).toBe(REPLAYED)
  const uncover: Step = ({ scene }) => {
    const cut = scene.children.at(-1)!
    cut.children = cut.children.slice(1)
  }
  for (const left of [1, 2]) expect(drawBoth(arms, uncover).replayed).toBe(REPLAYED - left)
})

test('the draws come in the order of a reversed depth', async () => {
  arms.retained.controller.dispose()
  arms = await createArms(retainedWorld, { parameters: { reversedDepthBuffer: true } })
  for (let i = 0; i < 2; i++) draw()
  expect(draw()).toEqual({ replayed: REPLAYED, reasons: HELD })
})

test('a hidden scene draws nothing', () => {
  const hide: Step = ({ scene }) => Object.assign(scene, { visible: false })
  expect(drawBoth(arms, hide)).toEqual({ replayed: 0, reasons: {} })
})

test('a still frame makes no new item', () => {
  const items = opaqueItems(arms.retained)
  draw()
  for (const [i, item] of opaqueItems(arms.retained).entries()) expect(item).toBe(items[i]!)
})

const outOfView: Step = ({ mover }) => mover.position.setX(60)
/** The mesh is out of view by where it stands, and the size of its geometry. */
const returns: [string, Step][] = [
  ['its scale', ({ mover }) => mover.scale.setX(100)],
  ['its flag', ({ mover }) => Object.assign(mover, { frustumCulled: false })],
  ['a test of its own', ({ mover }) => Object.assign(mover, { intersectsFrustum: () => true })],
  [
    'another geometry',
    ({ mover }) => Object.assign(mover, { geometry: new BoxGeometry(200, 1, 1) }),
  ],
  [
    'another matrix',
    ({ mover }) => {
      mover.matrixWorld = mover.matrixWorld.clone()
      mover.position.setX(0)
    },
  ],
  ['a turn of the camera', ({ camera }) => camera.lookAt(60, 1, 1)],
]

test.each(returns)('a mesh out of view is drawn again after %s', (_name, change) => {
  drawBoth(arms, outOfView)
  expect(isDrawn('mover')).toBe(false)
  drawBoth(arms, change)
  expect(isDrawn('mover')).toBe(true)
})

test('an instanced mesh is where its instances are', async () => {
  await settle(() => {
    const world = retainedWorld()
    const { instanced } = world
    instanced.matrixWorld.makeTranslation(60, 0, 0)
    for (let i = 0; i < 3; i++)
      instanced.setMatrixAt(i, new Matrix4().makeTranslation(i - 60, -2, -4))
    return world
  })
  expect(isDrawn('instanced')).toBe(true)
  expect(draw().replayed).toBe(REPLAYED)
})

test('a hook on the culling test is not asked about what is out of view, and can hide more', () => {
  const [stock, retained] = [arms.stock, arms.retained].map(({ renderer, world }) => {
    const { drawingPipeline: pipeline } = renderer
    const { isCulled } = pipeline
    const asked = new Set<string>()
    pipeline.isCulled = function (object: Object3D, camera: Camera) {
      asked.add(object === world.mover ? 'mover' : 'other')
      return object === world.baked[0] || isCulled.call(this, object, camera)
    }
    return asked
  })
  expect(drawBoth(arms, outOfView)).toEqual({ replayed: REPLAYED - 2, reasons: HELD })
  expect([...stock!].sort()).toEqual(['mover', 'other'])
  expect([...retained!]).toEqual(['other'])
})

test('a pipeline that culls in its own way decides alone', async () => {
  class Everything extends StandardDrawingPipeline {
    override isCulled() {
      return false
    }
  }
  const all = await createSettledArms(retainedWorld, (renderer) => {
    renderer.drawingPipeline = new Everything()
  })
  // A move takes one more frame to settle.
  for (const change of [outOfView, undefined]) drawBoth(all, change)
  expect(drawBoth(all)).toEqual({ replayed: REPLAYED, reasons: HELD })
  all.retained.controller.dispose()
})

const fail = () => {
  throw new Error('halfway')
}
const failures: [string, (mover: Mesh) => () => void][] = [
  [
    'the projection',
    (mover) => {
      const { geometry } = mover
      Object.defineProperty(mover, 'geometry', { configurable: true, get: fail })
      return () => Object.defineProperty(mover, 'geometry', { value: geometry, writable: true })
    },
  ],
  [
    'the draws',
    (mover) => {
      const { onBeforeRender } = mover
      mover.onBeforeRender = fail
      return () => Object.assign(mover, { onBeforeRender })
    },
  ],
]

test.each(failures)('a frame that fails halfway through %s leaves nothing behind', (_, arrange) => {
  for (const arm of [arms.stock, arms.retained]) {
    const { scene, mover, opaque } = arm.world
    scene.add(bake(new Mesh(new BoxGeometry(), opaque[0])))
    scene.children.unshift(scene.children.pop()!)
    const restore = arrange(mover)
    expect(() => arm.frame()).toThrow('halfway')
    restore()
  }
  // Three has not left the pass: it counts the next one as nested, with render objects of its own.
  draw()
  expect(draw()).toEqual({ replayed: REPLAYED + 1, reasons: HELD })
})

test('a material swapped on the way to the list has its own draw to submit', () => {
  const swap = ({ renderer, world }: Arm<RetainedWorld>, far: Material | null) => {
    const { drawingPipeline: pipeline } = renderer
    delete pipeline.pushRenderItem
    if (!far) return
    const push = pipeline.pushRenderItem
    pipeline.pushRenderItem = function (
      list: any,
      object: any,
      geometry: any,
      own: any,
      ...rest: any[]
    ) {
      push.call(this, list, object, geometry, object === world.baked[1] ? far : own, ...rest)
    }
  }
  const far = new MeshStandardMaterial({ color: 0x808080 })
  const drawWith = (material: Material | null) => {
    for (const arm of [arms.stock, arms.retained]) swap(arm, material)
    return draw().reasons
  }
  expect(drawWith(far)).toEqual({ ...HELD, 'first draw': 1 })
  expect(drawWith(far)).toEqual(HELD)
  // Neither of the two is lost while the other is drawn.
  expect(drawWith(null)).toEqual(HELD)
  expect(drawWith(far)).toEqual(HELD)
})
