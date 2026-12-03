// @ts-expect-error — Bun types are not part of the viewer's production declaration build.
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import * as coreSchemas from '@pascal-app/core'
import {
  BuildingNode,
  LevelNode,
  registerLibraryMaterials,
  sceneRegistry,
  unregisterLibraryMaterials,
  useInteractive,
  useLiveNodeOverrides,
  useLiveTransforms,
  useScene,
} from '@pascal-app/core'
// biome-ignore lint/style/noRestrictedImports: Integration coverage exercises built-in commit paths through their public package export.
import { builtinPlugin, doorDefinition, windowDefinition, zoneDefinition } from '@pascal-app/nodes'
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
import { vec3 } from 'three/tsl'
import { flagRoomGlass, notifyRoomMaterialsChanged } from '../../lib/daylight/material-events'
import { lampFeeds, notifyLampFeeds, restRoomOpenings } from '../../lib/daylight/room-scene'
import { daylightRooms } from '../../lib/daylight/rooms'
import { roomFields, roomGeometryBusy } from '../../lib/daylight/scene-changes'
import { areViewerFramesHeld, subscribeViewerFrameRequests } from '../../lib/frame-demand'
import { useItemLightPool } from '../../store/use-item-light-pool'
import useViewer from '../../store/use-viewer'
import { DoorAnimationSystem } from '../../systems/door/door-animation-system'
import { buildDoorDraft } from '../../systems/door/door-recipe'
import { DoorSystem } from '../../systems/door/door-system'
import {
  invalidateRoomGeometry,
  notifyNodeGeometryRebuilt,
} from '../../systems/geometry/geometry-rebuild-notifications'
import { initializeObjectCutInvalidation } from '../../systems/item/object-cut-invalidation'
import { bakedLevelBaseY } from '../../systems/level/level-utils'
import { WallSystem } from '../../systems/wall/wall-system'
import { advanceWindowAnimations } from '../../systems/window/window-animation-system'
import { buildWindowDraft } from '../../systems/window/window-recipe'
import { WindowSystem } from '../../systems/window/window-system'
import { GlbInteractive, type GlbInteractiveItem } from './glb-interactive'
import { SceneAtmosphere } from './scene-atmosphere'
import { roomInputsChanged, useDaylightRooms } from './use-daylight-rooms'

const globals = [
  'requestAnimationFrame',
  'cancelAnimationFrame',
  'IS_REACT_ACT_ENVIRONMENT',
  'addEventListener',
  'removeEventListener',
  'document',
  'scheduler',
] as const
let descriptors: (PropertyDescriptor | undefined)[]
// Tasks and frames are independent clocks; legacy presentation checks take one task turn
// after each simulated frame, while task-loop regressions below render no frames at all.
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
  const realNow = performance.now.bind(performance)
  clock = spyOn(performance, 'now').mockImplementation(() => taskTime + realNow())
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
  })

  test('room boundary metadata and lamp photometry are semantic inputs', () => {
    expect(
      roomInputsChanged({ ...base, wall_a: { ...wall, metadata: { roomBoundary: false } } }, base),
    ).toBe(true)
    expect(
      roomInputsChanged(
        { a: { type: 'separator', metadata: { roomBoundary: false } } },
        { a: { type: 'separator' } },
      ),
    ).toBe(true)
    expect(
      roomInputsChanged(
        { a: { type: 'separator', metadata: { label: 'new' } } },
        { a: { type: 'separator' } },
      ),
    ).toBe(false)
    const lamps = new Set(['item_a'])
    const lit = { ...base, item_a: { ...item, light: { color: '#ffffff', intensity: 1 } } }
    expect(
      roomInputsChanged(
        { ...lit, item_a: { ...lit.item_a, light: { color: '#ff0000', intensity: 1 } } },
        lit,
        lamps,
      ),
    ).toBe(true)
  })

  test('walls, levels and other structure rebuild them', () => {
    expect(roomInputsChanged({ ...base, wall_a: { ...wall, end: [5, 0] } }, base)).toBe(true)
    expect(roomInputsChanged({ ...base, level_a: { ...level, baseElevation: 3 } }, base)).toBe(true)
    const { wall_a: _removed, ...withoutWall } = base
    expect(roomInputsChanged(withoutWall, base)).toBe(true)
    expect(roomInputsChanged({ ...base, door_a: { type: 'door' } }, base)).toBe(true)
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

let boundaryRooms: typeof daylightRooms.rooms
let testThree: ReturnType<typeof useThree>
function Rooms() {
  testThree = useThree()
  useDaylightRooms()
  useFrame(() => {
    boundaryRooms = daylightRooms.rooms
  }, -99)
  return null
}

async function mountedRooms(
  path: 'live' | 'baked',
  mode: 'stacked' | 'exploded' | 'solo' | 'manual',
  makeFixture = () => roomFixture(path),
  canvasEvents: EventTarget = new EventTarget(),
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
    {
      beforeReturn: (canvas) => {
        canvas.addEventListener = canvasEvents.addEventListener.bind(canvasEvents)
        canvas.removeEventListener = canvasEvents.removeEventListener.bind(canvasEvents)
      },
    },
  )
  const rawFrames = renderer.advanceFrames.bind(renderer)
  const renderFrames = async (count: number, delta: number, beforeBatch?: () => void) => {
    for (let i = 0; i < count; i++) {
      let rendered: Promise<void> | undefined
      requestAnimationFrame(() => {
        rendered = rawFrames(1, delta)
      })
      // Like a browser, drain the current rAF batch in registration order; callbacks
      // scheduled by it belong to the next frame. Deferred markDirty uses this same queue.
      beforeBatch?.()
      const batch = [...rafCallbacks]
      for (const [id, callback] of batch) {
        if (!rafCallbacks.delete(id)) continue
        callback(taskTime)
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
    canvasEvents,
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
        await exploded.renderer.advanceFrames(30, 0.1)
        expect(exploded.inputs).toHaveLength(1)
        // Revisions and unrelated children do not change daylight inputs.
        for (let revision = 1; revision <= 3; revision++) {
          useViewer.setState({ geometryRevision: revision })
          if (path === 'baked') exploded.root.add(new Group())
        }
        await exploded.renderer.advanceFrames(10, 0.1)
        expect(exploded.inputs).toHaveLength(1)
        await exploded.renderer.advanceFrames(30, 0.1)
        expect(exploded.inputs).toHaveLength(1)
      } finally {
        await exploded.close()
      }
    },
  )

  test(`${path}: level mode changes only update presentation`, async () => {
    const scene = await mountedRooms(path, 'stacked')
    try {
      await scene.renderer.advanceFrames(1, 0.1)
      expect(scene.inputs).toHaveLength(0)
      await scene.renderer.advanceFrames(10, 0.1)
      expect(scene.inputs).toHaveLength(1)
      await scene.renderer.advanceFrames(30, 0.1)
      expect(scene.inputs).toHaveLength(1)
      useViewer.setState({ levelMode: 'exploded' })
      for (let i = 0; i < 15; i++) {
        scene.levels[1]!.position.y += 0.4
        await scene.renderer.advanceFrames(1, 0.1)
      }
      await scene.renderer.advanceFrames(30, 0.1)
      expect(scene.inputs).toHaveLength(1)
    } finally {
      await scene.close()
    }
  })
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

test('exploded loading waits for geometry', async () => {
  const scene = await mountedRooms('live', 'exploded')
  const late = [...scene.objects].filter(([id]) =>
    ['wall', 'window'].includes(useScene.getState().nodes[id as never]!.type),
  )
  const children = late.map(([, object]) => [...object.children])
  try {
    for (const [, object] of late) object.clear()
    useScene.setState({ dirtyNodes: new Set(late.map(([id]) => id)) } as never)
    await scene.renderer.advanceFrames(10, 0.016)
    expect(scene.inputs).toHaveLength(0)
    late.forEach(([, object], index) => {
      object.add(...children[index]!)
    })
    useScene.setState({ dirtyNodes: new Set() })
    await scene.renderer.advanceFrames(1, 0.1)
    expect(scene.outputs).toHaveLength(0)
    await scene.renderer.advanceFrames(15, 0.1)
    expect(scene.inputs).toHaveLength(1)
    expect(daylightRooms.rooms.map((room) => room.enclosed)).toEqual([true, true])
    expect(daylightRooms.portals.filter((portal) => portal.kind === 0)).toHaveLength(2)
    expect(scene.levels[1]!.position.y).toBe(scene.positions[1]! + 12)
  } finally {
    await scene.close()
  }
})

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
        expect(scene.inputs).toHaveLength(1)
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

  test(`${path}: an initial build also waits for animation to rest`, async () => {
    const scene = await mountedRooms(path, 'exploded')
    try {
      for (let frame = 0; frame < 20; frame++) {
        scene.levels[1]!.position.y += 0.4
        await scene.renderer.advanceFrames(1, 0.1)
        expect(scene.inputs).toHaveLength(0)
      }
      await scene.renderer.advanceFrames(10, 0.1)
      expect(scene.inputs).toHaveLength(1)
      await scene.renderer.advanceFrames(30, 0.1)
      expect(scene.inputs).toHaveLength(1)
    } finally {
      await scene.close()
    }
  })
}

for (const edit of ['paint', 'furniture', 'selection'] as const) {
  test(`${edit} preserves committed room objects and textures`, async () => {
    const scene = await mountedRooms('live', 'stacked')
    try {
      if (edit === 'furniture') {
        const object = new Mesh(new BoxGeometry(), new MeshBasicMaterial())
        scene.levels[0]!.add(object)
        sceneRegistry.nodes.set('item_furniture', object)
        sceneRegistry.byType.item!.add('item_furniture')
        useScene.setState({
          nodes: {
            ...useScene.getState().nodes,
            item_furniture: {
              id: 'item_furniture',
              type: 'item',
              position: [0, 0, 0],
              parentId: 'level_rooms_0',
            },
          },
        } as never)
      }
      await scene.renderer.advanceFrames(15, 0.016)
      const rooms = daylightRooms.rooms,
        atlas = daylightRooms.map.u.atlas.value
      const nodes = useScene.getState().nodes
      if (edit === 'selection')
        useViewer.setState({
          selection: { ...useViewer.getState().selection, levelId: 'level_rooms_0' },
        } as never)
      else {
        const id =
          edit === 'furniture'
            ? 'item_furniture'
            : [...scene.objects.keys()].find((id) => nodes[id as never]?.type === 'wall')!
        if (edit === 'furniture') sceneRegistry.nodes.get(id)!.position.set(9, 0, 9)
        useScene.setState({
          nodes: {
            ...nodes,
            [id]: {
              ...nodes[id as never],
              ...(edit === 'paint'
                ? { slots: { front: { color: 'red' } } }
                : { position: [9, 0, 9] }),
            },
          },
        } as never)
        // This furniture has no lamp: a lamp move is intentionally a lighting input.
        if (edit === 'paint')
          scene.objects.get(id)!.traverse((object) => {
            if (object instanceof Mesh) object.material = new MeshBasicMaterial({ color: 'red' })
          })
        useScene.getState().markDirty(id as never)
        useViewer.setState({ geometryRevision: 1 })
      }
      await scene.renderer.advanceFrames(20, 0.016)
      expect(scene.build).toHaveBeenCalledTimes(1)
      expect(scene.inputs).toHaveLength(1)
      expect(daylightRooms.rooms).toBe(rooms)
      expect(daylightRooms.map.u.atlas.value).toBe(atlas)
    } finally {
      await scene.close()
    }
  })
}

function patchNode(id: string, patch: Record<string, unknown>) {
  const nodes = useScene.getState().nodes
  useScene.setState({ nodes: { ...nodes, [id]: { ...nodes[id as never], ...patch } } } as never)
}

test('semantic paint, region, furniture, selection and door swing edits never prepare', async () => {
  const scene = await mountedRooms('live', 'stacked')
  try {
    patchNode('door_test', { id: 'door_test', type: 'door', width: 1 })
    await scene.renderer.advanceFrames(15, 0.016)
    const before = scene.build.mock.calls.length
    for (const patch of [
      { materialPreset: 'red' },
      { interiorMaterial: { color: 'red' } },
      { exteriorMaterialPreset: 'paint' },
      { slots: { a: 'blue' } },
      { faceRegions: [{ finish: 'white' }] },
      { metadata: { note: 'paint' } },
    ]) {
      patchNode('wall_rooms_0', patch)
      useScene.getState().markDirty('wall_rooms_0' as never)
      await scene.renderer.advanceFrames(1, 0.016)
      useScene.setState({ dirtyNodes: new Set() })
      await scene.renderer.advanceFrames(3, 0.016)
      expect(areViewerFramesHeld()).toBe(false)
      expect(scene.build.mock.calls.length).toBe(before)
    }
    patchNode('zone_rooms_0', { wallFinish: 'paint', floor: { finish: 'wood' } })
    patchNode('door_test', { swingAngle: 1, operationState: 0.5 })
    useViewer.setState({ inputDragging: true })
    await scene.renderer.advanceFrames(3, 0.016)
    useViewer.setState({ inputDragging: false })
    await scene.renderer.advanceFrames(3, 0.016)
    expect(scene.build.mock.calls.length).toBe(before)
  } finally {
    await scene.close()
  }
})

test('wall and opening resize prepare in tasks, then commit on the next frame', async () => {
  const scene = await mountedRooms('live', 'stacked')
  try {
    await scene.renderer.advanceFrames(15, 0.016)
    for (const [id, patch] of [
      ['wall_rooms_0', { height: 3 }],
      ['window_rooms_0', { width: 2 }],
    ] as const) {
      const count = scene.inputs.length
      patchNode(id, patch)
      expect(areViewerFramesHeld()).toBe(false)
      await scene.renderer.advanceFrames(2, 0.016)
      expect(scene.inputs.length).toBe(count + 1)
      drainTasks()
      await scene.renderFrames(1, 0.016)
      expect(scene.outputs.length).toBe(count + 1)
      expect(areViewerFramesHeld()).toBe(false)
    }
  } finally {
    await scene.close()
  }
})

test('stuck structural dirty nodes publish at the cap without holding frames', async () => {
  const scene = await mountedRooms('live', 'stacked')
  try {
    useScene.getState().markDirty('wall_rooms_0' as never)
    await scene.renderer.advanceFrames(120, 0.016)
    expect(scene.inputs).toHaveLength(0)
    expect(areViewerFramesHeld()).toBe(false)
    await scene.renderer.advanceFrames(15, 0.016)
    expect(scene.outputs).toHaveLength(1)
    expect(areViewerFramesHeld()).toBe(false)
    useScene.setState({ dirtyNodes: new Set() })
    await scene.renderer.advanceFrames(12, 0.016)
    expect(scene.outputs).toHaveLength(2)
  } finally {
    await scene.close()
  }
})

test('a relevant edit cancels an in-flight job and restarts; paint does not cancel it', async () => {
  const scene = await mountedRooms('live', 'stacked')
  try {
    await scene.renderer.advanceFrames(2, 0.016)
    const first = scene.jobs[0]!
    const cancel = spyOn(first, 'cancel')
    const advance = spyOn(first, 'advance').mockReturnValue(false)
    patchNode('wall_rooms_0', { slots: { a: 'red' } })
    useScene.getState().markDirty('wall_rooms_0' as never)
    await scene.renderer.advanceFrames(1, 0.016)
    expect(cancel).not.toHaveBeenCalled()
    useScene.setState({ dirtyNodes: new Set() })
    patchNode('window_rooms_0', { width: 4 })
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(areViewerFramesHeld()).toBe(false)
    await scene.renderFrames(1, 0.016)
    taskTime += 100
    drainTasks()
    await scene.renderFrames(1, 0.016)
    expect(scene.jobs).toHaveLength(2)
    expect(scene.outputs).toHaveLength(1)
    expect(areViewerFramesHeld()).toBe(false)
    advance.mockRestore()
    cancel.mockRestore()
  } finally {
    await scene.close()
  }
})

test('late glass material assignments are flagged without a daylight prepare', async () => {
  const scene = await mountedRooms('live', 'stacked')
  try {
    await scene.renderer.advanceFrames(15, 0.016)
    const glass = scene.objects.get('window_rooms_0')!.children[0] as Mesh
    patchNode('window_rooms_0', { slots: { glass: 'blue' } })
    await scene.renderer.advanceFrames(5, 0.016)
    glass.material = new MeshBasicMaterial()
    notifyRoomMaterialsChanged(glass)
    await scene.renderer.advanceFrames(1, 0.016)
    expect(glass.material.userData.isGlass).toBe(true)
    await scene.renderer.advanceFrames(3, 0.016)
    expect(scene.build).toHaveBeenCalledTimes(1)
  } finally {
    await scene.close()
  }
})

test('lamp switches update directly, lamp placement and photometry invalidate, late emitter paint resyncs', async () => {
  const scene = await mountedRooms('live', 'stacked')
  try {
    let on = true
    scene.feed.intensity = () => (on ? 1 : 0)
    const lamp = scene.objects.get('item_rooms_0')!
    const bulb = new Mesh(
      new BoxGeometry(0.1, 0.1, 0.1),
      new MeshStandardMaterial({ emissive: '#ffffff' }),
    )
    lamp.add(bulb)
    await scene.renderer.advanceFrames(15, 0.016)
    const before = scene.build.mock.calls.length
    on = false
    await scene.renderer.advanceFrames(3, 0.016)
    expect(scene.build.mock.calls.length).toBe(before)
    expect(daylightRooms.rooms[0]!.lamps[0]!.on).toBe(false)
    patchNode('item_rooms_0', { slots: { shade: 'white' } })
    await scene.renderer.advanceFrames(4, 0.016)
    const replacement = new MeshStandardMaterial({ emissive: '#ff9900' })
    bulb.material = replacement
    notifyRoomMaterialsChanged(lamp)
    await scene.renderer.advanceFrames(1, 0.016)
    expect(bulb.material).not.toBe(replacement)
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

test('each architectural schema field is explicitly classified for daylight', () => {
  for (const [kind, classification] of Object.entries(roomFields)) {
    const name =
      kind
        .split('-')
        .map((word) => word[0]!.toUpperCase() + word.slice(1))
        .join('') + 'Node'
    const schema = (coreSchemas as any)[name]
    expect([...classification.relevant, ...classification.cosmetic].sort()).toEqual(
      Object.keys(schema.shape).sort(),
    )
    for (const field of classification.relevant) {
      if (field === 'metadata' || field === 'type') continue
      const a = { type: kind, [field]: 1 },
        b = { type: kind, [field]: 2 }
      expect(roomInputsChanged({ a }, { a: b })).toBe(true)
    }
    for (const field of classification.cosmetic) {
      const a = { type: kind, [field]: 1 },
        b = { type: kind, [field]: 2 }
      expect(roomInputsChanged({ a }, { a: b })).toBe(false)
    }
  }
  for (const color of ['color', 'lampColor', 'lightColor', 'bulbColor'])
    expect(
      roomInputsChanged(
        { a: { type: 'item', [color]: '#f00' } },
        { a: { type: 'item', [color]: '#fff' } },
        new Set(['a']),
      ),
    ).toBe(true)
})

test('glass events tolerate shared or replaced userData without wrapping mesh properties', async () => {
  const scene = await mountedRooms('live', 'stacked')
  const shared = { slotId: 'body' }
  const a = new Mesh(new BoxGeometry(), new MeshBasicMaterial())
  const b = new Mesh(new BoxGeometry(), new MeshBasicMaterial())
  a.userData = b.userData = shared
  scene.root.add(a, b)
  const requests: string[] = []
  const stop = subscribeViewerFrameRequests((reason) => requests.push(reason))
  try {
    await scene.renderer.advanceFrames(15, 0.016)
    requests.length = 0
    a.userData = { slotId: 'glass' }
    const material = new MeshBasicMaterial()
    a.material = [null, undefined, material] as never
    for (let i = 0; i < 5000; i++) notifyRoomMaterialsChanged(a)
    expect(requests.filter((reason) => reason === 'daylight-materials')).toHaveLength(1)
    await scene.renderer.advanceFrames(1, 0.016)
    expect(material.userData.isGlass).toBe(true)
    expect(Object.getOwnPropertyDescriptor(a, 'material')?.get).toBeUndefined()
    expect(Object.getOwnPropertyDescriptor(shared, 'slotId')?.get).toBeUndefined()
    scene.root.remove(a, b)
    expect(a.userData).toEqual({ slotId: 'glass' })
    expect(b.userData).toBe(shared)
    for (let i = 0; i < 50; i++) b.material = new MeshBasicMaterial()
    await scene.renderer.advanceFrames(3, 0.016)
    expect(requests.filter((reason) => reason === 'daylight-materials')).toHaveLength(1)
    const next = new MeshBasicMaterial()
    a.material = [undefined, next] as never
    flagRoomGlass(a)
    expect(next.userData.isGlass).toBe(true)
    expect(scene.build).toHaveBeenCalledTimes(1)
  } finally {
    stop()
    scene.root.remove(a, b)
    await scene.close()
  }
})

test.each(['textures', 'shading', 'colorPreset', 'sceneTheme', 'library', 'producer'] as const)(
  '%s changes restore live lamp emitters after material assignment without rebuilding rooms',
  async (trigger) => {
    const scene = await mountedRooms('live', 'stacked')
    const lamp = new Mesh(new BoxGeometry(), new MeshStandardMaterial({ emissive: '#fff' }))
    scene.lamps[0]!.add(lamp)
    const requests: string[] = []
    const stop = subscribeViewerFrameRequests((reason) => requests.push(reason))
    try {
      await scene.renderer.advanceFrames(15, 0.016)
      expect(lamp.material.userData.daylightLampMaterial).toBe(true)
      requests.length = 0
      const viewer = useViewer.getState()
      if (trigger === 'textures') useViewer.setState({ textures: !viewer.textures })
      if (trigger === 'shading')
        useViewer.setState({ shading: viewer.shading === 'rendered' ? 'solid' : 'rendered' })
      if (trigger === 'colorPreset')
        useViewer.setState({ colorPreset: viewer.colorPreset === 'clay' ? 'white' : 'clay' })
      if (trigger === 'sceneTheme')
        useViewer.setState({ sceneTheme: `${viewer.sceneTheme}-changed` })
      if (trigger === 'library')
        registerLibraryMaterials([{ id: 'daylight-material-test', name: 'Test' } as never])
      // React producers assign after the store event. The refresh must run after that assignment.
      const replacement = new MeshStandardMaterial({ emissive: '#ffccaa' })
      lamp.material = replacement
      if (trigger === 'producer')
        for (let i = 0; i < 5000; i++) notifyRoomMaterialsChanged(scene.lamps[0]!)
      expect(requests.filter((reason) => reason === 'daylight-materials')).toHaveLength(1)
      await scene.renderer.advanceFrames(1, 0.016)
      expect(lamp.material).not.toBe(replacement)
      expect(lamp.material.userData.daylightLampMaterial).toBe(true)
      expect(replacement.userData.daylightLampMaterial).toBeUndefined()
      await scene.renderer.advanceFrames(3, 0.016)
      expect(requests.filter((reason) => reason === 'daylight-materials')).toHaveLength(1)
      expect(scene.inputs).toHaveLength(1)
      replacement.dispose()
    } finally {
      stop()
      await scene.close()
      unregisterLibraryMaterials(['daylight-material-test'])
    }
  },
)

test.each(['emitter', 'glass'] as const)(
  'a direct %s mesh mounted under an observed container gets its daylight material',
  async (kind) => {
    const scene = await mountedRooms('live', 'stacked')
    const container = scene.lamps[0]!
    const old = new Mesh(new BoxGeometry(), new MeshStandardMaterial({ emissive: '#fff' }))
    container.add(old)
    const requests: string[] = []
    const stop = subscribeViewerFrameRequests((reason) => requests.push(reason))
    try {
      await scene.renderer.advanceFrames(15, 0.016)
      requests.length = 0
      container.remove(old)
      const replacement = new Mesh(
        new BoxGeometry(),
        new MeshStandardMaterial({
          emissive: kind === 'emitter' ? '#fff' : '#000',
        }),
      )
      if (kind === 'glass') replacement.userData.slotId = 'glass'
      container.add(replacement)
      expect(requests.filter((reason) => reason === 'daylight-materials')).toHaveLength(1)
      await scene.renderer.advanceFrames(1, 0.016)
      expect(
        replacement.material.userData[kind === 'glass' ? 'isGlass' : 'daylightLampMaterial'],
      ).toBe(true)
      expect(Object.getOwnPropertyDescriptor(replacement, 'material')?.get).toBeUndefined()
      expect(scene.inputs).toHaveLength(1)
    } finally {
      stop()
      old.geometry.dispose()
      old.material.dispose()
      await scene.close()
    }
  },
)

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

test('live structural previews defer and cancel builds; clearing previews rebuilds', async () => {
  const scene = await mountedRooms('live', 'stacked')
  const oldOverrides = useLiveNodeOverrides.getState(),
    oldTransforms = useLiveTransforms.getState()
  try {
    await scene.renderer.advanceFrames(10, 0.016)
    useLiveNodeOverrides.setState({
      overrides: new Map([['wall_rooms_0', { height: 4 }]]) as never,
    })
    expect(areViewerFramesHeld()).toBe(false)
    await scene.renderer.advanceFrames(5, 0.016)
    expect(scene.inputs).toHaveLength(1)
    useLiveNodeOverrides.setState({ overrides: new Map() })
    useScene.setState({ dirtyNodes: new Set() })
    await scene.renderer.advanceFrames(5, 0.016)
    expect(scene.outputs).toHaveLength(2)
    useLiveTransforms.setState({
      transforms: new Map([['wall_rooms_0', { position: [1, 0, 0] }]]) as never,
    })
    expect(areViewerFramesHeld()).toBe(false)
    await scene.renderer.advanceFrames(5, 0.016)
    expect(scene.inputs).toHaveLength(2)
    useLiveTransforms.setState({ transforms: new Map() })
    useScene.setState({ dirtyNodes: new Set() })
    await scene.renderer.advanceFrames(5, 0.016)
    expect(scene.outputs).toHaveLength(3)
  } finally {
    useLiveNodeOverrides.setState(oldOverrides, true)
    useLiveTransforms.setState(oldTransforms, true)
    await scene.close()
  }
})

for (const path of ['live', 'baked'] as const)
  test(`${path}: late feed registration installs lamp emitters`, async () => {
    const scene = await mountedRooms(path, 'stacked')
    const oldPool = useItemLightPool.getState()
    const lamp = new Mesh(
      new BoxGeometry(0.1, 0.1, 0.1),
      new MeshStandardMaterial({ emissive: '#fff' }),
    )
    let registered = false
    const feed = {
      lights: () =>
        registered
          ? [
              {
                key: 'late_lamp',
                object: lamp,
                color: '#fff',
                distance: 5,
                getWorldPosition: (out: Vector3) => {
                  lamp.getWorldPosition(out)
                  return true
                },
              },
            ]
          : [],
      intensity: () => 1,
    }
    try {
      scene.root.add(lamp)
      if (path === 'live') lampFeeds.add(feed)
      await scene.renderer.advanceFrames(10, 0.016)
      registered = true
      if (path === 'baked') lampFeeds.add(feed)
      if (path === 'live')
        useItemLightPool.setState({ registrations: new Map([['late', {}]]) as never })
      else notifyLampFeeds()
      await scene.renderer.advanceFrames(5, 0.016)
      expect((lamp.material as MeshStandardMaterial).userData.daylightLampMaterial).toBe(true)
      expect(scene.outputs).toHaveLength(2)
    } finally {
      lampFeeds.delete(feed)
      useItemLightPool.setState(oldPool, true)
      await scene.close()
    }
  })

test('a room object remount under the same semantic id does not rebuild', async () => {
  const scene = await mountedRooms('live', 'stacked')
  try {
    await scene.renderer.advanceFrames(10, 0.016)
    const old = sceneRegistry.nodes.get('wall_rooms_0')!
    const replacement = old.clone()
    sceneRegistry.nodes.set('wall_rooms_0', replacement)
    await scene.renderer.advanceFrames(5, 0.016)
    expect(scene.inputs).toHaveLength(1)
  } finally {
    await scene.close()
  }
})

test('baked identity subtrees arriving and leaving rebuild rooms', async () => {
  const scene = await mountedRooms('baked', 'stacked')
  try {
    await scene.renderer.advanceFrames(10, 0.016)
    const level = new Group()
    level.userData = { kind: 'level', pascalId: 'level_late' }
    scene.root.add(level)
    await scene.renderer.advanceFrames(5, 0.016)
    expect(scene.inputs).toHaveLength(2)
    scene.root.remove(level)
    await scene.renderer.advanceFrames(5, 0.016)
    expect(scene.inputs).toHaveLength(3)
  } finally {
    await scene.close()
  }
})

test('a lamp follows item ancestors without making terrain a room input', async () => {
  const scene = await mountedRooms('live', 'stacked')
  try {
    const nodes = useScene.getState().nodes
    useScene.setState({
      nodes: {
        ...nodes,
        item_parent: {
          type: 'item',
          id: 'item_parent',
          parentId: 'level_rooms_0',
          position: [0, 0, 0],
        },
        item_rooms_0: { ...nodes.item_rooms_0, parentId: 'item_parent' },
        building_rooms: { ...nodes.building_rooms, parentId: 'site_lamps' },
        site_lamps: { type: 'site', id: 'site_lamps', terrain: {} },
      } as never,
    })
    await scene.renderer.advanceFrames(10, 0.016)
    const count = scene.inputs.length
    patchNode('item_parent', { position: [1, 0, 0] })
    await scene.renderer.advanceFrames(5, 0.016)
    expect(scene.inputs).toHaveLength(count + 1)
    patchNode('site_lamps', { terrain: { elevation: 10 } })
    await scene.renderer.advanceFrames(5, 0.016)
    expect(scene.inputs).toHaveLength(count + 1)
  } finally {
    await scene.close()
  }
})

test('daylight slices use 8 ms at rest and 3 ms during input or camera drags', async () => {
  const scene = await mountedRooms('live', 'stacked')
  try {
    await scene.renderer.advanceFrames(2, 0.016)
    const advance = spyOn(scene.jobs[0]!, 'advance').mockReturnValue(false)
    await scene.renderer.advanceFrames(1, 0.016)
    expect(advance).toHaveBeenLastCalledWith(8)
    useViewer.setState({ inputDragging: true })
    await scene.renderer.advanceFrames(1, 0.016)
    expect(advance).toHaveBeenLastCalledWith(3)
    useViewer.setState({ inputDragging: false, cameraDragging: true })
    await scene.renderer.advanceFrames(1, 0.016)
    expect(advance).toHaveBeenLastCalledWith(8)
    useViewer.setState({ cameraDragging: false })
    await scene.renderer.advanceFrames(1, 0.016)
    expect(advance).toHaveBeenLastCalledWith(8)
    scene.canvasEvents.dispatchEvent(new Event('wheel'))
    await scene.renderer.advanceFrames(1, 0.016)
    expect(advance).toHaveBeenLastCalledWith(3)
    await scene.renderer.advanceFrames(8, 0.016)
    expect(advance).toHaveBeenLastCalledWith(8)
    scene.canvasEvents.dispatchEvent(Object.assign(new Event('pointerdown'), { pointerId: 1 }))
    await scene.renderer.advanceFrames(1, 0.016)
    expect(advance).toHaveBeenLastCalledWith(3)
    advance.mockRestore()
  } finally {
    await scene.close()
  }
})

test('camera damping after release uses the idle budget; live furniture still uses the input budget', async () => {
  const scene = await mountedRooms('live', 'stacked')
  try {
    await scene.renderer.advanceFrames(2, 0.016)
    const advance = spyOn(scene.jobs[0]!, 'advance').mockReturnValue(false)
    useViewer.setState({ cameraDragging: true })
    for (let frame = 0; frame < 20; frame++) {
      scene.three.camera.position.x += 0.1 / (frame + 1)
      scene.three.camera.updateMatrixWorld()
      await scene.renderer.advanceFrames(1, 0.016)
      expect(advance).toHaveBeenLastCalledWith(8)
    }
    useViewer.setState({ cameraDragging: false })
    await scene.renderer.advanceFrames(1, 0.016)
    expect(advance).toHaveBeenLastCalledWith(8)
    useLiveTransforms.getState().set('item_unrelated', { position: [1, 0, 0], rotation: 0 })
    await scene.renderer.advanceFrames(1, 0.016)
    expect(advance).toHaveBeenLastCalledWith(3)
    useLiveTransforms.getState().clear('item_unrelated')
    await scene.renderer.advanceFrames(1, 0.016)
    expect(advance).toHaveBeenLastCalledWith(8)
    advance.mockRestore()
  } finally {
    useLiveTransforms.getState().clear('item_unrelated')
    await scene.close()
  }
})

// Model the DOM capture/target/bubble path with native event listeners, without a browser.
class InputTarget {
  private capture = new EventTarget()
  private bubble = new EventTarget()
  constructor(private parent?: InputTarget) {}

  private phase(options?: boolean | EventListenerOptions) {
    return (typeof options === 'boolean' ? options : options?.capture) ? this.capture : this.bubble
  }

  addEventListener(...args: Parameters<EventTarget['addEventListener']>) {
    this.phase(args[2]).addEventListener(...args)
  }

  removeEventListener(...args: Parameters<EventTarget['removeEventListener']>) {
    this.phase(args[2]).removeEventListener(...args)
  }

  dispatchEvent(event: Event) {
    let stopped = false
    const stop = event.stopPropagation.bind(event)
    const stopImmediate = event.stopImmediatePropagation.bind(event)
    event.stopPropagation = () => {
      stopped = true
      stop()
    }
    event.stopImmediatePropagation = () => {
      stopped = true
      stopImmediate()
    }
    const path: InputTarget[] = []
    for (let target: InputTarget | undefined = this; target; target = target.parent)
      path.push(target)
    for (const target of [...path].reverse()) {
      target.capture.dispatchEvent(event)
      if (stopped) return !event.defaultPrevented
    }
    for (const target of path) {
      target.bubble.dispatchEvent(event)
      if (stopped || !event.bubbles) break
    }
    return !event.defaultPrevented
  }
}

function inputEvent(type: string, properties: { pointerId?: number; code?: string } = {}) {
  return Object.assign(new Event(type, { bubbles: true }), properties)
}

function inputDom() {
  const win = new InputTarget()
  const doc = new InputTarget(win)
  const canvas = new InputTarget(doc)
  Object.assign(globalThis, {
    addEventListener: win.addEventListener.bind(win),
    removeEventListener: win.removeEventListener.bind(win),
    document: doc,
  })
  return { win, doc, canvas }
}

test.each(['pointerup', 'pointercancel', 'blur', 'visibilitychange'])(
  '%s releases the daylight input budget even when a tool stops propagation',
  async (release: string) => {
    const { win, doc, canvas } = inputDom()
    // Like a tool committing in document capture, before the event can bubble to window.
    if (release.startsWith('pointer'))
      doc.addEventListener(release, (event) => event.stopImmediatePropagation(), true)
    const scene = await mountedRooms('live', 'stacked', undefined, canvas as never)
    try {
      await scene.renderer.advanceFrames(2, 0.016)
      const advance = spyOn(scene.jobs[0]!, 'advance').mockReturnValue(false)
      canvas.dispatchEvent(inputEvent('pointerdown', { pointerId: 7 }))
      await scene.renderer.advanceFrames(1, 0.016)
      expect(advance).toHaveBeenLastCalledWith(3)
      if (release === 'blur') win.dispatchEvent(new Event(release))
      else if (release === 'visibilitychange') {
        // Visibility is delivered to the document itself, independent of pointer propagation.
        doc.dispatchEvent(new Event(release))
      } else canvas.dispatchEvent(inputEvent(release, { pointerId: 7 }))
      await scene.renderer.advanceFrames(1, 0.016)
      expect(advance).toHaveBeenLastCalledWith(8)
      advance.mockRestore()
    } finally {
      await scene.close()
    }
  },
)

test.each(['KeyW', 'ArrowLeft', 'walk', 'drone'])(
  '%s navigation uses the active budget only while moving',
  async (navigation: string) => {
    const { canvas } = inputDom()
    const scene = await mountedRooms('live', 'stacked', undefined, canvas as never)
    try {
      await scene.renderer.advanceFrames(2, 0.016)
      const advance = spyOn(scene.jobs[0]!, 'advance').mockReturnValue(false)
      const firstPerson = navigation === 'walk' || navigation === 'drone'
      useViewer.setState({
        walkthroughMode: firstPerson,
        walkthroughMovement: navigation === 'drone' ? 'drone' : 'walk',
      })
      if (!firstPerson) canvas.dispatchEvent(inputEvent('keydown', { code: navigation }))
      for (let frame = 0; frame < 5; frame++) {
        scene.three.camera.position.x += 0.1
        scene.three.camera.rotateY(0.01)
        scene.three.camera.updateMatrixWorld()
        await scene.renderer.advanceFrames(1, 0.016)
        expect(advance).toHaveBeenLastCalledWith(3)
      }
      if (!firstPerson) {
        canvas.dispatchEvent(inputEvent('keyup', { code: navigation }))
        // Camera controls may still report dragging while release damping moves the camera.
        useViewer.setState({ cameraDragging: true })
        scene.three.camera.position.x += 0.01
        scene.three.camera.updateMatrixWorld()
      }
      await scene.renderer.advanceFrames(1, 0.016)
      expect(advance).toHaveBeenLastCalledWith(8)
      advance.mockRestore()
    } finally {
      await scene.close()
    }
  },
)

test.each(['window', 'door'])(
  'an unloaded scripted %s does not block rooms, but a loaded dirty opening does',
  async (kind: string) => {
    const scene = await mountedRooms('live', 'stacked')
    try {
      await scene.renderer.advanceFrames(20, 0.016)
      const id = `${kind}_rooms_0`
      const object = scene.objects.get(id)!
      patchNode(id, { source: { manifest: {} } })
      useScene.getState().markDirty(id as never)
      patchNode('wall_rooms_1', { height: 3.2 })
      await scene.renderer.advanceFrames(2, 0.016)
      expect(scene.inputs).toHaveLength(2)
      const artifact = new Group()
      artifact.userData = { scriptedModel: true, itemModelSettled: true }
      object.add(artifact)
      expect(roomGeometryBusy()).toBe(true)
      useScene.getState().clearDirty(id as never)
      expect(roomGeometryBusy()).toBe(false)
    } finally {
      await scene.close()
    }
  },
)

test('late baked component feeds invalidate rooms and install their emitter materials', async () => {
  const scene = await mountedRooms('baked', 'stacked')
  const lamp = new Mesh(
    new BoxGeometry(0.1, 0.1, 0.1),
    new MeshStandardMaterial({ emissive: '#fff' }),
  )
  const identity = new Map([['item_late_baked', lamp]])
  const items: GlbInteractiveItem[] = [
    {
      pascalId: 'item_late_baked',
      label: 'Lamp',
      height: 1,
      interactive: {
        controls: [{ kind: 'toggle', label: 'Power' }],
        effects: [{ kind: 'light', color: '#fff', offset: [0, 0, 0], intensityRange: [0, 2] }],
      },
    },
  ]
  const source = {
    whiteBalance: new Vector3(1, 1, 1),
    skyRadiance: () => vec3(1),
    reflectionRadiance: () => vec3(1),
    fogRadiance: () => vec3(1),
    environmentNode: vec3(1),
    fogStart: 50,
    fogEnd: 100,
  } as never
  const tree = (items: GlbInteractiveItem[]) =>
    createElement(
      'primitive',
      { object: scene.root },
      createElement(Rooms),
      createElement(SceneAtmosphere, { source }),
      createElement(GlbInteractive, { items, identity, actions: {} }),
    )
  try {
    scene.root.add(lamp)
    await scene.renderer.update(tree([]))
    await scene.renderer.advanceFrames(10, 0.016)
    const count = scene.inputs.length
    await scene.renderer.update(tree(items))
    await scene.renderer.advanceFrames(10, 0.016)
    expect(scene.inputs).toHaveLength(count + 1)
    expect(lamp.material.userData.daylightLampMaterial).toBe(true)
  } finally {
    await scene.close()
  }
})

test('animated glazed openings are sampled closed and their displayed pose is restored', async () => {
  const scene = await mountedRooms('live', 'stacked')
  try {
    for (const kind of ['door', 'window'] as const) {
      const node =
        kind === 'door'
          ? coreSchemas.DoorNode.parse({
              id: 'door_rest',
              doorType: 'french',
              swingAngle: 0.7,
              segments: coreSchemas.FRENCH_DOOR_SEGMENTS,
            })
          : coreSchemas.WindowNode.parse({
              id: 'window_rest',
              windowType: 'casement',
              operationState: 0.6,
            })
      const object = node.type === 'door' ? buildDoorDraft(node) : buildWindowDraft(node)
      scene.root.add(object)
      sceneRegistry.nodes.set(node.id, object)
      sceneRegistry.byType[kind]!.add(node.id)
      useScene.setState({ nodes: { ...useScene.getState().nodes, [node.id]: node } })
      object.updateWorldMatrix(true, true)
      const pose = transforms(object)
      const glassBox = () => {
        const inverse = object.matrixWorld.clone().invert(),
          box = new Box3()
        object.traverse((part) => {
          if (!(part instanceof Mesh) || part.userData.slotId !== 'glass') return
          part.geometry.computeBoundingBox()
          box.union(
            part.geometry
              .boundingBox!.clone()
              .applyMatrix4(inverse.clone().multiply(part.matrixWorld)),
          )
        })
        return box
      }
      const moving = glassBox()
      const restore = restRoomOpenings()
      const rest = glassBox()
      restore()
      expect(transforms(object)).toEqual(pose)
      expect(rest.isEmpty()).toBe(false)
      expect(rest.getSize(new Vector3()).z).toBeLessThan(moving.getSize(new Vector3()).z)
      // The hook must invoke the rest-pose reader as well, without persisting it.
      await scene.renderer.advanceFrames(10, 0.016)
      expect(transforms(object)).toEqual(pose)
      const input = scene.snapshots.at(-1)
      expect(
        new Box3().setFromObject(input.openings.at(-1).object).getSize(new Vector3()).z,
      ).toBeLessThan(new Box3().setFromObject(object).getSize(new Vector3()).z)
      sceneRegistry.nodes.delete(node.id)
      sceneRegistry.byType[kind]!.delete(node.id)
      scene.root.remove(object)
    }
  } finally {
    await scene.close()
  }
})

test('level removal preserves committed offsets until the replacement commits', async () => {
  const scene = await mountedRooms('live', 'stacked')
  try {
    await scene.renderer.advanceFrames(20, 0.016)
    const before = Array.from(daylightRooms.map.levelData)
    const nodes = { ...useScene.getState().nodes }
    delete nodes.level_rooms_0
    sceneRegistry.byType.level!.delete('level_rooms_0')
    sceneRegistry.nodes.delete('level_rooms_0')
    useScene.setState({ nodes })
    await scene.renderer.advanceFrames(2, 0.016)
    const job = scene.jobs.at(-1)!
    const advance = spyOn(job, 'advance').mockReturnValue(false)
    await scene.renderer.advanceFrames(3, 0.016)
    expect(Array.from(daylightRooms.map.levelData)).toEqual(before)
    advance.mockRestore()
    await scene.renderer.advanceFrames(20, 0.016)
    expect(daylightRooms.levels).toHaveLength(1)
  } finally {
    await scene.close()
  }
})

test('live to baked switches door state only at commit, before sky sampling', async () => {
  const scene = await mountedRooms('live', 'stacked')
  try {
    await scene.renderer.advanceFrames(20, 0.016)
    expect(daylightRooms.portals.filter((p) => p.doorId).length).toBeGreaterThan(0)
    expect(daylightRooms.portals.filter((p) => p.doorId).every((p) => p.gain < 1)).toBe(true)
    for (const [id, object] of scene.objects) {
      object.userData.kind = useScene.getState().nodes[id as never]?.type
      object.userData.pascalId = id
    }
    sceneRegistry.clear()
    useScene.setState({ nodes: {}, dirtyNodes: new Set() })
    await scene.renderer.advanceFrames(2, 0.016)
    const job = scene.jobs.at(-1)!
    const advance = spyOn(job, 'advance').mockReturnValue(false)
    await scene.renderer.advanceFrames(3, 0.016)
    expect(daylightRooms.portals.filter((p) => p.doorId).every((p) => p.gain < 1)).toBe(true)
    advance.mockRestore()
    let adopted = 0
    const adopt = spyOn(daylightRooms as any, 'adopt').mockImplementation(function (
      this: any,
      next: any,
    ) {
      expect(next.portals.filter((p: any) => p.doorId).length).toBeGreaterThan(0)
      expect(next.portals.filter((p: any) => p.doorId).every((p: any) => p.gain === 1)).toBe(true)
      adopted++
      adopt.mockRestore()
      this.adopt(next)
    })
    await scene.renderer.advanceFrames(20, 0.016)
    expect(adopted).toBe(1)
    expect(daylightRooms.portals.filter((p) => p.doorId).every((p) => p.gain === 1)).toBe(true)
  } finally {
    await scene.close()
  }
})

test('suspended frames and level motion cannot bypass busy geometry before the cap', async () => {
  const scene = await mountedRooms('live', 'stacked')
  try {
    useScene.setState({ dirtyNodes: new Set(['wall_rooms_0' as never]) })
    await scene.renderer.advanceFrames(2, 0.016)
    expect(scene.inputs).toHaveLength(0)
    await scene.renderer.advanceFrames(4, 0.1)
    scene.levels[0]!.position.y += 1
    await scene.renderer.advanceFrames(1, 0.1)
    await scene.renderer.advanceFrames(8, 0.1)
    expect(scene.inputs).toHaveLength(0)
    await scene.renderer.advanceFrames(2, 0.1)
    expect(scene.inputs).toHaveLength(0)
    useScene.setState({ dirtyNodes: new Set() })
    await scene.renderer.advanceFrames(4, 0.1)
    expect(scene.inputs).toHaveLength(1)
  } finally {
    await scene.close()
  }
})

/** A 136 m² room beside a second house, using the actual opening/wall producers. */
function editRoomFixture() {
  const root = new Group()
  const objects = new Map<string, Group | Mesh>()
  const nodes: Record<string, coreSchemas.AnyNode> = {}
  const levels: Group[] = []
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
    levels.push(floor)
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
      if (side === 0) {
        const window = coreSchemas.WindowNode.parse({
          id: `window_edit_${house}`,
          parentId: wall.id,
          wallId: wall.id,
          position: [3, 1.5, 0],
          width: 1.2,
          height: 1.2,
          rollerShutter: 'box',
        })
        wall.children.push(window.id)
        add(window, new Mesh(new BoxGeometry(), material), wallMesh)
      }
      if (side === 2) {
        const door = coreSchemas.DoorNode.parse({
          id: `door_edit_${house}`,
          parentId: wall.id,
          wallId: wall.id,
          position: [3, 1.05, 0],
        })
        wall.children.push(door.id)
        add(door, new Mesh(new BoxGeometry(), material), wallMesh)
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
  return { root, objects, levels, lamps: [], feed }
}

test.each([
  { edit: 'window', animation: 'idle' },
  { edit: 'window', animation: 'door swing' },
  { edit: 'window', animation: 'window roller' },
  { edit: 'window', animation: 'edited window roller' },
  { edit: 'door', animation: 'idle' },
  { edit: 'zone', animation: 'idle' },
  { edit: 'wall', animation: 'idle' },
  { edit: 'wall', animation: 'window roller' },
  { edit: 'paint', animation: 'idle' },
  { edit: 'window', animation: 'window paint' },
  { edit: 'wall', animation: 'wall paint' },
  { edit: 'window', animation: 'hidden level' },
] as const)(
  '$edit edit during $animation commits daylight once in a house-sized scene',
  async ({ edit, animation }) => {
    const restoreRegistry = coreSchemas.nodeRegistry._snapshot()
    for (const definition of builtinPlugin.nodes!)
      if (!coreSchemas.nodeRegistry.has(definition.kind))
        coreSchemas.nodeRegistry._register(definition)
    const scene = await mountedRooms('live', 'stacked', editRoomFixture)
    let frameTime = 0
    const animationClock = spyOn(scene.three.clock, 'getElapsedTime').mockImplementation(
      () => frameTime / 1000,
    )
    const tick = async () => {
      frameTime += 16
      if (animation === 'window roller' || animation === 'edited window roller')
        advanceWindowAnimations(frameTime)
      await scene.renderer.advanceFrames(1, 0.016)
    }
    try {
      await scene.renderer.update(
        createElement(
          'primitive',
          { object: scene.root },
          createElement(Rooms),
          createElement(WindowSystem),
          createElement(DoorAnimationSystem),
          createElement(DoorSystem),
          createElement(WallSystem),
        ),
      )
      for (let i = 0; i < 60 && scene.outputs.length === 0; i++) await tick()
      expect(scene.outputs).toHaveLength(1)
      if (animation === 'door swing')
        useInteractive.getState().startDoorAnimation('door_edit_1', {
          field: 'swingAngle',
          from: 0,
          to: 1,
          startedAt: null,
          durationMs: 3000,
          persist: false,
        })
      if (animation === 'window roller' || animation === 'edited window roller')
        useInteractive
          .getState()
          .startWindowAnimation(
            animation === 'edited window roller' ? 'window_edit_0' : 'window_edit_1',
            {
              field: 'rollerShutterOpen',
              from: 0,
              to: 1,
              startedAt: null,
              durationMs: 3000,
              persist: false,
            },
          )
      if (animation === 'hidden level') {
        const level = scene.levels[1]!
        const hidden = new Set<Group | Mesh>()
        level.traverse((object) => hidden.add(object as Group | Mesh))
        for (const [id, object] of scene.objects) {
          if (!hidden.has(object)) continue
          sceneRegistry.nodes.delete(id)
          sceneRegistry.byType[
            useScene.getState().nodes[id as coreSchemas.AnyNodeId]!.type
          ]?.delete(id)
        }
        level.removeFromParent()
        useScene.getState().markDirty('wall_edit_1_0')
        expect(sceneRegistry.nodes.has('wall_edit_1_0')).toBe(false)
      }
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
      } else if (edit === 'paint') {
        useScene.getState().updateNode('window_edit_0', { slots: { frame: '#ff0000' } })
        for (let i = 0; i < 40; i++) await tick()
        expect(scene.inputs).toHaveLength(1)
        expect(scene.outputs).toHaveLength(1)
        return
      } else if (edit === 'zone') {
        const session = zoneDefinition.floorplanAffordances!['move-vertex']!.start({
          node: nodes.zone_edit_0,
          nodes,
          payload: { vertexIndex: 0 },
          initialPlanPoint: [0, 0],
        } as never)
        await act(async () => {
          session.apply({ planPoint: [0.2, 0.2], modifiers })
        })
        expect(useScene.getState().dirtyNodes.has('zone_edit_0')).toBe(false)
      } else {
        await act(async () => {
          useScene.getState().updateNode('wall_edit_0_0', { height: 3.1 })
        })
      }
      expect(useLiveNodeOverrides.getState().overrides.size).toBe(0)
      expect(useLiveTransforms.getState().transforms.size).toBe(0)
      let readyFrame = -1
      let preparedFrame = -1
      let committedFrame = -1
      for (let frame = 0; frame < 60; frame++) {
        await tick()
        if (scene.outputs.length < 2) expect(areViewerFramesHeld()).toBe(false)
        if (readyFrame < 0 && !roomGeometryBusy()) readyFrame = frame
        if (preparedFrame < 0 && scene.inputs.length === 2) {
          preparedFrame = frame
          if (animation === 'window paint')
            useScene.getState().updateNode('window_edit_0', { slots: { frame: '#ff0000' } })
          if (animation === 'wall paint')
            useScene.getState().updateNode('wall_edit_0_0', { slots: { a: '#ff0000' } })
        }
        if (scene.outputs.length === 2) {
          committedFrame = frame
          break
        }
      }
      expect(readyFrame).toBeGreaterThanOrEqual(0)
      expect(preparedFrame).toBeGreaterThanOrEqual(readyFrame)
      // A producer event retains the pending 100 ms busy backoff.
      expect((preparedFrame - readyFrame) * 16).toBeLessThanOrEqual(116)
      expect(committedFrame).toBeGreaterThanOrEqual(0)
      expect(committedFrame).toBeLessThan(30)
      // Keep animating for the full three seconds after the normal edit path commits.
      for (let i = 0; i < 190; i++) await tick()
      expect(scene.inputs).toHaveLength(2)
      expect(scene.outputs).toHaveLength(2)
      expect(areViewerFramesHeld()).toBe(false)
    } finally {
      animationClock.mockRestore()
      await scene.close()
      restoreRegistry()
      const empty = daylightRooms.prepare({
        bounds: new Box3(),
        levels: [],
        zones: [],
        covers: [],
        walls: [],
        openings: [],
        lamps: [],
      })
      while (!empty.advance(Infinity)) {}
      empty.commit()
    }
  },
)

test('empty lamp feeds and imported item identities cannot cancel a live room build', async () => {
  const scene = await mountedRooms('live', 'stacked')
  const oldPool = useItemLightPool.getState()
  const emptyFeed = { lights: () => [], intensity: () => 0 }
  try {
    await scene.renderer.advanceFrames(2, 0.016)
    const job = scene.jobs[0]!
    const cancel = spyOn(job, 'cancel')
    const advance = spyOn(job, 'advance').mockReturnValue(false)
    try {
      lampFeeds.add(emptyFeed)
      notifyLampFeeds()
      useItemLightPool.setState({ registrations: new Map(oldPool.registrations) })
      const item = new Group(),
        importedLevel = new Group()
      importedLevel.userData = { kind: 'level', pascalId: 'asset_level' }
      item.add(importedLevel)
      scene.root.add(item)
      sceneRegistry.nodes.set('item_asset', item)
      sceneRegistry.byType.item!.add('item_asset')
      notifyRoomMaterialsChanged(item)
      useViewer.setState({ geometryRevision: useViewer.getState().geometryRevision + 1 })
      await scene.renderer.advanceFrames(5, 0.016)
      expect(cancel).not.toHaveBeenCalled()
      expect(scene.inputs).toHaveLength(1)
      lampFeeds.delete(emptyFeed)
      expect(cancel).not.toHaveBeenCalled()
      advance.mockRestore()
      await scene.renderer.advanceFrames(5, 0.016)
      expect(scene.outputs).toHaveLength(1)
    } finally {
      advance.mockRestore()
      cancel.mockRestore()
    }
  } finally {
    lampFeeds.delete(emptyFeed)
    useItemLightPool.setState(oldPool, true)
    await scene.close()
  }
})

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
    const budget = interacting ? 3 : 8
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
      expect(scene.inputs).toHaveLength(0)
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
        if (advance.mock.results.at(-1)?.value) expect(queuedTasks()).toHaveLength(0)
        // Every turn yields back to input/frames, and leaves the old result visible.
        expect(commit).not.toHaveBeenCalled()
        expect(daylightRooms.rooms).toBe(previousRooms)
        taskTime += 1 // event-loop overhead
        expect(taskTime).toBeLessThan(100)
      }
      expect(slices.length).toBeGreaterThanOrEqual(Math.ceil(40 / budget))
      expect(Math.max(...slices)).toBeLessThanOrEqual(budget)
      expect(advance.mock.results.at(-1)?.value).toBe(true)
      expect(requests).toContain('daylight-commit')
      expect(areViewerFramesHeld()).toBe(false)
      const completedAt = taskTime
      if (fps) taskTime = 1000 / fps
      // The first available frame publishes; no extra frame is needed per build slice.
      await scene.renderFrames(1, fps ? 1 / fps : 0.016)
      expect(commit).toHaveBeenCalledTimes(1)
      expect(scene.outputs).toHaveLength(1)
      expect(daylightRooms.rooms).not.toBe(previousRooms)
      expect(boundaryRooms).toBe(daylightRooms.rooms)
      expect(completedAt).toBeLessThan(100)
      expect(areViewerFramesHeld()).toBe(false)
      expect(queuedTasks()).toHaveLength(0)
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

test('interaction changes task budgets without rendering, and wheel input expires in wall time', async () => {
  const scene = await mountedRooms('live', 'stacked')
  try {
    runTask()
    await scene.renderFrames(2, 0.016)
    runTask()
    const advance = spyOn(scene.jobs[0]!, 'advance').mockReturnValue(false)
    runTask()
    expect(advance).toHaveBeenLastCalledWith(8)
    useViewer.setState({ inputDragging: true })
    runTask()
    expect(advance).toHaveBeenLastCalledWith(3)
    useViewer.setState({ inputDragging: false })
    scene.canvasEvents.dispatchEvent(new Event('wheel'))
    runTask()
    expect(advance).toHaveBeenLastCalledWith(3)
    taskTime += 101
    runTask()
    expect(advance).toHaveBeenLastCalledWith(8)
    advance.mockRestore()
  } finally {
    await scene.close()
  }
})

test('busy backoff survives rendered frames and resumes only after producers are idle', async () => {
  const scene = await mountedRooms('live', 'stacked')
  try {
    useScene.setState({ dirtyNodes: new Set(['wall_rooms_0' as never]) })
    runTask()
    await scene.renderFrames(2, 0.016)
    runTask()
    const waiting = queuedTasks()[0]!
    expect(waiting.due - taskTime).toBe(100)
    for (let i = 0; i < 5; i++) await scene.renderFrames(1, 0.016)
    expect(queuedTasks()[0]).toBe(waiting)
    expect(runTask()).toBe(false)
    useScene.setState({ dirtyNodes: new Set() })
    expect(queuedTasks()[0]).toBe(waiting)
    taskTime += 100
    drainTasks()
    expect(scene.inputs).toHaveLength(1)
    await scene.renderFrames(1, 0.5)
    expect(scene.outputs).toHaveLength(1)
  } finally {
    await scene.close()
  }
})

test('a mid-task edit cancels the old build, and unmount cancels the queued continuation', async () => {
  const scene = await mountedRooms('live', 'stacked')
  let closed = false
  try {
    runTask()
    await scene.renderFrames(2, 0.016)
    runTask()
    const old = scene.jobs[0]!
    const advance = spyOn(old, 'advance').mockReturnValue(false)
    const cancel = spyOn(old, 'cancel')
    const commit = spyOn(old, 'commit')
    runTask()
    expect(advance).toHaveBeenCalledTimes(1)
    patchNode('window_rooms_0', { width: 4 })
    expect(cancel).toHaveBeenCalledTimes(1)
    await scene.renderFrames(1, 0.016)
    drainTasks()
    expect(advance).toHaveBeenCalledTimes(1)
    expect(commit).not.toHaveBeenCalled()
    expect(scene.jobs).toHaveLength(2)
    await scene.renderFrames(1, 0.5)
    expect(scene.outputs).toHaveLength(1)
    patchNode('window_rooms_0', { width: 5 })
    runTask()
    await scene.renderFrames(2, 0.016)
    runTask()
    const next = scene.jobs[2]!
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
    if (!closed) await scene.close()
  }
})

test.each(['store event', 'rebuild before queue clears'])(
  'busy geometry publishes at the two-second cap, sleeps, then rebuilds once on settling: %s',
  async (event) => {
    const scene = await mountedRooms('live', 'stacked')
    try {
      await scene.renderer.advanceFrames(12, 0.016)
      clock.mockImplementation(() => taskTime)
      patchNode('wall_rooms_0', { height: 4 })
      useScene.setState({ dirtyNodes: new Set(['wall_rooms_0' as never]) })
      const start = taskTime
      await scene.renderFrames(2, 0.016)
      drainTasks()
      taskTime = start + 1900
      drainTasks()
      expect(scene.inputs).toHaveLength(1)
      taskTime = start + 2000
      drainTasks()
      await scene.renderFrames(1, 0.016)
      expect(scene.inputs).toHaveLength(2)
      expect(scene.outputs).toHaveLength(2)
      expect(roomGeometryBusy()).toBe(true)
      expect(queuedTasks()).toHaveLength(0)
      taskTime += 10000
      drainTasks()
      expect(queuedTasks()).toHaveLength(0)
      expect(scene.inputs).toHaveLength(2)
      if (event === 'store event') useScene.setState({ dirtyNodes: new Set() })
      else {
        // A different queued producer broadcasts before removing its pending entry.
        notifyNodeGeometryRebuilt('wall_rooms_1')
        useScene.getState().dirtyNodes.clear()
      }
      expect(queuedTasks()).toHaveLength(1)
      drainTasks()
      for (let i = 0; i < 3; i++) {
        await scene.renderFrames(1, 0.016)
        drainTasks()
      }
      expect(scene.outputs).toHaveLength(3)
      drainTasks()
      expect(queuedTasks()).toHaveLength(0)
      expect(areViewerFramesHeld()).toBe(false)
    } finally {
      await scene.close()
    }
  },
)

test('an edit cancels a staged result before its frame can publish it', async () => {
  const scene = await mountedRooms('live', 'stacked')
  try {
    runTask()
    await scene.renderFrames(2, 0.016)
    drainTasks()
    const staged = scene.jobs[0]!
    const cancel = spyOn(staged, 'cancel')
    const commit = spyOn(staged, 'commit')
    patchNode('window_rooms_0', { width: 5 })
    await scene.renderFrames(1, 0.5)
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(commit).not.toHaveBeenCalled()
    expect(scene.outputs).toHaveLength(0)
    drainTasks()
    await scene.renderFrames(1, 0.5)
    expect(scene.outputs).toHaveLength(1)
  } finally {
    await scene.close()
  }
})

test.each(['flush before renderer', 'renderer before flush'])(
  'deferred updateNode snapshots rebuilt walls with rAF ordering: %s',
  async (order) => {
    const restoreRegistry = coreSchemas.nodeRegistry._snapshot()
    for (const definition of builtinPlugin.nodes!)
      if (!coreSchemas.nodeRegistry.has(definition.kind))
        coreSchemas.nodeRegistry._register(definition)
    const scene = await mountedRooms('live', 'stacked', editRoomFixture)
    try {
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
      await scene.renderer.advanceFrames(30, 0.016)
      expect(scene.outputs).toHaveLength(1)
      const before = scene.inputs.length
      const edit = () => useScene.getState().updateNode('wall_edit_0_0', { height: 4.5 })
      if (order === 'flush before renderer') {
        edit()
        expect(useScene.getState().dirtyNodes.has('wall_edit_0_0')).toBe(false)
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
      // No tasks can snapshot pre-edit meshes, including between the rAF dirty flush
      // and the wall producer's next useFrame callback.
      drainTasks()
      for (let i = 0; i < 40 && scene.outputs.length < 2; i++)
        await scene.renderer.advanceFrames(1, 0.016)
      expect(scene.outputs).toHaveLength(2)
      const snapshot = scene.snapshots.at(-1)
      const wall = snapshot.walls.find(
        ({ object }: any) =>
          object.userData.roomSourceId === scene.objects.get('wall_edit_0_0')!.uuid,
      )
      expect(new Box3().setFromObject(wall.object).max.y).toBeCloseTo(4.5)
    } finally {
      await scene.close()
      restoreRegistry()
    }
  },
)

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
    const snapshot = scene.snapshots.at(-1)
    const copied = snapshot.walls.find(
      ({ object }: any) => object.userData.roomSourceId === wall.children[0]!.uuid,
    )
    expect(new Box3().setFromObject(copied.object).max.y).toBeCloseTo(
      new Box3().setFromObject(wall.children[0]!).max.y,
    )
  } finally {
    await scene.close()
  }
})

test('a hosted cutter move invalidates its room even though the wall node is unchanged', async () => {
  const scene = await mountedRooms('live', 'stacked')
  let stop = () => {}
  try {
    await scene.renderer.advanceFrames(12, 0.016)
    const cutter = coreSchemas.ItemNode.parse({
      id: 'item_room_cutter',
      parentId: 'wall_rooms_0',
      position: [1, 1, 0],
      asset: {
        id: 'cut',
        name: 'Cut',
        category: 'test',
        thumbnail: '',
        src: 'https://example.invalid/cut.glb',
        dimensions: [1, 1, 1],
      },
      source: {
        kind: 'script',
        script: 'a'.repeat(64),
        artifact: 'b'.repeat(64),
        manifest: {
          bounds: { min: [-1, -1, -1], max: [1, 1, 1] },
          triangles: 12,
          cutters: [
            {
              host: 'mounted',
              polygon: [
                [-1, -1],
                [1, -1],
                [1, 1],
                [-1, 1],
              ],
              minY: -1,
              maxY: 1,
            },
          ],
        },
      },
    })
    useScene.setState({ nodes: { ...useScene.getState().nodes, [cutter.id]: cutter } })
    stop = initializeObjectCutInvalidation()
    useScene.setState({ dirtyNodes: new Set() })
    await scene.renderer.advanceFrames(12, 0.016)
    const before = scene.outputs.length
    const wall = useScene.getState().nodes.wall_rooms_0
    patchNode(cutter.id, { position: [2, 1, 0] })
    expect(useScene.getState().nodes.wall_rooms_0).toBe(wall)
    expect(useScene.getState().dirtyNodes.has('wall_rooms_0')).toBe(true)
    scene.objects.get('wall_rooms_0')!.scale.y *= 1.5
    useScene.setState({ dirtyNodes: new Set() })
    await scene.renderer.advanceFrames(12, 0.016)
    expect(scene.outputs).toHaveLength(before + 1)
    const copied = scene.snapshots
      .at(-1)
      .walls.find(
        ({ object }: any) =>
          object.userData.roomSourceId === scene.objects.get('wall_rooms_0')!.children[0]!.uuid,
      )
    expect(new Box3().setFromObject(copied.object).max.y).toBeCloseTo(
      new Box3().setFromObject(scene.objects.get('wall_rooms_0')!.children[0]!).max.y,
    )
  } finally {
    stop()
    await scene.close()
  }
})

test.each(['document edit', 'live preview'])(
  'only a tracked room shape rebuild cancels a job in flight: %s',
  async (edit) => {
    const scene = await mountedRooms('live', 'stacked')
    try {
      await scene.renderer.advanceFrames(12, 0.016)
      if (edit === 'document edit') patchNode('window_rooms_0', { width: 4 })
      else {
        useLiveNodeOverrides.setState({
          overrides: new Map([['window_rooms_0', { width: 4 }]]) as never,
        })
        useLiveNodeOverrides.setState({ overrides: new Map() })
      }
      useScene.setState({ dirtyNodes: new Set() })
      await scene.renderFrames(1, 0.016)
      taskTime += 100
      runTask()
      expect(scene.jobs).toHaveLength(2)
      const job = scene.jobs.at(-1)!
      const advance = spyOn(job, 'advance').mockReturnValue(false)
      const cancel = spyOn(job, 'cancel')
      notifyNodeGeometryRebuilt('window_rooms_1')
      notifyNodeGeometryRebuilt('window_rooms_0', false)
      expect(cancel).not.toHaveBeenCalled()
      notifyNodeGeometryRebuilt('window_rooms_0')
      expect(cancel).toHaveBeenCalledTimes(1)
      drainTasks()
      expect(scene.jobs).toHaveLength(2)
      await scene.renderFrames(1, 0.016)
      drainTasks()
      await scene.renderFrames(1, 0.016)
      expect(scene.outputs).toHaveLength(2)
      advance.mockRestore()
    } finally {
      await scene.close()
    }
  },
)

test('tasks between animated level frames never prepare until a stable producer frame', async () => {
  const scene = await mountedRooms('live', 'stacked')
  try {
    await scene.renderer.advanceFrames(12, 0.016)
    patchNode('wall_rooms_0', { height: 4 })
    for (let i = 0; i < 10; i++) {
      scene.levels[0]!.position.y += 0.25
      await scene.renderFrames(1, 0.016)
      drainTasks()
      expect(scene.inputs).toHaveLength(1)
    }
    await scene.renderFrames(1, 0.016)
    drainTasks()
    expect(scene.inputs).toHaveLength(2)
    await scene.renderFrames(1, 0.016)
    expect(scene.outputs).toHaveLength(2)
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

test('idle helper and gizmo container changes schedule no tasks, material scans or frames', async () => {
  const scene = await mountedRooms('live', 'stacked')
  const requests: string[] = []
  const stop = subscribeViewerFrameRequests((reason) => requests.push(reason))
  try {
    await scene.renderer.advanceFrames(12, 0.016)
    requests.length = 0
    const traverse = spyOn(scene.three.scene, 'traverse')
    const helper = new Group()
    helper.add(new Group(), new Mesh(new BoxGeometry(), new MeshBasicMaterial()))
    scene.root.add(helper)
    scene.root.remove(helper)
    expect(queuedTasks()).toHaveLength(0)
    expect(requests).toEqual([])
    expect(traverse).not.toHaveBeenCalled()
    traverse.mockRestore()
  } finally {
    stop()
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
