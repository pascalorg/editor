import { expect, test } from 'bun:test'
import {
  type AnyNode,
  BuildingNode,
  CabinetModuleNode,
  CabinetNode,
  ItemNode,
  LevelNode,
  ZoneNode,
} from '../schema'
import { readRooms, roomIssueScope } from './room-readings'

test('two runs made up alike are one design, whatever order their cabinets are stored in', () => {
  const run = (name: string, x: number, widths: readonly number[], order: readonly number[]) => {
    const id = `cabinet_${name}`
    const modules = widths.map((width, i) =>
      CabinetModuleNode.parse({
        id: `cabinet-module_${name}${i}`,
        parentId: id,
        position: [i, 0.1, 0],
        width,
      }),
    )
    const children = order.map((i) => modules[i]!.id)
    return [
      CabinetNode.parse({ id, parentId: 'level_a', position: [x, 0, 1], children }),
      ...modules,
    ]
  }
  const pieces = [
    ...run('a', 1, [0.4, 0.8], [0, 1]),
    ...run('b', 3, [0.4, 0.8], [1, 0]),
    ...run('c', 5, [0.8, 0.4], [0, 1]),
  ]
  const zone = ZoneNode.parse({
    id: 'zone_a',
    parentId: 'level_a',
    name: 'Kitchen',
    spaceRole: 'room',
    polygon: [
      [0, 0],
      [8, 0],
      [8, 4],
      [0, 4],
    ],
  })
  const children = [
    zone.id,
    ...pieces.flatMap((node) => (node.type === 'cabinet' ? [node.id] : [])),
  ]
  const level = LevelNode.parse({ id: 'level_a', parentId: 'building_a', level: 0, children })
  const building = BuildingNode.parse({ id: 'building_a', children: [level.id] })
  const nodes = Object.fromEntries(
    [building, level, zone, ...pieces].map((node) => [node.id, node as AnyNode]),
  )
  const [a, b, c] = readRooms(nodes)[0]!.pieces.map(({ design }) => design)
  expect(b).toBe(a!)
  expect(c).not.toBe(a!)
})

test('items that contain each other leave a room its issues to read', () => {
  const asset = {
    id: 'chair',
    name: 'Chair',
    category: 'furniture',
    thumbnail: '',
    src: '/items/chair.glb',
    dimensions: [1, 1, 1],
  }
  const nodes = {
    zone_a: ZoneNode.parse({
      id: 'zone_a',
      name: 'Kitchen',
      spaceRole: 'room',
      polygon: [
        [0, 0],
        [4, 0],
        [4, 4],
        [0, 4],
      ],
    }),
    item_a: ItemNode.parse({ id: 'item_a', parentId: 'item_b', asset, children: ['item_b'] }),
    item_b: ItemNode.parse({ id: 'item_b', parentId: 'item_a', asset, children: ['item_a'] }),
  }
  expect(roomIssueScope(nodes, 'Kitchen')).toEqual([
    { roomId: 'zone_a', room: 'Kitchen', nodeIds: ['zone_a'] },
  ])
})
