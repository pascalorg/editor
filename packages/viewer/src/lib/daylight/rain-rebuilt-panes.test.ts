import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { BoxGeometry, Group, type Material, Mesh, MeshStandardMaterial } from 'three'
import {
  type Arm,
  type Arms,
  createSettledArms,
  drawBoth,
} from '../../engine/__tests__/retained-arms'
import { type RetainedWorld, retainedWorld } from '../../engine/__tests__/retained-world'
import useViewer from '../../store/use-viewer'
import { installDaylightMaterialHooks } from './material-hooks'
import { restoreOpeningGlassMaterials, syncOpeningGlassMaterials } from './opening-glass'
import { type RainScenePass, startRainPipelinePrewarm } from './rain-pipeline-prewarm'
import { RainSurfaces } from './rain-surfaces'
import { setDaylightRenderer } from './runtime'
import { rainFinish, setRainProgram } from './weather-rain'

type Any = Record<string, any>

const { geometryRevision } = useViewer.getState()
let arms: Arms<RetainedWorld>
let surfaces: RainSurfaces | null = null

beforeAll(installDaylightMaterialHooks)
afterEach(() => {
  surfaces?.dispose()
  surfaces = null
  restoreOpeningGlassMaterials()
  setRainProgram(false)
  useViewer.setState({ geometryRevision })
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

const passOf = ({ world, renderer }: Arm<RetainedWorld>) =>
  ({
    renderTarget: world.target,
    lighting: (renderer as Any).lighting,
    getLayers: () => null,
    getMRT: () => null,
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
  return { world, door, far, frame, frames }
}

const built = () =>
  useViewer.setState({ geometryRevision: useViewer.getState().geometryRevision + 1 })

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
  built()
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

test('so does the copy that marks it as a pane of the house, which no geometry comes with', async () => {
  const { door, frames } = await rainyHouse()
  const { geometryRevision: before } = useViewer.getState()
  const root = new Group()
  Object.assign(root, { children: [door] })
  syncOpeningGlassMaterials([{ id: 'door_rebuilt', kind: 'door', object: root }])
  const { material } = door
  expect([material.userData.isOpeningGlass, finish(material)]).toEqual([true, ''])
  expect(await frames('rain', () => finish(material) !== '')).toBe(true)
  expect(finish(material)).toBe('rain:pane')
  expect(useViewer.getState().geometryRevision).toBe(before)
})
