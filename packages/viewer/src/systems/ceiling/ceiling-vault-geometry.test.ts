import { expect, test } from 'bun:test'
import {
  type AnyNode,
  CEILING_RIBS_SLOT_DEFAULT,
  CeilingNode,
  ceilingSurfaceHeightAt,
} from '@pascal-app/core'
import { type BufferGeometry, Mesh, MeshBasicMaterial } from 'three'
import { buildPlainCeilingGeometry, resolveCeilingGeometryDependencies } from './ceiling-recipe'
import { CEILING_REGION_MESH, CEILING_RIBS_MESH, updateCeilingGeometry } from './ceiling-system'
import { ceilingVaultArea, ceilingVaultMeshes } from './ceiling-vault-geometry'

type Ring = [number, number][]
const rect = (x: number, z: number, w: number, d: number): Ring => [
  [x, z],
  [x + w, z],
  [x + w, z + d],
  [x, z + d],
]
const HALL = rect(0, 0, 2, 6)
const ELL: Ring = [
  [0, 0],
  [6, 0],
  [6, 2.5],
  [2.5, 2.5],
  [2.5, 5],
  [0, 5],
]
const ROUND: Ring = Array.from({ length: 48 }, (_, i) => [
  3 * Math.cos((i * Math.PI) / 24),
  3 * Math.sin((i * Math.PI) / 24),
])
const ceilingOf = (vault: unknown, polygon: Ring = HALL, more: object = {}) =>
  CeilingNode.parse({ id: 'ceiling_v', polygon, height: 2.6, vault, ...more })

function underside(node: CeilingNode) {
  const meshes = ceilingVaultMeshes(node, node.holes)!
  return meshes.underside(ceilingVaultArea(node.polygon, node.holes))
}

type Corner = { p: number[]; n: number[]; uv: number[] }
function triangles(geometry: BufferGeometry): Corner[][] {
  const { position, normal, uv } = geometry.attributes
  const index = geometry.getIndex()!
  const corner = (i: number): Corner => ({
    p: [position!.getX(i), position!.getY(i), position!.getZ(i)],
    n: [normal!.getX(i), normal!.getY(i), normal!.getZ(i)],
    uv: [uv!.getX(i), uv!.getY(i)],
  })
  return Array.from({ length: index.count / 3 }, (_, t) =>
    [0, 1, 2].map((k) => corner(index.getX(t * 3 + k))),
  )
}
const cross = ([a, b, c]: Corner[]) => {
  const u = b!.p.map((value, i) => value - a!.p[i]!)
  const v = c!.p.map((value, i) => value - a!.p[i]!)
  return [
    u[1]! * v[2]! - u[2]! * v[1]!,
    u[2]! * v[0]! - u[0]! * v[2]!,
    u[0]! * v[1]! - u[1]! * v[0]!,
  ]
}
const planArea = (faces: Corner[][]) =>
  faces.reduce((sum, face) => sum + Math.abs(cross(face)[1]!) / 2, 0)
const isSkirt = (face: Corner[]) => face.every(({ n }) => n[1] === 0)
/** Without the skirts, whose vertical faces the curve is not. */
const curve = (geometry: BufferGeometry) =>
  triangles(geometry).filter((face) => Math.abs(cross(face)[1]!) > 1e-7)

const CASES: [string, unknown, Ring, number][] = [
  ['barrel auto', { kind: 'barrel', drop: 0.7 }, HALL, 12],
  ['barrel x', { kind: 'barrel', drop: 0.7, axis: 'x' }, HALL, 12],
  ['barrel z', { kind: 'barrel', drop: 0.7, axis: 'z' }, HALL, 12],
  ['barrel over an L', { kind: 'barrel', drop: 0.7 }, ELL, 21.25],
  ['barrel over a reversed L', { kind: 'barrel', drop: 0.7 }, [...ELL].reverse(), 21.25],
  ['coved room', { kind: 'coved', drop: 0.4 }, rect(0, 0, 4, 5), 20],
  ['coved L', { kind: 'coved', drop: 0.4 }, ELL, 21.25],
  ['coved reversed L', { kind: 'coved', drop: 0.4 }, [...ELL].reverse(), 21.25],
  ['coved round room', { kind: 'coved', drop: 0.4 }, ROUND, 28.193],
  ['cove deeper than a narrow room', { kind: 'coved', drop: 1.5 }, HALL, 12],
]

test.each(CASES)(
  '%s covers the outline, on the curve, crown at the height',
  (_, vault, polygon, area) => {
    const node = ceilingOf(vault, polygon)
    const drop = node.vault!.drop!
    const faces = curve(underside(node))
    expect(planArea(faces)).toBeCloseTo(area, 2)
    let low = 0
    let high = -9
    for (const { p, n } of faces.flat()) {
      low = Math.min(low, p[1]!)
      high = Math.max(high, p[1]!)
      expect(p[1]!).toBeLessThanOrEqual(0)
      expect(Math.hypot(...n)).toBeCloseTo(1, 4)
      const exact = ceilingSurfaceHeightAt(node, p[0]!, p[2]!) - 2.6
      // Rounding a tenth of a millimetre in plan moves a near-vertical foot by some millimetres;
      // points between two stations sit on the facet, inside the curve.
      expect(p[1]! - exact).toBeLessThan(0.012)
      if (Math.min(...polygon.map(([x, z]) => Math.hypot(x - p[0]!, z - p[2]!))) > 1e-3)
        expect(p[1]! - exact).toBeGreaterThan(-0.02)
    }
    expect(high).toBeCloseTo(0, 5)
    expect(low).toBeCloseTo(-drop, 5)
  },
)

test.each(CASES)('%s is wound and shaded for a back-drawn underside', (_, vault, polygon) => {
  for (const face of triangles(underside(ceilingOf(vault, polygon)))) {
    const normal = cross(face)
    const size = Math.hypot(...normal)
    for (const { n } of face) {
      expect(n[1]!).toBeGreaterThanOrEqual(0)
      const lean = n.reduce((sum, value, i) => sum + value * normal[i]!, 0) / size
      // Smooth: every vertex normal stays near its facet.
      expect(lean).toBeGreaterThan(0.85)
    }
  }
})

test.each(CASES)('%s keeps the finish at its real size along the curve', (_, vault, polygon) => {
  let stretched = 0
  let total = 0
  for (const face of curve(underside(ceilingOf(vault, polygon)))) {
    const [a, b, c] = face as [Corner, Corner, Corner]
    const world = Math.hypot(...cross(face)) / 2
    const map =
      Math.abs(
        (b.uv[0]! - a.uv[0]!) * (c.uv[1]! - a.uv[1]!) -
          (c.uv[0]! - a.uv[0]!) * (b.uv[1]! - a.uv[1]!),
      ) / 2
    total += world
    if (Math.abs(map / world - 1) > 0.02) stretched += world
  }
  // Only the small fan about a salient corner of the L cannot unroll flat.
  expect(stretched / total).toBeLessThan(0.02)
})

test.each(CASES)('%s has no open edge below the crown', (_, vault, polygon) => {
  const key = ({ p }: Corner) => p.map((value) => Math.round(value * 2e3)).join()
  const edges = new Map<string, { uses: number; low: number }>()
  for (const face of triangles(underside(ceilingOf(vault, polygon))))
    face.forEach((corner, i) => {
      const next = face[(i + 1) % 3]!
      if (key(corner) === key(next)) return
      const id = [key(corner), key(next)].sort().join('|')
      const edge = edges.get(id) ?? { uses: 0, low: Math.min(corner.p[1]!, next.p[1]!) }
      edge.uses += 1
      edges.set(id, edge)
    })
  const open = [...edges.values()].filter(({ uses, low }) => uses !== 2 && low < -1e-3)
  // Skirt quads meet at the outline's own corners, so every edge under the crown is shared.
  expect(open).toEqual([])
})

test('the flat middle of a coved ceiling keeps the UVs of a flat one', () => {
  for (const { p, uv } of curve(
    underside(ceilingOf({ kind: 'coved', drop: 0.4 }, rect(0, 0, 4, 5))),
  ).flat())
    if (p[1] === 0) {
      expect(uv[0]).toBeCloseTo(p[0]!, 3)
      expect(uv[1]).toBeCloseTo(-p[2]!, 3)
    }
})

test('holes are cut through the curve and closed up to the crown', () => {
  const node = ceilingOf({ kind: 'barrel', drop: 0.7 }, HALL, { holes: [rect(0.2, 2, 0.6, 1)] })
  const geometry = underside(node)
  expect(planArea(curve(geometry))).toBeCloseTo(12 - 0.6, 3)
  const onHole = triangles(geometry).filter(
    (face) => isSkirt(face) && face.every(({ p }) => Math.abs(p[0]! - 0.2) < 1e-3),
  )
  expect(onHole.length).toBeGreaterThan(0)
})

test('ribs are one solid geometry under the vault, faced into the room', () => {
  const node = ceilingOf({
    kind: 'barrel',
    drop: 0.7,
    ribs: { spacing: 1.3, width: 0.14, depth: 0.1 },
  })
  const ribs = ceilingVaultMeshes(node, [])!.ribs()!
  const faces = triangles(ribs)
  const centres = new Set<string>()
  let volume = 0
  for (const face of faces) {
    const normal = cross(face)
    const size = Math.hypot(...normal)
    for (const { p, n } of face) {
      expect(p[0]!).toBeGreaterThanOrEqual(-1e-6)
      expect(p[0]!).toBeLessThanOrEqual(2 + 1e-6)
      expect(p[2]!).toBeGreaterThan(0)
      expect(p[2]!).toBeLessThan(6)
      expect(p[1]!).toBeLessThanOrEqual(1e-6)
      expect(p[1]!).toBeGreaterThanOrEqual(-0.7 - 1e-6)
      expect(n.reduce((sum, value, i) => sum + value * normal[i]!, 0) / size).toBeGreaterThan(0.85)
      centres.add((Math.round((p[2]! - 3) / 1.3) * 1.3).toFixed(1))
    }
    volume += size
  }
  expect(volume).toBeGreaterThan(0)
  expect([...centres].map(Number).sort((a, b) => a - b)).toEqual([-2.6, -1.3, 0, 1.3, 2.6])
  expect(ceilingVaultMeshes(ceilingOf({ kind: 'barrel' }), [])!.ribs()).toBeNull()
})

test('ribs stop at the walls of an L and at a hole', () => {
  const ribbed = { kind: 'barrel', drop: 0.7, axis: 'z', ribs: {} }
  const inside = (node: CeilingNode) =>
    triangles(ceilingVaultMeshes(node, node.holes)!.ribs()!)
      .flat()
      .map(({ p }) => p)
  for (const [x, , z] of inside(ceilingOf(ribbed, ELL)))
    expect(x! <= 2.5 + 1e-4 || z! <= 2.5 + 1e-4).toBe(true)
  const holed = ceilingOf(ribbed, rect(0, 0, 6, 5), { holes: [rect(1, 1, 4, 3)] })
  for (const [x, , z] of inside(holed))
    expect(x! > 1.0001 && x! < 4.9999 && z! > 1.0001 && z! < 3.9999).toBe(false)
})

const dependencies = (node: CeilingNode, extra: Ring[] = []) => ({
  node,
  deps: resolveCeilingGeometryDependencies(node, {}, extra),
  detail: 'high' as const,
  depsVersion: 't',
})

// Hashes taken from the builder as it was before vaults existed.
test.each([
  ['geometry-v1-cb1241a09ab96029', { polygon: rect(0, 0, 6, 6) }, []],
  [
    'geometry-v1-176c5cdddd4068ac',
    {
      polygon: [
        [0, 0],
        [6, 0],
        [6, 2],
        [2, 2],
        [2, 5],
        [0, 5],
      ] as Ring,
    },
    [],
  ],
  [
    'geometry-v1-6c7c3a6d4a7a98ba',
    { polygon: rect(0, 0, 6, 6), holes: [rect(1, 1, 1.5, 1.5)] },
    [rect(3.5, 3.5, 1, 1)],
  ],
  [
    'geometry-v1-0d99608a81740595',
    {
      polygon: rect(0, 0, 6, 6),
      regions: [{ id: 'a', polygon: rect(1, 1, 2, 2), finish: '#ff0000' }],
    },
    [],
  ],
] as [string, { polygon: Ring }, Ring[]][])(
  'a flat ceiling still builds %s',
  (hash, more, extra) => {
    for (const vault of [undefined, { kind: 'flat' }, { kind: 'flat', drop: 0.5, ribs: {} }])
      expect(
        buildPlainCeilingGeometry(dependencies(ceilingOf(vault, more.polygon, more), extra))
          .geometryHash,
      ).toBe(hash)
  },
)

test('the live system and the plain builder draw the same vault, parts and slots', () => {
  const node = ceilingOf({ kind: 'barrel', drop: 0.7, ribs: {} }, HALL, {
    regions: [{ id: 'a', polygon: rect(0, 1, 1, 2), finish: '#ff0000' }],
    slots: { ribs: 'library:wood-woodfine2' },
  })
  const finishes: unknown[] = []
  const material = new MeshBasicMaterial()
  const mesh = new Mesh(undefined, material)
  mesh.userData.ceilingOrnamentMaterial = (finish: string) => {
    finishes.push(finish)
    return material
  }
  const nodes = { [node.id]: node } as Record<string, AnyNode>
  updateCeilingGeometry(node, mesh, [], nodes)
  const child = (name: string) => mesh.children.find((entry) => entry.name === name) as Mesh
  const plain = buildPlainCeilingGeometry(dependencies(node))
  expect(plain.parts.map((part) => [part.partId, part.side])).toEqual([
    ['surface', 'back'],
    ['region:a', 'back'],
    ['ribs', 'front'],
  ])
  const live = [mesh, child(CEILING_REGION_MESH), child(CEILING_RIBS_MESH)]
  expect(live.map((part) => part.geometry.getAttribute('position').count)).toEqual(
    plain.parts.map((part) => part.positions.length / 3),
  )
  expect(plain.materialSlots.find((slot) => slot.slotId === 'ribs')).toMatchObject({
    materialRef: 'library:wood-woodfine2',
    defaultRef: CEILING_RIBS_SLOT_DEFAULT,
  })
  expect(child(CEILING_RIBS_MESH).userData.paintRole).toBe('ribs')
  expect(finishes).toEqual(['library:wood-woodfine2'])

  updateCeilingGeometry({ ...node, slots: {} }, mesh, [], nodes)
  expect(finishes.at(-1)).toBe(CEILING_RIBS_SLOT_DEFAULT)
  updateCeilingGeometry({ ...node, vault: undefined }, mesh, [], nodes)
  expect(child(CEILING_RIBS_MESH)).toBeUndefined()
  mesh.geometry.computeBoundingBox()
  expect(mesh.geometry.boundingBox!.min.y).toBeCloseTo(0)
})
