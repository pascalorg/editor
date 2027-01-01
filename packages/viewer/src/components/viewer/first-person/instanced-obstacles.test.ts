import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { nodeRegistry, sceneRegistry, useScene } from '@pascal-app/core'
import {
  BatchedMesh,
  BoxGeometry,
  type BufferGeometry,
  DoubleSide,
  Group,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  PlaneGeometry,
  Scene,
  Vector3,
} from 'three'
import { mount, register, setNodes } from './__tests__/walk-world.fixture'
import { createProbe } from './drive-probe'
import { type CarPose, createDrivingState } from './driving-physics'
import { exitSide } from './exit-side'

const FREE = Number.POSITIVE_INFINITY
const car: CarPose = { position: [0, 0, 0], yaw: 0 }
const at = { ...createDrivingState(car), speed: 8 }
const material = new MeshBasicMaterial({ side: DoubleSide })
const restore = nodeRegistry._snapshot()
beforeEach(() => {
  register('host:post', 'structure', { parse: (node: unknown) => node })
  register('host:grass', 'site', { parse: (node: unknown) => node }, { drivenThrough: true })
})
afterEach(() => {
  sceneRegistry.clear()
  restore()
  useScene.setState({ nodes: {} })
})

type Many = {
  mesh: InstancedMesh | BatchedMesh
  move: (i: number, matrix: Matrix4) => void
}
const instanced = (shape: BufferGeometry, places: Matrix4[]): Many => {
  const mesh = new InstancedMesh(shape, material, places.length)
  const move = (i: number, matrix: Matrix4) => {
    mesh.setMatrixAt(i, matrix)
    mesh.instanceMatrix.needsUpdate = true
  }
  for (const [i, place] of places.entries()) move(i, place)
  return { mesh, move }
}
/** With a geometry before its own, so that neither its vertices nor its faces begin at 0. */
const batched = (shape: BufferGeometry, places: Matrix4[]): Many => {
  const mesh = new BatchedMesh(places.length + 2, 400, 800, material)
  const huge = mesh.addGeometry(new BoxGeometry(50, 50, 50))
  const own = mesh.addGeometry(shape)
  const gone = mesh.addInstance(huge)
  const ids = places.map(() => mesh.addInstance(own))
  const hidden = mesh.addInstance(huge)
  mesh.setVisibleAt(hidden, false)
  mesh.deleteInstance(gone)
  for (const [i, place] of places.entries()) mesh.setMatrixAt(ids[i]!, place)
  return { mesh, move: (i, matrix) => void mesh.setMatrixAt(ids[i]!, matrix) }
}
const to = (x: number, y: number, z: number) => new Matrix4().makeTranslation(x, y, z)
const box = (size: [number, number, number], place: [number, number, number]) =>
  new Mesh(new BoxGeometry(...size).translate(...place), material)
const road = () => box([20, 0.2, 80], [0, -0.1, 0])

function sceneWith(kind: string, ...meshes: Mesh[]) {
  const node = { id: 'many_1', type: kind, object: 'node', visible: true } as never
  setNodes(node)
  const root = mount(node, ...meshes)
  const scene = new Scene().add(road(), root)
  scene.updateMatrixWorld(true)
  return { root, scene, probe: createProbe(scene, null, [], () => undefined) }
}

describe.each([
  ['InstancedMesh', instanced],
  ['BatchedMesh', batched],
] as const)('the many of a live %s', (name, many) => {
  /** Over pavements of 30 cm, 18 cm outward from who lands there and 1.65 m over their floor. */
  const beams = () => many(new BoxGeometry(0.4, 0.2, 60), [to(-2.06, 2.05, 0), to(2.06, 2.05, 0)])
  const pavements = () => [-1, 1].map((side) => box([3, 0.3, 60], [side * 2.6, 0.15, 0]))
  const body = (side: 1 | -1) =>
    [new Vector3(side * 1.68, 1.05, 1), new Vector3(side * 1.68, 1.85, 1), 0.28] as const

  test('B4: keep the driver in where they are in the way of the head', () => {
    const { mesh, move } = beams()
    const { probe } = sceneWith('host:post', mesh, ...pavements())
    for (const side of [1, -1] as const) expect(probe.capsuleClear(...body(side))).toBe(false)
    expect(exitSide(car, {}, probe)).toBeNull()
    mesh.visible = false
    expect(probe.capsuleClear(...body(1))).toBe(true)
    expect(exitSide(car, {}, probe)?.side).toBe(1)
    mesh.visible = true
    expect(exitSide(car, {}, probe)).toBeNull()
    move(0, to(-60, 2.05, 0))
    expect([1, -1].map((side) => probe.capsuleClear(...body(side as 1)))).toEqual([false, true])
    expect(exitSide(car, {}, probe)).toEqual({ side: 1, landingY: expect.closeTo(0.3, 5) })
  })

  test('B4: are met by the car, wherever they are moved to and however they are scaled', () => {
    const bollard = new BoxGeometry(1, 1, 1)
    const thin = (x: number, z: number) => to(x, 1, z).scale(new Vector3(0.1, 2, 0.1))
    const { mesh, move } = many(bollard, [thin(90, -6), thin(-90, -6)])
    mesh.computeBoundingSphere()
    mesh.computeBoundingBox()
    const { probe } = sceneWith('host:post', mesh)
    const ahead = () => probe.cast(new Vector3(0.65, 0.6, 0), new Vector3(0, 0, -1), 20, false)
    expect([probe.clearance(at, 1), ahead()]).toEqual([FREE, FREE])
    move(0, thin(0.65, -6))
    expect(probe.clearance(at, 1)).toBeCloseTo(5.95 - 2.35, 3)
    expect(ahead()).toBeCloseTo(5.95, 3)
    // The mesh moves too, and all of its many with it.
    mesh.position.z = 1
    mesh.updateMatrixWorld(true)
    expect(ahead()).toBeCloseTo(4.95, 3)
    mesh.geometry.translate(0, 0, 10)
    expect(ahead()).toBeCloseTo(3.95, 3)
  })

  test('B5: a slope that is squashed is a floor, and one that is stretched a wall', () => {
    const slope = new PlaneGeometry(4, 4).rotateX(-Math.PI / 4)
    const [flat, steep] = [0.1, 10].map((y) => new Matrix4().makeScale(1, y, 1))
    const { mesh, move } = many(slope, [flat!.setPosition(0, 1, 0)])
    const { probe } = sceneWith('host:post', mesh)
    const down = (floor: boolean) =>
      probe.cast(new Vector3(0, 30, 0), new Vector3(0, -1, 0), 29.5, floor)
    expect([down(true), down(false)]).toEqual([expect.closeTo(29, 3), FREE])
    move(0, steep!.setPosition(0, 1, 0))
    expect([down(true), down(false)]).toEqual([FREE, expect.closeTo(29, 3)])
  })

  test('are no obstacle in a lawn, nor once their node is gone', () => {
    const post = () => many(new BoxGeometry(0.1, 2, 0.1), [to(0.65, 1, -6)]).mesh
    expect(sceneWith('host:grass', post()).probe.clearance(at, 1)).toBe(FREE)
    sceneRegistry.clear()
    const { probe } = sceneWith('host:post', post())
    expect(probe.clearance(at, 1)).toBeLessThan(4)
    useScene.setState({ nodes: {} })
    expect(probe.clearance(at, 1)).toBe(FREE)
  })

  test('are no solids where they are drawn in the place of others, or meet no ray', () => {
    const collective = [
      { userData: { compilerPage: true } },
      { userData: { compilerProxy: true } },
      { userData: { pascalExport: 'strip' }, raycast: () => {} },
      { raycast: () => {} },
    ]
    for (const marks of collective) {
      const { mesh } = beams()
      const { probe, scene } = sceneWith('host:post', ...pavements())
      scene.add(Object.assign(mesh, marks))
      mesh.updateMatrixWorld(true)
      expect(probe.capsuleClear(...body(1))).toBe(true)
      expect(probe.cast(new Vector3(2.06, 1, 0), new Vector3(0, 1, 0), 9, true)).toBe(FREE)
      expect(exitSide(car, {}, probe)?.side).toBe(1)
    }
  })

  if (name === 'InstancedMesh')
    test('B4: past the count of an instanced mesh there is nothing', () => {
      const { mesh } = beams()
      const { probe } = sceneWith('host:post', mesh, ...pavements())
      const count = (value: number) => Object.assign(mesh, { count: value })
      expect(exitSide(car, {}, probe)).toBeNull()
      count(1)
      expect([1, -1].map((side) => probe.capsuleClear(...body(side as 1)))).toEqual([true, false])
      count(0)
      expect(exitSide(car, {}, probe)?.side).toBe(1)
      count(2)
      expect(exitSide(car, {}, probe)).toBeNull()
    })
  else
    test('B4: what a batch hides, deletes or draws otherwise is as it is then', () => {
      const { mesh } = beams()
      const batch = mesh as BatchedMesh
      const { probe } = sceneWith('host:post', batch, ...pavements())
      expect(exitSide(car, {}, probe)).toBeNull()
      // The ids of those: 0 is the one that was deleted.
      batch.setVisibleAt(1, false)
      expect(exitSide(car, {}, probe)?.side).toBe(1)
      batch.setVisibleAt(1, true)
      expect(exitSide(car, {}, probe)).toBeNull()
      const small = batch.addGeometry(new BoxGeometry(0.01, 0.01, 0.01))
      batch.setGeometryIdAt(1, small)
      expect(exitSide(car, {}, probe)?.side).toBe(1)
      batch.setGeometryIdAt(1, batch.getGeometryIdAt(2))
      expect(exitSide(car, {}, probe)).toBeNull()
      batch.deleteInstance(2)
      expect(exitSide(car, {}, probe)?.side).toBe(-1 as 1)
    })
})

test('B5: a plain slope that is squashed is a floor too', () => {
  const slope = new Mesh(new PlaneGeometry(4, 4).rotateX(-Math.PI / 4), material)
  slope.scale.set(1, 0.1, 1)
  const holder = new Group().add(slope)
  const scene = new Scene().add(holder)
  scene.updateMatrixWorld(true)
  const probe = createProbe(scene, null, [], () => undefined)
  const down = (floor: boolean) => probe.cast(new Vector3(0, 5, 0), new Vector3(0, -1, 0), 9, floor)
  expect([down(true), down(false)]).toEqual([expect.closeTo(5, 3), FREE])
})

test('a mesh with more faces than a ray should try is met by a body as well', () => {
  const ground = new Mesh(new PlaneGeometry(40, 40, 60, 60).rotateX(-Math.PI / 2), material)
  const scene = new Scene().add(ground)
  scene.updateMatrixWorld(true)
  const probe = createProbe(scene, null, [], () => undefined)
  const clear = (y: number) =>
    probe.capsuleClear(new Vector3(1, y, 1), new Vector3(1, y + 0.8, 1), 0.28)
  expect([0.3, 0.27, -0.5, -1.07, -1.1].map(clear)).toEqual([true, false, false, false, true])
})
