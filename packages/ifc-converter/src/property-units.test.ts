import { expect, test } from 'bun:test'
import { readPropertyValue } from './element-properties'

test('typed project measurements use SI while a unitless recipe value is preserved', () => {
  const project = {
    length: 0.001,
    area: 1e-6,
    volume: 1e-9,
    planeAngle: 1,
    nonSiUnitTypes: new Set<string>(),
  }
  const read = (name: string, value: number) =>
    readPropertyValue({} as never, 0, { NominalValue: { name, value } }, project)?.value
  expect(read('IfcLengthMeasure', 250)).toBeCloseTo(0.25, 9)
  expect(read('IfcAreaMeasure', 1500000)).toBeCloseTo(1.5, 9)
  expect(read('IfcReal', 35)).toBe(35)
})
