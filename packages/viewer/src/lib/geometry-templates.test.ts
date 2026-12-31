import { expect, test } from 'bun:test'
import type { PlainGeometryResult } from '@pascal-app/core/geometry'
import { GeometryTemplates } from './geometry-templates'

const build = (): PlainGeometryResult => ({
  parts: [],
  detail: 'high',
  geometryHash: 'empty',
  depsVersion: '1',
  materialSlots: [],
  bounds: [0, 0, 0, 1, 1, 1],
})
test('reuse requires the same builder and resolved inputs, including a mutable host', () => {
  const templates = new GeometryTemplates()
  const deps = { wallThickness: 0.1 }
  const shape = templates.get(build, deps, build)
  deps.wallThickness = 0.2
  expect(templates.get(build, deps, build)).not.toBe(shape)
  expect(templates.get(build, { wallThickness: 0.1 }, build)).toBe(shape)
  expect(templates.get(build, { wallThickness: 0.1, swingAngle: 1 }, build)).not.toBe(shape)
  expect(templates.get({}, { wallThickness: 0.1 }, build)).not.toBe(shape)
})
test('eviction keeps the recently used entries', () => {
  const templates = new GeometryTemplates()
  const first = templates.get(build, 0, build)
  const second = templates.get(build, 1, build)
  for (let i = 2; i < 64; i++) templates.get(build, i, build)
  expect(templates.get(build, 0, build)).toBe(first)
  templates.get(build, 64, build)
  expect(templates.get(build, 0, build)).toBe(first)
  expect(templates.get(build, 1, build)).not.toBe(second)
  expect(templates.census().entries).toBe(64)
})
test('a shared job can fail, retry or finish after a document reset', async () => {
  const templates = new GeometryTemplates()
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
  const templates = new GeometryTemplates()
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

test('distinct recipes share identical attributes only, even if a hash collides', async () => {
  const templates = new GeometryTemplates()
  const make = (id: number, x: number, mutable = false) => {
    const shape = build()
    const part = {
      partId: String(id),
      materialSlot: 'frame',
      bufferHash: 'same',
      mutable,
      positions: new Float32Array([x, 1, 2]),
      normals: new Float32Array([0, 0, 1]),
      bounds: shape.bounds,
      localMatrix: new Float64Array([id]),
    }
    return templates.get(build, id, () => ({ ...shape, parts: [part] }))
  }
  const first = (await make(0, 0)).parts[0]!
  const next = (await make(1, 0)).parts[0]!
  expect(next.positions).toBe(first.positions)
  expect(next.normals).toBe(first.normals)
  expect(next.partId).toBe('1')
  expect(next.localMatrix![0]).toBe(1)
  expect(templates.census().bytes).toBe(40)
  expect((await make(2, -0)).parts[0]!.positions).not.toBe(first.positions)
  expect((await make(3, 0, true)).parts[0]!.positions).not.toBe(first.positions)
  expect(templates.census().entries).toBe(3)
})
