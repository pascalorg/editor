import { describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  BuildingNode,
  DoorNode,
  ItemNode,
  LevelNode,
  WallNode,
  ZoneNode,
} from '@pascal-app/core'
import { isRoomIsolationShortcut, resolveRoomIsolationTarget } from './use-keyboard'

function makeTwoRoomNodes() {
  const building = BuildingNode.parse({ id: 'building_kb', children: ['level_kb0', 'level_kb1'] })
  const lv0 = LevelNode.parse({
    id: 'level_kb0',
    parentId: building.id,
    level: 0,
    children: [
      'zone_living',
      'zone_bedroom',
      'wall_left',
      'wall_shared',
      'door_shared',
      'item_in_living',
      'item_outside',
    ],
  })
  const lv1 = LevelNode.parse({
    id: 'level_kb1',
    parentId: building.id,
    level: 1,
    children: ['zone_upper'],
  })
  const zoneLiving = ZoneNode.parse({
    id: 'zone_living',
    parentId: lv0.id,
    name: 'Living',
    polygon: [
      [0, 0],
      [5, 0],
      [5, 4],
      [0, 4],
    ],
  })
  const zoneBedroom = ZoneNode.parse({
    id: 'zone_bedroom',
    parentId: lv0.id,
    name: 'Bedroom',
    polygon: [
      [5, 0],
      [10, 0],
      [10, 4],
      [5, 4],
    ],
  })
  const zoneUpper = ZoneNode.parse({
    id: 'zone_upper',
    parentId: lv1.id,
    name: 'Upper',
    polygon: [
      [0, 0],
      [5, 0],
      [5, 4],
      [0, 4],
    ],
  })
  const wallLeft = WallNode.parse({
    id: 'wall_left',
    parentId: lv0.id,
    start: [0, 0],
    end: [0, 4],
  })
  const wallShared = WallNode.parse({
    id: 'wall_shared',
    parentId: lv0.id,
    start: [5, 0],
    end: [5, 4],
  })
  const doorShared = DoorNode.parse({
    id: 'door_shared',
    parentId: wallShared.id,
    wallId: wallShared.id,
    position: [2, 0, 0],
    width: 1,
  })
  const itemInLiving = ItemNode.parse({
    id: 'item_in_living',
    parentId: lv0.id,
    position: [2, 0, 2],
    asset: {
      id: 'sofa',
      category: 'furniture',
      name: 'Sofa',
      dimensions: [2, 0.8, 1],
      src: '/sofa.glb',
      thumbnail: '/sofa.png',
    },
  })
  const itemOutside = ItemNode.parse({
    id: 'item_outside',
    parentId: lv0.id,
    position: [25, 0, 25],
    asset: {
      id: 'bench',
      category: 'furniture',
      name: 'Bench',
      dimensions: [1.5, 0.5, 0.5],
      src: '/bench.glb',
      thumbnail: '/bench.png',
    },
  })
  return Object.fromEntries(
    [
      building,
      lv0,
      lv1,
      zoneLiving,
      zoneBedroom,
      zoneUpper,
      wallLeft,
      wallShared,
      doorShared,
      itemInLiving,
      itemOutside,
    ].map((n) => [n.id, n]),
  ) as Record<string, AnyNode>
}

describe('Blender `/` room isolation shortcut resolution', () => {
  test('matches unshifted Slash, literal `/`, and NumpadDivide without modifiers or repeats', () => {
    expect(
      isRoomIsolationShortcut({
        key: '/',
        code: 'Slash',
        metaKey: false,
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
        repeat: false,
      }),
    ).toBe(true)
    expect(
      isRoomIsolationShortcut({
        key: '/',
        code: 'NumpadDivide',
        metaKey: false,
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
        repeat: false,
      }),
    ).toBe(true)
    expect(
      isRoomIsolationShortcut({
        key: '?',
        code: 'Slash',
        metaKey: false,
        ctrlKey: false,
        altKey: false,
        shiftKey: true,
        repeat: false,
      }),
    ).toBe(false)
    expect(
      isRoomIsolationShortcut({
        key: '/',
        code: 'Slash',
        metaKey: true,
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
        repeat: false,
      }),
    ).toBe(false)
  })

  test('resolves directly selected zone first over editorRoom fallback', () => {
    const nodes = makeTwoRoomNodes()
    expect(
      resolveRoomIsolationTarget({
        nodes,
        selection: { zoneId: 'zone_bedroom', selectedIds: [], levelId: 'level_kb0' },
        editorRoom: { zoneId: 'zone_living', levelId: 'level_kb0' },
      }),
    ).toBe('zone_bedroom')
  })

  test('resolves selected item or exterior wall to its containing room', () => {
    const nodes = makeTwoRoomNodes()
    expect(
      resolveRoomIsolationTarget({
        nodes,
        selection: { zoneId: null, selectedIds: ['item_in_living'], levelId: 'level_kb0' },
        editorRoom: null,
      }),
    ).toBe('zone_living')
    expect(
      resolveRoomIsolationTarget({
        nodes,
        selection: { zoneId: null, selectedIds: ['wall_left'], levelId: 'level_kb0' },
        editorRoom: null,
      }),
    ).toBe('zone_living')
  })

  test('prefers active adjacent room when a shared wall or shared door is selected', () => {
    const nodes = makeTwoRoomNodes()
    expect(
      resolveRoomIsolationTarget({
        nodes,
        selection: { zoneId: null, selectedIds: ['wall_shared'], levelId: 'level_kb0' },
        editorRoom: { zoneId: 'zone_bedroom', levelId: 'level_kb0' },
      }),
    ).toBe('zone_bedroom')
    expect(
      resolveRoomIsolationTarget({
        nodes,
        selection: { zoneId: null, selectedIds: ['door_shared'], levelId: 'level_kb0' },
        editorRoom: { zoneId: 'zone_living', levelId: 'level_kb0' },
      }),
    ).toBe('zone_living')
  })

  test('falls back to editorRoom only when consistent with current selection, and returns null for outside objects', () => {
    const nodes = makeTwoRoomNodes()
    // Empty selection + consistent level -> uses editorRoom.
    expect(
      resolveRoomIsolationTarget({
        nodes,
        selection: { zoneId: null, selectedIds: [], levelId: 'level_kb0' },
        editorRoom: { zoneId: 'zone_living', levelId: 'level_kb0' },
      }),
    ).toBe('zone_living')

    // Empty selection + mismatched level -> returns null (does not consume `/`).
    expect(
      resolveRoomIsolationTarget({
        nodes,
        selection: { zoneId: null, selectedIds: [], levelId: 'level_kb1' },
        editorRoom: { zoneId: 'zone_living', levelId: 'level_kb0' },
      }),
    ).toBeNull()

    // Selected exterior object -> returns null instead of isolating a stale editorRoom.
    expect(
      resolveRoomIsolationTarget({
        nodes,
        selection: { zoneId: null, selectedIds: ['item_outside'], levelId: 'level_kb0' },
        editorRoom: { zoneId: 'zone_living', levelId: 'level_kb0' },
      }),
    ).toBeNull()
  })
})
