import { expect, test } from 'bun:test'
import { Vector3 } from 'three'
import {
  inspectedService,
  inspectionFraming,
  inspectionMask,
  inspectionWallDirection,
} from './inspection-views'

test('the X-ray shell clears only during a single focused service pick and returns on Back', () => {
  const ids = ['duct', 'diffuser']
  expect(inspectedService('X-ray', ids, [])).toBeUndefined()
  expect(inspectedService('X-ray', ids, ['duct'])).toBe('duct')
  expect(inspectedService('X-ray', ids, null)).toBeUndefined()
  expect(inspectedService('X-ray', ids, ['door'])).toBeUndefined()
  expect(inspectedService('X-ray', ids, ids)).toBeUndefined()
  expect(inspectedService('X-ray', undefined, ['duct'])).toBeUndefined()
  expect(inspectedService('Building', ids, ['duct'])).toBeUndefined()
})

test('a long member clears the inspector without moving the panel or clipping the opposite end', () => {
  const stage = { left: 400, right: 1200 }
  const { width, offset } = inspectionFraming(5, stage, { left: 900, right: 1170 })
  const projected = (world: number) => 400 + 800 * (0.5 + (world - offset) / width)
  expect(projected(-2.5)).toBeGreaterThan(400)
  expect(projected(2.5)).toBeLessThan(900)
  expect(inspectionFraming(5, stage, { left: 430, right: 700 }).offset).toBeCloseTo(-offset)
  expect(inspectionFraming(5, stage, stage)).toEqual({ width: 9, offset: 0 })
  expect(inspectionFraming(5)).toEqual({ width: 9, offset: 0 })
})

test('wall search faces the front of catalog furniture with an authored yaw', () => {
  const up = new Vector3(0, 1, 0)
  for (const yaw of [0, Math.PI, -Math.PI / 2, 1.27]) {
    const view = inspectionWallDirection(yaw).applyAxisAngle(up, yaw)
    expect(view.z).toBeGreaterThan(0.97)
    expect(view.x).toBeCloseTo(Math.sin(0.23))
  }
  expect(inspectionWallDirection().y).toBe(1)
})

test('empty presets recover but empty searches retain an explicit exact mask', () => {
  expect(inspectionMask(null, undefined, [])).toBeNull()
  expect(inspectionMask(null, [], ['wall'])).toEqual(['wall'])
  expect(inspectionMask(null, ['tap'], ['wall'])).toEqual(['tap'])
  expect(inspectionMask([], ['tap'], ['wall'])).toEqual([])
})
