import { expect, test } from 'bun:test'
import { inspectionInfo } from './scene-index'

test('only a site with an explicit, complete inspection tag opts in', () => {
  const inspection = { key: 'floor', source: 'IFC4' }
  expect(inspectionInfo({ type: 'site', metadata: { inspection } })).toBe(inspection)
  expect(inspectionInfo({ type: 'building', metadata: { inspection } })).toBeUndefined()
  for (const tag of [
    true,
    {},
    { key: 'floor' },
    { key: ' ', source: 'IFC4' },
    { key: 'floor', source: 3 },
  ])
    expect(inspectionInfo({ type: 'site', metadata: { inspection: tag } })).toBeUndefined()
  expect(inspectionInfo(null)).toBeUndefined()
})
