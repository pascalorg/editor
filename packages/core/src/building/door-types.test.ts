import { describe, expect, test } from 'bun:test'
import { getDoorClearSpan } from '../lib/door-sliding'
import { DoorNode, doorHandleStyle } from '../schema'
import {
  doorTypeChange,
  doorTypeFields,
  NEW_DOOR_FRAME_THICKNESS,
  slideDirectionChange,
  slidingStyleChange,
} from './door-types'
import { DOOR_STYLES, doorStyleLook, doorStylesOf } from './opening-style-presets'

/**
 * The door panel's Type row, moved into core so the Style row and the placement chips share
 * it. What goes wrong, written first: a person's chosen style lost when they change the type, or
 * a plain door keeping its panels when made French; the door left off the floor at its new height.
 */

describe("the door panel's Type row", () => {
  const door = (fields: Partial<DoorNode> = {}) =>
    DoorNode.parse({ id: 'door_type', position: [1, 1.05, 0], ...fields })

  test('a plain door made French takes the French glazing', () => {
    const french = { ...door(), ...doorTypeChange(door(), 'french') } as DoorNode
    expect(french.segments).toEqual(doorTypeFields('french').segments!)
    expect(french.leafCount).toBe(2)
  })

  test('a modern door made sliding stays modern', () => {
    const modern = door({ ...doorStyleLook('modern'), frameThickness: 0.035 })
    const sliding = { ...modern, ...doorTypeChange(modern, 'sliding') } as DoorNode
    expect(doorStylesOf(sliding)).toEqual(['modern'])
    expect(sliding).toMatchObject({ trackStyle: 'visible', leafCount: 2, frameThickness: 0.035 })
  })

  test('keeps the door on the floor at the new height', () => {
    const garage = doorTypeChange(door(), 'garage-sectional')
    expect(garage.position).toEqual([1, 1.2, 0])
  })

  test('a bypass door made hinged and sliding again is a bypass door, as before', () => {
    const bypass = door({ ...doorTypeFields('sliding'), slidingStyle: 'bypass' })
    const hinged = { ...bypass, ...doorTypeChange(bypass, 'hinged') } as DoorNode
    const back = { ...hinged, ...doorTypeChange(hinged, 'sliding') } as DoorNode
    expect(back.slidingStyle).toBe('bypass')
    // An automatic layout left on a door made hinged does not come back with it.
    const single = door({ doorType: 'hinged', slidingStyle: 'single' })
    expect(doorTypeChange(single, 'sliding').slidingStyle).toBeUndefined()
  })
})

test('saved doors resolve to lever without storing a handle style', () => {
  const saved = DoorNode.parse({})
  expect(saved.handleStyle).toBeUndefined()
  expect(doorHandleStyle(saved)).toBe('lever')
  for (const handleStyle of ['lever', 'lever-curved', 'knob', 'bar', 'plate'] as const) {
    expect(doorHandleStyle(DoorNode.parse({ handleStyle }))).toBe(handleStyle)
  }
})

describe("the sliding door panel's Layout row", () => {
  const sliding = (fields: Partial<DoorNode> = {}) =>
    DoorNode.parse({ id: 'door_layout', ...doorTypeFields('sliding'), ...fields })
  const apply = (door: DoorNode, style: DoorNode['slidingStyle'] & string) =>
    DoorNode.parse({ ...door, ...slidingStyleChange(door, style) })

  test('rewrites the leaf count both ways', () => {
    let door = sliding()
    const counts: number[] = [door.leafCount]
    for (const style of ['telescopic-bi-parting', 'patio', 'single'] as const) {
      door = apply(door, style)
      counts.push(door.leafCount)
    }
    expect(counts).toEqual([2, 6, 2, 1])
    expect(apply(sliding({ leafCount: 3 }), 'bypass').leafCount).toBe(3)
  })

  test('patio and bypass swap only the style, as before', () => {
    const patio = sliding({ leafCount: 3, sidelightLeft: 0.4 })
    expect(slidingStyleChange(patio, 'bypass')).toEqual({ slidingStyle: 'bypass' })
    expect(slidingStyleChange({ ...patio, slidingStyle: 'bypass' }, 'patio')).toEqual({
      slidingStyle: 'patio',
    })
  })

  test('an outboard style sizes the door and its side panels, without a pull', () => {
    expect(apply(sliding(), 'bi-parting')).toMatchObject({
      slidingStyle: 'bi-parting',
      leafCount: 2,
      width: 1.1,
      sidelightLeft: 0.6,
      sidelightRight: 0.6,
      handle: false,
    })
    const right = apply(sliding({ slideDirection: 'right' }), 'single')
    expect(right).toMatchObject({ leafCount: 1, handle: false })
    // As wide as the leaf, so the open leaf clears the whole leaf opening.
    expect(right.sidelightRight).toBeCloseTo(1.03, 9)
    expect(right.sidelightLeft).toBeUndefined()
  })

  test('a telescopic style takes the preset of its leaf count, three leaves by default', () => {
    expect(apply(sliding(), 'telescopic')).toMatchObject({ leafCount: 3, width: 1.5 })
    const two = DoorNode.parse({
      ...sliding({ slideDirection: 'right' }),
      ...slidingStyleChange(sliding({ slideDirection: 'right' }), 'telescopic', 2),
    })
    expect(two).toMatchObject({ leafCount: 2, width: 1.2, sidelightRight: 0.7 })
    expect(two.sidelightLeft).toBeUndefined()
    expect(apply(sliding(), 'telescopic-bi-parting')).toMatchObject({
      leafCount: 6,
      width: 2.4,
      sidelightLeft: 0.5,
      sidelightRight: 0.5,
    })
    const four = DoorNode.parse({
      ...sliding(),
      ...slidingStyleChange(sliding(), 'telescopic-bi-parting', 4),
    })
    expect(four).toMatchObject({ leafCount: 4, width: 2, sidelightLeft: 0.6, sidelightRight: 0.6 })
    // A count the style has no preset for falls back to its first.
    expect(slidingStyleChange(sliding(), 'telescopic', 6).leafCount).toBe(3)
  })

  test('every outboard preset clears its whole leaf opening fully open', () => {
    const presets = [
      ['single', undefined],
      ['bi-parting', undefined],
      ['telescopic', 2],
      ['telescopic', 3],
      ['telescopic-bi-parting', 4],
      ['telescopic-bi-parting', 6],
    ] as const
    for (const [style, count] of presets) {
      for (const slideDirection of ['left', 'right'] as const) {
        const base = sliding({ slideDirection })
        const door = DoorNode.parse({ ...base, ...slidingStyleChange(base, style, count) })
        const span = getDoorClearSpan(door)
        expect(span.right - span.left).toBeCloseTo(door.width - 2 * door.frameThickness, 9)
      }
    }
  })

  test('applies all-glass unless a style was chosen, and patio clears the side panels', () => {
    const single = apply(sliding(), 'single')
    expect(doorStylesOf(single)).toEqual(['all-glass'])
    const modern = apply(sliding(doorStyleLook('modern')), 'bi-parting')
    expect(doorStylesOf(modern)).toEqual(['modern'])
    const patio = apply(single, 'patio')
    expect(patio).toMatchObject({ width: 1.5, handle: true, leafCount: 2 })
    expect(patio.sidelightLeft).toBeUndefined()
    expect(patio.segments).toEqual(doorTypeFields('sliding').segments!)
    expect(doorStylesOf(apply(modern, 'patio'))).toEqual(['modern'])
  })
})

describe("the sliding door panel's Panel row", () => {
  // A door placed in the editor, with its thin frame members.
  const sliding = (fields: Partial<DoorNode> = {}) =>
    DoorNode.parse({
      id: 'door_direction',
      frameThickness: NEW_DOOR_FRAME_THICKNESS,
      ...doorTypeFields('sliding'),
      ...fields,
    })
  const layout = (door: DoorNode, style: DoorNode['slidingStyle'] & string) =>
    DoorNode.parse({ ...door, ...slidingStyleChange(door, style) })
  const turn = (door: DoorNode, direction: DoorNode['slideDirection']) =>
    DoorNode.parse({ ...door, ...slideDirectionChange(door, direction) })
  const clearWidth = (door: DoorNode) => {
    const { left, right } = getDoorClearSpan(door)
    return right - left
  }

  test('a single door made right after its layout parks behind a panel on the right', () => {
    const door = turn(layout(sliding(), 'single'), 'right')
    expect(door.slideDirection).toBe('right')
    expect(door.sidelightRight).toBeCloseTo(1.03, 9)
    expect(door.sidelightLeft).toBeUndefined()
    expect(clearWidth(door)).toBeCloseTo(0.96, 9)
    // The same door as Right then Single.
    const first = layout(sliding({ slideDirection: 'right' }), 'single')
    expect(door).toMatchObject({
      sidelightLeft: first.sidelightLeft,
      sidelightRight: first.sidelightRight,
    })
  })

  test('a telescopic door made right after its layout keeps its panel on the parking side', () => {
    const left = layout(sliding(), 'telescopic')
    const door = turn(left, 'right')
    expect(door.sidelightRight).toBe(left.sidelightLeft!)
    expect(door.sidelightLeft).toBeUndefined()
    expect(clearWidth(door)).toBeCloseTo(clearWidth(left), 9)
    expect(clearWidth(door)).toBeCloseTo(1.46, 9)
    expect(turn(door, 'left')).toMatchObject({ sidelightLeft: left.sidelightLeft })
  })

  test('only the direction changes for bi-parting, patio and bypass doors', () => {
    for (const door of [layout(sliding(), 'bi-parting'), sliding(), layout(sliding(), 'bypass')]) {
      expect(slideDirectionChange(door, 'right')).toEqual({ slideDirection: 'right' })
    }
    // Choosing the current direction again leaves a one-sided door's panel alone.
    const single = layout(sliding(), 'single')
    expect(slideDirectionChange(single, 'left')).toEqual({ slideDirection: 'left' })
  })
})

test("a type change takes an automatic sliding door's side panels and layout with it", () => {
  const single = DoorNode.parse({
    id: 'door_round_trip',
    position: [2, 1.05, 0],
    ...doorTypeFields('sliding'),
  })
  const automatic = DoorNode.parse({ ...single, ...slidingStyleChange(single, 'single') })
  const hinged = DoorNode.parse({ ...automatic, ...doorTypeChange(automatic, 'hinged') })
  expect(hinged.sidelightLeft).toBeUndefined()
  expect(hinged.sidelightRight).toBeUndefined()
  const sliding = DoorNode.parse({ ...hinged, ...doorTypeChange(hinged, 'sliding') })
  expect(sliding.slidingStyle).toBeUndefined()
  expect(sliding.leafCount).toBe(2)
  // A swing door's own sidelights stay through a change between swing types.
  const entry = DoorNode.parse({ id: 'door_entry', sidelightLeft: 0.4 })
  expect({ ...entry, ...doorTypeChange(entry, 'double') }.sidelightLeft).toBe(0.4)
})

describe('a chosen leaf look through layout and type changes', () => {
  const slots = { panel: '#aa3300', frame: '#223344', glass: '#88ccee', hardware: '#111111' }
  const sliding = (fields: Partial<DoorNode> = {}) =>
    DoorNode.parse({ id: 'door_look', ...doorTypeFields('sliding'), slots, ...fields })
  // Every layout the Layout row offers, with each telescopic count, and back to the in-opening ones.
  const layouts = [
    ['single'],
    ['bi-parting'],
    ['telescopic', 3],
    ['telescopic', 2],
    ['telescopic-bi-parting', 6],
    ['telescopic-bi-parting', 4],
    ['patio'],
    ['bypass'],
  ] as const
  const apply = (door: DoorNode, style: DoorNode['slidingStyle'] & string, count?: number) =>
    DoorNode.parse({
      ...door,
      ...slidingStyleChange(door, style, count as DoorNode['leafCount'] | undefined),
    })

  // all-glass is the automatic layouts' own look: back to patio it gives way to patio's glazing.
  for (const style of DOOR_STYLES.filter((s) => s !== 'all-glass'))
    test(`a ${style} leaf stays ${style} through every layout, with its paint`, () => {
      let door = sliding(doorStyleLook(style))
      for (const [layout, count] of layouts) {
        door = apply(door, layout, count)
        expect([layout, doorStylesOf(door)]).toEqual([layout, [style]])
        expect(door.slots).toEqual(slots)
      }
    })

  test('a custom leaf keeps its segments through every layout, with its paint', () => {
    const custom = {
      segments: [
        { ...doorStyleLook('glass').segments[0]!, heightRatio: 0.3, columnRatios: [0.3, 0.7] },
        { ...doorStyleLook('modern').segments[0]!, heightRatio: 0.7 },
      ],
      contentPadding: [0.05, 0.06] as [number, number],
    }
    let door = sliding(custom)
    expect(doorStylesOf(door)).toEqual([])
    for (const [layout, count] of layouts) {
      door = apply(door, layout, count)
      expect([layout, door.segments]).toEqual([layout, custom.segments])
      expect([layout, door.contentPadding]).toEqual([layout, custom.contentPadding])
      expect(door.slots).toEqual(slots)
    }
  })

  test('an all-glass automatic door keeps its look between automatic layouts', () => {
    let door = sliding()
    for (const [layout, count] of layouts.slice(0, 6)) {
      door = apply(door, layout, count)
      expect(doorStylesOf(door)).toEqual(['all-glass'])
      expect(door.slots).toEqual(slots)
    }
  })

  for (const style of DOOR_STYLES.filter((s) => s !== 'all-glass'))
    test(`an automatic ${style} door made a swing door stays ${style}, with its paint`, () => {
      const automatic = apply(sliding(doorStyleLook(style)), 'telescopic-bi-parting')
      for (const type of ['hinged', 'double', 'pocket', 'barn'] as const) {
        const changed = DoorNode.parse({ ...automatic, ...doorTypeChange(automatic, type) })
        expect([type, doorStylesOf(changed)]).toEqual([type, [style]])
        expect(changed.slots).toEqual(slots)
      }
    })
})
