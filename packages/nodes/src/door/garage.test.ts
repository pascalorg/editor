import { afterEach, expect, test } from 'bun:test'
import { type AnyNodeId, DoorNode, useInteractive } from '@pascal-app/core'
import { doorRenderDefinition } from './definition.render'
import { doorGarage } from './garage'

const id = 'door_garage' as AnyNodeId
const interactive = () => useInteractive.getState()
const animation = () => interactive().doorAnimations[id]
const garage = (doorType: string, more: object = {}) =>
  doorGarage(DoorNode.parse({ id, doorType, width: 4.4, height: 2.75, ...more }))

afterEach(() => {
  interactive().cancelDoorAnimation(id)
  interactive().removeDoorOpenState(id)
})

test.each(['garage-sectional', 'garage-rollup', 'garage-tiltup'])(
  '%s opens for a visit',
  (type) => {
    const door = garage(type)!
    expect(door).toMatchObject({ width: 4.4, height: 2.75 })
    expect(door.opened()).toBe(0)
    door.open(1800)
    expect(animation()).toMatchObject({
      field: 'operationState',
      from: 0,
      to: 1,
      durationMs: 1800,
      persist: false,
    })
    // On its way up, it need not be asked again.
    expect(door.opened()).toBe(1)
    door.giveBack()
    expect(animation()).toBeUndefined()
    expect(door.opened()).toBe(0)
  },
)

test('is as far open as it is drawn, and a door that closes on the car is not open', () => {
  const door = garage('garage-sectional')!
  interactive().setDoorOpenState(id, { operationState: 0.6 })
  expect(door.opened()).toBe(0.6)
  const closing = { field: 'operationState', from: 1, to: 0, startedAt: null } as const
  interactive().startDoorAnimation(id, { ...closing, durationMs: 520, persist: false })
  interactive().setDoorOpenState(id, { operationState: 1 })
  expect(door.opened()).toBeLessThan(1)
  expect(garage('garage-sectional', { operationState: 1 })!.opened()).toBeLessThan(1)
  door.giveBack()
  expect(garage('garage-sectional', { operationState: 1 })!.opened()).toBe(1)
})

test('another door is no garage, nor is an opening without panels', () => {
  expect(garage('hinged')).toBeNull()
  expect(garage('garage-sectional', { openingKind: 'opening' })).toBeNull()
})

test('the kind tells the viewer of it', () => {
  expect(doorRenderDefinition.extensions?.['pascal:viewer']).toMatchObject({ garage: doorGarage })
})
