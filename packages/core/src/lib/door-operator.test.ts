import { describe, expect, test } from 'bun:test'
import { clampDoorToWall, slidingStyleChange } from '../building'
import {
  DoorNode,
  getDoorClearSpan,
  getDoorFloorGuides,
  getDoorHeadroom,
  getDoorOpeningSize,
  getDoorOperatorBox,
  getSlidingLeaves,
  OPENING_CASING_PROUD,
  OPERATOR_BOX_CLEARANCE,
  OPERATOR_COVER_HEIGHT,
  SLIDING_LEAF_DEPTH,
  SLIDING_RAIL_HEIGHT,
  slidingTrackZ,
  WallNode,
} from '../index'

const FRAME_DEPTH = 0.2
/** A frame as deep as its wall. */
const through = (d: number) => ({ frame: d, wall: d })
const DEPTH = through(FRAME_DEPTH)
const automatic = (over: Partial<DoorNode> = {}) =>
  DoorNode.parse({
    doorType: 'sliding',
    frameThickness: 0.05,
    slidingStyle: 'bi-parting',
    leafCount: 2,
    width: 1.6,
    height: 2.1,
    sidelightLeft: 0.9,
    sidelightRight: 0.9,
    operator: 'exposed',
    ...over,
  })

describe('operator head in the cutout', () => {
  test('an exposed operator in the reveal takes its height at the top of the cutout', () => {
    expect(getDoorOpeningSize(automatic())).toMatchObject({ height: 2.25, headHeight: 0.15 })
    expect(getDoorOpeningSize(automatic({ operatorHeight: 0.3 }))).toMatchObject({
      height: 2.4,
      headHeight: 0.3,
    })
  })

  test('leaves, head, then transom, bottom to top', () => {
    const size = getDoorOpeningSize(automatic({ transomHeight: 0.4 }))
    expect(size.height).toBeCloseTo(2.1 + 0.15 + 0.4, 9)
    expect(size.headHeight).toBe(0.15)
  })

  test('flush, hidden, face-mounted, patio and swing doors add no head', () => {
    for (const door of [
      automatic({ operator: 'flush' }),
      automatic({ operator: 'hidden' }),
      automatic({ operator: undefined }),
      automatic({ mounting: 'face' }),
      automatic({ slidingStyle: 'patio' }),
      automatic({ doorType: 'hinged' }),
      automatic({ openingKind: 'opening' }),
    ])
      expect(getDoorOpeningSize(door).headHeight).toBe(0)
  })

  test('a face-mounted box needs the wall above the leaves and their lap over the head', () => {
    expect(getDoorHeadroom(automatic({ mounting: 'face' }))).toBeCloseTo(2.1 + 0.05 + 0.15, 9)
    expect(
      getDoorHeadroom(automatic({ mounting: 'face', mountingOverlap: 0.1, operatorHeight: 0.2 })),
    ).toBeCloseTo(2.4, 9)
    // A taller transom stays the top of the door.
    expect(getDoorHeadroom(automatic({ mounting: 'face', transomHeight: 0.6 }))).toBeCloseTo(2.7, 9)
    // In the reveal the box is in the cutout.
    expect(getDoorHeadroom(automatic())).toBe(getDoorOpeningSize(automatic()).height)
  })

  test('face-mounted leaves and their rail need the wall above the head without a box too', () => {
    // 2.35 m leaves lapping the head by 0.15 m, the 3 cm rail over them: 2.53 m.
    for (const operator of ['hidden', 'flush', undefined] as const)
      expect(
        getDoorHeadroom(
          automatic({ operator, mounting: 'face', height: 2.35, mountingOverlap: 0.15 }),
        ),
      ).toBeCloseTo(2.35 + 0.15 + SLIDING_RAIL_HEIGHT, 9)
    // In the reveal they hang under the head; a swing door marked face-mounted has no such parts.
    for (const operator of ['hidden', 'flush', undefined] as const)
      expect(getDoorHeadroom(automatic({ operator }))).toBe(2.1)
    expect(getDoorHeadroom(automatic({ doorType: 'hinged', mounting: 'face' }))).toBe(2.1)
  })
})

describe('operator box', () => {
  test('in the reveal it fills the cutout head through the wall and covers the track stack', () => {
    const door = automatic({ transomHeight: 0.4 })
    const box = getDoorOperatorBox(door, DEPTH)!
    const size = getDoorOpeningSize(door)
    expect(box.kind).toBe('exposed')
    expect(box.left).toBeCloseTo(-size.leafOffsetX - size.width / 2, 9)
    expect(box.right).toBeCloseTo(-size.leafOffsetX + size.width / 2, 9)
    expect([box.bottom, box.top]).toEqual([2.1, 2.25])
    expect(box.back).toBe(-FRAME_DEPTH / 2)
    expect(box.front).toBeCloseTo(
      slidingTrackZ(door, 1, DEPTH) + SLIDING_LEAF_DEPTH / 2 + OPERATOR_BOX_CLEARANCE,
      9,
    )
    // However deep the frame, the box stands proud of the tracks in front of it.
    expect(getDoorOperatorBox(door, through(0.4))!.front).toBeCloseTo(
      slidingTrackZ(door, 1, through(0.4)) + SLIDING_LEAF_DEPTH / 2 + OPERATOR_BOX_CLEARANCE,
      9,
    )
    const deep = getDoorOperatorBox(
      automatic({
        slidingStyle: 'telescopic-bi-parting',
        leafCount: 6,
        width: 2.4,
        sidelightLeft: 0.5,
        sidelightRight: 0.5,
      }),
      through(0.1),
    )!
    // A 3 + 3 stack reaches 0.2 m: the box stands 4 cm proud of it.
    expect(deep.front).toBeCloseTo(
      slidingTrackZ({}, 3, through(0.1)) + SLIDING_LEAF_DEPTH / 2 + OPERATOR_BOX_CLEARANCE,
      9,
    )
  })

  test('on the wall face it sits over the leaves, as long as the rail', () => {
    const door = automatic({
      mounting: 'face',
      sidelightLeft: undefined,
      sidelightRight: undefined,
    })
    const box = getDoorOperatorBox(door, DEPTH)!
    const leaves = getSlidingLeaves(door)
    const edges = leaves.flatMap((l) =>
      [0, l.travel].flatMap((at) => [l.x + at - l.width / 2, l.x + at + l.width / 2]),
    )
    expect(box.left).toBeCloseTo(Math.min(...edges), 9)
    expect(box.right).toBeCloseTo(Math.max(...edges), 9)
    expect(box.bottom).toBeCloseTo(2.1 + 0.05, 9)
    expect(box.top).toBeCloseTo(2.1 + 0.05 + 0.15, 9)
    // Off the wall face by a casing's projection, clear of the casing there.
    expect(box.back).toBeCloseTo(FRAME_DEPTH / 2 + OPENING_CASING_PROUD, 9)
    expect(box.front).toBeCloseTo(
      slidingTrackZ(door, 1, DEPTH) + SLIDING_LEAF_DEPTH / 2 + OPERATOR_BOX_CLEARANCE,
      9,
    )
  })

  test('a flush operator shows a cover strip over the leaf tops, in front of them', () => {
    const box = getDoorOperatorBox(automatic({ operator: 'flush' }), DEPTH)!
    expect(box.kind).toBe('flush')
    expect(box.top).toBe(2.1)
    expect(box.bottom).toBeCloseTo(2.1 - OPERATOR_COVER_HEIGHT, 9)
    expect(box.back).toBeCloseTo(slidingTrackZ({}, 1, DEPTH) + SLIDING_LEAF_DEPTH / 2, 9)
  })

  test('nothing shows for a hidden operator, a manual door or a patio door', () => {
    expect(getDoorOperatorBox(automatic({ operator: 'hidden' }), DEPTH)).toBeNull()
    expect(getDoorOperatorBox(automatic({ operator: undefined }), DEPTH)).toBeNull()
    expect(getDoorOperatorBox(automatic({ slidingStyle: 'patio' }), DEPTH)).toBeNull()
  })
})

describe('face mounting', () => {
  test('closed leaves lap each jamb by the overlap; open, the door still clears its leaf opening', () => {
    for (const over of [
      { slidingStyle: 'bi-parting', leafCount: 2 },
      { slidingStyle: 'single', leafCount: 1 },
      { slidingStyle: 'telescopic', leafCount: 3 },
    ] as const) {
      const door = automatic({
        ...over,
        mounting: 'face',
        mountingOverlap: 0.1,
        sidelightLeft: undefined,
        sidelightRight: undefined,
      })
      const leaves = getSlidingLeaves(door)
      const inside = 1.6 - 2 * 0.05
      expect(Math.min(...leaves.map((l) => l.x - l.width / 2))).toBeCloseTo(
        -inside / 2 - 0.1 - 0.03,
        9,
      )
      expect(Math.max(...leaves.map((l) => l.x + l.width / 2))).toBeCloseTo(
        over.slidingStyle === 'bi-parting' ? inside / 2 + 0.1 + 0.03 : inside / 2 + 0.1,
        9,
      )
      expect(getDoorClearSpan(door)).toEqual({ left: -inside / 2, right: inside / 2 })
      expect(getDoorClearSpan(door, 0).right - getDoorClearSpan(door, 0).left).toBeCloseTo(0, 9)
    }
  })
})

describe('floor guides', () => {
  test('pins by default, one per moving side by the jamb, under every track', () => {
    const pins = getDoorFloorGuides(automatic(), DEPTH)
    expect(pins).toHaveLength(2)
    expect(pins[0]!.right).toBeLessThan(-0.75)
    expect(pins[1]!.left).toBeGreaterThan(0.75)
    const one = getDoorFloorGuides(
      automatic({ slidingStyle: 'single', leafCount: 1, slideDirection: 'right' }),
      DEPTH,
    )
    expect(one).toHaveLength(1)
    expect(one[0]!.left).toBeGreaterThan(0)
  })

  test('a floor track runs the whole rail; none draws nothing', () => {
    const [track, ...rest] = getDoorFloorGuides(automatic({ floorGuide: 'track' }), DEPTH)
    expect(rest).toEqual([])
    expect(track!.right - track!.left).toBeGreaterThan(1.6)
    expect(getDoorFloorGuides(automatic({ floorGuide: 'none' }), DEPTH)).toEqual([])
    expect(getDoorFloorGuides(automatic({ slidingStyle: 'patio' }), DEPTH)).toEqual([])
  })
})

describe('presets', () => {
  const patio = DoorNode.parse({ doorType: 'sliding', leafCount: 2 })
  test('an automatic layout writes an exposed operator; a chosen one is kept', () => {
    expect(slidingStyleChange(patio, 'bi-parting')).toMatchObject({ operator: 'exposed' })
    const flush = DoorNode.parse({
      ...patio,
      ...slidingStyleChange(patio, 'single'),
      operator: 'flush',
    })
    expect(slidingStyleChange(flush, 'telescopic')).toMatchObject({ operator: 'flush' })
  })

  test('back to patio drops the operator, mounting and floor guide', () => {
    const door = DoorNode.parse({
      ...patio,
      ...slidingStyleChange(patio, 'single'),
      mounting: 'face',
      floorGuide: 'track',
    })
    const back = slidingStyleChange(door, 'patio')
    for (const field of ['operator', 'mounting', 'floorGuide'] as const) {
      expect(back).toHaveProperty(field)
      expect(back[field]).toBeUndefined()
    }
  })
})

describe('clampDoorToWall headroom', () => {
  const wall = (height: number) =>
    WallNode.parse({ id: 'wall_low', start: [0, 0], end: [6, 0], height, thickness: 0.2 })

  test('the transom gives way to the operator head, which does not', () => {
    const door = automatic({ transomHeight: 0.5 })
    // 2.5 m wall: leaves 2.1 + head 0.15 leave 0.25 for the transom.
    const fit = clampDoorToWall(wall(2.5), 3, door.width, door.height, door)
    expect(fit.fits).toBe(true)
    expect(fit.transomHeight).toBeCloseTo(0.25, 9)
  })

  test('in the reveal, leaves plus head too tall for the wall do not fit', () => {
    const door = automatic()
    expect(clampDoorToWall(wall(2.25), 3, door.width, door.height, door).fits).toBe(true)
    expect(clampDoorToWall(wall(2.2), 3, door.width, door.height, door).fits).toBe(false)
  })

  test('on the wall face, a box with no room above the cutout does not fit', () => {
    const door = automatic({ mounting: 'face' })
    expect(clampDoorToWall(wall(2.3), 3, door.width, door.height, door).fits).toBe(true)
    expect(clampDoorToWall(wall(2.2), 3, door.width, door.height, door).fits).toBe(false)
  })

  test('a door with no operator box keeps the rule it had', () => {
    const door = automatic({ operator: 'hidden' })
    expect(clampDoorToWall(wall(2), 3, door.width, door.height, door).fits).toBe(true)
  })
})
