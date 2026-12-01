import { expect, test } from 'bun:test'
import { BeamNode } from '@pascal-app/core'
import { Group, Mesh } from 'three'
import { expectPlainParity } from '../shared/__tests__/plain-geometry'
import { beamBox, buildBeamGeometry } from './geometry'
import { buildPlainBeamGeometry } from './plain-geometry'

const input = (node: BeamNode) => ({
  node,
  detail: 'high' as const,
  deps: { top: 3 },
  depsVersion: 'hosts-1',
  previewGeneration: 4,
})

for (const [name, params] of [
  ['solid', {}],
  ['three plies', { plies: 3 }],
  ['steel', { material: 'steel' as const }],
  ['rotated and elevated', { start: [3, 4], end: [6, 8], topElevation: 6 }],
  ['zero length', { end: [0, 0] }],
] as const)
  test(`plain beam matches legacy ${name}`, () => {
    const node = BeamNode.parse({ start: [0, 0], end: [4, 0], ...params })
    const request = structuredClone(input(node))
    const result = buildPlainBeamGeometry(request)
    const box = beamBox(node, node.topElevation ?? request.deps.top)
    const legacy = new Group()
    if (box) {
      const geometry = buildBeamGeometry(node, box.size[0])
      const part = result.parts[0]!
      expect([...part.positions]).toEqual([...geometry.getAttribute('position').array])
      expect([...part.uvs2!]).toEqual([...geometry.getAttribute('uv2').array])
      const mesh = new Mesh(geometry)
      mesh.position.set(...box.position)
      mesh.rotation.y = box.rotationY
      legacy.add(mesh)
    }
    expect(result.depsVersion).toBe('hosts-1')
    expect(result.previewGeneration).toBe(4)
    expectPlainParity(result, legacy)
  })

test('beam placement and timber appearance reuse shape; profile and dimensions invalidate it', () => {
  const node = BeamNode.parse({ start: [0, 0], end: [4, 0] })
  const original = buildPlainBeamGeometry(input(node))
  const placed = buildPlainBeamGeometry({
    ...input({
      ...node,
      start: [10, 20],
      end: [10, 24],
      topElevation: 7,
      material: 'pressure-treated',
    }),
    depsVersion: 'hosts-2',
    previewGeneration: 5,
  })
  expect(placed.geometryHash).toBe(original.geometryHash)
  expect(placed.parts[0]!.positions).toEqual(original.parts[0]!.positions)
  expect(placed.bounds).not.toEqual(original.bounds)
  expect(placed.materialSlots).not.toEqual(original.materialSlots)
  for (const patch of [
    { width: node.width * 2 },
    { depth: node.depth * 2 },
    { plies: 2 },
    { material: 'steel' as const },
    { end: [8, 0] as [number, number] },
  ]) {
    expect(buildPlainBeamGeometry(input({ ...node, ...patch })).geometryHash).not.toBe(
      original.geometryHash,
    )
  }
  expect(buildPlainBeamGeometry({ ...input(node), detail: 'low' }).geometryHash).not.toBe(
    original.geometryHash,
  )
})
