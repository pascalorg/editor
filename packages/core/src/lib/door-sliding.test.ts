import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import {
  DoorNode,
  doorSlidingLeafCount,
  doorWallFaces,
  getDoorClearSpan,
  getDoorHeadroom,
  getDoorOpeningSize,
  getSlidingLeaves,
  SLIDING_LEAF_DEPTH,
  SLIDING_LEAF_LAP,
  SLIDING_TRACK_GAP,
  slidingTrackZ,
} from '../index'

const sliding = (over: Partial<DoorNode>) =>
  DoorNode.parse({ doorType: 'sliding', frameThickness: 0.05, ...over })

/** A frame as deep as its wall. */
const through = (d: number) => ({ frame: d, wall: d })
const width = (span: { left: number; right: number }) => span.right - span.left

describe('outboard leaf layout', () => {
  test('a single leaf spans the leaf opening and rides track 1', () => {
    const [leaf, ...rest] = getSlidingLeaves(
      sliding({ slidingStyle: 'single', leafCount: 1, width: 1, sidelightLeft: 1.1 }),
    )
    expect(rest).toEqual([])
    expect(leaf!.side).toBe('left')
    expect(leaf!.track).toBe(1)
    expect(leaf!.width).toBeCloseTo(0.9 + SLIDING_LEAF_LAP, 9)
    // it laps the parking jamb and meets the far jamb exactly
    expect(leaf!.x + leaf!.width / 2).toBeCloseTo(0.45, 9)
    expect(leaf!.travel).toBeCloseTo(-0.9, 9)
  })

  test('a single leaf parking right mirrors the left one', () => {
    const left = getSlidingLeaves(
      sliding({ slidingStyle: 'single', leafCount: 1, width: 1, sidelightLeft: 1.1 }),
    )
    const right = getSlidingLeaves(
      sliding({
        slidingStyle: 'single',
        leafCount: 1,
        width: 1,
        sidelightRight: 1.1,
        slideDirection: 'right',
      }),
    )
    expect(right.map((leaf) => leaf.side)).toEqual(['right'])
    expect(right[0]!.x).toBeCloseTo(-left[0]!.x, 9)
    expect(right[0]!.travel).toBeCloseTo(-left[0]!.travel, 9)
  })

  test('bi-parting leaves meet at the centre on the same track and part both ways', () => {
    const leaves = getSlidingLeaves(
      sliding({
        slidingStyle: 'bi-parting',
        leafCount: 2,
        width: 1.6,
        sidelightLeft: 0.9,
        sidelightRight: 0.9,
      }),
    )
    expect(leaves.map((leaf) => [leaf.side, leaf.track])).toEqual([
      ['left', 1],
      ['right', 1],
    ])
    const [left, right] = leaves as [(typeof leaves)[0], (typeof leaves)[0]]
    expect(left.x + left.width / 2).toBeCloseTo(0, 9)
    expect(right.x - right.width / 2).toBeCloseTo(0, 9)
    expect(left.travel).toBeCloseTo(-0.75, 9)
    expect(right.travel).toBeCloseTo(0.75, 9)
  })

  test('telescopic leaves run at 1:2:…:n and all stack at the same place, open', () => {
    const leaves = getSlidingLeaves(
      sliding({ slidingStyle: 'telescopic', leafCount: 3, width: 1.5, sidelightLeft: 0.6 }),
    )
    const pitch = 1.4 / 3
    expect(leaves.map((leaf) => leaf.track)).toEqual([1, 2, 3])
    expect(leaves.map((leaf) => leaf.travel / leaves[0]!.travel)).toEqual(
      [1, 2, 3].map((ratio) => expect.closeTo(ratio, 9)),
    )
    expect(leaves[0]!.travel).toBeCloseTo(-pitch, 9)
    const open = leaves.map((leaf) => leaf.x + leaf.travel)
    // behind the 0.6 m side panel, past the jamb at -0.7
    for (const x of open) expect(x).toBeCloseTo(-0.7 - leaves[0]!.width / 2, 9)
  })

  test('centre-opening telescopic leaves: n tracks on each side', () => {
    const leaves = getSlidingLeaves(
      sliding({
        slidingStyle: 'telescopic-bi-parting',
        leafCount: 6,
        width: 2.4,
        sidelightLeft: 0.5,
        sidelightRight: 0.5,
      }),
    )
    expect(leaves.map((leaf) => `${leaf.side}${leaf.track}`)).toEqual([
      'left1',
      'left2',
      'left3',
      'right1',
      'right2',
      'right3',
    ])
    const pitch = 2.3 / 2 / 3
    expect(leaves.map((leaf) => leaf.travel)).toEqual(
      [-1, -2, -3, 1, 2, 3].map((i) => expect.closeTo(i * pitch, 9)),
    )
  })

  test('the leaves move linearly with operationState', () => {
    const door = sliding({
      slidingStyle: 'telescopic',
      leafCount: 2,
      width: 1.2,
      sidelightLeft: 0.7,
    })
    const at = (t: number) => getDoorClearSpan(door, t)
    expect(width(at(0))).toBeCloseTo(0, 9)
    expect(width(at(0.25))).toBeCloseTo(width(at(1)) / 4, 9)
    expect(width(at(0.5))).toBeCloseTo(width(at(1)) / 2, 9)
  })

  test('when the stack intrudes by more than a pitch, the leaf nearest the jamb stays still', () => {
    const leaves = getSlidingLeaves(
      sliding({ slidingStyle: 'telescopic', leafCount: 3, width: 1.5 }),
    )
    const pitch = 1.4 / 3
    const intrusion = pitch + SLIDING_LEAF_LAP
    expect(leaves[0]!.travel).toBeCloseTo(0, 12)
    expect(leaves[1]!.travel).toBeCloseTo(-(2 * pitch - intrusion), 9)
    expect(leaves[2]!.travel).toBeCloseTo(-(3 * pitch - intrusion), 9)
  })

  test('patio, bypass and other door types have no outboard leaves', () => {
    expect(getSlidingLeaves(sliding({ leafCount: 2 }))).toEqual([])
    expect(getSlidingLeaves(sliding({ slidingStyle: 'bypass', leafCount: 3 }))).toEqual([])
    expect(
      getSlidingLeaves(DoorNode.parse({ doorType: 'pocket', slidingStyle: 'single' })),
    ).toEqual([])
  })
})

describe('leaf count', () => {
  test('an invalid count resolves to the nearest one the style allows', () => {
    const count = (slidingStyle: DoorNode['slidingStyle'], leafCount: DoorNode['leafCount']) =>
      doorSlidingLeafCount({ slidingStyle, leafCount })
    expect([1, 2, 6].map((n) => count('single', n as DoorNode['leafCount']))).toEqual([1, 1, 1])
    expect([1, 4].map((n) => count('bi-parting', n as DoorNode['leafCount']))).toEqual([2, 2])
    expect([1, 2, 3, 4, 8].map((n) => count('telescopic', n as DoorNode['leafCount']))).toEqual([
      2, 2, 3, 3, 3,
    ])
    expect(
      [1, 2, 3, 4, 6, 8].map((n) => count('telescopic-bi-parting', n as DoorNode['leafCount'])),
    ).toEqual([4, 4, 4, 4, 6, 6])
    // patio and bypass as `slidingPanels` draws them: 2 to 4 panels
    expect([1, 3, 6, 8].map((n) => count(undefined, n as DoorNode['leafCount']))).toEqual([
      2, 3, 4, 4,
    ])
  })

  test('the layout uses the resolved count', () => {
    const leaves = getSlidingLeaves(
      sliding({ slidingStyle: 'bi-parting', leafCount: 6, width: 1.6 }),
    )
    expect(leaves).toHaveLength(2)
  })
})

describe('track depth', () => {
  test('each track stands one leaf depth and gap further toward the front face', () => {
    expect(slidingTrackZ({}, 1, through(0.1))).toBeCloseTo(0.08, 9)
    expect(slidingTrackZ({}, 3, through(0.1))).toBeCloseTo(0.18, 9)
    // a 3+3 stack reaches 0.2 m from the frame plane, 0.15 m past a 0.1 m frame's face
    expect(slidingTrackZ({}, 3, through(0.1)) + SLIDING_LEAF_DEPTH / 2).toBeCloseTo(0.2, 9)
  })

  test('in the reveal track 1 clears the frame face by one gap, however deep the frame', () => {
    for (const frameDepth of [0.05, 0.1, 0.2, 0.3])
      expect(slidingTrackZ({}, 1, through(frameDepth)) - SLIDING_LEAF_DEPTH / 2).toBeCloseTo(
        frameDepth / 2 + SLIDING_TRACK_GAP,
        9,
      )
  })

  test('face-mounted tracks start from the wall face, past the mounting offset', () => {
    expect(slidingTrackZ({ mounting: 'face' }, 1, through(0.2))).toBeCloseTo(0.1 + 0.02 + 0.05, 9)
    expect(slidingTrackZ({ mounting: 'face', mountingOffset: 0 }, 2, through(0.2))).toBeCloseTo(
      0.2,
      9,
    )
  })

  test('face-mounted tracks read the wall, not the frame, for the wall face', () => {
    // A 70 mm frame in a 300 mm wall, 20 mm off it: the face is at 150 mm, not 35 mm.
    const door = { mounting: 'face', mountingOffset: 0.02 } as const
    const z = slidingTrackZ(door, 1, { frame: 0.07, wall: 0.3 })
    expect(z - SLIDING_LEAF_DEPTH / 2).toBeGreaterThanOrEqual(0.15 + 0.02)
    expect(z).toBeCloseTo(0.15 + 0.02 + 0.05, 9)
    // A frame standing proud of the wall is cleared instead.
    expect(slidingTrackZ(door, 1, { frame: 0.4, wall: 0.2 })).toBeCloseTo(0.2 + 0.02 + 0.05, 9)
    // In the reveal the frame's face still sets the track.
    expect(slidingTrackZ({}, 1, { frame: 0.07, wall: 0.3 })).toBeCloseTo(
      slidingTrackZ({}, 1, through(0.07)),
      9,
    )
  })

  test('a door set off the wall centre measures from the nearer face', () => {
    const depth = { frame: 0.07, wall: 0.3 }
    const set = doorWallFaces({ position: [0, 0, 0.05], rotation: [0, 0, 0] }, depth)
    expect(set.front).toBeCloseTo(0.1, 9)
    expect(set.back).toBeCloseTo(0.2, 9)
    // Turned round, its front is the wall's other face.
    const turned = doorWallFaces({ position: [0, 0, 0.05], rotation: [0, Math.PI, 0] }, depth)
    expect(turned.front).toBeCloseTo(0.2, 9)
    expect(turned.back).toBeCloseTo(0.1, 9)
  })
})

describe('clear span', () => {
  test('a preset whose side panels hold the leaves clears the whole leaf opening', () => {
    for (const door of [
      sliding({ slidingStyle: 'single', leafCount: 1, width: 1, sidelightLeft: 1.1 }),
      sliding({
        slidingStyle: 'bi-parting',
        leafCount: 2,
        width: 1.6,
        sidelightLeft: 0.9,
        sidelightRight: 0.9,
      }),
      sliding({ slidingStyle: 'telescopic', leafCount: 2, width: 1.2, sidelightLeft: 0.7 }),
      sliding({ slidingStyle: 'telescopic', leafCount: 3, width: 1.5, sidelightLeft: 0.6 }),
      sliding({
        slidingStyle: 'telescopic-bi-parting',
        leafCount: 4,
        width: 2,
        sidelightLeft: 0.6,
        sidelightRight: 0.6,
      }),
      sliding({
        slidingStyle: 'telescopic-bi-parting',
        leafCount: 6,
        width: 2.4,
        sidelightLeft: 0.5,
        sidelightRight: 0.5,
      }),
    ]) {
      const span = getDoorClearSpan(door)
      expect(span.left).toBeCloseTo(-(door.width - 0.1) / 2, 9)
      expect(span.right).toBeCloseTo((door.width - 0.1) / 2, 9)
    }
  })

  test('a short side panel leaves the stack in the way: the span is W − δ, off-centre', () => {
    // W = 0.9, leaf 0.93, room behind a 0.6 panel 0.55, so δ = 0.38
    const left = getDoorClearSpan(
      sliding({ slidingStyle: 'single', leafCount: 1, width: 1, sidelightLeft: 0.6 }),
    )
    expect(left.left).toBeCloseTo(-0.45 + 0.38, 9)
    expect(left.right).toBeCloseTo(0.45, 9)
    const right = getDoorClearSpan(
      sliding({
        slidingStyle: 'single',
        leafCount: 1,
        width: 1,
        sidelightRight: 0.6,
        slideDirection: 'right',
      }),
    )
    expect(right.left).toBeCloseTo(-0.45, 9)
    expect(right.right).toBeCloseTo(0.45 - 0.38, 9)
  })

  test('uneven side panels: each side of a bi-parting door clears its own way', () => {
    // half-zone 0.75, leaf 0.78; rooms 0.85 (δ 0) and 0.35 (δ 0.43)
    const span = getDoorClearSpan(
      sliding({
        slidingStyle: 'bi-parting',
        leafCount: 2,
        width: 1.6,
        sidelightLeft: 0.9,
        sidelightRight: 0.4,
      }),
    )
    expect(span.left).toBeCloseTo(-0.75, 9)
    expect(span.right).toBeCloseTo(0.75 - 0.43, 9)
  })

  test('a face-mounted door parks on the wall and clears the leaf opening without side panels', () => {
    const span = getDoorClearSpan(
      sliding({ slidingStyle: 'bi-parting', leafCount: 2, width: 1.6, mounting: 'face' }),
    )
    expect(width(span)).toBeCloseTo(1.5, 9)
  })

  test('every other door keeps its frame-to-frame width, open or closed', () => {
    for (const t of [0, 1]) {
      expect(getDoorClearSpan(DoorNode.parse({ width: 0.9, frameThickness: 0.05 }), t)).toEqual({
        left: -0.4,
        right: 0.4,
      })
      expect(getDoorClearSpan(sliding({ width: 1.5, leafCount: 2 }), t)).toEqual({
        left: -0.7,
        right: 0.7,
      })
      expect(getDoorClearSpan(DoorNode.parse({ width: 1.2, openingKind: 'opening' }), t)).toEqual({
        left: -0.6,
        right: 0.6,
      })
    }
  })
})

describe('opening size', () => {
  test('an outboard sliding door cuts its side panels and transom; patio and bypass do not', () => {
    const lights = {
      width: 1.6,
      height: 2.1,
      sidelightLeft: 0.9,
      sidelightRight: 0.5,
      transomHeight: 0.3,
    }
    expect(getDoorOpeningSize(sliding({ ...lights, slidingStyle: 'bi-parting' }))).toEqual({
      width: 3,
      height: 2.4,
      leafOffsetX: 0.2,
      headHeight: 0,
    })
    for (const slidingStyle of [undefined, 'patio', 'bypass'] as const)
      expect(getDoorOpeningSize(sliding({ ...lights, slidingStyle }))).toEqual({
        width: 1.6,
        height: 2.1,
        leafOffsetX: 0,
        headHeight: 0,
      })
  })
})

// Every door saved in the corpus fixtures keeps its cutout and its clear span: none of them has an
// outboard style, so the new branches must not reach them.
describe('saved doors are unchanged', () => {
  const corpus = new URL('./__fixtures__/plate-corpus/', import.meta.url)
  const doors = readdirSync(corpus, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.json'))
    .flatMap((file) => {
      const found: unknown[] = []
      const visit = (value: unknown) => {
        if (Array.isArray(value)) value.forEach(visit)
        else if (value && typeof value === 'object') {
          if ((value as { type?: unknown }).type === 'door') found.push(value)
          else Object.values(value).forEach(visit)
        }
      }
      visit(JSON.parse(readFileSync(new URL(file, corpus), 'utf8')))
      return found.map((node) => ({ file, door: DoorNode.parse(node) }))
    })

  test('the corpus holds sliding, swing and other doors', () => {
    expect(doors.length).toBeGreaterThan(150)
    expect(new Set(doors.map(({ door }) => door.doorType))).toContain('sliding')
  })

  test('cutout, head, headroom and clear span as before', () => {
    for (const { door } of doors) {
      const swing =
        ['hinged', 'double', 'french'].includes(door.doorType) && door.openingKind !== 'opening'
      const left = swing ? (door.sidelightLeft ?? 0) : 0
      const right = swing ? (door.sidelightRight ?? 0) : 0
      expect(getDoorOpeningSize(door)).toEqual({
        width: door.width + left + right,
        height: door.height + (swing ? (door.transomHeight ?? 0) : 0),
        leafOffsetX: (left - right) / 2,
        headHeight: 0,
      })
      expect(getDoorHeadroom(door)).toBe(getDoorOpeningSize(door).height)
      const clear =
        door.openingKind === 'opening' ? door.width : door.width - 2 * door.frameThickness
      expect(getDoorClearSpan(door)).toEqual({ left: -clear / 2, right: clear / 2 })
      expect(getSlidingLeaves(door)).toEqual([])
    }
  })
})
