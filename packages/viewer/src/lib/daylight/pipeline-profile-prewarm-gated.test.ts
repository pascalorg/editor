import { afterEach, expect, test } from 'bun:test'
import { BoxGeometry, BufferAttribute, Group, Layers, Mesh, SpotLight } from 'three'
import { attribute, color, float, fog, rangeFogFactor } from 'three/tsl'
import { MeshStandardNodeMaterial } from 'three/webgpu'
import {
  type Arm,
  type Arms,
  createSettledArms,
  drawBoth,
} from '../../engine/__tests__/retained-arms'
import { bake, type RetainedWorld, retainedWorld } from '../../engine/__tests__/retained-world'
import { shareBatchBuilds } from '../shared-batch-builds'
import {
  type PipelineProfilePrewarm,
  startPipelineProfilePrewarm,
} from './pipeline-profile-prewarm'
import { bakedStorey, hiddenStorey } from './prewarm-storey.fixture'
import { type BeautyScenePass, registerRoomShadowSpots } from './room-shadow-lighting'
import { gateRoomSpot } from './room-spot-gate'

// The viewer as it is by default: the room spots stay among the lights, so the pass has a single
// lighting, and it takes the fog off the scene while it draws, to add it behind.

type Any = Record<string, any>
type RoomArm = Arm<RetainedWorld>

let arms: Arms<RetainedWorld>
let prewarm: PipelineProfilePrewarm | null = null

afterEach(async () => {
  await prewarm?.dispose()
  prewarm = null
  arms?.retained.controller.dispose()
})

function gatedWorld(change?: (world: RetainedWorld) => void): RetainedWorld {
  const world = retainedWorld()
  const spots = [0, 1, 2].map((slot) => {
    const spot = new SpotLight(0xffffff, 0)
    spot.position.set(slot, 3, 1)
    spot.castShadow = true
    gateRoomSpot(spot)
    return spot
  })
  world.scene.add(...spots)
  registerRoomShadowSpots(world.scene, spots)
  change?.(world)
  return world
}

const setFog = ({ scene }: RetainedWorld, fogNode: unknown) => Object.assign(scene, { fogNode })
const haze = () => fog(color(0x99aabb), rangeFogFactor(5, 50))

/** Every pipeline asked for with a promise, by the vertex buffers it is for. */
function acceptAsyncPipelines({ gpu }: RoomArm): string[] {
  const asked: string[] = []
  const { createRenderPipeline } = gpu.device
  gpu.device.createRenderPipelineAsync = (descriptor: Any) => {
    const layout = descriptor.vertex.buffers as { attributes: { format?: string }[] }[]
    asked.push(JSON.stringify(layout))
    // As a device does, for a member that it requires.
    if (layout.some(({ attributes }) => attributes.some(({ format }) => !format)))
      throw new TypeError('Required member is undefined.')
    const pipeline = createRenderPipeline(descriptor)
    gpu.calls.createRenderPipeline!--
    return Promise.resolve(pipeline)
  }
  return asked
}

/** `frameMs`: how long each frame has kept the main thread when the prewarm gets its turn. */
function start({ world, renderer }: RoomArm, pass: Any = {}, frameMs = 1) {
  const lighting = (renderer as Any).lighting
  const frames = { count: 0 }
  const scenePass = {
    renderTarget: world.target,
    compositeFog: true,
    getMRT: () => null,
    lighting,
    hasDualRoomLighting: () => true,
    getLightingProfile: () => lighting,
    getPassContextNode: () => renderer.contextNode,
    getLiveRenderState: () => ({
      rendered: true,
      callDepth: 0,
      toneMapping: renderer.toneMapping,
      outputColorSpace: renderer.outputColorSpace,
    }),
    ...pass,
  } as BeautyScenePass
  prewarm = startPipelineProfilePrewarm({
    renderer,
    scene: world.scene,
    camera: world.camera,
    scenePass,
    layers: new Layers(),
    search: '?prewarm=1',
    isIdle: () => true,
    requestFrame: (callback) => {
      frames.count++
      setTimeout(() => callback(performance.now() - frameMs), 0)
    },
  })
  return { running: prewarm!, frames }
}

/** The pipelines that the beauty draws of `arm` stop for from now on. */
function blockingPipelines({ renderer, world }: RoomArm): string[] {
  const { backend } = renderer as Any
  const names: string[] = []
  const original = backend.createRenderPipeline.bind(backend)
  backend.createRenderPipeline = (draw: Any, promises: unknown) => {
    if (!promises && draw.context.renderTarget === world.target)
      names.push(draw.material.name || draw.object.type)
    return original(draw, promises)
  }
  return names
}

const setup = async (
  change?: (world: RetainedWorld) => void,
  prepare?: Parameters<typeof createSettledArms>[1],
) => {
  arms = await createSettledArms(() => gatedWorld(change), prepare)
  // The frames above were drawn without it: between two frames it is back on the scene.
  for (const { world } of [arms.stock, arms.retained]) setFog(world, haze())
  return acceptAsyncPipelines(arms.retained)
}

const draw = (change?: (world: RetainedWorld) => unknown) => {
  const worlds = [arms.stock.world, arms.retained.world]
  const fogs = worlds.map(({ scene }) => (scene as Any).fogNode)
  for (const world of worlds) setFog(world, null)
  drawBoth(arms, change)
  for (const [i, world] of worlds.entries()) setFog(world, fogs[i])
}

test('a hidden storey finds its pipelines, in a pass that adds the fog itself', async () => {
  const storeys: ReturnType<typeof hiddenStorey>[] = []
  await setup((world) => storeys.push(hiddenStorey(world)), shareBatchBuilds)
  await start(arms.retained).running.run()
  expect(prewarm!.stats).toMatchObject({ mismatched: 0, failed: 0 })
  expect(prewarm!.stats.compiled).toEqual({ exterior: 0, indoor: 6 })
  const [expected, blocking] = [arms.stock, arms.retained].map(blockingPipelines)
  for (const { show } of storeys) show()
  draw()
  expect(expected!.length).toBe(6)
  expect(blocking).toEqual([])
})

test('so do the merged and the pooled draws of a baked storey', async () => {
  const add = ({ scene }: RetainedWorld, mesh: Mesh) => void scene.children.push(bake(mesh))
  const storeys: ReturnType<typeof bakedStorey>[] = []
  await setup((world) => {
    add(world, new Mesh(new BoxGeometry(), world.opaque[0]))
    storeys.push(bakedStorey(world.scene))
  })
  await start(arms.retained).running.run()
  const [expected, blocking] = [arms.stock, arms.retained].map(blockingPipelines)
  for (const [i, { world }] of [arms.stock, arms.retained].entries())
    for (const mesh of storeys[i]!.bake()) add(world, mesh)
  draw()
  expect(expected!.length).toBe(2)
  expect(blocking).toEqual([])
})

test('tells when no live draw would find what it compiles, and leaves it', async () => {
  await setup((world) => void hiddenStorey(world), shareBatchBuilds)
  // The live draws have no fog. A proxy that has it gets other keys than theirs.
  const { running } = start(arms.retained, { compositeFog: false })
  expect(await running.run()).toBe(0)
  expect(running.stats.mismatched).toBeGreaterThan(0)
})

test('a layout that Three rewrites when it uploads it is asked for as it will be', async () => {
  const shows: (() => void)[] = []
  const asked = await setup(({ scene }) => {
    const storey = new Group()
    storey.visible = false
    const arrays = [Int8Array, Uint8Array, Int16Array, Uint16Array]
    // A single small integer has no vertex format at all before it is widened.
    for (const [i, Kind] of arrays.entries())
      for (const size of [3, 1]) {
        const geometry = new BoxGeometry()
        const { count } = geometry.attributes.position!
        geometry.setAttribute('packed', new BufferAttribute(new Kind(count * size).fill(1), size))
        const material = new MeshStandardNodeMaterial({ name: `packed ${i} by ${size}` })
        const packed = attribute(`packed`) as any
        material.roughnessNode = float(size === 1 ? packed : packed.x)
        storey.add(new Mesh(geometry, material))
      }
    storey.updateMatrixWorld(true)
    scene.add(storey)
    shows.push(() => (storey.visible = true))
  })
  await start(arms.retained).running.run()
  expect(prewarm!.stats).toMatchObject({ failed: 0, failures: [] })
  expect(asked.length).toBe(4)
  expect(asked.filter((layout) => /[su]int(8|16)/.test(layout))).toEqual([])
  const blocking = blockingPipelines(arms.retained)
  for (const show of shows) show()
  draw()
  expect(blocking).toEqual([])
  // Their arrays have changed since. They are still the same draws.
  expect(await prewarm!.run()).toBe(0)
})

test('other lights drop what waits, and what is compiled is for the new ones', async () => {
  await setup((world) => void hiddenStorey(world), shareBatchBuilds)
  const { running } = start(arms.retained)
  const run = running.run()
  while (!running.stats.queued) await Bun.sleep(1)
  await run
  expect(running.stats).toMatchObject({ relit: 0, deferred: 0, queued: 0 })
  const lamp = () => new SpotLight(0xffffff, 1)
  draw(({ scene }) => scene.add(lamp()))
  expect(await running.run()).toBe(6)
  expect(running.stats).toMatchObject({ relit: 1, mismatched: 0, queued: 0 })
})

test('long frames do not hold it to one short step each', async () => {
  const storey = (world: RetainedWorld) => {
    const group = new Group()
    group.visible = false
    for (let i = 0; i < 20; i++) {
      const material = new MeshStandardNodeMaterial({ name: `${i}` })
      material.roughnessNode = float(i / 32)
      group.add(new Mesh(new BoxGeometry(), material))
    }
    group.updateMatrixWorld(true)
    world.scene.add(group)
  }
  await setup(storey)
  const { running, frames } = start(arms.retained, {}, 475)
  const compiled = await running.run()
  if (process.env.PREWARM_FRAMES) console.log(`${frames.count} frames for ${compiled} pipelines`)
  expect(compiled).toBe(20)
  expect(frames.count).toBeLessThan(3 * compiled)
})
