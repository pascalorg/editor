import { describe, expect, it } from 'bun:test'
import {
  BuildingNode,
  clampSlabElevationForWalls,
  computeWallSlabSupport,
  getSlabElevationUpperBound,
  LevelNode,
  MIN_WALL_HEIGHT,
  SlabNode,
  WallNode,
  ZoneNode,
} from '../../index'

// 4×3 room slab drawn on the wall centerlines, like an auto-slab.
const SQUARE: Array<[number, number]> = [
  [0, 0],
  [4, 0],
  [4, 3],
  [0, 3],
]

const STOREY_HEIGHT = 2.7
const BOUND = STOREY_HEIGHT - MIN_WALL_HEIGHT

function roomSlab(elevation: number) {
  return SlabNode.parse({ polygon: SQUARE, elevation, autoFromWalls: true })
}

function roomWalls(height?: number) {
  return [
    WallNode.parse({ start: [0, 0], end: [4, 0], height }),
    WallNode.parse({ start: [4, 0], end: [4, 3], height }),
    WallNode.parse({ start: [4, 3], end: [0, 3], height }),
    WallNode.parse({ start: [0, 3], end: [0, 0], height }),
  ]
}

describe('clampSlabElevationForWalls', () => {
  it('clamps a slab under plane-bound walls at the plane minus MIN_WALL_HEIGHT', () => {
    const slab = roomSlab(0.05)
    const result = clampSlabElevationForWalls(2.5, slab, roomWalls(), [slab], STOREY_HEIGHT)

    expect(result.clamped).toBe(true)
    expect(result.elevation).toBeCloseTo(BOUND)
  })

  it('bounds authored storey-height walls but not taller or ground-hosted walls', () => {
    const slab = roomSlab(0.05)
    for (const { height, supportSlabId, follows } of [
      { height: STOREY_HEIGHT, follows: true },
      { height: STOREY_HEIGHT + 0.3, follows: false },
      { height: STOREY_HEIGHT, supportSlabId: 'ground' as const, follows: false },
    ]) {
      const walls = roomWalls(height).map((wall) => ({ ...wall, supportSlabId }))
      const result = clampSlabElevationForWalls(2.5, slab, walls, [slab], STOREY_HEIGHT)

      expect(result.clamped).toBe(follows)
      expect(result.elevation).toBeCloseTo(follows ? BOUND : 2.5)
      expect(getSlabElevationUpperBound(slab, walls, [slab], STOREY_HEIGHT)).toBe(
        follows ? BOUND : Number.POSITIVE_INFINITY,
      )
    }
  })

  it('leaves proposals at or below the bound untouched', () => {
    const slab = roomSlab(0.05)
    const result = clampSlabElevationForWalls(BOUND, slab, roomWalls(), [slab], STOREY_HEIGHT)

    expect(result.clamped).toBe(false)
    expect(result.elevation).toBeCloseTo(BOUND)
  })

  it('passes negative (recessed-committing) proposals through untouched', () => {
    const slab = roomSlab(0.05)
    const result = clampSlabElevationForWalls(-0.6, slab, roomWalls(), [slab], STOREY_HEIGHT)

    expect(result.clamped).toBe(false)
    expect(result.elevation).toBeCloseTo(-0.6)
  })

  it('does not clamp when the walls all carry explicit heights', () => {
    const slab = roomSlab(0.05)
    const result = clampSlabElevationForWalls(2.5, slab, roomWalls(2.5), [slab], STOREY_HEIGHT)

    expect(result.clamped).toBe(false)
    expect(result.elevation).toBeCloseTo(2.5)
  })

  it('does not clamp a slab covering no walls', () => {
    const island = SlabNode.parse({
      polygon: [
        [10, 10],
        [12, 10],
        [12, 12],
        [10, 12],
      ],
      elevation: 0.05,
    })
    const result = clampSlabElevationForWalls(2.5, island, roomWalls(), [island], STOREY_HEIGHT)

    expect(result.clamped).toBe(false)
    expect(result.elevation).toBeCloseTo(2.5)
  })
})

describe('getSlabElevationUpperBound', () => {
  it('bounds a slab electable by plane-bound walls', () => {
    const slab = roomSlab(0.05)
    expect(getSlabElevationUpperBound(slab, roomWalls(), [slab], STOREY_HEIGHT)).toBeCloseTo(BOUND)
  })

  it('is unbounded under explicit-height walls', () => {
    const slab = roomSlab(0.05)
    expect(getSlabElevationUpperBound(slab, roomWalls(2.5), [slab], STOREY_HEIGHT)).toBe(
      Number.POSITIVE_INFINITY,
    )
  })
})

describe('computeWallSlabSupport preferred host', () => {
  const wallLike = { start: [0, 1.5] as [number, number], end: [4, 1.5] as [number, number] }
  const low = SlabNode.parse({
    id: 'slab_low',
    polygon: SQUARE,
    elevation: 0.1,
    autoFromWalls: true,
  })
  const high = SlabNode.parse({
    id: 'slab_high',
    polygon: SQUARE,
    elevation: 0.6,
    autoFromWalls: true,
  })

  it('elects the highest supporting elevation without a preference', () => {
    const support = computeWallSlabSupport(wallLike, [low, high], [])
    expect(support.elevation).toBeCloseTo(0.6)
  })

  it('pins the elected elevation to a still-supporting preferred slab', () => {
    const support = computeWallSlabSupport(wallLike, [low, high], [], 'slab_low')
    expect(support.elevation).toBeCloseTo(0.1)
    // Fill-down machinery still derives from ALL supporting slabs.
    expect(support.baseSegments).toHaveLength(1)
    expect(support.baseSegments[0]!.elevation).toBeCloseTo(0.6)
  })

  it('ignores a preferred slab that no longer supports the wall', () => {
    const island = SlabNode.parse({
      id: 'slab_island',
      polygon: [
        [10, 10],
        [12, 10],
        [12, 12],
        [10, 12],
      ],
      elevation: 0.9,
    })
    const support = computeWallSlabSupport(wallLike, [low, high, island], [], 'slab_island')
    expect(support.elevation).toBeCloseTo(0.6)
  })
})

describe('computeWallSlabSupport covering slabs', () => {
  const wall = WallNode.parse({
    id: 'wall_capped',
    start: [0, 1.5],
    end: [4, 1.5],
    thickness: 0.2,
    height: 2.6,
  })
  const floor = SlabNode.parse({ id: 'slab_floor', polygon: SQUARE, elevation: 0 })
  // A 12 mm cap written exactly over the wall's top, covering its whole footprint.
  const cap = SlabNode.parse({
    id: 'slab_cap',
    polygon: [
      [0, 1.4],
      [4, 1.4],
      [4, 1.6],
      [0, 1.6],
    ],
    elevation: 2.662,
    thickness: 0.012,
  })

  it('a slab at or above the wall top rests on the wall and never lifts it', () => {
    const support = computeWallSlabSupport(wall, [floor, cap], [wall])
    expect(support.elevation).toBe(0)
    expect(support.electedSlabId).toBe('slab_floor')
  })

  it('a plane-bound wall measures its top at the storey plane', () => {
    const { height: _height, ...storeyWall } = wall
    const level = LevelNode.parse({ id: 'level_capped', height: 2.6, children: [wall.id] })
    const onLevel = WallNode.parse({ ...storeyWall, parentId: level.id })
    const nodes = { [level.id]: level, [onLevel.id]: onLevel }
    expect(
      computeWallSlabSupport(onLevel, [floor, cap], [onLevel], undefined, undefined, 0, nodes)
        .elevation,
    ).toBe(0)
  })

  it('a raised floor reaching past the wall carries it, however short the wall', () => {
    const raised = SlabNode.parse({ id: 'slab_raised', polygon: SQUARE, elevation: 0.6 })
    const half = WallNode.parse({ ...wall, id: 'wall_half', height: 0.3 })
    expect(computeWallSlabSupport(half, [floor, raised], [half]).elevation).toBeCloseTo(0.6)
  })

  it("the wall's explicit host wins even above its top", () => {
    expect(computeWallSlabSupport(wall, [floor, cap], [wall], 'slab_cap').elevation).toBeCloseTo(
      2.662,
    )
  })
})

describe('computeWallSlabSupport base-plate polygon mutability', () => {
  // A plate whose vertices move in place (or whose tuples stay mutable under a shallow freeze)
  // must not serve a cached support.
  it.each([false, true])(
    'recomputes after in-place vertex edits (shallow frozen: %p)',
    (frozen) => {
      const wall = WallNode.parse({ id: 'wall_mut', start: [0, 0], end: [4, 0] })
      const polygon: Array<[number, number]> = SQUARE.map(([x, z]) => [x + 20, z + 20])
      const slab = SlabNode.parse({ id: 'slab_mut', plateRole: 'base', elevation: 0.5, polygon })
      // Containers frozen, vertices not: only the per-vertex check sees the edit.
      if (frozen) for (const part of [slab, slab.polygon, slab.holes]) Object.freeze(part)
      expect(computeWallSlabSupport(wall, [slab], [wall]).elevation).toBe(0)
      for (const [i, [x, z]] of SQUARE.entries()) slab.polygon[i]!.splice(0, 2, x * 1.5 - 1, z - 1)
      expect(computeWallSlabSupport(wall, [slab], [wall]).elevation).toBeCloseTo(0.5)
    },
  )
})

describe('stacked storeys over a floorless void', () => {
  const lower = LevelNode.parse({
    id: 'level_lower',
    parentId: 'building_stack',
    level: 1,
    height: 9,
  })
  const upper = LevelNode.parse({
    id: 'level_upper',
    parentId: 'building_stack',
    level: 2,
    height: 13.5,
  })
  const building = BuildingNode.parse({ id: 'building_stack', children: [lower.id, upper.id] })
  // The plate stops under the tower wall's inner face: its outer one stands over the void.
  const plate = SlabNode.parse({
    id: 'slab_tower',
    parentId: upper.id,
    boundary: 'auto',
    plateRole: 'base',
    polygon: [
      [0, 0],
      [8.6, 0],
      [8.6, 3],
      [0, 3],
    ],
    elevation: 0.05,
    thickness: 0.05,
  })
  const nave = ZoneNode.parse({
    id: 'zone_nave',
    name: 'Nave void',
    parentId: upper.id,
    spaceRole: 'room',
    hasFloor: false,
    polygon: [
      [9, 0],
      [14, 0],
      [14, 3],
      [9, 3],
    ],
  })
  const wall = WallNode.parse({
    id: 'wall_nave',
    parentId: upper.id,
    start: [9, 0],
    end: [9, 3],
    thickness: 1.2,
  })
  const nodes = Object.fromEntries(
    [building, lower, upper, plate, nave, wall].map((node) => [node.id, node]),
  )
  const support = (slabs: SlabNode[], record: typeof nodes = nodes, target = wall) =>
    computeWallSlabSupport(target, slabs, [target], undefined, undefined, 0, record)

  it('fills the wall down to the storey plane without moving what it hosts', () => {
    const result = support([plate])
    expect(result.baseSegments).toEqual([{ start: 0, end: 1, elevation: 0 }])
    expect(result.elevation).toBe(0.05)
    expect(result.faceDatum.a.every((run) => run.elevation === 0.05)).toBe(true)
  })

  it('keeps the elected base on the lowest level, where no wall stands below', () => {
    const alone = { ...nodes, [building.id]: { ...building, children: [upper.id] } }
    expect(support([plate], alone).baseSegments).toEqual([{ start: 0, end: 1, elevation: 0.05 }])
  })

  it('stands on the plate where its body really lies under both faces', () => {
    const partition = { ...wall, start: [2, 0.5], end: [2, 2.5], thickness: 0.1 } as WallNode
    expect(support([plate], nodes, partition).baseSegments).toEqual([
      { start: 0, end: 1, elevation: 0.05 },
    ])
  })

  it('keeps the elected base where no room is declared floorless, as scenes drawn before it do', () => {
    const { hasFloor: _floorless, ...floored } = nave
    const record = { ...nodes, [nave.id]: floored as ZoneNode }
    expect(support([plate], record).baseSegments).toEqual([{ start: 0, end: 1, elevation: 0.05 }])
  })

  it('keeps a wall on a raised platform there, and does not drop it to the storey plane', () => {
    const platform = SlabNode.parse({
      id: 'slab_platform',
      parentId: upper.id,
      polygon: plate.polygon,
      elevation: 2.5,
      thickness: 0.2,
    })
    expect(support([platform]).baseSegments).toEqual([{ start: 0, end: 1, elevation: 2.5 }])
  })

  it('keeps a wall on a raised platform there when a thick slab elsewhere is as high', () => {
    const platform = { ...plate, id: 'slab_platform', elevation: 0.35 } as SlabNode
    const elsewhere = SlabNode.parse({
      id: 'slab_elsewhere',
      parentId: upper.id,
      polygon: [
        [20, 20],
        [24, 20],
        [24, 24],
        [20, 24],
      ],
      elevation: 0.35,
      thickness: 0.35,
    })
    const raised = [{ start: 0, end: 1, elevation: 0.35 }]
    expect(support([platform]).baseSegments).toEqual(raised)
    expect(support([platform, elsewhere]).baseSegments).toEqual(raised)
  })

  it('tells the platform from the floor along one wall whose base is level', () => {
    const half = (id: string, from: number, to: number, thickness: number) =>
      ({
        ...plate,
        id,
        elevation: 0.35,
        thickness,
        polygon: [
          [0, from],
          [8.6, from],
          [8.6, to],
          [0, to],
        ],
      }) as SlabNode
    const { baseSegments } = support([
      half('slab_platform', 0, 1.5, 0.05),
      half('slab_floor', 1.5, 3, 0.35),
    ])
    expect(baseSegments.map(({ elevation }) => elevation)).toEqual([0.35, 0])
    expect(baseSegments[1]!.start).toBeCloseTo(0.5, 1)
  })

  it('fills only beside the floorless room, not along the rest of the wall', () => {
    const long = { ...wall, start: [9, -3], end: [9, 3] } as WallNode
    const wide = { ...plate, polygon: plate.polygon.map(([x, z]) => [x, z || -3]) } as SlabNode
    expect(support([wide], nodes, long).baseSegments).toEqual([
      { start: 0, end: 0.5, elevation: 0.05 },
      { start: 0.5, end: 1, elevation: 0 },
    ])
  })

  it('fills down where the slab stops inside the outer face', () => {
    const ledge = SlabNode.parse({
      id: 'slab_ledge',
      parentId: upper.id,
      boundary: 'auto',
      polygon: [
        [5, -1],
        [8.6, -1],
        [8.6, 4],
        [5, 4],
      ],
      elevation: 0.05,
    })
    expect(support([ledge]).baseSegments).toEqual([{ start: 0, end: 1, elevation: 0 }])
  })
})
