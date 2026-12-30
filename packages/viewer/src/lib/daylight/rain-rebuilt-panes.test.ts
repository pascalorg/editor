import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { BoxGeometry, DoubleSide, Group, type Material, Mesh, MeshStandardMaterial } from 'three'
import {
  type Arm,
  type Arms,
  createSettledArms,
  drawBoth,
} from '../../engine/__tests__/retained-arms'
import { type RetainedWorld, retainedWorld } from '../../engine/__tests__/retained-world'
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
