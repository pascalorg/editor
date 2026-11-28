import { describe, expect, test } from 'bun:test'
import { DoorNode, doorHandleStyle } from '../schema'
import { doorTypeChange, doorTypeFields, slidingStyleChange } from './door-types'
import { doorStyleLook, doorStylesOf } from './opening-style-presets'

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
