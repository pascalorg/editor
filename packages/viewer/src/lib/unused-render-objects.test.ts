import { afterEach, beforeEach, expect, jest, test } from 'bun:test'
import {
  BoxGeometry,
  Group,
  Mesh,
  MeshBasicMaterial,
  type Object3D,
  OrthographicCamera,
  PerspectiveCamera,
  Scene,
} from 'three'
import RenderObjects from 'three/src/renderers/common/RenderObjects.js'
import { LightsNode } from 'three/webgpu'
import { freeUnusedRenderObjects } from './unused-render-objects'

type Loose = Record<string, any>

let time = 0
/** What each look at the clock takes: 5 ms leave a slice time for one draw. */
let tick = 0
let stop = () => {}
beforeEach(() => {
  time = tick = 0
  jest.useFakeTimers()
})
afterEach(() => {
  stop()
  jest.useRealTimers()
})

/** Lets `ms` go by, and any freeing that is due by then. */
function wait(ms: number) {
  time += ms
  jest.advanceTimersByTime(ms)
}

/** Three's own render objects. `programs` tells the program of each mesh by its name. */
function fixture(programs: (name: string) => string = () => 'depth') {
  const data = new WeakMap<object, Loose>()
  const counts = new Map<string, Loose>()
  const store = {
    get: (key: object) => data.get(key) ?? data.set(key, {}).get(key),
  }
  const freed: string[] = []
  const pipelines = {
    ...store,
    delete: (draw: Loose) => void store.get(draw)!.pipeline.usedTimes--,
  }
  const nodes = {
    ...store,
    getCacheKey: () => 0,
    getCustomProgramCacheKey: () => 0,
    delete: () => {},
  }
  const bindings = { deleteForRender: ({ object }: Loose) => freed.push(object.name) }
  const geometries = { deleteVertexState() {}, deleteNodeAttributes() {} }
  const info = { frame: 0 }
  const renderer: Loose = {
    info,
    contextNode: { id: 0, version: 0 },
    _currentSourceMaterial: null,
    _nodes: nodes,
    _pipelines: pipelines,
  }
  const objects = new (RenderObjects as any)(
    renderer,
    nodes,
    geometries,
    pipelines,
    bindings,
    info,
  ) as Loose
  renderer._objects = objects
  stop = freeUnusedRenderObjects(renderer, () => (time += tick))

  const scene = new Scene()
  const lights = new LightsNode()
  const context = {}
  /** Each cascade has a camera and a material of its own. */
  const shadows = new Map<object, object>()
  const shadowOf = (camera: object) => {
    const made = Object.assign(new MeshBasicMaterial(), { isShadowPassMaterial: true })
    return shadows.get(camera) ?? shadows.set(camera, made).get(camera)!
  }
  const geometry = new BoxGeometry()
  const paint = new MeshBasicMaterial()
  const mesh = (name: string) => Object.assign(new Mesh(geometry), { name })
  const draw = (object: Object3D, material: object, camera: object) => {
    const made = objects.get(object, material, scene, camera, lights, context, null)
    if (store.get(made)!.pipeline) return made
    const key = programs(object.name)
    const program = counts.get(key) ?? counts.set(key, { usedTimes: 0 }).get(key)!
    program.usedTimes++
    Object.assign(store.get(made)!, { pipeline: program, nodeBuilderState: program })
    return made
  }
  return {
    mesh,
    freed,
    lights,
    size: () => objects._renderObjects.size as number,
    scene,
    scenePass(camera: object, ...meshes: Object3D[]) {
      info.frame++
      return meshes.map((object) => draw(object, paint, camera))
    },
    shadowPass(camera: object, ...meshes: Object3D[]) {
      info.frame++
      return meshes.map((object) => draw(object, shadowOf(camera), camera))
    },
    shadowFace: (camera: object, ...meshes: Object3D[]) =>
      meshes.map((object) => draw(object, shadowOf(camera), camera)),
  }
}

test('what drew the casters of a bake is freed once the shadow is drawn from the merged mesh', () => {
  const { mesh, shadowPass, freed, size } = fixture()
  const cascades = [new OrthographicCamera(), new OrthographicCamera()]
  const parts = ['wall', 'door', 'lamp'].map(mesh)
  const merged = mesh('merged')
  for (const camera of cascades) shadowPass(camera, ...parts)
  for (const camera of cascades) shadowPass(camera, merged)
  expect(size()).toBe(8)
  wait(11_000)
  expect(freed.sort()).toEqual(['door', 'door', 'lamp', 'lamp', 'wall', 'wall'])
  expect(size()).toBe(2)
})

test('a map that is kept keeps its casters, however long ago it was drawn', () => {
  const { mesh, shadowPass, freed } = fixture()
  const camera = new OrthographicCamera()
  shadowPass(camera, mesh('wall'), mesh('door'))
  wait(600_000)
  expect(freed).toEqual([])
})

test('a caster that has just left a cascade stays for a while, and is then freed', () => {
  const { mesh, shadowPass, freed } = fixture()
  const camera = new OrthographicCamera()
  const [near, far] = [mesh('near'), mesh('far')]
  shadowPass(camera, near, far)
  wait(9_000)
  shadowPass(camera, near, far)
  wait(500)
  shadowPass(camera, near)
  // The first look is due here, half a second after `far` was drawn for the last time.
  wait(2_000)
  expect(freed).toEqual([])
  wait(11_000)
  expect(freed).toEqual(['far'])
})

test('a caster that comes back is drawn by a new one', () => {
  const { mesh, shadowPass, freed } = fixture()
  const camera = new OrthographicCamera()
  const [wall, door] = [mesh('wall'), mesh('door')]
  const [, first] = shadowPass(camera, wall, door)
  shadowPass(camera, wall)
  wait(11_000)
  expect(freed).toEqual(['door'])
  const [, second] = shadowPass(camera, wall, door)
  expect(second).not.toBe(first)
  wait(60_000)
  expect(freed).toEqual(['door'])
})

test('the faces of a point light are one pass of their one camera', () => {
  const { mesh, shadowPass, shadowFace, freed } = fixture()
  const camera = new PerspectiveCamera()
  shadowPass(camera, mesh('floor'))
  shadowFace(camera, mesh('ceiling'))
  wait(60_000)
  expect(freed).toEqual([])
})

test('the last user of a program stays, so that the next caster does not build it again', () => {
  const { mesh, shadowPass, freed } = fixture((name) => (name === 'tree' ? 'sway' : 'depth'))
  const camera = new OrthographicCamera()
  shadowPass(camera, mesh('tree'), mesh('door'), mesh('wall'))
  shadowPass(camera, mesh('merged'))
  wait(11_000)
  expect(freed.sort()).toEqual(['door', 'wall'])
})

test('the draws that stay still follow the lights and the material they share with the freed', () => {
  const { mesh, shadowPass, lights, freed, size } = fixture()
  const camera = new OrthographicCamera()
  const [wall, door] = [mesh('wall'), mesh('door')]
  const [draw] = shadowPass(camera, wall, door)
  shadowPass(camera, wall)
  wait(11_000)
  expect(freed).toEqual(['door'])
  const listeners = [lights, draw.material].map((emitter: Loose) => emitter._listeners.dispose)
  expect(listeners).toEqual([[draw.onLightsNodeDispose], [draw.onMaterialDispose]])
  draw.material.dispose()
  expect(size()).toBe(0)
})

test('the draws of a mesh that has left the scene are freed, with its geometry', () => {
  const { mesh, scene, scenePass, freed } = fixture()
  const camera = new PerspectiveCamera()
  const [storey, chair, table] = [new Group(), mesh('chair'), mesh('table')]
  scene.add(storey.add(chair), table)
  scenePass(camera, chair, table)
  storey.removeFromParent()
  scenePass(camera, table)
  wait(11_000)
  expect(freed).toEqual(['chair'])
})

test('a hidden mesh of the scene keeps its draw', () => {
  const { mesh, scene, scenePass, freed } = fixture()
  const camera = new PerspectiveCamera()
  const [chair, table] = [mesh('chair'), mesh('table')]
  scene.add(chair, table)
  scenePass(camera, chair, table)
  scenePass(camera, table)
  wait(60_000)
  expect(freed).toEqual([])
})

test('a mesh drawn without a scene keeps its draw while its pass goes on', () => {
  const { mesh, scenePass, freed } = fixture()
  const camera = new OrthographicCamera()
  const [bloom, tone] = [mesh('bloom'), mesh('tone')]
  for (let second = 0; second < 30; second++) {
    scenePass(camera, bloom, tone)
    wait(1_000)
  }
  expect(freed).toEqual([])
})

test('a draw that a render bundle has recorded is left to it', () => {
  const { mesh, scenePass, freed } = fixture()
  const camera = new PerspectiveCamera()
  const [recorded] = scenePass(camera, mesh('recorded'), mesh('chair'))
  recorded.bundle = {}
  scenePass(camera, mesh('table'))
  wait(11_000)
  expect(freed).toEqual(['chair'])
})

test('a shadow drawn while a round is under way is followed by another round', () => {
  const { mesh, shadowPass, freed } = fixture()
  const camera = new OrthographicCamera()
  const parts = ['wall', 'door', 'lamp'].map(mesh)
  shadowPass(camera, ...parts)
  tick = 5
  wait(10_000)
  // The first two slices look at the wall and at the door, which are still in the shadow.
  wait(100)
  shadowPass(camera, mesh('merged'))
  wait(1_000)
  expect(freed).toEqual(['lamp'])
  wait(12_000)
  expect(freed.sort()).toEqual(['door', 'lamp', 'wall'])
})

test('nothing is freed after it is stopped', () => {
  const { mesh, shadowPass, freed } = fixture()
  const camera = new OrthographicCamera()
  shadowPass(camera, mesh('wall'), mesh('door'))
  shadowPass(camera, mesh('merged'))
  stop()
  wait(60_000)
  expect(freed).toEqual([])
})
