import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { type AnyNode, nodeRegistry, sceneRegistry, useScene } from '@pascal-app/core'
import type { PlainMeshPart } from '@pascal-app/core/geometry'
import {
  BoxGeometry,
  Group,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  Ray,
  type Raycaster,
  Scene,
  Vector3,
} from 'three'
import { MeshBVH } from 'three-mesh-bvh'
import { RenderCompiler } from '../../../engine/compiler/render-compiler'
import type { ViewerEngine } from '../../../engine/viewer-engine'
import { hideFromScene } from '../../../lib/scene-visibility'
import { guardedAcceleratedRaycast } from '../scene-bvh'
import { mount, setNodes } from './__tests__/walk-world.fixture'
import { createProbe } from './drive-probe'
import {
  buildArrivalWaypoints,
  type CarPose,
  carPoint,
  createDrivingState,
  stepDrivingPhysics,
} from './driving-physics'
import { exitSide } from './exit-side'
import { createSelfDriving } from './self-driving'
import { type Cast, clearanceOf, freeWay, isAcross } from './way-ahead'

/** Half a car, from its middle to its bumper. */
const TO_BUMPER = 2.38
const meshes: Mesh[] = []
afterEach(() => {
  for (const mesh of meshes.splice(0)) mesh.geometry.dispose()
})
const box = (size: [number, number, number], at: [number, number, number]) => {
  const mesh = new Mesh(new BoxGeometry(...size).translate(...at), new MeshBasicMaterial())
  mesh.updateMatrixWorld(true)
  meshes.push(mesh)
  return mesh
}
const road = () => box([20, 0.2, 80], [0, -0.1, 0])
const post = (width: number, x: number, z: number) => box([width, 2, width], [x, 1, z])

/** The compiled scene draws the boxes in place of live meshes if `compiled`. */
function probeOf(solids: Mesh[], compiled = false) {
  if (!compiled) return createProbe(new Scene().add(...solids), null, [], () => undefined)
  const pick = (ray: Raycaster) => ray.intersectObjects(solids)
  return createProbe(new Scene(), { compiler: { pick } } as unknown as ViewerEngine, [], () => '')
}

/** How many boxes of meshes are tried while `look` runs, and how many meshes. */
function tried(solids: Mesh[], look: () => void) {
  const boxes = spyOn(Ray.prototype, 'intersectBox')
  const faces = solids.map((mesh) => spyOn(mesh, 'raycast'))
  look()
  const counts = [boxes.mock.calls.length, faces.filter((spy) => spy.mock.calls.length).length]
  for (const spy of [boxes, ...faces]) spy.mockRestore()
  return counts
}

/** Where a car that starts at z = 0 is after some seconds on one pedal. */
function pedal(probe: ReturnType<typeof createProbe>, way: 1 | -1, seconds = 4) {
  let state = createDrivingState({ position: [0, 0, 0], yaw: 0 })
  for (let i = 0; i < seconds * 60; i++) {
    const clear = probe.clearance(state, way)
    const input = way > 0 ? { clearAhead: clear } : { clearBehind: clear }
    const pedals = { throttle: way > 0 ? 1 : 0, brake: way > 0 ? 0 : 1, steer: 0 }
    state = stepDrivingPhysics(state, { ...pedals, ...input, ...probe.ground(state) }, 1 / 60)
  }
  return state
}

describe('a post that stands in the way', () => {
  for (const compiled of [false, true])
    test(`of 25 cm, 0.4 m off the middle, stops a ${compiled ? 'compiled' : 'live'} scene's car`, () => {
      const state = pedal(probeOf([road(), post(0.25, 0.4, -6)], compiled), 1)
      expect(state.speed).toBeCloseTo(0, 2)
      expect(state.position[2] - TO_BUMPER).toBeGreaterThan(-6 + 0.125)
      expect(state.position[2]).toBeLessThan(-2)
    })

  test('stops it wherever it meets the car, also a bollard, and in reverse', () => {
    for (const width of [0.1, 0.25])
      for (let x = -0.9; x <= 0.901; x += 0.06) {
        expect(pedal(probeOf([road(), post(width, x, -6)]), 1).position[2]).toBeGreaterThan(-3.6)
        expect(pedal(probeOf([road(), post(width, x, 6)]), -1).position[2]).toBeLessThan(3.6)
      }
  })

  // Between two looks that are as far apart as it is wide, its faces are a rounding inside of both.
  for (const compiled of [false, true])
    test(`a bollard 0.65 m off the middle stops a ${compiled ? 'compiled' : 'live'} scene's car both ways`, () => {
      for (const x of [-0.65, 0.65]) {
        const ahead = probeOf([road(), post(0.1, x, -6)], compiled)
        const behind = probeOf([road(), post(0.1, x, 6)], compiled)
        const at = createDrivingState({ position: [0, 0, 0], yaw: 0 })
        // 2 m to the nose, and 0.35 that are kept from there.
        expect(ahead.clearance({ ...at, speed: 8 }, 1)).toBeCloseTo(5.95 - 2.35, 5)
        expect(behind.clearance({ ...at, speed: -8 }, -1)).toBeCloseTo(5.95 - 2.35, 5)
        expect(pedal(ahead, 1).position[2]).toBeGreaterThan(-3.6)
        expect(pedal(behind, -1).position[2]).toBeLessThan(3.6)
      }
    })

  test('of 8 cm is met at each place before the car, whichever way the car stands', () => {
    for (const yaw of [0, 0.4, Math.PI / 4, 2])
      for (let left = -0.93; left <= 0.931; left += 0.01)
        for (const way of [1, -1] as const) {
          const car: CarPose = { position: [3, 0, -2], yaw }
          const [x, , z] = carPoint(car, left, way * 6, 0)
          const probe = probeOf([road(), post(0.08, x, z)])
          expect(probe.clearance(createDrivingState(car), way), `${yaw} ${left}`).toBeLessThan(4)
        }
  })

  test('lets it by where the car has room beside it', () => {
    for (const x of [-1.15, 1.15])
      expect(pedal(probeOf([road(), post(0.25, x, -6)]), 1).position[2]).toBeLessThan(-12)
  })

  test('stops a car that drives itself too', () => {
    const car: CarPose = { position: [0, 0, 0], yaw: 0 }
    const route = buildArrivalWaypoints({
      ...car,
      arrival: { position: [0, 0, 30], yaw: 0, waypoints: [] },
    })
    // As far off the middle of the car, where its route comes past.
    const at = route.find(({ z }) => z < 10)!
    const probe = probeOf([road(), post(0.25, at.x + 0.4, 10)])
    const itself = createSelfDriving(route, probe)
    let state = createDrivingState({ position: [0, 0, 30], yaw: 0 }, 'auto-arriving')
    for (let i = 0; i < 1800 && state.phase === 'auto-arriving'; i++)
      state = itself.step(state, 1 / 60, probe.ground(state))
    expect(state).toMatchObject({ phase: 'driving', speed: 0 })
    expect(state.position[2] - TO_BUMPER).toBeGreaterThan(10)
  })
})

test('what stands beside the way, before it or over it costs a look nothing', () => {
  const crowd = Array.from({ length: 400 }, (_, i) => {
    const [side, along] = [i % 2 ? 1 : -1, ((i >> 1) % 100) * 0.3 - 15]
    return post(0.25, side * (3 + Math.floor(i / 200) * 2), along)
  })
  const bridge = box([20, 0.3, 4], [0, 6, -5])
  const [way, bollard] = [road(), post(0.1, 0.65, -6)]
  const solids = [way, bollard, bridge, ...crowd]
  const state = { ...createDrivingState({ position: [0, 0, 0], yaw: 0 }), speed: 8 }
  // Before the crowd is put into a scene: this takes the two of them into one of their own.
  const alone = tried([way, bollard], () => probeOf([way, bollard]).clearance(state, 1))
  const probe = probeOf(solids)
  probe.clearance(state, 1)
  const [boxes, meshes] = tried(solids, () => probe.clearance(state, 1))
  // The bridge is over the floor that is looked down on, from under it.
  expect(boxes).toBeLessThanOrEqual(alone[0]! * 1.6)
  expect(meshes).toBe(2)

  const route = buildArrivalWaypoints({ ...state, position: [0, 0, -12] })
  const itself = createSelfDriving(route, probe)
  const { x, z, yaw } = route[0]!
  const arriving = createDrivingState({ position: [x, 0, z], yaw }, 'auto-arriving')
  itself.step(arriving, 1 / 60, {})
  const [perStep] = tried(solids, () => itself.step(arriving, 1 / 60, {}))
  expect(perStep).toBeLessThan(400)
})

test('a look that leaves out what it cannot meet sees what a look at everything does', () => {
  let seed = 7
  const random = (from: number, to: number) => {
    seed = (seed * 16807) % 2147483647
    return from + ((to - from) * seed) / 2147483647
  }
  let [met, free] = [0, 0]
  for (let scene = 0; scene < 60; scene++) {
    const things = Array.from({ length: 12 }, () => {
      const size = [random(0.05, 2), random(0.1, 3), random(0.05, 2)] as const
      return box([...size], [random(-9, 9), random(-0.2, 2.5), random(-14, 14)])
    })
    const ramp = new Mesh(new BoxGeometry(20, 0.2, 60), new MeshBasicMaterial())
    ramp.rotation.x = random(-0.25, 0.25)
    ramp.updateMatrixWorld(true)
    meshes.push(ramp)
    const probe = probeOf([ramp, ...things])
    const everywhere: Cast = (...look) => probe.cast(...look)
    for (const way of [1, -1] as const) {
      const at: CarPose = { position: [random(-3, 3), 0, random(-4, 4)], yaw: random(-3, 3) }
      const state = { ...createDrivingState(at), speed: way * random(0, 18) }
      state.position[1] = probe.landing(at) ?? 0
      const seen = probe.clearance(state, way)
      expect(seen).toBe(clearanceOf(everywhere, state, way))
      expect(isAcross(probe.cast, state, 0)).toBe(isAcross(everywhere, state, 0))
      const bend = (metres: number, side: number, up: number) =>
        carPoint({ ...state, yaw: state.yaw + metres * 0.08 }, side, way * (2 + metres), up)
      expect(freeWay(probe.cast, 9, bend)).toBe(freeWay(everywhere, 9, bend))
      if (Number.isFinite(seen)) met++
      else free++
    }
  }
  expect(Math.min(met, free)).toBeGreaterThan(10)
})

test('B4: warm-cache probe detects a registered obstacle moved into the driving lane', () => {
  const way = road()
  const bollard = new Mesh(new BoxGeometry(0.1, 2, 0.1), new MeshBasicMaterial())
  bollard.position.set(45, 1, -6)
  bollard.updateMatrixWorld(true)
  meshes.push(bollard)
  const scene = new Scene().add(way, bollard)
  scene.updateMatrixWorld(true)
  const probe = createProbe(scene, null, [], () => undefined)
  const at = createDrivingState({ position: [0, 0, 0], yaw: 0 })
  // Warm the nearby cache while the bollard is 45 m away (outside the 40 m radius).
  expect(probe.clearance({ ...at, speed: 8 }, 1)).toBe(Number.POSITIVE_INFINITY)
  // Transform-only move into the lane at x = 0.65, z = -6.
  bollard.position.set(0.65, 1, -6)
  bollard.updateMatrixWorld(true)
  expect(probe.clearance({ ...at, speed: 8 }, 1)).toBeCloseTo(5.95 - 2.35, 3)
  expect(pedal(probe, 1).position[2]).toBeGreaterThan(-3.6)
})

describe('a scene that changes while the car stands in it', () => {
  const restore = nodeRegistry._snapshot()
  const at = { ...createDrivingState({ position: [0, 0, 0], yaw: 0 }), speed: 8 }
  /** To a bollard of 10 cm at z = -6. */
  const TO_BOLLARD = 5.95 - 2.35
  const FREE = Number.POSITIVE_INFINITY
  const car: CarPose = { position: [0, 0, 0], yaw: 0 }
  const node = (id: string) => ({ id, type: 'host:post', object: 'node', visible: true }) as never
  beforeEach(() => {
    nodeRegistry._register({
      kind: 'host:post',
      schema: { parse: (n: unknown) => n },
      schemaVersion: 1,
      category: 'structure',
      capabilities: {},
    } as never)
  })
  afterEach(() => {
    sceneRegistry.clear()
    restore()
    useScene.setState({ nodes: {} })
  })
  const fresh = (scene: Scene) => createProbe(scene, null, [], () => undefined)
  /** A road, and a registered node with these meshes. */
  function sceneWith(...parts: Mesh[]) {
    setNodes(node('post_1'))
    const root = mount(node('post_1'), ...parts)
    const scene = new Scene().add(road(), root)
    scene.updateMatrixWorld(true)
    return { scene, root }
  }
  const beams = () => [-1, 1].map((side) => box([0.4, 0.2, 60], [side * 2.06, 2.05, 0]))
  const pavements = () => [-1, 1].map((side) => box([3, 0.3, 60], [side * 2.6, 0.15, 0]))

  test('B2: vertices moved in place are met by a probe that looked before, and by a new one', () => {
    const bollard = post(0.1, 45.65, -6)
    const { scene } = sceneWith(bollard)
    bollard.geometry.computeBoundingBox()
    bollard.geometry.computeBoundingSphere()
    const warm = fresh(scene)
    expect(warm.clearance(at, 1)).toBe(FREE)
    bollard.geometry.translate(-45, 0, 0)
    // The new one looks first: what it sees is no news that the other one misses.
    expect(fresh(scene).clearance(at, 1)).toBeCloseTo(TO_BOLLARD, 3)
    expect(warm.clearance(at, 1)).toBeCloseTo(TO_BOLLARD, 3)
    bollard.geometry.translate(-45, 0, 0)
    expect(warm.clearance(at, 1)).toBe(FREE)
  })

  test('B2: also where its bounds still say what was before the edit', () => {
    const bollard = post(0.1, 45.65, -6)
    const { scene } = sceneWith(bollard)
    const { geometry } = bollard
    geometry.computeBoundingBox()
    geometry.computeBoundingSphere()
    const [stale, sphere] = [geometry.boundingBox, geometry.boundingSphere]
    const probe = fresh(scene)
    expect(probe.clearance(at, 1)).toBe(FREE)
    const position = geometry.attributes.position!
    for (let i = 0; i < position.count; i++) position.setX(i, position.getX(i) - 45)
    position.needsUpdate = true
    for (const look of [probe, fresh(scene)])
      expect(look.clearance(at, 1)).toBeCloseTo(TO_BOLLARD, 3)
    // Its bounds are its owner's to keep.
    expect(geometry.boundingBox).toBe(stale)
    expect(geometry.boundingSphere).toBe(sphere)
    // Another set of vertices in the place of those, with the same version.
    const moved = position.clone()
    for (let i = 0; i < moved.count; i++) moved.setX(i, moved.getX(i) + 45)
    moved.version = position.version
    geometry.setAttribute('position', moved)
    expect(probe.clearance(at, 1)).toBe(FREE)
  })

  test('B2: also with the tree that the viewer keeps on a geometry, which is of before', () => {
    const bollard = post(0.1, 45.65, -6)
    const { scene } = sceneWith(bollard)
    bollard.geometry.boundsTree = new MeshBVH(bollard.geometry)
    bollard.raycast = guardedAcceleratedRaycast
    const warm = fresh(scene)
    expect(warm.clearance(at, 1)).toBe(FREE)
    bollard.geometry.translate(-45, 0, 0)
    expect(warm.clearance(at, 1)).toBeCloseTo(TO_BOLLARD, 3)
    bollard.geometry.boundsTree = new MeshBVH(bollard.geometry)
    expect(warm.clearance(at, 1)).toBeCloseTo(TO_BOLLARD, 3)
  })

  test('B2: and a beam that is moved in place is in the way of a body', () => {
    const beam = box([0.4, 0.2, 60], [47.06, 2.05, 0])
    const { scene } = sceneWith(beam)
    const probe = fresh(scene)
    const body = [new Vector3(1.68, 1.05, 1), new Vector3(1.68, 1.85, 1), 0.28] as const
    expect(probe.capsuleClear(...body)).toBe(true)
    beam.geometry.translate(-45, 0, 0)
    expect(probe.capsuleClear(...body)).toBe(false)
    expect(fresh(scene).capsuleClear(...body)).toBe(false)
  })

  test('B3: a mesh that takes the place of another under the same root is met at once', () => {
    const old = post(0.1, 0.65, -6)
    const { scene, root } = sceneWith(old)
    const probe = fresh(scene)
    expect(probe.clearance(at, 1)).toBeCloseTo(TO_BOLLARD, 3)
    root.remove(old)
    root.add(post(0.1, 0.65, -5))
    root.updateMatrixWorld(true)
    expect(probe.clearance(at, 1)).toBeCloseTo(TO_BOLLARD - 1, 3)
    root.clear()
    expect(probe.clearance(at, 1)).toBe(FREE)
  })

  test('B3: what is hidden lets out at once, and what is shown keeps in, by itself or above it', () => {
    const over = beams()
    const { scene, root } = sceneWith(...over, ...pavements())
    const group = new Group()
    root.add(group)
    group.add(...over)
    const probe = fresh(scene)
    const out = () => exitSide(car, {}, probe)?.side ?? null
    expect(out()).toBeNull()
    for (const set of [over, [group]]) {
      for (const object of set) object.visible = false
      expect(out()).toBe(1)
      for (const object of set) object.visible = true
      expect(out()).toBeNull()
    }
  })

  test('B3: beams that were hidden from the start are met once they are shown', () => {
    const over = beams()
    for (const beam of over) beam.visible = false
    const { scene } = sceneWith(...over, ...pavements())
    const probe = fresh(scene)
    expect(exitSide(car, {}, probe)?.side).toBe(1)
    for (const beam of over) beam.visible = true
    expect(exitSide(car, {}, probe)).toBeNull()
  })

  test('B3: what a batch draws in its place is hidden, and as solid as before', () => {
    const over = beams()
    const { scene, root } = sceneWith(...over, ...pavements())
    const probe = fresh(scene)
    for (const object of [root, ...over]) {
      hideFromScene(object, 'batched')
      object.visible = false
    }
    // The pavements too are under the root.
    expect(exitSide(car, {}, probe)).toBeNull()
    expect(exitSide(car, {}, fresh(scene))).toBeNull()
  })

  test('S1: looks that belong together go through the scene once', () => {
    const { scene } = sceneWith(post(0.1, 0.65, -6), ...pavements())
    let walks = 0
    const children = scene.children
    Object.defineProperty(scene, 'children', {
      get() {
        walks++
        return children
      },
    })
    const probe = fresh(scene)
    probe.ground(car)
    const count = (look: () => unknown) => {
      walks = 0
      look()
      return walks
    }
    expect(count(() => exitSide(car, {}, probe))).toBe(1)
    expect(count(() => probe.clearance(at, 1))).toBe(1)
    expect(count(() => probe.ground(car))).toBe(1)
    expect(count(() => probe.batch(() => [probe.ground(car), probe.clearance(at, 1)]))).toBe(1)
    // One that fails does not leave the next ones with what it saw.
    expect(() =>
      probe.batch(() => {
        probe.ground(car)
        throw new Error('no road')
      }),
    ).toThrow()
    expect(count(() => [probe.ground(car), probe.ground(car)])).toBe(2)
  })

  test('B1: empty draw ranges and non-intersecting draw groups never crash cast or capsuleClear', () => {
    const dense = new BoxGeometry(1, 1, 1, 10, 10, 10)
    dense.setDrawRange(0, 0)
    const plain = new Mesh(dense, new MeshBasicMaterial())
    plain.position.set(0, 1, -3)
    plain.updateMatrixWorld(true)

    const instGeo = new BoxGeometry(1, 1, 1, 10, 10, 10)
    instGeo.setDrawRange(0, 0)
    const inst = new InstancedMesh(instGeo, new MeshBasicMaterial(), 1)
    inst.setMatrixAt(0, new Matrix4().makeTranslation(0, 1, -3))
    inst.updateMatrixWorld(true)

    const grouped = new BoxGeometry(1, 1, 1, 10, 10, 10)
    grouped.clearGroups()
    grouped.addGroup(0, 600, 0)
    grouped.setDrawRange(600, 600)
    const groupMesh = new Mesh(grouped, new MeshBasicMaterial())
    groupMesh.position.set(0, 1, -3)
    groupMesh.updateMatrixWorld(true)

    meshes.push(plain, inst, groupMesh)
    const { scene } = sceneWith(plain, inst, groupMesh)
    const probe = fresh(scene)
    expect(probe.cast(new Vector3(0, 1, 0), new Vector3(0, 0, -1), 10, false)).toBe(FREE)
    expect(probe.capsuleClear(new Vector3(0, 0.7, -3), new Vector3(0, 1.5, -3), 0.28)).toBe(true)
  })

  test('B2: stale external boundsTree after drawRange restriction never returns phantom hits', () => {
    const geo = new BoxGeometry(1, 2, 1)
    const mesh = new Mesh(geo, new MeshBasicMaterial())
    mesh.position.set(0, 1, -2)
    mesh.updateMatrixWorld(true)
    mesh.geometry.boundsTree = new MeshBVH(mesh.geometry)
    mesh.raycast = guardedAcceleratedRaycast
    meshes.push(mesh)
    const { scene } = sceneWith(mesh)
    const probe = fresh(scene)
    // Prime with a ray that misses the mesh box, before restricting drawRange.
    expect(probe.cast(new Vector3(10, 1, 0), new Vector3(0, 0, -1), 10, false)).toBe(FREE)
    // Keep only the first 6 indices (+X face at x = +0.5); a ray down z at x = 0 misses it.
    geo.setDrawRange(0, 6)
    expect(probe.cast(new Vector3(0, 1, 0), new Vector3(0, 0, -1), 10, false)).toBe(FREE)
    expect(probe.capsuleClear(new Vector3(0, 0.7, -2), new Vector3(0, 1.5, -2), 0.28)).toBe(true)
  })

  test('B1/B3: reparenting that preserves preorder updates ownership and collision immediately', () => {
    const gone = {
      id: 'gone_a',
      type: 'host:post',
      object: 'node',
      visible: true,
      children: [],
    } as unknown as AnyNode
    setNodes(gone)
    const orphan = mount(gone)
    const wall = new Mesh(new BoxGeometry(1, 2, 1), new MeshBasicMaterial())
    wall.position.set(0, 1, -2)
    wall.updateMatrixWorld(true)
    meshes.push(wall)
    const scene = new Scene()
    scene.add(orphan, wall)
    scene.updateMatrixWorld(true)
    const probe = fresh(scene)
    // Observe `orphan` while registered so `registered-roots` records its former ownership.
    expect(probe.cast(new Vector3(0, 1, 0), new Vector3(0, 0, -1), 10, false)).toBeCloseTo(1.5, 4)
    // Unregister `gone_a` while keeping its group attached to the scene.
    sceneRegistry.nodes.delete('gone_a')
    sceneRegistry.byType['host:post']?.delete('gone_a')
    useScene.setState({ nodes: {} })
    expect(probe.cast(new Vector3(0, 1, 0), new Vector3(0, 0, -1), 10, false)).toBeCloseTo(1.5, 4)
    expect(probe.capsuleClear(new Vector3(0, 0.7, -1.4), new Vector3(0, 1.5, -1.4), 0.28)).toBe(
      false,
    )
    // Move `wall` from `orphan`'s next sibling into `orphan`: preorder `[scene, orphan, wall]` is identical.
    orphan.add(wall)
    scene.updateMatrixWorld(true)
    expect(probe.cast(new Vector3(0, 1, 0), new Vector3(0, 0, -1), 10, false)).toBe(FREE)
    expect(probe.capsuleClear(new Vector3(0, 0.7, -1.4), new Vector3(0, 1.5, -1.4), 0.28)).toBe(
      true,
    )
    // Reverse move back to sibling restores collision immediately.
    scene.add(wall)
    scene.updateMatrixWorld(true)
    expect(probe.cast(new Vector3(0, 1, 0), new Vector3(0, 0, -1), 10, false)).toBeCloseTo(1.5, 4)
    expect(probe.capsuleClear(new Vector3(0, 0.7, -1.4), new Vector3(0, 1.5, -1.4), 0.28)).toBe(
      false,
    )
  })

  test('S1: purely decorative no-op instances skip expansion and re-enable when raycast returns', () => {
    const inst = new InstancedMesh(new BoxGeometry(1, 2, 1), new MeshBasicMaterial(), 64)
    for (let i = 0; i < 64; i++) inst.setMatrixAt(i, new Matrix4().makeTranslation(0, 1, -2))
    inst.raycast = () => {}
    inst.updateMatrixWorld(true)
    meshes.push(inst)
    const { scene } = sceneWith(inst)
    const spy = spyOn(inst, 'getMatrixAt')
    const probe = fresh(scene)
    expect(probe.cast(new Vector3(0, 1, 0), new Vector3(0, 0, -1), 10, false)).toBe(FREE)
    expect(spy).not.toHaveBeenCalled()
    inst.raycast = InstancedMesh.prototype.raycast
    expect(probe.cast(new Vector3(0, 1, 0), new Vector3(0, 0, -1), 10, false)).toBeCloseTo(1.5, 4)
    expect(spy).toHaveBeenCalled()
  })
})

test('S1: real RenderCompiler broad-phase catches 10 cm bollards at ±0.65 m in both directions', () => {
  const restore = nodeRegistry._snapshot()
  const prevScene = useScene.getState()
  try {
    nodeRegistry._register({
      kind: 'host:post',
      schema: { parse: (n: unknown) => n } as never,
      schemaVersion: 1,
      category: 'structure',
      capabilities: {},
    } as never)
    const rev = { epoch: 'test', sequence: 1 }
    const boxPart = (id: string, sx: number, sy: number, sz: number): PlainMeshPart => {
      const geo = new BoxGeometry(sx, sy, sz)
      const result: PlainMeshPart = {
        partId: id,
        materialSlot: 'body',
        positions: geo.attributes.position!.array as Float32Array,
        normals: geo.attributes.normal!.array as Float32Array,
        indices: geo.index!.array as Uint16Array,
        bounds: [-sx / 2, -sy / 2, -sz / 2, sx / 2, sy / 2, sz / 2],
        castShadow: true,
      }
      geo.dispose()
      return result
    }
    const make = (x: number, z: number) => {
      const compiler = new RenderCompiler(new Group())
      compiler.expectRevision(rev)
      const wayPart = boxPart('road', 20, 0.2, 80)
      const postPart = boxPart('post', 0.1, 2, 0.1)
      useScene.setState({
        nodes: {
          road_1: {
            id: 'road_1',
            type: 'host:post',
            object: 'node',
            visible: true,
          } as unknown as AnyNode,
          post_1: {
            id: 'post_1',
            type: 'host:post',
            object: 'node',
            visible: true,
          } as unknown as AnyNode,
        },
      })
      compiler.apply({
        revision: rev,
        upsert: [
          {
            key: 'road_1#0',
            address: 'road_1#0',
            nodeId: 'road_1',
            storeyId: 'level_a',
            part: wayPart,
            geometryHash: 'road',
            material: new MeshBasicMaterial(),
            matrix: new Matrix4().makeTranslation(0, -0.1, 0),
          },
          {
            key: 'post_1#0',
            address: 'post_1#0',
            nodeId: 'post_1',
            storeyId: 'level_a',
            part: postPart,
            geometryHash: 'post',
            material: new MeshBasicMaterial(),
            matrix: new Matrix4().makeTranslation(x, 1, z),
          },
        ],
      })
      return compiler
    }
    for (const x of [-0.65, 0.65]) {
      const cAhead = make(x, -6)
      const pAhead = createProbe(
        new Scene(),
        { compiler: cAhead } as unknown as ViewerEngine,
        [],
        () => undefined,
      )
      expect(pedal(pAhead, 1).position[2]).toBeGreaterThan(-3.6)
      cAhead.clear()
      const cBehind = make(x, 6)
      const pBehind = createProbe(
        new Scene(),
        { compiler: cBehind } as unknown as ViewerEngine,
        [],
        () => undefined,
      )
      expect(pedal(pBehind, -1).position[2]).toBeLessThan(3.6)
      cBehind.clear()
    }
  } finally {
    sceneRegistry.clear()
    restore()
    useScene.setState(prevScene, true)
  }
})
