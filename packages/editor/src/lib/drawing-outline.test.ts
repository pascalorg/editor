import { describe, expect, test } from 'bun:test'
import { getWallCurveFrameAt, LevelNode, SeparatorNode, WallNode, ZoneNode } from '@pascal-app/core'
import { pickDrawingOutline } from './drawing-outline'
import { isAxisAlignedWall, outlineEdgeAnchors, outlineSnapEdges } from './drawing-outline-targets'

test('only straight walls square to the level hold a rectangle', () => {
  expect(isAxisAlignedWall(WallNode.parse({ start: [0, 0], end: [4, 0] }))).toBe(true)
  expect(isAxisAlignedWall(WallNode.parse({ start: [0, 0], end: [0, 4] }))).toBe(true)
  expect(isAxisAlignedWall(WallNode.parse({ start: [0, 0], end: [4, 3] }))).toBe(false)
  expect(isAxisAlignedWall(WallNode.parse({ start: [-2, 0], end: [2, 0], curveOffset: 2 }))).toBe(
    false,
  )
})

const RAIL = 3.5 * 0.0254
const H = RAIL / 2
const r6 = (value: number) => Math.round(value * 1e6) / 1e6

// A porch 6 m along a 0.2 m house wall at z 0, 2.5 m deep: invisible walls or railings round it.
function porchLevel(open: 'separators' | 'railings') {
  const level = LevelNode.parse({ id: 'level_porch', level: 0 })
  const house = WallNode.parse({
    id: 'wall_house',
    parentId: level.id,
    start: [0, 0],
    end: [10, 0],
    thickness: 0.2,
  })
  const sides: Array<[[number, number], [number, number]]> = [
    [
      [2, 0],
      [2, -2.5],
    ],
    [
      [2, -2.5],
      [8, -2.5],
    ],
    [
      [8, -2.5],
      [8, 0],
    ],
  ]
  const edges = sides.map(([start, end], i) =>
    open === 'separators'
      ? SeparatorNode.parse({ id: `separator_${i}`, parentId: level.id, start, end })
      : WallNode.parse({
          id: `wall_rail${i}`,
          parentId: level.id,
          start,
          end,
          wallType: 'railing',
          thickness: RAIL,
        }),
  )
  const zone = ZoneNode.parse({
    id: 'zone_porch',
    parentId: level.id,
    name: 'Porch',
    roomType: open === 'separators' ? 'porch' : 'deck',
    polygon: [
      [2, 0],
      [2, -2.5],
      [8, -2.5],
      [8, 0],
    ],
  })
  level.children = [house, ...edges, zone].map((node) => node.id) as LevelNode['children']
  return Object.fromEntries([level, house, ...edges, zone].map((node) => [node.id, node]))
}

const ends = (wall: WallNode) => [...wall.start, ...wall.end].map(r6)

describe("the rooms' edges a drawn outline snaps to", () => {
  test("a porch's invisible walls snap as walls do, on their lines", () => {
    const { references, faced } = outlineSnapEdges(porchLevel('separators'), ['level_porch'])
    expect(references.map((reference) => String(reference.id))).toEqual([
      'separator_0',
      'separator_1',
      'separator_2',
    ])
    expect(references.map(ends)).toEqual([
      [2, 0, 2, -2.5],
      [2, -2.5, 8, -2.5],
      [8, -2.5, 8, 0],
    ])
    expect(references.every((reference) => isAxisAlignedWall(reference))).toBe(true)
    expect(faced.size).toBe(0)
  })

  test("a deck's railings snap at their outside faces, post corner to post corner", () => {
    const { references, faced } = outlineSnapEdges(porchLevel('railings'), ['level_porch'])
    expect(references.map(ends)).toEqual([
      [2 - H, 0, 2 - H, -2.5 - H].map(r6),
      [2 - H, -2.5 - H, 8 + H, -2.5 - H].map(r6),
      [8 + H, -2.5 - H, 8 + H, 0].map(r6),
    ])
    expect([...faced].sort()).toEqual(['wall_rail0', 'wall_rail1', 'wall_rail2'])
  })

  test("a porch's corners and invisible walls' ends line a drawn outline up", () => {
    const deck = outlineEdgeAnchors(porchLevel('railings'), ['level_porch'])
    const corner = deck.find((anchor) => anchor.nodeId === 'zone_porch' && anchor.x > 8)
    expect(corner && [r6(corner.x), r6(corner.z)]).toEqual([r6(8 + H), r6(-2.5 - H)])
    const porch = outlineEdgeAnchors(porchLevel('separators'), ['level_porch'])
    expect(porch).toContainEqual({ nodeId: 'separator_1', kind: 'center', x: 5, z: -2.5 })
    expect(porch).toContainEqual({ nodeId: 'separator_0', kind: 'corner', x: 2, z: -2.5 })
  })
})

// A room enclosed by four walls, and one curved wall, on the level below the armed one.
function storeyBelow() {
  const ground = LevelNode.parse({ id: 'level_ground', level: 0 })
  const middle = LevelNode.parse({ id: 'level_middle', level: 1 })
  const top = LevelNode.parse({ id: 'level_top', level: 2 })
  const corners: Array<[number, number]> = [
    [0, 0],
    [4, 0],
    [4, 3],
    [0, 3],
  ]
  const walls = [
    ...corners.map((start, i) =>
      WallNode.parse({ parentId: ground.id, start, end: corners[(i + 1) % 4]! }),
    ),
    WallNode.parse({
      id: 'wall_curved',
      parentId: ground.id,
      start: [8, 0],
      end: [12, 0],
      curveOffset: 2,
    }),
  ]
  ground.children = walls.map((wall) => wall.id)
  return Object.fromEntries([ground, middle, top, ...walls].map((node) => [node.id, node]))
}

describe('picking a boundary under the pointer', () => {
  const nodes = storeyBelow()
  // The crown of a wall bowed 2 m off the chord from (8, 0) to (12, 0).
  const onCurve: [number, number] = [10, wallCrown()]
  function wallCrown() {
    return getWallCurveFrameAt(nodes.wall_curved as WallNode, 0.5).point.y
  }

  test('a room is found on the level, and below it only for what stands on walls', () => {
    const on = pickDrawingOutline('room', 'level_ground', nodes, [2, 1], false)
    expect(on).toMatchObject({ pick: { source: 'room', room: { rectangular: true } } })
    expect('pick' in on && on.pick.targetIds).toHaveLength(4)
    expect(pickDrawingOutline('room', 'level_middle', nodes, [2, 1], true)).toHaveProperty('pick')
    expect(pickDrawingOutline('room', 'level_middle', nodes, [2, 1], false)).toEqual({
      reason: 'Point inside a room, porch or deck',
    })
    expect(pickDrawingOutline('room', 'level_top', nodes, [2, 1], true)).toHaveProperty('reason')
  })

  test('a curved wall is found within half a metre, one level down at most, a straight one never', () => {
    const pick = (level: string, point: [number, number]) =>
      pickDrawingOutline('arc', level, nodes, point, true)
    expect(pick('level_middle', onCurve)).toMatchObject({ pick: { wallId: 'wall_curved' } })
    expect(pick('level_ground', [onCurve[0], onCurve[1] + 0.4])).toHaveProperty('pick')
    expect(pick('level_ground', [onCurve[0], onCurve[1] + 0.6])).toEqual({
      reason: 'Point at a curved wall',
    })
    expect(pick('level_top', onCurve)).toHaveProperty('reason')
    expect(pick('level_ground', [2, 0])).toHaveProperty('reason')
  })
})
