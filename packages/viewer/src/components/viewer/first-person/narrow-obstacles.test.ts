import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { type AnyNode, nodeRegistry, sceneRegistry, useScene } from '@pascal-app/core'
import type { PlainMeshPart } from '@pascal-app/core/geometry'
import {
  BoxGeometry,
  Group,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  Ray,
  type Raycaster,
  Scene,
} from 'three'
import { RenderCompiler } from '../../../engine/compiler/render-compiler'
import type { ViewerEngine } from '../../../engine/viewer-engine'
import { createProbe } from './drive-probe'
import {
  buildArrivalWaypoints,
  type CarPose,
  carPoint,
  createDrivingState,
  stepDrivingPhysics,
} from './driving-physics'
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
  const probe = probeOf(solids)
  const state = { ...createDrivingState({ position: [0, 0, 0], yaw: 0 }), speed: 8 }
  probe.clearance(state, 1)
  const alone = tried([way, bollard], () => probeOf([way, bollard]).clearance(state, 1))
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
