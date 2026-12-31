import { expect, test } from 'bun:test'
import type { PlainGeometryResult } from '@pascal-app/core/geometry'
import { OpeningTemplates } from './opening-templates'

const build = (): PlainGeometryResult => ({
  parts: [],
  detail: 'high',
  geometryHash: 'empty',
  depsVersion: '1',
  materialSlots: [],
  bounds: [0, 0, 0, 1, 1, 1],
})
test('reuse requires the same builder and resolved inputs, including a mutable host', () => {
  const templates = new OpeningTemplates()
  const deps = { wallThickness: 0.1 }
  const shape = templates.get(build, deps, build)
  deps.wallThickness = 0.2
  expect(templates.get(build, deps, build)).not.toBe(shape)
  expect(templates.get(build, { wallThickness: 0.1 }, build)).toBe(shape)
  expect(templates.get(build, { wallThickness: 0.1, swingAngle: 1 }, build)).not.toBe(shape)
  expect(templates.get({}, { wallThickness: 0.1 }, build)).not.toBe(shape)
})
test('eviction keeps the recently used entries', () => {
  const templates = new OpeningTemplates()
  const first = templates.get(build, 0, build)
  const second = templates.get(build, 1, build)
  for (let i = 2; i < 32; i++) templates.get(build, i, build)
  expect(templates.get(build, 0, build)).toBe(first)
  templates.get(build, 32, build)
  expect(templates.get(build, 0, build)).toBe(first)
  expect(templates.get(build, 1, build)).not.toBe(second)
  expect(templates.census().entries).toBe(32)
})
test('a shared job can fail, retry or finish after a document reset', async () => {
  const templates = new OpeningTemplates()
  const job = Promise.withResolvers<PlainGeometryResult>()
  const first = templates.get(build, {}, () => job.promise)
  expect(templates.get(build, {}, build)).toBe(first)
  job.reject(new Error('stale'))
  await expect(first).rejects.toThrow('stale')
  const late = Promise.withResolvers<PlainGeometryResult>()
  const old = templates.get(build, {}, () => late.promise)
  templates.clear()
  const current = templates.get(build, {}, build)
  late.resolve(build())
  await old
  expect(templates.get(build, {}, build)).toBe(current)
})

test('a one-off oversized mesh is served without evicting normal shapes', () => {
  const templates = new OpeningTemplates()
  const initial = templates.get(build, {}, build)
  const result = build()
  const big = {
    ...result,
    parts: [
      {
        partId: 'oversized',
        materialSlot: 'face',
        normals: new Float32Array(0),
        bounds: result.bounds,
        positions: new Float32Array(1_100_000),
      },
    ],
  }
  expect(templates.get(build, { large: true }, () => big)).toBe(big)
  expect(templates.get(build, {}, build)).toBe(initial)
  expect(templates.get(build, { large: true }, build)).not.toBe(big)
})
