import { describe, expect, test } from 'bun:test'
import {
  DoorNode,
  getDoorClearSpan,
  getDoorOpeningSize,
  getDoorOperatorBox,
  getSlidingRail,
  SLIDING_RAIL_HEIGHT,
} from '../index'
import { doorWallOpening } from './door-wall-opening'

const automatic = (over: Partial<DoorNode> = {}) =>
  DoorNode.parse({
    doorType: 'sliding',
    frameThickness: 0.05,
    slidingStyle: 'bi-parting',
    leafCount: 2,
    width: 1.6,
    height: 2.1,
    operator: 'exposed',
    position: [3, 1.05, 0],
    ...over,
  })

describe('headroom', () => {
  test('a face-mounted operator box needs the wall above the cutout', () => {
    expect(doorWallOpening.headroom!(automatic({ mounting: 'face' }))).toBeCloseTo(2.3, 9)
  })

  test('face-mounted leaves and their rail need it too, whatever the operator', () => {
    for (const operator of ['flush', 'hidden', undefined] as const)
      expect(doorWallOpening.headroom!(automatic({ operator, mounting: 'face' }))).toBeCloseTo(
        2.1 + 0.05 + SLIDING_RAIL_HEIGHT,
        9,
      )
  })

  test('any other door needs its cutout', () => {
    for (const door of [
      automatic(),
      automatic({ operator: 'flush' }),
      automatic({ doorType: 'hinged' }),
      automatic({ doorType: 'hinged', mounting: 'face' }),
    ])
      expect(doorWallOpening.headroom!(door)).toBe(getDoorOpeningSize(door).height)
  })
})

describe('faceBand', () => {
  test('a face-mounted exposed box runs the rail over the leaves, wall-local', () => {
    const door = automatic({ mounting: 'face' })
    const box = getDoorOperatorBox(door, { frame: 0, wall: 0 })!
    expect(doorWallOpening.faceBand!(door)).toEqual({
      left: 3 + box.left,
      right: 3 + box.right,
      bottom: box.bottom,
      top: box.top,
    })
    // The rail reaches past the cutout, on both sides for a bi-parting door.
    expect(box.left).toBeLessThan(-0.8)
    expect(box.right).toBeGreaterThan(0.8)
  })

  test('a door turned to the other face mirrors its band about its centre', () => {
    const single = { mounting: 'face' as const, slidingStyle: 'single' as const, leafCount: 1 }
    const front = doorWallOpening.faceBand!(automatic(single))!
    const back = doorWallOpening.faceBand!(automatic({ ...single, rotation: [0, Math.PI, 0] }))!
    expect(back.left).toBeCloseTo(6 - front.right, 9)
    expect(back.right).toBeCloseTo(6 - front.left, 9)
  })

  test('without a box, the rail over the leaves on the face', () => {
    for (const operator of ['flush', 'hidden', undefined] as const) {
      const door = automatic({ mounting: 'face', operator })
      const rail = getSlidingRail(door, { frame: 0, wall: 0 })!
      expect(doorWallOpening.faceBand!(door)).toEqual({
        left: 3 + rail.left,
        right: 3 + rail.right,
        bottom: 2.1 + 0.05,
        top: 2.1 + 0.05 + SLIDING_RAIL_HEIGHT,
      })
    }
  })

  test('none in the reveal, or for a swing door', () => {
    for (const door of [
      automatic(),
      automatic({ operator: 'flush' }),
      automatic({ mounting: 'face', doorType: 'hinged' }),
    ])
      expect(doorWallOpening.faceBand!(door)).toBeNull()
  })
})

describe('leafCounts', () => {
  test('an automatic sliding style draws its own counts, its preset first', () => {
    expect(
      doorWallOpening.leafCounts!({ doorType: 'sliding', slidingStyle: 'telescopic' }),
    ).toEqual({ counts: [3, 2], label: 'telescopic sliding door' })
  })

  test('any count goes for a patio door or a swing door', () => {
    expect(doorWallOpening.leafCounts!({ doorType: 'sliding', slidingStyle: 'patio' })).toBe(
      undefined,
    )
    expect(doorWallOpening.leafCounts!({ doorType: 'hinged', slidingStyle: 'single' })).toBe(
      undefined,
    )
  })
})

describe('clearPassage', () => {
  test('an automatic sliding door reports the span it leaves fully open', () => {
    const door = automatic({ slidingStyle: 'single', leafCount: 1 })
    expect(doorWallOpening.clearPassage!(door)).toEqual(getDoorClearSpan(door))
  })

  test('nothing for a patio door, a frameless opening or a swing door', () => {
    for (const door of [
      automatic({ slidingStyle: 'patio' }),
      automatic({ openingKind: 'opening' }),
      automatic({ doorType: 'hinged' }),
    ])
      expect(doorWallOpening.clearPassage!(door)).toBeUndefined()
  })
})
