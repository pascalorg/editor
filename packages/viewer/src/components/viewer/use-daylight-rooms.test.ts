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
  type Vector3,
} from 'three'
import { notifyRoomMaterialsChanged } from '../../lib/daylight/material-events'
import { lampFeeds } from '../../lib/daylight/room-scene'
import { daylightRooms } from '../../lib/daylight/rooms'
import { areViewerFramesHeld, subscribeViewerFrameRequests } from '../../lib/frame-demand'
import useViewer from '../../store/use-viewer'
import { DoorAnimationSystem } from '../../systems/door/door-animation-system'
import { DoorSystem } from '../../systems/door/door-system'
import {
  invalidateRoomGeometry,
  notifyNodeGeometryRebuilt,
} from '../../systems/geometry/geometry-rebuild-notifications'
import { bakedLevelBaseY } from '../../systems/level/level-utils'
import { notifyWallRebuilt } from '../../systems/wall/wall-rebuild-notifications'
import { WallSystem } from '../../systems/wall/wall-system'
import { advanceWindowAnimations } from '../../systems/window/window-animation-system'
import { WindowSystem } from '../../systems/window/window-system'
import { roomInputsChanged, useDaylightRooms } from './use-daylight-rooms'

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
})

/** Two furnished storeys under a translated, rotated building, with a window on each. */
function roomFixture(path: 'live' | 'baked') {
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
  for (let i = 0; i < 2; i++) {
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
  useViewer.setState({ levelMode: mode, geometryRevision: 0 })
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
      commit()
      snapshots.push((daylightRooms as any).builtInput)
      outputs.push({
        levels: daylightRooms.levels,
        rooms: daylightRooms.rooms,
        portals: daylightRooms.portals,
        openings: daylightRooms.openings,
      })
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
    await scene.renderer.advanceFrames(2, 0.016)
    const advance = spyOn(scene.jobs.at(-1)!, 'advance').mockReturnValue(false)
    await scene.renderer.advanceFrames(3, 0.016)
    expect(doorGains()).toEqual(live)
    advance.mockRestore()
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
        const session = definition.floorplanAffordances!['resize-width']!.start({
          node,
          nodes,
          payload: { side: 'end' },
          initialPlanPoint: edit === 'window' ? [3.6, 0] : [5.5, 16],
        } as never)
        await act(async () => {
          session.apply({ planPoint: edit === 'window' ? [4.6, 0] : [4.5, 16], modifiers })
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
  { fps: 0, interacting: false },
  { fps: 2, interacting: false },
  { fps: 0, interacting: true },
])(
  'task-driven build at $fps fps (interacting: $interacting) stages atomically, requests a frame and sleeps',
  async ({ fps, interacting }) => {
    const scene = await mountedRooms('live', 'stacked')
    const requests: string[] = []
    const stop = subscribeViewerFrameRequests((reason) => requests.push(reason))
    useViewer.setState({ inputDragging: interacting })
    const budget = interacting ? 3 : 20
    // Add a deterministic 40 ms of CPU to the real builder so it must span several slices.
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
      runTask()
      expect(scene.inputs).toHaveLength(1)
      const job = scene.jobs[0]!
      const advance = spyOn(job, 'advance')
      const commit = spyOn(job, 'commit')
      const previousRooms = daylightRooms.rooms
      const slices: number[] = []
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
      expect(slices.length).toBeGreaterThanOrEqual(Math.ceil(40 / budget))
      // At rest a slice uses its budget: few turns between frames, so few frames, finish the build.
      expect(slices.length).toBeLessThanOrEqual(Math.ceil(40 / budget) + 1)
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
      stop()
      await scene.close()
    }
  },
)

test('edits cancel a running or staged build, and unmount cancels the queued continuation', async () => {
  const scene = await mountedRooms('live', 'stacked')
  let closed = false
  try {
    await scene.renderFrames(2, 0.016)
    runTask()
    const running = scene.jobs[0]!
    const advance = spyOn(running, 'advance').mockReturnValue(false)
    const cancel = spyOn(running, 'cancel')
    runTask()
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
    patchNode('window_rooms_0', { width: 6 })
    await scene.renderFrames(2, 0.016)
    runTask()
    const next = scene.jobs.at(-1)!
    const nextCancel = spyOn(next, 'cancel')
    const nextAdvance = spyOn(next, 'advance')
    await scene.close()
    closed = true
    expect(nextCancel).toHaveBeenCalledTimes(1)
    drainTasks()
    expect(nextAdvance).not.toHaveBeenCalled()
    expect(areViewerFramesHeld()).toBe(false)
  } finally {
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
  'deferred updateNode snapshots rebuilt walls with rAF ordering: %s',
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
      expect(copiedWallTop(scene, scene.objects.get('wall_edit_0_0')!)).toBeCloseTo(4.5)
    } finally {
      await scene.close()
    }
  },
)

test('completed producers interrupt the busy retry and stage daylight without another frame', async () => {
  const scene = await mountedRooms('live', 'stacked')
  try {
    await scene.renderer.advanceFrames(30, 0.016)
    expect(scene.outputs).toHaveLength(1)
    const id = 'wall_rooms_0'
    invalidateRoomGeometry(id)
    useScene.getState().markDirty(id)
    await scene.renderFrames(2, 0.016)
    drainTasks()
    expect(scene.inputs).toHaveLength(1)
    expect(queuedTasks().some((task) => task.due > taskTime + 50)).toBe(true)
    const started = taskTime
    scene.objects.get(id)!.scale.y *= 1.5
    useScene.getState().clearDirty(id)
    notifyWallRebuilt(id)
    drainTasks()
    expect(scene.inputs).toHaveLength(2)
    expect(taskTime - started).toBeLessThan(50)
    expect(scene.outputs).toHaveLength(1)
    await scene.renderFrames(1, 0.016)
    expect(scene.outputs).toHaveLength(2)
    expect(copiedWallTop(scene, scene.objects.get(id)!.children[0] as Mesh)).toBeCloseTo(
      new Box3().setFromObject(scene.objects.get(id)!).max.y,
    )
  } finally {
    await scene.close()
  }
})

test('rebuild notices alone do not invalidate rooms; an explicit cut invalidation does', async () => {
  const scene = await mountedRooms('live', 'stacked')
  try {
    await scene.renderer.advanceFrames(12, 0.016)
    const wall = scene.objects.get('wall_rooms_0')!
    notifyNodeGeometryRebuilt('wall_rooms_0')
    await scene.renderer.advanceFrames(12, 0.016)
    expect(scene.inputs).toHaveLength(1)
    invalidateRoomGeometry('wall_rooms_0')
    wall.scale.y *= 1.5
    notifyNodeGeometryRebuilt('wall_rooms_0')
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

test('busy frames and rebuild events preserve one backoff until geometry actually drains', async () => {
  const scene = await mountedRooms('live', 'stacked')
  try {
    await scene.renderer.advanceFrames(30, 0.016)
    const id = 'wall_rooms_0'
    invalidateRoomGeometry(id)
    useScene.getState().markDirty(id)
    await scene.renderFrames(2, 0.016)
    drainTasks()
    const retry = queuedTasks()[0]!
    expect(retry.due).toBeGreaterThan(taskTime + 50)
    for (let i = 0; i < 5; i++) {
      taskTime += 10
      notifyWallRebuilt(id)
      await scene.renderFrames(1, 0.016)
      expect(queuedTasks()).toEqual([retry])
      expect(runTask()).toBe(false)
    }
    useScene.getState().clearDirty(id)
    notifyWallRebuilt(id)
    expect(retry.signal.aborted).toBe(true)
    drainTasks()
    expect(scene.inputs).toHaveLength(2)
  } finally {
    await scene.close()
  }
})
