import { expect, test } from 'bun:test'
import type { PlainMeshPart } from '@pascal-app/core/geometry'
import { Vector3 } from 'three'
import { resolveRecipeDependencies } from '../../shared/recipe-dependencies'
import { buildPlainCabinetGeometry } from '../plain-geometry'
import { CabinetModuleNode, CabinetNode } from '../schema'

function countertop(node: CabinetNode | CabinetModuleNode, children: CabinetModuleNode[] = []) {
  const result = buildPlainCabinetGeometry({
    node,
    detail: 'high',
    deps: resolveRecipeDependencies(node, { children }),
    depsVersion: '1',
  })
  return result.parts.find((part) => part.materialSlot === 'countertop')!
}

function sink(width: number, x: number, sinkLayout = 'single') {
  return CabinetModuleNode.parse({
    width,
    depth: 0.6,
    position: [x, 0.1, 0.15],
    countertopThickness: 0.03,
    stack: [{ id: 'sink', type: 'sink', sinkLayout }],
  })
}

function checkSolid(part: PlainMeshPart, holes: number, expectedVolume: number) {
  const { positions, indices, normals, uvs, uvs2, bounds } = part
  const count = indices?.length ?? positions.length / 3
  expect(count / 3).toBe(12 + 20 * holes)
  expect(uvs2).toEqual(uvs)
  // Match exact positions across the split normals and UV seams. Each directed
  // edge occurs once and has exactly one mate in the opposite direction.
  const edges = new Set<string>()
  const oppositeAngles = new Map<string, number>()
  let volume = 0
  for (let i = 0; i < count; i += 3) {
    const ids = [i, i + 1, i + 2].map((k) => indices?.[k] ?? k)
    const points = ids.map((id) => new Vector3().fromArray(positions, 3 * id))
    const [a, b, c] = points as [Vector3, Vector3, Vector3]
    const face = b.clone().sub(a).cross(c.clone().sub(a))
    expect(face.lengthSq()).toBeGreaterThan(0)
    volume += a.dot(face) / 6
    face.normalize()
    for (const [j, id] of ids.entries()) {
      const p = points[j]!
      edges.add(`${p.toArray()}:${points[(j + 1) % 3]!.toArray()}`)
      expect(new Vector3().fromArray(normals, 3 * id).distanceTo(face)).toBeLessThan(1e-6)
      if (Math.abs(face.y) > 0.99) {
        // Interior cap diagonals should be locally Delaunay, even on a narrow bridge.
        const next = ids[(j + 1) % 3]!
        const apex = points[(j + 2) % 3]!
        const angle = p
          .clone()
          .sub(apex)
          .angleTo(points[(j + 1) % 3]!.clone().sub(apex))
        const other = oppositeAngles.get(`${next}:${id}`)
        if (other !== undefined) expect(angle + other).toBeLessThan(Math.PI + 1e-6)
        oppositeAngles.set(`${id}:${next}`, angle)
        expect(uvs![2 * id]).toBeCloseTo(p.x - bounds[0], 6)
        expect(uvs![2 * id + 1]).toBeCloseTo(face.y > 0 ? bounds[5] - p.z : p.z - bounds[2], 6)
      }
    }
  }
  expect(edges.size).toBe(count)
  for (const edge of edges) expect(edges.has(edge.split(':').reverse().join(':'))).toBe(true)
  expect(volume).toBeCloseTo(expectedVolume, 7)
}

test('standalone sink rims keep the solid closed and the slab finish at metre scale', () => {
  checkSolid(countertop(sink(0.9, 0)), 1, (0.94 * 0.62 - 0.688 * 0.468) * 0.03)
  checkSolid(countertop(sink(0.9, 0, 'double-offset')), 2, (0.94 * 0.62 - 0.69 * 0.468) * 0.03)
})

test('two aligned sinks of unequal width share one translated slab without T-junctions', () => {
  const children = [sink(0.9, 1.175), sink(0.65, 0.4)]
  const run = CabinetNode.parse({
    children: children.map((child) => child.id),
    countertopThickness: 0.03,
    countertopBackOverhang: 0.3,
  })
  const part = countertop(run, children)
  checkSolid(part, 2, (1.59 * 0.92 - (0.688 + 0.482) * 0.468) * 0.03)
  // The smaller rim stays centred on its module, even with a 300 mm rear overhang.
  const x = 0.4 - 0.482 / 2 - part.localMatrix![12]!
  const z = 0.15 - 0.468 / 2 - part.localMatrix![14]!
  expect(
    part.positions.some((v, i, p) => i % 3 === 0 && Math.hypot(v - x, p[i + 2]! - z) < 1e-6),
  ).toBe(true)
})

test('a sink wider than a narrow module cuts through both sides and leaves the front and back', () => {
  const part = countertop({ ...sink(0.05, 0), countertopOverhang: 0 })
  const z = Array.from(part.positions).filter((_, i) => i % 3 === 2)
  expect(Math.min(...z)).toBeCloseTo(-0.3)
  expect(Math.max(...z)).toBeCloseTo(0.3)
  expect(z.some((v) => Math.abs(v + 0.01 + 0.234) < 1e-6)).toBe(true)
  expect(z.some((v) => Math.abs(v + 0.01 - 0.234) < 1e-6)).toBe(true)
  // No triangle bridges the opening, even if its vertices all lie outside.
  const count = part.indices?.length ?? z.length
  for (let i = 0; i < count; i += 3) {
    const strip = [i, i + 1, i + 2].map((k) => z[part.indices?.[k] ?? k]! + 0.01)
    expect(strip.every((v) => v <= -0.234 + 1e-6) || strip.every((v) => v >= 0.234 - 1e-6)).toBe(
      true,
    )
  }
})
