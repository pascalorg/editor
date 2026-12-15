// @ts-expect-error — Bun types are not part of the viewer's production declaration build.
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import * as coreSchemas from '@pascal-app/core'
import {
  BuildingNode,
  LevelNode,
  sceneRegistry,
  useInteractive,
  useLiveNodeOverrides,
  useLiveTransforms,
  useScene,
} from '@pascal-app/core'
// biome-ignore lint/style/noRestrictedImports: Integration coverage exercises the public shared handle controller.
import { startPlanHandleDrag } from '@pascal-app/editor'
// biome-ignore lint/style/noRestrictedImports: Integration coverage exercises built-in commit paths through their public package export.
import { builtinPlugin, doorDefinition, windowDefinition } from '@pascal-app/nodes'
import { useFrame, useThree } from '@react-three/fiber'
import { create } from '@react-three/test-renderer'
import { act, createElement } from 'react'
import {
  Box3,
  BoxGeometry,
  Group,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  Vector3,
} from 'three'
import * as buildBudget from '../../lib/daylight/build-budget'
import { notifyRoomMaterialsChanged } from '../../lib/daylight/material-events'
import { RoomProbeCapture } from '../../lib/daylight/room-pmrem'
import * as roomScene from '../../lib/daylight/room-scene'
import { lampFeeds } from '../../lib/daylight/room-scene'
import { daylightRooms } from '../../lib/daylight/rooms'
import { affectedRoomBounds, roomGeometryBusy } from '../../lib/daylight/scene-changes'
import { areViewerFramesHeld, subscribeViewerFrameRequests } from '../../lib/frame-demand'
import * as workers from '../../lib/geometry-workers'
import { scenePendingWork } from '../../lib/perf-pending-work'
import useViewer from '../../store/use-viewer'
import { CeilingSystem } from '../../systems/ceiling/ceiling-system'
import { DoorAnimationSystem } from '../../systems/door/door-animation-system'
import { DoorSystem } from '../../systems/door/door-system'
import {
  invalidateRoomGeometry,
  notifyNodeGeometryRebuilt,
  subscribeNodeGeometryRebuilds,
} from '../../systems/geometry/geometry-rebuild-notifications'
import { GeometrySystem } from '../../systems/geometry/geometry-system'
import { bakedLevelBaseY } from '../../systems/level/level-utils'
import { hasPendingRoofMerges, RoofSystem } from '../../systems/roof/roof-system'
import { pendingAdjacentByLevel } from '../../systems/wall/wall-build-lifecycle'
import { WallSystem } from '../../systems/wall/wall-system'
import { advanceWindowAnimations } from '../../systems/window/window-animation-system'
import { WindowSystem } from '../../systems/window/window-system'
import { pendingFrameWork, pendingSceneBuildCount } from './index'
import {
  areDaylightProbesPending,
  classifySceneNodeChanges,
  prioritizeRoomOrder,
  roomInputsChanged,
  useDaylightRooms,
} from './use-daylight-rooms'

const globals = [
  'requestAnimationFrame',
  'cancelAnimationFrame',
  'IS_REACT_ACT_ENVIRONMENT',
  'scheduler',
] as const
let descriptors: (PropertyDescriptor | undefined)[]
// Frames and tasks are independent clocks; advanceFrames takes one task turn per frame.
// performance.now reads only the task clock, so slice budgets never depend on machine speed.
let rafId = 0
let rafCallbacks = new Map<number, FrameRequestCallback>()
let taskTime = 0
let tasks: { callback: () => void; signal: AbortSignal; due: number }[] = []
let clock: ReturnType<typeof spyOn>
function queuedTasks() {
  return tasks.filter((task) => !task.signal.aborted)
}
function runTask() {
  tasks = queuedTasks()
  const due = Math.min(...tasks.map((task) => task.due))
  if (due <= taskTime + 1) taskTime = Math.max(taskTime, due)
  const index = tasks.findIndex((task) => task.due <= taskTime)
  if (index < 0) return false
  tasks.splice(index, 1)[0]!.callback()
  return true
}
function drainTasks() {
  let count = 0
  while (runTask()) {
    if (++count > 1000) throw new Error('Daylight task loop did not become idle')
  }
}
beforeEach(() => {
  taskTime = 0
  tasks = []
  rafCallbacks = new Map()
  clock = spyOn(performance, 'now').mockImplementation(() => taskTime)
  descriptors = globals.map((key) => Object.getOwnPropertyDescriptor(globalThis, key))
  Object.assign(globalThis, {
    requestAnimationFrame: (callback: FrameRequestCallback) => {
      rafCallbacks.set(++rafId, callback)
      return rafId
    },
    cancelAnimationFrame: (id: number) => rafCallbacks.delete(id),
    IS_REACT_ACT_ENVIRONMENT: true,
    scheduler: {
      postTask(callback: () => void, { signal, delay }: { signal: AbortSignal; delay: number }) {
        tasks.push({ callback, signal, due: taskTime + delay })
        return Promise.resolve()
      },
    },
  })
})
afterEach(() => {
  clock.mockRestore()
  globals.forEach((key, index) => {
    const descriptor = descriptors[index]
    if (descriptor) Object.defineProperty(globalThis, key, descriptor)
    else Reflect.deleteProperty(globalThis, key)
  })
})

type Nodes = Record<string, { type: string; [key: string]: unknown }>

const level = { type: 'level', baseElevation: 0, children: ['wall_a', 'item_a'] }
const wall = { type: 'wall', start: [0, 0], end: [4, 0] }
const item = { type: 'item', position: [1, 0, 1], parentId: 'level_a' }
const base: Nodes = { level_a: level, wall_a: wall, item_a: item }

describe('daylight room rebuild trigger', () => {
  test('furniture moving, or re-parenting under a level, leaves the rooms alone', () => {
    const moved: Nodes = { ...base, item_a: { ...item, position: [2, 0, 1] } }
    expect(roomInputsChanged(moved, base)).toBe(false)
    const restacked: Nodes = {
      ...base,
      level_a: { ...level, children: ['wall_a'] },
      item_a: { ...item, parentId: 'item_b' },
    }
    expect(roomInputsChanged(restacked, base)).toBe(false)
    const placed: Nodes = { ...base, item_b: { type: 'item', position: [0, 0, 0] } }
    expect(roomInputsChanged(placed, base)).toBe(false)
    const labelled = { a: { type: 'separator', metadata: { label: 'new' } } }
    expect(roomInputsChanged(labelled, { a: { type: 'separator' } })).toBe(false)
    const painted = { ...base, wall_a: { ...wall, slots: { a: '#f00' } } }
    expect(roomInputsChanged(painted, base)).toBe(false)
  })

  test('walls, levels and other structure rebuild them', () => {
    expect(roomInputsChanged({ ...base, wall_a: { ...wall, end: [5, 0] } }, base)).toBe(true)
    expect(roomInputsChanged({ ...base, level_a: { ...level, baseElevation: 3 } }, base)).toBe(true)
    const { wall_a: _removed, ...withoutWall } = base
    expect(roomInputsChanged(withoutWall, base)).toBe(true)
    expect(roomInputsChanged({ ...base, door_a: { type: 'door' } }, base)).toBe(true)
    const unbounded = { ...base, wall_a: { ...wall, metadata: { roomBoundary: false } } }
    expect(roomInputsChanged(unbounded, base)).toBe(true)
    const lit = { ...base, item_a: { ...item, light: { color: '#fff', intensity: 1 } } }
    const red = { ...lit, item_a: { ...lit.item_a, light: { color: '#f00', intensity: 1 } } }
    expect(roomInputsChanged(red, lit, new Set(['item_a']))).toBe(true)
  })

  test('classifySceneNodeChanges separates exterior no-op edits, furniture edits, and structural edits', () => {
    expect(classifySceneNodeChanges({ ...base, rock_0: { type: 'rock' } }, base).kind).toBe('none')
    expect(classifySceneNodeChanges({ ...base, tree_0: { type: 'tree' } }, base).kind).toBe('none')
    expect(
      classifySceneNodeChanges({ ...base, item_a: { ...item, position: [2, 0, 1] } }, base),
    ).toEqual({ kind: 'furniture', changedIds: ['item_a'] })
    expect(classifySceneNodeChanges({ ...base, wall_a: { ...wall, end: [5, 0] } }, base).kind).toBe(
      'structural',
    )
  })

  test('prioritizeRoomOrder places camera room first, portal neighbors second, and far rooms by distance', () => {
    const rooms = [
      { centroid: new Vector3(30, 0, 0), portals: [] },
      { centroid: new Vector3(12, 0, 0), portals: [] },
      { centroid: new Vector3(0, 0, 0), portals: [{ kind: 1, neighbor: 3 }] },
      { centroid: new Vector3(20, 0, 0), portals: [{ kind: 1, neighbor: 2 }] },
    ]
    const order = prioritizeRoomOrder(rooms, new Vector3(0, 1.6, 0), 2)
    expect(order).toEqual([2, 3, 1, 0])
  })
})

/** Two furnished storeys under a translated, rotated building, with a window on each. */
function roomFixture(path: 'live' | 'baked', levelCount = 2) {
  const root = new Group()
  const building = new Group()
  building.position.set(6, 1.5, -4)
  building.rotation.y = 0.35
  building.userData = { kind: 'building', pascalId: 'building_rooms' }
  root.add(building)
  const buildingNode = BuildingNode.parse({ id: 'building_rooms', position: [6, 1.5, -4] })
  const nodes: Record<string, unknown> = { [buildingNode.id]: buildingNode }
  const objects = new Map<string, Group | Mesh>()
  const material = new MeshBasicMaterial()
  const levels: Group[] = []
  const lamps: Group[] = []
  const add = (id: string, type: string, object: Group | Mesh, parent: Group, extra = {}) => {
    object.userData = { ...object.userData, kind: type, pascalId: id, ...extra }
    parent.add(object)
    objects.set(id, object)
    nodes[id] ??= { id, type, parentId: parent.userData.pascalId, ...extra }
    return object
  }
  const box = (w: number, h: number, d: number, x: number, y: number, z: number) => {
    const mesh = new Mesh(new BoxGeometry(w, h, d), material)
    mesh.position.set(x, y, z)
    return mesh
  }
  for (let i = 0; i < levelCount; i++) {
    const id = `level_rooms_${i}`
    const level = new Group()
    level.position.y = i * 3.3
    if (path === 'baked') bakedLevelBaseY(level)
    nodes[id] = LevelNode.parse({ id, parentId: buildingNode.id, level: i, height: 3.3 })
    add(id, 'level', level, building)
    levels.push(level)
    add(`zone_rooms_${i}`, 'zone', new Group(), level, {
      polygon: [
        [0, 0],
        [4, 0],
        [4, 4],
        [0, 4],
      ],
    })
    add(`ceiling_rooms_${i}`, 'ceiling', box(4.2, 0.2, 4.2, 2, 2.8, 2), level)
    const wall = add(`wall_rooms_${i}`, 'wall', new Group(), level)
    wall.add(
      box(4.2, 2.7, 0.1, 2, 1.35, -0.05),
      box(1.55, 2.7, 0.1, 0.675, 1.35, 4.05),
      box(1.55, 2.7, 0.1, 3.325, 1.35, 4.05),
      box(1.1, 0.6, 0.1, 2, 2.4, 4.05),
      box(0.1, 2.7, 4, 4.05, 1.35, 2),
      box(0.1, 0.9, 4, -0.05, 0.45, 2),
      box(0.1, 0.6, 4, -0.05, 2.4, 2),
      box(0.1, 1.2, 1.5, -0.05, 1.5, 0.75),
      box(0.1, 1.2, 1.5, -0.05, 1.5, 3.25),
    )
    const window = add(`window_rooms_${i}`, 'window', new Group(), level)
    window.position.set(-0.05, 1.5, 2)
    const glass = box(0.02, 1.2, 1, 0, 0, 0)
    glass.userData.slotId = 'glass'
    window.add(glass)
    const door = add(`door_rooms_${i}`, 'door', new Group(), level, { swingAngle: 0 })
    door.position.set(2, 1.05, 4.05)
    door.add(box(0.9, 2.1, 0.15, 0, 0, 0))
    const lamp = add(`item_rooms_${i}`, 'item', new Group(), level)
    lamp.position.set(2, 2.2, 2)
    lamps.push(lamp)
  }
  if (path === 'live') {
    useScene.setState({ nodes, dirtyNodes: new Set() } as never)
    for (const [id, object] of objects) {
      sceneRegistry.nodes.set(id, object)
      const type = object.userData.kind as string
      sceneRegistry.byType[type]!.add(id)
    }
    // Live useRegistry does not stamp baked identity metadata on any descendant.
    root.traverse((object) => {
      delete object.userData.pascalId
      delete object.userData.kind
    })
  } else useScene.setState({ nodes: {}, dirtyNodes: new Set() })
  const feed = {
    lights: () =>
      lamps.map((object, index) => ({
        key: `lamp_${index}`,
        object,
        color: '#ffe6c4',
        distance: 6,
        getWorldPosition: (out: Vector3) => {
          object.getWorldPosition(out)
          return true
        },
      })),
    intensity: () => 1,
  }
  lampFeeds.add(feed)
  root.updateWorldMatrix(true, true)
  return { root, levels, lamps, feed, objects }
}

let testThree: ReturnType<typeof useThree>
function Rooms() {
  testThree = useThree()
  useDaylightRooms()
  return null
}

async function mountedRooms(
  path: 'live' | 'baked',
  mode: 'stacked' | 'exploded' | 'solo' | 'manual',
  makeFixture = () => roomFixture(path),
) {
  const previousScene = useScene.getState()
  const previousViewer = useViewer.getState()
  const previousInteractive = useInteractive.getState()
  const previousObjects = new Map(sceneRegistry.nodes)
  const previousTypes = Object.fromEntries(
    Object.entries(sceneRegistry.byType).map(([kind, ids]) => [kind, new Set(ids)]),
  )
  sceneRegistry.clear()
  // Geometry fixtures need no asynchronous texture fetches after their teardown.
  useViewer.setState({ levelMode: mode, geometryRevision: 0, textures: false })
  useInteractive.setState({ lampDefault: true })
  const fixture = makeFixture()
  const positions = fixture.levels.map((level) => level.position.y)
  // The host has placed the levels before the first daylight frame.
  if (mode !== 'stacked') fixture.levels[1]!.position.y += 12
  const presentation = spyOn(daylightRooms, 'setLevelPresentation')
  const originalPrepare = daylightRooms.prepare.bind(daylightRooms)
  const inputs: unknown[] = []
  const outputs: unknown[] = []
  const snapshots: any[] = []
  const jobs: ReturnType<typeof daylightRooms.prepare>[] = []
  const build = spyOn(daylightRooms, 'prepare').mockImplementation((input, options) => {
    const job = originalPrepare(input, options)
    jobs.push(job)
    inputs.push({
      levels: input.levels,
      zones: input.zones,
      bounds: input.bounds.clone(),
      covers: input.covers.map(({ object }) => new Box3().setFromObject(object)),
      walls: input.walls.map(({ object }) => new Box3().setFromObject(object)),
      openings: input.openings.map(({ object }) => new Box3().setFromObject(object)),
      lamps: input.lamps.map((lamp) => ({ ...lamp, position: lamp.position.clone() })),
    })
    const commit = job.commit
    job.commit = () => {
      const affected = commit()
      snapshots.push((daylightRooms as any).builtInput)
      outputs.push({
        levels: daylightRooms.levels,
        rooms: daylightRooms.rooms,
        portals: daylightRooms.portals,
        openings: daylightRooms.openings,
      })
      return affected
    }
    return job
  })
  const renderer = await create(
    createElement('primitive', { object: fixture.root }, createElement(Rooms)),
  )
  const rawFrames = renderer.advanceFrames.bind(renderer)
  // Like a browser, drain the current rAF batch in registration order; callbacks it
  // schedules belong to the next frame. Deferred markDirty uses this same queue.
  const renderFrames = async (count: number, delta: number, beforeBatch?: () => void) => {
    for (let i = 0; i < count; i++) {
      let rendered: Promise<void> | undefined
      requestAnimationFrame(() => {
        rendered = rawFrames(1, delta)
      })
      beforeBatch?.()
      for (const [id, callback] of [...rafCallbacks]) {
        if (rafCallbacks.delete(id)) callback(taskTime)
      }
      await rendered
    }
  }
  renderer.advanceFrames = async (count, delta) => {
    for (let frame = 0; frame < count; frame++) {
      const dt = Array.isArray(delta) ? (delta[frame] ?? 0.016) : (delta ?? 0.016)
      await renderFrames(1, dt)
      taskTime += dt * 1000
      runTask()
    }
  }
  return {
    ...fixture,
    renderFrames,
    three: testThree!,
    renderer,
    inputs,
    outputs,
    snapshots,
    jobs,
    build,
    positions,
    presentation,
    async close() {
      await renderer.unmount()
      build.mockRestore()
      presentation.mockRestore()
      lampFeeds.delete(fixture.feed)
      for (const object of fixture.root.children)
        object.traverse((child) => {
          if (child instanceof Mesh) {
            child.geometry.dispose()
            ;(child.material as MeshBasicMaterial).dispose()
          }
        })
      sceneRegistry.clear()
      for (const [id, object] of previousObjects) sceneRegistry.nodes.set(id, object)
      for (const [kind, ids] of Object.entries(previousTypes))
        for (const id of ids) sceneRegistry.byType[kind]!.add(id)
      useScene.setState(previousScene, true)
      useViewer.setState(previousViewer, true)
      useInteractive.setState(previousInteractive, true)
    },
  }
}

for (const path of ['live', 'baked'] as const) {
  test.each(['exploded', 'solo', 'manual'] as const)(
    `${path}: opening %s builds the same rooms, portals and lamps as opening stacked`,
    async (mode) => {
      const stacked = await mountedRooms(path, 'stacked')
      let inputs: unknown[], outputs: unknown[]
      try {
        await stacked.renderer.advanceFrames(1, 0.1)
        expect(stacked.inputs).toHaveLength(0)
        await stacked.renderer.advanceFrames(10, 0.1)
        expect(stacked.inputs).toHaveLength(1)
        expect(daylightRooms.rooms.map((room) => room.enclosed)).toEqual([true, true])
        expect(daylightRooms.portals.filter((portal) => portal.kind === 0)).toHaveLength(2)
        expect(daylightRooms.rooms.map((room) => room.lamps[0]?.itemId)).toEqual([
          'lamp_0',
          'lamp_1',
        ])
        inputs = stacked.inputs
        outputs = stacked.outputs
      } finally {
        await stacked.close()
      }
      const exploded = await mountedRooms(path, mode)
      try {
        await exploded.renderer.advanceFrames(1, 0.1)
        expect(exploded.inputs).toHaveLength(0)
        await exploded.renderer.advanceFrames(10, 0.1)
        expect(exploded.inputs).toHaveLength(1)
        expect(exploded.inputs).toEqual(inputs!)
        expect(exploded.outputs).toEqual(outputs!)
        expect(exploded.levels[1]!.position.y).toBe(exploded.positions[1]! + 12)
        // The map's live floor heights follow the restored presentation in the very same frame.
        expect(exploded.presentation.mock.calls.at(-1)?.[0]).toEqual([0, 12])
        // Revisions and unrelated children do not change daylight inputs.
        for (let revision = 1; revision <= 3; revision++) {
          useViewer.setState({ geometryRevision: revision })
          if (path === 'baked') exploded.root.add(new Group())
        }
        await exploded.renderer.advanceFrames(30, 0.1)
        expect(exploded.inputs).toHaveLength(1)
      } finally {
        await exploded.close()
      }
    },
  )
}

for (const path of ['live', 'baked'] as const) {
  test(`${path}: full section cuts keep rooms enclosed, window portals and lamps without rebuilding`, async () => {
    const scene = await mountedRooms(path, 'stacked')
    try {
      await scene.renderer.advanceFrames(10, 0.1)
      const rooms = daylightRooms.rooms
      const openings = daylightRooms.openings
      const portals = daylightRooms.portals
      const buildCount = scene.inputs.length
      useViewer.getState().setSectionShadows('full')
      useViewer.getState().setSectionEnabled(true)
      for (const axis of ['x', 'y', 'z'] as const) {
        useViewer.getState().setSectionAxis(axis)
        useViewer.getState().setSectionPosition(2)
        await scene.renderer.advanceFrames(10, 0.1)
        expect(scene.inputs).toHaveLength(buildCount)
        expect(daylightRooms.rooms).toBe(rooms)
        expect(daylightRooms.openings).toBe(openings)
        expect(daylightRooms.portals).toBe(portals)
        expect(rooms.map((room) => room.enclosed)).toEqual([true, true])
        expect(rooms.map((room) => room.lamps[0]?.itemId)).toEqual(['lamp_0', 'lamp_1'])
      }
    } finally {
      await scene.close()
    }
  })
}

function transforms(root: Group) {
  const result: unknown[] = []
  root.traverse((object) => {
    result.push({
      position: object.position.toArray(),
      quaternion: object.quaternion.toArray(),
      scale: object.scale.toArray(),
      matrix: object.matrix.toArray(),
      world: object.matrixWorld.toArray(),
    })
  })
  return result
}

for (const path of ['live', 'baked'] as const) {
  test.each(['exploded', 'solo', 'manual', 'stacked'] as const)(
    `${path}: presentation motion and unrelated revisions preserve the committed lighting in %s`,
    async (mode) => {
      const scene = await mountedRooms(path, 'stacked')
      try {
        await scene.renderer.advanceFrames(10, 0.1)
        const input = scene.inputs[0]
        const output = scene.outputs[0]
        useViewer.setState({ levelMode: mode, geometryRevision: 1 })
        if (path === 'baked') scene.root.add(new Group())
        for (let frame = 0; frame < 20; frame++) {
          scene.levels[1]!.position.y += 0.4
          await scene.renderer.advanceFrames(1, 0.1)
          expect(scene.inputs).toHaveLength(1)
        }
        scene.root.updateWorldMatrix(true, true)
        const before = transforms(scene.root)
        await scene.renderer.advanceFrames(1, 0.1)
        expect(scene.inputs[0]).toEqual(input)
        expect(scene.outputs[0]).toEqual(output)
        // Both descendant and ancestor matrices are restored when the frame callback returns.
        expect(transforms(scene.root)).toEqual(before)
        await scene.renderer.advanceFrames(30, 0.1)
        expect(scene.inputs).toHaveLength(1)
      } finally {
        await scene.close()
      }
    },
  )
}

function patchNode(id: string, patch: Record<string, unknown>) {
  const nodes = useScene.getState().nodes
  useScene.setState({ nodes: { ...nodes, [id]: { ...nodes[id as never], ...patch } } } as never)
}

test('lamp switches update directly, lamp placement and photometry invalidate, late emitter paint resyncs', async () => {
  const scene = await mountedRooms('live', 'stacked')
  try {
    let on = true
    scene.feed.intensity = () => (on ? 1 : 0)
    const lamp = scene.objects.get('item_rooms_0')!
    const bulb = new Mesh(new BoxGeometry(), new MeshStandardMaterial({ emissive: '#fff' }))
    lamp.add(bulb)
    await scene.renderer.advanceFrames(15, 0.016)
    const before = scene.build.mock.calls.length
    on = false
    await scene.renderer.advanceFrames(3, 0.016)
    expect(daylightRooms.rooms[0]!.lamps[0]!.on).toBe(false)
    // React producers assign after the store event; 5000 notices request one refresh.
    const requests: string[] = []
    const stop = subscribeViewerFrameRequests((reason) => requests.push(reason))
    const replacement = new MeshStandardMaterial({ emissive: '#ff9900' })
    bulb.material = replacement
    for (let i = 0; i < 5000; i++) notifyRoomMaterialsChanged(lamp)
    stop()
    expect(requests.filter((reason) => reason === 'daylight-materials')).toHaveLength(1)
    await scene.renderer.advanceFrames(1, 0.016)
    expect(bulb.material).not.toBe(replacement)
    expect(bulb.material.userData.daylightLampMaterial).toBe(true)
    expect(scene.build.mock.calls.length).toBe(before)
    patchNode('item_rooms_0', { position: [3, 2, 2] })
    await scene.renderer.advanceFrames(3, 0.016)
    expect(scene.build.mock.calls.length).toBe(before + 1)
    patchNode('item_rooms_0', { light: { intensity: 12 } })
    await scene.renderer.advanceFrames(3, 0.016)
    expect(scene.build.mock.calls.length).toBe(before + 2)
  } finally {
    await scene.close()
  }
})

test('prepare failure logs once, releases frames and retries only after a relevant edit', async () => {
  const scene = await mountedRooms('live', 'stacked')
  const error = spyOn(console, 'error').mockImplementation(() => {})
  try {
    await scene.renderer.advanceFrames(10, 0.016)
    const rooms = daylightRooms.rooms
    scene.build.mockImplementationOnce(() => {
      throw new Error('broken producer')
    })
    patchNode('wall_rooms_0', { height: 4 })
    await scene.renderer.advanceFrames(15, 0.016)
    expect(error).toHaveBeenCalledTimes(1)
    expect(daylightRooms.rooms).toBe(rooms)
    expect(areViewerFramesHeld()).toBe(false)
    patchNode('wall_rooms_0', { height: 5 })
    await scene.renderer.advanceFrames(10, 0.016)
    expect(scene.outputs).toHaveLength(2)
  } finally {
    error.mockRestore()
    await scene.close()
  }
})

test.each(['overrides', 'transforms'] as const)(
  'live structural %s previews defer builds without holding frames; clearing them rebuilds',
  async (kind) => {
    const scene = await mountedRooms('live', 'stacked')
    const store = kind === 'overrides' ? useLiveNodeOverrides : useLiveTransforms
    const old = store.getState()
    const preview = kind === 'overrides' ? { height: 4 } : { position: [1, 0, 0] }
    try {
      await scene.renderer.advanceFrames(10, 0.016)
      store.setState({ [kind]: new Map([['wall_rooms_0', preview]]) } as never)
      expect(areViewerFramesHeld()).toBe(false)
      await scene.renderer.advanceFrames(5, 0.016)
      expect(scene.inputs).toHaveLength(1)
      store.setState({ [kind]: new Map() } as never)
      useScene.setState({ dirtyNodes: new Set() })
      await scene.renderer.advanceFrames(5, 0.016)
      expect(scene.outputs).toHaveLength(2)
    } finally {
      store.setState(old as never, true)
      await scene.close()
    }
  },
)

test('live to baked opens doors fully only when the replacement commits', async () => {
  const scene = await mountedRooms('live', 'stacked')
  const doorGains = () => daylightRooms.portals.filter((p) => p.doorId).map((p) => p.gain)
  try {
    await scene.renderer.advanceFrames(20, 0.016)
    const live = doorGains()
    expect(live.length).toBeGreaterThan(0)
    expect(live.every((gain) => gain < 1)).toBe(true)
    for (const [id, object] of scene.objects) {
      object.userData.kind = useScene.getState().nodes[id as never]?.type
      object.userData.pascalId = id
    }
    sceneRegistry.clear()
    useScene.setState({ nodes: {}, dirtyNodes: new Set() })
    // Force collection to spend the first task so the replacement remains in flight.
    const collect = roomScene.bakedRoomScene
    const work = spyOn(roomScene, 'bakedRoomScene').mockImplementation((...args) => {
      taskTime += 50
      return collect(...args)
    })
    try {
      await scene.renderFrames(2, 0.016)
      runTask()
    } finally {
      work.mockRestore()
    }
    const advance = spyOn(scene.jobs.at(-1)!, 'advance').mockReturnValue(false)
    try {
      await scene.renderer.advanceFrames(3, 0.016)
      expect(doorGains()).toEqual(live)
    } finally {
      advance.mockRestore()
    }
    await scene.renderer.advanceFrames(20, 0.016)
    expect(doorGains()).toEqual(live.map(() => 1))
  } finally {
    await scene.close()
  }
})

/** A 136 m² room beside a second house, using the actual opening/wall producers. */
function editRoomFixture() {
  const root = new Group()
  const objects = new Map<string, Group | Mesh>()
  const nodes: Record<string, coreSchemas.AnyNode> = {}
  const material = new MeshBasicMaterial()
  const add = (node: coreSchemas.AnyNode, object: Group | Mesh, parent: Group | Mesh) => {
    nodes[node.id] = node
    objects.set(node.id, object)
    sceneRegistry.nodes.set(node.id, object)
    sceneRegistry.byType[node.type]!.add(node.id)
    parent.add(object)
    return object
  }
  for (let house = 0; house < 2; house++) {
    const building = coreSchemas.BuildingNode.parse({
      id: `building_edit_${house}`,
      position: [house * 20, 0, 0],
    })
    const group = add(building, new Group(), root)
    group.position.x = house * 20
    const level = coreSchemas.LevelNode.parse({
      id: `level_edit_${house}`,
      parentId: building.id,
      height: 3,
    })
    const floor = add(level, new Group(), group) as Group
    const polygon: [number, number][] = [
      [0, 0],
      [8.5, 0],
      [8.5, 16],
      [0, 16],
    ]
    const zone = coreSchemas.ZoneNode.parse({
      id: `zone_edit_${house}`,
      name: 'Room',
      parentId: level.id,
      polygon,
    })
    add(zone, new Group(), floor)
    const ceiling = coreSchemas.CeilingNode.parse({
      id: `ceiling_edit_${house}`,
      parentId: level.id,
      polygon,
      height: 3,
    })
    const cover = add(ceiling, new Mesh(new BoxGeometry(8.7, 0.2, 16.2), material), floor)
    cover.position.set(4.25, 3.1, 8)
    for (let side = 0; side < 4; side++) {
      const wall = coreSchemas.WallNode.parse({
        id: `wall_edit_${house}_${side}`,
        parentId: level.id,
        start: polygon[side],
        end: polygon[(side + 1) % 4],
        height: 3,
      })
      const wallMesh = add(wall, new Mesh(new BoxGeometry(), material), floor)
      const opening =
        side === 0
          ? coreSchemas.WindowNode.parse({
              id: `window_edit_${house}`,
              parentId: wall.id,
              wallId: wall.id,
              position: [3, 1.5, 0],
              width: 1.2,
              height: 1.2,
              rollerShutter: 'box',
            })
          : side === 2
            ? coreSchemas.DoorNode.parse({
                id: `door_edit_${house}`,
                parentId: wall.id,
                wallId: wall.id,
                position: [3, 1.05, 0],
              })
            : null
      if (opening) {
        wall.children.push(opening.id)
        add(opening, new Mesh(new BoxGeometry(), material), wallMesh)
      }
      level.children.push(wall.id)
    }
    level.children.push(zone.id, ceiling.id)
    building.children.push(level.id)
  }
  useScene.setState({
    nodes,
    rootNodeIds: ['building_edit_0', 'building_edit_1'],
    dirtyNodes: new Set(),
  } as never)
  for (const node of Object.values(nodes))
    if (['wall', 'window', 'door'].includes(node.type)) useScene.getState().markDirty(node.id)
  root.updateWorldMatrix(true, true)
  const feed = { lights: () => [], intensity: () => 1 }
  return { root, objects, levels: [], lamps: [], feed }
}

async function mountedHouse(systems: unknown[]) {
  const restoreRegistry = coreSchemas.nodeRegistry._snapshot()
  for (const definition of builtinPlugin.nodes!)
    if (!coreSchemas.nodeRegistry.has(definition.kind))
      coreSchemas.nodeRegistry._register(definition)
  const scene = await mountedRooms('live', 'stacked', editRoomFixture)
  await scene.renderer.update(
    createElement(
      'primitive',
      { object: scene.root },
      createElement(Rooms),
      ...systems.map((system) => createElement(system as () => null)),
    ),
  )
  return {
    ...scene,
    async close() {
      await scene.close()
      restoreRegistry()
    },
  }
}

function addTestSlab(scene: Awaited<ReturnType<typeof mountedHouse>>) {
  const slab = coreSchemas.SlabNode.parse({
    id: 'slab_order',
    parentId: 'level_edit_0',
    elevation: 3.4,
    polygon: [
      [0, 0],
      [8.5, 0],
      [8.5, 16],
      [0, 16],
    ],
  })
  const object = new Group()
  scene.objects.get('level_edit_0')!.add(object)
  scene.objects.set(slab.id, object)
  sceneRegistry.nodes.set(slab.id, object)
  sceneRegistry.byType.slab!.add(slab.id)
  const nodes = useScene.getState().nodes
  useScene.setState({ nodes: { ...nodes, [slab.id]: slab } } as never)
  useScene.getState().markDirty(slab.id)
  return slab.id
}

const shutter = { field: 'rollerShutterOpen', from: 0, to: 1, startedAt: null, durationMs: 3000 }
test.each([
  { edit: 'window', animation: 'idle' },
  { edit: 'window', animation: 'door swing' },
  { edit: 'window', animation: 'window roller' },
  { edit: 'window', animation: 'edited window roller' },
  { edit: 'door', animation: 'idle' },
  { edit: 'wall', animation: 'idle' },
] as const)(
  '$edit edit during $animation commits daylight once in a house-sized scene',
  async ({ edit, animation }) => {
    const scene = await mountedHouse([WindowSystem, DoorAnimationSystem, DoorSystem, WallSystem])
    let frameTime = 0
    const animationClock = spyOn(scene.three.clock, 'getElapsedTime').mockImplementation(
      () => frameTime / 1000,
    )
    const rolling = animation.endsWith('roller')
    const tick = async () => {
      frameTime += 16
      if (rolling) advanceWindowAnimations(frameTime)
      await scene.renderer.advanceFrames(1, 0.016)
    }
    try {
      for (let i = 0; i < 60 && scene.outputs.length === 0; i++) await tick()
      expect(scene.outputs).toHaveLength(1)
      const interactive = useInteractive.getState()
      if (animation === 'door swing')
        interactive.startDoorAnimation('door_edit_1', {
          ...shutter,
          field: 'swingAngle',
          persist: false,
        })
      if (rolling)
        interactive.startWindowAnimation(
          animation === 'edited window roller' ? 'window_edit_0' : 'window_edit_1',
          { ...shutter, persist: false } as never,
        )
      const nodes = useScene.getState().nodes
      const modifiers = { altKey: false, shiftKey: false, ctrlKey: false, metaKey: false }
      if (edit === 'window' || edit === 'door') {
        const definition = edit === 'window' ? windowDefinition : doorDefinition
        const node = nodes[`${edit}_edit_0`] as coreSchemas.WindowNode | coreSchemas.DoorNode
        useViewer.setState({
          selection: { ...useViewer.getState().selection, selectedIds: [node.id] },
        })
        const handles =
          typeof definition.handles === 'function'
            ? definition.handles(node as never)
            : (definition.handles ?? [])
        const widthHandle = handles.find(
          (handle) => handle.kind === 'extent' && handle.axis === 'x' && handle.anchor === 'min',
        )!
        const session = startPlanHandleDrag({
          descriptor: widthHandle as coreSchemas.CanonicalHandleDescriptor,
          nodeId: node.id,
          levelId: nodes[node.parentId!]!.parentId,
          planPoint: edit === 'window' ? [3.6, 0] : [5.5, 16],
          modifiers,
        })!
        await act(async () => {
          session.preview({ planPoint: edit === 'window' ? [4.6, 0] : [4.5, 16], modifiers })
        })
        await tick()
        await act(async () => {
          session.commit!()
        })
        expect((useScene.getState().nodes[node.id] as coreSchemas.WindowNode).width).toBeCloseTo(
          node.width + 1,
        )
      } else {
        await act(async () => {
          useScene.getState().updateNode('wall_edit_0_0', { height: 3.1 })
        })
      }
      let committedFrame = -1
      for (let frame = 0; frame < 60 && committedFrame < 0; frame++) {
        await tick()
        // The previous result stays live, and frames are never held, until the atomic commit.
        if (scene.outputs.length < 2) expect(areViewerFramesHeld()).toBe(false)
        else committedFrame = frame
      }
      expect(committedFrame).toBeGreaterThanOrEqual(0)
      expect(committedFrame).toBeLessThan(30)
      for (let i = 0; i < 190; i++) await tick()
      expect(scene.inputs).toHaveLength(2)
      expect(scene.outputs).toHaveLength(2)
      expect(areViewerFramesHeld()).toBe(false)
    } finally {
      animationClock.mockRestore()
      await scene.close()
    }
  },
)

test.each([
  { fps: 0, interacting: false, levels: 2 },
  { fps: 2, interacting: false, levels: 2 },
  { fps: 0, interacting: true, levels: 2 },
  { fps: 0, interacting: false, levels: 65 },
])(
  'task-driven $levels-room build at $fps fps (interacting: $interacting) stages atomically, requests a frame and sleeps',
  async ({ fps, interacting, levels }) => {
    const scene = await mountedRooms('live', 'stacked', () => roomFixture('live', levels))
    const requests: string[] = []
    const stop = subscribeViewerFrameRequests((reason) => requests.push(reason))
    useViewer.setState({ inputDragging: interacting })
    const budget = interacting ? 3 : levels > 64 ? 8 : 48
    const sizing = spyOn(buildBudget, 'firstRoomBuildBudget')
    // Forty milliseconds fits one committed task; active input still yields every 3 ms.
    const prototype = Object.getPrototypeOf(daylightRooms)
    const original = prototype.buildSteps
    const work = spyOn(prototype, 'buildSteps').mockImplementation(function* (
      this: unknown,
      ...args: unknown[]
    ) {
      for (let i = 0; i < 40; i++) {
        taskTime += 1
        yield
      }
      yield* original.apply(this, args)
    })
    try {
      drainTasks()
      expect(scene.inputs).toHaveLength(0)
      await scene.renderFrames(2, 0.016)
      const start = taskTime
      const previousRooms = daylightRooms.rooms
      const readiness = pendingSceneBuildCount()
      const frames = pendingFrameWork()
      runTask()
      const slices = [taskTime - start - 1]
      expect(scene.inputs).toHaveLength(1)
      expect(sizing).toHaveBeenCalledTimes(interacting ? 0 : 1)
      expect(scenePendingWork.size).toBe(0)
      expect(pendingSceneBuildCount()).toBe(readiness)
      expect(pendingFrameWork()).toBe(frames)
      const job = scene.jobs[0]!
      const advance = spyOn(job, 'advance')
      const commit = spyOn(job, 'commit')
      while (queuedTasks().length) {
        taskTime = Math.max(taskTime, queuedTasks()[0]!.due)
        const start = taskTime
        expect(runTask()).toBe(true)
        slices.push(taskTime - start)
        // Every turn yields back to input/frames, and leaves the old result visible.
        expect(commit).not.toHaveBeenCalled()
        expect(daylightRooms.rooms).toBe(previousRooms)
        taskTime += 1 // event-loop overhead
      }
      if (budget === 48) expect(slices).toHaveLength(1)
      else {
        expect(slices.length).toBeGreaterThanOrEqual(Math.ceil(40 / budget))
        expect(slices.length).toBeLessThanOrEqual(Math.ceil(40 / budget) + 1)
      }
      expect(Math.max(...slices)).toBeLessThanOrEqual(budget)
      expect(taskTime).toBeLessThan(100)
      expect(requests).toContain('daylight-commit')
      expect(areViewerFramesHeld()).toBe(false)
      if (fps) taskTime = 1000 / fps
      // The first available frame publishes; no extra frame is needed per build slice.
      await scene.renderFrames(1, fps ? 1 / fps : 0.016)
      expect(commit).toHaveBeenCalledTimes(1)
      expect(daylightRooms.rooms).not.toBe(previousRooms)
      const calls = advance.mock.calls.length
      await scene.renderFrames(20, 0.5)
      expect(queuedTasks()).toHaveLength(0)
      expect(advance.mock.calls).toHaveLength(calls)
    } finally {
      work.mockRestore()
      sizing.mockRestore()
      stop()
      await scene.close()
    }
  },
)

test.each(['live', 'baked'] as const)(
  '%s scene collection and level poses consume the first task budget',
  async (path) => {
    const scene = await mountedRooms(path, 'exploded')
    const displayed = scene.levels.map((level) => level.position.y)
    const method = path === 'live' ? 'liveRoomScene' : 'bakedRoomScene'
    const collect = path === 'live' ? roomScene.liveRoomScene : roomScene.bakedRoomScene
    const collection = spyOn(roomScene, method).mockImplementation((...args: any[]) => {
      taskTime += 20
      return (collect as (...args: any[]) => any)(...args)
    })
    const rest = roomScene.restRoomLevels
    const poses = spyOn(roomScene, 'restRoomLevels').mockImplementation((...args) => {
      taskTime += 5
      const restore = rest(...args)
      return () => {
        taskTime += 5
        restore()
      }
    })
    const prototype = Object.getPrototypeOf(daylightRooms)
    const original = prototype.buildSteps
    const work = spyOn(prototype, 'buildSteps').mockImplementation(function* (
      this: unknown,
      ...args: unknown[]
    ) {
      for (let i = 0; i < 40; i++) {
        taskTime++
        yield
      }
      yield* original.apply(this, args)
    })
    try {
      await scene.renderFrames(2, 0.016)
      const previous = daylightRooms.rooms
      const start = taskTime
      runTask()
      expect(taskTime - start - 1).toBeLessThanOrEqual(48)
      expect(poses).toHaveBeenCalledTimes(1)
      expect(collection).toHaveBeenCalledTimes(1)
      expect(queuedTasks()).toHaveLength(1)
      expect(daylightRooms.rooms).toBe(previous)
      expect(scene.levels.map((level) => level.position.y)).toEqual(displayed)
    } finally {
      collection.mockRestore()
      poses.mockRestore()
      work.mockRestore()
      await scene.close()
    }
  },
)

test('edits cancel a running or staged build, and unmount cancels the queued continuation', async () => {
  const scene = await mountedRooms('live', 'stacked')
  let closed = false
  const prototype = Object.getPrototypeOf(daylightRooms)
  const original = prototype.buildSteps
  let slow = true
  const work = spyOn(prototype, 'buildSteps').mockImplementation(function* (
    this: unknown,
    ...args: unknown[]
  ) {
    if (slow)
      for (let i = 0; i < 60; i++) {
        taskTime += 1
        yield
      }
    yield* original.apply(this, args)
  })
  try {
    await scene.renderFrames(2, 0.016)
    runTask()
    const running = scene.jobs[0]!
    const advance = spyOn(running, 'advance').mockReturnValue(false)
    const cancel = spyOn(running, 'cancel')
    runTask()
    slow = false
    patchNode('window_rooms_0', { width: 4 })
    expect(cancel).toHaveBeenCalledTimes(1)
    drainTasks()
    expect(advance).toHaveBeenCalledTimes(1)
    await scene.renderFrames(1, 0.016)
    drainTasks()
    expect(scene.jobs).toHaveLength(2)
    const staged = scene.jobs[1]!
    expect(queuedTasks()).toHaveLength(0)
    const stagedCommit = spyOn(staged, 'commit')
    patchNode('window_rooms_0', { width: 5 })
    await scene.renderFrames(1, 0.5)
    expect(stagedCommit).not.toHaveBeenCalled()
    expect(scene.outputs).toHaveLength(0)
    drainTasks()
    await scene.renderFrames(1, 0.5)
    expect(scene.outputs).toHaveLength(1)
    slow = true
    patchNode('window_rooms_0', { width: 6 })
    await scene.renderFrames(2, 0.016)
    runTask()
    expect(queuedTasks()).toHaveLength(1)
    const next = scene.jobs.at(-1)!
    const nextCancel = spyOn(next, 'cancel')
    const nextAdvance = spyOn(next, 'advance')
    await scene.close()
    closed = true
    expect(nextCancel).toHaveBeenCalledTimes(1)
    expect(queuedTasks()).toHaveLength(0)
    drainTasks()
    expect(nextAdvance).not.toHaveBeenCalled()
    expect(areViewerFramesHeld()).toBe(false)
  } finally {
    work.mockRestore()
    if (!closed) await scene.close()
  }
})

function copiedWallTop(scene: { snapshots: any[] }, source: Group | Mesh) {
  const copy = scene.snapshots
    .at(-1)
    .walls.find(({ object }: any) => object.userData.roomSourceId === source.uuid)
  return new Box3().setFromObject(copy.object).max.y
}

test.each(['flush before renderer', 'renderer before flush'])(
  'deferred updateNode snapshots document walls with rAF ordering: %s',
  async (order) => {
    const scene = await mountedHouse([WindowSystem, DoorSystem, WallSystem])
    try {
      await scene.renderer.advanceFrames(30, 0.016)
      expect(scene.outputs).toHaveLength(1)
      const before = scene.inputs.length
      const edit = () => useScene.getState().updateNode('wall_edit_0_0', { height: 4.5 })
      if (order === 'flush before renderer') {
        edit()
        drainTasks()
        expect(scene.inputs).toHaveLength(before)
        await scene.renderFrames(1, 0.016)
      } else {
        await scene.renderFrames(1, 0.016, () => {
          edit()
          drainTasks()
          expect(scene.inputs).toHaveLength(before)
        })
      }
      // No task can snapshot pre-edit meshes, including between the rAF dirty flush
      // and the wall producer's next useFrame callback.
      drainTasks()
      for (let i = 0; i < 40 && scene.outputs.length < 2; i++)
        await scene.renderer.advanceFrames(1, 0.016)
      expect(scene.outputs).toHaveLength(2)
      expect(
        scene.snapshots.at(-1).documentWalls.find((wall: any) => wall.id === 'wall_edit_0_0')
          .top[0],
      ).toBeCloseTo(4.5)
    } finally {
      await scene.close()
    }
  },
)

test('cover notifications interrupt the cap timer and stage daylight without another frame', async () => {
  const scene = await mountedRooms('live', 'stacked')
  try {
    await scene.renderer.advanceFrames(30, 0.016)
    expect(scene.outputs).toHaveLength(1)
    const id = 'ceiling_rooms_0'
    invalidateRoomGeometry(id)
    useScene.getState().markDirty(id)
    await scene.renderFrames(2, 0.016)
    drainTasks()
    expect(scene.inputs).toHaveLength(1)
    expect(queuedTasks().some((task) => task.due > taskTime + 50)).toBe(true)
    const started = taskTime
    scene.objects.get(id)!.scale.y *= 1.5
    useScene.getState().clearDirty(id)
    notifyNodeGeometryRebuilt(id)
    drainTasks()
    expect(scene.inputs).toHaveLength(2)
    expect(taskTime - started).toBeLessThan(10)
    expect(scene.outputs).toHaveLength(1)
    await scene.renderFrames(1, 0.016)
    expect(scene.outputs).toHaveLength(2)
    expect(new Box3().setFromObject(scene.snapshots.at(-1).covers[0].object).max.y).toBeCloseTo(
      new Box3().setFromObject(scene.objects.get(id)!).max.y,
    )
  } finally {
    await scene.close()
  }
})

test('appearance rebuild notices do not invalidate rooms; an explicit cut invalidation does', async () => {
  const scene = await mountedRooms('live', 'stacked')
  try {
    await scene.renderer.advanceFrames(12, 0.016)
    const wall = scene.objects.get('wall_rooms_0')!
    notifyNodeGeometryRebuilt('wall_rooms_0', false)
    await scene.renderer.advanceFrames(12, 0.016)
    expect(scene.inputs).toHaveLength(1)
    invalidateRoomGeometry('wall_rooms_0')
    wall.scale.y *= 1.5
    notifyNodeGeometryRebuilt('wall_rooms_0', false)
    drainTasks()
    expect(scene.inputs).toHaveLength(1)
    await scene.renderer.advanceFrames(12, 0.016)
    expect(scene.outputs).toHaveLength(2)
    expect(copiedWallTop(scene, wall.children[0] as Mesh)).toBeCloseTo(
      new Box3().setFromObject(wall.children[0]!).max.y,
    )
  } finally {
    await scene.close()
  }
})

test('publication applies level presentation and current lamps before atmosphere metering', async () => {
  const scene = await mountedRooms('live', 'stacked')
  try {
    await scene.renderFrames(2, 0.016)
    drainTasks()
    expect(scene.outputs).toHaveLength(0)
    scene.levels[1]!.visible = false
    scene.feed.intensity = () => 0
    let metered = false
    function Meter() {
      useFrame(() => {
        if (!scene.outputs.length) return
        metered = true
        expect(daylightRooms.levelShown).toEqual([true, false])
        expect((daylightRooms as any).levelTopShown).toEqual([true, false])
        expect(daylightRooms.rooms.flatMap((room) => room.lamps).every((lamp) => !lamp.on)).toBe(
          true,
        )
      }, -2)
      return null
    }
    await scene.renderer.update(
      createElement(
        'primitive',
        { object: scene.root },
        createElement(Rooms),
        createElement(Meter),
      ),
    )
    await scene.renderFrames(1, 0.016)
    expect(metered).toBe(true)
  } finally {
    await scene.close()
  }
})

test('publication frame requests observe restored exploded levels', async () => {
  const scene = await mountedRooms('live', 'exploded')
  let requests = 0
  const stop = subscribeViewerFrameRequests((reason) => {
    if (reason !== 'daylight-commit') return
    requests++
    expect(scene.levels[1]!.position.y).toBe(scene.positions[1]! + 12)
  })
  try {
    await scene.renderer.advanceFrames(12, 0.016)
    expect(requests).toBe(1)
    expect(scene.outputs).toHaveLength(1)
  } finally {
    stop()
    await scene.close()
  }
})

test('a furniture-only rebuild preserves published room identities after geometryRevision advances', async () => {
  const scene = await mountedRooms('live', 'stacked')
  try {
    await scene.renderer.advanceFrames(10, 0.1)
    const rooms = daylightRooms.rooms
    useScene.setState({ dirtyNodes: new Set(['item_rooms_0']) } as never)
    await scene.renderer.advanceFrames(1, 0.1)
    useScene.setState({ dirtyNodes: new Set() })
    useViewer.getState().bumpGeometryRevision()
    await scene.renderer.advanceFrames(16, 0.1)
    expect(daylightRooms.rooms).toBe(rooms)
    expect(scene.inputs).toHaveLength(1)
  } finally {
    await scene.close()
  }
})

test('cameraY updates on the first frame before commit so remounted views never read stale orbit height', async () => {
  const prevCameraY = daylightRooms.cameraY.value
  daylightRooms.cameraY.value = 83
  const scene = await mountedRooms('live', 'stacked')
  try {
    scene.three.camera.position.set(6, 37.63, -2.5)
    let observedAtAtmospherePriority: number | null = null
    function AtmosphereProbe() {
      useFrame(() => {
        observedAtAtmospherePriority = daylightRooms.cameraY.value as number
      }, -2)
      return null
    }
    await scene.renderer.update(
      createElement(
        'primitive',
        { object: scene.root },
        createElement(Rooms),
        createElement(AtmosphereProbe),
      ),
    )
    // Advance only one rendered frame (no task drain) so `s.committed` stays null.
    await scene.renderFrames(1, 0.016)
    expect(scene.outputs).toHaveLength(0)
    expect(observedAtAtmospherePriority).toBeCloseTo(37.63)
    expect(daylightRooms.cameraY.value).toBeCloseTo(37.63)
  } finally {
    daylightRooms.cameraY.value = prevCameraY
    await scene.close()
  }
})

test('pending probes advance offscreen and request one presentation frame when settled', async () => {
  const scene = await mountedRooms('live', 'stacked')
  const gl = scene.three.gl as { initialized?: boolean; backend?: unknown }
  const prevInitialized = gl.initialized
  const prevBackend = gl.backend
  gl.initialized = true
  gl.backend = { device: {} }
  let pending = true
  const hasPending = spyOn(daylightRooms.gi, 'hasPendingWork').mockImplementation(() => pending)
  const giTick = spyOn(daylightRooms.gi, 'tick').mockReturnValue(false)
  const requests: string[] = []
  const stop = subscribeViewerFrameRequests((reason) => requests.push(reason))
  try {
    await scene.renderer.advanceFrames(12, 0.1)
    expect(scene.outputs).toHaveLength(1)
    requests.length = 0
    await scene.renderFrames(1, 0.016)
    expect(areDaylightProbesPending()).toBe(true)
    expect(requests).not.toContain('daylight-probes')
    giTick.mockClear()
    for (let i = 0; i < 8; i++) {
      taskTime += 40
      drainTasks()
    }
    expect(giTick.mock.calls.length).toBeGreaterThanOrEqual(8)
    expect(requests).not.toContain('daylight-probes')

    pending = false
    taskTime += 40
    drainTasks()
    expect(areDaylightProbesPending()).toBe(false)
    expect(requests.filter((reason) => reason === 'daylight-probes')).toHaveLength(1)
    await scene.renderFrames(1, 0.016)
    taskTime += 40
    drainTasks()
    expect(requests.filter((reason) => reason === 'daylight-probes')).toHaveLength(1)
  } finally {
    stop()
    giTick.mockRestore()
    hasPending.mockRestore()
    gl.initialized = prevInitialized
    gl.backend = prevBackend
    await scene.close()
  }
})

test.each(['stacked', 'exploded'] as const)(
  'painting an upper wall invalidates only its assembled room in %s view',
  async (mode) => {
    const scene = await mountedRooms('live', mode)
    try {
      await scene.renderer.advanceFrames(12, 0.1)
      const invalidate = spyOn(daylightRooms.gi, 'invalidateRooms')
      try {
        patchNode('wall_rooms_1', { material: { color: '#ffddee' } })
        expect(invalidate.mock.calls.map(([indices]) => [...indices])).toEqual([[1]])
      } finally {
        invalidate.mockRestore()
      }
    } finally {
      await scene.close()
    }
  },
)

test('moving an opening on one storey retains both GI tiles and queues only that storey', async () => {
  const scene = await mountedRooms('live', 'stacked')
  const gl = scene.three.gl as { initialized?: boolean; backend?: unknown }
  const old = { initialized: gl.initialized, backend: gl.backend }
  gl.initialized = true
  gl.backend = { device: {} }
  const tick = spyOn(daylightRooms.gi, 'tick').mockReturnValue(false)
  const invalidate = spyOn(daylightRooms.gi, 'invalidateRooms')
  try {
    await scene.renderer.advanceFrames(16, 0.016)
    daylightRooms.markRoomGIPublished(0)
    daylightRooms.markRoomGIPublished(1)
    const reset = spyOn(daylightRooms.gi, 'reset')
    try {
      invalidate.mockClear()
      scene.objects.get('window_rooms_0')!.position.z += 0.25
      patchNode('window_rooms_0', { width: 1.5 })
      await scene.renderer.advanceFrames(12, 0.016)
      expect(scene.outputs).toHaveLength(2)
      expect(reset).not.toHaveBeenCalled()
      const dirty = new Set(invalidate.mock.calls.flatMap(([indices]) => [...indices]))
      expect([...dirty]).toEqual([0])
      const data = (daylightRooms as any).data
      expect([data[23], data[47]]).toEqual([1, 1])
    } finally {
      reset.mockRestore()
    }
  } finally {
    tick.mockRestore()
    invalidate.mockRestore()
    Object.assign(gl, old)
    await scene.close()
  }
})

test('an unresolved scene edit runs a full GI reset, clears published probe flags, and invalidates all PMREM rooms', async () => {
  const scene = await mountedRooms('live', 'stacked')
  const gl = scene.three.gl as {
    initialized?: boolean
    hasInitialized?: () => boolean
    backend?: unknown
    contextNode?: { value?: object }
  }
  const prevInitialized = gl.initialized
  const prevHasInitialized = gl.hasInitialized
  const prevBackend = gl.backend
  const prevContextNode = gl.contextNode
  gl.initialized = true
  gl.hasInitialized = () => true
  gl.backend = {
    device: {
      limits: { maxTextureArrayLayers: 256, maxTextureDimension2D: 2048 },
      queue: { onSubmittedWorkDone: () => Promise.resolve() },
    },
  }
  gl.contextNode = gl.contextNode ?? { value: {} }
  const tick = spyOn(daylightRooms.gi, 'tick').mockReturnValue(false)
  const pmremInvalidate = spyOn(RoomProbeCapture.prototype, 'invalidateRooms')
  try {
    await act(async () => {
      useViewer.setState({ renderQuality: 'low' })
    })
    await act(async () => {
      useViewer.setState({ renderQuality: 'high' })
    })
    await scene.renderer.advanceFrames(16, 0.016)
    expect(daylightRooms.rooms).toHaveLength(2)
    daylightRooms.markRoomGIPublished(0)
    daylightRooms.markRoomGIPublished(1)
    expect([(daylightRooms as any).data[23], (daylightRooms as any).data[47]]).toEqual([1, 1])

    const giReset = spyOn(daylightRooms.gi, 'reset')
    const resetGI = spyOn(daylightRooms, 'resetGI')
    pmremInvalidate.mockClear()
    try {
      const nodes = useScene.getState().nodes
      useScene.setState({
        nodes: {
          ...nodes,
          item_unregistered: { id: 'item_unregistered', type: 'item', parentId: 'level_rooms_0' },
        },
      } as never)

      expect(resetGI).toHaveBeenCalledTimes(1)
      expect(resetGI).toHaveBeenCalledWith()
      expect(giReset).toHaveBeenCalledTimes(1)
      expect([(daylightRooms as any).data[23], (daylightRooms as any).data[47]]).toEqual([0, 0])
      expect(pmremInvalidate).toHaveBeenCalledWith([0, 1])
    } finally {
      resetGI.mockRestore()
      giReset.mockRestore()
    }
  } finally {
    pmremInvalidate.mockRestore()
    tick.mockRestore()
    gl.initialized = prevInitialized
    gl.hasInitialized = prevHasInitialized
    gl.backend = prevBackend
    gl.contextNode = prevContextNode
    await scene.close()
  }
})

test('the frame hook defers expensive GI submissions and preserves demand while cooling down', async () => {
  const scene = await mountedRooms('live', 'stacked')
  const gl = scene.three.gl as { initialized?: boolean; backend?: unknown }
  const old = { initialized: gl.initialized, backend: gl.backend }
  gl.initialized = true
  gl.backend = { device: {} }
  let submitted = 0
  const tick = spyOn(daylightRooms.gi, 'tick').mockImplementation((...args) => {
    if (!args[6]?.canSubmit) return false
    submitted++
    taskTime += 32
    return true
  })
  const pending = spyOn(daylightRooms.gi, 'hasPendingWork').mockReturnValue(true)
  try {
    await scene.renderer.advanceFrames(60, 0.016)
    expect(submitted).toBeGreaterThan(1)
    expect(submitted).toBeLessThan(12)
    expect(areDaylightProbesPending()).toBe(true)
  } finally {
    pending.mockRestore()
    tick.mockRestore()
    Object.assign(gl, old)
    await scene.close()
  }
})

test('switching a single lamp queues only its floor, without rebuilding rooms', async () => {
  const scene = await mountedRooms('live', 'stacked')
  try {
    await scene.renderer.advanceFrames(16, 0.016)
    const invalidate = spyOn(daylightRooms.gi, 'invalidateRooms')
    try {
      scene.feed.intensity = (lamp) => (lamp.key === 'lamp_0' ? 0 : 1)
      await scene.renderer.advanceFrames(3, 0.016)
      expect(scene.outputs).toHaveLength(1)
      expect(invalidate.mock.calls.map(([indices]) => [...indices])).toEqual([[0]])
    } finally {
      invalidate.mockRestore()
    }
  } finally {
    await scene.close()
  }
})

test('recurring unrelated producers cannot postpone an immediate room task', async () => {
  const scene = await mountedRooms('live', 'stacked')
  try {
    await scene.renderFrames(2, 0.016)
    const first = queuedTasks()[0]!
    for (let frame = 0; frame < 5; frame++) {
      taskTime += 200
      notifyNodeGeometryRebuilt('rock_coast', false)
      await scene.renderFrames(1, 0.2)
      if (queuedTasks().some((task) => task.due <= taskTime)) runTask()
    }
    expect(first.signal.aborted).toBe(false)
    expect(scene.outputs).toHaveLength(1)
  } finally {
    await scene.close()
  }
})

test('busy frames and rebuild events preserve one backoff until geometry actually drains', async () => {
  const scene = await mountedRooms('live', 'stacked')
  try {
    await scene.renderer.advanceFrames(30, 0.016)
    const id = 'ceiling_rooms_0'
    invalidateRoomGeometry(id)
    useScene.getState().markDirty(id)
    await scene.renderFrames(2, 0.016)
    drainTasks()
    const retry = queuedTasks()[0]!
    expect(retry.due).toBeGreaterThan(taskTime + 50)
    for (let i = 0; i < 5; i++) {
      taskTime += 10
      notifyNodeGeometryRebuilt(id)
      await scene.renderFrames(1, 0.016)
      expect(queuedTasks()).toEqual([retry])
      expect(runTask()).toBe(false)
    }
    useScene.getState().clearDirty(id)
    notifyNodeGeometryRebuilt(id)
    expect(retry.signal.aborted).toBe(true)
    drainTasks()
    expect(scene.inputs).toHaveLength(2)
  } finally {
    await scene.close()
  }
})

test('changing wall finishes only rebuilds portals when the facade starts or stops transmitting', async () => {
  const scene = await mountedHouse([])
  try {
    const id = 'wall_edit_0_1'
    patchNode(id, { frontSide: 'exterior' })
    await scene.renderer.advanceFrames(12, 0.016)
    const portals = () => daylightRooms.rooms[0]!.portals.filter((p) => p.kind === 0).length
    const windows = portals()
    const before = scene.outputs.length
    const a = 'library:preset-glass'
    patchNode(id, { slots: { a } })
    await scene.renderer.advanceFrames(12, 0.016)
    expect(scene.outputs).toHaveLength(before)
    patchNode(id, { slots: { a, b: a } })
    await scene.renderer.advanceFrames(12, 0.016)
    expect(scene.outputs).toHaveLength(before + 1)
    expect(portals()).toBe(windows + 1)
    patchNode(id, { slots: { a } })
    await scene.renderer.advanceFrames(12, 0.016)
    expect(scene.outputs).toHaveLength(before + 2)
    expect(portals()).toBe(windows)
  } finally {
    await scene.close()
  }
})

test('a document wall move ignores wall dirtiness and unrelated cover dirtiness', async () => {
  const scene = await mountedHouse([])
  try {
    await scene.renderer.advanceFrames(12, 0.016)
    expect(scene.outputs).toHaveLength(1)
    const id = 'wall_edit_0_0'
    useScene.getState().markDirty('ceiling_edit_1')
    patchNode(id, { start: [0, -0.3], end: [8.5, -0.3] })
    useScene.getState().markDirty(id)
    await scene.renderFrames(2, 0.016)
    drainTasks()
    expect(scene.inputs).toHaveLength(2)
    expect(useScene.getState().dirtyNodes.has(id)).toBe(true)
    await scene.renderFrames(1, 0.016)
    const wall = scene.snapshots.at(-1).documentWalls.find((wall: any) => wall.id === id)
    expect(Math.max(...wall.footprint.map((point: number[]) => point[1]!))).toBeLessThan(0)
  } finally {
    await scene.close()
  }
})

test('a slab rebuilt by GeometrySystem notifies and wakes daylight without advancing the timer', async () => {
  const scene = await mountedHouse([])
  useViewer.setState({ textures: false })
  const rebuilt: string[] = []
  const stop = subscribeNodeGeometryRebuilds((id) => rebuilt.push(id))
  try {
    await scene.renderer.advanceFrames(12, 0.016)
    const slab = coreSchemas.SlabNode.parse({
      id: 'slab_daylight',
      parentId: 'level_edit_0',
      elevation: 3.4,
      polygon: [
        [0, 0],
        [8.5, 0],
        [8.5, 16],
        [0, 16],
      ],
    })
    const object = new Group()
    scene.objects.get('level_edit_0')!.add(object)
    sceneRegistry.nodes.set(slab.id, object)
    sceneRegistry.byType.slab!.add(slab.id)
    const nodes = useScene.getState().nodes
    useScene.setState({ nodes: { ...nodes, [slab.id]: slab } } as never)
    useScene.getState().markDirty(slab.id)
    await scene.renderFrames(2, 0.016)
    drainTasks()
    expect(scene.inputs).toHaveLength(1)
    const timer = queuedTasks()[0]!
    expect(timer.due).toBeGreaterThan(taskTime + 50)
    await scene.renderer.update(
      createElement(
        'primitive',
        { object: scene.root },
        createElement(Rooms),
        createElement(GeometrySystem),
      ),
    )
    const started = taskTime
    await scene.renderFrames(1, 0.016)
    expect(rebuilt).toContain(slab.id)
    expect(object.children.length).toBeGreaterThan(0)
    expect(useScene.getState().dirtyNodes.has(slab.id)).toBe(false)
    expect(timer.signal.aborted).toBe(true)
    drainTasks()
    expect(scene.inputs).toHaveLength(2)
    expect(taskTime - started).toBeLessThan(10)
  } finally {
    stop()
    await scene.close()
  }
})

test('a tick reads current cover state even when its completion notification was missed', async () => {
  const scene = await mountedHouse([])
  try {
    await scene.renderer.advanceFrames(12, 0.016)
    patchNode('wall_edit_0_0', { height: 3.5 })
    useScene.getState().markDirty('ceiling_edit_0')
    await scene.renderFrames(2, 0.016)
    drainTasks()
    expect(scene.inputs).toHaveLength(1)
    useScene.getState().clearDirty('ceiling_edit_0')
    taskTime += 100
    drainTasks()
    expect(scene.inputs).toHaveLength(2)
  } finally {
    await scene.close()
  }
})

test('unknown roof bounds wait until exactly the two-second cap and repair on notification', async () => {
  const scene = await mountedHouse([])
  try {
    await scene.renderer.advanceFrames(12, 0.016)
    const roof = coreSchemas.RoofNode.parse({
      id: 'roof_wait',
      parentId: 'level_edit_0',
      position: [4, 3, 8],
    })
    const segment = coreSchemas.RoofSegmentNode.parse({
      id: 'rseg_wait',
      parentId: roof.id,
      width: 9,
      depth: 17,
    })
    roof.children.push(segment.id)
    const nodes = useScene.getState().nodes
    const placeholder = new Mesh(new BoxGeometry(0, 0, 0), new MeshBasicMaterial())
    sceneRegistry.nodes.set(segment.id, placeholder)
    sceneRegistry.byType['roof-segment']!.add(segment.id)
    scene.objects.get('level_edit_0')!.add(placeholder)
    useScene.setState({ nodes: { ...nodes, [roof.id]: roof, [segment.id]: segment } } as never)
    useScene.getState().markDirty(segment.id)
    expect(affectedRoomBounds(new Set([segment.id]))).toBeUndefined()
    expect(roomGeometryBusy([])).toBe(true)
    await scene.renderFrames(2, 0.016)
    drainTasks()
    expect(scene.inputs).toHaveLength(1)
    const started = taskTime
    for (let retry = 0; retry < 19; retry++) {
      taskTime = started + (retry + 1) * 100
      drainTasks()
      expect(scene.inputs).toHaveLength(1)
    }
    taskTime = started + 2000
    drainTasks()
    expect(scene.inputs).toHaveLength(2)
    await scene.renderFrames(1, 0.016)
    expect(scene.outputs).toHaveLength(2)
    useScene.getState().clearDirty(segment.id)
    notifyNodeGeometryRebuilt(segment.id)
    drainTasks()
    expect(scene.inputs).toHaveLength(3)
  } finally {
    await scene.close()
  }
})

test('a railing wall waits for its own mesh while an ordinary wall remains independent', async () => {
  const scene = await mountedHouse([])
  try {
    await scene.renderer.advanceFrames(12, 0.016)
    useScene.setState({ dirtyNodes: new Set() })
    const id = 'wall_edit_0_0'
    patchNode(id, { wallType: 'railing', height: 1 })
    useScene.getState().markDirty(id)
    await scene.renderFrames(2, 0.016)
    drainTasks()
    expect(scene.inputs).toHaveLength(1)
    useScene.getState().clearDirty(id)
    notifyNodeGeometryRebuilt(id)
    drainTasks()
    expect(scene.inputs).toHaveLength(2)
    await scene.renderFrames(1, 0.016)
    expect(scene.snapshots.at(-1).documentWalls.some((wall: any) => wall.id === id)).toBe(false)
    expect(
      scene.snapshots.at(-1).documentWalls.some((wall: any) => wall.id === 'wall_edit_0_2'),
    ).toBe(true)
  } finally {
    await scene.close()
  }
})

test('ceiling height-only edits notify after clearing dirty and wake without timer advance', async () => {
  const scene = await mountedHouse([CeilingSystem])
  const id = 'ceiling_edit_0'
  const dirtyAtNotice: boolean[] = []
  const stop = subscribeNodeGeometryRebuilds((rebuilt) => {
    if (rebuilt === id) dirtyAtNotice.push(useScene.getState().dirtyNodes.has(id))
  })
  try {
    useScene.getState().markDirty(id)
    await scene.renderer.advanceFrames(12, 0.016)
    const before = scene.inputs.length
    const mesh = scene.objects.get(id)! as Mesh
    const geometry = mesh.geometry
    dirtyAtNotice.length = 0
    patchNode(id, { height: 3.6 })
    useScene.getState().markDirty(id)
    const started = taskTime
    await scene.renderFrames(1, 0.016)
    expect(dirtyAtNotice).toEqual([false])
    expect(mesh.geometry).toBe(geometry)
    drainTasks()
    expect(scene.inputs).toHaveLength(before + 1)
    expect(taskTime - started).toBeLessThan(10)
    expect(mesh.position.y).toBeCloseTo(3.6 - coreSchemas.CEILING_DRAW_OFFSET)
  } finally {
    stop()
    await scene.close()
  }
})

test.each(['door', 'window'] as const)(
  'a scripted %s artifact settles and notifies daylight',
  async (kind) => {
    const scene = await mountedHouse([WindowSystem, DoorSystem, WallSystem])
    const id = `${kind}_edit_0`
    const rebuilt: string[] = []
    const stop = subscribeNodeGeometryRebuilds((id) => rebuilt.push(id))
    try {
      await scene.renderer.advanceFrames(30, 0.016)
      const artifact = new Group()
      artifact.userData.scriptedModel = true
      artifact.userData.itemModelSettled = false
      artifact.add(new Mesh(new BoxGeometry(1, 2, 0.1), new MeshBasicMaterial()))
      scene.objects.get(id)!.add(artifact)
      patchNode(id, {
        source: {
          kind: 'script',
          script: 'b'.repeat(64),
          artifact: 'a'.repeat(64),
          manifest: coreSchemas.GeometryArtifactManifest.parse({
            bounds: { min: [-0.5, -1, -0.1], max: [0.5, 1, 0.1] },
            triangles: 12,
          }),
        },
      })
      useScene.getState().markDirty(id as never)
      await scene.renderFrames(2, 0.016)
      drainTasks()
      expect(roomGeometryBusy([])).toBe(true)
      taskTime += 2000
      drainTasks()
      await scene.renderFrames(1, 0.016)
      const before = scene.inputs.length
      expect(scene.outputs).toHaveLength(before)
      const portals = daylightRooms.portals.filter((portal) => portal.kind === 0).length
      const glass = new Mesh(new BoxGeometry(0.8, 1.6, 0.05), new MeshBasicMaterial())
      glass.userData.slotId = 'glass'
      artifact.add(glass)
      rebuilt.length = 0
      const started = taskTime
      artifact.userData.itemModelSettled = true
      await scene.renderFrames(1, 0.016)
      drainTasks()
      expect(rebuilt).toContain(id)
      expect(scene.inputs).toHaveLength(before + 1)
      await scene.renderFrames(1, 0.016)
      expect(scene.outputs).toHaveLength(before + 1)
      expect(daylightRooms.portals.filter((portal) => portal.kind === 0)).toHaveLength(portals + 1)
      expect(taskTime - started).toBeLessThan(10)
    } finally {
      stop()
      await scene.close()
    }
  },
)

// Both the edited wall and its neighbour can be pending before WallSystem queues adjacency.
test.each(['wall', 'miters', 'drag commit', 'second edit'] as const)(
  'mixed scenes wait for fallback miters while the %s worker is pending',
  async (pendingKind) => {
    const scene = await mountedHouse([WindowSystem, DoorSystem, WallSystem])
    const edited = 'wall_edit_0_0'
    const neighbour = 'wall_edit_0_1'
    let pending: ReturnType<typeof spyOn> | undefined
    try {
      patchNode(neighbour, { wallType: 'railing', height: 1 })
      useScene.getState().markDirty(neighbour)
      await scene.renderer.advanceFrames(30, 0.016)
      const before = scene.inputs.length
      const read = workers.readWorkerGeometry
      let held = new Set(
        pendingKind === 'miters' ? ['level_edit_0', neighbour] : [edited, neighbour],
      )
      pending = spyOn(workers, 'readWorkerGeometry').mockImplementation((id, key, input) =>
        held.has(id) ? 'pending' : read(id, key, input),
      )
      if (pendingKind === 'drag commit') {
        await act(async () => useLiveNodeOverrides.getState().set(edited, { thickness: 0.3 }))
        await scene.renderFrames(1, 0.016)
      }
      patchNode(edited, { thickness: 0.45 })
      useScene.getState().markDirty(edited)
      if (pendingKind === 'drag commit')
        await act(async () => useLiveNodeOverrides.getState().clear(edited))
      await scene.renderFrames(2, 0.016)
      drainTasks()
      expect(pending.mock.calls.some((call) => held.has(call[0]))).toBe(true)
      if (pendingKind !== 'drag commit') expect(pendingAdjacentByLevel.size).toBe(0)
      expect(useScene.getState().dirtyNodes.has(neighbour)).toBe(false)
      expect(scene.inputs).toHaveLength(before)
      held = new Set([neighbour])
      await scene.renderFrames(2, 0.016)
      drainTasks()
      expect(pendingAdjacentByLevel.get('level_edit_0')?.has(neighbour)).toBe(true)
      expect(scene.inputs).toHaveLength(before)
      if (pendingKind === 'second edit') {
        patchNode('wall_edit_1_0', { height: 3.5 })
        await scene.renderFrames(2, 0.016)
        drainTasks()
        expect(scene.inputs).toHaveLength(before)
      }
      const started = taskTime
      held.clear()
      await scene.renderFrames(1, 0.016)
      drainTasks()
      expect(scene.inputs).toHaveLength(before + 1)
      expect(taskTime - started).toBeLessThan(10)
      await scene.renderFrames(1, 0.016)
      const wall = scene.snapshots
        .at(-1)
        .walls.find((entry: any) => new Box3().setFromObject(entry.object).max.x > 8)
      expect(wall).toBeDefined()
    } finally {
      pending?.mockRestore()
      await scene.close()
    }
  },
)

test('late fallback neighbour completion repairs a capped mixed-scene snapshot', async () => {
  const scene = await mountedHouse([WindowSystem, DoorSystem, WallSystem])
  let pending: ReturnType<typeof spyOn> | undefined
  try {
    const neighbour = 'wall_edit_0_1'
    patchNode(neighbour, { wallType: 'railing', height: 1 })
    useScene.getState().markDirty(neighbour)
    await scene.renderer.advanceFrames(30, 0.016)
    const before = scene.outputs.length
    pending = spyOn(workers, 'readWorkerGeometry').mockReturnValue('pending')
    patchNode('wall_edit_0_0', { thickness: 0.4 })
    useScene.getState().markDirty('wall_edit_0_0')
    await scene.renderFrames(2, 0.016)
    drainTasks()
    taskTime += 2000
    drainTasks()
    await scene.renderFrames(1, 0.016)
    expect(scene.outputs).toHaveLength(before + 1)
    pending.mockRestore()
    await scene.renderFrames(2, 0.016)
    drainTasks()
    await scene.renderFrames(1, 0.016)
    expect(scene.outputs).toHaveLength(before + 2)
  } finally {
    pending?.mockRestore()
    await scene.close()
  }
})

test.each(['unmounted', 'failed door', 'failed window'])(
  '%s dirty geometry cannot stall past the cap',
  async (kind) => {
    const scene = await mountedHouse([])
    try {
      await scene.renderer.advanceFrames(12, 0.016)
      const id = kind === 'unmounted' ? 'ceiling_edit_0' : `${kind.split(' ')[1]}_edit_0`
      if (kind === 'unmounted') sceneRegistry.nodes.delete(id)
      else {
        const artifact = new Group()
        artifact.userData.scriptedModel = true
        artifact.userData.itemModelSettled = false
        artifact.userData.itemModelError = true
        scene.objects.get(id)!.add(artifact)
        patchNode(id, { source: { kind: 'script' } })
        // Isolate the external opening from the separately rebuilt host cutout.
        useScene.getState().clearDirty('wall_edit_0_0')
        useScene.getState().clearDirty('wall_edit_0_2')
      }
      useScene.getState().markDirty(id as never)
      patchNode('ceiling_edit_1', { height: 3.5 })
      await scene.renderFrames(2, 0.016)
      expect(roomGeometryBusy()).toBe(true)
      drainTasks()
      taskTime += 2000
      drainTasks()
      await scene.renderFrames(1, 0.016)
      expect(scene.outputs).toHaveLength(2)
      expect(useScene.getState().dirtyNodes.has(id as never)).toBe(true)
      taskTime += 2000
      drainTasks()
      expect(queuedTasks()).toHaveLength(0)
    } finally {
      await scene.close()
    }
  },
)

test.each(['doorCloser', 'garage-rollup', 'dormer window'])(
  '%s position-only mesh edits notify after settling without timer advance',
  async (variant) => {
    const scene = await mountedHouse([WindowSystem, DoorSystem, WallSystem])
    const id = variant === 'dormer window' ? 'window_edit_0' : 'door_edit_0'
    const notices: boolean[] = []
    const stop = subscribeNodeGeometryRebuilds((rebuilt) => {
      if (rebuilt === id) notices.push(useScene.getState().dirtyNodes.has(id))
    })
    try {
      patchNode(
        id,
        variant === 'doorCloser'
          ? { doorCloser: true }
          : variant === 'garage-rollup'
            ? { doorType: variant }
            : { dormerId: 'dormer_fixture' },
      )
      useScene.getState().markDirty(id)
      await scene.renderer.advanceFrames(30, 0.016)
      const before = scene.inputs.length
      // Pause producers to make daylight enter its wait before a position-only rebuild.
      await scene.renderer.update(
        createElement('primitive', { object: scene.root }, createElement(Rooms)),
      )
      patchNode(id, { position: [4, 1.5, 0] })
      useScene.getState().markDirty(id)
      await scene.renderFrames(2, 0.016)
      drainTasks()
      expect(scene.inputs).toHaveLength(before)
      notices.length = 0
      const started = taskTime
      await scene.renderer.update(
        createElement(
          'primitive',
          { object: scene.root },
          createElement(Rooms),
          createElement(WindowSystem),
          createElement(DoorSystem),
          createElement(WallSystem),
        ),
      )
      await scene.renderFrames(1, 0.016)
      drainTasks()
      expect(notices).toContain(false)
      expect(scene.inputs).toHaveLength(before + 1)
      expect(taskTime - started).toBeLessThan(10)
    } finally {
      stop()
      await scene.close()
    }
  },
)

test('roof segment notification observes queued sibling and merged updates', async () => {
  const scene = await mountedHouse([])
  const roof = coreSchemas.RoofNode.parse({ id: 'roof_order', parentId: 'level_edit_0' })
  const segment = coreSchemas.RoofSegmentNode.parse({ id: 'rseg_order', parentId: roof.id })
  roof.children.push(segment.id)
  const pending: boolean[] = []
  const stop = subscribeNodeGeometryRebuilds((id) => {
    if (id === segment.id) pending.push(hasPendingRoofMerges())
  })
  try {
    const nodes = useScene.getState().nodes
    useScene.setState({ nodes: { ...nodes, [roof.id]: roof, [segment.id]: segment } } as never)
    sceneRegistry.nodes.set(roof.id, new Group())
    useScene.getState().markDirty(segment.id)
    await scene.renderer.update(
      createElement(
        'primitive',
        { object: scene.root },
        createElement(Rooms),
        createElement(RoofSystem),
      ),
    )
    await scene.renderFrames(2, 0.016)
    expect(pending).toEqual([true])
  } finally {
    stop()
    await scene.close()
  }
})

test('curveOffset expands pending wall bounds into the rooms under its new arc', async () => {
  const scene = await mountedHouse([])
  try {
    await scene.renderer.advanceFrames(12, 0.016)
    const wallId = 'wall_edit_0_0'
    const zoneId = 'zone_edit_0'
    const wall = useScene.getState().nodes[wallId] as coreSchemas.WallNode
    const curved = { ...wall, curveOffset: 3 }
    const arc = coreSchemas.getWallCurveFrameAt(curved, 0.5).point
    patchNode(zoneId, {
      polygon: [
        [arc.x - 1, arc.y - 0.4],
        [arc.x + 1, arc.y - 0.4],
        [arc.x + 1, arc.y + 0.4],
        [arc.x - 1, arc.y + 0.4],
      ],
    })
    patchNode(wallId, { curveOffset: 3 })
    // Leave the old mesh elsewhere: the new document curve must supply the affected bounds.
    const mesh = scene.objects.get(wallId)! as Mesh
    mesh.geometry = new BoxGeometry(8.5, 3, 0.15)
    mesh.position.set(4.25, 1.5, 0)
    const bounds = affectedRoomBounds(new Set([wallId, 'wall_edit_1_0']))!
    expect(bounds).toHaveLength(2)
    expect(bounds.some((box) => box.min.z <= arc.y && box.max.z >= arc.y)).toBe(true)
  } finally {
    await scene.close()
  }
})

test.each(['delete', 'detach', 'opening'] as const)(
  '%s beside a railing leaves no fallback wait for the next wall edit',
  async (edit) => {
    const scene = await mountedHouse([WindowSystem, DoorSystem, WallSystem])
    try {
      const wall = 'wall_edit_0_0'
      const neighbour = 'wall_edit_0_1'
      patchNode(neighbour, { wallType: 'railing', height: 1 })
      useScene.getState().markDirty(neighbour)
      await scene.renderer.advanceFrames(30, 0.016)
      const before = scene.outputs.length
      const started = taskTime
      if (edit === 'delete') {
        useScene.getState().deleteNodes([wall])
        for (const id of [wall, 'window_edit_0']) {
          scene.objects.get(id)!.removeFromParent()
          sceneRegistry.nodes.delete(id)
          sceneRegistry.byType[id === wall ? 'wall' : 'window']!.delete(id)
        }
      } else if (edit === 'detach') {
        patchNode(wall, { start: [0, -2], end: [8.5, -2] })
        useScene.getState().markDirty(wall)
      } else {
        patchNode('window_edit_0', { width: 1.8 })
        useScene.getState().markDirty('window_edit_0')
      }
      await scene.renderFrames(2, 0.016)
      drainTasks()
      await scene.renderFrames(1, 0.016)
      expect(scene.outputs).toHaveLength(before + 1)
      patchNode('wall_edit_1_0', { height: 3.5 })
      useScene.getState().markDirty('wall_edit_1_0')
      await scene.renderFrames(2, 0.016)
      drainTasks()
      await scene.renderFrames(1, 0.016)
      expect(scene.outputs).toHaveLength(before + 2)
      expect(queuedTasks()).toHaveLength(0)
      expect(taskTime - started).toBeLessThan(50)
    } finally {
      await scene.close()
    }
  },
)

test('fallback readiness only checks current geometry affecting the rebuilt rooms', async () => {
  const scene = await mountedHouse([])
  try {
    const neighbour = 'wall_edit_0_1'
    patchNode(neighbour, { wallType: 'railing', height: 1 })
    useScene.getState().markDirty(neighbour)
    expect(roomGeometryBusy(affectedRoomBounds(new Set(['wall_edit_0_0'])))).toBe(true)
    expect(roomGeometryBusy(affectedRoomBounds(new Set(['wall_edit_1_0'])))).toBe(false)
    useScene.setState({ dirtyNodes: new Set() })
    expect(roomGeometryBusy(affectedRoomBounds(new Set(['wall_edit_0_0'])))).toBe(false)
  } finally {
    await scene.close()
  }
})

test.each(['ceiling', 'slab'] as const)(
  'frame-one %s completion preserves fallback miter waits before WallSystem runs',
  async (cover) => {
    const scene = await mountedHouse([
      CeilingSystem,
      GeometrySystem,
      WindowSystem,
      DoorSystem,
      WallSystem,
    ])
    const edited = 'wall_edit_0_0'
    const neighbour = 'wall_edit_0_1'
    let pending: ReturnType<typeof spyOn> | undefined
    const notices: { id: string; adjacent: number; neighbourDirty: boolean }[] = []
    const stop = subscribeNodeGeometryRebuilds((id) =>
      notices.push({
        id,
        adjacent: pendingAdjacentByLevel.size,
        neighbourDirty: useScene.getState().dirtyNodes.has(neighbour),
      }),
    )
    try {
      await act(async () => useViewer.setState({ textures: false }))
      const coverId = cover === 'slab' ? addTestSlab(scene) : 'ceiling_edit_0'
      patchNode(neighbour, { wallType: 'railing', height: 1 })
      useScene.getState().markDirty(neighbour)
      useScene.getState().markDirty(coverId as never)
      await scene.renderer.advanceFrames(30, 0.016)
      const before = scene.inputs.length
      const read = workers.readWorkerGeometry
      const held = new Set([edited, neighbour])
      pending = spyOn(workers, 'readWorkerGeometry').mockImplementation((id, key, input) =>
        held.has(id) ? 'pending' : read(id, key, input),
      )
      const nodes = useScene.getState().nodes
      useScene.setState({
        nodes: {
          ...nodes,
          [edited]: { ...nodes[edited], thickness: 0.45 },
          [coverId]: {
            ...nodes[coverId as never],
            polygon: [
              [0, 0],
              [8.7, 0],
              [8.7, 16],
              [0, 16],
            ],
          },
        },
      } as never)
      // One document edit flushes all producers before frame 1; no daylight task runs yet.
      useScene.getState().markDirty(edited)
      useScene.getState().markDirty(coverId as never)
      notices.length = 0
      await scene.renderFrames(1, 0.016)
      expect(notices).toContainEqual({ id: coverId, adjacent: 0, neighbourDirty: false })
      expect(pending.mock.calls.some((call) => call[0] === edited)).toBe(true)
      drainTasks()
      expect(scene.inputs).toHaveLength(before)
      held.delete(edited)
      await scene.renderFrames(1, 0.016)
      drainTasks()
      expect(pendingAdjacentByLevel.get('level_edit_0')?.has(neighbour)).toBe(true)
      expect(scene.inputs).toHaveLength(before)
      held.clear()
      await scene.renderFrames(1, 0.016)
      drainTasks()
      expect(scene.inputs).toHaveLength(before + 1)
      await scene.renderFrames(1, 0.016)
      expect(scene.outputs).toHaveLength(before + 1)
    } finally {
      stop()
      pending?.mockRestore()
      await scene.close()
    }
  },
)

test.each(['door', 'window'] as const)(
  'late scripted %s settlement after 2 s starts its own host-cut wait',
  async (kind) => {
    const scene = await mountedHouse([WindowSystem, DoorSystem, WallSystem])
    let pending: ReturnType<typeof spyOn> | undefined
    try {
      await scene.renderer.advanceFrames(30, 0.016)
      const id = `${kind}_edit_0`
      const hostId = useScene.getState().nodes[id]!.parentId!
      const levelId = useScene.getState().nodes[hostId]!.parentId!
      const artifact = new Group()
      artifact.userData.scriptedModel = true
      artifact.userData.itemModelSettled = false
      artifact.add(new Mesh(new BoxGeometry(1, 2, 0.1), new MeshBasicMaterial()))
      scene.objects.get(id)!.add(artifact)
      patchNode(id, {
        source: {
          kind: 'script',
          script: 'b'.repeat(64),
          artifact: 'a'.repeat(64),
          manifest: coreSchemas.GeometryArtifactManifest.parse({
            bounds: { min: [-0.5, -1, -0.1], max: [0.5, 1, 0.1] },
            triangles: 12,
          }),
        },
      })
      useScene.getState().markDirty(id as never)
      await scene.renderer.advanceFrames(10, 0.016)
      taskTime += 2500
      drainTasks()
      await scene.renderFrames(1, 0.016)
      const before = scene.inputs.length
      expect(scene.outputs).toHaveLength(before)
      const read = workers.readWorkerGeometry
      pending = spyOn(workers, 'readWorkerGeometry').mockImplementation((id, key, input) =>
        id === levelId ? 'pending' : read(id, key, input),
      )
      const glass = new Mesh(new BoxGeometry(0.8, 1.6, 0.05), new MeshBasicMaterial())
      glass.userData.slotId = 'glass'
      artifact.add(glass)
      const portals = daylightRooms.portals.filter((portal) => portal.kind === 0).length
      artifact.userData.itemModelSettled = true
      await scene.renderFrames(1, 0.016)
      expect(pending.mock.calls.some((call) => call[0] === levelId)).toBe(true)
      expect(useScene.getState().dirtyNodes.has(hostId)).toBe(true)
      drainTasks()
      expect(scene.inputs).toHaveLength(before)
      taskTime += 1900
      drainTasks()
      expect(scene.inputs).toHaveLength(before)
      pending.mockRestore()
      await scene.renderFrames(1, 0.016)
      drainTasks()
      expect(scene.inputs).toHaveLength(before + 1)
      await scene.renderFrames(1, 0.016)
      expect(scene.outputs).toHaveLength(before + 1)
      expect(daylightRooms.portals.filter((portal) => portal.kind === 0)).toHaveLength(portals + 1)
    } finally {
      pending?.mockRestore()
      await scene.close()
    }
  },
)

test('paint edits rebuild real producers without rebuilding daylight', async () => {
  const scene = await mountedHouse([
    CeilingSystem,
    GeometrySystem,
    WindowSystem,
    DoorSystem,
    WallSystem,
  ])
  const notices: { id: string; roomShape: boolean }[] = []
  const stop = subscribeNodeGeometryRebuilds((id, roomShape) => notices.push({ id, roomShape }))
  try {
    await act(async () => useViewer.setState({ textures: false }))
    const slab = addTestSlab(scene)
    const hosted = new Group()
    hosted.add(new Mesh(new BoxGeometry(), new MeshBasicMaterial()))
    scene.objects.get(slab)!.add(hosted)
    // Exercise mesh-backed openings as well as document-backed openings in the other room.
    patchNode('door_edit_0', { doorCloser: true })
    patchNode('window_edit_0', { dormerId: 'dormer_fixture' })
    const ids = [
      slab,
      'ceiling_edit_0',
      'door_edit_0',
      'window_edit_0',
      'door_edit_1',
      'window_edit_1',
    ]
    for (const id of ids) useScene.getState().markDirty(id as never)
    await scene.renderer.advanceFrames(30, 0.016)
    const before = scene.inputs.length
    notices.length = 0
    for (const id of ids) {
      patchNode(id, { material: { color: '#ff2200' }, slots: { surface: '#ff2200' } })
      useScene.getState().markDirty(id as never)
    }
    await scene.renderer.advanceFrames(12, 0.016)
    expect(new Set(notices.map(({ id }) => id))).toEqual(new Set(ids))
    expect(scene.inputs).toHaveLength(before)
    expect(scene.outputs).toHaveLength(before)
    expect(notices.every(({ roomShape }) => !roomShape)).toBe(true)
    expect(scene.objects.get(slab)!.children).toContain(hosted)
    expect(queuedTasks()).toHaveLength(0)
    // Appearance settings and geometry-key reuse must preserve the same contract.
    notices.length = 0
    await act(async () =>
      useViewer.setState({ colorPreset: 'white', sceneTheme: 'night' } as never),
    )
    for (const id of ids) useScene.getState().markDirty(id as never)
    await scene.renderer.advanceFrames(12, 0.016)
    expect(notices.every(({ roomShape }) => !roomShape)).toBe(true)
    expect(scene.inputs).toHaveLength(before)
  } finally {
    stop()
    await scene.close()
  }
})

test('unrelated notices recheck readiness without satisfying a dirty cover', async () => {
  const scene = await mountedHouse([])
  try {
    await scene.renderer.advanceFrames(12, 0.016)
    patchNode('ceiling_edit_0', { height: 3.5 })
    useScene.getState().markDirty('ceiling_edit_0')
    await scene.renderFrames(2, 0.016)
    drainTasks()
    taskTime += 1900
    notifyNodeGeometryRebuilt('ceiling_edit_1', false)
    drainTasks()
    expect(scene.inputs).toHaveLength(1)
    useScene.getState().clearDirty('ceiling_edit_0')
    notifyNodeGeometryRebuilt('ceiling_edit_1', false)
    drainTasks()
    expect(scene.inputs).toHaveLength(2)
  } finally {
    await scene.close()
  }
})

test.each(['notification', 'cap'] as const)(
  'a finished snapshot is cancelled before a cover resumes via %s',
  async (resume) => {
    const scene = await mountedHouse([])
    try {
      await scene.renderer.advanceFrames(12, 0.016)
      patchNode('wall_edit_0_0', { height: 3.5 })
      await scene.renderFrames(2, 0.016)
      drainTasks()
      const staged = scene.jobs.at(-1)!
      const commit = spyOn(staged, 'commit')
      const cancel = spyOn(staged, 'cancel')
      useScene.getState().markDirty('ceiling_edit_0')
      await scene.renderFrames(1, 0.016)
      expect(cancel).toHaveBeenCalledTimes(1)
      expect(commit).not.toHaveBeenCalled()
      scene.objects.get('ceiling_edit_0')!.position.y += 1
      useScene.getState().clearDirty('ceiling_edit_0')
      if (resume === 'notification') notifyNodeGeometryRebuilt('ceiling_edit_0', false)
      else taskTime += 2000
      drainTasks()
      await scene.renderFrames(1, 0.016)
      expect(commit).not.toHaveBeenCalled()
      expect(scene.outputs).toHaveLength(2)
      expect(scene.inputs.at(-1)!.covers[0].max.y).toBeGreaterThan(4)
    } finally {
      await scene.close()
    }
  },
)

test.each(['idle', 'building', 'finished'] as const)(
  'dependency-driven slab reshaping restarts a %s daylight snapshot',
  async (stage) => {
    const scene = await mountedHouse([GeometrySystem])
    const notices: boolean[] = []
    let hold: ReturnType<typeof spyOn> | undefined
    let stop = () => {}
    try {
      const id = addTestSlab(scene)
      patchNode(id, { elevation: 0.05, thickness: 0.05, autoFromWalls: true })
      useScene.getState().markDirty(id)
      await scene.renderer.advanceFrames(30, 0.016)
      const slab = useScene.getState().nodes[id]!
      const object = scene.objects.get(id)!
      const beforeBounds = new Box3().setFromObject(object)
      // The wall changes first; the unchanged slab's dependent rebuild arrives later.
      patchNode('wall_edit_0_0', { thickness: 0.6 })
      await scene.renderFrames(2, 0.016)
      if (stage === 'building') {
        runTask()
        hold = spyOn(scene.jobs.at(-1)!, 'advance').mockReturnValue(false)
      } else {
        drainTasks()
        if (stage === 'idle') await scene.renderFrames(1, 0.016)
      }
      const stale = stage === 'idle' ? undefined : scene.jobs.at(-1)!
      const staleCommit = stale ? spyOn(stale, 'commit') : undefined
      const before = scene.inputs.length
      stop = subscribeNodeGeometryRebuilds((nodeId, shape) => {
        if (nodeId === id) notices.push(shape)
      })
      useScene.getState().markDirty(id)
      await scene.renderFrames(1, 0.016)
      expect(useScene.getState().nodes[id]).toBe(slab)
      expect(new Box3().setFromObject(object).min.z).toBeLessThan(beforeBounds.min.z - 0.1)
      expect(notices).toEqual([true])
      hold?.mockRestore()
      drainTasks()
      expect(scene.inputs).toHaveLength(before + 1)
      await scene.renderFrames(1, 0.016)
      expect(staleCommit?.mock.calls.length ?? 0).toBe(0)
      expect(scene.inputs.at(-1)!.covers.some((box: Box3) => box.min.z < -0.25)).toBe(true)
    } finally {
      hold?.mockRestore()
      stop()
      await scene.close()
    }
  },
)

test.each(['door', 'window'] as const)(
  'an unchanged fallback %s reports one shape notice after its host frame changes',
  async (kind) => {
    const scene = await mountedHouse([WindowSystem, DoorSystem, WallSystem])
    const id = `${kind}_edit_0`
    const notices: { shape: boolean; openingDirty: boolean; hostDirty: boolean }[] = []
    let stop = () => {}
    try {
      patchNode(id, kind === 'door' ? { doorCloser: true } : { dormerId: 'dormer_fixture' })
      await scene.renderer.advanceFrames(30, 0.016)
      const opening = useScene.getState().nodes[id]!
      const host = opening.parentId!
      stop = subscribeNodeGeometryRebuilds((nodeId, shape) => {
        if (nodeId === id)
          notices.push({
            shape,
            openingDirty: useScene.getState().dirtyNodes.has(id as never),
            hostDirty: useScene.getState().dirtyNodes.has(host),
          })
      })
      patchNode(host, { thickness: 0.6 })
      useScene.getState().markDirty(host)
      await scene.renderFrames(1, 0.016)
      await scene.renderFrames(1, 0.016)
      expect(useScene.getState().nodes[id]).toBe(opening)
      expect(notices).toEqual([{ shape: true, openingDirty: false, hostDirty: true }])
      drainTasks()
      await scene.renderFrames(1, 0.016)
    } finally {
      stop()
      await scene.close()
    }
  },
)

test.each(['doorCloser', 'garage-rollup'] as const)(
  'a wall move carries its %s opening after the wall worker settles',
  async (variant) => {
    const scene = await mountedHouse([WindowSystem, DoorSystem, WallSystem])
    let pending: ReturnType<typeof spyOn> | undefined
    try {
      const id = 'door_edit_0'
      const host = 'wall_edit_0_2'
      patchNode(id, variant === 'doorCloser' ? { doorCloser: true } : { doorType: variant })
      useScene.getState().markDirty(id)
      await scene.renderer.advanceFrames(30, 0.016)
      const before = scene.inputs.length
      const oldBox = scene.inputs.at(-1)!.openings[1].clone() as Box3
      const read = workers.readWorkerGeometry
      pending = spyOn(workers, 'readWorkerGeometry').mockImplementation((id, key, input) =>
        id === host ? 'pending' : read(id, key, input),
      )
      const wall = useScene.getState().nodes[host] as coreSchemas.WallNode
      patchNode(host, {
        start: [wall.start[0] + 1, wall.start[1]],
        end: [wall.end[0] + 1, wall.end[1]],
      })
      useScene.getState().markDirty(host)
      await scene.renderFrames(2, 0.016)
      drainTasks()
      expect(pending.mock.calls.some((call) => call[0] === host)).toBe(true)
      expect(scene.inputs).toHaveLength(before)
      // Even a capped snapshot must be repaired by the wall notice alone: moving the
      // host leaves the opening's own local frame and static geometry unchanged.
      taskTime += 2000
      drainTasks()
      await scene.renderFrames(1, 0.016)
      expect(scene.outputs).toHaveLength(before + 1)
      pending.mockRestore()
      await scene.renderFrames(1, 0.016)
      drainTasks()
      await scene.renderFrames(1, 0.016)
      expect(scene.outputs).toHaveLength(before + 2)
      const moved = scene.inputs.at(-1)!.openings[1] as Box3
      expect(moved.min.x - oldBox.min.x).toBeCloseTo(1, 3)
      expect(moved.max.x - oldBox.max.x).toBeCloseTo(1, 3)
      expect(scene.snapshots.at(-1).documentWalls.some((wall: any) => wall.id === host)).toBe(false)
    } finally {
      pending?.mockRestore()
      await scene.close()
    }
  },
)

for (const wallKind of ['skirting', 'curved'] as const) {
  test.each(['door', 'window'] as const)(
    `an ordinary %s edit on a ${wallKind} wall waits for the opening and cutout workers`,
    async (kind) => {
      const scene = await mountedHouse([WindowSystem, DoorSystem, WallSystem])
      let pending: ReturnType<typeof spyOn> | undefined
      try {
        const id = `${kind}_edit_0`
        const host = kind === 'door' ? 'wall_edit_0_2' : 'wall_edit_0_0'
        patchNode(
          host,
          wallKind === 'curved'
            ? { curveOffset: 0.7 }
            : { skirting: { enabled: true, height: 0.12, thickness: 0.02 } },
        )
        useScene.getState().markDirty(host)
        useScene.getState().markDirty(id as never)
        await scene.renderer.advanceFrames(30, 0.016)
        const before = scene.inputs.length
        const read = workers.readWorkerGeometry
        const held = new Set([id, host])
        pending = spyOn(workers, 'readWorkerGeometry').mockImplementation((id, key, input) =>
          held.has(id) ? 'pending' : read(id, key, input),
        )
        patchNode(id, { width: 2.1 })
        useScene.getState().markDirty(id as never)
        await scene.renderFrames(2, 0.016)
        drainTasks()
        expect(pending.mock.calls.some((call) => call[0] === id)).toBe(true)
        expect(useScene.getState().dirtyNodes.has(host)).toBe(false)
        expect(scene.inputs).toHaveLength(before)
        held.delete(id)
        await scene.renderFrames(2, 0.016)
        drainTasks()
        expect(useScene.getState().dirtyNodes.has(host)).toBe(true)
        expect(scene.inputs).toHaveLength(before)
        held.clear()
        await scene.renderFrames(1, 0.016)
        drainTasks()
        await scene.renderFrames(1, 0.016)
        expect(scene.outputs).toHaveLength(before + 1)
        const actual = scene.inputs.at(-1)!.openings[kind === 'door' ? 1 : 0] as Box3
        const expected = new Box3().setFromObject(scene.objects.get(id)!)
        expect(actual.min.distanceTo(expected.min)).toBeLessThanOrEqual(0.001)
        expect(actual.max.distanceTo(expected.max)).toBeLessThanOrEqual(0.001)
      } finally {
        pending?.mockRestore()
        await scene.close()
      }
    },
  )
}

test('idle readiness reads no walls at either 50 or 5000 clean walls', () => {
  const state = useScene.getState()
  for (const count of [50, 5000]) {
    const level = coreSchemas.LevelNode.parse({ id: 'level_idle' })
    const walls = Array.from({ length: count }, (_, index) =>
      coreSchemas.WallNode.parse({
        id: `wall_idle_${index}`,
        parentId: level.id,
        start: [index, 0],
        end: [index, 5],
        skirting: { enabled: true },
      }),
    )
    let reads = 0
    const nodes = new Proxy(Object.fromEntries([level, ...walls].map((node) => [node.id, node])), {
      get(target, key, receiver) {
        reads++
        return Reflect.get(target, key, receiver)
      },
    })
    const getState = spyOn(useScene, 'getState').mockReturnValue({
      ...state,
      nodes,
      dirtyNodes: new Set(),
    })
    const bounds = spyOn(Box3.prototype, 'setFromObject')
    try {
      for (let tick = 0; tick < 10; tick++) expect(roomGeometryBusy()).toBe(false)
      expect(reads).toBe(0)
      expect(bounds).not.toHaveBeenCalled()
    } finally {
      getState.mockRestore()
      bounds.mockRestore()
    }
  }
})

test.each([
  'catalog delete',
  'catalog swap',
  'catalog uncut',
  'script delete',
  'script swap',
  'script uncut',
])('%s rebuilds daylight when the wall returns to document geometry', async (edit) => {
  const scene = await mountedHouse([WindowSystem, DoorSystem, WallSystem])
  try {
    await scene.renderer.advanceFrames(30, 0.016)
    const wallId = 'wall_edit_0_3'
    const item = coreSchemas.ItemNode.parse({
      id: 'item_wall_cutter',
      parentId: wallId,
      position: [8, 1, 0],
      asset: {
        id: 'cutter',
        name: 'Cutter',
        category: 'fixture',
        thumbnail: '',
        src: '/cutter.glb',
        attachTo: 'wall',
      },
      source: edit.startsWith('script')
        ? {
            kind: 'script',
            script: 'b'.repeat(64),
            artifact: 'a'.repeat(64),
            manifest: coreSchemas.GeometryArtifactManifest.parse({
              bounds: { min: [-0.5, -1, -0.2], max: [0.5, 1, 0.2] },
              triangles: 12,
              cutout: true,
              cutters: [],
            }),
          }
        : undefined,
    })
    const root = new Group()
    root.position.fromArray(item.position)
    const cutter = new Mesh(new BoxGeometry(1, 2, 0.4), new MeshBasicMaterial())
    cutter.name = 'cutout'
    cutter.visible = false
    root.add(cutter)
    scene.objects.get(wallId)!.add(root)
    scene.objects.set(item.id, root)
    sceneRegistry.nodes.set(item.id, root)
    sceneRegistry.byType.item!.add(item.id)
    const nodes = useScene.getState().nodes
    const wall = nodes[wallId] as coreSchemas.WallNode
    useScene.setState({
      nodes: {
        ...nodes,
        [item.id]: item,
        [wallId]: { ...wall, children: [...wall.children, item.id] },
      },
    } as never)
    useScene.getState().markDirty(wallId)
    await scene.renderer.advanceFrames(30, 0.016)
    const before = scene.outputs.length
    const cut = scene.outputs.at(-1)
    if (edit.endsWith('delete')) {
      useScene.getState().deleteNodes([item.id])
      root.removeFromParent()
      sceneRegistry.nodes.delete(item.id)
      sceneRegistry.byType.item!.delete(item.id)
    } else {
      if (edit.endsWith('swap')) root.remove(cutter)
      else cutter.name = 'decoration'
      patchNode(
        item.id,
        item.source
          ? {
              source: {
                ...item.source,
                artifact: 'c'.repeat(64),
                manifest: { ...item.source.manifest, cutout: false },
              },
            }
          : { asset: { ...item.asset, src: '/decoration.glb' } },
      )
    }
    useScene.getState().markDirty(wallId)
    const started = taskTime
    await scene.renderFrames(3, 0.016)
    drainTasks()
    await scene.renderFrames(1, 0.016)
    expect(scene.outputs).toHaveLength(before + 1)
    expect(scene.outputs.at(-1)).not.toEqual(cut)
    expect(taskTime - started).toBeLessThan(50)
  } finally {
    await scene.close()
  }
})

test('daytime enclosed dark rooms keep virtual lamps off and leave fixture switches untouched', async () => {
  const blindRoomFixture = () => {
    const fixture = roomFixture('live', 1)
    const wall = fixture.objects.get('wall_rooms_0') as Group
    // Close the window wall hole and remove the window so the room is completely enclosed and blind.
    wall.clear()
    wall.add(
      new Mesh(new BoxGeometry(4.2, 2.7, 0.1), new MeshBasicMaterial()),
      new Mesh(new BoxGeometry(4.2, 2.7, 0.1), new MeshBasicMaterial()),
      new Mesh(new BoxGeometry(0.1, 2.7, 4.2), new MeshBasicMaterial()),
      new Mesh(new BoxGeometry(0.1, 2.7, 4.2), new MeshBasicMaterial()),
    )
    wall.children[0]!.position.set(2, 1.35, -0.05)
    wall.children[1]!.position.set(2, 1.35, 4.05)
    wall.children[2]!.position.set(4.05, 1.35, 2)
    wall.children[3]!.position.set(-0.05, 1.35, 2)
    const window = fixture.objects.get('window_rooms_0')
    window?.removeFromParent()
    sceneRegistry.nodes.delete('window_rooms_0')
    sceneRegistry.byType.window?.delete('window_rooms_0')
    const nodes = { ...useScene.getState().nodes }
    delete nodes['window_rooms_0' as never]
    useScene.setState({ nodes } as never)
    return fixture
  }

  const scene = await mountedRooms('live', 'stacked', blindRoomFixture)
  const setControl = spyOn(useInteractive.getState(), 'setControlValue')
  const setProcedural = spyOn(useInteractive.getState(), 'setProceduralLights')
  try {
    // Include an explicit fed fixture lamp (off at midday) and a virtual lamp group without itemId.
    const origLights = scene.feed.lights
    const lampObj = scene.lamps[0]!
    scene.feed.lights = () =>
      origLights().map((entry) => ({ ...entry, nodeId: 'item_rooms_0', key: 'lamp_0' }))
    scene.feed.intensity = () => 0
    void lampObj

    useInteractive.setState({ lampDefault: false })
    await scene.renderer.advanceFrames(15, 0.016)
    expect(daylightRooms.rooms).toHaveLength(1)
    expect(daylightRooms.rooms[0]!.enclosed).toBe(true)
    expect(daylightRooms.rooms[0]!.skyVisibility).toBe(0)
    expect(daylightRooms.rooms[0]!.lamps.every((lamp) => !lamp.on)).toBe(true)
    expect(setControl).not.toHaveBeenCalled()
    expect(setProcedural).not.toHaveBeenCalled()

    // Simulate a room with no fixtures so RoomLighting creates a virtual lamp.
    scene.feed.lights = () => []
    patchNode('wall_rooms_0', { height: 3.1 })
    await scene.renderer.advanceFrames(15, 0.016)
    expect(daylightRooms.rooms[0]!.lamps.length).toBeGreaterThan(0)
    expect(daylightRooms.rooms[0]!.lamps.every((lamp) => !lamp.on)).toBe(true)
  } finally {
    setControl.mockRestore()
    setProcedural.mockRestore()
    await scene.close()
  }
})

test('hidden upper levels keep PMREM active in Edit mode and request a frame when a room publishes offscreen', async () => {
  const scene = await mountedRooms('live', 'stacked', () => roomFixture('live', 2))
  const gl = scene.three.gl as {
    initialized?: boolean
    hasInitialized?: () => boolean
    backend?: unknown
    contextNode?: { value?: object }
  }
  const prevInitialized = gl.initialized
  const prevHasInitialized = gl.hasInitialized
  const prevBackend = gl.backend
  const prevContextNode = gl.contextNode
  gl.initialized = true
  gl.hasInitialized = () => true
  gl.backend = {
    device: {
      limits: { maxTextureArrayLayers: 256, maxTextureDimension2D: 2048 },
      queue: { onSubmittedWorkDone: () => Promise.resolve() },
    },
  }
  gl.contextNode = gl.contextNode ?? { value: {} }
  const origGetStats = RoomProbeCapture.prototype.getStats
  let published: number[] = []
  let allowPublish = false
  const setPresented = spyOn(RoomProbeCapture.prototype, 'setPresented')
  const getStats = spyOn(RoomProbeCapture.prototype, 'getStats').mockImplementation(function (
    this: RoomProbeCapture,
  ) {
    return {
      ...origGetStats.call(this),
      publishedRooms: [...published],
    }
  })
  const hasPendingWork = spyOn(RoomProbeCapture.prototype, 'hasPendingWork').mockImplementation(
    () => !published.includes(1),
  )
  const update = spyOn(RoomProbeCapture.prototype, 'update').mockImplementation((...args) => {
    const onPublish = args[10] as ((roomIndex: number) => void) | undefined
    if (!allowPublish) return false
    if (!published.includes(0)) published = [0]
    onPublish?.(0)
    return true
  })
  const requests: string[] = []
  const stop = subscribeViewerFrameRequests((reason) => requests.push(reason))
  try {
    await act(async () => {
      useViewer.setState({ renderQuality: 'low' })
    })
    await act(async () => {
      useViewer.setState({ renderQuality: 'high', hideLevelsAboveSelection: true })
    })
    scene.levels[1]!.visible = false
    scene.three.camera.position.set(20, 10, 20)
    // The global room table can still contain two rooms from a previous fixture.
    for (let i = 0; i < 20 && !scene.outputs.length; i++) {
      await scene.renderer.advanceFrames(1, 0.1)
    }
    expect(scene.outputs).toHaveLength(1)
    expect(daylightRooms.rooms).toHaveLength(2)
    await scene.renderer.advanceFrames(2, 0.016)
    expect(daylightRooms.gi.presented.value).toBe(0)
    expect(setPresented).toHaveBeenCalledWith(true)
    expect(areDaylightProbesPending()).toBe(true)

    // Offscreen publication of Room 0 while camera is outside must not wake beauty mid-bake.
    requests.length = 0
    allowPublish = true
    taskTime += 40
    expect(runTask()).toBe(true)
    await Promise.resolve()

    expect(published).toEqual([0])
    expect(areDaylightProbesPending()).toBe(true)
    expect(requests).not.toContain('daylight-probes')

    // Moving the camera inside Room 0 makes its offscreen PMREM publication wake beauty immediately.
    allowPublish = false
    published = []
    const room0World = scene.levels[0]!.localToWorld(new Vector3(2, 1.35, 2))
    expect(daylightRooms.roomAt(room0World)).toBe(0)
    scene.three.camera.position.copy(room0World)
    await scene.renderer.advanceFrames(2, 0.016)
    requests.length = 0
    allowPublish = true
    taskTime += 40
    expect(runTask()).toBe(true)
    await Promise.resolve()

    expect(published).toEqual([0])
    expect(areDaylightProbesPending()).toBe(true)
    expect(requests).toContain('daylight-probes')

    // Recapturing/republishing an already-published camera Room 0 still wakes beauty mid-bake.
    allowPublish = false
    await scene.renderer.advanceFrames(1, 0.016)
    requests.length = 0
    allowPublish = true
    taskTime += 40
    expect(runTask()).toBe(true)

    expect(published).toEqual([0])
    expect(areDaylightProbesPending()).toBe(true)
    expect(requests).toContain('daylight-probes')
  } finally {
    stop()
    setPresented.mockRestore()
    getStats.mockRestore()
    hasPendingWork.mockRestore()
    update.mockRestore()
    gl.initialized = prevInitialized
    gl.hasInitialized = prevHasInitialized
    gl.backend = prevBackend
    gl.contextNode = prevContextNode
    await scene.close()
  }
})
