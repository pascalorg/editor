import { afterEach, describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  ItemNode,
  LevelNode,
  nodeRegistry,
  SpawnNode,
  sceneRegistry,
  useLiveTransforms,
  useScene,
} from '@pascal-app/core'
import {
  BoxGeometry,
  Euler,
  Group,
  Mesh,
  MeshBasicMaterial,
  PlaneGeometry,
  Raycaster,
  Scene,
  Vector3,
} from 'three'
import type { ViewerEngine } from '../../../engine/viewer-engine'
import { canCompileNode } from '../../../lib/compiler-ownership'
import { liveTransformEdits } from '../../../lib/live-edits'
import { hideFromScene } from '../../../lib/scene-visibility'
import { createProbe } from './drive-probe'
import { isArrivalSpawn } from './driveable-car'
import { claimCar, locateArrival, releaseDrivenCar, settleClaim } from './driven-car'
import { carPoint, HALF_TRACK, WHEELBASE } from './driving-physics'

const pillar = () => {
  const mesh = new Mesh(new BoxGeometry(0.6, 4, 0.6), new MeshBasicMaterial())
  mesh.position.set(-5, 2, 0)
  return mesh
}
const meshes: Mesh[] = []
afterEach(() => {
  for (const mesh of meshes.splice(0)) mesh.geometry.dispose()
})

function free(prepare: (mesh: Mesh) => void) {
  const scene = new Scene()
  const mesh = pillar()
  meshes.push(mesh)
  prepare(mesh)
  scene.add(mesh)
  scene.updateMatrixWorld(true)
  // The first thing asked, as from a parked car: nothing has looked for its ground yet.
  return createProbe(scene, null, [], () => undefined).cast(
    new Vector3(0, 1.3, 0),
    new Vector3(-1, 0, 0),
    7,
    false,
  )
}

test('a pillar stops the car and its camera, whether it draws itself or a batch does', () => {
  expect(free(() => {})).toBeCloseTo(4.7, 5)
  const batched = free((mesh) => {
    hideFromScene(mesh, 'batched')
    mesh.visible = false
  })
  expect(batched).toBeCloseTo(4.7, 5)
})

test('what is hidden for good is not in the way', () => {
  expect(free((mesh) => Object.assign(mesh, { visible: false }))).toBe(Number.POSITIVE_INFINITY)
})

test('a mesh of many triangles is met where its own raycast meets it, and wherever it is moved', () => {
  const wave = new PlaneGeometry(60, 60, 60, 60).rotateX(-Math.PI / 2)
  const { position } = wave.attributes
  for (let i = 0; i < position!.count; i++)
    position!.setY(i, Math.sin(position!.getX(i) * 0.7) * 0.4 + position!.getZ(i) * 0.05)
  const mesh = new Mesh(wave, new MeshBasicMaterial())
  meshes.push(mesh)
  const scene = new Scene().add(mesh)
  scene.updateMatrixWorld(true)
  const probe = createProbe(scene, null, [], () => undefined)
  const down = new Vector3(0, -1, 0)
  const own = (from: Vector3) => new Raycaster(from, down).intersectObject(mesh)[0]!.distance
  for (const [x, z] of [
    [0.2, 0.3],
    [-7.1, 4],
    [12.7, -20.4],
  ] as const) {
    const from = new Vector3(x, 5, z)
    expect(probe.cast(from, down, 20, true)).toBeCloseTo(own(from), 6)
  }
  mesh.position.set(3, 1.5, 0)
  mesh.updateMatrixWorld(true)
  const from = new Vector3(0.2, 5, 0.3)
  expect(probe.cast(from, down, 20, true)).toBeCloseTo(own(from), 6)
})

test('what is far away is found once the car has come to it', () => {
  const scene = new Scene()
  const mesh = pillar()
  meshes.push(mesh)
  mesh.position.set(0, 2, -300)
  scene.add(mesh)
  scene.updateMatrixWorld(true)
  const probe = createProbe(scene, null, [], () => undefined)
  const ahead = (z: number) => probe.cast(new Vector3(0, 1, z), new Vector3(0, 0, -1), 25, false)
  expect(ahead(0)).toBe(Number.POSITIVE_INFINITY)
  expect(ahead(-280)).toBeCloseTo(19.7, 5)
})

describe('the road under the car', () => {
  /** Slabs whose tops are where their positions say. */
  function road(...slabs: { size: [number, number]; at?: number[]; tilt?: [number, number] }[]) {
    const scene = new Scene()
    for (const { size, at = [0, 0, 0], tilt = [0, 0] } of slabs) {
      const geometry = new BoxGeometry(size[0], 0.2, size[1]).translate(0, -0.1, 0)
      const mesh = new Mesh(geometry, new MeshBasicMaterial())
      mesh.position.set(at[0]!, at[1]!, at[2]!)
      mesh.rotation.set(tilt[0], 0, tilt[1])
      meshes.push(mesh)
      scene.add(mesh)
    }
    scene.updateMatrixWorld(true)
    return createProbe(scene, null, [], () => undefined)
  }

  test('banked and climbing, whatever the heading: all four wheels touch it', () => {
    const tilt: [number, number] = [0.1, 0.16]
    const probe = road({ size: [40, 40], tilt })
    const up = new Vector3(0, 1, 0).applyEuler(new Euler(tilt[0], 0, tilt[1]))
    for (const yaw of [0, 0.7, 2, 3.9, 5.5]) {
      const { groundY, slope, groundRoll } = probe.ground({ position: [0, 0, 0], yaw })
      const pose = new Euler(slope, yaw, groundRoll, 'YXZ')
      for (const x of [-HALF_TRACK, HALF_TRACK]) {
        for (const z of [-WHEELBASE / 2, WHEELBASE / 2]) {
          const wheel = new Vector3(x, 0, z).applyEuler(pose).add(new Vector3(0, groundY, 0))
          expect(Math.abs(wheel.dot(up))).toBeLessThan(1e-6)
        }
      }
    }
    // Facing -Z on a road that is higher at +X, the car's right side is the high one.
    expect(probe.ground({ position: [0, 0, 0], yaw: 0 }).groundRoll).toBeCloseTo(0.16, 2)
  })

  test('a kerb tips the car; the top of a wall or the edge of a deck does not', () => {
    const at = { position: carPoint({ position: [0, 0, 0], yaw: 0 }, 0, 0, 0), yaw: 0 }
    const deck = { size: [3, 40] as [number, number] }
    const beside = (height: number) => ({ size: [1, 40] as [number, number], at: [1.1, height, 0] })
    const kerb = road(deck, beside(0.16)).ground(at).groundRoll!
    expect(kerb).toBeCloseTo(Math.atan(0.16 / (2 * HALF_TRACK)), 6)
    expect(road(deck, beside(0.7)).ground(at).groundRoll).toBeCloseTo(0, 9)
    expect(road({ ...deck, size: [1.2, 40] }).ground(at).groundRoll).toBeCloseTo(0, 9)
    expect(road().ground(at)).toEqual({})
  })
})

test('under a storey, the car stays on the floor of its own', () => {
  const scene = new Scene()
  const slab = (width: number, top: number, x: number, tilt = 0) => {
    const mesh = new Mesh(new BoxGeometry(width, 0.2, 8).translate(0, -0.1, 0))
    mesh.position.set(x, top, 0)
    mesh.rotation.z = tilt
    meshes.push(mesh)
    scene.add(mesh)
  }
  // A garage below its house: a ramp down to it, the undercroft, its floor, and the storey above them all.
  const grade = Math.atan(0.086)
  slab(24, 32.4 + 12 * Math.sin(grade), 36, grade)
  slab(10, 32.4, 19)
  slab(28, 32.45, 0)
  slab(10, 35.74, 19)
  slab(28, 36.05, 0)
  scene.updateMatrixWorld(true)
  const probe = createProbe(scene, null, [], () => undefined)
  let height = probe.ground({ position: [44, 34, 0], yaw: Math.PI / 2 }).groundY!
  expect(height).toBeCloseTo(34.12, 1)
  for (let x = 44; x > 5; x -= 0.1) {
    const { groundY } = probe.ground({ position: [x, height, 0], yaw: Math.PI / 2 })
    expect(Math.abs(groundY! - height)).toBeLessThan(0.04)
    height = groundY!
  }
  expect(height).toBeCloseTo(32.45, 6)
  // Nor does the driver who gets out there step onto the terrace.
  expect(probe.ground({ position: [9, height, 1.7], yaw: 0 }).groundY).toBeCloseTo(32.45, 6)
})

describe('car-arrival spawn', () => {
  const place = (...nodes: AnyNode[]) =>
    useScene.setState({ nodes: Object.fromEntries(nodes.map((node) => [node.id, node])) })
  const walker = SpawnNode.parse({ id: 'spawn_a', name: 'Spawn Point' })
  const arrival = SpawnNode.parse({
    id: 'spawn_b',
    parentId: 'level_a',
    position: [10, 0, 5],
    rotation: 0.3,
    metadata: {
      kind: 'car-arrival',
      waypoints: [
        [10, 0],
        [8, 0.5, -20],
      ],
    },
  })
  const car = ItemNode.parse({
    id: 'item_car',
    name: 'Tesla Roadster',
    position: [0, 0, 33],
    rotation: [0, -Math.PI / 2, 0],
    asset: {
      id: 'car',
      name: 'Roadster',
      category: 'vehicles',
      thumbnail: '',
      src: '/car.glb',
      dimensions: [2, 1.2, 4.4],
    },
  })
  afterEach(() => {
    releaseDrivenCar()
    sceneRegistry.nodes.clear()
    sceneRegistry.byType.item!.clear()
    place()
  })

  test("is told from the visitor's by its kind or by its name", () => {
    expect(isArrivalSpawn(arrival)).toBe(true)
    const names = ['Car Arrival Spawn — Causeway', 'drive-spawn', 'Arrivée voiture']
    for (const name of [...names, 'Driving arrival'])
      expect(isArrivalSpawn({ ...walker, name })).toBe(true)
    for (const name of ['Spawn Point', 'Arrival court', undefined])
      expect(isArrivalSpawn({ ...walker, name })).toBe(false)
    expect(isArrivalSpawn({ ...arrival, visible: false })).toBe(false)
  })

  test('gives its pose and its waypoints in the world, wherever its level stands', () => {
    place(walker)
    expect(locateArrival()).toBeUndefined()
    const level = new Group()
    level.position.set(100, 7, 0)
    level.rotation.y = Math.PI / 2
    sceneRegistry.nodes.set('level_a', level)
    place(LevelNode.parse({ id: 'level_a', level: 0 }), walker, arrival)
    const start = locateArrival()!
    // A quarter turn to the left takes +X to -Z and +Z to +X.
    expect(start.position.map((v) => Math.round(v * 1e6) / 1e6)).toEqual([105, 7, -10])
    expect(start.drawnAt).toBeCloseTo(7, 9)
    expect(start.yaw).toBeCloseTo(0.3 + Math.PI / 2, 9)
    expect(start.waypoints.flat().map((v) => Math.round(v))).toEqual([100, -10, 80, -8])
  })

  test('stays with the car once the scene has handed it over', () => {
    const object = new Group()
    object.position.set(0, 0.02, 33)
    object.rotation.y = -Math.PI / 2
    sceneRegistry.nodes.set(car.id, object)
    sceneRegistry.byType.item!.add(car.id)
    place(walker, arrival, car)
    const claimed = claimCar(null)!
    settleClaim(object)
    // It is driven and not edited, or its whole storey would be drawn anew for as long as it is held.
    expect(useLiveTransforms.getState().transforms.has(car.id)).toBe(true)
    expect(liveTransformEdits()).toBe(0)
    expect(claimed.pose.position).toEqual([0, 0.02, 33])
    // The nose is at +Z of the model: turned a quarter to the right, it points west.
    expect(claimed.pose.yaw).toBeCloseTo(Math.PI / 2, 9)
    expect(claimed.pose.arrival?.waypoints).toHaveLength(2)
  })

  test('is drawn by React from the first drive until it is released, and then compiled again', () => {
    const restore = nodeRegistry._snapshot()
    nodeRegistry._register({
      kind: 'item',
      schemaVersion: 1,
      category: 'furnish',
      capabilities: {},
      compiledAsset: { eligible: () => true },
    } as never)
    const islandNodes = new Set<string>()
    const told: string[] = []
    const engine = {
      compiler: {
        islandNodes,
        setIslandNode: (id: string) => islandNodes.add(id),
        notifyOwnership: () => told.push('ownership'),
      },
      documentCompiler: { invalidateNode: (id: string) => told.push(id) },
    } as unknown as ViewerEngine
    try {
      sceneRegistry.nodes.set(car.id, new Group())
      sceneRegistry.byType.item!.add(car.id)
      place(car)
      expect(canCompileNode(car, engine)).toBe(true)
      claimCar(engine)
      expect(canCompileNode(car, engine)).toBe(false)
      expect(told).toEqual([car.id])
      // Getting in again takes nothing twice.
      claimCar(engine)
      expect(told).toEqual([car.id])
      releaseDrivenCar()
      expect(canCompileNode(car, engine)).toBe(true)
      expect(told).toEqual([car.id, 'ownership', car.id])
    } finally {
      restore()
    }
  })
})
