import { describe, expect, test } from 'bun:test'
import { moveNode } from '../agent-operations/move-node'
import { addWallOpening } from '../agent-operations/wall-opening'
import { isAgentRefusal } from '../agent-tools/refusal'
import { getSlidingLeaves } from '../lib/door-sliding'
import { type AnyNode, DoorNode, LevelNode, WallNode, WindowNode } from '../schema'
import { getWallTopOver } from '../services/storey'
import {
  getWallChordFractionAt,
  getWallCurveLength,
  getWallStationAtChordFraction,
} from '../systems/wall/wall-curve'
import { NEW_DOOR_FRAME_THICKNESS } from './door-types'
import { wallOpeningFaceBand } from './wall-opening-of'
import {
  clampDoorToWall,
  clampWindowToWall,
  doorStandsUnderWallTop,
  doorWallEnvelope,
  envelopeReach,
  wallOpeningMargin,
} from './wall-opening-room'
import { planWallOpening } from './wall-openings'

function scene(wall: Partial<WallNode>) {
  const node = WallNode.parse({
    id: 'wall_slope',
    parentId: 'level_slope',
    start: [0, 0],
    end: [4, 0],
    height: 2.5,
    ...wall,
  })
  const level = LevelNode.parse({ id: 'level_slope', children: [node.id] })
  return { wall: node, nodes: { [level.id]: level, [node.id]: node } as Record<string, AnyNode> }
}

// A semicircle on a 4 m chord: radius 2, so station s sits at angle s / 2 and projects onto the
// chord at (1 - cos(s / 2)) / 2, far from s / 4.
const semicircle = { curveOffset: 2 }

describe('a sloped top on a curved wall runs along the chord', () => {
  test('arc-length stations map to the chord fraction the viewer slopes by, and back', () => {
    const { wall } = scene(semicircle)
    const length = getWallCurveLength(wall)
    expect(getWallChordFractionAt(wall, length / 2)).toBeCloseTo(0.5, 6)
    expect(getWallChordFractionAt(wall, length / 4)).toBeCloseTo((1 - Math.cos(Math.PI / 4)) / 2, 3)
    expect(getWallStationAtChordFraction(wall, 0.25)).toBeCloseTo(
      (length / Math.PI) * (Math.PI / 3),
      4,
    )
    expect(getWallChordFractionAt(wall, getWallStationAtChordFraction(wall, 0.8))).toBeCloseTo(
      0.8,
      6,
    )
  })

  test('the top over a span reads the chord position of its ends', () => {
    const { wall, nodes } = scene({ ...semicircle, endHeightOffset: -1.5 })
    const length = getWallCurveLength(wall)
    // The arc midpoint is the chord midpoint: halfway down the slope, though s / chord would say 0.79.
    expect(getWallTopOver(wall, 'level_slope', nodes, 0, 0, length / 2)).toBeCloseTo(1.75, 3)
  })

  test('a window slides to where the curved, sloped top still clears it', () => {
    const { wall, nodes } = scene({ ...semicircle, endHeightOffset: -1.5 })
    // 2.5 m falling to 1 m: 1.5 m of clearance ends at chord fraction 2/3, angle acos(-1/3).
    const limit = (getWallCurveLength(wall) / Math.PI) * Math.acos(-1 / 3)
    const placed = clampWindowToWall(wall, 100, 0.75, 1, 1.5, nodes)
    expect(placed.fits).toBe(true)
    expect(placed.clampedX).toBeCloseTo(limit - 0.5, 4)
  })
})

describe('a flat wall places openings as it did before tops could slope', () => {
  test('an opening taller than a 1 m wall still fits and clamps', () => {
    const { wall, nodes } = scene({ height: 1 })
    expect(clampWindowToWall(wall, 2, 0.5, 1, 1.2, nodes)).toEqual({
      clampedX: 2,
      clampedY: 0.6,
      fits: true,
    })
    expect(clampDoorToWall(wall, 2, 0.9, 2.1, undefined, nodes)).toEqual({
      clampedX: 2,
      clampedY: 1.05,
      fits: true,
    })
  })

  test('an opening wider than the wall still fits, pinned to the start', () => {
    const { wall, nodes } = scene({})
    expect(clampWindowToWall(wall, 3, 1, 5, 1, nodes)).toMatchObject({ clampedX: 2.5, fits: true })
  })

  test('a sloped wall too low everywhere does not fit', () => {
    const { wall, nodes } = scene({ height: 1, endHeightOffset: 0.1 })
    expect(clampWindowToWall(wall, 2, 0.5, 1, 1.2, nodes).fits).toBe(false)
    expect(clampDoorToWall(wall, 2, 0.9, 2.1, undefined, nodes).fits).toBe(false)
  })
})

describe('agents refuse an opening no stretch of a sloped wall can take', () => {
  // 2.5 m at the start falling to 1 m at the end; a flat 2.5 m wall is the control.
  const sloped = { endHeightOffset: -1.5 }
  const refusal = (run: () => unknown) => {
    try {
      run()
    } catch (error) {
      if (isAgentRefusal(error)) return error.code
      throw error
    }
    return null
  }
  const withOpening = (wall: Partial<WallNode>, opening: DoorNode | WindowNode) => {
    const { nodes } = scene({ ...wall, children: [opening.id] })
    return { ...nodes, [opening.id]: opening } as Record<string, AnyNode>
  }
  const window = (height: number) =>
    WindowNode.parse({
      id: 'window_slope',
      parentId: 'wall_slope',
      wallId: 'wall_slope',
      position: [1, 1.2, 0],
      width: 1.2,
      height,
    })
  const door = DoorNode.parse({
    id: 'door_slope',
    parentId: 'wall_slope',
    wallId: 'wall_slope',
    position: [0.6, 1.2, 0],
    width: 0.9,
    height: 2.4,
  })
  const move = (nodes: Record<string, AnyNode>, id: string) =>
    moveNode(nodes as never, { id, by: [0.1, 0] } as never, { activeLevelId: null })

  test('placing a window', () => {
    const tall = { kind: 'window', wallId: 'wall_slope', t: 0.2, width: 1.2, height: 2.4 } as const
    expect(refusal(() => planWallOpening(scene(sloped).nodes as never, tall))).toBe('wall_too_low')
    expect(refusal(() => planWallOpening(scene({}).nodes as never, tall))).toBeNull()
    // One that fits only near the high end slides there instead.
    const planned = planWallOpening(scene(sloped).nodes as never, { ...tall, t: 0.9, height: 1.5 })
    expect(planned.clamped).toBe(true)
  })

  test('placing a door', () => {
    const tall = { kind: 'door', wallId: 'wall_slope', t: 0.15, width: 0.9, height: 2.4 } as const
    expect(refusal(() => planWallOpening(scene(sloped).nodes as never, tall))).toBe('wall_too_low')
    expect(refusal(() => planWallOpening(scene({}).nodes as never, tall))).toBeNull()
  })

  test('a door asked for at the low end of a rising wall slides to where it fits', () => {
    // 1 m at the start rising to 3 m: a 2.1 m door clears from 2.2 m on, centre 2.65 m.
    const rising = { height: 1, endHeightOffset: 2 }
    const request = { kind: 'door', wallId: 'wall_slope', t: 0.1, width: 0.9, height: 2.1 } as const
    const planned = planWallOpening(scene(rising).nodes as never, request)
    expect(planned.clamped).toBe(true)
    expect(planned.localX).toBeCloseTo(2.65, 4)
    expect(
      refusal(() => planWallOpening(scene(rising).nodes as never, { ...request, height: 3.2 })),
    ).toBe('wall_too_low')
    expect(refusal(() => planWallOpening(scene({ height: 2 }).nodes as never, request))).toBe(
      'wall_too_low',
    )

    const low = DoorNode.parse({ ...door, position: [0.6, 1.05, 0], height: 2.1 })
    expect(refusal(() => move(withOpening(rising, low), 'door_slope'))).toBeNull()
    expect(refusal(() => move(withOpening({ height: 2 }, low), 'door_slope'))).toBe('wall_too_low')
  })

  test('a door with a transom slides with its transom to where the whole opening fits', () => {
    // 1 m rising to 3 m: a 2.1 m door under a 0.4 m transom clears 2.5 m from 3 m on.
    const rising = { height: 1, endHeightOffset: 2 }
    const request = {
      kind: 'door',
      wallId: 'wall_slope',
      t: 0.1,
      width: 0.9,
      height: 2.1,
      transomHeight: 0.4,
    } as const
    const planned = planWallOpening(scene(rising).nodes as never, request)
    expect(planned.clamped).toBe(true)
    expect(planned.localX).toBeCloseTo(3.45, 4)
  })

  test('a flat wall too low for an operator box is not said to slope', () => {
    // 2.1 m leaves under a 0.15 m box in the reveal need 2.25 m; the wall is 2.2 m, flat.
    const request = {
      kind: 'door',
      wallId: 'wall_slope',
      t: 0.5,
      width: 1,
      height: 2.1,
      doorType: 'sliding',
      slidingStyle: 'single',
      operator: 'exposed',
    } as const
    let message = ''
    try {
      planWallOpening(scene({ height: 2.2 }).nodes as never, request)
    } catch (error) {
      if (!isAgentRefusal(error)) throw error
      expect(error.code).toBe('wall_too_low')
      message = error.message
    }
    expect(message).toContain('operator box')
    expect(message).not.toContain('slopes')
  })

  test('a flat wall too low for a face-mounted door with a transom over its box is not said to slope', () => {
    // 2.1 m leaves, a 0.2 m box on the face over them and a 0.3 m transom: 2.4 m on a 2.2 m flat wall.
    const request = {
      kind: 'door',
      wallId: 'wall_slope',
      t: 0.5,
      width: 1,
      height: 2.1,
      doorType: 'sliding',
      slidingStyle: 'single',
      operator: 'exposed',
      operatorHeight: 0.15,
      mounting: 'face',
      transomHeight: 0.3,
    } as const
    let message = ''
    try {
      planWallOpening(scene({ height: 2.2 }).nodes as never, request)
    } catch (error) {
      if (!isAgentRefusal(error)) throw error
      expect(error.code).toBe('wall_too_low')
      message = error.message
    }
    expect(message).toContain('too low')
    expect(message).not.toContain('slopes')
  })

  test('a face-mounted box over a door on a sill must clear the wall top with the sill', () => {
    // 2.1 m leaves on a 0.2 m sill, a 0.2 m box on the face over them: 2.5 m up a 2.4 m flat wall.
    const request = (sillHeight: number) =>
      ({
        kind: 'door',
        wallId: 'wall_slope',
        t: 0.5,
        width: 1,
        height: 2.1,
        sillHeight,
        doorType: 'sliding',
        slidingStyle: 'single',
        operator: 'exposed',
        operatorHeight: 0.2,
        mountingOverlap: 0,
        mounting: 'face',
      }) as const
    const nodes = () => scene({ height: 2.4 }).nodes as never
    for (const run of [
      () => planWallOpening(nodes(), request(0.2)),
      () => addWallOpening(nodes(), request(0.2)),
    ]) {
      let message = ''
      try {
        run()
      } catch (error) {
        if (!isAgentRefusal(error)) throw error
        expect(error.code).toBe('wall_too_low')
        message = error.message
      }
      expect(message).toContain('2.40 m high')
      expect(message).toContain('2.50 m')
      expect(message).not.toContain('slopes')
    }
    // On a 0.1 m sill the box tops out at the wall's 2.4 m.
    expect(planWallOpening(nodes(), request(0.1)).sillHeight).toBeCloseTo(0.1, 6)
  })

  test('face-mounted leaves and their rail must clear the wall top whatever the operator', () => {
    // 2.35 m leaves lapping the head by 0.15 m reach 2.50 m, rail over them, on a 2.40 m wall.
    for (const operator of ['hidden', 'flush', undefined] as const) {
      const fields = {
        width: 1,
        height: 2.35,
        doorType: 'sliding',
        slidingStyle: 'single',
        mounting: 'face',
        mountingOverlap: 0.15,
        ...(operator ? { operator } : {}),
      } as const
      const request = { kind: 'door', wallId: 'wall_slope', t: 0.5, ...fields } as const
      const nodes = () => scene({ height: 2.4 }).nodes as never
      for (const run of [
        () => planWallOpening(nodes(), request),
        () => addWallOpening(nodes(), request),
      ]) {
        let message = ''
        try {
          run()
        } catch (error) {
          if (!isAgentRefusal(error)) throw error
          expect(error.code).toBe('wall_too_low')
          message = error.message
        }
        expect(message).toContain('2.40 m high')
        expect(message).not.toContain('slopes')
        expect(message).toContain('what it carries over its head on the wall face')
      }
      const placed = DoorNode.parse({
        ...door,
        position: [2, 1.175, 0],
        frameThickness: NEW_DOOR_FRAME_THICKNESS,
        ...fields,
      })
      expect(refusal(() => move(withOpening({ height: 2.4 }, placed), 'door_slope'))).toBe(
        'wall_too_low',
      )
      // The panel's check, on the door as it stands.
      const standing = withOpening({ height: 2.4 }, placed)
      expect(
        doorStandsUnderWallTop(standing.wall_slope as WallNode, placed, standing as never),
      ).toBe(false)
      // In the reveal the same door stands in its 2.35 m cutout.
      expect(refusal(() => planWallOpening(nodes(), { ...request, mounting: 'reveal' }))).toBeNull()
    }
  })

  test('moving a window or a door', () => {
    expect(refusal(() => move(withOpening(sloped, window(2.4)), 'window_slope'))).toBe(
      'wall_too_low',
    )
    expect(refusal(() => move(withOpening({}, window(2.4)), 'window_slope'))).toBeNull()
    expect(refusal(() => move(withOpening(sloped, door), 'door_slope'))).toBe('wall_too_low')
    expect(refusal(() => move(withOpening({}, door), 'door_slope'))).toBeNull()
  })

  test('moving a door with a transom along a sloped wall slides until the full opening fits (#1252)', () => {
    // 1 m at start rising to 3 m at x = 4 m: a 2.1 m door with a 0.4 m transom (2.5 m cutout)
    // needs ceiling >= 2.5 m, which starts at x = 3.0 m (opening centre >= 3.45 m).
    const rising = { height: 1, endHeightOffset: 2 }
    const transomDoor = DoorNode.parse({
      ...door,
      position: [2.6, 1.05, 0],
      width: 0.9,
      height: 2.1,
      transomHeight: 0.4,
    })
    const moved = move(withOpening(rising, transomDoor), 'door_slope')
    expect(moved.result.clamped).toBe(true)
    expect(moved.result.position[0]).toBeCloseTo(3.45, 4)
    expect(moved.result.position[1]).toBeCloseTo(1.05, 6)

    // With sidelightLeft = 0.2 and transomHeight = 0.2 (1.1 m x 2.3 m cutout, leafOffsetX = +0.1 m):
    // ceiling >= 2.3 m starts at x = 2.6 m, so cutout centre clamps to 3.15 m and leaf X lands at 3.25 m.
    const sidelightTransomDoor = DoorNode.parse({
      ...door,
      position: [2.6, 1.05, 0],
      width: 0.9,
      height: 2.1,
      sidelightLeft: 0.2,
      transomHeight: 0.2,
    })
    const movedSidelight = move(withOpening(rising, sidelightTransomDoor), 'door_slope')
    expect(movedSidelight.result.clamped).toBe(true)
    expect(movedSidelight.result.position[0]).toBeCloseTo(3.25, 4)
    expect(movedSidelight.result.position[1]).toBeCloseTo(1.05, 6)

    // Refused only when no stretch of the sloped wall clears door + transom (2.7 m cutout needs x >= 3.4 m, width 0.9 m needs 3.4 + 0.9 = 4.3 m > 4 m)
    const tooTallTransom = DoorNode.parse({
      ...transomDoor,
      transomHeight: 0.6,
    })
    expect(refusal(() => move(withOpening(rising, tooTallTransom), 'door_slope'))).toBe(
      'wall_too_low',
    )
  })

  test('moving an automatic door slides until its leaves, transom and operator box fit, the box counted once', () => {
    // 1 m at start rising to 3 m at x = 4 m: a 2.1 m leaf, a 0.2 m transom and a 0.15 m exposed
    // operator box in the reveal (2.45 m cutout) need ceiling >= 2.45 m, from x = 2.9 m on.
    const rising = { height: 1, endHeightOffset: 2 }
    const automatic = DoorNode.parse({
      ...door,
      position: [2.6, 1.05, 0],
      width: 0.9,
      height: 2.1,
      doorType: 'sliding',
      slidingStyle: 'single',
      leafCount: 1,
      transomHeight: 0.2,
      operator: 'exposed',
      operatorHeight: 0.15,
    })
    const moved = move(withOpening(rising, automatic), 'door_slope')
    expect(moved.result.clamped).toBe(true)
    expect(moved.result.position[0]).toBeCloseTo(3.35, 4)
    expect(moved.result.position[1]).toBeCloseTo(1.05, 6)
  })

  test('a box on the face slides with its rail, not just its cutout, from a falling top', () => {
    // 3 m at the start falling to 1 m at x = 6 m. The leaf parks right, toward the low end, and
    // the box over it runs along that rail, well past the cutout: 2.3 m high, it clears the top
    // only up to x = 2.1 m, where the 2.1 m cutout alone would go on to x = 2.7 m.
    const falling = { end: [6, 0], height: 3, endHeightOffset: -2 } as const
    const fields = {
      width: 0.9,
      height: 2.1,
      doorType: 'sliding',
      slidingStyle: 'single',
      slideDirection: 'right',
      operator: 'exposed',
      operatorHeight: 0.2,
      mountingOverlap: 0,
      mounting: 'face',
    } as const
    const request = { kind: 'door', wallId: 'wall_slope', t: 1.8 / 6, ...fields } as const
    const placed = DoorNode.parse({
      ...door,
      position: [1.6, 1.05, 0],
      frameThickness: NEW_DOOR_FRAME_THICKNESS,
      ...fields,
    })
    const planned = planWallOpening(scene(falling).nodes as never, request).node
    const added = addWallOpening(scene(falling).nodes as never, request).changes.create[0]!
      .node as DoorNode
    const moved = move(withOpening(falling, placed), 'door_slope').result
    for (const x of [planned.position[0], added.position[0], moved.position[0]]) {
      const box = wallOpeningFaceBand({ ...placed, position: [x, 1.05, 0] })!
      const { wall, nodes } = scene(falling)
      expect(box.right).toBeGreaterThan(x + 0.9)
      expect(box.top).toBeLessThanOrEqual(
        getWallTopOver(wall, 'level_slope', nodes, 0, box.left, box.right) + 1e-6,
      )
    }
    expect(moved.clamped).toBe(true)
  })
})

describe('add_door, move_node and planWallOpening agree on a door against the wall top', () => {
  // 6 m long. Tall and low flat tops; a top rising 1 m to 3 m that some stretch clears, and one
  // rising 1 m to 2 m that none does. The tallest door below needs 2.6 m, the shortest 2.1 m.
  const walls = {
    'flat, tall enough': { top: { height: 3 }, expect: 'placed' },
    'flat, too low': { top: { height: 2 }, expect: 'too low' },
    'sloped, clear at its high end': { top: { height: 1, endHeightOffset: 2 }, expect: 'slid' },
    'sloped, too low everywhere': { top: { height: 1, endHeightOffset: 1 }, expect: 'slopes' },
    // Over the 2.1 m leaves, not over what laps the head on the face: told by `need` below.
    'flat, just over the leaves': { top: { height: 2.12 }, expect: 'need' },
    'sloped, just over the leaves at its high end': {
      top: { height: 2, endHeightOffset: 0.2 },
      expect: 'need',
    },
  } as const
  // The box stands 0.2 m over the 2.1 m leaves either way: in the reveal (its head in the
  // cutout, under the transom) or on the face (beside the transom, lapping no head).
  const box = { operator: 'exposed', operatorHeight: 0.2, mountingOverlap: 0 } as const
  const boxes = {
    'a plain door': {},
    'an automatic door without a box': {
      doorType: 'sliding',
      slidingStyle: 'single',
      operator: 'hidden',
    },
    'an automatic door with a box': { doorType: 'sliding', slidingStyle: 'single', ...box },
    'an automatic door with a flush operator': {
      doorType: 'sliding',
      slidingStyle: 'single',
      operator: 'flush',
    },
    'a manual automatic-style door': { doorType: 'sliding', slidingStyle: 'single' },
  } as const
  // A frame as deep as the wall, or a shallow one: neither changes what the wall must clear.
  const frames = { 'a frame through the wall': undefined, 'a 70 mm frame': 0.07 } as const
  const transoms = {
    'no transom': undefined,
    'a transom lower than the box': 0.1,
    'a transom as tall as the box': 0.2,
    'a transom taller than the box': 0.3,
  } as const
  const mountings = ['reveal', 'face'] as const

  type Outcome = { code: 'ok'; x: number; clamped: boolean } | { code: string; slopes: boolean }
  const outcome = (run: () => { x: number; clamped: boolean }): Outcome => {
    try {
      return { code: 'ok', ...run() }
    } catch (error) {
      if (!isAgentRefusal(error)) throw error
      return { code: error.code, slopes: error.message.includes('slopes') }
    }
  }
  const wallOf = (top: Partial<WallNode>, children: string[] = []) =>
    scene({ end: [6, 0], ...top, children }).nodes

  /**
   * Worked out apart from the code under test: the height the door needs over its cutout (leaves,
   * a box in the reveal, the transom) and, on the face, over its rail (leaves lapping the head by
   * the overlap, the 3 cm rail they hang from, or an exposed box over them).
   */
  const need = (kind: Partial<DoorNode>, mounting: string, transomHeight = 0) => {
    const exposed = kind.operator === 'exposed'
    const cutout = 2.1 + (exposed && mounting === 'reveal' ? 0.2 : 0) + transomHeight
    if (kind.doorType !== 'sliding' || mounting !== 'face') return { cutout, face: 0 }
    const overlap = kind.mountingOverlap ?? 0.05
    return { cutout, face: 2.1 + overlap + (exposed ? 0.2 : 0.03) }
  }

  for (const [wallName, wall] of Object.entries(walls))
    for (const [boxName, kind] of Object.entries(boxes))
      for (const [transomName, transomHeight] of Object.entries(transoms))
        for (const mounting of mountings)
          for (const [frameName, frameDepth] of Object.entries(frames))
            test(`${boxName}, ${transomName}, ${mounting}, ${frameName}, on a wall ${wallName}`, () => {
              const fields = {
                width: 0.9,
                height: 2.1,
                ...kind,
                mounting,
                ...(transomHeight === undefined ? {} : { transomHeight }),
              }
              const depth = frameDepth === undefined ? {} : { frameDepth }
              const request = { kind: 'door', wallId: 'wall_slope', t: 2.5 / 6, ...fields } as const
              const planned = outcome(() => {
                const plan = planWallOpening(wallOf(wall.top) as never, request)
                return { x: plan.localX, clamped: plan.clamped }
              })
              const added = outcome(() => {
                const { result } = addWallOpening(wallOf(wall.top) as never, request)
                return { x: result.localX, clamped: result.clamped }
              })
              const placed = DoorNode.parse({
                id: 'door_slope',
                parentId: 'wall_slope',
                wallId: 'wall_slope',
                position: [2.4, 1.05, 0],
                // As add_door writes it: the frame sets the rail a box on the face runs along.
                frameThickness: NEW_DOOR_FRAME_THICKNESS,
                ...fields,
                ...depth,
              })
              const moved = outcome(() => {
                const nodes = { ...wallOf(wall.top, [placed.id]), [placed.id]: placed }
                const { result } = moveNode(
                  nodes as never,
                  { id: placed.id, by: [0.1, 0] } as never,
                  {
                    activeLevelId: null,
                  },
                )
                return { x: result.position[0], clamped: result.clamped }
              })

              for (const result of [planned, added, moved]) {
                if (wall.expect === 'placed')
                  expect(result).toEqual({ code: 'ok', x: expect.closeTo(2.5, 6), clamped: false })
                if (wall.expect === 'slid')
                  expect(result).toMatchObject({ code: 'ok', clamped: true })
                if (wall.expect === 'too low')
                  expect(result).toEqual({ code: 'wall_too_low', slopes: false })
                if (wall.expect === 'slopes')
                  expect(result).toEqual({ code: 'wall_too_low', slopes: true })
              }
              // Where the top is just over the leaves, the door is placed only if all it needs
              // stands under the top where it lands: its cutout, and on the face its rail.
              const needed = need(kind as Partial<DoorNode>, mounting, transomHeight)
              const { wall: host, nodes: hostNodes } = scene({ end: [6, 0], ...wall.top })
              const railOf = (x: number) => {
                const at = DoorNode.parse({ ...placed, position: [x, 1.05, 0] })
                const leaves = getSlidingLeaves(at)
                const edges = leaves.flatMap((l) =>
                  [0, l.travel].flatMap((d) => [
                    x + l.x + d - l.width / 2,
                    x + l.x + d + l.width / 2,
                  ]),
                )
                return [Math.min(...edges), Math.max(...edges)] as const
              }
              for (const result of [planned, added, moved]) {
                if (wall.expect === 'need' && 'slopes' in result) {
                  // Refused: nowhere along the wall clears what the door needs.
                  const best = getWallTopOver(host, 'level_slope', hostNodes, 0, 5.1, 6)
                  expect(Math.max(needed.cutout, needed.face)).toBeGreaterThan(best - 1e-6)
                }
                if (result.code !== 'ok') continue
                expect(needed.cutout).toBeLessThanOrEqual(
                  getWallTopOver(
                    host,
                    'level_slope',
                    hostNodes,
                    0,
                    result.x - 0.45,
                    result.x + 0.45,
                  ) + 1e-6,
                )
                if (!needed.face) continue
                const [left, right] = railOf(result.x)
                expect(needed.face).toBeLessThanOrEqual(
                  getWallTopOver(host, 'level_slope', hostNodes, 0, left, right) + 1e-6,
                )
              }
              // Wherever a door lands, a box on the face stands under the top along its whole rail.
              for (const result of [planned, added, moved]) {
                const box =
                  result.code === 'ok' &&
                  wallOpeningFaceBand({ ...placed, position: [result.x, 1.05, 0] })
                if (!box) continue
                const { wall: host, nodes } = scene({ end: [6, 0], ...wall.top })
                expect(box.top).toBeLessThanOrEqual(
                  getWallTopOver(host, 'level_slope', nodes, 0, box.left, box.right) + 1e-6,
                )
              }
              // Slid along a rising top, the three land the door on the same spot.
              if (planned.code === 'ok' && added.code === 'ok' && moved.code === 'ok') {
                expect(added.x).toBeCloseTo(planned.x, 6)
                expect(moved.x).toBeCloseTo(planned.x, 6)
              }
            })
})

describe('face-mounted parts stay on their wall, end to end', () => {
  // A 1 m single leaf parking right on the face of a 3 m wall: its rail runs about 1.1 m past the
  // cutout on that side.
  const fields = {
    width: 1,
    height: 2.1,
    doorType: 'sliding',
    slidingStyle: 'single',
    slideDirection: 'right',
    mounting: 'face',
  } as const
  const placedAt = (x: number) =>
    DoorNode.parse({
      id: 'door_slope',
      parentId: 'wall_slope',
      wallId: 'wall_slope',
      position: [x, 1.05, 0],
      frameThickness: NEW_DOOR_FRAME_THICKNESS,
      ...fields,
    })
  const onWall = (x: number, length = 3) => {
    const band = wallOpeningFaceBand(placedAt(x))!
    expect(band.right).toBeGreaterThan(x + 1.5)
    return band.left >= -1e-9 && band.right <= length + 1e-9
  }

  test('the clamp, add_door and move_node keep the rail short of the wall end', () => {
    const { wall, nodes } = scene({ end: [3, 0] })
    const clamped = clampDoorToWall(wall, 2.5, 1, 2.1, placedAt(2.5), nodes)
    expect(clamped.fits).toBe(true)
    expect(onWall(clamped.clampedX)).toBe(true)
    const request = { kind: 'door', wallId: 'wall_slope', t: 2.5 / 3, ...fields } as const
    expect(
      onWall(planWallOpening(scene({ end: [3, 0] }).nodes as never, request).node.position[0]),
    ).toBe(true)
    const withDoor = {
      ...scene({ end: [3, 0], children: ['door_slope'] }).nodes,
      door_slope: placedAt(0.8),
    }
    const moved = moveNode(withDoor as never, { id: 'door_slope', by: [1, 0] } as never, {
      activeLevelId: null,
    })
    expect(onWall(moved.result.position[0])).toBe(true)
    // The panel's check tells a door whose rail runs off the end.
    expect(doorStandsUnderWallTop(wall, placedAt(2.4), nodes as never)).toBe(false)
    expect(doorStandsUnderWallTop(wall, placedAt(0.8), nodes as never)).toBe(true)
  })

  test('a door on a sill keeps its rail short of the wall end too', () => {
    const request = {
      kind: 'door',
      wallId: 'wall_slope',
      t: 0.95,
      sillHeight: 0,
      ...fields,
    } as const
    const planned = planWallOpening(scene({ end: [3, 0] }).nodes as never, request)
    expect(onWall(planned.node.position[0])).toBe(true)
  })

  test('the curtain perimeter frame does not lift the leaf off the finished floor', () => {
    const { nodes } = scene({ wallType: 'curtain' })
    for (const sillHeight of [undefined, 0, 0.01]) {
      const placed = planWallOpening(nodes as never, {
        kind: 'door',
        wallId: 'wall_slope',
        t: 0.4,
        ...fields,
        sillHeight,
      })
      expect(placed.node.position[1] - fields.height / 2).toBeCloseTo(sillHeight ?? 0, 6)
    }
  })

  test('a curtain wall keeps the rail off its frame', () => {
    const draft = { ...fields, frameThickness: NEW_DOOR_FRAME_THICKNESS }
    const reach = envelopeReach(doorWallEnvelope(draft))
    const span = reach.right - reach.left
    const { wall } = scene({ wallType: 'curtain' })
    const margin = wallOpeningMargin(wall)
    expect(margin).toBeGreaterThan(0)
    const length = span + margin
    const refusal = (top: Partial<WallNode>) => {
      try {
        planWallOpening(scene({ end: [length, 0], ...top }).nodes as never, {
          kind: 'door',
          wallId: 'wall_slope',
          t: 0.5,
          ...fields,
        })
      } catch (error) {
        if (!isAgentRefusal(error)) throw error
        return error.code
      }
      return null
    }
    expect(refusal({})).toBeNull()
    expect(refusal({ wallType: 'curtain' })).toBe('wall_too_short')
  })

  test('a wall too short for the rail refuses the door', () => {
    let code = ''
    try {
      planWallOpening(scene({ end: [1.8, 0] }).nodes as never, {
        kind: 'door',
        wallId: 'wall_slope',
        t: 0.5,
        ...fields,
      })
    } catch (error) {
      if (!isAgentRefusal(error)) throw error
      code = error.code
    }
    expect(code).toBe('wall_too_short')
  })
})

describe('a door on a sill slides with what it carries over its head, as one on the floor', () => {
  // 3 m at the start falling to 2 m at x = 6 m. A face-mounted single leaf parking right, 0.2 m
  // sill, 2.1 m leaves lapping the head by 0.05 m under their rail: 2.38 m from the floor along
  // the rail, clear up to x = 3.72 m, where the cutout alone would stand at x = 4 m.
  const falling = { end: [6, 0], height: 3, endHeightOffset: -1 } as const
  const fields = {
    width: 0.9,
    height: 2.1,
    doorType: 'sliding',
    slidingStyle: 'single',
    slideDirection: 'right',
    mounting: 'face',
  } as const

  for (const operator of [undefined, 'hidden', 'exposed'] as const)
    test(`${operator ?? 'manual'}: add_door slides it to where its rail clears, not refuses it`, () => {
      const request = {
        kind: 'door',
        wallId: 'wall_slope',
        t: 4 / 6,
        sillHeight: 0.2,
        ...fields,
        ...(operator ? { operator, operatorHeight: 0.15 } : {}),
      } as const
      const planned = planWallOpening(scene(falling).nodes as never, request)
      expect(planned.clamped).toBe(true)
      expect(planned.sillHeight).toBeCloseTo(0.2, 6)
      const door = DoorNode.parse({
        id: 'door_slope',
        parentId: 'wall_slope',
        wallId: 'wall_slope',
        ...fields,
        ...(operator ? { operator, operatorHeight: 0.15 } : {}),
        frameThickness: NEW_DOOR_FRAME_THICKNESS,
        position: planned.node.position,
      })
      const { wall, nodes } = scene(falling)
      expect(doorStandsUnderWallTop(wall, door, nodes as never)).toBe(true)
      // On the floor it lands as far along, less what the sill takes.
      const onFloor = planWallOpening(scene(falling).nodes as never, {
        ...request,
        sillHeight: undefined,
      })
      expect(planned.node.position[0]).toBeLessThan(onFloor.node.position[0])
    })
})

test('an ordinary door on a curtain wall keeps the length check it had', () => {
  // A 0.9 m hinged door on a 0.95 m curtain wall: no wider than the wall, so not refused as short,
  // whatever the frame the clamp then keeps it off.
  let code: string | null = null
  try {
    planWallOpening(scene({ end: [0.95, 0], wallType: 'curtain' }).nodes as never, {
      kind: 'door',
      wallId: 'wall_slope',
      t: 0.5,
      width: 0.9,
      height: 2.1,
    })
  } catch (error) {
    if (!isAgentRefusal(error)) throw error
    code = error.code
  }
  expect(code).toBeNull()
})
