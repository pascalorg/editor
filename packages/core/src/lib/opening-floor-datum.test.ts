import { expect, spyOn, test } from 'bun:test'
import { registerNodeQueries } from '../runtime/node-queries'
import { editRecord } from '../runtime/record-edits'
import { type AnyNode, DoorNode, LevelNode, SlabNode, WallNode } from '../schema'
import * as wallFootprint from '../systems/wall/wall-footprint'
import { getWallBodyCenterOffset } from '../systems/wall/wall-frame'
import { getOpeningWallCut } from './opening-floor-datum'
import { area, difference } from './polygon-boolean'

// The aperture is the doorway floor (the wall's own footprint); the band is what
// the wall body loses and must reach past both faces, or the CSG cut is coplanar.
for (const [label, extra] of [
  ['straight', {}],
  ['justified', { justification: 'a' }],
  ['curved', { curveOffset: 0.8 }],
] as const)
  test(`opening cut band contains the aperture and overshoots both faces: ${label}`, () => {
    const wall = WallNode.parse({
      id: 'wall_band',
      parentId: 'level_band',
      start: [0, 0],
      end: [4, 0.03],
      thickness: 0.12,
      children: ['door_band'],
      ...extra,
    })
    const door = DoorNode.parse({
      id: 'door_band',
      parentId: wall.id,
      wallId: wall.id,
      position: [2, 1.05, 0],
      width: 0.9,
      height: 2.1,
    })
    const nodes: Record<string, AnyNode> = { [wall.id]: wall, [door.id]: door }
    const cut = getOpeningWallCut(wall, door, nodes)
    expect(area(cut.aperture)).toBeGreaterThan(0)
    expect(area(difference(cut.aperture, cut.band))).toBeLessThan(1e-4)
    // A centred twin reaching 5 cm past both faces still fits inside the band.
    const face = Math.abs(getWallBodyCenterOffset(wall)) + (wall.thickness ?? 0) / 2
    const twin = WallNode.parse({ ...wall, justification: undefined, thickness: 2 * face + 0.1 })
    const twinCut = getOpeningWallCut(twin, door, { [twin.id]: twin, [door.id]: door })
    expect(area(twinCut.aperture)).toBeGreaterThan(area(cut.aperture) + 0.05)
    expect(area(difference(twinCut.aperture, cut.band))).toBeLessThan(1e-4)
  })

// A door straddling a house floor (top 0.05 m, x < 0) and a garage sunk beside it (top -0.68 m):
// it measures from the higher floor, and the wall reaches down to the garage's.
function straddlingDoor(sill: number) {
  const slab = (id: string, x0: number, x1: number, elevation: number) =>
    SlabNode.parse({
      id,
      parentId: 'level_sill',
      polygon: [
        [x0, -4],
        [x1, -4],
        [x1, 4],
        [x0, 4],
      ],
      elevation,
    })
  const wall = WallNode.parse({
    id: 'wall_sill',
    parentId: 'level_sill',
    start: [5, 4],
    end: [-5, 4],
    thickness: 0.2,
    height: 2.7,
    children: ['door_sill'],
  })
  const door = DoorNode.parse({
    id: 'door_sill',
    parentId: wall.id,
    wallId: wall.id,
    position: [5, sill + 1.1, 0],
    width: 2,
    height: 2.2,
  })
  const nodes: Record<string, AnyNode> = {
    level_sill: LevelNode.parse({
      id: 'level_sill',
      level: 0,
      children: ['slab_house', 'slab_garage', wall.id],
    }),
    slab_house: slab('slab_house', -5, 0, 0.05),
    slab_garage: slab('slab_garage', 0, 5, -0.68),
    [wall.id]: wall,
    [door.id]: door,
  }
  return getOpeningWallCut(wall, door, nodes)
}

test('an opening reaches below its floor down to the wall bottom, its cut never past it', () => {
  expect(straddlingDoor(0).datum).toBeCloseTo(0.05, 6)
  const lowered = straddlingDoor(-0.4)
  expect(lowered.datum).toBeCloseTo(0.05, 6)
  expect(lowered.bottom).toBeCloseTo(0.05 - 0.4, 6)
  expect(lowered.top).toBeCloseTo(0.05 - 0.4 + 2.2, 6)
  // Asked under the garage floor, the wall is cut down to that floor and no further.
  expect(straddlingDoor(-2).bottom).toBeCloseTo(-0.68, 6)
})

test('getOpeningWallCut reuses provided miters, queries indexed nodes, and lazily footprints only nearby walls', () => {
  const levelId = 'level_scale'
  const nodes: Record<string, AnyNode> = {}
  const childIds: string[] = []
  const walls: WallNode[] = []

  // Build 15 separated 4m x 4m rooms (60 walls) spaced 8m apart.
  for (let i = 0; i < 15; i++) {
    const ox = i * 8
    const coords: Array<[[number, number], [number, number]]> = [
      [
        [ox, 0],
        [ox + 4, 0],
      ],
      [
        [ox + 4, 0],
        [ox + 4, 4],
      ],
      [
        [ox + 4, 4],
        [ox, 4],
      ],
      [
        [ox, 4],
        [ox, 0],
      ],
    ]
    for (let s = 0; s < 4; s++) {
      const id = `wall_${i}_${s}`
      const isHost = i === 7 && s === 0
      const w = WallNode.parse({
        id,
        parentId: levelId,
        start: coords[s]![0],
        end: coords[s]![1],
        thickness: 0.2,
        height: 2.7,
        children: isHost ? ['door_center'] : [],
      })
      nodes[id] = w
      walls.push(w)
      childIds.push(id)
    }
    const slabId = `slab_${i}`
    nodes[slabId] = SlabNode.parse({
      id: slabId,
      parentId: levelId,
      polygon: [
        [ox - 0.5, -0.5],
        [ox + 4.5, -0.5],
        [ox + 4.5, 4.5],
        [ox - 0.5, 4.5],
      ],
      elevation: 0.05,
    })
    childIds.push(slabId)
  }

  const hostWall = nodes.wall_7_0 as WallNode
  const door = DoorNode.parse({
    id: 'door_center',
    parentId: hostWall.id,
    wallId: hostWall.id,
    position: [2, 1.05, 0],
    width: 1,
    height: 2.1,
  })
  nodes[door.id] = door
  nodes[levelId] = LevelNode.parse({ id: levelId, level: 0, children: childIds })

  let queryCount = 0
  registerNodeQueries(
    nodes,
    (where) => {
      queryCount++
      const types = where.type ? (Array.isArray(where.type) ? where.type : [where.type]) : null
      return Object.values(nodes).filter(
        (n) =>
          (!types || types.includes(n.type)) &&
          (where.parentId === undefined || n.parentId === where.parentId),
      )
    },
    undefined,
    { immutable: true },
  )

  const precomputedMiters = wallFootprint.calculateLevelMiters(walls)
  const miterSpy = spyOn(wallFootprint, 'calculateLevelMiters')
  const footprintSpy = spyOn(wallFootprint, 'getWallPlanFootprint')
  try {
    const cutWithMiters = getOpeningWallCut(hostWall, door, nodes, undefined, precomputedMiters)
    expect(miterSpy).toHaveBeenCalledTimes(0)
    // Only the host wall + at most its immediate neighbours should be footprinted (not all 60 walls).
    expect(footprintSpy.mock.calls.length).toBeLessThanOrEqual(4)
    expect(queryCount).toBeGreaterThan(0)
    expect(cutWithMiters.covered).toBe(true)

    // Calling again on the same snapshot + miters reuses cached footprints and slab cover.
    const callsBeforeRepeat = footprintSpy.mock.calls.length
    const repeat = getOpeningWallCut(hostWall, door, nodes, undefined, precomputedMiters)
    expect(footprintSpy.mock.calls.length).toBe(callsBeforeRepeat)
    expect(repeat).toEqual(cutWithMiters)

    // Matches the path that computes miters internally.
    const freshDraft = editRecord(nodes)
    const cutWithoutMiters = getOpeningWallCut(hostWall, door, freshDraft)
    expect(cutWithoutMiters).toEqual(cutWithMiters)

    // Mutating the editRecord draft invalidates cached slab cover immediately.
    freshDraft.slab_7 = SlabNode.parse({
      ...(nodes.slab_7 as SlabNode),
      elevation: 0.4,
    })
    const raised = getOpeningWallCut(hostWall, door, freshDraft)
    expect(raised.datum).toBeCloseTo(0.4, 6)
  } finally {
    miterSpy.mockRestore()
    footprintSpy.mockRestore()
  }
})
