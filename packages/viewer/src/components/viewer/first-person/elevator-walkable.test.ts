import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  BuildingNode,
  type ElevatorInteractiveState,
  ElevatorNode,
  elementBaseKind,
  getElevatorShaftDepth,
  LevelNode,
  nodeRegistry,
  SlabNode,
  SpawnNode,
  sceneRegistry,
  stepElevatorRuntimes,
  useInteractive,
  useScene,
} from '@pascal-app/core'
import { act, create } from '@react-three/test-renderer'
import { createElement } from 'react'
import { BoxGeometry, Group, Mesh, type Object3D, PerspectiveCamera, Vector3 } from 'three'
import { LiveWalkthroughController, useFirstPersonHud, useViewer } from '../../../index'
import {
  attendWalker,
  buildElevatorColliderMeshesForNode,
  callElevator,
  doorwayAhead,
  elevatorFloors,
  isInsideElevatorCab,
  landingAction,
} from './elevator-walkable'

const building = BuildingNode.parse({
  id: 'building_w',
  children: ['level_a', 'level_b', 'level_c'],
})
const levels = ['a', 'b', 'c'].map((key, level) =>
  LevelNode.parse({
    id: `level_${key}`,
    name: `Floor ${key.toUpperCase()}`,
    parentId: building.id,
    level,
    height: 4,
    children: [`slab_${key}`],
  }),
)
const [a, b, c] = levels as [LevelNode, LevelNode, LevelNode]
const lift = ElevatorNode.parse({
  id: 'elevator_w',
  parentId: building.id,
  fromLevelId: a.id,
  toLevelId: c.id,
})
const entries = levels.map((level, i) => ({ id: level.id, label: String(i), baseY: i * 4 }))
const cab = (state: Partial<ElevatorInteractiveState> = {}): ElevatorInteractiveState => ({
  currentLevelId: a.id,
  targetLevelId: null,
  carY: 0,
  doorOpen: 0,
  phase: 'idle',
  phaseStartedAt: null,
  queue: [],
  requestedStops: [],
  ...state,
})
const eye = (x: number, z: number, y = 1.65) => new Vector3(x, y, z)

describe('rules', () => {
  test('a landing calls or opens, never chooses, and stays quiet once that is under way', () => {
    const at = (state: Partial<ElevatorInteractiveState>, from = eye(0, -2)) =>
      landingAction(lift, entries, cab(state), from)
    expect(at({})).toEqual({ action: 'open', levelId: a.id })
    expect(at({}, eye(0, -2, 5.65))).toEqual({ action: 'call', levelId: b.id })
    expect(at({ phase: 'closing', doorOpen: 0.5 })).toEqual({ action: 'open', levelId: a.id })
    for (const phase of ['open', 'opening'] as const) expect(at({ phase })).toBeNull()
    expect(at({ phase: 'moving', targetLevelId: b.id }, eye(0, -2, 5.65))).toBeNull()
    expect(at({ phase: 'idle', queue: [b.id] }, eye(0, -2, 5.65))).toBeNull()
    // Behind the shaft there is no door, and a stop out of service answers nobody.
    expect(at({}, eye(0, 2))).toBeNull()
    expect(
      landingAction({ ...lift, disabledLevelIds: [a.id] }, entries, cab(), eye(0, -2)),
    ).toBeNull()
  })

  test('the doorway ahead is the one in view on this floor, whatever is drawn in it', () => {
    const ahead = (from: Vector3, x: number, y: number, z: number) =>
      doorwayAhead(lift, entries, from, new Vector3(x, y, z).normalize())
    expect(ahead(eye(0, -2), 0, 0, 1)).toBeCloseTo(1.08)
    expect(ahead(eye(0, -2, 5.65), 0, 0, 1)).toBeCloseTo(1.08)
    expect(ahead(eye(0.3, -2), -0.2, 0.1, 1)).toBeGreaterThan(1.08)
    for (const [x, y, z] of [
      [0, 0, -1],
      [1, 0, 0],
      [1, 0, 1],
      [0, 1, 1],
      [0, -2, 1],
    ] as const)
      expect(ahead(eye(0, -2), x, y, z)).toBeNull()
  })

  test('the cab counts its walker from the threshold to the walls', () => {
    const inside = (z: number, x = 0) => isInsideElevatorCab(lift, cab(), eye(x, z))
    expect([inside(0), inside(-0.75), inside(0.7, 0.7)]).toEqual([true, true, true])
    expect([inside(-1), inside(0, 1), inside(-2)]).toEqual([false, false, false])
    expect(isInsideElevatorCab(lift, cab({ carY: 4 }), eye(0, 0))).toBe(false)
  })

  test('open doors wait in the doorway and the cab, start their time when left, and never shut in', () => {
    const attend = (state: Partial<ElevatorInteractiveState>, z: number) =>
      attendWalker(lift, entries, cab(state), eye(0, z), 5000)
    for (const z of [-2.4, -1, 0]) {
      expect(attend({ phase: 'open', doorOpen: 1, phaseStartedAt: 10 }, z)).toEqual({
        phaseStartedAt: null,
      })
      expect(attend({ phase: 'open', doorOpen: 1 }, z)).toBeNull()
      expect(attend({ phase: 'closing', doorOpen: 0.4 }, z)?.phase).toBe('opening')
    }
    expect(attend({ phase: 'open', doorOpen: 1 }, -3)).toEqual({ phaseStartedAt: 5000 })
    expect(attend({ phase: 'closing', doorOpen: 0.4 }, -3)).toBeNull()
    // Passing by opens nothing by itself.
    expect(attend({}, -1.5)).toBeNull()
    expect(attend({}, 0)?.phase).toBe('opening')
  })

  test('doors that were called wait as far off as the call, until the walker has been in or has left', () => {
    const open = { phase: 'open', doorOpen: 1, phaseStartedAt: 10 } as const
    const attend = (state: Partial<ElevatorInteractiveState>, z: number) =>
      attendWalker(lift, entries, cab(state), eye(0, z), 5000)
    const front = -getElevatorShaftDepth(lift) / 2
    const [far, gone] = [front - 2.45, front - 4]
    useInteractive.getState().initElevator(lift.id, a.id, 0)
    try {
      expect(attend(open, far)).toBeNull()
      for (const leave of [0, gone]) {
        callElevator(lift.id, a.id, cab())
        // It may stand open on another floor first.
        attend({ ...open, currentLevelId: c.id, carY: 8 }, far)
        expect(attend(open, far)).toEqual({ phaseStartedAt: null })
        expect(attend({ phase: 'closing', doorOpen: 0.4 }, far)?.phase).toBe('opening')
        attend(open, leave)
        expect(attend(open, far)).toBeNull()
        expect(attend({ phase: 'closing', doorOpen: 0.4 }, far)).toBeNull()
      }
    } finally {
      useInteractive.getState().removeElevator(lift.id)
    }
  })

  test('a called cab far up the tower is at the door within seconds, and one with a rider is left alone', () => {
    const far = { phase: 'moving', targetLevelId: a.id, carY: 200 } as const
    expect(attendWalker(lift, entries, cab(far), eye(0, -2), 0)?.carY).toBeCloseTo(3.3)
    expect(attendWalker(lift, entries, cab({ ...far, carY: 2 }), eye(0, -2), 0)).toBeNull()
    expect(attendWalker(lift, entries, cab(far), eye(0, 0, 201.65), 0)).toBeNull()
  })

  test('the menu marks the floor of the cab and what is out of service', () => {
    const node = { ...lift, name: 'North lift', disabledLevelIds: [c.id] }
    const nodes = Object.fromEntries([building, ...levels, node].map((n) => [n.id, n]))
    const menu = elevatorFloors(node, nodes, cab({ currentLevelId: b.id }))
    expect(menu).toMatchObject({ elevatorId: lift.id, elevatorName: 'North lift' })
    expect(menu.floors.map((f) => [f.name, f.isCurrent, f.disabled])).toEqual([
      ['Floor A', false, false],
      ['Floor B', true, false],
      ['Floor C', false, true],
    ])
  })

  test('the way in is floored without a gap from the building to the cab, at every stop', () => {
    const nodes = Object.fromEntries([building, ...levels, lift].map((n) => [n.id, n]))
    const boxes = buildElevatorColliderMeshesForNode(lift.id, lift, nodes).map((mesh) => {
      const { localPosition, kind } = mesh.userData
      const box = mesh.geometry.boundingBox!.clone().translate(new Vector3(...localPosition))
      return { kind, box }
    })
    const floor = boxes.find(({ kind }) => kind === 'cab-floor')!.box
    const sills = boxes.filter(({ kind }) => kind === 'landing-sill')
    expect(sills.map(({ box }) => Number(box.max.y.toFixed(4)))).toEqual([0.08, 4.08, 8.08])
    // The building's floor is cut 8 cm outside of the shaft's 9 cm wall.
    expect(sills[0]!.box.min.z).toBeLessThan(-0.92 - 0.09 - 0.08)
    expect(sills[0]!.box.max.z).toBeGreaterThan(floor.min.z)
    expect(sills[0]!.box.max.y).toBeCloseTo(floor.max.y)
  })
})

describe('on foot', () => {
  const names = [
    'document',
    'window',
    'HTMLElement',
    'requestAnimationFrame',
    'cancelAnimationFrame',
  ]
  const before = new Map(names.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]))
  let events: EventTarget & { pointerLockElement: unknown }
  let renderer: Awaited<ReturnType<typeof create>>
  let restore: () => void
  let camera: PerspectiveCamera
  let canvas: unknown
  let body: Object3D
  let now = 0
  const runtime = () => useInteractive.getState().elevators[lift.id]!
  const hud = () => useFirstPersonHud.getState()
  const key = (code: string, type = 'keydown') =>
    act(async () => {
      events.dispatchEvent(Object.assign(new Event(type, { cancelable: true }), { code }))
    })
  const heading = () => {
    const { x, z } = camera.getWorldDirection(new Vector3())
    return Math.atan2(x, z)
  }
  /** Turns the view with a locked mouse, and gives the turn in radians. */
  const turn = async (movementX: number) => {
    events.pointerLockElement = canvas
    const from = camera.quaternion.clone()
    events.dispatchEvent(Object.assign(new Event('mousemove'), { movementX, movementY: 0 }))
    await frames(1)
    return camera.quaternion.angleTo(from)
  }
  /** The elevator's own runtime steps along with the walk, as `ElevatorSystem` does in the app. */
  const frames = async (count: number, check?: () => void) => {
    for (let i = 0; i < count; i++) {
      now += 1000 / 60
      stepElevatorRuntimes(now, 1 / 60)
      await act(async () => renderer.advanceFrames(1, 1 / 60))
      check?.()
    }
  }
  const walk = async (code: string, until: () => boolean, check?: () => void) => {
    await key(code)
    for (let i = 0; i < 240 && !until(); i++) await frames(1, check)
    await key(code, 'keyup')
    expect(until()).toBe(true)
  }

  beforeEach(async () => {
    events = Object.assign(new EventTarget(), {
      activeElement: null,
      body: { style: {} },
      querySelector: () => null,
      pointerLockElement: null,
      exitPointerLock() {},
    })
    const idle = () => 0
    Object.assign(globalThis, {
      document: events,
      window: Object.assign(new EventTarget(), {
        requestAnimationFrame: idle,
        cancelAnimationFrame: idle,
        location: { search: '' },
      }),
      HTMLElement: class {},
      requestAnimationFrame: idle,
      cancelAnimationFrame: idle,
    })
    restore = nodeRegistry._snapshot()
    nodeRegistry._register({
      kind: 'slab',
      elementBase: true,
      schemaVersion: elementBaseKind('slab')!.version,
      schema: SlabNode as never,
      category: 'structure',
      capabilities: {},
    })
    const square = (r: number): [number, number][] => [
      [-r, -r],
      [r, -r],
      [r, r],
      [-r, r],
    ]
    const hole = 0.92 + 0.09 + 0.08
    const slabs = levels.map((level) =>
      SlabNode.parse({
        id: level.children[0],
        parentId: level.id,
        polygon: square(6),
        holes: [square(hole)],
        holeMetadata: [{ source: 'elevator' }],
      }),
    )
    // Three metres before the doors, looking at them.
    const spawn = SpawnNode.parse({
      id: 'spawn_w',
      parentId: a.id,
      position: [0, 0, -4],
      rotation: Math.PI,
    })
    const nodes = [building, ...levels, ...slabs, lift, spawn]
    useScene.setState({
      nodes: Object.fromEntries(nodes.map((n) => [n.id, n])),
      rootNodeIds: [building.id],
    })
    for (const n of nodes) {
      const root = new Group()
      sceneRegistry.nodes.set(n.id, root)
      sceneRegistry.byType[n.type]!.add(n.id)
      if (n.type === 'level') root.position.y = n.level * 4
      if (n.type === 'spawn') {
        root.position.set(...n.position)
        root.rotation.y = n.rotation
      }
      if (n.type === 'elevator')
        // Two leaves with a slit between them, as they are drawn, and a crosshair in its middle.
        for (const { baseY } of entries)
          for (const x of [-0.25, 0.25])
            root.add(new Mesh(new BoxGeometry(0.45, 2.1, 0.05).translate(x, baseY + 1.05, -0.97)))
      if (n.type === 'slab') {
        const [wide, deep] = [6 - hole, 2 * hole]
        for (const side of [-1, 1]) {
          const middle = side * (hole + wide / 2)
          root.add(new Mesh(new BoxGeometry(12, 0.2, wide).translate(0, -0.05, middle)))
          root.add(new Mesh(new BoxGeometry(wide, 0.2, deep).translate(middle, -0.05, 0)))
        }
      }
      if (n.parentId) sceneRegistry.nodes.get(n.parentId)!.add(root)
    }
    sceneRegistry.nodes.get(building.id)!.updateWorldMatrix(true, true)
    useInteractive.getState().initElevator(lift.id, c.id, 8)
    useViewer.getState().setWalkthroughInputMode('desktop')
    useViewer.getState().setWalkthroughMovement('walk')
    useViewer.getState().setWalkthroughMode(true)
    camera = new PerspectiveCamera(55)
    renderer = await create(createElement(LiveWalkthroughController), {
      camera,
      beforeReturn(element) {
        canvas = element
        Object.assign(element, {
          ownerDocument: events,
          contains: () => false,
          focus() {},
          setAttribute() {},
          getAttribute: () => null,
          hasAttribute: () => true,
          style: {},
        })
      },
    })
    await frames(20)
    body = renderer.scene.instance.getObjectByName('BVHEcctrl-Model')!.parent!
  })

  afterEach(async () => {
    await renderer.unmount()
    restore()
    sceneRegistry.clear()
    useScene.setState({ nodes: {}, rootNodeIds: [], dirtyNodes: new Set() })
    useInteractive.setState({ elevators: {} })
    useViewer.getState().setWalkthroughMode(false)
    for (const [k, descriptor] of before) {
      if (descriptor) Object.defineProperty(globalThis, k, descriptor)
      else Reflect.deleteProperty(globalThis, k)
    }
  })

  /** Calls the cab from the top floor and lets it open, from where the walker stands. */
  const call = async () => {
    await walk('KeyW', () => body.position.z > -2.4)
    await frames(20)
    expect(hud().interact?.prompt).toBe('Call elevator')
    const [stood, looked] = [camera.position.clone(), camera.quaternion.clone()]
    await key('KeyE')
    await frames(1)
    expect(hud()).toMatchObject({ elevatorPicker: null, pendingElevatorTeleport: null })
    for (let i = 0; i < 400 && runtime().phase !== 'open'; i++) await frames(1)
    expect(runtime()).toMatchObject({ phase: 'open', currentLevelId: a.id })
    expect([runtime().carY, runtime().doorOpen].map((n) => Math.round(n * 1e6) / 1e6)).toEqual([
      0, 1,
    ])
    expect(hud()).toMatchObject({ elevatorPicker: null, interact: null })
    expect(camera.position.distanceTo(stood)).toBeLessThan(0.02)
    expect(camera.quaternion.angleTo(looked)).toBeLessThan(1e-3)
  }

  /** Nothing of the threshold is felt: no fall, no hop, no stop. */
  const smooth = () => {
    let last = body.position.clone()
    const floor = Math.round(last.y / 4) * 4
    return () => {
      expect(body.position.y - floor).toBeGreaterThan(1.05)
      expect(body.position.y - floor).toBeLessThan(1.3)
      expect(Math.abs(body.position.y - last.y)).toBeLessThan(0.03)
      expect(Math.abs(body.position.x)).toBeLessThan(0.01)
      last = body.position.clone()
    }
  }

  test('calls, walks in, chooses, rides with a free view and walks out on the new floor', async () => {
    await call()
    // Longer than the doors would stay open by themselves.
    await frames(200)
    expect(runtime().doorOpen).toBeCloseTo(1)
    await walk('KeyW', () => body.position.z > -0.1, smooth())
    await frames(30)
    expect(hud().interact?.prompt).toBe('Choose floor')
    await key('KeyE')
    expect(hud().elevatorPicker?.currentLevelId).toBe(a.id)
    let [looked, faced] = [camera.quaternion.clone(), heading()]
    await act(async () => hud().requestElevatorTeleport(lift.id, b.id))
    expect(hud().elevatorPicker).toBeNull()

    let [last, seconds, opened, turned] = [body.position.clone(), 0, false, 0]
    await key('KeyA')
    for (; seconds < 6 && hud().pendingElevatorTeleport; seconds += 1 / 60) {
      if (!turned && runtime().phase === 'moving') {
        turned = await turn(200)
        looked = camera.quaternion.clone()
        faced = heading()
      } else await frames(1)
      const { x, y, z } = body.position
      // The body goes up with the cab, on its floor and within its walls, at the walker's own pace.
      expect(y - runtime().carY).toBeGreaterThan(1.1)
      expect(y - runtime().carY).toBeLessThan(1.3)
      expect(Math.hypot(x - last.x, z - last.z)).toBeLessThan(0.03)
      expect(Math.max(Math.abs(x), Math.abs(z))).toBeLessThan(0.92 - 0.25)
      // Only the mouse turns the view. The body's own nod and roll leave its heading alone.
      expect(Math.abs(heading() - faced)).toBeLessThan(1e-6)
      expect(camera.quaternion.angleTo(looked)).toBeLessThan(0.01)
      if (runtime().doorOpen > 0 && runtime().currentLevelId === b.id) opened = true
      if (opened) expect(runtime().carY).toBe(4)
      last = body.position.clone()
    }
    await key('KeyA', 'keyup')
    expect(turned).toBeGreaterThan(0.1)
    expect(turned).toBeLessThan(Math.PI / 2)
    expect(seconds).toBeGreaterThan(2)
    expect(seconds).toBeLessThan(4)
    // Still in the cab: nobody is pushed out of it.
    expect(Math.abs(last.x)).toBeGreaterThan(0.3)
    expect(isInsideElevatorCab(lift, runtime(), camera.position.clone())).toBe(true)
    await frames(200)
    expect(runtime()).toMatchObject({ phase: 'open', doorOpen: 1, currentLevelId: b.id, carY: 4 })
    expect(hud().interact?.prompt).toBe('Choose floor')

    // Back to the middle, round to the doors, and out.
    await turn(-200)
    await walk('KeyD', () => Math.abs(body.position.x) < 0.04)
    await turn((200 * Math.PI) / turned)
    await walk('KeyW', () => body.position.z < -3.2)
    expect(Math.abs(body.position.x)).toBeLessThan(0.2)
    expect(body.position.y).toBeGreaterThan(5)
    expect(body.position.y).toBeLessThan(5.3)
    // Left alone, the doors close.
    await frames(200)
    expect(runtime().doorOpen).toBeCloseTo(0)
  })

  test('steps in, thinks again and walks back out, and nobody drops down the shaft in the doorway', async () => {
    await call()
    const level = smooth()
    for (const z of [-1.3, -1.15, -1.0, -0.85, -0.2]) {
      await walk('KeyW', () => body.position.z > z, level)
      await frames(40, level)
    }
    await key('KeyE')
    expect(hud().elevatorPicker).not.toBeNull()
    await key('Escape')
    expect(hud().elevatorPicker).toBeNull()
    await walk('KeyS', () => body.position.z < -3, level)
    expect(runtime().currentLevelId).toBe(a.id)
    // The menu is out of reach from here, whoever asks.
    await act(async () => hud().requestElevatorTeleport(lift.id, c.id))
    await frames(5)
    expect(hud().pendingElevatorTeleport).toBeNull()
    expect(runtime().currentLevelId).toBe(a.id)
  })

  test('Escape on the way brings cab and walker back to the floor they left', async () => {
    await call()
    await walk('KeyW', () => body.position.z > -0.1)
    await frames(10)
    const stood = body.position.clone()
    await act(async () => hud().requestElevatorTeleport(lift.id, c.id))
    await frames(90)
    expect(body.position.y).toBeGreaterThan(3)
    await key('Escape')
    await frames(90)
    expect(runtime()).toMatchObject({ currentLevelId: a.id, carY: 0, phase: 'open' })
    expect(runtime().transitPrivacy).toBeCloseTo(0)
    expect(body.position.distanceTo(stood)).toBeLessThan(0.1)
    await walk('KeyS', () => body.position.z < -2.5)
  })
})
