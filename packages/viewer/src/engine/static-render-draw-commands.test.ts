import { afterEach, expect, spyOn, test } from 'bun:test'
import { type BufferGeometry, CustomBlending, LOD, type Material, Mesh, type Object3D } from 'three'
import { vec4 } from 'three/tsl'
import { IndirectStorageBufferAttribute, MeshBasicNodeMaterial } from 'three/webgpu'
import { setRingFadeTier } from '../lib/daylight/material-hooks'
import { classifyGpuPass } from '../lib/gpu-pass-timing'
import {
  beginGpuUploadWindow,
  installGpuUploadSources,
  recordGpuUpload,
} from '../lib/gpu-upload-sources'
import { type Arms, createArms, createSettledArms, drawBoth } from './__tests__/retained-arms'
import {
  bake,
  HELD,
  REPLAYED,
  type RetainedWorld,
  retainedWorld,
  STILL,
} from './__tests__/retained-world'
import { installEngineEmptyDrawGuard } from './renderer-lifecycle'

type Renderer = Arms<RetainedWorld>['stock']['renderer']
type Change = (world: RetainedWorld) => unknown
let arms: Arms<RetainedWorld>
/** Compares the content of each draw and the number of commands of each kind. */
const draw = (change?: Change) => drawBoth(arms, change)
/** The number of draws that reach the GPU in one frame. */
const drawnAfter = (change?: Change) => {
  const { render } = arms.retained.renderer.info
  const before = render.drawCalls
  expect(draw(change).replayed).toBeGreaterThan(0)
  return render.drawCalls - before
}
const settle = async (build = retainedWorld, prepare?: (renderer: Renderer) => void) => {
  arms = await createSettledArms(build, prepare)
}

afterEach(() => arms.retained.controller.dispose())

/** What only the backend knows how to encode, and the number of draws that need it. */
const extra: [string, Change, number][] = [
  ['stencil', ({ mapped }) => Object.assign(mapped, { stencilWrite: true, stencilRef: 3 }), 3],
  ['blend constant', ({ mapped }) => Object.assign(mapped, { blending: CustomBlending }), 3],
  ['wireframe', ({ mapped }) => Object.assign(mapped, { wireframe: true }), 3],
  [
    'indirect draw',
    ({ baked }) => baked[1]!.geometry.setIndirect(new IndirectStorageBufferAttribute(5, 5)),
    1,
  ],
]

test.each(extra)(
  'a draw with another command stays with Three: %s',
  async (reason, change, count) => {
    await settle(() => {
      const world = retainedWorld()
      world.target.stencilBuffer = true
      return world
    })
    const held = { replayed: REPLAYED - count, reasons: { ...HELD, [reason]: count } }
    expect(draw(change)).toEqual(held)
    expect(draw()).toEqual(held)
  },
)

test('a pipeline that turns out to be broken is not used again', async () => {
  await settle()
  const log = spyOn(console, 'error').mockImplementation(() => {})
  for (const { renderer } of [arms.stock, arms.retained])
    renderer.backend.device.popErrorScope = async () => ({ message: 'broken' })
  const all = drawnAfter()
  const recompile: Change = ({ mapped }) =>
    Object.assign(mapped, { flatShading: true, needsUpdate: true })
  expect(drawnAfter(recompile)).toBe(all)
  await new Promise((done) => setTimeout(done))
  expect(drawnAfter()).toBe(all - 3)
  expect(draw()).toEqual(STILL)
  log.mockRestore()
})

const shares: [string, (own: BufferGeometry, other: BufferGeometry) => unknown][] = [
  ['the index', (own, { index }) => own.setIndex(index)],
  ['the vertices', (own, { attributes }) => Object.assign(own.attributes, attributes)],
]

test.each(shares)('%s that another mesh has uploaded again is bound again', async (_, share) => {
  await settle(() => {
    const world = retainedWorld()
    const [first, ...others] = world.baked.slice(1, 4)
    for (const mesh of others) share(mesh.geometry, first!.geometry)
    return world
  })
  // Only the first of the three loses its attributes, but they all lose the buffers.
  const dispose: Change = ({ baked }) => baked[1]!.geometry.dispose()
  expect(draw(dispose).reasons).toEqual({ ...HELD, 'disposed attributes': 3 })
  expect(draw()).toEqual(STILL)
})

test('the backend sees the empty draws that it has been told to drop, and queries', async () => {
  await settle(retainedWorld, installEngineEmptyDrawGuard)
  const all = drawnAfter()
  expect(drawnAfter(({ baked }) => baked[1]!.geometry.setDrawRange(0, 0))).toBe(all - 1)
  expect(draw()).toEqual(STILL)
  const query: Change = ({ baked }) => Object.assign(baked[2]!, { occlusionTest: true })
  for (const change of [query, undefined])
    expect(draw(change)).toEqual({ replayed: REPLAYED - 1, reasons: { ...HELD, 'not kept': 1 } })
})

test('a geometry that loses the positions that no shader reads is as good as empty', async () => {
  const log = spyOn(console, 'warn').mockImplementation(() => {})
  await settle(() => {
    const world = retainedWorld()
    const material = new MeshBasicNodeMaterial()
    material.vertexNode = vec4(0, 0, 0.5, 1)
    ;(world.mover as Mesh<BufferGeometry, Material>).material = material
    return world
  }, installEngineEmptyDrawGuard)
  const all = drawnAfter()
  expect(drawnAfter(({ mover }) => mover.geometry.deleteAttribute('position'))).toBe(all - 1)
  log.mockRestore()
})

test('what is not a single visit of a mesh is left to Three', async () => {
  await settle()
  draw(({ scene, baked }) => {
    scene.children.push(baked[1]!)
    const levels = new LOD()
    levels.addLevel(new Mesh(baked[2]!.geometry, baked[2]!.material))
    scene.add(levels)
    // While a mesh below another one is kept like any other.
    baked[3]!.add(new Mesh(baked[3]!.geometry, baked[3]!.material))
  })
  draw()
  const held = { replayed: REPLAYED + 1, reasons: { ...HELD, 'not kept': 2 } }
  for (let i = 0; i < 2; i++) expect(draw()).toEqual(held)
})

test('a mesh keeps a draw for each material that its fade by distance gives it', async () => {
  await settle()
  const fade = (tier: Parameters<typeof setRingFadeTier>[1]) =>
    draw(({ mover }) => setRingFadeTier(mover, tier)).reasons
  expect(fade('micro')).toEqual({ ...HELD, 'first draw': 1 })
  expect(fade('furniture')).toEqual({ ...HELD, 'first draw': 1 })
  for (const tier of [null, 'micro', 'furniture'] as const) expect(fade(tier)).toEqual(HELD)
})

/** Has the probe of `?perf` name the uploads of `renderer`. The device records each write. */
function nameUploads(renderer: Renderer): void {
  for (const key of ['updateBinding', 'updateAttribute']) {
    const upload = renderer.backend[key]
    renderer.backend[key] = function (...args: unknown[]) {
      recordGpuUpload(1, 'unnamed')
      upload.apply(this, args)
    }
  }
  installGpuUploadSources(renderer as never, classifyGpuPass)
}

test('the upload probe gives each upload the name that it has with Three', async () => {
  await settle(retainedWorld, nameUploads)
  const [stock, retained] = [arms.stock, arms.retained].map((arm) => {
    const { camera, mover } = arm.world
    camera.position.setX(1)
    mover.name = 'mover'
    mover.geometry.attributes.position!.needsUpdate = true
    const uploads = beginGpuUploadWindow()
    arm.frame()
    const { sources, otherCalls } = uploads.finish()
    expect(otherCalls).toBe(0)
    // Three numbers the buffers of both renderers together.
    return sources.map(({ source, calls }) => `${calls} ${source.replace(/_\d+$/, '')}`).sort()
  })
  expect(retained!).toEqual(stock!)
  expect(stock!).toContain('6 scene / uniform buffer / render')
  expect(stock!).toContain('1 scene / geometry attribute / mover / position')
  expect(arms.retained.controller.stats.replayedDraws).toBe(REPLAYED - 1)
})

test('what wraps the render object function later sees every draw', async () => {
  await settle()
  const seen = [arms.stock, arms.retained].map(({ renderer }) => {
    const wrapped = spyOn(renderer, 'renderObject')
    return () => wrapped.mock.calls.length
  })
  expect(draw()).toEqual(STILL)
  expect(seen[0]!()).toBeGreaterThan(REPLAYED)
  expect(seen[1]!()).toBe(seen[0]!())
})

test('a compilation during the frame draws nothing', async () => {
  arms = await createArms(retainedWorld)
  draw()
  draw()
  const added = new Map<unknown, Object3D>()
  for (const arm of [arms.stock, arms.retained]) {
    const material = (arm.world.mapped as Material).clone()
    added.set(arm, bake(new Mesh(arm.world.baked[0]!.geometry, material)))
    arm.world.scene.add(added.get(arm)!)
    const compile = () => {
      const { renderer, world } = arm
      renderer.setRenderTarget(world.target)
      void renderer.compileAsync(world.scene, world.camera)
    }
    const { commands } = arm.frame({}, compile)
    expect(commands.drawIndexed).toBeGreaterThan(REPLAYED)
  }
  draw()
  expect(draw()).toEqual({ replayed: REPLAYED + 1, reasons: HELD })
})
