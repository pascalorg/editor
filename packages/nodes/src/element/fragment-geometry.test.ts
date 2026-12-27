import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import type { ElementLike } from '@pascal-app/core'
import {
  type AnyNode,
  AnyNode as AnyNodeSchema,
  type BimClass,
  type CutShape,
  ElementTypeNode,
  elementTypeFor,
  SceneDocument,
} from '@pascal-app/core'
import {
  createPlainGeometryRegistry,
  type JsonValue,
  type PlainMeshPart,
  validateGeometryResult,
} from '@pascal-app/core/geometry'
import { shelfRecipe } from '@pascal-app/core/procedural-items'
import { registerPlainGeometryBuilders } from '../geometry'
import { ARCH_SHAPE as arch } from './fragments/__fixtures__/arch'
import { buildPlainElementGeometry } from './plain-geometry'
import { extrude, inside, type Point2, signedArea } from './planar'
import { ELEMENT_RECIPE_IDS } from './recipes'
import { decodeElementGeometry } from './serialized'
import { buildElementTemplate } from './template'

const shape = (name: string) => ({
  kind: 'recipe' as const,
  recipeId: `pascal:${name}`,
  version: 1,
})
const pts = (...xy: number[]) =>
  Array.from({ length: xy.length / 2 }, (_, i): Point2 => [xy[2 * i]!, xy[2 * i + 1]!])
const rect = (x: number, y: number, w: number, h = w) => pts(x, y, x + w, y, x + w, y + h, x, y + h)
const circle = (r: number, cx = 0, cy = 0) =>
  Array.from(
    { length: 64 },
    (_, i): Point2 => [
      cx + r * Math.cos((i * Math.PI) / 32),
      cy + r * Math.sin((i * Math.PI) / 32),
    ],
  )
const square = rect(-0.5, -0.5, 1)
const rows = (...xs: number[]) => ({
  generator: { kind: 'explicit' as const },
  rows: xs.map((x, i) => ({
    placementId: 'abc'[i]!,
    pose: [x, 0, 0, 0, 0, 0] as [number, number, number, number, number, number],
  })),
})

function element(input: Record<string, unknown> = {}) {
  const { bimClass = 'slab', ...fields } = input
  const type = elementTypeFor(bimClass as BimClass)
  return AnyNodeSchema.parse({
    id: 'element_host',
    ...(type === bimClass ? { type } : { type, bimClass }),
    containedIn: null,
    parentId: null,
    shapeSource: shape('extruded-slab'),
    ...fields,
  }) as ElementLike
}
function build(node: ElementLike, nodes: Record<string, AnyNode> = {}) {
  const result = buildPlainElementGeometry({
    node,
    deps: { nodes: { ...nodes, [node.id]: node } as unknown as Record<string, JsonValue> },
    detail: 'high',
    depsVersion: 'test',
  })
  validateGeometryResult(result)
  return result
}
function host(plate = false) {
  const n = plate ? [0, 0, 1] : [0, 1, 0]
  return element({
    shapeSource: shape(plate ? 'extruded-plate' : 'extruded-slab'),
    bimClass: plate ? 'plate' : 'slab',
    contracts: {
      hostsOpening: [
        {
          surfaceId: plate ? 'front' : 'top',
          frame: { origin: n.map((v) => v * 0.2), uAxis: [1, 0, 0], normal: n },
          polygon: rect(-3, -3, 6),
          thickness: 0.2,
          cutMode: 'analytic-2d',
        },
      ],
    },
  })
}
function opening(
  host: ElementLike,
  aperture: CutShape = { kind: 'polygon', ring: square },
  extra: Record<string, unknown> = {},
) {
  return element({
    id: 'element_opening',
    bimClass: 'opening-element',
    shapeSource: { kind: 'none' },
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
  const out: number[][][] = []
  const count = part.indices?.length ?? part.positions.length / 3
  for (let i = 0; i < count; i += 3)
    out.push(
      [0, 1, 2].map((k) => {
        const index = part.indices?.[i + k] ?? i + k
        return Array.from(part.positions.slice(index * 3, index * 3 + 3))
      }),
    )
  return out
}
/** Asserts every edge is shared by exactly two oppositely wound triangles; returns the volume. */
function watertight(part: PlainMeshPart) {
  const edges = new Map<string, number>()
  let volume = 0
  for (const [a, b, c] of triangles(part)) {
    volume +=
      (a![0]! * (b![1]! * c![2]! - b![2]! * c![1]!) +
        a![1]! * (b![2]! * c![0]! - b![0]! * c![2]!) +
        a![2]! * (b![0]! * c![1]! - b![1]! * c![0]!)) /
      6
    const keys = [a!, b!, c!].map((p) => p.join(','))
    for (let i = 0; i < 3; i++) {
      const from = keys[i]!,
        to = keys[(i + 1) % 3]!
      const key = [from, to].sort().join(':')
      edges.set(key, (edges.get(key) ?? 0) + (from < to ? 1 : 1000))
    }
  }
  expect([...edges.values()].every((value) => value === 1001)).toBe(true)
  return volume
}
/** Closed shell whose top cap (at `capAt` along `depthAxis`) covers exactly outer minus holes. */
function checkCap(part: PlainMeshPart, outer: Point2[], holes: Point2[][], depthAxis = 1) {
  watertight(part)
  let area = 0
  for (const tri of triangles(part)) {
    if (!tri.every((p) => Math.abs(p[depthAxis]! - 0.2) < 1e-7)) continue
    const chart = tri.map((p): Point2 => [p[0]!, p[depthAxis === 1 ? 2 : 1]!])
    area += Math.abs(signedArea(chart))
    const center: Point2 = [
      (chart[0]![0] + chart[1]![0] + chart[2]![0]) / 3,
      (chart[0]![1] + chart[1]![1] + chart[2]![1]) / 3,
    ]
    expect(inside(center, outer)).toBe(true)
    for (const hole of holes) {
      expect(inside(center, hole)).toBe(false)
      expect(hole.some((p) => inside(p.map(Math.fround) as Point2, chart))).toBe(false)
    }
  }
  const expected =
    Math.abs(signedArea(outer)) - holes.reduce((sum, h) => sum + Math.abs(signedArea(h)), 0)
  expect(Math.abs(area - expected)).toBeLessThan(Math.max(1e-10, expected * 2e-6))
  return part
}
const extrudeCap = (outer: Point2[], holes: Point2[][]) =>
  checkCap(extrude({ ...host().contracts!.hostsOpening![0]!, polygon: outer }, holes), outer, holes)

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
    const built = build(element({ shapeSource: { kind: 'recipe', recipeId: id, version: 1 } }))
    expect(built.parts.length).toBe(result.parts.length)
  }
  expect(hashes.size).toBe(ELEMENT_RECIPE_IDS.length)
  expect(() => build(element({ shapeSource: { ...shape('equipment-rack'), version: 2 } }))).toThrow(
    'Unsupported',
  )
})

test.each([
  ['slab polygon', false, { kind: 'polygon', ring: square }, square],
  ['plate polygon', true, { kind: 'polygon', ring: square }, square],
  ['slab circle', false, { kind: 'circle', center: [0, 0], radius: 0.5 }, circle(0.5)],
  ['plate circle', true, { kind: 'circle', center: [0, 0], radius: 0.5 }, circle(0.5)],
] as const)('%s aperture leaves an open, closed oriented shell', (_, plate, aperture, ring) => {
  const h = host(plate),
    cut = opening(h, aperture as CutShape)
  const result = build(h, { [cut.id]: cut })
  checkCap(result.parts[0]!, rect(-3, -3, 6), [ring], plate ? 2 : 1)
  expect(watertight(result.parts[0]!)).toBeCloseTo((36 - Math.abs(signedArea(ring))) * 0.2, 5)
  expect(result.geometryHash).not.toBe(build(h).geometryHash)
  // A sibling with the same type is not cut by another host's opening.
  const sibling = { ...h, id: 'element_sibling' as const }
  expect(build(sibling, { [cut.id]: cut }).geometryHash).toBe(build(sibling).geometryHash)
})

test('rotated hosted cuts only change the targeted repeated row', () => {
  const h = host(true)
  h.placements = rows(2, 10)
  h.placements.rows[0]!.pose = [2, 0, 0, 0, 0.7, 0]
  const c = opening(h, undefined, {
    position: [0.3, 0.4, 0],
    rotation: [0, 0, 0.35],
    hostedBy: { hostId: h.id, hostPlacementId: 'a', surfaceId: 'front', cutMode: 'through' },
  })
  const before = build(h),
    after = build(h, { [c.id]: c })
  const hashOf = (key: string) =>
    after.parts.find((p) => p.instanceKeys?.includes(`${h.id}#${key}`))!.geometryMetadata!
      .geometryHash
  expect(hashOf('b')).toBe(before.parts[0]!.geometryMetadata!.geometryHash)
  expect(hashOf('a')).not.toBe(hashOf('b'))
  const target = after.parts.find((p) => p.instanceKeys?.includes(`${h.id}#a`))!
  expect(watertight(target)).toBeCloseTo(7, 5)
})

test('result hash tracks multiplicity, placement and cut assignment but not slot overrides', () => {
  const a = element({ placements: rows(0, 3) })
  const one = element({ placements: rows(2) })
  expect(build(a).geometryHash).not.toBe(build(one).geometryHash)
  expect(build(one).geometryHash).not.toBe(build(element({ placements: rows(4) })).geometryHash)

  const h = host()
  h.placements = rows(0, 10, 20)
  const plain = build(h).geometryHash
  h.placements.rows[0]!.slotOverrides = { body: 'library:oak' }
  expect(build(h).geometryHash).toBe(plain)
  const cutOn = (placement: string) =>
    opening(h, undefined, {
      id: `element_cut_${placement}`,
      hostedBy: { hostId: h.id, hostPlacementId: placement, surfaceId: 'top', cutMode: 'through' },
    })
  const [ca, cb] = [cutOn('a'), cutOn('b')]
  expect(build(h, { [ca.id]: ca }).geometryHash).not.toBe(
    build(h, { [ca.id]: ca, [cb.id]: cb }).geometryHash,
  )
})

test('invalid cuts fail instead of returning unchanged solid geometry', () => {
  const h = host(),
    valid = opening(h)
  const cases = [
    { ...valid, position: [4, 0, 0] },
    { ...valid, position: [2.5, 0, 0] },
    { ...valid, aperture: { kind: 'polygon', ring: pts(0, 0, 0, 0, 1, 0) } },
    { ...valid, hostedBy: { ...valid.hostedBy, surfaceId: 'unknown' } },
    { ...valid, hostedBy: { ...valid.hostedBy, cutMode: 'pocket', depth: 0.1 } },
    { ...valid, hostedBy: { ...valid.hostedBy, taper: 0.1 } },
    { ...valid, rotation: [0.4, 0, 0] },
    { ...valid, typeId: 'element-type_missing' },
  ]
  for (const bad of cases) expect(() => build(h, { [valid.id]: bad as ElementLike })).toThrow()
  const badFrame = structuredClone(h)
  badFrame.contracts!.hostsOpening![0]!.frame.uAxis = [2, 0, 0]
  expect(() => build(badFrame, { [valid.id]: valid })).toThrow('orthonormal')
  const passive = structuredClone(h)
  passive.contracts!.hostsOpening![0]!.cutMode = 'none'
  expect(() => build(passive, { [valid.id]: valid })).toThrow('does not accept')
  const second = { ...valid, id: 'element_second' as const, position: [0.25, 0, 0] }
  expect(() => build(h, { [valid.id]: valid, [second.id]: second as ElementLike })).toThrow(
    'Overlapping',
  )
  const none = { ...valid, hostedBy: { ...valid.hostedBy!, cutMode: 'none' as const } }
  expect(build(h, { [valid.id]: none }).geometryHash).toBe(build(h).geometryHash)
})

const notch = pts(0, 0, 10, 0, 10, 10, 7, 10, 7, 3, 3, 3, 3, 10, 0, 10)
const reflex = (n: number) => pts(0, 0, n, 0, n, 2, 2, 2, 2, n, 0, n)
const grid = [-6, 0, 6].flatMap((x) => [-6, 0, 6].map((y) => rect(x - 1, y - 1, 2)))
const diagonals = [-6, 2].flatMap((x) => [-6, 2].map((y) => rect(x, y, 4)))
const gaps = (s: number) => [rect(0.0001 * s, 2 * s, 0.5 * s), rect(9.4999 * s, 4 * s, 0.5 * s)]
const extrusions: Record<string, [Point2[], Point2[][]]> = {
  'tiny near-corner holes': [
    rect(0, 0, 100),
    [rect(99.94, 99.94, 0.01), rect(99.941, 99.96, 0.01)],
  ],
  'collinear bridge at a reflex corner': [reflex(4), [rect(1, 1, 0.5, 1)]],
  'holes beside a reflex corner': [reflex(5), [rect(2.8, 1.2, 0.6, 0.5), rect(1.2, 2.8, 0.5, 0.6)]],
  'hole inside a U notch': [notch, [rect(7.3, 3.3, 0.4)]],
  'nine grid apertures': [rect(-10, -10, 20), grid],
  'center hole among diagonals': [rect(-10, -10, 20), [rect(-1, -1, 2), ...diagonals]],
  'tiny circle': [rect(-0.01, -0.01, 0.02), [circle(0.0005)]],
  'Float32-safe gaps at 0.001x': [rect(0, 0, 0.01), gaps(0.001)],
  'Float32-safe gaps at 1000x': [rect(0, 0, 10000), gaps(1000)],
}
test.each(Object.entries(extrusions))('%s: closed cap independent of hole order', (_, [o, h]) => {
  expect(extrudeCap(o, [...h].reverse()).positions).toEqual(extrudeCap(o, h).positions)
})

test('templates verify their JCS pin, and validate only consumed params', () => {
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
  const pinned = { kind: 'template' as const, pin: { hash }, payload }
  expect(() => buildElementTemplate(pinned, { tag: 'CRAH', enabled: true }, 'high')).not.toThrow()
  expect(() => buildElementTemplate(pinned, { width: 'wide' }, 'high')).toThrow(/numeric/)
  payload.name += ' drift'
  expect(() => buildElementTemplate(pinned, {}, 'high')).toThrow(/hash/)
})

test('persisted geometry decodes into owned, validated buffers', () => {
  const source = structuredClone(arch.plainGeometry)
  const decoded = decodeElementGeometry(source as never, 'high')
  decoded.parts[0]!.positions[0] = 999
  decoded.bounds[0] = -999
  expect(decodeElementGeometry(source as never, 'high').parts[0]!.positions[0]).not.toBe(999)
  expect(source.bounds[0]).not.toBe(-999)
  const bad = (mutate: (stored: typeof source) => void) => {
    const stored = structuredClone(source)
    mutate(stored)
    return () => decodeElementGeometry(stored as never, 'high')
  }
  for (const field of ['positions', 'normals', 'uvs', 'localMatrix', 'indices'] as const)
    for (const value of [null, false, '0', NaN, Infinity, undefined]) {
      if (!source.parts[0]![field]) continue
      expect(bad((s) => ((s.parts[0]![field] as unknown[])[0] = value))).toThrow()
      expect(bad((s) => delete (s.parts[0]![field] as unknown[])[0])).toThrow()
    }
  for (const indices of [[], [0, 1, -1], [0, 1, 0.5], [0, 1, 2 ** 32]])
    expect(bad((s) => (s.parts[0]!.indices = indices))).toThrow()
  const wide = structuredClone(source)
  wide.bounds = [-1e9, -1e9, -1e9, 1e9, 1e9, 1e9]
  expect(decodeElementGeometry(wide as never, 'high').bounds).toEqual(source.bounds)
  ;(source.parts[0] as unknown as { metadata: object }).metadata = { tag: 'original' }
  expect(decodeElementGeometry(source as never, 'high').parts[0]!.metadata).toBeUndefined()
})

test('a cold process rebuilds pinned arch buffers from the scene without the script compiler', () => {
  const type = ElementTypeNode.parse({
    id: 'element-type_arch',
    bimClass: 'member',
    shapeSource: arch,
  })
  const node = element({
    id: 'element_arch',
    typeId: type.id,
    shapeSource: undefined,
    bimClass: 'member',
  })
  const doc = new SceneDocument()
  doc.transact({ origin: 'local' }, (tx) => {
    tx.createNode(type)
    tx.createNode(node)
  })
  const script = `
    import { plugin } from 'bun';
    plugin({ name: 'no-compiler', setup(build) { build.onLoad({ filter: /packages[\\/]geometry-script[\\/]/ }, () => { throw new Error('compiler imported') }) } });
    const { SceneDocument } = await import('@pascal-app/core');
    const { createBuiltinGeometryBuilder } = await import(${JSON.stringify(resolve(import.meta.dir, '../geometry.ts'))});
    const doc = new SceneDocument(); doc.load(${JSON.stringify(doc.snapshot())});
    const result = createBuiltinGeometryBuilder(doc.view().nodes)(doc.get('element_arch'));
    console.log(JSON.stringify({ hash: result.geometryHash, bounds: result.bounds }));`
  const child = Bun.spawnSync([process.execPath, '-e', script], { cwd: import.meta.dir })
  expect(child.exitCode, child.stderr.toString()).toBe(0)
  const expected = build(node, { [type.id]: type })
  expect(JSON.parse(child.stdout.toString())).toEqual({
    hash: expected.geometryHash,
    bounds: expected.bounds,
  })
  expect(expected.bounds[4]).toBeCloseTo(5.2, 5)
})

test('repeated shapes share buffers across appearances and preserve standalone geometry', () => {
  const repeated = element({
    shapeSource: shape('box'),
    placements: {
      ...rows(0, 2, 4),
      rows: rows(0, 2, 4).rows.map((row, i) => ({
        ...row,
        slotOverrides: { body: `material-${i}` },
      })),
    },
  })
  const result = build(repeated)
  const single = build(element({ shapeSource: shape('box') }))
  expect(result.parts).toHaveLength(3)
  for (const part of result.parts) {
    expect(Array.from(part.positions)).toEqual(Array.from(single.parts[0]!.positions))
    expect(part.positions).toBe(result.parts[0]!.positions)
  }
  expect(result.parts.flatMap((part) => part.instanceKeys)).toEqual([
    `${repeated.id}#a`,
    `${repeated.id}#b`,
    `${repeated.id}#c`,
  ])
  const varied = build({
    ...repeated,
    placements: {
      ...repeated.placements!,
      rows: repeated.placements!.rows.map((row, i) =>
        i === 1 ? { ...row, paramOverrides: { width: 5 } } : row,
      ),
    },
  })
  expect(varied.parts[0]!.positions).not.toBe(varied.parts[1]!.positions)
  expect(Array.from(varied.parts[0]!.positions)).not.toEqual(Array.from(varied.parts[1]!.positions))
})

test('a layered extrusion keeps its declared surface and cuts while its body grows inward', () => {
  for (const vertical of [true, false]) {
    const node = host(vertical)
    node.layerSet = { layers: [{ id: 'body', role: 'structure', thickness: 0.35 }] }
    const hole = opening(node)
    const bounds = build(node, { [hole.id]: hole }).bounds
    const axis = vertical ? 2 : 1
    expect(bounds[axis + 3]).toBeCloseTo(0.2)
    expect(bounds[axis + 3]! - bounds[axis]!).toBeCloseTo(0.35)
  }
})
