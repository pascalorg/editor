import { describe, expect, test } from 'bun:test'
import { z } from 'zod'
import { AGENT_OPERATIONS } from '../agent-operations'
import { createRoomTool } from '../agent-tools/create-room'
import { type AgentRefusal, isAgentRefusal } from '../agent-tools/refusal'
import { addDoorTool, addWindowTool } from '../agent-tools/wall-openings'
import { getDoorOpeningSize } from '../lib/door-opening'
import { openingHostFacing } from '../lib/opening-casing'
import { getOpeningWallCut } from '../lib/opening-floor-datum'
import {
  type AnyNode,
  type DoorNode,
  type LevelNode,
  RAILING_GUARD_HEIGHT,
  railingWallDefaults,
  SlabNode,
  WallNode,
  type WallNode as WallNodeType,
} from '../schema'
import { OPENING_SCENE, openingScene, WALL_OPENING_CASES } from './__fixtures__/wall-opening-cases'
import { clampDoorToWall, doorStandsUnderWallTop } from './wall-opening-room'
import { placedDoorFace, planWallOpening } from './wall-openings'

// Layer 1 of 3: the operation both agent surfaces call. The cases are the spec.
describe('planWallOpening', () => {
  for (const c of WALL_OPENING_CASES) {
    test(c.name, () => {
      const { nodes } = openingScene()
      const input = { kind: c.tool === 'add_door' ? 'door' : 'window', ...c.input } as never
      if ('refusal' in c.expect) {
        let error: unknown
        try {
          planWallOpening(nodes, input)
        } catch (thrown) {
          error = thrown
        }
        expect(isAgentRefusal(error)).toBe(true)
        expect((error as AgentRefusal).code).toBe(c.expect.refusal)
        for (const text of c.expect.mentions ?? []) expect((error as Error).message).toContain(text)
        return
      }
      const planned = planWallOpening(nodes, input)
      expect(planned.localX).toBeCloseTo(c.expect.localX, 6)
      expect(planned.node.position[0]).toBeCloseTo(c.expect.localX, 6)
      expect(planned.node.position[1]).toBeCloseTo(c.expect.centerY, 6)
      expect(planned.clamped).toBe(c.expect.clamped)
      expect(planned.node.casingFaceA).toBe(true)
      expect(planned.node.casingFaceB).toBe(true)
      expect(planned.node.frameThickness).toBe(0.02)
      if (c.expect.glassPanels) expect(JSON.stringify(planned.node)).toContain('"glass"')
      if (c.expect.node) expect(planned.node).toMatchObject(c.expect.node)
    })
  }
})

// Not a shared case: core stands a window taller than its wall on the floor and says it clamped,
// while a host refuses what pokes above the wall when it writes it ("The window does not fit").
describe('a window taller than its wall, with no sill given', () => {
  test('stands on the floor and is reported clamped', () => {
    const { nodes } = openingScene()
    const planned = planWallOpening(nodes, {
      kind: 'window',
      wallId: 'wall_main',
      t: 0.5,
      height: 3,
    })

    expect(planned.node.position[1]).toBeCloseTo(1.5, 6)
    expect(planned.sillHeight).toBeCloseTo(0, 6)
    expect(planned.clamped).toBe(true)
  })
})

// add_door's sill is rare: a door down to a floor sunk beside its wall (a garage under the house).
describe('a door given a sill', () => {
  /** The opening scene with a garage sunk 0.73 m beside the house, under wall_main past x = 2. */
  const sunken = (stepped = false) => {
    const { nodes } = openingScene()
    const slab = (id: string, x0: number, x1: number, elevation: number) =>
      SlabNode.parse({
        id,
        parentId: OPENING_SCENE.levelId,
        polygon: [
          [x0, -4],
          [x1, -4],
          [x1, 1],
          [x0, 1],
        ],
        elevation,
      })
    const house = slab('slab_house', -1, stepped ? 2.3 : 2, 0.05)
    const garage = slab('slab_garage', stepped ? 3.5 : 2, 5, -0.68)
    const step = slab('slab_step', 2.3, 3.5, -0.2)
    const level = nodes[OPENING_SCENE.levelId] as LevelNode
    return {
      ...nodes,
      [house.id]: house,
      [garage.id]: garage,
      ...(stepped ? { [step.id]: step } : {}),
      [level.id]: {
        ...level,
        children: [...level.children, house.id, garage.id, ...(stepped ? [step.id] : [])],
      },
    } as Record<string, AnyNode>
  }
  const bottomOf = (nodes: Record<string, AnyNode>, sillHeight: number) => {
    const planned = planWallOpening(nodes, {
      kind: 'door',
      wallId: OPENING_SCENE.main,
      t: 0.5,
      width: 2.4,
      height: 2.2,
      sillHeight,
    })
    const wall = nodes[OPENING_SCENE.main] as WallNodeType
    return { planned, bottom: getOpeningWallCut(wall, planned.node, nodes).bottom }
  }

  test('reaches down to the floor sunk beside the wall, and stops at the wall bottom', () => {
    const { planned, bottom } = bottomOf(sunken(), -2)
    expect(bottom).toBeCloseTo(-0.68, 6)
    expect(planned.clamped).toBe(true)
  })

  test('on a wall standing on its floor, it stays on the floor', () => {
    const { planned } = bottomOf(openingScene().nodes, -0.5)
    expect(planned.sillHeight).toBeCloseTo(0, 6)
    expect(planned.node.position[1]).toBeCloseTo(1.1, 6)
    expect(planned.clamped).toBe(true)
  })

  for (const mounting of ['reveal', 'face'] as const)
    test(`an automatic door (${mounting}) stops at the wall bottom, including beside a sunken garage`, () => {
      const place = (
        nodes: Record<string, AnyNode>,
        sillHeight: number,
        slideDirection: 'left' | 'right' = 'right',
      ) =>
        planWallOpening(nodes, {
          kind: 'door',
          wallId: OPENING_SCENE.main,
          t: 0.65,
          width: 0.75,
          height: 2.1,
          doorType: 'sliding',
          slidingStyle: 'single',
          operator: 'exposed',
          mounting,
          slideDirection,
          sillHeight,
        })
      const ordinary = place(openingScene().nodes, -0.5)
      expect(ordinary.node.position[1]).toBeCloseTo(1.05, 6)
      expect(ordinary.clamped).toBe(true)
      const nodes = sunken()
      const wall = nodes[OPENING_SCENE.main] as WallNodeType
      expect(getOpeningWallCut(wall, place(nodes, -2).node, nodes).bottom).toBeCloseTo(-0.68, 6)
      expect(place(nodes, -0.3).sillHeight).toBeCloseTo(-0.3, 6)
      const lowered = { ...nodes, [wall.id]: { ...wall, height: 2.15 } } as Record<string, AnyNode>
      const lowWall = lowered[wall.id] as WallNodeType
      const door = place(lowered, -0.3).node as DoorNode
      expect(doorStandsUnderWallTop(lowWall, door, lowered)).toBe(true)
      const moved = clampDoorToWall(
        lowWall,
        door.position[0],
        door.width,
        door.height,
        door,
        lowered,
      )
      expect(moved.fits).toBe(true)
      expect(moved.clampedY).toBeCloseTo(door.position[1], 6)
      expect(
        doorStandsUnderWallTop(
          lowWall,
          { ...door, position: [door.position[0], 1.05, 0] },
          lowered,
        ),
      ).toBe(false)
      // Parking on the left crosses onto the higher floor only for the face-mounted rail.
      if (mounting === 'face') expect(place(nodes, -0.3, 'left').sillHeight).toBeCloseTo(0, 6)
    })

  test('a face-mounted leaf clears a step above the supporting slab when parked', () => {
    const nodes = sunken()
    const wall = nodes[OPENING_SCENE.main] as WallNodeType
    const raised = {
      ...nodes,
      [wall.id]: { ...wall, supportSlabId: 'slab_house' },
      slab_garage: { ...nodes.slab_garage, elevation: 0.15 },
    } as Record<string, AnyNode>
    const place = (slideDirection: 'left' | 'right') =>
      planWallOpening(raised, {
        kind: 'door',
        wallId: wall.id,
        t: 0.36,
        width: 0.75,
        height: 2.1,
        slideDirection,
        doorType: 'sliding',
        slidingStyle: 'single',
        mounting: 'face',
        operator: 'exposed',
      })
    expect(place('left').node.position[1]).toBeCloseTo(1.05, 6)
    expect(place('right').node.position[1]).toBeCloseTo(1.15, 6)
    expect(place('right').clamped).toBe(true)
  })

  test('a low wall has room over the sunken floor beyond the first candidate', () => {
    const nodes = sunken()
    const wall = {
      ...(nodes[OPENING_SCENE.main] as WallNodeType),
      height: 2.12,
      endHeightOffset: -0.05,
    }
    const placed = planWallOpening(
      { ...nodes, [wall.id]: wall },
      {
        kind: 'door',
        wallId: wall.id,
        t: 0.35,
        width: 0.75,
        height: 2.1,
        slideDirection: 'right',
        doorType: 'sliding',
        slidingStyle: 'single',
        mounting: 'face',
        operator: 'exposed',
        sillHeight: -0.5,
      },
    )
    expect(placed.sillHeight).toBeCloseTo(-0.5, 6)
    expect(placed.node.position[0]).toBeCloseTo(2.405, 4)
    expect(placed.clamped).toBe(true)
  })

  test('a slope can drive a door up two floor steps before the operator clears', () => {
    const nodes = sunken(true)
    const wall = {
      ...(nodes[OPENING_SCENE.main] as WallNodeType),
      height: 2.85,
      endHeightOffset: -1.65,
    }
    const placed = planWallOpening(
      { ...nodes, [wall.id]: wall },
      {
        kind: 'door',
        wallId: wall.id,
        t: 0.94,
        width: 0.4,
        height: 2.1,
        doorType: 'sliding',
        slidingStyle: 'single',
        mounting: 'reveal',
        operator: 'exposed',
        sillHeight: -2,
      },
    )
    expect(placed.sillHeight).toBeCloseTo(0, 6)
    expect(placed.node.position[0]).toBeCloseTo((0.6 * 4) / 1.65 - 0.2, 5)
  })

  test('without one, a door stands on the floor and says no sill', () => {
    const planned = planWallOpening(sunken(), { kind: 'door', wallId: OPENING_SCENE.main, t: 0.5 })
    expect(planned.node.position[1]).toBeCloseTo(1.05, 6)
    expect(planned.sillHeight).toBeUndefined()
    expect(planned.clamped).toBe(false)
  })
})

// An agent wrote a front door's three glass strips off as "not possible": both tools take code,
// and their descriptions stopped at outline, type and style.
describe('where an opening beyond the fields is made', () => {
  test('add_door and add_window say what outline, type and style cannot express goes in code', () => {
    for (const tool of [addDoorTool, addWindowTool]) {
      expect(tool.description).toContain('code')
      expect(tool.description).toContain('glass strips')
    }
  })
})

// The user (2026-10-05 19:25): one rule for agents and people. A door placed by hand on an outside
// wall faces out whichever face is hovered (R still flips it); any other wall, the face hovered.
describe('the face a door placed by hand takes', () => {
  const { nodes } = openingScene()
  const wallOf = (id: string) => nodes[id] as never

  test('out on an outside wall, from either face', () => {
    for (const hovered of ['front', 'back'] as const) {
      expect(placedDoorFace(wallOf('wall_out_back'), hovered)).toBe('back')
      expect(placedDoorFace(wallOf('wall_out_front'), hovered)).toBe('front')
    }
  })

  test('the face hovered on a wall that does not know its outside', () => {
    expect(placedDoorFace(wallOf('wall_main'), 'back')).toBe('back')
    expect(placedDoorFace(wallOf('wall_main'), 'front')).toBe('front')
  })
})

// Not a shared case: a railing's openings are gaps in its guard.
describe('an opening on a railing', () => {
  const railed = () => {
    const { nodes } = openingScene()
    const railing = WallNode.parse({
      id: 'wall_railing',
      parentId: OPENING_SCENE.levelId,
      start: [0, 20],
      end: [4, 20],
      ...railingWallDefaults(),
    })
    const level = nodes[OPENING_SCENE.levelId] as LevelNode
    return {
      ...nodes,
      [railing.id]: railing,
      [level.id]: { ...level, children: [...level.children, railing.id] },
    }
  }

  test('a door is a gap as tall as the guard, standing on the floor, with no casing or threshold', () => {
    const planned = planWallOpening(railed(), { kind: 'door', wallId: 'wall_railing', t: 0.5 })
    expect(planned.node).toMatchObject({
      openingKind: 'opening',
      height: RAILING_GUARD_HEIGHT,
      threshold: false,
      casingFaceA: false,
      casingFaceB: false,
    })
    expect(planned.node.position[1]).toBeCloseTo(RAILING_GUARD_HEIGHT / 2, 6)
  })

  test('a window is refused: a guard has nothing for it to fill', () => {
    let error: unknown
    try {
      planWallOpening(railed(), { kind: 'window', wallId: 'wall_railing', t: 0.5 })
    } catch (thrown) {
      error = thrown
    }
    expect(isAgentRefusal(error)).toBe(true)
    expect((error as AgentRefusal).code).toBe('railing_window')
  })
})

for (const handleStyle of ['lever', 'lever-curved', 'knob', 'bar', 'plate'] as const) {
  test(`add_door carries ${handleStyle} from its wire input into the node`, () => {
    const input = z.object(addDoorTool.input).parse({ wallId: 'wall_main', t: 0.5, handleStyle })
    const planned = planWallOpening(openingScene().nodes, { ...input, kind: 'door' })
    expect(planned.node.type).toBe('door')
    if (planned.node.type === 'door') expect(planned.node.handleStyle).toBe(handleStyle)
  })
}
describe('agent-authored window details', () => {
  test.each(['casement', 'single-hung', 'double-hung', 'sliding', 'awning', 'hopper'] as const)(
    'add_window applies columns and rows per %s sash',
    (windowType) => {
      const input = z.object(addWindowTool.input).parse({
        wallId: OPENING_SCENE.main,
        t: 0.5,
        windowType,
        columns: 3,
        rows: 2,
        windowHandle: false,
        sillInterior: true,
        shutters: 'louvered',
        shutterWidth: '40 cm',
        rollerShutter: 'box',
        rollerShutterBoxHeight: '27 cm',
      })
      const { node } = planWallOpening(openingScene().nodes, { kind: 'window', ...input })
      expect(node).toMatchObject({
        type: 'window',
        windowType,
        sashGrid: true,
        columnRatios: [1 / 3, 1 / 3, 1 / 3],
        rowRatios: [0.5, 0.5],
        windowHandle: false,
        sillInterior: true,
        shutters: 'louvered',
        shutterWidth: 0.4,
        rollerShutter: 'box',
        rollerShutterBoxHeight: 0.27,
      })
    },
  )

  test('windows without requested divisions keep the optional sash grid absent', () => {
    for (const windowType of ['fixed', 'casement'] as const) {
      const { node } = planWallOpening(openingScene().nodes, {
        kind: 'window',
        wallId: OPENING_SCENE.main,
        t: 0.5,
        windowType,
      })
      expect(node).not.toHaveProperty('sashGrid')
    }
  })

  test('create_room preserves its operable window details', () => {
    const { nodes } = openingScene()
    const input = z.object(createRoomTool.input).parse({
      name: 'Study',
      levelId: OPENING_SCENE.levelId,
      polygon: [
        [20, 20],
        [24, 20],
        [24, 24],
        [20, 24],
      ],
      windows: [
        {
          wallIndex: 0,
          windowType: 'double-hung',
          columns: 3,
          rows: 2,
          sillInterior: true,
          shutters: 'panel',
          shutterWidth: 0.45,
        },
      ],
    })
    const outcome = AGENT_OPERATIONS.create_room(nodes, input, {
      activeLevelId: OPENING_SCENE.levelId,
    })
    const window = outcome.changes?.create?.find(({ node }) => node.type === 'window')?.node
    expect(window).toMatchObject({
      type: 'window',
      windowType: 'double-hung',
      sashGrid: true,
      columnRatios: [1 / 3, 1 / 3, 1 / 3],
      rowRatios: [0.5, 0.5],
      sillInterior: true,
      shutters: 'panel',
      shutterWidth: 0.45,
    })
  })
})

describe('swing door fixed lights', () => {
  const lights = { sidelightLeft: 0.3, sidelightRight: 0.5, transomHeight: 0.4 }
  test('add_door preserves leaf dimensions and cuts the full assembly', () => {
    const { nodes } = openingScene()
    const input = z.object(addDoorTool.input).parse({ wallId: 'wall_main', t: 0.5, ...lights })
    const { node } = planWallOpening(nodes, { ...input, kind: 'door' })
    expect(node).toMatchObject({ width: 0.9, height: 2.1, ...lights })
    expect(node.position[1]).toBeCloseTo(1.05)
    const cut = getOpeningWallCut(nodes.wall_main as WallNodeType, node, nodes)
    expect(cut.top).toBeCloseTo(2.5)
    const xs = cut.band.map(([x]) => x)
    expect(Math.max(...xs) - Math.min(...xs)).toBeCloseTo(1.7)
  })

  test('placement clamps the whole asymmetric cutout and detects existing sidelights', () => {
    const { nodes } = openingScene()
    const first = planWallOpening(nodes, {
      kind: 'door',
      wallId: 'wall_main',
      t: 0,
      ...lights,
    }).node
    expect(first.position[0]).toBeCloseTo(0.75)
    const wall = nodes.wall_main as WallNodeType
    const scene = {
      ...nodes,
      [first.id]: first,
      [wall.id]: { ...wall, children: [...wall.children, first.id] },
    }
    expect(() =>
      planWallOpening(scene, {
        kind: 'door',
        wallId: wall.id,
        t: first.position[0] / 6 + 0.12,
        width: 0.3,
      }),
    ).toThrow()
  })

  test('create_room carries the fixed lights from tool input to its door', () => {
    const { nodes } = openingScene()
    const input = z.object(createRoomTool.input).parse({
      name: 'Entry',
      levelId: OPENING_SCENE.levelId,
      polygon: [
        [20, 20],
        [24, 20],
        [24, 24],
        [20, 24],
      ],
      doors: [{ wallIndex: 0, ...lights }],
    })
    const result = AGENT_OPERATIONS.create_room(nodes, input, {
      activeLevelId: OPENING_SCENE.levelId,
    })
    expect(result.changes?.create?.find(({ node }) => node.type === 'door')?.node).toMatchObject(
      lights,
    )
  })

  test('sliding and folding tool inputs preserve the chosen mechanism and style', () => {
    const { nodes } = openingScene()
    for (const fields of [
      { doorType: 'sliding', leafCount: 4, slidingStyle: 'bypass' },
      { doorType: 'folding', leafCount: 8, style: 'modern' },
    ]) {
      const input = z.object(addDoorTool.input).parse({ wallId: 'wall_main', t: 0.5, ...fields })
      const { node } = planWallOpening(nodes, { ...input, kind: 'door' })
      expect(node).toMatchObject({ doorType: fields.doorType, leafCount: fields.leafCount })
      if (node.type === 'door' && fields.style === 'modern')
        expect(node.segments.some((s) => s.type === 'glass')).toBe(false)
    }
  })
})

for (const wallId of [OPENING_SCENE.outFront, OPENING_SCENE.outBack]) {
  test(`add_door centres the complete entry cutout at t on ${wallId}`, () => {
    const { nodes } = openingScene()
    const { node, clamped } = planWallOpening(nodes, {
      kind: 'door',
      wallId,
      t: 0.35,
      sidelightLeft: 0.2,
      sidelightRight: 0.6,
    })
    expect(
      node.position[0] - getDoorOpeningSize(node).leafOffsetX * openingHostFacing(node),
    ).toBeCloseTo(1.4)
    expect(clamped).toBe(false)
  })
}

test('door clamp shortens the transom under an explicit wall top without changing the leaf', () => {
  const { nodes } = openingScene()
  const wall = nodes.wall_main as WallNodeType
  const fitted = clampDoorToWall(wall, 2, 0.9, 2.1, { transomHeight: 0.8 }, nodes)
  expect(fitted.clampedY).toBeCloseTo(1.05)
  expect(fitted.transomHeight).toBeCloseTo(0.4)
})

test('door clamp resolves a plane-bound wall ceiling and leaves an overheight leaf intact', () => {
  const { nodes } = openingScene()
  const wall = nodes[OPENING_SCENE.storey] as WallNodeType
  expect(clampDoorToWall(wall, 2, 0.9, 2.1, { transomHeight: 1 }, nodes).transomHeight).toBeCloseTo(
    0.7,
  )
  const fitted = clampDoorToWall(wall, 2, 0.9, 3, { transomHeight: 1 }, nodes)
  expect(fitted.transomHeight).toBe(0)
  expect(fitted.clampedY).toBe(1.5)
})

describe('a face-mounted operator box', () => {
  // A 1 m single leaf, 2.1 m high, at 2 m on the 4 m × 2.5 m main wall. On the face, its box laps
  // the head by 0.05 m and is 0.15 m high: 2.15–2.3 m, along the rail the leaf runs (its open
  // position included); in the reveal, the box fills the cutout's head, 2.1–2.25 m.
  const withDoor = (mounting: 'face' | 'reveal') => {
    const { nodes } = openingScene()
    const door = planWallOpening(nodes, {
      kind: 'door',
      wallId: 'wall_main',
      t: 0.5,
      width: 1,
      doorType: 'sliding',
      slidingStyle: 'single',
      slideDirection: 'right',
      operator: 'exposed',
      mounting,
    }).node
    const wall = nodes.wall_main as WallNodeType
    return {
      ...nodes,
      [door.id]: door,
      [wall.id]: { ...wall, children: [...wall.children, door.id] },
    }
  }
  const windowCode = (
    nodes: ReturnType<typeof withDoor>,
    x: number,
    sill: number,
    height: number,
  ) => {
    try {
      planWallOpening(nodes, {
        kind: 'window',
        wallId: 'wall_main',
        t: x / 4,
        width: 0.3,
        height,
        sillHeight: sill,
      })
    } catch (error) {
      return isAgentRefusal(error) ? error.code : String(error)
    }
    return undefined
  }

  test('keeps a window out of its band, over the cutout and along its rail', () => {
    const nodes = withDoor('face')
    expect(windowCode(nodes, 2, 2.18, 0.1)).toBe('opening_overlap')
    // Beside the cutout, over where the open leaf parks.
    expect(windowCode(nodes, 2.9, 2.18, 0.1)).toBe('opening_overlap')
    // Just above the box.
    expect(windowCode(nodes, 2, 2.3, 0.15)).toBeUndefined()
    // Past the end of the rail, 3.62 m along the wall.
    expect(windowCode(nodes, 3.8, 2.18, 0.1)).toBeUndefined()
  })

  test('a door is refused where its box would run through a window already on the wall', () => {
    const { nodes } = openingScene()
    const window = planWallOpening(nodes, {
      kind: 'window',
      wallId: 'wall_main',
      t: 2.9 / 4,
      width: 0.4,
      height: 0.1,
      sillHeight: 2.18,
    }).node
    const wall = nodes.wall_main as WallNodeType
    const scene = {
      ...nodes,
      [window.id]: window,
      [wall.id]: { ...wall, children: [...wall.children, window.id] },
    }
    const door = (mounting: 'face' | 'reveal') => () =>
      planWallOpening(scene, {
        kind: 'door',
        wallId: 'wall_main',
        t: 0.5,
        width: 1,
        doorType: 'sliding',
        slidingStyle: 'single',
        slideDirection: 'right',
        operator: 'exposed',
        mounting,
      })
    let code: string | undefined
    try {
      door('face')()
    } catch (error) {
      code = isAgentRefusal(error) ? error.code : String(error)
    }
    expect(code).toBe('opening_overlap')
    expect(door('reveal')).not.toThrow()
  })

  test('the refusal quotes the span that collides: the box when it is the box', () => {
    const nodes = withDoor('face')
    const door = { id: (nodes.wall_main as WallNodeType).children.at(-1) }
    const windowMessage = (x: number, sill: number, height: number) => {
      try {
        planWallOpening(nodes, {
          kind: 'window',
          wallId: 'wall_main',
          t: x / 4,
          width: 0.3,
          height,
          sillHeight: sill,
        })
      } catch (error) {
        return (error as Error).message
      }
      return ''
    }
    // Over the parked leaf, only the box is hit: its span along the rail, not the leaf's.
    const rail = windowMessage(2.9, 2.18, 0.1)
    expect(rail).toContain(`what door ${door.id} carries over its head (1.47 m–3.62 m)`)
    // Through the cutout under the box, the leaf's span as before.
    expect(windowMessage(2, 1, 0.5)).toContain(`overlap door ${door.id} (1.50 m–2.50 m).`)
    // The door brought under a window on its rail quotes its own box.
    const { nodes: bare } = openingScene()
    const window = planWallOpening(bare, {
      kind: 'window',
      wallId: 'wall_main',
      t: 2.9 / 4,
      width: 0.4,
      height: 0.1,
      sillHeight: 2.18,
    }).node
    const wall = bare.wall_main as WallNodeType
    let placed = ''
    try {
      planWallOpening(
        {
          ...bare,
          [window.id]: window,
          [wall.id]: { ...wall, children: [...wall.children, window.id] },
        },
        {
          kind: 'door',
          wallId: 'wall_main',
          t: 0.5,
          width: 1,
          doorType: 'sliding',
          slidingStyle: 'single',
          slideDirection: 'right',
          operator: 'exposed',
          mounting: 'face',
        },
      )
    } catch (error) {
      placed = (error as Error).message
    }
    expect(placed).toContain(
      `window ${window.id} (2.70 m–3.10 m) with what it carries over its head (1.47 m–3.62 m)`,
    )
  })

  test('in the reveal, the box stays in the cutout: a window beside it is placed as before', () => {
    const nodes = withDoor('reveal')
    expect(windowCode(nodes, 2, 2.18, 0.05)).toBe('opening_overlap')
    expect(windowCode(nodes, 2.9, 2.18, 0.1)).toBeUndefined()
  })
})
