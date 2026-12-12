import { describe, expect, it } from 'bun:test'
import { DoorNode } from '@pascal-app/core'
import { doorGlazingStyle, doorStyleFromIfcOperation } from '../src/door-semantics'
import { doorOperationForIfc } from '../src/export/door-operation'

function door(overrides: Record<string, unknown> = {}) {
  return DoorNode.parse({
    object: 'node',
    id: 'door_test',
    type: 'door',
    name: 'Door',
    parentId: null,
    visible: true,
    ...overrides,
  })
}

describe('IFC door semantics', () => {
  it('maps double sliding doors from IfcDoor.OperationType', () => {
    expect(doorStyleFromIfcOperation('DOUBLE_DOOR_SLIDING')).toMatchObject({
      doorType: 'sliding',
      leafCount: 2,
      slideDirection: 'left',
      trackStyle: 'visible',
      threshold: false,
    })
  })

  it('preserves the standardized sliding direction', () => {
    expect(doorStyleFromIfcOperation('SLIDING_TO_RIGHT')).toMatchObject({
      doorType: 'sliding',
      leafCount: 1,
      slideDirection: 'right',
    })
  })

  it('preserves single- and double-leaf folding operations', () => {
    expect(doorStyleFromIfcOperation('FOLDING_TO_LEFT')).toMatchObject({
      doorType: 'folding',
      leafCount: 1,
    })
    expect(doorStyleFromIfcOperation('DOUBLE_DOOR_FOLDING')).toMatchObject({
      doorType: 'folding',
      leafCount: 2,
    })
  })

  it('turns a glazed double hinged door into a French door', () => {
    const style = doorStyleFromIfcOperation('DOUBLE_DOOR_SINGLE_SWING')
    const glazing = doorGlazingStyle(door(style), 0.75)

    expect(glazing.doorType).toBe('french')
    expect(glazing.segments).toEqual([expect.objectContaining({ type: 'glass', heightRatio: 1 })])
  })

  it('does not infer glazing when the IFC property is absent or zero', () => {
    expect(doorGlazingStyle(door(), undefined)).toEqual({})
    expect(doorGlazingStyle(door(), 0)).toEqual({})
  })
})

describe('IFC automatic sliding door semantics', () => {
  it('reads the user-defined automatic sliding operations back', () => {
    expect(doorStyleFromIfcOperation('USERDEFINED', 'AUTOMATIC_SLIDING_TO_RIGHT')).toMatchObject({
      doorType: 'sliding',
      slidingStyle: 'single',
      leafCount: 1,
      slideDirection: 'right',
    })
    expect(doorStyleFromIfcOperation('USERDEFINED', 'AUTOMATIC_BI_PARTING_SLIDING')).toMatchObject({
      doorType: 'sliding',
      slidingStyle: 'bi-parting',
      leafCount: 2,
    })
    expect(
      doorStyleFromIfcOperation('USERDEFINED', 'AUTOMATIC_TELESCOPIC_2_LEAF_SLIDING_TO_RIGHT'),
    ).toMatchObject({ slidingStyle: 'telescopic', leafCount: 2, slideDirection: 'right' })
    expect(
      doorStyleFromIfcOperation('USERDEFINED', 'AUTOMATIC_TELESCOPIC_4_LEAF_BI_PARTING_SLIDING'),
    ).toMatchObject({ slidingStyle: 'telescopic-bi-parting', leafCount: 4 })
    // A leaf count the exporter never writes is not read as telescopic.
    expect(
      doorStyleFromIfcOperation('USERDEFINED', 'AUTOMATIC_TELESCOPIC_5_LEAF_SLIDING_TO_LEFT'),
    ).toEqual({})
    expect(doorStyleFromIfcOperation('USERDEFINED', 'garage-tiltup')).toEqual({})
    // Only the values the exporter writes: another automatic operation is not a single leaf.
    expect(doorStyleFromIfcOperation('USERDEFINED', 'AUTOMATIC_REVOLVING')).toEqual({})
    expect(doorStyleFromIfcOperation('USERDEFINED', 'toString')).toEqual({})
  })

  it('a telescopic door is user-defined with its leaf count, never double sliding', () => {
    for (const [slidingStyle, leafCount, slideDirection, userDefined] of [
      ['telescopic', 2, 'left', 'AUTOMATIC_TELESCOPIC_2_LEAF_SLIDING_TO_LEFT'],
      ['telescopic', 3, 'right', 'AUTOMATIC_TELESCOPIC_3_LEAF_SLIDING_TO_RIGHT'],
      ['telescopic-bi-parting', 4, 'left', 'AUTOMATIC_TELESCOPIC_4_LEAF_BI_PARTING_SLIDING'],
      ['telescopic-bi-parting', 6, 'left', 'AUTOMATIC_TELESCOPIC_6_LEAF_BI_PARTING_SLIDING'],
    ] as const) {
      const style = { doorType: 'sliding', slidingStyle, leafCount, slideDirection } as const
      expect(doorOperationForIfc(DoorNode.parse(style))).toEqual({
        operationType: 'USERDEFINED',
        userDefined,
      })
      // Every value the exporter writes reads back to the same door.
      expect(doorStyleFromIfcOperation('USERDEFINED', userDefined)).toMatchObject(style)
    }
    // A stored count the style cannot draw is written as the one it draws.
    expect(
      doorOperationForIfc(
        DoorNode.parse({ doorType: 'sliding', slidingStyle: 'telescopic', leafCount: 8 }),
      ).userDefined,
    ).toBe('AUTOMATIC_TELESCOPIC_3_LEAF_SLIDING_TO_LEFT')
    // The same leaf counts on a patio door stay standard.
    expect(
      doorOperationForIfc(
        DoorNode.parse({ doorType: 'sliding', slidingStyle: 'patio', leafCount: 3 }),
      ),
    ).toEqual({ operationType: 'DOUBLE_DOOR_SLIDING' })
  })
})
