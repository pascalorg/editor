import { expect, test } from 'bun:test'
import {
  type AnyNode,
  BuildingNode,
  type EnclosureContribution,
  LevelNode,
  RoofNode,
  sceneRegistry,
  WallNode,
} from '@pascal-app/core'
import * as THREE from 'three'
import type { StructuralRecord } from '../../../engine/portal-graph'
import useViewer from '../../../store/use-viewer'
import { addStoreyCells } from '../portal-room-certificate'
import {
  culled,
  graph,
  isolateCullTests,
  loadBuilt,
  makeItem,
  makeRoom,
  mountItem,
  type Ring,
  square,
} from './__tests__/cull-scene.fixture'
import { declare } from './__tests__/furnishing.fixture'
import { isEligibleInteriorCullNode } from './eligibility'
import { enclosedFloorRoom, interiorDecorRoom, isInteriorDecor } from './enclosing-rooms'
import { createInteriorCullController } from './frame-controller'
import { declaredMaxExtent, isBelowSlabFurnishing, isStaticFurnishing } from './furnishings'
import { addLevelCells } from './level-cells'
import { getLevelCullMetadata } from './level-metadata'
import { isEnvelopeProp } from './storey-envelopes'

isolateCullTests()

type PluginRoom = Extract<EnclosureContribution, { part: 'room' }>

/** A kind of room that keeps its outline where no built-in does, and says `facts` of itself. */
const declareRoom = (facts: Partial<PluginRoom>) =>
  declare('lot:room', {
    encloses: (node) => ({
      part: 'room',
      polygon: (node as unknown as { outline: Ring }).outline,
      holes: [],
      open: false,
      floored: true,
      ...facts,
    }),
  })

const pluginNode = (id: string, type: string, parentId: string, fields: object) =>
  ({ id, type, parentId, visible: true, children: [], ...fields }) as unknown as AnyNode

const tower = BuildingNode.parse({ id: 'building_plugin' })
const level = LevelNode.parse({ id: 'level_plugin', parentId: tower.id, level: 0, height: 3 })
const prop = makeItem('item_prop', level.id, [0.5, 0.5, 0.5], { position: [1, 0, 1] })
const storey = (...nodes: AnyNode[]) =>
  graph(tower, level, RoofNode.parse({ id: 'roof_plugin', parentId: level.id }), ...nodes)

/** What every reader of a storey's rooms makes of this one. */
function readRooms(nodes: ReturnType<typeof storey>) {
  const meta = getLevelCullMetadata(nodes)
  const id = (room: ReturnType<typeof interiorDecorRoom> | undefined) => (room ? room.id : room)
  const box = new THREE.Box3(new THREE.Vector3(0.5, 0, 0.5), new THREE.Vector3(1.5, 1, 1.5))
  const cells = [true, false].map((walk) => {
    const records: StructuralRecord[] = []
    addLevelCells(records, level.id, nodes, useViewer.getState(), meta, true, walk)
    return records
  })
  const certified: StructuralRecord[] = []
  addStoreyCells(certified, new Map(), level, new THREE.Group(), nodes, meta)
  return {
    envelope: isEnvelopeProp(prop, level.id, nodes),
    eligible: isEligibleInteriorCullNode(prop, nodes),
    decor: isInteriorDecor(prop, level.id, nodes),
    decorRoom: id(interiorDecorRoom(prop, level.id, nodes)),
    floorRoom: id(enclosedFloorRoom(box, level.id, nodes)),
    open: cells.map(([cell]) => cell?.kind === 'cell' && cell.open),
    cells,
    certified,
  }
}

const outlined = storey(pluginNode('room', 'lot:room', level.id, { outline: square(4) }), prop)

test('a room that keeps its outline in a field of its own proves only what it says', () => {
  declareRoom({})
  expect(readRooms(outlined)).toMatchObject({
    envelope: false,
    eligible: true,
    decorRoom: false,
    floorRoom: undefined,
    open: [true, true],
    certified: [{ id: 'room', bounds: [-4, 0, -4, 4, 3, 4] }],
  })
})

test('a room of a plugin that says as much as a built-in one is read the same everywhere', () => {
  declareRoom({ enclosed: true, ceiled: true })
  const builtin = storey(
    { ...makeRoom('zone_room', level.id, square(4)), id: 'room' } as AnyNode,
    prop,
  )
  const read = readRooms(outlined)
  expect(read).toEqual(readRooms(builtin))
  expect(read).toMatchObject({
    envelope: true,
    decor: true,
    decorRoom: 'room',
    floorRoom: 'room',
    open: [false, true],
  })
})

test('from far away and in Walk, the props of a plugin room are held and released', () => {
  const root = new THREE.Group()
  sceneRegistry.nodes.set(level.id, root)
  mountItem(prop, root)
  loadBuilt(outlined)
  const controller = createInteriorCullController()
  const from = (z: number) => {
    controller.update(new THREE.Vector3(0, 1, z), outlined)
    return culled(prop)
  }
  try {
    // Its kind is not known yet, so nothing is known to stand indoors. Not a node changes after.
    expect(from(120)).toEqual([false])
    declareRoom({ enclosed: true, ceiled: true })
    expect(from(120)).toEqual([true])
    expect(from(10)).toEqual([false])
    const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 500)
    camera.position.set(0, 1, 1)
    camera.updateMatrixWorld()
    useViewer.setState({ walkthroughMode: true })
    controller.update(camera, outlined)
    expect(culled(prop)).toEqual([false])
  } finally {
    controller.restoreAll()
  }
})

test('a room registered since is met by nodes that were read before it', () => {
  const rooms = () =>
    getLevelCullMetadata(outlined)
      .rooms.get(level.id)
      ?.map(({ id }) => id)
  const before = getLevelCullMetadata(outlined)
  expect(rooms()).toBeUndefined()
  expect(getLevelCullMetadata(outlined)).toBe(before)
  declareRoom({})
  expect(rooms()).toEqual(['room'])
})

test('a piece of furniture goes by what its kind says of it, and no further', () => {
  const chair = pluginNode('chair', 'lot:chair', level.id, { position: [1, 0, 1] })
  const nodes = storey(makeRoom('zone_room', level.id, square(4)), chair)
  const read = () => [
    isEnvelopeProp(chair, level.id, nodes),
    isInteriorDecor(chair, level.id, nodes),
    isStaticFurnishing(chair, level.id, nodes),
    isBelowSlabFurnishing(chair, level.id, nodes),
  ]
  let furnishing = {}
  expect(read()).toEqual([false, false, false, false])
  declare('lot:chair', { furnishes: () => furnishing })
  expect(read()).toEqual([false, false, false, false])
  const said = { indoor: true, onFloor: true, still: true, prop: 'decor', size: [1, 1, 1] } as const
  const cases: [facts: object, read: boolean[]][] = [
    [{ indoor: true }, [true, false, false, false]],
    [said, [true, true, true, true]],
    [{ ...said, size: undefined }, [true, false, false, false]],
    [{ ...said, prop: 'clutter' }, [true, false, true, true]],
    [{ ...said, still: false }, [true, true, false, true]],
    [{ ...said, animated: true }, [true, true, false, false]],
    [{ ...said, interactive: true }, [true, false, false, true]],
    [{ ...said, extent: 4 }, [true, false, true, true]],
    [{ ...said, extent: 6 }, [true, false, false, false]],
    [{ ...said, extent: 9 }, [false, false, false, false]],
  ]
  for (const [facts, expected] of cases) {
    furnishing = facts
    // The answers are kept with the nodes they were read from.
    const again = { ...nodes }
    expect([
      facts,
      [
        isEnvelopeProp(chair, level.id, again),
        isInteriorDecor(chair, level.id, again),
        isStaticFurnishing(chair, level.id, again),
        isBelowSlabFurnishing(chair, level.id, again),
      ],
    ]).toEqual([facts, expected])
  }
  furnishing = { size: [1, 2, 3] }
  expect(declaredMaxExtent(chair)).toBe(3)
})

test('an atrium that only hints at being outdoors is still a public space of its storey', () => {
  const spaces = (name: string, fields: object) => {
    const nodes = storey(makeRoom('zone_room', level.id, square(4), { name, ...fields }), prop)
    isEnvelopeProp(prop, level.id, nodes)
    const { publicSpaces, exterior, rooms, shafts } = getLevelCullMetadata(nodes).envelopes.get(
      level.id,
    )!
    return [publicSpaces, exterior, rooms, shafts].map((list) => list.length)
  }
  expect(spaces('Atrium', { occupancy: 'Balcony' })).toEqual([1, 0, 0, 1])
  expect(spaces('Atrium', { metadata: { role: 'outdoor' } })).toEqual([0, 1, 0, 0])
  expect(spaces('Lobby', { enclosureStatus: 'open' })).toEqual([1, 0, 0, 0])
  expect(spaces('Lobby', { occupancy: 'Balcony' })).toEqual([0, 1, 0, 0])
  expect(spaces('Suite', {})).toEqual([0, 0, 1, 0])
})

test('a plugin opening declaring open: true emits a conservative exterior aperture on its wall', () => {
  declare('lot:arch', {
    encloses: () => ({ part: 'opening', open: true }),
  })
  const wallN = {
    ...WallNode.parse({
      id: 'wall_n',
      parentId: level.id,
      start: [0, 0],
      end: [4, 0],
    }),
    children: ['arch_1' as never],
  }
  const wallE = WallNode.parse({ id: 'wall_e', parentId: level.id, start: [4, 0], end: [4, 4] })
  const wallS = WallNode.parse({ id: 'wall_s', parentId: level.id, start: [4, 4], end: [0, 4] })
  const wallW = WallNode.parse({ id: 'wall_w', parentId: level.id, start: [0, 4], end: [0, 0] })
  const arch = pluginNode('arch_1', 'lot:arch', wallN.id, {})
  const room = makeRoom('zone_room', level.id, square(4), {
    boundaryWallIds: [wallN.id, wallE.id, wallS.id, wallW.id],
  })
  const nodes = storey(wallN, wallE, wallS, wallW, arch, room)
  const records: StructuralRecord[] = []
  addLevelCells(
    records,
    level.id,
    nodes,
    useViewer.getState(),
    getLevelCullMetadata(nodes),
    false,
    false,
  )
  const portals = records.filter((record) => record.kind !== 'cell')
  expect(portals).toHaveLength(1)
  expect(portals[0]).toMatchObject({ kind: 'opening', from: room.id, openings: undefined })
})
