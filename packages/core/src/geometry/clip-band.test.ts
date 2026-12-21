import { expect, test } from 'bun:test'
import { BoxGeometry, ExtrudeGeometry, Path, Shape } from 'three'
import { geometryBounds, validateGeometryResult } from './buffers'
import { clipPlainGeometryToBand } from './clip-band'
import type { PlainGeometryResult, PlainMeshPart } from './types'

function result(geometry: BoxGeometry | ExtrudeGeometry): PlainGeometryResult {
  const part: PlainMeshPart = {
    partId: 'body',
    materialSlot: 'body',
    positions: geometry.getAttribute('position').array as Float32Array,
    normals: geometry.getAttribute('normal').array as Float32Array,
    uvs: geometry.getAttribute('uv').array as Float32Array,
    indices: geometry.index?.array as Uint16Array | Uint32Array | undefined,
    bounds: [0, 0, 0, 0, 0, 0],
  }
  part.bounds = geometryBounds([part])
  return {
    parts: [part],
    materialSlots: [{ slotId: 'body' }],
    bounds: part.bounds,
    geometryHash: 'source',
    detail: 'high',
    depsVersion: '1',
  }
}
function capArea(result: PlainGeometryResult, y: number, normal: number) {
  let area = 0
  for (const part of result.parts)
    for (let i = 0; i < part.positions.length; i += 9) {
      const p = part.positions
      if ([1, 4, 7].some((axis) => Math.abs(p[i + axis]! - y) > 1e-6)) continue
      const cross =
        (p[i + 5]! - p[i + 2]!) * (p[i + 6]! - p[i]!) -
        (p[i + 3]! - p[i]!) * (p[i + 8]! - p[i + 2]!)
      if (Math.abs(cross) < 1e-9) continue
      expect(Math.sign(cross)).toBe(normal)
      expect(part.normals[i + 1]).toBe(normal)
      area += Math.abs(cross) / 2
    }
  return area
}
test('vertical bands cap indexed solids, preserve attributes, and leave inputs immutable', () => {
  const source = result(new BoxGeometry(2, 6, 2).translate(0, 3, 0))
  const before = structuredClone(source)
  const lower = clipPlainGeometryToBand(source, [0, 3])
  const upper = clipPlainGeometryToBand(source, [3, 6])
  for (const slice of [lower, upper]) validateGeometryResult(slice)
  expect(lower.bounds).toEqual([-1, 0, -1, 1, 3, 1])
  expect(upper.bounds).toEqual([-1, 3, -1, 1, 6, 1])
  expect(capArea(lower, 3, 1)).toBeCloseTo(4)
  expect(capArea(upper, 3, -1)).toBeCloseTo(4)
  expect(lower.geometryHash).not.toBe(upper.geometryHash)
  expect(source).toEqual(before)
  expect(clipPlainGeometryToBand(source, [7, 8]).parts).toHaveLength(0)
})
test('caps preserve holes and transformed instances', () => {
  const shape = new Shape().moveTo(-2, -2).lineTo(2, -2).lineTo(2, 2).lineTo(-2, 2).closePath()
  shape.holes.push(new Path().moveTo(-1, -1).lineTo(-1, 1).lineTo(1, 1).lineTo(1, -1).closePath())
  const source = result(
    new ExtrudeGeometry(shape, { depth: 6, bevelEnabled: false }).rotateX(-Math.PI / 2),
  )
  source.parts[0]!.instanceMatrices = new Float64Array([
    1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 4, 1, 0, 1,
  ])
  source.parts[0]!.instanceKeys = ['element_tube#one']
  const clipped = clipPlainGeometryToBand(source, [2, 4])
  validateGeometryResult(clipped)
  expect(capArea(clipped, 2, -1)).toBeCloseTo(12)
  expect(capArea(clipped, 4, 1)).toBeCloseTo(12)
  expect(clipped.parts[0]!.instanceKeys).toEqual(['element_tube#one'])
  expect(clipped.bounds[0]).toBeCloseTo(2)
})

test('storey planes on triangulated seams produce closed caps on both slices', () => {
  const source = result(new BoxGeometry(2, 6, 2, 1, 2, 1).translate(0, 3, 0))
  for (const [band, normal] of [
    [[0, 3], 1],
    [[3, 6], -1],
  ] as const) {
    const clipped = clipPlainGeometryToBand(source, band)
    validateGeometryResult(clipped)
    expect(capArea(clipped, 3, normal)).toBeCloseTo(4)
    const edges = new Map<string, number>()
    const p = clipped.parts[0]!.positions
    for (let i = 0; i < p.length; i += 9) {
      const vertices = [0, 3, 6].map((offset) => [...p.slice(i + offset, i + offset + 3)].join(','))
      for (let j = 0; j < 3; j++) {
        const key = [vertices[j], vertices[(j + 1) % 3]].sort().join(':')
        edges.set(key, (edges.get(key) ?? 0) + 1)
      }
    }
    expect([...edges.values()].every((degree) => degree === 2)).toBe(true)
  }
})

test('mirrored transforms preserve outward winding and singular transforms produce no parts', () => {
  const source = result(new BoxGeometry(2, 6, 2).translate(0, 3, 0))
  source.parts[0]!.localMatrix = new Float64Array([-1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1])
  const clipped = clipPlainGeometryToBand(source, [1, 4])
  validateGeometryResult(clipped)
  expect(capArea(clipped, 1, -1)).toBeCloseTo(4)
  expect(capArea(clipped, 4, 1)).toBeCloseTo(4)
  const { positions: p, normals: n } = clipped.parts[0]!
  for (let i = 0; i < p.length; i += 9) {
    const a = [0, 1, 2].map((j) => p[i + 3 + j]! - p[i + j]!)
    const b = [0, 1, 2].map((j) => p[i + 6 + j]! - p[i + j]!)
    const cross = [
      a[1]! * b[2]! - a[2]! * b[1]!,
      a[2]! * b[0]! - a[0]! * b[2]!,
      a[0]! * b[1]! - a[1]! * b[0]!,
    ]
    expect(cross.reduce((dot, value, j) => dot + value * n[i + j]!, 0)).toBeGreaterThanOrEqual(0)
  }
  source.parts[0]!.localMatrix[0] = 0
  expect(clipPlainGeometryToBand(source, [1, 4]).parts).toHaveLength(0)
})
