import { describe, expect, test } from 'bun:test'
import { BuildingNode, ItemNode, LevelNode, worldPoses } from '@pascal-app/core'
import { Color, Matrix4, Quaternion, Vector3 } from 'three'
import { vec3 } from 'three/tsl'
import { cpuNode } from './__tests__/node-cpu'
import {
  documentPose,
  PIECES_PER_ROOM,
  type Piece,
  packPieces,
  pieceHitNode,
  pieceOf,
} from './interior-parallax-furniture'
import type { Part } from './interior-parallax-shapes'

const item = (dimensions: [number, number, number], attachTo?: 'wall-side' | 'ceiling') =>
  ItemNode.parse({
    asset: {
      id: 'a',
      category: 'x',
      name: 'x',
      thumbnail: '',
      src: 'asset://a',
      dimensions,
      attachTo,
    },
  })
const at = (x: number, y: number, z: number, turned = 0) =>
  new Matrix4().compose(
    new Vector3(x, y, z),
    new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), turned),
    new Vector3(1, 1, 1),
  )
const WOOD = new Color(0.4, 0.2, 0.1)
const place = (size: [number, number, number], matrix = at(0, 0, 0)) => pieceOf(item(size), matrix)

describe('the pieces of a room', () => {
  test('are its furniture, standing where it stands', () => {
    const bed = place([3.2, 1.1, 2.3], at(4, 36, -2, 0.7))!
    expect(bed.foot.toArray()).toEqual([4, 36, -2])
    expect(bed.size).toEqual([3.2, 1.1, 2.3])
    expect(bed.yaw).toBeCloseTo(0.7, 6)
  })

  test('stand there by the document alone, on another piece, upstairs and in a turned building too', () => {
    const [turn, tableTurn, lampTurn] = [0.6, 0.4, 0.25]
    const table = { ...item([1.6, 0.75, 0.8]), id: 'item_table', parentId: 'level_1' }
    const lamp = { ...item([0.4, 0.5, 0.4]), id: 'item_lamp', parentId: 'item_table' }
    const nodes = Object.fromEntries(
      [
        BuildingNode.parse({
          id: 'building_1',
          position: [10, 3, -4],
          rotation: [0, turn, 0],
          children: ['level_0', 'level_1'],
        }),
        LevelNode.parse({ id: 'level_0', parentId: 'building_1', level: 0, height: 3.1 }),
        LevelNode.parse({
          id: 'level_1',
          parentId: 'building_1',
          level: 1,
          children: ['item_table'],
        }),
        { ...table, position: [2, 0, 1], rotation: [0, tableTurn, 0], children: ['item_lamp'] },
        { ...lamp, position: [0.5, 0.75, 0.1], rotation: [0, lampTurn, 0] },
      ].map((node) => [node.id, node]),
    )
    const onTable = at(10, 3 + 3.1, -4, turn).multiply(at(2, 0, 1, tableTurn))
    const expected = onTable.multiply(at(0.5, 0.75, 0.1, lampTurn))
    const pose = documentPose(worldPoses(nodes as never), 'item_lamp')!
    for (const [i, value] of pose.elements.entries())
      expect(value).toBeCloseTo(expected.elements[i]!, 6)
    expect(documentPose(worldPoses(nodes as never), 'item_gone')).toBeNull()
  })

  test.each([
    ['a roof', [57.6, 5.4, 41.1]],
    ['curved glazing', [26, 2.7, 12.8]],
    ['a storey-high panel', [2.9, 3.6, 0.4]],
    ['a wardrobe', [1.8, 2.3, 0.6]],
    ['a rug', [3, 0.02, 2]],
    ['a picture', [1.2, 0.9, 0.05]],
  ] as const)('leave out %s', (_, size) => {
    expect(place([...size])).toBeNull()
  })

  test('leave out what hangs from the ceiling or lies on its side', () => {
    expect(pieceOf(item([3, 0.4, 1.7], 'ceiling'), at(0, 3, 0))).toBeNull()
    expect(place([1, 1, 1], new Matrix4().makeRotationX(Math.PI / 2))).toBeNull()
  })
})

describe('the table', () => {
  const HEADER = 256
  const whole: Part = { low: new Vector3(), high: new Vector3(1, 1, 1), color: WOOD }
  const box = (size: number, parts = [whole]): Piece => ({
    foot: new Vector3(size, 0, 0),
    size: [size * 2, size * 2, size * 2],
    yaw: 0,
    parts,
  })
  const pack = (rooms: Map<number, Piece[]>) => {
    const data = new Float32Array((HEADER + 2048) * 4)
    packPieces(rooms, data)
    return (room: number) => {
      const word = data[room]!
      const first = Math.floor(word / 16)
      return Array.from({ length: word - first * 16 }, (_, i) =>
        data.slice((HEADER + (first + i) * 2) * 4, (HEADER + (first + i) * 2 + 2) * 4),
      )
    }
  }

  test('holds the largest pieces of each room, largest first', () => {
    const read = pack(
      new Map([
        [3, [1, 5, 2, 4, 3, 0.5].map((size) => box(size))],
        [517, [box(7)]],
      ]),
    )
    expect(read(3).map((piece) => piece[4])).toEqual([5, 4, 3, 2])
    expect(read(517).map((piece) => piece[4])).toEqual([7])
    expect(read(4)).toEqual([])
  })

  test('keeps the finish to a shade no eye tells apart', () => {
    const rgb = pack(new Map([[0, [box(1)]]]))(0)[0]![3]!
    const root = (shift: number) => (Math.floor(rgb / shift) % 256) / 255
    for (const [i, shift] of [1, 256, 65536].entries())
      expect(root(shift) ** 2).toBeCloseTo(WOOD.toArray()[i]!, 2)
  })

  test('puts each part of a piece where the turned piece has it', () => {
    // A headboard: the back fifth of a bed, turned a quarter: its -z end faces -x.
    const board = { low: new Vector3(0, 0.5, 0), high: new Vector3(1, 1, 0.2), color: WOOD }
    const bed: Piece = {
      foot: new Vector3(10, 36, 5),
      size: [2, 1, 3],
      yaw: Math.PI / 2,
      parts: [board],
    }
    const [part] = pack(new Map([[0, [bed]]]))(0)
    const there = new Vector3(0, 0.75, -1.2).applyMatrix4(at(10, 36, 5, Math.PI / 2))
    for (const i of [0, 1, 2]) expect(part![i]!).toBeCloseTo(there.getComponent(i), 4)
    expect([...part!.slice(4, 7)].map((half) => Number(half.toFixed(3)))).toEqual([1, 0.25, 0.3])
  })

  test('in a tower, takes the smallest from every room and not all from the last', () => {
    const rooms = new Map(
      Array.from({ length: 500 }, (_, i) => [i, [3, 2, 1, 0.5].map((size) => box(size))]),
    )
    const read = pack(rooms)
    expect(PIECES_PER_ROOM * 500).toBeGreaterThan(1024)
    for (const room of [0, 250, 499]) expect(read(room).map((piece) => piece[4])).toEqual([3, 2])
  })
})

describe('a ray at a piece', () => {
  const hit = cpuNode(
    { from: 'vec3', ray: 'vec3', extent: 'vec3', yaw: 'float' },
    ({ from, ray, extent, yaw }) => {
      const met = pieceHitNode(from, ray, extent, yaw)
      return vec3(met.distance, met.high, met.cover)
    },
  )
  const table = { extent: [2, 0.5, 0.5], yaw: 0 }

  test('meets its front, its top, or nothing', () => {
    expect(hit({ from: [0, 0.25, 10], ray: [0, 0, -1], ...table })[1]).toBeCloseTo(0.5, 4)
    expect(hit({ from: [0, 0, 10], ray: [0, 0, -1], ...table })[0]).toBeCloseTo(9.5, 4)
    expect(hit({ from: [0, 5, 0], ray: [0, -1, 0], ...table })[0]).toBeCloseTo(4.5, 4)
    expect(hit({ from: [3, 0, 10], ray: [0, 0, -1], ...table })[0]).toBeGreaterThan(1e5)
    expect(hit({ from: [0, 0, -10], ray: [0, 0, -1], ...table })[0]).toBeGreaterThan(1e5)
  })

  test('is whole in the middle, melts to its edges and has no corners', () => {
    const at = (x: number, y: number) =>
      hit({ from: [x * 2, y * 0.5, 10], ray: [0, 0, -1], ...table })[2]!
    expect(at(0, 0)).toBe(1)
    expect(at(0.95, 0)).toBeLessThan(0.05)
    expect(at(0, 0.95)).toBeLessThan(0.05)
    // Nowhere along the outline does it change by more than a little: nothing reads as an edge.
    for (let x = 0; x < 1.1; x += 0.02)
      expect(Math.abs(at(x, 0) - at(x + 0.02, 0))).toBeLessThan(0.06)
    // A corner is gone where the middle of a side at the same height still shows.
    expect(at(0.85, 0.85)).toBe(0)
    expect(at(0, 0.85)).toBeGreaterThan(0.1)
    // It stands on the floor instead of floating over it.
    expect(at(0, -0.95)).toBeGreaterThan(0.9)
    expect(hit({ from: [3, 0, 10], ray: [0, 0, -1], ...table })[2]).toBe(0)
  })

  test('sees it turned the way the scene turns it', () => {
    const turned = { ...table, yaw: Math.PI / 2 }
    expect(hit({ from: [0, 0, 10], ray: [0, 0, -1], ...turned })[0]).toBeCloseTo(8, 4)
    const corner = new Vector3(2, 0, 0).applyAxisAngle(new Vector3(0, 1, 0), 0.6)
    const over = {
      from: [corner.x * 0.95, 9, corner.z * 0.95],
      ray: [0, -1, 0],
      extent: table.extent,
    }
    expect(hit({ ...over, yaw: 0.6 })[0]).toBeCloseTo(8.5, 4)
    expect(hit({ ...over, yaw: -0.6 })[0]).toBeGreaterThan(1e5)
  })
})
