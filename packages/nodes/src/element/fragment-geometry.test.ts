import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  type AnyNode,
  type CutShape,
  ElementNode,
  ElementShapeSource,
  ElementTypeNode,
  SceneDocument,
} from '@pascal-app/core'
import { createElementTransformResolver } from '@pascal-app/core/element-transform'
import {
  createPlainGeometryRegistry,
  type JsonValue,
  type PlainGeometryResult,
  type PlainMeshPart,
  validateGeometryResult,
} from '@pascal-app/core/geometry'
import { shelfRecipe } from '@pascal-app/core/procedural-items'
import { createBuiltinGeometryBuilder, registerPlainGeometryBuilders } from '../geometry'
import { resolveRecipeDependencies } from '../shared/recipe-dependencies'
import arch from './__fixtures__/arch.json'
import { reportElementCapabilities } from './capabilities'
import { resolveElementCuts } from './cuts'
import { elementRenderDefinition } from './definition.render'
import { buildPlainElementGeometry } from './plain-geometry'
import { extrude, inside, type Point2, signedArea, validRing } from './planar'
import { ELEMENT_RECIPE_IDS } from './recipes'
import { decodeElementGeometry } from './serialized'
import { buildElementTemplate } from './template'

const shape = (name: string) => ({
  kind: 'recipe' as const,
  recipeId: `pascal:${name}`,
  version: 1,
})
function element(input: Record<string, unknown> = {}) {
  return ElementNode.parse({
    id: 'element_host',
    bimClass: 'slab',
    containedIn: null,
    parentId: null,
    shape: shape('extruded-slab'),
    ...input,
  })
}
function build(node: ElementNode, nodes: Record<string, AnyNode> = {}) {
  const result = buildPlainElementGeometry({
    node,
    deps: { nodes: { ...nodes, [node.id]: node } as unknown as Record<string, JsonValue> },
    detail: 'high',
    depsVersion: 'test',
  })
  validateGeometryResult(result)
  return result
}
const square: Point2[] = [
  [-0.5, -0.5],
  [0.5, -0.5],
  [0.5, 0.5],
  [-0.5, 0.5],
]
function host(plate = false) {
  return element({
    shape: shape(plate ? 'extruded-plate' : 'extruded-slab'),
    bimClass: plate ? 'plate' : 'slab',
    contracts: {
      hostsOpening: [
        {
          surfaceId: plate ? 'front' : 'top',
          frame: {
            origin: plate ? [0, 0, 0.2] : [0, 0.2, 0],
            uAxis: [1, 0, 0],
            normal: plate ? [0, 0, 1] : [0, 1, 0],
          },
          polygon: [
            [-3, -3],
            [3, -3],
            [3, 3],
            [-3, 3],
          ],
          thickness: 0.2,
          cutMode: 'analytic-2d',
        },
      ],
    },
  })
}
function opening(
  host: ElementNode,
  aperture: CutShape = { kind: 'polygon', ring: square },
  extra: Record<string, unknown> = {},
) {
  return element({
    id: 'element_opening',
    bimClass: 'opening-element',
    shape: { kind: 'none' },
    parentId: host.id,
    hostedBy: {
      hostId: host.id,
      surfaceId: host.contracts!.hostsOpening![0]!.surfaceId,
      cutMode: 'through',
    },
    aperture,
    ...extra,
  })
}
function triangles(part: PlainMeshPart) {
  const out: [number[], number[], number[]][] = []
  const count = part.indices?.length ?? part.positions.length / 3
  for (let i = 0; i < count; i += 3)
    out.push(
      [0, 1, 2].map((k) => {
        const index = part.indices?.[i + k] ?? i + k
        return Array.from(part.positions.slice(index * 3, index * 3 + 3))
      }) as [number[], number[], number[]],
    )
  return out
}
function watertight(part: PlainMeshPart) {
  const edges = new Map<string, { count: number; direction: number }>()
  let volume = 0
  for (const [a, b, c] of triangles(part)) {
    volume +=
      (a[0]! * (b[1]! * c[2]! - b[2]! * c[1]!) +
        a[1]! * (b[2]! * c[0]! - b[0]! * c[2]!) +
        a[2]! * (b[0]! * c[1]! - b[1]! * c[0]!)) /
      6
    const keys = [a, b, c].map((p) => p.join(','))
    for (let i = 0; i < 3; i++) {
      const a = keys[i]!,
        b = keys[(i + 1) % 3]!,
        key = [a, b].sort().join(':')
      const edge = edges.get(key) ?? { count: 0, direction: 0 }
      edge.count++
      edge.direction += a < b ? 1 : -1
      edges.set(key, edge)
    }
  }
  expect([...edges.values()].every((e) => e.count === 2 && e.direction === 0)).toBe(true)
  return volume
}
function verifyVoid(
  result: PlainGeometryResult,
  plate: boolean,
  aperture: Point2[],
  expectedArea: number,
) {
  const part = result.parts[0]!
  expect(watertight(part)).toBeCloseTo((36 - expectedArea) * 0.2, 5)
  let capArea = 0,
    reveals = 0
  for (const tri of triangles(part)) {
    const depthAxis = plate ? 2 : 1
    const chart = tri.map((p): Point2 => [p[0]!, p[plate ? 1 : 2]!])
    const area = Math.abs(signedArea(chart))
    if (tri.every((p) => Math.abs(p[depthAxis]! - 0.2) < 1e-6)) {
      capArea += area
      const center: Point2 = [
        chart.reduce((s, p) => s + p[0], 0) / 3,
        chart.reduce((s, p) => s + p[1], 0) / 3,
      ]
      expect(inside(center, aperture)).toBe(false)
      // No aperture vertex can be strictly inside a cap triangle either.
      expect(aperture.some((p) => inside(p.map(Math.fround) as Point2, chart))).toBe(false)
    } else if (area < 1e-8 && chart.some((p) => Math.abs(p[0]) < 1 && Math.abs(p[1]) < 1)) reveals++
  }
  expect(capArea).toBeCloseTo(36 - expectedArea, 5)
  expect(reveals).toBeGreaterThanOrEqual(aperture.length * 2)
}

test('all fragment recipe registry entries produce valid, distinct physical buffers', () => {
  const registry = createPlainGeometryRegistry()
  registerPlainGeometryBuilders(registry)
  const hashes = new Set<string>()
  for (const id of ELEMENT_RECIPE_IDS) {
    const result = registry.get(id)!({
      node: { type: id, params: {} } as never,
      detail: 'high',
      deps: {},
      depsVersion: 'test',
    })
    validateGeometryResult(result)
    expect(result.parts.length).toBeGreaterThan(0)
    hashes.add(result.geometryHash)
    const built = build(element({ shape: { kind: 'recipe', recipeId: id, version: 1 } }))
    expect(built.parts.length).toBe(result.parts.length)
  }
  expect(hashes.size).toBe(ELEMENT_RECIPE_IDS.length)
  expect(() => build(element({ shape: { ...shape('equipment-rack'), version: 2 } }))).toThrow(
    'Unsupported',
  )
})

test('pinned template uses its inline procedural payload and keeps material and placement out of hashes', () => {
  const node = element({
    shape: { kind: 'template', pin: { id: 'pascal:crah', v: 3 }, payload: shelfRecipe },
  })
  const base = build(node)
  expect(base.parts.length).toBeGreaterThan(0)
  expect(
    build({
      ...node,
      id: 'element_other',
      position: [12, 3, 4],
      slots: { [shelfRecipe.slots[0]!.id]: '#ff0000' },
    }).geometryHash,
  ).toBe(base.geometryHash)
  expect(() =>
    build(element({ shape: { kind: 'template', pin: { id: 'missing', v: 1 } } })),
  ).toThrow('inline payload')
})

for (const plate of [false, true]) {
  test(`${plate ? 'plate' : 'slab'} polygon aperture leaves no cap triangles in the opening and has a closed oriented shell`, () => {
    const h = host(plate),
      cut = opening(h)
    const result = build(h, { [cut.id]: cut })
    verifyVoid(result, plate, square, 1)
    const sibling = { ...h, id: 'element_sibling' as const }
    expect(build(sibling, { [cut.id]: cut }).geometryHash).toBe(build(sibling).geometryHash)
    expect(result.geometryHash).not.toBe(build(h).geometryHash)
  })
  test(`${plate ? 'plate' : 'slab'} circular cut is watertight`, () => {
    const h = host(plate),
      cut = opening(h, { kind: 'circle', center: [0, 0], radius: 0.5 })
    const ring = Array.from(
      { length: 64 },
      (_, i): Point2 => [0.5 * Math.cos((i * Math.PI) / 32), 0.5 * Math.sin((i * Math.PI) / 32)],
    )
    verifyVoid(build(h, { [cut.id]: cut }), plate, ring, Math.abs(signedArea(ring)))
  })
}

test('rotated hosted cuts only change the targeted repeated row; materials and sibling poses do not hash', () => {
  const h = host(true)
  h.placements = {
    generator: { kind: 'explicit' },
    rows: [
      { placementId: 'a', pose: [2, 0, 0, 0, 0.7, 0] },
      { placementId: 'b', pose: [10, 0, 0, 0, 0, 0] },
    ],
  }
  const c = opening(h, undefined, {
    position: [0.3, 0.4, 0],
    rotation: [0, 0, 0.35],
    hostedBy: { hostId: h.id, hostPlacementId: 'a', surfaceId: 'front', cutMode: 'through' },
  })
  const before = build(h),
    after = build(h, { [c.id]: c })
  const sibling = after.parts.find((p) => p.instanceKeys?.includes(`${h.id}#b`))!
  expect(sibling.geometryMetadata!.geometryHash).toBe(
    before.parts[0]!.geometryMetadata!.geometryHash,
  )
  const target = after.parts.find((p) => p.instanceKeys?.includes(`${h.id}#a`))!
  expect(target.geometryMetadata!.geometryHash).not.toBe(sibling.geometryMetadata!.geometryHash)
  expect(watertight(target)).toBeCloseTo(7, 5)
})

test('cut shape hashes are independent of the host placement pose', () => {
  const h = host(true)
  h.placements = {
    generator: { kind: 'explicit' },
    rows: [{ placementId: 'a', pose: [0, 0, 0, 0, 0, 0] }],
  }
  const c = opening(h, undefined, {
    position: [0.3, 0.4, 0],
    rotation: [0, 0, 0.35],
    hostedBy: { hostId: h.id, hostPlacementId: 'a', surfaceId: 'front', cutMode: 'through' },
  })
  const before = build(h, { [c.id]: c })
  h.placements.rows[0]!.pose = [100, 20, 30, 0.2, 0.7, 0.5]
  expect(build(h, { [c.id]: c }).parts.map((p) => p.geometryMetadata?.geometryHash)).toEqual(
    before.parts.map((p) => p.geometryMetadata?.geometryHash),
  )
})

test('invalid cuts fail instead of returning unchanged solid geometry', () => {
  const h = host(),
    valid = opening(h)
  const cases = [
    { ...valid, position: [4, 0, 0] },
    { ...valid, position: [2.5, 0, 0] },
    {
      ...valid,
      aperture: {
        kind: 'polygon',
        ring: [
          [0, 0],
          [0, 0],
          [1, 0],
        ],
      },
    },
    { ...valid, hostedBy: { ...valid.hostedBy, surfaceId: 'unknown' } },
    { ...valid, hostedBy: { ...valid.hostedBy, cutMode: 'pocket', depth: 0.1 } },
    { ...valid, hostedBy: { ...valid.hostedBy, taper: 0.1 } },
    { ...valid, rotation: [0.4, 0, 0] },
  ]
  for (const bad of cases) expect(() => build(h, { [valid.id]: bad as ElementNode })).toThrow()
  const badFrame = structuredClone(h)
  badFrame.contracts!.hostsOpening![0]!.frame.uAxis = [2, 0, 0]
  expect(() => build(badFrame, { [valid.id]: valid })).toThrow('orthonormal')
  const passiveSurface = structuredClone(h)
  passiveSurface.contracts!.hostsOpening![0]!.cutMode = 'none'
  expect(() => build(passiveSurface, { [valid.id]: valid })).toThrow('does not accept')
  const overlapping = {
    ...valid,
    id: 'element_second' as const,
    position: [0.25, 0, 0] as [number, number, number],
  }
  expect(() => build(h, { [valid.id]: valid, [overlapping.id]: overlapping })).toThrow(
    'Overlapping',
  )
  expect(
    build(h, { [valid.id]: { ...valid, hostedBy: { ...valid.hostedBy!, cutMode: 'none' } } })
      .geometryHash,
  ).toBe(build(h).geometryHash)
})

test('multiple holes in a concave host retain their area and closed shell', () => {
  const h = host(true)
  h.contracts!.hostsOpening![0]!.polygon = [
    [-3, -3],
    [3, -3],
    [3, 3],
    [1, 3],
    [1, 1],
    [-1, 1],
    [-1, 3],
    [-3, 3],
  ]
  const a = opening(h, undefined, { position: [-2, 0, 0] }),
    b = opening(h, undefined, { id: 'element_second', position: [2, 0, 0] })
  expect(watertight(build(h, { [a.id]: a, [b.id]: b }).parts[0]!)).toBeCloseTo((32 - 2) * 0.2, 5)
})

test('passive report includes recipes, scripts and meshes; inherited contracts activate only declared hosts', () => {
  const type = ElementTypeNode.parse({
    id: 'element-type_host',
    bimClass: 'slab',
    shape: shape('extruded-slab'),
    contracts: host().contracts,
  })
  const rack = element({ id: 'element_rack', shape: shape('equipment-rack') })
  const script = element({ id: 'element_arch', shape: arch })
  const mesh = element({
    id: 'element_mesh',
    shape: { kind: 'mesh', plainGeometry: arch.plainGeometry },
  })
  const slab = element({ id: 'element_slab', typeId: type.id })
  expect(
    reportElementCapabilities({
      [type.id]: type,
      [rack.id]: rack,
      [script.id]: script,
      [mesh.id]: mesh,
      [slab.id]: slab,
    }).map((r) => [r.nodeId, r.status]),
  ).toEqual([
    [rack.id, 'passive'],
    [script.id, 'passive'],
    [mesh.id, 'passive'],
    [slab.id, 'active'],
  ])
  expect(reportElementCapabilities({})).toEqual([])
  validateGeometryResult(build(mesh))
})

test('persisted decoder validates indices before typed array coercion and retains independent buffers', () => {
  const source = ElementShapeSource.parse(arch)
  if (source.kind !== 'script') throw new Error('Expected script fixture')
  const decoded = decodeElementGeometry(source.plainGeometry, 'high')
  const again = decodeElementGeometry(source.plainGeometry, 'high')
  decoded.parts[0]!.positions[0] = 999
  expect(again.parts[0]!.positions[0]).not.toBe(999)
  for (const index of [-1, 0.5, 2 ** 32]) {
    const bad = structuredClone(source.plainGeometry)
    bad.parts[0]!.indices = [0, 1, index]
    expect(() => decodeElementGeometry(bad, 'high')).toThrow('index')
  }
})

test('live element renderer receives hosted opening buffers just like headless export', () => {
  const h = host(true),
    cut = opening(h)
  const nodes = { [h.id]: h, [cut.id]: cut }
  const rendered = elementRenderDefinition.geometry!(h, {
    children: [cut],
    resolve: (id) => nodes[id] as never,
  })
  let triangles = 0
  rendered!.traverse((object) => {
    const geometry = (
      object as unknown as {
        geometry?: { index?: { count: number }; attributes: { position: { count: number } } }
      }
    ).geometry
    if (geometry) triangles += (geometry.index?.count ?? geometry.attributes.position.count) / 3
  })
  const plain = createBuiltinGeometryBuilder(nodes)(h)!
  expect(triangles).toBe(
    plain.parts.reduce((s, p) => s + (p.indices?.length ?? p.positions.length / 3) / 3, 0),
  )
  expect(triangles).toBeGreaterThan(12)
})

test('cold process reloads pinned arch buffers from the scene with compiler imports forbidden', async () => {
  const directory = await mkdtemp(join(tmpdir(), 's4-cold-'))
  try {
    const type = ElementTypeNode.parse({ id: 'element-type_arch', bimClass: 'member', shape: arch })
    const node = element({
      id: 'element_arch',
      typeId: type.id,
      shape: undefined,
      bimClass: 'member',
    })
    const doc = new SceneDocument()
    doc.transact({ origin: 'local' }, (tx) => {
      tx.createNode(type)
      tx.createNode(node)
    })
    const snapshot = doc.snapshot()
    await Bun.write(join(directory, 'scene.json'), JSON.stringify(snapshot))
    const root = resolve(import.meta.dir, '../../../../..')
    const entry = join(directory, 'cold.ts')
    await Bun.write(
      entry,
      `
      import { plugin } from 'bun';
      plugin({ name: 'no-compiler', setup(build) { build.onLoad({filter: /packages[\\/]geometry-script[\\/]/}, () => { throw new Error('Cold reload imported the script compiler') }) } });
      const { SceneDocument } = await import(${JSON.stringify(Bun.resolveSync('@pascal-app/core', import.meta.dir))});
      const { createBuiltinGeometryBuilder } = await import(${JSON.stringify(resolve(import.meta.dir, '../geometry.ts'))});
      const doc = new SceneDocument(); doc.load(await Bun.file(${JSON.stringify(join(directory, 'scene.json'))}).json());
      const result = createBuiltinGeometryBuilder(doc.view().nodes)(doc.get('element_arch'));
      if (!result?.parts.length) throw new Error('Missing arch geometry');
      console.log(JSON.stringify({hash:result.geometryHash,bounds:result.bounds,vertices:result.parts.reduce((n,p)=>n+p.positions.length,0)}));
    `,
    )
    const process = Bun.spawn([Bun.which('bun')!, entry], {
      cwd: root,
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [stdout, stderr, exit] = await Promise.all([
      new Response(process.stdout).text(),
      new Response(process.stderr).text(),
      process.exited,
    ])
    expect(exit, stderr).toBe(0)
    expect(stderr).not.toContain('Cold reload imported')
    const result = JSON.parse(stdout)
    const expected = build(node, { [type.id]: type })
    expect(result.hash).toBe(expected.geometryHash)
    expect(result.bounds).toEqual(expected.bounds)
    expect(result.vertices).toBeGreaterThan(500)
    expect(result.bounds[4]).toBeCloseTo(5.2, 5)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('extruded semicircular profile makes a closed half-column of the requested height', () => {
  const result = build(
    element({
      shape: shape('extruded-profile'),
      params: { profile: 'semicircle', radius: 0.6, height: 4 },
    }),
  )
  const volume = watertight(result.parts[0]!)
  expect(volume).toBeCloseTo(((0.5 * 64 * 0.6 ** 2 * Math.sin((2 * Math.PI) / 64)) / 2) * 4, 5)
  expect(result.bounds[4]).toBe(4)
  expect(result.bounds[3] - result.bounds[0]).toBeCloseTo(1.2, 5)
})

test('new geometry kernels contain no direct renderer, React, DOM, compiler or store dependency', async () => {
  for (const name of [
    'box',
    'planar',
    'recipes',
    'cuts',
    'serialized',
    'capabilities',
    'plain-geometry',
    'template',
  ]) {
    const source = await Bun.file(resolve(import.meta.dir, `${name}.ts`)).text()
    expect(source).not.toMatch(
      /from ['"](?:three(?:\/[^'"]*)?|react|@pascal-app\/(?:viewer|geometry-script))['"]|\b(?:document|window|useScene|useViewer|WebGLRenderer)\b/,
    )
  }
})

const rect = (x: number, y: number, w: number, h = w): Point2[] => [
  [x, y],
  [x + w, y],
  [x + w, y + h],
  [x, y + h],
]
function checkExtrusion(outer: Point2[], holes: Point2[][]) {
  const part = extrude({ ...host().contracts!.hostsOpening![0]!, polygon: outer }, holes)
  watertight(part)
  let area = 0
  for (const [a, b, c] of triangles(part)) {
    const ab = b.map((x, i) => x - a[i]!),
      ac = c.map((x, i) => x - a[i]!)
    expect(
      Math.hypot(
        ab[1]! * ac[2]! - ab[2]! * ac[1]!,
        ab[2]! * ac[0]! - ab[0]! * ac[2]!,
        ab[0]! * ac[1]! - ab[1]! * ac[0]!,
      ),
    ).toBeGreaterThan(0)
    if (![a, b, c].every((p) => Math.abs(p[1]! - 0.2) < 1e-7)) continue
    const tri = [a, b, c].map((p): Point2 => [p[0]!, p[2]!])
    area += Math.abs(signedArea(tri))
    const center: Point2 = [(a[0]! + b[0]! + c[0]!) / 3, (a[2]! + b[2]! + c[2]!) / 3]
    expect(inside(center, outer)).toBe(true)
    const orientation = (a: Point2, b: Point2, c: Point2) =>
      (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
    for (const ring of [outer, ...holes].map((r) => r.map((p) => p.map(Math.fround) as Point2)))
      for (let i = 0; i < 3; i++)
        for (let j = 0; j < ring.length; j++) {
          const a = tri[i]!,
            b = tri[(i + 1) % 3]!,
            c = ring[j]!,
            d = ring[(j + 1) % ring.length]!
          const tolerance =
            Number.EPSILON * 32 * Math.max(...[a, b, c, d].flat().map(Math.abs)) ** 2
          const ac = orientation(a, b, c),
            ad = orientation(a, b, d),
            ca = orientation(c, d, a),
            cb = orientation(c, d, b)
          expect(
            ((ac > tolerance && ad < -tolerance) || (ad > tolerance && ac < -tolerance)) &&
              ((ca > tolerance && cb < -tolerance) || (cb > tolerance && ca < -tolerance)),
          ).toBe(false)
        }
    for (const hole of holes) {
      expect(inside(center, hole)).toBe(false)
      expect(hole.some((p) => inside(p.map(Math.fround) as Point2, tri))).toBe(false)
    }
  }
  const expected =
    Math.abs(signedArea(outer)) - holes.reduce((sum, h) => sum + Math.abs(signedArea(h)), 0)
  expect(Math.abs(area - expected)).toBeLessThan(Math.max(1e-10, expected * 2e-6))
  const roundedArea = (ring: Point2[]) =>
    Math.abs(signedArea(ring.map((p) => p.map(Math.fround) as Point2)))
  expect(
    Math.abs(area - (roundedArea(outer) - holes.reduce((sum, h) => sum + roundedArea(h), 0))),
  ).toBeLessThan(Math.max(1e-15, expected * 1e-12))
  return part
}
test('review: tiny near-corner holes remain open and manifold', () => {
  checkExtrusion(rect(0, 0, 100), [rect(99.94, 99.94, 0.01), rect(99.941, 99.96, 0.01)])
})
test('review: collinear bridges and reflex corners preserve cap boundary edges', () => {
  checkExtrusion(
    [
      [0, 0],
      [4, 0],
      [4, 2],
      [2, 2],
      [2, 4],
      [0, 4],
    ],
    [rect(1, 1, 0.5, 1)],
  )
  checkExtrusion(
    [
      [0, 0],
      [5, 0],
      [5, 2],
      [2, 2],
      [2, 5],
      [0, 5],
    ],
    [rect(2.8, 1.2, 0.6, 0.5), rect(1.2, 2.8, 0.5, 0.6)],
  )
  checkExtrusion(
    [
      [0, 0],
      [10, 0],
      [10, 10],
      [7, 10],
      [7, 3],
      [3, 3],
      [3, 10],
      [0, 10],
    ],
    [rect(7.3, 3.3, 0.4)],
  )
})
test('review: nine grid apertures triangulate independent of order', () => {
  const holes = [-6, 0, 6].flatMap((x) => [-6, 0, 6].map((y) => rect(x - 1, y - 1, 2)))
  checkExtrusion(rect(-10, -10, 20), holes)
  checkExtrusion(rect(-10, -10, 20), holes.reverse())
})
test('review: tiny circles keep all boundary vertices and unsafe Float32 gaps fail', () => {
  const ring: Point2[] = Array.from({ length: 64 }, (_, i) => [
    0.0005 * Math.cos((i * Math.PI) / 32),
    0.0005 * Math.sin((i * Math.PI) / 32),
  ])
  expect(validRing(ring)).toHaveLength(64)
  checkExtrusion(rect(-0.01, -0.01, 0.02), [ring])
  expect(() =>
    extrude({ ...host().contracts!.hostsOpening![0]!, polygon: rect(0, 0, 1000) }, [
      rect(999 - 1e-6, 5, 1),
    ]),
  ).toThrow('Cut outside surface or overlapping its edge')
  const circle = ring.map(([x, y]): Point2 => [x * 1000 + 1.5 - 1e-8, y * 1000 + 1])
  expect(() =>
    extrude({ ...host().contracts!.hostsOpening![0]!, polygon: rect(0, 0, 2) }, [circle]),
  ).toThrow('Cut outside surface or overlapping its edge')
})
test('review: surface convention affects hashes and rejects unsupported horizontal u axes consistently', () => {
  const a = host(),
    b = structuredClone(a)
  a.contracts!.hostsOpening![0]!.polygon = [
    [0, 0],
    [3, 0],
    [3, 1],
    [1, 1],
    [1, 3],
    [0, 3],
  ]
  b.contracts = structuredClone(a.contracts)
  b.contracts!.hostsOpening![0]!.surfaceId = 'deck'
  expect(build(a).geometryHash).not.toBe(build(b).geometryHash)
  expect(build(a).parts[0]!.geometryMetadata?.geometryHash).not.toBe(
    build(b).parts[0]!.geometryMetadata?.geometryHash,
  )
  a.contracts!.hostsOpening![0]!.frame.uAxis = [0, 0, 1]
  const child = opening(a)
  expect(() => build(a)).toThrow(/uAxis/)
  expect(() => resolveElementCuts(a, { [child.id]: child })).toThrow(/uAxis/)
  expect(() =>
    createElementTransformResolver({
      get: (id) => (id === a.id ? a : child),
      query: () => [],
    }).resolve({ nodeId: child.id }),
  ).toThrow(/uAxis/)
})
test('review: optional and overridden cut contracts use the same resolver inputs; missing types fail', () => {
  const a = host(),
    child = opening(a)
  expect(resolveElementCuts(a, { [child.id]: child })).toHaveLength(1)
  const contracts = structuredClone(a.contracts)!
  contracts.hostsOpening![0]!.surfaceId = 'override'
  child.hostedBy!.surfaceId = 'override'
  expect(resolveElementCuts(a, { [child.id]: child }, contracts)).toHaveLength(1)
  child.typeId = 'element-type_missing'
  expect(() => resolveElementCuts(a, { [child.id]: child }, contracts)).toThrow(
    /Missing element type/,
  )
})
test('review: stored geometry strictly validates arrays and owns bounds and whitelisted fields', () => {
  const source = structuredClone(arch.plainGeometry)
  const decoded = decodeElementGeometry(source as never, 'high')
  const before = source.bounds[0]
  decoded.bounds[0] = -999
  expect(source.bounds[0]).toBe(before)
  for (const values of [
    [null, false, '0'],
    [NaN, 0, 0],
    [Infinity, 0, 0],
  ]) {
    const bad = structuredClone(source)
    bad.parts[0]!.positions.splice(0, 3, ...(values as number[]))
    expect(() => decodeElementGeometry(bad as never, 'high')).toThrow()
  }
  const sparse = [0, 1, 2]
  delete sparse[1]
  for (const indices of [[], sparse]) {
    const bad = structuredClone(source)
    bad.parts[0]!.indices = indices as number[]
    expect(() => decodeElementGeometry(bad as never, 'high')).toThrow()
  }
  const badBounds = structuredClone(source)
  badBounds.bounds = [-1e9, -1e9, -1e9, 1e9, 1e9, 1e9]
  expect(decodeElementGeometry(badBounds as never, 'high').bounds).toEqual(source.bounds)
  const extra = source.parts[0]! as unknown as { metadata: { tag: string } }
  extra.metadata = { tag: 'original' }
  expect(decodeElementGeometry(source as never, 'high').parts[0]!.metadata).toBeUndefined()
})
test('review: template verifies hash pins and ignores unrelated BIM parameters', () => {
  expect(() =>
    buildElementTemplate(
      { kind: 'template', pin: { hash: `sha256:${'0'.repeat(64)}` }, payload: shelfRecipe },
      {},
      'high',
    ),
  ).toThrow(/hash/)
  expect(() =>
    buildElementTemplate(
      { kind: 'template', pin: { id: 'shelf', v: 1 }, payload: shelfRecipe },
      { unitTag: 'CRAH-01' },
      'high',
    ),
  ).not.toThrow()
})
test('review: result hash includes instance multiplicity and placement', () => {
  const a = element({
    placements: {
      generator: { kind: 'explicit' },
      rows: [
        { placementId: 'a', pose: [0, 0, 0, 0, 0, 0] },
        { placementId: 'b', pose: [3, 0, 0, 0, 0, 0] },
      ],
    },
  })
  const b = structuredClone(a)
  b.placements!.rows.pop()
  expect(build(a).geometryHash).not.toBe(build(b).geometryHash)
  b.placements!.rows[0]!.pose = [2, 0, 0, 0, 0, 0]
  const c = structuredClone(b)
  c.placements!.rows[0]!.pose = [4, 0, 0, 0, 0, 0]
  expect(build(b).geometryHash).not.toBe(build(c).geometryHash)
})
test('review: shared dependency slice collects hosted opening types', () => {
  const a = host(),
    child = opening(a)
  const nodes = { [a.id]: a, [child.id]: child }
  const deps = resolveRecipeDependencies(a, {
    children: [],
    hosted: () => [child],
    resolve: (id) => nodes[id] as never,
  })
  expect(deps.nodes?.[child.id]).toEqual(child)
})
test('review: element runtime graph contains no React, Zustand or stores', async () => {
  const files = new Set<string>()
  const result = await Bun.build({
    entrypoints: [resolve(import.meta.dir, 'plain-geometry.ts')],
    target: 'browser',
    plugins: [
      {
        name: 'element-boundary',
        setup(build) {
          build.onLoad({ filter: /\.[cm]?[jt]sx?$/ }, (args) => {
            files.add(args.path)
          })
        },
      },
    ],
  })
  expect(result.success).toBe(true)
  expect(
    [...files].filter((path) => /node_modules\/(react|zustand)|\/store\/|\/use-scene\./.test(path)),
  ).toEqual([])
})

test('review: deterministic concave-host fuzz with 1–9 apertures is closed, empty in holes and order independent', () => {
  const hosts: Point2[][] = [
    [
      [0, 0],
      [10, 0],
      [10, 4],
      [4, 4],
      [4, 10],
      [0, 10],
    ],
    [
      [0, 0],
      [10, 0],
      [10, 10],
      [7, 10],
      [7, 3],
      [3, 3],
      [3, 10],
      [0, 10],
    ],
    [
      [3, 0],
      [7, 0],
      [7, 3],
      [10, 3],
      [10, 7],
      [7, 7],
      [7, 10],
      [3, 10],
      [3, 7],
      [0, 7],
      [0, 3],
      [3, 3],
    ],
    [
      [0, 0],
      [10, 0],
      [10, 10],
      [8, 10],
      [8, 4],
      [7, 4],
      [7, 10],
      [5, 10],
      [5, 6],
      [3, 6],
      [3, 10],
      [0, 10],
    ],
  ]
  let seed = 0x51ce4
  const random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed / 2 ** 32
  }
  for (const outer of hosts)
    for (let count = 1; count <= 9; count++)
      for (let run = 0; run < 8; run++) {
        const candidates: Point2[][] = []
        for (let x = run % 3 === 0 ? 0.0001 : 0.5; x < 10; x++)
          for (let y = run % 3 === 0 ? 0.0001 : 0.5; y < 10; y++) {
            const ring = rect(x + (run % 2 ? random() * 0.05 : 0), y, 0.25)
            if (ring.every((p) => inside(p, outer))) candidates.push(ring)
          }
        for (let i = candidates.length - 1; i > 0; i--) {
          const j = Math.floor(random() * (i + 1))
          ;[candidates[i], candidates[j]] = [candidates[j]!, candidates[i]!]
        }
        const holes = candidates.slice(0, count)
        const forward = checkExtrusion(outer, holes)
        const reverse = checkExtrusion(outer, [...holes].reverse())
        expect(forward.positions).toEqual(reverse.positions)
      }
  // Float32-safe near-edge gaps over three scales; no absolute area threshold.
  for (const scale of [0.001, 1, 1000]) {
    const outer = rect(0, 0, 10 * scale)
    checkExtrusion(outer, [
      rect(0.0001 * scale, 2 * scale, 0.5 * scale),
      rect(9.4999 * scale, 4 * scale, 0.5 * scale),
    ])
  }
})

test.each(['positions', 'normals', 'uvs', 'localMatrix', 'indices'] as const)(
  'review: %s rejects sparse and nonnumeric persisted arrays',
  (field) => {
    for (const value of [null, false, '0', NaN, Infinity, undefined]) {
      const stored = structuredClone(arch.plainGeometry)
      const array = stored.parts[0]![field] as unknown[]
      if (!array) continue
      array[0] = value
      expect(() => decodeElementGeometry(stored as never, 'high')).toThrow()
      delete array[0]
      expect(() => decodeElementGeometry(stored as never, 'high')).toThrow()
    }
  },
)
test('review: different persisted buffers cannot alias through the same stored hash', () => {
  const small = structuredClone(arch.plainGeometry),
    large = structuredClone(small)
  large.parts[0]!.positions = large.parts[0]!.positions.map((x) => x * 3)
  const type = ElementTypeNode.parse({
    id: 'element-type_mesh_pair',
    bimClass: 'assembly',
    shape: { kind: 'none' },
    parts: [
      {
        partId: 'small',
        bimClass: 'building-element-proxy',
        namePattern: 'Small',
        localPosition: [0, 0, 0],
        localRotation: [0, 0, 0],
        shape: { kind: 'mesh', plainGeometry: small },
      },
      {
        partId: 'large',
        bimClass: 'building-element-proxy',
        namePattern: 'Large',
        localPosition: [0, 0, 0],
        localRotation: [0, 0, 0],
        shape: { kind: 'mesh', plainGeometry: large },
      },
    ],
  })
  const result = build(element({ typeId: type.id, shape: undefined }), { [type.id]: type })
  expect(result.parts).toHaveLength(2)
  expect(result.bounds[3]).toBeCloseTo(6.6, 5)
})
test('review: template JCS pin is verified before evaluation, including payload mutation', async () => {
  const { createHash } = await import('node:crypto')
  const canonical = (v: unknown): string =>
    Array.isArray(v)
      ? `[${v.map(canonical).join(',')}]`
      : v && typeof v === 'object'
        ? `{${Object.keys(v)
            .sort()
            .map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`)
            .join(',')}}`
        : JSON.stringify(v)
  const payload = structuredClone(shelfRecipe)
  const hash = `sha256:${createHash('sha256').update(canonical(payload)).digest('hex')}`
  expect(() =>
    buildElementTemplate(
      { kind: 'template', pin: { hash }, payload },
      { tag: 'CRAH', enabled: true },
      'high',
    ),
  ).not.toThrow()
  payload.name += ' drift'
  expect(() =>
    buildElementTemplate({ kind: 'template', pin: { hash }, payload }, {}, 'high'),
  ).toThrow(/hash/)
})

test('review: a center aperture surrounded by four diagonal holes is valid in either order', () => {
  const holes = [rect(-1, -1, 2), rect(-6, -6, 4), rect(2, -6, 4), rect(-6, 2, 4), rect(2, 2, 4)]
  checkExtrusion(rect(-10, -10, 20), holes)
  checkExtrusion(rect(-10, -10, 20), [...holes].reverse())
})
test('review: missing opening types fail instead of cutting a default aperture', () => {
  const h = host(),
    child = opening(h, undefined, { typeId: 'element-type_missing' })
  expect(() => build(h, { [child.id]: child })).toThrow(/Missing element type/)
})
test('review: templates ignore BIM fields but validate consumed parameters', () => {
  const shape = { kind: 'template' as const, pin: { id: 'shelf', v: 1 }, payload: shelfRecipe }
  expect(() => buildElementTemplate(shape, { tag: 'CRAH', enabled: true }, 'high')).not.toThrow()
  expect(() => buildElementTemplate(shape, { width: 'wide' }, 'high')).toThrow(/numeric/)
})
test('review: frame sits behind the hosting plane, rack back clears posts, declared sections ignore unused dimensions', () => {
  const frame = build(element({ shape: shape('framed-opening'), params: { depth: 0.2 } }))
  expect(frame.bounds[2]).toBeCloseTo(-0.2, 6)
  expect(frame.bounds[5]).toBe(0)
  const rack = build(element({ shape: shape('equipment-rack') }))
  const back = rack.parts.find((p) => p.positions[0] && Math.abs(p.bounds[3] - 0.26) < 1e-6)
  expect(back).toBeDefined()
  const h = host()
  h.shape = shape('extruded-profile')
  h.params = { width: -1, depth: -2, height: -3 }
  expect(() => build(h)).not.toThrow()
})

test('review: result layout hash ignores material bucket splits but tracks cut assignments', () => {
  const h = host()
  h.placements = {
    generator: { kind: 'explicit' },
    rows: [
      { placementId: 'a', pose: [0, 0, 0, 0, 0, 0] },
      { placementId: 'b', pose: [10, 0, 0, 0, 0, 0] },
      { placementId: 'c', pose: [20, 0, 0, 0, 0, 0] },
    ],
  }
  const before = build(h)
  h.placements.rows[0]!.slotOverrides = { body: 'library:oak' }
  expect(build(h).geometryHash).toBe(before.geometryHash)
  const a = opening(h, undefined, {
    id: 'element_cut_a',
    hostedBy: { hostId: h.id, hostPlacementId: 'a', surfaceId: 'top', cutMode: 'through' },
  })
  const b = opening(h, undefined, {
    id: 'element_cut_b',
    hostedBy: { hostId: h.id, hostPlacementId: 'b', surfaceId: 'top', cutMode: 'through' },
  })
  expect(build(h, { [a.id]: a }).geometryHash).not.toBe(
    build(h, { [a.id]: a, [b.id]: b }).geometryHash,
  )
})
