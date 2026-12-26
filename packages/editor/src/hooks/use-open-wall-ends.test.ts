import { describe, expect, test } from 'bun:test'
import { type AnyNode, DoorNode, type OpenWallEnd, WallNode } from '@pascal-app/core'
import { analyseOpenWallEnds, standingOpenWallEnds } from './use-open-wall-ends'

const wall = (id: string, start: [number, number], end: [number, number]) =>
  ({
    id,
    type: 'wall',
    object: 'node',
    parentId: 'level_a',
    visible: true,
    children: [],
    metadata: {},
    start,
    end,
    thickness: 0.1,
  }) as unknown as WallNode

// A 4 x 4 room whose last corner is left 4 cm open (bodies are 0.1 thick).
const walls = () => [
  wall('wall_1', [0, 0], [4, 0]),
  wall('wall_2', [4, 0], [4, 4]),
  wall('wall_3', [4, 4], [0, 4]),
  wall('wall_4', [0, 4], [0, 0.09]),
]

test('while an edit is analysed, only ends whose walls stand as they stood keep their marker', () => {
  const before = [...walls(), wall('wall_5', [10, 0], [14, 0])]
  const { ends } = analyseOpenWallEnds('level_a', before)
  const marked = (nodes: AnyNode[]) => [
    ...new Set(standingOpenWallEnds(ends, before, nodes).map(({ wallId }) => wallId)),
  ]
  expect(marked(before)).toEqual(expect.arrayContaining(['wall_4', 'wall_5']))
  // Its own wall moved, the wall it nearly meets moved, or it is gone.
  const moved = (id: string) => before.map((node) => (node.id === id ? { ...node } : node))
  expect(marked(moved('wall_4'))).not.toContain('wall_4')
  expect(marked(moved('wall_1'))).not.toContain('wall_4')
  expect(marked(moved('wall_1'))).toContain('wall_5')
  expect(marked(before.slice(0, 3))).toEqual([])
})

test('an end another wall now stands at is no longer offered to be joined', () => {
  const host = wall('wall_a', [0, 0], [4, 0])
  const near = wall('wall_b', [2, 4], [2, 0.09])
  const far = [wall('wall_f', [20, 0], [24, 0]), wall('wall_g', [22, 4], [22, 0.09])]
  const before = [host, near, ...far]
  const { ends } = analyseOpenWallEnds('level_a', before)
  const joins = (nodes: AnyNode[]) =>
    standingOpenWallEnds(ends, before, nodes)
      .filter(({ candidate }) => candidate)
      .map(({ wallId }) => wallId)
  expect(joins(before)).toEqual(['wall_b', 'wall_g'])
  const added = wall('wall_c', [2, 0.09], [5, 2])
  // Added there, and just as much gone or bent away from there.
  expect(joins([...before, added])).toEqual(['wall_g'])
  const bent = { ...wall('wall_c', [-4, 2], [8, 2]), curveOffset: 2 } as unknown as AnyNode
  expect(joins([...before, bent])).toEqual(['wall_g'])
})

describe('open wall end analysis shared by the floor plan and 3D view', () => {
  test('finds the open corner', () => {
    const { ends } = analyseOpenWallEnds('level_a', walls())
    expect(ends.some((end) => end.wallId === 'wall_4' && end.end === 'end')).toBe(true)
  })

  test('two views reading the same walls get one result', () => {
    const shared = walls()
    const first = analyseOpenWallEnds('level_a', [...shared])
    expect(analyseOpenWallEnds('level_a', [...shared])).toBe(first)
  })

  test('a changed wall is analysed again', () => {
    const shared = walls()
    const first = analyseOpenWallEnds('level_a', shared)
    const closed = [...shared.slice(0, 3), wall('wall_4', [0, 4], [0, 0])]
    const next = analyseOpenWallEnds('level_a', closed)
    expect(next).not.toBe(first)
    expect(next.ends.some((end) => end.wallId === 'wall_4')).toBe(false)
  })
})

describe('the open-end preview reads what the walls host', () => {
  // An 88° near-miss T: the source wall stops 9 cm short of the long target wall.
  const level = 'level_t'
  const tWall = (id: string, start: [number, number], end: [number, number], thickness = 0.1) =>
    WallNode.parse({ id, parentId: level, start, end, thickness })
  const joinedEnds = (nodes: AnyNode[]) => {
    const { ends, joined } = analyseOpenWallEnds(level, nodes)
    return ends.map(joined)
  }
  const scene = () => {
    const tip: [number, number] = [2 + (3 - 0.09) / Math.tan((88 * Math.PI) / 180), 0.09]
    const source = tWall('wall_source', [2, 3], tip, 0.01)
    return {
      source,
      walls: [
        source,
        tWall('wall_target', [-20, 0], [30, 0], 0.01),
        tWall('wall_anchor', [2, 3], [-20, 3]),
        tWall('wall_left', [-20, 3], [-20, 0]),
      ],
    }
  }
  const sourceEnd = (ends: OpenWallEnd[]) =>
    ends.find((end) => end.wallId === 'wall_source' && end.end === 'end')

  test('without an opening the preview squares the corner', () => {
    const point = sourceEnd(joinedEnds(scene().walls))?.candidate?.point
    expect(point?.[0]).toBeCloseTo(2, 6)
    expect(point?.[1]).toBeCloseTo(0, 6)
  })

  test('a door flush with the anchored end keeps the join straight, and only the door changing re-runs it', () => {
    const { source, walls } = scene()
    const door = DoorNode.parse({
      id: 'door_source',
      parentId: source.id,
      wallId: source.id,
      position: [0.4, 1.05, 0],
      width: 0.8,
    })
    const hosted: AnyNode[] = [
      { ...source, children: [door.id] } as AnyNode,
      ...walls.slice(1),
      door as AnyNode,
    ]
    const first = analyseOpenWallEnds(level, hosted)
    const point = sourceEnd(joinedEnds(hosted))?.candidate?.point
    expect(point?.[0]).toBeCloseTo(2 + 3 / Math.tan((88 * Math.PI) / 180), 6)
    expect(point?.[1]).toBeCloseTo(0, 6)

    const narrower = { ...door, width: 0.6 } as AnyNode
    const next = analyseOpenWallEnds(level, [...hosted.slice(0, -1), narrower])
    expect(next).not.toBe(first)

    // Until then the corner found with the wider door is not offered.
    const offered = (nodes: AnyNode[]) => sourceEnd(standingOpenWallEnds(first.ends, hosted, nodes))
    expect(offered(hosted)).toBeDefined()
    for (const nodes of [[...hosted.slice(0, -1), narrower], hosted.slice(0, -1)])
      expect(offered(nodes)).toBeUndefined()
  })
})
