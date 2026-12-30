import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { BoxGeometry, DoubleSide, Group, type Material, Mesh, MeshStandardMaterial } from 'three'
import {
  type Arm,
  type Arms,
  createSettledArms,
  drawBoth,
} from '../../engine/__tests__/retained-arms'
import { type RetainedWorld, retainedWorld } from '../../engine/__tests__/retained-world'
import type { LiveMaterials } from './live-materials'
import { installDaylightMaterialHooks } from './material-hooks'
import { restoreOpeningGlassMaterials, syncOpeningGlassMaterials } from './opening-glass'
import { type RainScenePass, startRainPipelinePrewarm } from './rain-pipeline-prewarm'
import { RainSurfaces } from './rain-surfaces'
import { setDaylightRenderer } from './runtime'
import { rainFinish, setRainProgram } from './weather-rain'

type Any = Record<string, any>

let arms: Arms<RetainedWorld>
let surfaces: RainSurfaces | null = null

beforeAll(installDaylightMaterialHooks)
afterEach(() => {
  surfaces?.dispose()
  surfaces = null
  restoreOpeningGlassMaterials()
  setRainProgram(false)
  arms?.retained.controller.dispose()
})
afterAll(() => setDaylightRenderer({} as never, false))

const finish = (material: Material) => rainFinish(material as never)

function pane(world: RetainedWorld, x: number) {
  const material = new MeshStandardMaterial({ name: 'glass', transparent: true, opacity: 0.3 })
  material.userData.isGlass = true
  const mesh = new Mesh(new BoxGeometry(), material)
  mesh.position.x = x
  world.scene.add(mesh)
  return mesh
}

/** How often the pass was asked what it draws, as a look through all of its draws does. */
let asked = 0

const passOf = ({ world, renderer }: Arm<RetainedWorld>) =>
  ({
    renderTarget: world.target,
    lighting: (renderer as Any).lighting,
    getLayers: () => null,
    getMRT: () => {
      asked++
      return null
    },
    hasDualRoomLighting: () => false,
    getPassContextNode: () => renderer.contextNode,
    getLiveRenderState: () => ({
      rendered: true,
      callDepth: 0,
      toneMapping: renderer.toneMapping,
      outputColorSpace: renderer.outputColorSpace,
    }),
  }) as unknown as RainScenePass

/** A house in the rain, whose surfaces have changed, with the frames of a viewer. */
async function rainyHouse() {
  // The world of the viewer's renderer is built last, after that of plain Three.
  let far!: Mesh<BoxGeometry, MeshStandardMaterial>
  let door!: Mesh<BoxGeometry, MeshStandardMaterial>
  arms = await createSettledArms(
    () => {
      const world = retainedWorld()
      door = pane(world, 0)
      far = pane(world, 500)
      return world
    },
    (renderer) => setDaylightRenderer(renderer as never, true),
  )
  const { retained } = arms
  const { gpu, renderer, world } = retained
  const { createRenderPipeline } = gpu.device
  gpu.device.createRenderPipelineAsync = async (descriptor: Any) => createRenderPipeline(descriptor)
  drawBoth(arms)
  const rain = new RainSurfaces(
    world.scene,
    renderer,
    () => {},
    (options) =>
      startRainPipelinePrewarm({ ...options, requestFrame: (next) => setTimeout(next, 0) }),
  )
  surfaces = rain
  const frame = async (program: 'rain' | '') => {
    const held = rain.step(program, world.camera, passOf(retained))
    retained.frame()
    await new Promise((resolve) => setTimeout(resolve, 1))
    return held
  }
  const frames = async (program: 'rain' | '', until: () => boolean, limit = 400) => {
    for (let i = 0; i < limit && !until(); i++) await frame(program)
    return until()
  }
  expect(await frames('rain', () => finish(door.material) !== '')).toBe(true)
  for (let i = 0; i < 80; i++) await frame('rain')
  const wait = async (count: number) => {
    for (let i = 0; i < count; i++) await frame('rain')
  }
  const stand = (x: number) => {
    world.camera.position.x = x
    world.camera.updateMatrixWorld()
  }
  return { world, door, far, frame, frames, wait, stand, renderer }
}

test('the pane of a door that is built again in the rain gets wet, and dries with the others', async () => {
  const { world, door, far, frame, frames } = await rainyHouse()
  expect([finish(door.material), finish(far.material)]).toEqual(['rain:glass', ''])
  const others = new Map<Material, number>()
  world.scene.traverse((object) => {
    const { material } = object as Mesh<BoxGeometry, Material | Material[]>
    for (const one of [material].flat()) if (one && object !== door) others.set(one, one.version)
  })

  world.scene.remove(door)
  const rebuilt = pane(world, 0)
  expect(finish(rebuilt.material)).toBe('')
  expect(await frames('rain', () => finish(rebuilt.material) !== '')).toBe(true)
  expect(finish(rebuilt.material)).toBe('rain:glass')
  for (let i = 0; i < 80; i++) await frame('rain')
  // It is the only one that changes: what the rain left dry is not looked at again.
  for (const [material, version] of others) expect(material.version).toBe(version)
  expect(finish(far.material)).toBe('')

  const { version } = rebuilt.material
  const dry = far.material.version
  expect(await frames('', () => finish(rebuilt.material) === '')).toBe(true)
  expect(rebuilt.material.version).toBeGreaterThan(version)
  expect(far.material.version).toBe(dry)
})

test('so does the copy that marks it as a pane of the house', async () => {
  const { door, frames } = await rainyHouse()
  const root = new Group()
  Object.assign(root, { children: [door] })
  syncOpeningGlassMaterials([{ id: 'door_rebuilt', kind: 'door', object: root }])
  const { material } = door
  expect([material.userData.isOpeningGlass, finish(material)]).toEqual([true, ''])
  expect(await frames('rain', () => finish(material) !== '')).toBe(true)
  expect(finish(material)).toBe('rain:pane')
})

const glass = () => {
  const material = new MeshStandardMaterial({ name: 'glass', transparent: true, opacity: 0.3 })
  material.userData.isGlass = true
  return material
}

test('a pane that is built again out of view gets wet when it is seen again, however late', async () => {
  const { world, frames, wait, stand } = await rainyHouse()
  const edge = pane(world, 4.6)
  expect(await frames('rain', () => finish(edge.material) !== '')).toBe(true)

  // Less than the camera has to move for the view to be listed again.
  stand(-2.6)
  await wait(2)
  edge.material = glass()
  await wait(75)
  expect([finish(edge.material), edge.material.version]).toEqual(['', 0])
  stand(0)
  expect(await frames('rain', () => finish(edge.material) !== '', 100)).toBe(true)
  expect(finish(edge.material)).toBe('rain:glass')

  // The view is listed from a place that does not see it, close to one that does.
  stand(-5.4)
  await wait(40)
  edge.material = glass()
  await wait(75)
  stand(-3.1)
  await wait(75)
  expect(edge.material.version).toBe(0)
  stand(-0.5)
  expect(await frames('rain', () => finish(edge.material) !== '', 100)).toBe(true)
})

test('one that was seen for a frame as it went out of view waits as well', async () => {
  const { world, frames, wait, stand } = await rainyHouse()
  const edge = pane(world, 4.6)
  await wait(1)
  stand(-2.6)
  await wait(150)
  expect(finish(edge.material)).toBe('')
  stand(0)
  expect(await frames('rain', () => finish(edge.material) !== '', 100)).toBe(true)
})

test('a pane that gets a material from before the rain, which was never drawn, gets wet', async () => {
  const kept = glass()
  const { door, frames } = await rainyHouse()
  door.material = kept
  expect(await frames('rain', () => finish(kept) !== '', 100)).toBe(true)
})

test('a door that is used all day long never runs out of rain', async () => {
  const { door, frames } = await rainyHouse()
  // More than the materials that may change in one view.
  for (let i = 0; i < 52; i++) {
    door.material.dispose()
    door.material = glass()
    expect(await frames('rain', () => finish(door.material) !== '', 100)).toBe(true)
  }
}, 60_000)

test('while nothing is built, nothing is looked for and nothing is compiled', async () => {
  const { world, door, wait, stand, renderer } = await rainyHouse()
  const { createRenderPipelineAsync } = renderer.backend.device
  let compiled = 0
  renderer.backend.device.createRenderPipelineAsync = (descriptor: Any) => {
    compiled++
    return createRenderPipelineAsync(descriptor)
  }
  asked = 0
  await wait(150)
  stand(0.5)
  await wait(150)
  expect([asked, compiled]).toEqual([0, 0])
  // Nor for one that is built where nobody looks.
  pane(world, 400)
  await wait(100)
  expect([asked, compiled]).toEqual([0, 0])
  door.material = glass()
  await wait(100)
  expect(finish(door.material)).toBe('rain:glass')
  expect(asked).toBeLessThan(8)
  // The same glass has the pipelines of the one before. Another one has its own.
  expect(compiled).toBe(0)
  door.material = glass()
  door.material.side = DoubleSide
  await wait(100)
  expect(finish(door.material)).toBe('rain:glass')
  expect(compiled).toBeGreaterThan(0)

  surfaces!.dispose()
  surfaces = null
  expect(Object.hasOwn(renderer._objects, 'createRenderObject')).toBe(false)
})

test('one that is seen where no drops show is hardly looked at, until the eye comes closer', async () => {
  const { world, wait, stand, frames } = await rainyHouse()
  const distant = pane(world, 0)
  distant.position.set(3, 1, -60)
  await wait(80)
  asked = 0
  await wait(300)
  expect(asked).toBeLessThanOrEqual(6)
  expect(finish(distant.material)).toBe('')
  // It comes to a camera that stands still, and then the camera to another one.
  distant.position.z = -20
  expect(await frames('rain', () => finish(distant.material) !== '', 150)).toBe(true)
  const edge = pane(world, 4.6)
  edge.position.z = -31
  await wait(80)
  expect(finish(edge.material)).toBe('')
  world.camera.position.z = 7.5
  stand(0)
  expect(await frames('rain', () => finish(edge.material) !== '', 40)).toBe(true)
})

const wetOf = (rain: RainSurfaces) => (rain as unknown as { wet: LiveMaterials }).wet

/** As many new surfaces in view as may change in it. */
function crowd(world: RetainedWorld, count = 48) {
  const meshes = Array.from({ length: count }, (_, i) => {
    const mesh = new Mesh(new BoxGeometry(0.2, 0.2, 0.2), new MeshStandardMaterial({ color: i }))
    mesh.position.set((i % 8) * 0.4 - 1.4, Math.floor(i / 8) * 0.4 - 1, 5)
    return mesh
  })
  world.scene.add(...meshes)
  return meshes
}

const vacate = (meshes: Mesh<BoxGeometry, MeshStandardMaterial>[]) => {
  for (const mesh of meshes) {
    mesh.removeFromParent()
    mesh.material.dispose()
  }
}

/** Marks a pane as one of the house, which gives it a material of its own. */
function hang(mesh: Mesh) {
  const root = new Group()
  Object.assign(root, { children: [mesh] })
  syncOpeningGlassMaterials([{ id: 'door_rebuilt', kind: 'door', object: root }])
}

test.each([
  ['before the pane is seen again', false],
  ['while the pane is in view and has no place', true],
])('the places of 48 materials are free again once they are disposed of, %s', async (_, seen) => {
  const { world, frames, wait, stand } = await rainyHouse()
  const wet = wetOf(surfaces!)
  const edge = pane(world, 4.6)
  hang(edge)
  expect(await frames('rain', () => finish(edge.material) !== '')).toBe(true)
  edge.material.dispose()
  const before = wet.size

  const meshes = crowd(world)
  expect(await frames('rain', () => wet.size === before + 48)).toBe(true)
  stand(-2.6)
  await wait(2)
  edge.material = glass()
  hang(edge)
  await wait(75)
  if (seen) {
    stand(0)
    await wait(100)
  }
  expect([finish(edge.material), wet.size]).toEqual(['', before + 48])

  vacate(meshes)
  expect(wet.size).toBe(before)
  stand(0)
  expect(await frames('rain', () => finish(edge.material) !== '', 60)).toBe(true)
  expect(finish(edge.material)).toBe('rain:pane')
  expect([...wet].filter((material) => meshes.some((mesh) => mesh.material === material))).toEqual(
    [],
  )
})

test('one that is disposed of while it is compiled takes no other one with it', async () => {
  const { world, frames, wait } = await rainyHouse()
  for (let after = 0; after < 14; after++) {
    const [first, second] = crowd(world, 2)
    // Each has a shader of its own, which takes some steps.
    first!.material.setValues({ flatShading: after % 2 === 0, alphaTest: 0.1 + after / 100 })
    await wait(after)
    vacate([first!])
    expect(await frames('rain', () => finish(second!.material) !== '', 150)).toBe(true)
    expect(wetOf(surfaces!).has(first!.material)).toBe(false)
    vacate([second!])
  }
}, 60_000)

test('one that is drawn again after it was disposed of dries with the others', async () => {
  const { door, wait, frames } = await rainyHouse()
  const { material } = door
  material.dispose()
  expect(wetOf(surfaces!).has(material)).toBe(false)
  await wait(20)
  const { version } = material
  expect(await frames('', () => finish(material) === '')).toBe(true)
  expect(material.version).toBeGreaterThan(version)
})

test('nothing listens to a material any more once it is dry', async () => {
  const listeners = ({ material }: Mesh) =>
    (material as Any)._listeners?.dispose?.map((listener: unknown) => listener) ?? []
  const { door, world, frame, frames, wait } = await rainyHouse()
  const meshes = crowd(world, 3)
  await wait(80)
  const inRain = [door, ...meshes].map(listeners)
  const drawn = () =>
    [door, ...meshes].map(
      ({ material }) =>
        [...(arms.retained.renderer._objects._renderObjects as Set<Any>)].filter(
          (draw) => draw.material === material,
        ).length,
    )
  const own = (all: unknown[][]) => all.map((of, i) => of.length - drawn()[i]!)
  const during = own(inRain)
  expect(await frames('', () => finish(door.material) === '')).toBe(true)
  await frame('')
  const after = own([door, ...meshes].map(listeners))
  // That of the surfaces and that of the prewarm at least.
  for (const [i, count] of after.entries()) expect(during[i]! - count).toBeGreaterThanOrEqual(2)
  surfaces!.dispose()
  surfaces = null
  expect(own([door, ...meshes].map(listeners))).toEqual(after.map(() => 0))
})

test('second-batch materials disposed while the first batch compiles never enter wet or keep rain listeners', async () => {
  let batches!: Mesh<BoxGeometry, MeshStandardMaterial>[]
  arms = await createSettledArms(
    () => {
      const world = retainedWorld()
      batches = crowd(world, 24)
      for (const [i, mesh] of batches.entries()) {
        mesh.position.set((i % 8) * 0.4 - 1.4, Math.floor(i / 8) * 0.4 - 1, 5 - i * 0.05)
        mesh.material.roughness = 0.2 + (i % 5) * 0.15
      }
      return world
    },
    (renderer) => setDaylightRenderer(renderer as never, true),
  )
  const { retained } = arms
  const { gpu, renderer, world } = retained
  const { createRenderPipeline } = gpu.device
  gpu.device.createRenderPipelineAsync = async (descriptor: Any) => createRenderPipeline(descriptor)
  drawBoth(arms)
  let releaseFirst!: () => void
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve
  })
  let pendingFrames = 0
  const rain = new RainSurfaces(
    world.scene,
    renderer,
    () => {},
    (options) =>
      startRainPipelinePrewarm({
        ...options,
        requestFrame: (next) => {
          pendingFrames++
          if (pendingFrames === 1) void firstGate.then(() => setTimeout(next, 0))
          else setTimeout(next, 0)
        },
      }),
  )
  surfaces = rain
  const kept = batches.slice(0, 8)
  const dropped = batches.slice(8)
  // Start compileDrawn so it splits into first + others and pauses inside first batch.
  rain.step('rain', world.camera, passOf(retained))
  retained.frame()
  // Dispose the entire second batch while the first batch is awaiting compilation.
  vacate(dropped)
  releaseFirst()
  for (let i = 0; i < 160; i++) {
    rain.step('rain', world.camera, passOf(retained))
    retained.frame()
    await new Promise((resolve) => setTimeout(resolve, 1))
  }
  const wet = wetOf(rain)
  for (const mesh of kept) expect(finish(mesh.material)).not.toBe('')
  expect(dropped.filter((mesh) => wet.has(mesh.material))).toEqual([])
  expect(dropped.filter((mesh) => finish(mesh.material) !== '')).toEqual([])
  const leakedListeners = dropped.map(
    (mesh) => (mesh.material as Any)._listeners?.dispose?.length ?? 0,
  )
  expect(leakedListeners).toEqual(dropped.map(() => 0))
})
