import { expect, test } from 'bun:test'
import { parseMeasurement, placementTypingLengthOptions } from '@pascal-app/editor'

test('cabinet dimension input follows the scoped locale', () => {
  expect(
    parseMeasurement(
      '1,000',
      { kind: 'length', unitId: 'm' },
      {
        locale: 'fr',
        ...placementTypingLengthOptions('metric', 'meters'),
      },
    ),
  ).toBe(1)
  expect(
    parseMeasurement(
      '1,000',
      { kind: 'length', unitId: 'm' },
      {
        locale: 'en',
        ...placementTypingLengthOptions('metric', 'meters'),
      },
    ),
  ).toBe(1000)
})
