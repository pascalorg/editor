import { describe, expect, test } from 'bun:test'
import {
  cloneGeometryResult,
  collectGeometryTransferables,
  createPlainGeometryRegistry,
  geometryBounds,
  geometryBufferHash,
  geometryHash,
  type JsonValue,
  type PlainGeometryResult,
  validateGeometryResult,
} from './index'

function triangle(): PlainGeometryResult {
  return {
    parts: [
      {
        partId: 'face',
        materialSlot: 'body',
        positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
        normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
        uvs: new Float32Array([0, 0, 1, 0, 0, 1]),
        indices: new Uint16Array([0, 1, 2]),
        bounds: [0, 0, 0, 1, 1, 0],
        pickRanges: [{ start: 0, count: 3, subId: 'face' }],
      },
    ],
    materialSlots: [
      { slotId: 'body', default: { color: '#ffffff', metalness: 0, roughness: 0.5 } },
    ],
    bounds: [0, 0, 0, 1, 1, 0],
    geometryHash: 'triangle',
    detail: 'high',
    depsVersion: 'v1',
    previewGeneration: 7,
  }
}

const hash = (geometry: JsonValue) =>
  geometryHash({ builderId: 'test', builderVersion: 1, detail: 'high', geometry })

describe('shape identity', () => {
  test('canonical keys, nested values, unicode and signed zero are deterministic', () => {
    expect(hash({ z: [1, '木'], a: { x: -0, y: 2 } })).toBe(
      hash({ a: { y: 2, x: 0 }, z: [1, '木'] }),
    )
    expect(hash([1, 2])).not.toBe(hash([2, 1]))
    expect(hash('1')).not.toBe(hash(1))
    expect(hash({ a: 1 })).not.toBe(hash({ a: 2 }))
    expect(hash({ x: 1 })).toBe('geometry-v1-604cafb92b74eb37')
  })
  test('builder identity, version and detail independently invalidate a shape', () => {
    const input = {
      builderId: 'test',
      builderVersion: 1,
      detail: 'high' as const,
      geometry: { size: 1 },
    }
    const baseline = geometryHash(input)
    expect(geometryHash({ ...input, builderId: 'other' })).not.toBe(baseline)
    expect(geometryHash({ ...input, builderVersion: 2 })).not.toBe(baseline)
    expect(geometryHash({ ...input, detail: 'low' })).not.toBe(baseline)
  })
  test('rejects values that JSON would erase or silently change', () => {
    const cyclic: Record<string, JsonValue> = {}
    cyclic.self = cyclic
    const values = [NaN, Infinity, undefined, () => 1, new Date(), cyclic, [undefined], Array(2)]
    for (const value of values) expect(() => hash(value as JsonValue)).toThrow()
  })
  test('geometryBufferHash tells a shape from the same one turned or mirrored', () => {
    const base = triangle().parts[0]!
    const signs = [0, 1, 2, 3, 4, 5, 6, 7].map((bits) =>
      [1, 2, 4].map((bit) => (bits & bit ? -1 : 1)),
    )
    // A block of one size about its middle, a little to one side of it.
    const corners = signs.flatMap((sign) => [0.35 * sign[0]!, 0.9 * sign[1]!, 0.1 * sign[2]! + 0.2])
    const hashes = signs.map((sign) =>
      geometryBufferHash({
        ...base,
        positions: new Float32Array(corners.map((value, i) => value * sign[i % 3]!)),
      }),
    )
    expect(new Set(hashes).size).toBe(8)
  })
  test('geometryBufferHash distinguishes index presence and index element width', () => {
    const base = triangle().parts[0]!
    const nonIndexed = { ...base, indices: undefined }
    const empty16 = { ...base, indices: new Uint16Array(0) }
    const empty32 = { ...base, indices: new Uint32Array(0) }
    expect(geometryBufferHash(nonIndexed)).not.toBe(geometryBufferHash(empty16))
    expect(geometryBufferHash(empty16)).not.toBe(geometryBufferHash(empty32))

    // Uint16Array([1, 0]) and Uint32Array([1]) share identical raw bytes on little-endian hosts.
    const u16 = { ...base, indices: new Uint16Array([1, 0]) }
    const u32 = { ...base, indices: new Uint32Array([1]) }
    expect(new Uint8Array(u16.indices.buffer)).toEqual(new Uint8Array(u32.indices.buffer))
    expect(geometryBufferHash(u16)).not.toBe(geometryBufferHash(u32))
  })
})

describe('buffer ownership and validation', () => {
  test('clone isolates buffers and metadata; transfer detaches only the owned copy', () => {
    const cached = triangle()
    validateGeometryResult(cached)
    const copy = cloneGeometryResult(cached)
    const received = structuredClone(copy, { transfer: collectGeometryTransferables(copy) })
    expect(copy.parts[0]!.positions.byteLength).toBe(0)
    expect(() => collectGeometryTransferables(copy)).toThrow()
    expect(cached.parts[0]!.positions.byteLength).toBe(36)
    received.parts[0]!.positions[0] = 0.25
    expect(cached.parts[0]!.positions[0]).toBe(0)
    expect(received.previewGeneration).toBe(7)
    expect(received.depsVersion).toBe('v1')
    expect(received.materialSlots[0]).not.toBe(cached.materialSlots[0])
    validateGeometryResult(received)
  })
  test('deduplicates shared backing buffers, including matrices and both UV channels', () => {
    const result = triangle()
    const part = result.parts[0]!
    const shared = new Float32Array(18)
    shared.set(part.positions)
    shared.set(part.normals, 9)
    part.positions = shared.subarray(0, 9)
    part.normals = shared.subarray(9)
    part.uvs2 = part.uvs
    part.indices = new Uint32Array([0, 1, 2])
    part.localMatrix = new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1])
    const transfer = collectGeometryTransferables(result)
    expect(transfer).toHaveLength(4)
    const received = structuredClone(result, { transfer })
    validateGeometryResult(received)
    expect(received.parts[0]!.positions.buffer).toBe(received.parts[0]!.normals.buffer)
  })
  test('checks aggregate bounds after the column-major part transform', () => {
    const result = triangle()
    result.parts[0]!.localMatrix = new Float64Array([
      0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1, 0, 3, 4, 5, 1,
    ])
    result.bounds = geometryBounds(result.parts)
    expect(result.bounds).toEqual([2, 4, 5, 3, 5, 5])
    validateGeometryResult(result)
    result.bounds = [0, 0, 0, 1, 1, 0]
    expect(() => validateGeometryResult(result)).toThrow('bounds')
  })
  type Part = PlainGeometryResult['parts'][number]
  const range = (start: number, count: number) => ({ pickRanges: [{ start, count, subId: 'x' }] })
  test.each<[string, (r: PlainGeometryResult, p: Part) => unknown]>([
    ['non-finite position', (_, p) => Object.assign(p.positions, [NaN])],
    ['non-finite normal', (_, p) => Object.assign(p.normals, [Infinity])],
    ['non-finite UV', (_, p) => Object.assign(p.uvs!, [Infinity])],
    ['normal count', (_, p) => Object.assign(p, { normals: new Float32Array(3) })],
    ['UV count', (_, p) => Object.assign(p, { uvs2: new Float32Array(2) })],
    ['index outside vertex buffer', (_, p) => Object.assign(p.indices!, { 2: 3 })],
    ['incomplete triangle', (_, p) => Object.assign(p, { indices: new Uint16Array([0, 1]) })],
    ['range outside index buffer', (_, p) => Object.assign(p, range(3, 3))],
    ['range inside triangle', (_, p) => Object.assign(p, range(1, 2))],
    ['part bounds', (_, p) => Object.assign(p, { bounds: [0, 0, 0, 0.5, 1, 0] })],
    ['inverted bounds', (r) => Object.assign(r, { bounds: [1, 0, 0, 0, 1, 0] })],
    ['non-finite bounds', (r) => Object.assign(r, { bounds: [0, 0, 0, Infinity, 1, 0] })],
    ['short matrix', (_, p) => Object.assign(p, { localMatrix: new Float64Array(4) })],
    ['projective matrix', (_, p) => Object.assign(p, { localMatrix: new Float64Array(16) })],
    ['duplicate part ID', (r, p) => Object.assign(r, { parts: [p, p] })],
    ['undeclared slot', (_, p) => Object.assign(p, { materialSlot: 'missing' })],
    [
      'non-finite material parameter',
      (r) => Object.assign(r.materialSlots[0]!.default!, { opacity: NaN }),
    ],
    ['invalid generation', (r) => Object.assign(r, { previewGeneration: -1 })],
    [
      'shared buffer',
      (_, p) => Object.assign(p, { positions: new Float32Array(new SharedArrayBuffer(36)) }),
    ],
  ])('rejects %s', (_, corrupt) => {
    const result = triangle()
    corrupt(result, result.parts[0]!)
    expect(() => validateGeometryResult(result)).toThrow()
  })
  test('allows non-indexed triangles and an empty result', () => {
    const result = triangle()
    result.parts[0]!.indices = undefined
    validateGeometryResult(result)
    result.parts = []
    result.bounds = geometryBounds([])
    expect(result.bounds).toEqual([0, 0, 0, 0, 0, 0])
    validateGeometryResult(result)
  })
})

test('registries are isolated, reject duplicates and unregister without deleting a replacement', () => {
  const registry = createPlainGeometryRegistry()
  const other = createPlainGeometryRegistry()
  const dispose = registry.register('beam', triangle)
  expect(registry.get('beam')!({} as never)).toEqual(triangle())
  expect(other.get('beam')).toBeUndefined()
  expect(() => registry.register('beam', triangle)).toThrow('already registered')
  dispose()
  const replacement = triangle
  registry.register('beam', replacement)
  dispose()
  expect(registry.get('beam')).toBe(replacement)
  expect(() => registry.build({ node: { type: 'unknown' } } as never)).toThrow(
    'No plain geometry builder',
  )
})

test('plain animated parts preserve hierarchy, colors and independent transfer ownership', () => {
  const result = triangle()
  const part = result.parts[0]!
  result.groups = [
    {
      id: 'hinge',
      name: 'hinge',
      matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
      rotation: [0, 2.1, 0],
      metadata: { motion: 'hinge' },
    },
  ]
  result.parts = [
    {
      ...part,
      parentId: 'hinge',
      colors: new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1]),
      mutable: true,
    },
  ]
  validateGeometryResult(result)
  const copy = cloneGeometryResult(result)
  expect(structuredClone(copy, { transfer: collectGeometryTransferables(copy) })).toEqual(result)
  expect(copy.parts[0]!.colors!.byteLength).toBe(0)
  expect(result.parts[0]!.colors!.byteLength).toBe(36)
  result.groups = [{ ...result.groups[0]!, parentId: part.partId }]
  expect(() => validateGeometryResult(result)).toThrow('cyclic hierarchy')
})

test('instanced buffers transfer without expansion and include every transformed copy in bounds', () => {
  const result = triangle()
  result.parts[0]!.instanceMatrices = new Float32Array([
    1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 2, 0, 0, 0, 0, 3, 0, 0, 0, 0, 1, 0, 10, 4, 0, 1,
  ])
  result.parts[0]!.instanceColors = new Float32Array([1, 0, 0, 0, 1, 0])
  result.bounds = geometryBounds(result.parts)
  expect(result.bounds).toEqual([0, 0, 0, 12, 7, 0])
  validateGeometryResult(result)
  const owned = cloneGeometryResult(result)
  const transferred = structuredClone(owned, { transfer: collectGeometryTransferables(owned) })
  expect(transferred).toEqual(result)
  expect(result.parts[0]!.positions.length).toBe(9)
  result.parts[0]!.instanceMatrices[15] = 0
  expect(() => validateGeometryResult(result)).toThrow('affine')
})
