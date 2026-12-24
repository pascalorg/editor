import { expect, test } from 'bun:test'
import { isIndependentRoofSegment, RoofNode, RoofSegmentNode } from '@pascal-app/core'
import { generateMergedRoofGeometry, generateRoofSegmentGeometry } from './roof-recipe'

const surface = {
  width: 4,
  depth: 2,
  // A notched footprint. The ridge vertex has a 20 mm residual.
  positions: [-2, 0, 1, 2, 0, 1, 2, 0.02, -1, 0, 0, 0, -2, 0, -1],
  indices: [0, 1, 3, 1, 2, 3, 3, 4, 0],
  uvs: [0, 0, 1, 0, 1, 1, 0.5, 0.5, 0, 1],
}
test('surveyed roof keeps notches and seams, including when unpainted and overlapped', () => {
  const roof = RoofNode.parse({ children: ['rseg_plane', 'rseg_other'] })
  const seg = RoofSegmentNode.parse({
    id: 'rseg_plane',
    parentId: roof.id,
    roofType: 'shed',
    pitch: 45,
    wallHeight: 0,
    width: 4,
    depth: 2,
    overhang: 0,
    fittedSurface: surface,
  })
  const sibling = RoofSegmentNode.parse({ ...seg, id: 'rseg_other', rotation: 1 })
  const nodes = { [roof.id]: roof, [seg.id]: seg, [sibling.id]: sibling }
  expect(isIndependentRoofSegment(seg)).toBe(true)
  const shell = generateMergedRoofGeometry(roof, nodes, false)
  expect(!!shell.userData.placeholder || !shell.getAttribute('position')?.count).toBe(true)
  const geometry = generateRoofSegmentGeometry(seg, nodes)
  expect(Array.from(geometry.getIndex()!.array)).toEqual(surface.indices)
  expect(Array.from(geometry.getAttribute('uv').array)).toEqual(surface.uvs)
  expect(geometry.groups).toEqual([{ start: 0, count: 9, materialIndex: 3 }])
  expect(geometry.getAttribute('position').getY(2)).toBeCloseTo(2.02, 5)
  const changed = generateRoofSegmentGeometry({ ...seg, width: 6, depth: 3, pitch: 30 }, nodes)
  const points = changed.getAttribute('position')
  expect(points.getY(0)).toBeCloseTo(0)
  expect(points.getX(2)).toBeCloseTo(3)
  expect(points.getZ(2)).toBeCloseTo(-1.5)
  expect(points.getY(2)).toBeCloseTo(Math.sqrt(3) + 0.02, 5)
  shell.dispose()
  geometry.dispose()
  changed.dispose()
})
test('fitted roofs reject missing corners, degenerate dimensions and malformed channels', () => {
  for (const patch of [
    { indices: [0, 1, 5] },
    { indices: [0, 1, 2, 3] },
    { uvs: [0, 1] },
    { depth: 0 },
    { positions: [0, 1, 1] },
  ]) {
    expect(RoofSegmentNode.safeParse({ fittedSurface: { ...surface, ...patch } }).success).toBe(
      false,
    )
  }
})

test('a collapsed roof edge borrows neither the sloped face normals nor its one-dimensional UVs', () => {
  const source = {
    width: 4,
    depth: 2,
    positions: [-2, 0, 1, 2, 0, 1, 2, 0, -1, 2, -0.1, 1, -2, -0.1, 1],
    indices: [0, 1, 2, 0, 4, 1, 1, 4, 3],
    uvs: [0, 0, 1, 0, 1, 1, 1, 0, 0, 0],
  }
  const seg = RoofSegmentNode.parse({
    id: 'rseg_seam',
    roofType: 'shed',
    width: 4,
    depth: 2,
    wallHeight: 0,
    pitch: 30,
    position: [2, 3, 4],
    rotation: Math.PI / 2,
    fittedSurface: source,
  })
  const g = generateRoofSegmentGeometry(seg, { [seg.id]: seg })
  const uv = g.getAttribute('uv'),
    n = g.getAttribute('normal')
  const ix = Array.from(g.getIndex()!.array)
  expect(ix.slice(0, 3)).toEqual([0, 1, 2])
  expect(Array.from(uv.array).slice(0, 6)).toEqual([0, 0, 1, 0, 1, 1])
  expect(n.getY(0)).toBeCloseTo(Math.cos(Math.PI / 6))
  for (const j of ix.slice(3)) expect(n.getY(j)).toBeCloseTo(0)
  expect(Math.abs(uv.getY(ix[3]!) - uv.getY(ix[4]!))).toBeCloseTo(0.1)
  expect(Math.abs(uv.getX(ix[3]!) - uv.getX(ix[5]!))).toBeCloseTo(4)
  expect(source.indices).toEqual([0, 1, 2, 0, 4, 1, 1, 4, 3])
  g.dispose()
})
