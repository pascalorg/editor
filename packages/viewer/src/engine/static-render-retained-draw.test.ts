import { afterEach, expect, spyOn, test } from 'bun:test'
import {
  BatchedMesh,
  Bone,
  BoxGeometry,
  BufferAttribute,
  type Camera,
  DepthTexture,
  DynamicDrawUsage,
  FloatType,
  Fog,
  InstancedMesh,
  type Material,
  Mesh,
  MeshStandardMaterial,
  type Object3D,
  PointLight,
  RenderTarget,
  Scene,
  Skeleton,
  SkinnedMesh,
  SRGBColorSpace,
  Vector3,
  VideoTexture,
} from 'three'
import { uniform } from 'three/tsl'
import { MeshStandardNodeMaterial, type WebGPURenderer } from 'three/webgpu'
import { setActiveBeautyRenderHook } from '../lib/beauty-pass-hook'
import { type Arms, createArms, createSettledArms, drawBoth } from './__tests__/retained-arms'
import {
  bake,
  dataTexture,
  HELD,
  REPLAYED,
  type RetainedWorld,
  retainedWorld,
  STILL,
} from './__tests__/retained-world'
import { bumpRenderImmutabilityEpoch, type ImmutabilityFrame } from './static-render-immutability'
import { observeRetainedDraws, type RetainedDrawStats } from './static-render-retained-draw'

/** What Three keeps for the replayed draws. The second range of a page needs nothing after the first. */
const KEPT = REPLAYED - 1
type Change = (world: RetainedWorld) => unknown
type Hook = (...args: unknown[]) => void
let arms: Arms<RetainedWorld>
const draw = (change?: Change, inputs?: ImmutabilityFrame) => drawBoth(arms, change, inputs)
const settle = async (build = retainedWorld) => {
  arms = await createSettledArms(build)
}

afterEach(() => {
  setActiveBeautyRenderHook(null)
  arms.retained.controller.dispose()
})

function shadowedWorld() {
  const world = retainedWorld()
  world.sun.castShadow = true
  for (const mesh of world.baked) mesh.castShadow = mesh.receiveShadow = true
  return world
}

function withQuery<T>(search: string, run: () => T): T {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'location')
  Object.defineProperty(globalThis, 'location', { configurable: true, value: { search } })
  try {
    return run()
  } finally {
    if (original) Object.defineProperty(globalThis, 'location', original)
    else delete (globalThis as { location?: unknown }).location
  }
}

test('a still frame submits every opaque draw again without asking Three for it', async () => {
  await settle()
  const { renderer } = arms.retained
  const lookup = spyOn(renderer._objects, 'get')
  const pipeline = spyOn(renderer._pipelines, 'updateForRender')
  const submit = spyOn(renderer.backend, 'draw')
  expect(draw(({ camera }) => camera.position.setX(0.5))).toEqual(STILL)
  // What is left: the glass, one of its panes in two passes.
  expect(lookup).toHaveBeenCalledTimes(4)
  expect(pipeline).toHaveBeenCalledTimes(4)
  expect(submit).toHaveBeenCalledTimes(REPLAYED + 4)
})

test.each([
  ['lights', retainedWorld],
  ['a shadow', shadowedWorld],
])('the shared groups of %s are refreshed once, not for each material', async (_, build) => {
  await settle(build)
  const [stock, kept] = [arms.stock.frame(), arms.retained.frame()]
  expect(kept.calls.writeBuffer).toBe(stock.calls.writeBuffer)
  const groups = new Set<unknown>()
  for (const { _bindings } of arms.retained.renderer._objects._renderObjects)
    for (const { bindings } of _bindings)
      for (const binding of bindings) if (binding.groupNode?.shared) groups.add(binding)
  const { sharedDraws } = arms.retained.controller.stats
  expect(sharedDraws).toBeLessThanOrEqual(groups.size)
  draw(({ sun }) => Object.assign(sun.shadow, { bias: 0.01, normalBias: 0.02, radius: 3 }))
  await withQuery('?retainedDraw=0', () => settle(build))
  expect(arms.retained.controller.stats.sharedDraws).toBeGreaterThan(2 * sharedDraws)
})

const runs: string[] = []
/** What such a node does to the others cannot be known in advance. */
const unsettled: [string, () => object][] = [
  [
    'an update that asks to run again',
    () => ({ updateBeforeType: 'render', updateBefore: () => runs.push('before') < 0 }),
  ],
  [
    'an update after the draw',
    () => ({ updateAfterType: 'render', updateAfter: () => runs.push('after') }),
  ],
]

test.each(unsettled)('%s runs for each material, as without the switch', async (_name, make) => {
  const build = () => {
    const world = retainedWorld()
    for (const mesh of world.baked) {
      const material = new MeshStandardNodeMaterial()
      material.metalnessNode = Object.assign(uniform(0.5), make())
      mesh.material = material
    }
    return world
  }
  const counts: number[] = []
  for (const search of ['', '?retainedDraw=0']) {
    await withQuery(search, () => settle(build))
    runs.length = 0
    draw()
    counts.push(runs.length)
  }
  expect(counts[0]).toBe(counts[1]!)
  expect(counts[0]).toBeGreaterThanOrEqual(2 * arms.retained.world.baked.length)
})

test('a draw whose pipeline is still compiling is not kept', async () => {
  arms = await createArms(retainedWorld)
  const pending = [arms.stock, arms.retained].map(({ renderer }) =>
    spyOn(renderer._pipelines, 'isReady').mockReturnValue(false),
  )
  for (let i = 0; i < 2; i++)
    expect(draw()).toEqual({ replayed: 0, reasons: { 'pipeline not ready': REPLAYED, ...HELD } })
  for (const spy of pending) spy.mockRestore()
  draw()
  expect(draw()).toEqual(STILL)
})

test('the switch leaves every draw to Three', async () => {
  await withQuery('?retainedDraw=0', () => settle())
  const { renderer, controller } = arms.retained
  expect(draw()).toEqual({ replayed: 0, reasons: {} })
  expect(controller.stats.noneDraws).toBeGreaterThan(0)
  for (const [owner, key] of [
    [renderer, '_renderObjects'],
    [renderer, '_renderObjectDirect'],
    [renderer.drawingPipeline, 'project'],
  ] as const)
    expect(Object.hasOwn(owner, key)).toBe(false)
})

const all = (reason: string) => ({ [reason]: KEPT, ...HELD })
const some = (reason: string, count: number) => ({ [reason]: count, ...HELD })
const spare = new BoxGeometry(3, 1, 1)

/** The draws that go back to Three after a change, and why. The others are submitted as they are. */
const invalidations: [string, Change, Record<string, number>][] = [
  ['an epoch', () => void bumpRenderImmutabilityEpoch('gi'), all('epoch')],
  ['a resized target', ({ target }) => target.setSize(20, 20), all('output target')],
  ['another light', ({ scene }) => scene.add(new PointLight(0xffffff, 1)), all('lighting')],
  ['a hidden light', ({ lamp }) => Object.assign(lamp, { visible: false }), all('lighting')],
  [
    'a new version of a material',
    ({ mapped }) => Object.assign(mapped, { needsUpdate: true }),
    some('material', 3),
  ],
  ['a color', ({ mapped }) => void mapped.color.set(0x123456), some('material', 3)],
  ['a roughness', ({ mapped }) => Object.assign(mapped, { roughness: 0.2 }), some('material', 3)],
  [
    'a pipeline state',
    ({ mapped }) => Object.assign(mapped, { depthWrite: false }),
    some('material', 3),
  ],
  [
    'a written texture',
    ({ mapped }) => Object.assign(mapped.map!, { needsUpdate: true }),
    some('material', 3),
  ],
  ['a disposed texture', ({ mapped }) => mapped.map!.dispose(), some('material', 3)],
  [
    'a swapped texture',
    ({ mapped }) => Object.assign(mapped, { map: dataTexture(1) }),
    some('material', 3),
  ],
  ['a disposed material', ({ mapped }) => mapped.dispose(), some('disposed', 3)],
  ['a uniform', ({ tint }) => void tint.value.set(0x654321), some('program inputs', 2)],
  // Three meshes share the page.
  [
    'a disposed geometry',
    ({ baked }) => baked[0]!.geometry.dispose(),
    some('disposed attributes', 3),
  ],
  [
    'a written index',
    ({ baked }) => Object.assign(baked[1]!.geometry.index!, { needsUpdate: true }),
    some('geometry', 1),
  ],
  [
    'another geometry',
    ({ baked }) => Object.assign(baked[1]!, { geometry: spare.clone() }),
    some('geometry', 1),
  ],
  [
    'another attribute',
    ({ baked }) => baked[1]!.geometry.setAttribute('position', spare.attributes.position.clone()),
    some('geometry', 1),
  ],
  [
    'a moved instance',
    ({ instanced }) => Object.assign(instanced.instanceMatrix, { needsUpdate: true }),
    some('geometry', 1),
  ],
  [
    'other instances',
    ({ instanced }) =>
      Object.assign(instanced, { instanceMatrix: instanced.instanceMatrix.clone() }),
    some('geometry', 1),
  ],
  [
    'other instance colors',
    ({ instanced }) =>
      Object.assign(instanced, { instanceColor: instanced.instanceColor!.clone() }),
    some('geometry', 1),
  ],
  [
    'another index',
    ({ baked }) => baked[1]!.geometry.setIndex(baked[1]!.geometry.index!.clone()),
    some('geometry', 1),
  ],
  [
    'the vertices of what is not baked',
    ({ mover }) => Object.assign(mover.geometry.attributes.position!, { needsUpdate: true }),
    some('geometry', 1),
  ],
  ['other lights', (world) => Object.assign(world, { lighting: 1 }), all('first draw')],
  [
    'another color space',
    ({ target }) => Object.assign(target.texture, { colorSpace: SRGBColorSpace }),
    all('output format'),
  ],
  [
    'another depth format',
    ({ target }) => {
      target.depthTexture = new DepthTexture(16, 16, FloatType)
      target.dispose()
    },
    all('output format'),
  ],
  ['a moved object', ({ mover }) => mover.position.setX(0.3), some('moved', 1)],
  ['a mirrored object', ({ mover }) => Object.assign(mover.scale, { x: -1 }), some('moved', 1)],
  [
    'another clipping plane',
    ({ clip }) => clip.clippingPlanes.push(clip.clippingPlanes[0]!.clone()),
    some('clipping', 3),
  ],
  [
    'clipping turned off',
    ({ clip }) => Object.assign(clip, { enabled: false }),
    some('clipping', 3),
  ],
  [
    'shadows received',
    ({ baked }) => Object.assign(baked[1]!, { receiveShadow: true }),
    some('lighting', 1),
  ],
]

test.each(invalidations)('%s goes back to Three, once', async (_name, change, reasons) => {
  await settle()
  expect(draw(change).reasons).toEqual(reasons)
  // Instances settle once for their content and once for their buffer.
  draw()
  draw()
  expect(draw()).toEqual(STILL)
})

const hidden = [new MeshStandardMaterial({ visible: false })]
/** What the submission reads itself, or Three before it, and the number of draws it leaves. */
const free: [string, Change, number][] = [
  ['the camera', ({ camera }) => camera.position.setY(2), 0],
  ['a turned camera', ({ camera }) => void camera.rotation.set(-0.1, 0.2, 0), 0],
  ['a light', ({ lamp }) => Object.assign(lamp, { intensity: 1 }), 0],
  ['a shared uniform', ({ exposure }) => Object.assign(exposure, { value: 0.5 }), 0],
  ['a moved clipping plane', ({ clip }) => clip.clippingPlanes[0]!.translate(new Vector3(0, 1)), 0],
  ['a draw range', ({ baked }) => baked[1]!.geometry.setDrawRange(6, 12), 0],
  [
    'another draw range',
    ({ baked }) => Object.assign(baked[1]!.geometry, { drawRange: { start: 0, count: 6 } }),
    0,
  ],
  ['the instance count', ({ instanced }) => Object.assign(instanced, { count: 2 }), 0],
  ['no instance left', ({ instanced }) => Object.assign(instanced, { count: 0 }), 0],
  ['the draw order', ({ baked }) => Object.assign(baked[7]!, { renderOrder: -1 }), 0],
  ['the draw order of a group', ({ clip }) => Object.assign(clip, { renderOrder: 1 }), 0],
  ['new ranges', ({ ranged }) => ranged.geometry.addGroup(30, 6, 0), 1],
  ['ranges of a hidden material', ({ ranged }) => Object.assign(ranged, { material: hidden }), -3],
  ['a hidden material', ({ opaque }) => Object.assign(opaque[4]!, { visible: false }), -2],
  ['a hidden mesh', ({ baked }) => Object.assign(baked[1]!, { visible: false }), -1],
  ['a removed mesh', ({ baked }) => baked[2]!.removeFromParent(), -1],
  ['a mesh out of view', ({ mover }) => mover.position.setX(500), -1],
  // Three counts disposals for all of its buffers together.
  ['the buffers of glass', ({ panes }) => panes[0]!.geometry.dispose(), 0],
]

test('what the submission reads costs no draw its place', async () => {
  await settle()
  let replayed = REPLAYED
  for (const [name, change, more] of free) {
    replayed += more
    expect(draw(change), name).toEqual({ replayed, reasons: HELD })
    expect(draw(), name).toEqual({ replayed, reasons: HELD })
  }
})

const boxOf = (material: Material) => bake(new Mesh(new BoxGeometry(), material))
/** Draws that are refreshed for a reason of their own, by that reason. */
const excluded: Record<string, () => Object3D> = {
  'skinned mesh'() {
    const geometry = new BoxGeometry()
    const { count } = geometry.attributes.position
    geometry.setAttribute('skinIndex', new BufferAttribute(new Uint16Array(count * 4), 4))
    geometry.setAttribute('skinWeight', new BufferAttribute(new Float32Array(count * 4), 4))
    const mesh = new SkinnedMesh(geometry, new MeshStandardMaterial())
    mesh.add(new Bone())
    mesh.bind(new Skeleton([mesh.children[0] as Bone]))
    return mesh
  },
  'batched mesh'() {
    const mesh = new BatchedMesh(1, 24, 36, new MeshStandardMaterial())
    mesh.addInstance(mesh.addGeometry(new BoxGeometry()))
    return mesh
  },
  'morph targets'() {
    const geometry = new BoxGeometry()
    geometry.morphAttributes.position = [geometry.attributes.position.clone()]
    return new Mesh(geometry, new MeshStandardMaterial())
  },
  'dynamic instances'() {
    const mesh = new InstancedMesh(new BoxGeometry(), new MeshStandardMaterial(), 2)
    mesh.instanceMatrix.setUsage(DynamicDrawUsage)
    return mesh
  },
  onBeforeRender: () =>
    Object.assign(boxOf(new MeshStandardMaterial()), { onBeforeRender: () => {} }),
  callbacks: () => Object.assign(boxOf(new MeshStandardMaterial()), { onAfterRender: () => {} }),
  'live texture'() {
    const map = new VideoTexture({ videoWidth: 0, addEventListener() {} } as never)
    map.colorSpace = SRGBColorSpace
    return boxOf(new MeshStandardMaterial({ map }))
  },
}

test('what has to be refreshed all the time always goes through Three', async () => {
  await settle(() => {
    const world = retainedWorld()
    for (const make of Object.values(excluded)) {
      const object = make()
      world.scene.add(object)
      object.updateMatrixWorld()
    }
    return world
  })
  const reasons = Object.fromEntries(Object.keys(excluded).map((reason) => [reason, 1]))
  for (let i = 0; i < 2; i++)
    expect(draw()).toEqual({ replayed: REPLAYED, reasons: { ...HELD, ...reasons } })
})

test('what is being edited goes through Three, and comes back after one more frame', async () => {
  await settle()
  const isLive = (object: Object3D) => object === arms.retained.world.baked[1]
  const editing = { mode: 'hybrid', isLive } as const
  for (let i = 0; i < 2; i++) expect(draw(undefined, editing).reasons).toEqual(some('live edit', 1))
  expect(draw(undefined, { mode: 'hybrid' }).reasons).toEqual(some('settle', 1))
  expect(draw(undefined, { mode: 'hybrid' }).reasons).toEqual(HELD)
  const everything = draw(undefined, { mode: 'hybrid', globalLiveEdit: true })
  expect(everything).toEqual({ replayed: 0, reasons: { 'live edit': REPLAYED, ...HELD } })
})

test('a stock frame submits nothing by itself, and the draws are kept again after it', async () => {
  await settle()
  const nothing = { replayed: 0, reasons: {} }
  for (const inputs of [{ bypass: true }, { mode: 'off' }] as const) {
    expect(draw(undefined, inputs)).toEqual(nothing)
    expect(draw()).toEqual({ replayed: 1, reasons: { 'refreshed unseen': KEPT, ...HELD } })
    expect(draw()).toEqual(STILL)
  }
  // The caller does not vouch for the bundles, which want their own list of draws.
  expect(draw(undefined, { bundlesBypassed: false })).toEqual(nothing)
  for (const { renderer } of [arms.stock, arms.retained]) renderer.highPrecision = true
  expect(draw()).toEqual(nothing)
})

test.each(['baked', 'panes'] as const)(
  'an attribute swapped after a disposal reaches all of the %s that share it',
  async (which) => {
    await settle(() => {
      const world = retainedWorld()
      const [first, second] = world[which]
      second!.geometry = first!.geometry
      return world
    })
    // Three looks at the attributes by itself the second time it is asked for a pipeline.
    draw(() => void bumpRenderImmutabilityEpoch('gi'))
    draw((world) => world[which][0]!.geometry.dispose())
    draw((world) =>
      world[which][0]!.geometry.setAttribute('position', spare.attributes.position.clone()),
    )
  },
)

test('a stock frame sees a value that has come back since the last one', async () => {
  await settle()
  const paint = (color: number) => (world: RetainedWorld) => world.opaque[0]!.color.set(color)
  draw(paint(0x111111), { bypass: true })
  draw(paint(0x222222))
  draw(paint(0x111111), { bypass: true })
})

test('a material recompiled between two of its draws has the second one compiled again', async () => {
  await settle()
  draw(({ baked, mapped }) => {
    baked[6]!.onBeforeRender = () => {
      mapped.flatShading = !mapped.flatShading
      mapped.needsUpdate = true
    }
  })
  for (let i = 0; i < 3; i++) draw()
})

test('what a render between two draws leaves behind reaches the rest of the pass', async () => {
  await settle()
  const [other, empty] = [new RenderTarget(8, 8), new Scene()]
  const { reasons } = draw(({ scene, camera, target, baked }) => {
    baked[4]!.onBeforeRender = (renderer) => {
      const outer = renderer as unknown as WebGPURenderer
      outer.setRenderTarget(other)
      outer.render(empty, camera)
      outer.setRenderTarget(target)
      scene.fog = new Fog(0xffffff, 1, 30)
    }
  })
  expect(reasons).toEqual({ ...HELD, onBeforeRender: 1, lighting: 7 })
})

test('a render object function can draw another mesh than the one it is given', async () => {
  await settle()
  for (const { renderer, world } of [arms.stock, arms.retained]) {
    // Both have the same material.
    const [given, other] = [world.baked[1]!, world.baked[7]!]
    renderer.setRenderObjectFunction((object: Object3D, ...rest: unknown[]) => {
      ;(renderer.renderObject as Hook)(object === given ? other : object, ...rest)
    })
  }
  expect(draw()).toEqual({ replayed: REPLAYED - 1, reasons: { ...HELD, 'not kept': 1 } })
})

test('an input found to follow the object is read for each draw from then on', async () => {
  await settle()
  const refused = (reason: string) => ({ replayed: REPLAYED - 1, reasons: some(reason, 1) })
  const found = draw(({ branch }) => Object.assign(branch, { readsObject: true }))
  expect(found).toEqual(refused('program inputs'))
  // The input leaves the material's own list one render later.
  expect(draw()).toEqual(refused('material'))
  for (const rough of [0.1, 0.2, 0.3]) {
    const written = draw(({ branched }) => Object.assign(branched.userData, { rough }))
    expect(written).toEqual(refused('object inputs'))
    expect(draw()).toEqual(STILL)
  }
})

test('a render object function that only forwards hears of every draw, any other runs', async () => {
  await settle()
  const run = (declared: boolean) =>
    [arms.stock, arms.retained].map((arm) => {
      const { renderer, world } = arm
      const { scene, camera, target } = world
      const seen: string[] = []
      let calls = 0
      const observe = (
        object: Object3D,
        from: Camera,
        geometry: any,
        own: Material,
        group: any,
      ) => {
        expect(from).toBe(camera)
        seen.push([object.id - scene.id, geometry.id - scene.id, own.type, group?.start].join())
      }
      const hook = (
        object: any,
        from: any,
        view: any,
        geometry: any,
        own: any,
        group: any,
        ...rest: any[]
      ) => {
        calls++
        renderer.renderObject(object, from, view, geometry, own, group, ...rest)
        observe(object, view, geometry, own, group)
      }
      if (declared) observeRetainedDraws(hook, observe)
      setActiveBeautyRenderHook({ hook, scene, camera, target, previous: null })
      renderer.setRenderObjectFunction(hook)
      arm.frame()
      renderer.setRenderObjectFunction(null)
      return { seen, calls }
    })
  for (const declared of [true, false]) {
    const [stock, retained] = run(declared)
    expect(retained!.seen.length).toBe(REPLAYED + 3)
    expect(retained!.seen.map((line) => line.split(',').slice(2))).toEqual(
      stock!.seen.map((line) => line.split(',').slice(2)),
    )
    expect(arms.retained.controller.stats.replayedDraws).toBe(REPLAYED)
    // The meshes that are not baked are still handed to it, and submitted again below.
    if (declared) expect(retained!.calls).toBeLessThan(stock!.calls)
    else expect(retained!.calls).toBe(stock!.calls)
  }
})

test('the page can read what happened, until the controller is disposed', async () => {
  const host = globalThis as { window?: { __pascalRetainedDraw?: () => RetainedDrawStats } }
  host.window = {}
  try {
    await settle()
    expect(host.window.__pascalRetainedDraw!()).toEqual({
      enabled: true,
      replayedDraws: REPLAYED,
      fallbackDraws: 0,
      fallbackReasons: HELD,
      sharedRefreshes: 6,
      captureFrames: 1,
      // The second range of a page is already submitted again in the first frame.
      replayFrames: 2,
      lastFallbackReason: 'first draw',
    })
    const { renderer, controller } = arms.retained
    controller.dispose()
    expect(host.window).toEqual({})
    for (const key of ['_renderObjects', '_renderObjectDirect'])
      expect(Object.hasOwn(renderer, key)).toBe(false)
    expect(Object.hasOwn(renderer.drawingPipeline, 'project')).toBe(false)
  } finally {
    delete host.window
  }
})
