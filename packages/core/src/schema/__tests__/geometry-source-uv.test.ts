import { expect, test } from 'bun:test'
import { GeometryScriptSource, ItemNode } from '../index'

const asset = {
  id: 'chair',
  name: 'Chair',
  category: 'furniture',
  thumbnail: '',
  src: '/chair.glb',
}
const manifest = { bounds: { min: [0, 0, 0], max: [1, 1, 1] }, triangles: 12 }
const source = { kind: 'script', script: 'a'.repeat(64), artifact: 'b'.repeat(64), manifest }
const counts = { primitiveCount: 3, missingTexcoord0: 1, missingAoTexcoord: 2 }

test('compiled UV evidence survives source and item parsing', () => {
  const uv = { ...counts, missingUv2Slots: ['seat'] }
  const compiled = { ...source, manifest: { ...manifest, uv } }
  expect(GeometryScriptSource.parse(compiled).manifest.uv).toEqual(uv)
  expect(ItemNode.parse({ asset, source: compiled }).source?.manifest.uv).toEqual(uv)
})

test('legacy scripts have no UV evidence and omitted slot lists default to empty', () => {
  expect(GeometryScriptSource.parse(source).manifest.uv).toBeUndefined()
  expect(ItemNode.parse({ asset, source }).source?.manifest.uv).toBeUndefined()
  const compiled = { ...source, manifest: { ...manifest, uv: counts } }
  expect(GeometryScriptSource.parse(compiled).manifest.uv?.missingUv2Slots).toEqual([])
})

test('UV counts must be nonnegative integers', () => {
  for (const primitiveCount of [-1, 1.5]) {
    const uv = { ...counts, primitiveCount }
    expect(
      GeometryScriptSource.safeParse({ ...source, manifest: { ...manifest, uv } }).success,
    ).toBe(false)
  }
})
