import { describe, expect, test } from 'bun:test'
import { DOOR_TYPE_SIZES } from '@pascal-app/core/building'
import { z } from 'zod'
import { addDoorOutput, addWindowOutput, addWindowTool } from '../agent-tools'
import { createRoomTool } from '../agent-tools/create-room'
import { isAgentRefusal } from '../agent-tools/refusal'
import { OPENING_SCENE, openingScene } from '../building/__fixtures__/wall-opening-cases'
import { getDoorClearSpan } from '../lib/door-sliding'
import { type DoorNode, LevelNode } from '../schema'
import { applySceneChanges } from './apply-changes'
import { AGENT_OPERATIONS } from './index'
import type { SceneNodes } from './types'
import { addWallOpening } from './wall-opening'

// The MCP and the chat answered add_door and add_window with two envelopes around one
// operation (coordinateSystem and position on one side, ok, message and wallId on the other) and
// neither said what the scene held after. One result now, from core, that both pass through.

const scene = () => openingScene().nodes as unknown as SceneNodes

describe('add_door and add_window answer once, for every surface', () => {
  test.each(Object.keys(DOOR_TYPE_SIZES) as (keyof typeof DOOR_TYPE_SIZES)[])(
    'a %s door: the node to create, and the result the contract declares',
    (doorType) => {
      const nodes = scene()
      const { result, changes } = addWallOpening(nodes, {
        kind: 'door',
        doorType,
        wallId: OPENING_SCENE.main,
        t: 0.5,
      })
      expect(z.object(addDoorOutput).strict().parse(result)).toEqual(result)
      expect(result).toMatchObject({
        ok: true,
        wallId: OPENING_SCENE.main,
        t: 0.5,
        localX: 2,
        clamped: false,
        coordinateSystem: 'wall-local-meters',
        achieved: { created: { door: 1 }, updated: 0, deleted: {} },
      })
      const after = applySceneChanges(nodes as never, changes) as SceneNodes
      expect(after[result.doorId!]).toMatchObject({
        type: 'door',
        parentId: OPENING_SCENE.main,
        frameThickness: 0.02,
      })
    },
  )

  test('a window says its sill height, centred on the wall by default, in the same shape', () => {
    const { result } = addWallOpening(scene(), {
      kind: 'window',
      wallId: OPENING_SCENE.main,
      t: 0.5,
    })
    expect(z.object(addWindowOutput).strict().parse(result)).toEqual(result)
    expect(result.sillHeight).toBeCloseTo(0.5, 6)
    expect(result.achieved.created).toEqual({ window: 1 })
  })
})

test('create_room carries its door handle style from tool input to created node', () => {
  const level = LevelNode.parse({ id: 'level_room_handles' })
  const input = z.object(createRoomTool.input).parse({
    levelId: level.id,
    name: 'Office',
    polygon: [
      [0, 0],
      [4, 0],
      [4, 4],
      [0, 4],
    ],
    doors: [{ wallIndex: 0, handleStyle: 'knob' }],
  })
  const outcome = AGENT_OPERATIONS.create_room({ [level.id]: level }, input as never, {
    activeLevelId: level.id,
  })
  const after = applySceneChanges({ [level.id]: level }, outcome.changes) as SceneNodes
  expect(Object.values(after).find((node) => node.type === 'door')).toMatchObject({
    handleStyle: 'knob',
  })
})

test('window authoring retains direction, tilt-turn, shutter and sill details on add_window and create_room', () => {
  const details = {
    windowType: 'tilt-turn' as const,
    openingDirection: 'inward' as const,
    tiltTurnMode: 'turn' as const,
    hingesSide: 'right' as const,
    shutterOpen: 0.25,
    shutterSides: 'left' as const,
    shutters: 'board-batten' as const,
    shutterWidth: 0.8,
    rollerShutter: 'concealed' as const,
    rollerShutterBoxHeight: 0.27,
    rollerShutterOpen: 0.5,
    sillInterior: true,
    sillInteriorDepth: 0.12,
    sillInteriorThickness: 0.04,
    sillInteriorOverhang: 0.02,
    sillOverhang: 0.1,
  }
  const input = z
    .object(addWindowTool.input)
    .parse({ wallId: OPENING_SCENE.main, t: 0.5, ...details })
  const outcome = addWallOpening(scene(), { kind: 'window', ...input })
  expect(outcome.changes.create?.[0]?.node).toMatchObject(details)
  const room = z.object(createRoomTool.input).parse({
    name: 'Room',
    polygon: [
      [0, 0],
      [5, 0],
      [5, 5],
      [0, 5],
    ],
    windows: [{ wallIndex: 0, ...details }],
  })
  const result = AGENT_OPERATIONS.create_room(scene(), room, {
    activeLevelId: OPENING_SCENE.levelId,
  })
  const windows = result.changes.create?.filter((entry) => entry.node.type === 'window') ?? []
  expect(windows).toHaveLength(1)
  expect(windows[0]!.node).toMatchObject(details)
  for (const windowType of ['casement', 'awning'] as const) {
    const created = addWallOpening(scene(), {
      kind: 'window',
      wallId: OPENING_SCENE.main,
      windowType,
      t: 0.5,
    })
    expect(created.changes.create?.[0]?.node).toMatchObject({ openingDirection: 'outward' })
  }
})

describe('add_door builds an automatic sliding door', () => {
  const add = (fields: Record<string, unknown>) =>
    addWallOpening(scene(), {
      kind: 'door',
      doorType: 'sliding',
      wallId: OPENING_SCENE.main,
      t: 0.5,
      ...fields,
    })
  const created = (fields: Record<string, unknown>) => {
    const { result, changes } = add(fields)
    return (applySceneChanges(scene() as never, changes) as SceneNodes)[result.doorId!] as DoorNode
  }

  test('its style gives its leaves, and its side panels widen the cutout', () => {
    expect(
      created({ slidingStyle: 'single', sidelightRight: 1.1, slideDirection: 'right' }),
    ).toMatchObject({
      slidingStyle: 'single',
      leafCount: 1,
      sidelightRight: 1.1,
    })
    expect(created({ slidingStyle: 'bi-parting', width: 1.1 })).toMatchObject({ leafCount: 2 })
    expect(created({ slidingStyle: 'bi-parting', leafCount: 2 })).toMatchObject({ leafCount: 2 })
  })

  test('a telescopic style takes 2 or 3 leaves on one side, 4 or 6 from the centre', () => {
    expect(created({ slidingStyle: 'telescopic', width: 1.5, sidelightLeft: 0.6 })).toMatchObject({
      slidingStyle: 'telescopic',
      leafCount: 3,
    })
    expect(created({ slidingStyle: 'telescopic', leafCount: 2 })).toMatchObject({ leafCount: 2 })
    expect(
      created({ slidingStyle: 'telescopic-bi-parting', width: 2.4, sidelightLeft: 0.5 }),
    ).toMatchObject({ leafCount: 6 })
    expect(created({ slidingStyle: 'telescopic-bi-parting', leafCount: 4 })).toMatchObject({
      leafCount: 4,
    })
    for (const [slidingStyle, leafCount] of [
      ['telescopic', 4],
      ['telescopic-bi-parting', 3],
    ] as const) {
      let message: string | undefined
      try {
        add({ slidingStyle, leafCount })
      } catch (error) {
        message = isAgentRefusal(error) ? `${error.code}: ${error.message}` : undefined
      }
      expect(message).toStartWith('leaf_count_mismatch')
      expect(message).toContain(slidingStyle === 'telescopic' ? '2 or 3 leaves' : '4 or 6 leaves')
    }
  })

  test('a leaf count its style cannot draw is refused', () => {
    let code: string | undefined
    try {
      add({ slidingStyle: 'single', leafCount: 2 })
    } catch (error) {
      code = isAgentRefusal(error) ? error.code : undefined
    }
    expect(code).toBe('leaf_count_mismatch')
    // Patio and bypass keep their own counts.
    expect(created({ slidingStyle: 'bypass', leafCount: 3 })).toMatchObject({ leafCount: 3 })
  })

  test('its operator, mounting and floor guide are written as given', () => {
    expect(
      created({
        slidingStyle: 'bi-parting',
        operator: 'exposed',
        operatorHeight: 0.2,
        mounting: 'face',
        mountingOverlap: 0.08,
        mountingOffset: 0.03,
        floorGuide: 'track',
      }),
    ).toMatchObject({
      operator: 'exposed',
      operatorHeight: 0.2,
      mounting: 'face',
      mountingOverlap: 0.08,
      mountingOffset: 0.03,
      floorGuide: 'track',
    })
  })

  // The main wall is 2.5 m tall.
  const refusal = (fields: Record<string, unknown>) => {
    try {
      add({ slidingStyle: 'bi-parting', operator: 'exposed', ...fields })
    } catch (error) {
      return isAgentRefusal(error) ? error.code : String(error)
    }
    return undefined
  }

  test('in the reveal, leaves and operator box that the wall is too low for are refused', () => {
    expect(refusal({ height: 2.35 })).toBeUndefined()
    expect(refusal({ height: 2.4 })).toBe('wall_too_low')
    // A hidden operator takes no head.
    expect(refusal({ height: 2.4, operator: 'hidden' })).toBeUndefined()
  })

  test('with an operator box, in the reveal or on the face, the door stands on the floor', () => {
    for (const mounting of ['reveal', 'face'] as const)
      for (const transomHeight of [undefined, 0.2]) {
        const door = created({
          slidingStyle: 'bi-parting',
          operator: 'exposed',
          mounting,
          sidelightLeft: 0.6,
          sidelightRight: 0.4,
          transomHeight,
        })
        expect(door.position[1]).toBeCloseTo(door.height / 2, 9)
        // The cutout stays centred at t: the leaf sits off it by the uneven side panels.
        expect(door.position[0]).toBeCloseTo(2 + 0.1, 9)
      }
  })

  test('on the wall face, a box the wall has no room for above the cutout is refused', () => {
    // 2.3 m leaves + 0.05 m lap + 0.15 m box = 2.5 m.
    expect(refusal({ height: 2.3, mounting: 'face' })).toBeUndefined()
    expect(refusal({ height: 2.35, mounting: 'face' })).toBe('wall_too_low')
  })

  test('its result tells the clear width fully open, as getDoorClearSpan gives it', () => {
    // A 1 m single leaf (0.96 m between the 2 cm frame members) parking right behind a 0.6 m
    // panel stays 0.41 m in the opening: 0.55 m clear, off-centre toward the left jamb.
    const fields = {
      slidingStyle: 'single',
      slideDirection: 'right',
      width: 1,
      sidelightRight: 0.6,
    }
    const { result } = add(fields)
    expect(z.object(addDoorOutput).strict().parse(result)).toEqual(result)
    const span = getDoorClearSpan(created(fields))
    expect(result.clearSpan).toEqual({
      left: Math.round(span.left * 1000) / 1000,
      right: Math.round(span.right * 1000) / 1000,
    })
    expect(result.clearSpan!.left).toBeCloseTo(-0.48, 9)
    expect(result.clearSpan!.right).toBeCloseTo(0.07, 9)
    expect(result.clearWidth).toBeCloseTo(0.55, 9)
    // Its preset panels clear the whole leaf opening, centred.
    expect(
      add({ slidingStyle: 'bi-parting', width: 1.1, sidelightLeft: 0.6, sidelightRight: 0.6 })
        .result,
    ).toMatchObject({ clearWidth: 1.06, clearSpan: { left: -0.53, right: 0.53 } })
  })

  test('a patio, a swing door or a passage reports no clear width', () => {
    for (const fields of [
      { slidingStyle: 'patio' },
      { doorType: 'hinged' },
      { slidingStyle: 'single', openingKind: 'opening' },
    ]) {
      const { result } = add(fields)
      expect(result).not.toHaveProperty('clearWidth')
      expect(result).not.toHaveProperty('clearSpan')
    }
  })
})
