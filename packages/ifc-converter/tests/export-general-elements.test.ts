import { beforeAll, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  cutOpening,
  defineElementType,
  detachPart,
  ELEMENT_CLASSES,
  type ElementAddress,
  type ElementNode,
  placeElement,
  placeElementSet,
  SceneDocument,
  setRepetition,
} from '@pascal-app/core'
import { createElementTransformResolver } from '@pascal-app/core/element-transform'
import { createBuiltinGeometryBuilder } from '@pascal-app/nodes/geometry'
import * as WebIFC from 'web-ifc'
import { buildIfcExport, type IfcExportResult } from '../src/export'
import { GuidRegistry, ifcGuidFromSeed } from '../src/export/guid'
import { base, colosseumBay, front, rackHall, recipe, tag } from './export-general-fragments'
import { expectWellFormedStep } from './export-step-check'

const api = new WebIFC.IfcAPI()
beforeAll(async () => {
  api.SetWasmPath(`${dirname(fileURLToPath(import.meta.resolve('web-ifc')))}/`, true)
  await api.Init()
})
const epoch = new Date('2026-01-01T00:00:00Z')
function warm(doc: SceneDocument) {
  const nodes = doc.view().nodes
  return buildIfcExport({
    nodes,
    buildGeometry: createBuiltinGeometryBuilder(nodes),
    timestamp: epoch,
  })
}
async function cold(doc: SceneDocument): Promise<IfcExportResult> {
  const directory = await mkdtemp(join(tmpdir(), 's4-ifc-cold-'))
  try {
    await Bun.write(join(directory, 'scene.json'), JSON.stringify(doc.snapshot()))
    const entry = join(directory, 'export.ts')
    await Bun.write(
      entry,
      `
      import { plugin } from 'bun';
      plugin({ name: 'headless-only', setup(build) {
        build.onLoad({ filter: /packages[\\\\/]geometry-script[\\\\/]|three[\\\\/]build[\\\\/]three\\.webgpu|@react-three[\\\\/]|packages[\\\\/]viewer[\\\\/](?:dist|src)[\\\\/]index\\./ }, () => { throw new Error('Forbidden browser or compiler dependency'); });
      }});
      if (typeof document !== 'undefined' || typeof window !== 'undefined') throw new Error('Browser globals present');
      const { SceneDocument } = await import(${JSON.stringify(Bun.resolveSync('@pascal-app/core', import.meta.dir))});
      const { createBuiltinGeometryBuilder } = await import(${JSON.stringify(resolve(import.meta.dir, '../../nodes/src/geometry.ts'))});
      const { buildIfcExport } = await import(${JSON.stringify(resolve(import.meta.dir, '../src/export/scene-to-ifc.ts'))});
      const doc = new SceneDocument(); doc.load(await Bun.file(${JSON.stringify(join(directory, 'scene.json'))}).json());
      const nodes = doc.view().nodes;
      console.log(JSON.stringify(buildIfcExport({ nodes, buildGeometry: createBuiltinGeometryBuilder(nodes), timestamp: new Date(${JSON.stringify(epoch.toISOString())}) })));
    `,
    )
    const child = Bun.spawn([process.execPath, entry], {
      cwd: resolve(import.meta.dir, '../../../..'),
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [stdout, stderr, exit] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    expect(exit, stderr).toBe(0)
    return JSON.parse(stdout)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}
function read(result: IfcExportResult, check: (model: number, products: Map<string, any>) => void) {
  expect(result.summary.skipped).toEqual([])
  expect(result.summary.elements.IFCBUILDINGELEMENTPROXY).toBeUndefined()
  expectReferencedGeometry(result.ifc)
  const model = api.OpenModel(new TextEncoder().encode(result.ifc), { CIRCLE_SEGMENTS: 64 })
  try {
    const products = new Map(lines(model, WebIFC.IFCELEMENT, true).map((p) => [p.Tag.value, p]))
    expect(new Set([...products.values()].map((p) => p.GlobalId.value)).size).toBe(products.size)
    expect(new Set([...products.values()].map((p) => p.ObjectPlacement.value)).size).toBe(
      products.size,
    )
    const guids = new GuidRegistry()
    for (const [key, product] of products) expect(product.GlobalId.value).toBe(guids.claim(key))
    check(model, products)
  } finally {
    api.CloseModel(model)
  }
}
function lines(model: number, type: number, subtypes = false): any[] {
  const ids = api.GetLineIDsWithType(model, type, subtypes)
  return Array.from({ length: ids.size() }, (_, i) => api.GetLine(model, ids.get(i)))
}
function tags(model: number, refs: { value: number }[]) {
  return refs.map((ref) => api.GetLine(model, ref.value).Tag.value).sort()
}
function relationships(model: number, type: number, from: string, to: string) {
  return lines(model, type)
    .map((rel) => {
      const left = api.GetLine(model, rel[from].value)
      return [
        left.Tag?.value ?? left.Name?.value,
        tags(model, Array.isArray(rel[to]) ? rel[to] : [rel[to]]),
      ]
    })
    .sort(([a], [b]) => String(a).localeCompare(String(b)))
}
function aggregates(model: number) {
  return lines(model, WebIFC.IFCRELAGGREGATES)
    .filter((r) => api.GetLine(model, r.RelatingObject.value).type === WebIFC.IFCELEMENTASSEMBLY)
    .map((r) => [
      api.GetLine(model, r.RelatingObject.value).Tag.value,
      tags(model, r.RelatedObjects),
    ])
    .sort(([a], [b]) => String(a).localeCompare(String(b)))
}
function containment(model: number, expected: string[]) {
  const relations = lines(model, WebIFC.IFCRELCONTAINEDINSPATIALSTRUCTURE)
  expect(relations).toHaveLength(expected.length ? 1 : 0)
  if (!expected.length) return
  expect(api.GetLine(model, relations[0].RelatingStructure.value).type).toBe(
    WebIFC.IFCBUILDINGSTOREY,
  )
  expect(api.GetLine(model, relations[0].RelatingStructure.value).GlobalId.value).toBe(
    ifcGuidFromSeed('level_fragment'),
  )
  expect(tags(model, relations[0].RelatedElements)).toEqual(expected.sort())
}
function typeLinks(model: number, expected: Record<string, string[]>) {
  expect(
    lines(model, WebIFC.IFCTYPEPRODUCT)
      .map((p) => p.Tag.value)
      .sort(),
  ).toEqual(Object.keys(expected).sort())
  expect(
    relationships(model, WebIFC.IFCRELDEFINESBYTYPE, 'RelatingType', 'RelatedObjects'),
  ).toEqual(
    Object.entries(expected)
      .filter(([, values]) => values.length)
      .map(([id, values]) => [id, values.sort()])
      .sort(([a], [b]) => String(a).localeCompare(String(b))),
  )
}
type Bounds = { min: number[]; max: number[] }
function bounds(model: number, product: any): Bounds {
  const mesh = api.GetFlatMesh(model, product.expressID)
  const result: Bounds = {
    min: [Infinity, Infinity, Infinity],
    max: [-Infinity, -Infinity, -Infinity],
  }
  expect(mesh.geometries.size()).toBeGreaterThan(0)
  for (let i = 0; i < mesh.geometries.size(); i++) {
    const placed = mesh.geometries.get(i),
      matrix = placed.flatTransformation
    const geometry = api.GetGeometry(model, placed.geometryExpressID)
    const vertices = api.GetVertexArray(geometry.GetVertexData(), geometry.GetVertexDataSize())
    for (let j = 0; j < vertices.length; j += 6)
      for (let axis = 0; axis < 3; axis++) {
        const value =
          matrix[axis]! * vertices[j]! +
          matrix[axis + 4]! * vertices[j + 1]! +
          matrix[axis + 8]! * vertices[j + 2]! +
          matrix[axis + 12]!
        result.min[axis] = Math.min(result.min[axis]!, value)
        result.max[axis] = Math.max(result.max[axis]!, value)
      }
    geometry.delete()
  }
  return result
}
function near(actual: Bounds, expected: Bounds) {
  for (const key of ['min', 'max'] as const)
    for (let i = 0; i < 3; i++) expect(actual[key][i]).toBeCloseTo(expected[key][i]!, 4)
}
/** Independent viewer-space oracle: apply the builder's complete instances under the outer node frame. */
function expectedBounds(doc: SceneDocument): Map<string, Bounds> {
  const nodes = doc.view().nodes,
    build = createBuiltinGeometryBuilder(nodes)
  const transforms = createElementTransformResolver(doc)
  const output = new Map<string, Bounds>()
  for (const node of Object.values(nodes)) {
    if (node.type !== 'element') continue
    const world = transforms.resolve({ nodeId: node.id })
    for (const part of build(node)?.parts ?? [])
      for (let i = 0; i < part.instanceKeys!.length; i++) {
        const key = part.instanceKeys![i]!
        const suffix = key.slice(node.id.length)
        const [rowPart = '', partId = ''] = suffix.split('/')
        const productTag = tag(node.id, rowPart.slice(1), partId)
        const result = output.get(productTag) ?? {
          min: [Infinity, Infinity, Infinity],
          max: [-Infinity, -Infinity, -Infinity],
        }
        const apply = (m: ArrayLike<number>, p: number[], offset = 0) =>
          [0, 1, 2].map(
            (a) =>
              m[offset + a]! * p[0]! +
              m[offset + a + 4]! * p[1]! +
              m[offset + a + 8]! * p[2]! +
              m[offset + a + 12]!,
          )
        for (let j = 0; j < part.positions.length; j += 3) {
          let p = Array.from(part.positions.slice(j, j + 3))
          if (part.instanceMatrices) p = apply(part.instanceMatrices, p, i * 16)
          if (part.localMatrix) p = apply(part.localMatrix, p)
          p = apply(world, p)
          for (let a = 0; a < 3; a++) {
            result.min[a] = Math.min(result.min[a]!, p[a]!)
            result.max[a] = Math.max(result.max[a]!, p[a]!)
          }
        }
        output.set(productTag, result)
      }
  }
  return output
}
function assertGeometry(model: number, products: Map<string, any>, expected: Map<string, Bounds>) {
  const found: string[] = []
  for (const [key, value] of expected) {
    expect(products.has(key), key).toBe(true)
    const actual = bounds(model, products.get(key))
    near(actual, value)
    found.push(JSON.stringify(actual))
  }
  expect(new Set(found).size).toBe(found.length)
}

test('rack hall exports cold per-address equipment, shared types, aggregation and a swept non-wall opening', async () => {
  const f = rackHall(),
    result = await cold(f.doc)
  expect(result).toEqual(warm(f.doc))
  const racks = f.racks.placements!.rows.map((row) => tag(f.racks.id, row.placementId))
  read(result, (model, products) => {
    expect([...products.keys()].sort()).toEqual(
      [
        ...racks,
        tag(f.assembly.id),
        tag(f.tray.id),
        tag(f.cooling.id),
        tag(f.slab.id, 'floor-a'),
        tag(f.slab.id, 'floor-b'),
        tag(f.opening.id),
      ].sort(),
    )
    expect(result.summary.elements.IFCCOMMUNICATIONSAPPLIANCE).toBe(12)
    expect(aggregates(model)).toEqual([[tag(f.assembly.id), racks.sort()]])
    containment(model, [
      tag(f.assembly.id),
      tag(f.tray.id),
      tag(f.cooling.id),
      tag(f.slab.id, 'floor-a'),
      tag(f.slab.id, 'floor-b'),
    ])
    typeLinks(model, {
      [f.rackType.id]: racks,
      [f.trayType.id]: [tag(f.tray.id)],
      [f.slabType.id]: [tag(f.slab.id, 'floor-a'), tag(f.slab.id, 'floor-b')],
    })
    expect(
      relationships(
        model,
        WebIFC.IFCRELVOIDSELEMENT,
        'RelatingBuildingElement',
        'RelatedOpeningElement',
      ),
    ).toEqual([[tag(f.slab.id, 'floor-a'), [tag(f.opening.id)]]])
    expect(lines(model, WebIFC.IFCRELFILLSELEMENT)).toEqual([])
    assertGeometry(model, products, expectedBounds(f.doc))
    const first = products.get(tag(f.racks.id, f.racks.placements!.rows[0]!.placementId))
    const second = products.get(tag(f.racks.id, f.racks.placements!.rows[1]!.placementId))
    expect(first.Representation.value).toBe(second.Representation.value)
    expect(first.PredefinedType.value).toBe('COMPUTER')
    expect(products.get(tag(f.slab.id, 'floor-a')).Representation.value).not.toBe(
      products.get(tag(f.slab.id, 'floor-b')).Representation.value,
    )
    const opening = products.get(tag(f.opening.id))
    const shape = api.GetLine(model, opening.Representation.value)
    expect(api.GetLine(model, shape.Representations[0].value).RepresentationType.value).toBe(
      'SweptSolid',
    )
    const openingBounds = bounds(model, opening)
    expect(openingBounds.max[1]! - openingBounds.min[1]!).toBeCloseTo(0.4, 4)
  })
})

test('Colosseum bay exports cold script buffers, composite part placements, exact type/void/fill links', async () => {
  const f = colosseumBay(),
    result = await cold(f.doc)
  expect(result).toEqual(warm(f.doc))
  const rows = ['bay-a', 'bay-b'],
    parts = ['halfcolumn', 'arch', 'corbel']
  read(result, (model, products) => {
    expect(products.size).toBe(13)
    expect([...products.keys()].some((key) => key.includes('hidden-bay'))).toBe(false)
    expect(aggregates(model)).toEqual(
      rows.map((row) => [tag(f.bay.id, row), parts.map((part) => tag(f.bay.id, row, part)).sort()]),
    )
    containment(model, [
      ...rows.map((row) => tag(f.bay.id, row)),
      tag(f.plate.id),
      tag(f.window.id),
      tag(f.door.id),
    ])
    typeLinks(model, {
      [f.bayType.id]: rows.map((r) => tag(f.bay.id, r)),
      [f.columnType.id]: rows.map((r) => tag(f.bay.id, r, 'halfcolumn')),
      [f.archType.id]: rows.map((r) => tag(f.bay.id, r, 'arch')),
      [f.corbelType.id]: rows.map((r) => tag(f.bay.id, r, 'corbel')),
      [f.windowType.id]: [tag(f.window.id)],
    })
    expect(
      relationships(
        model,
        WebIFC.IFCRELVOIDSELEMENT,
        'RelatingBuildingElement',
        'RelatedOpeningElement',
      ),
    ).toEqual([
      [tag(f.plate.id), [`${tag(f.door.id)}:opening`]],
      [tag(f.plate.id), [`${tag(f.window.id)}:opening`]],
    ])
    expect(
      relationships(
        model,
        WebIFC.IFCRELFILLSELEMENT,
        'RelatingOpeningElement',
        'RelatedBuildingElement',
      ),
    ).toEqual([
      [`${tag(f.door.id)}:opening`, [tag(f.door.id)]],
      [`${tag(f.window.id)}:opening`, [tag(f.window.id)]],
    ])
    assertGeometry(model, products, expectedBounds(f.doc))
    expect(products.get(tag(f.window.id)).OverallWidth.value).toBe(1.2)
    expect(products.get(tag(f.door.id)).OverallHeight.value).toBe(2.5)
    for (const id of [f.window.id, f.door.id]) {
      const opening = products.get(`${tag(id)}:opening`)
      const shape = api.GetLine(model, opening.Representation.value)
      expect(api.GetLine(model, shape.Representations[0].value).RepresentationType.value).toBe(
        'SweptSolid',
      )
      near(bounds(model, opening), bounds(model, products.get(tag(id))))
    }
  })
})

test('detach preserves rotated poses and moves compact/composite parts from aggregates to storey containment', async () => {
  for (const kind of ['rack', 'bay']) {
    const f = kind === 'rack' ? rackHall() : colosseumBay()
    const source = 'racks' in f ? f.racks : f.bay
    const placementId = 'racks' in f ? source.placements!.rows[11]!.placementId : 'bay-a'
    const partId = kind === 'bay' ? 'halfcolumn' : undefined
    const address: ElementAddress = { nodeId: source.id, placementId, partId }
    const oldTag = tag(source.id, placementId, partId)
    const before = expectedBounds(f.doc),
      oldBounds = before.get(oldTag)!
    const detached = detachPart(f.doc, address, { id: 'element_detached' }).node
    if ('racks' in f) {
      const generator = {
        kind: 'linear',
        count: 10,
        axis: [1, 0, 0],
        pitch: 1,
        align: 'start',
        namePattern: 'RK-{i}',
      } as const
      setRepetition(f.doc, source.id, generator)
      const reload = new SceneDocument()
      reload.load(JSON.parse(JSON.stringify(f.doc.snapshot())))
      setRepetition(reload, source.id, { ...generator, count: 12 })
      f.doc = reload
    }
    expect(detached.partOf).toBeUndefined()
    read(await cold(f.doc), (model, products) => {
      expect(products.has(oldTag)).toBe(false)
      near(bounds(model, products.get(tag(detached.id))), oldBounds)
      expect(aggregates(model).flatMap(([, children]) => children)).not.toContain(tag(detached.id))
      const contained = lines(model, WebIFC.IFCRELCONTAINEDINSPATIALSTRUCTURE).flatMap((r) =>
        tags(model, r.RelatedElements),
      )
      expect(contained).toContain(tag(detached.id))
      for (const [key, value] of before)
        if (key !== oldTag) near(bounds(model, products.get(key)), value)
    })
  }
})

test('shrink excludes retained slots and re-grow restores distinct overridden rack geometry and GUIDs', () => {
  const f = rackHall(),
    initial = warm(f.doc),
    row = f.racks.placements!.rows[11]!
  const generator = f.racks.placements!.generator
  if (generator.kind !== 'linear') throw new Error('Expected linear rack fixture')
  setRepetition(f.doc, f.racks.id, { ...generator, count: 10 })
  read(warm(f.doc), (_, products) =>
    expect(products.has(tag(f.racks.id, row.placementId))).toBe(false),
  )
  setRepetition(f.doc, f.racks.id, { ...generator, count: 12 })
  read(warm(f.doc), (model, products) => {
    const product = products.get(tag(f.racks.id, row.placementId)),
      restored = bounds(model, product)
    expect(restored.max[1]! - restored.min[1]!).toBeCloseTo(2.6, 4)
    read(initial, (original, originals) =>
      near(restored, bounds(original, originals.get(tag(f.racks.id, row.placementId)))),
    )
  })
})

test('persisted multipart geometry retains source-local transforms and ignores browser meshes', async () => {
  const { doc, level } = base()
  const element = placeElementSet(doc, {
    id: 'element_mesh',
    bimClass: 'member',
    containedIn: level.id,
    rotation: [0.2, 0.3, 0.4],
    shape: {
      kind: 'mesh',
      plainGeometry: {
        geometryHash: 'same-untrusted-hash',
        bounds: [0, 0, 0, 1, 1, 0],
        materialSlots: [
          { slotId: 'body', default: { color: '#ff0000', roughness: 0.5, metalness: 0 } },
        ],
        parts: [0, 1].map((i) => ({
          partId: `mesh-${i}`,
          materialSlot: 'body',
          positions: [0, 0, 0, 1, 0, 0, 0, 1, 0],
          normals: [0, 0, 1, 0, 0, 1, 0, 0, 1],
          indices: [0, 1, 2],
          localMatrix: [2, 0, 0, 0, 0, 1, 0, 0, 0, 0, -1, 0, i * 3, 0, i, 1],
        })),
      },
    },
    generator: { kind: 'explicit' },
    rows: [
      { placementId: 'a', pose: [0, 0, 0, 0, 0.2, 0] },
      { placementId: 'b', pose: [10, 2, 0, 0, 0.8, 0] },
    ],
  }).node
  const result = await cold(doc)
  read(result, (model, products) => {
    expect(products.size).toBe(2)
    assertGeometry(model, products, expectedBounds(doc))
    for (const row of ['a', 'b']) {
      const shape = api.GetLine(model, products.get(tag(element.id, row)).Representation.value)
      expect(api.GetLine(model, shape.Representations[0].value).Items).toHaveLength(2)
    }
  })
  const nodes = doc.view().nodes
  expect(
    buildIfcExport({
      nodes,
      buildGeometry: createBuiltinGeometryBuilder(nodes),
      timestamp: epoch,
      meshes: new Map([[element.id, [{ positions: [999, 0, 0, 1000, 0, 0, 999, 1, 0] }]]]),
    }),
  ).toEqual(result)
})

test('polygon and circle apertures produce geometric voids while a no-cut hosted window has no void relationship', async () => {
  const f = colosseumBay()
  // Replace the two filled apertures with bare openings through document operations.
  f.doc.transact({ origin: 'local' }, (tx) => {
    tx.deleteNode(f.window.id)
    tx.deleteNode(f.door.id)
  })
  const polygon = cutOpening(f.doc, {
    id: 'element_polygon',
    hostId: f.plate.id,
    surfaceId: 'front',
    position: [-2, 1, 0],
    shape: { kind: 'none' },
  }).node
  const circle = cutOpening(f.doc, {
    id: 'element_circle',
    hostId: f.plate.id,
    surfaceId: 'front',
    position: [2, 2, 0],
    shape: { kind: 'none' },
  }).node
  f.doc.transact({ origin: 'local' }, (tx) => {
    tx.updateNode(polygon.id, {
      aperture: {
        kind: 'polygon',
        ring: [
          [-0.5, 0],
          [0.5, 0],
          [0, 1],
        ],
      },
    })
    tx.updateNode(circle.id, { aperture: { kind: 'circle', center: [0, 0], radius: 0.5 } })
  })
  const noCut = cutOpening(f.doc, {
    id: 'element_nocut',
    hostId: f.plate.id,
    surfaceId: 'front',
    position: [0, 3, 0],
    cutMode: 'none',
    typeId: f.windowType.id,
  }).node
  read(await cold(f.doc), (model, products) => {
    expect(
      relationships(
        model,
        WebIFC.IFCRELVOIDSELEMENT,
        'RelatingBuildingElement',
        'RelatedOpeningElement',
      ),
    ).toEqual([
      [tag(f.plate.id), [tag(circle.id)]],
      [tag(f.plate.id), [tag(polygon.id)]],
    ])
    expect(lines(model, WebIFC.IFCRELFILLSELEMENT)).toHaveLength(0)
    expect(products.has(tag(noCut.id))).toBe(true)
    for (const [id, profileType] of [
      [circle.id, WebIFC.IFCCIRCLEPROFILEDEF],
      [polygon.id, WebIFC.IFCARBITRARYCLOSEDPROFILEDEF],
    ] as const) {
      const product = products.get(tag(id)),
        shape = api.GetLine(model, product.Representation.value)
      const body = api.GetLine(model, shape.Representations[0].value),
        solid = api.GetLine(model, body.Items[0].value)
      expect(body.RepresentationType.value).toBe('SweptSolid')
      const profile = api.GetLine(model, solid.SweptArea.value)
      expect(profile.type).toBe(profileType)
      if (profileType === WebIFC.IFCCIRCLEPROFILEDEF) expect(profile.Radius.value).toBe(0.5)
      const box = bounds(model, product)
      // web-ifc tessellates circular profiles; its sampled extrema are within one millimetre.
      expect(box.max[1]! - box.min[1]!).toBeCloseTo(
        1,
        profileType === WebIFC.IFCCIRCLEPROFILEDEF ? 3 : 4,
      )
    }
  })
})

function expectReferencedGeometry(ifc: string) {
  const entities = expectWellFormedStep(ifc)
  const refs = new Set(
    [...entities.values()].flatMap((e) =>
      [...e.body.replace(/'(?:[^']|'')*'/g, "''").matchAll(/#(\d+)/g)].map((m) => Number(m[1])),
    ),
  )
  for (const e of entities.values())
    if (
      ['IFCLOCALPLACEMENT', 'IFCPRODUCTDEFINITIONSHAPE', 'IFCSHAPEREPRESENTATION'].includes(e.type)
    )
      expect(refs.has(e.id), `Orphan ${e.type} #${e.id}`).toBe(true)
}
function inspect(
  result: IfcExportResult,
  check: (model: number, products: Map<string, any>) => void,
) {
  expectReferencedGeometry(result.ifc)
  const model = api.OpenModel(new TextEncoder().encode(result.ifc))
  try {
    check(model, new Map(lines(model, WebIFC.IFCELEMENT, true).map((p) => [p.Tag.value, p])))
  } finally {
    api.CloseModel(model)
  }
}
function plateFixture() {
  const { doc, level } = base()
  const host = placeElement(doc, {
    id: 'element_host',
    bimClass: 'plate',
    containedIn: level.id,
    shape: recipe('extruded-plate'),
    contracts: front,
  }).node
  return { doc, level, host }
}

test('every surviving rooted entity retains its GUID after the first repeated sibling detaches', () => {
  const f = rackHall()
  const identities = (result: IfcExportResult) => {
    const entities = expectWellFormedStep(result.ifc)
    const key = (id: number): string => {
      const e = entities.get(id)!
      if (e.type === 'IFCPROPERTYSET') {
        const rel = [...entities.values()].find(
          (r) => r.type === 'IFCRELDEFINESBYPROPERTIES' && r.args[5] === `#${id}`,
        )!
        return `${e.type}:${e.args[2]}:${key(Number(rel.args[4]!.match(/#(\d+)/)![1]))}`
      }
      if (e.type === 'IFCRELDEFINESBYPROPERTIES')
        return `${e.type}:${key(Number(e.args[5]!.slice(1)))}`
      if (e.type.startsWith('IFCREL')) {
        const ownerIndex = [
          'IFCRELAGGREGATES',
          'IFCRELVOIDSELEMENT',
          'IFCRELFILLSELEMENT',
        ].includes(e.type)
          ? 4
          : 5
        const owner = Number(e.args[ownerIndex]!.match(/#(\d+)/)![1])
        const related =
          e.type === 'IFCRELVOIDSELEMENT' || e.type === 'IFCRELFILLSELEMENT'
            ? `:${key(Number(e.args[5]!.slice(1)))}`
            : ''
        return `${e.type}:${key(owner)}${related}`
      }
      return `${e.type}:${e.args[2]}:${e.args[7] ?? ''}`
    }
    const roots = [...entities.values()].filter((e) =>
      /^'[0-3][0-9A-Za-z_$]{21}'$/.test(e.args[0]!),
    )
    const identities = new Map(roots.map((e) => [key(e.id), e.args[0]]))
    expect(identities.size).toBe(roots.length)
    return identities
  }
  const before = identities(warm(f.doc))
  detachPart(
    f.doc,
    { nodeId: f.racks.id, placementId: f.racks.placements!.rows[0]!.placementId },
    { id: 'element_detached' },
  )
  const after = identities(warm(f.doc))
  for (const [key, guid] of before) if (after.has(key)) expect(after.get(key), key).toBe(guid)
})

test.each([2, 8])('%i rotated Colosseum arches share one source-space representation', (count) => {
  const f = colosseumBay()
  if (count === 8)
    f.doc.transact({ origin: 'local' }, (tx) =>
      tx.updateNode(f.bay.id, {
        placements: {
          generator: { kind: 'explicit' },
          rows: Array.from({ length: 8 }, (_, i) => {
            const angle = (i * Math.PI) / 4
            return {
              placementId: `ellipse-${i}`,
              slotKey: `bay:${i}`,
              pose: [94.5 * Math.cos(angle), 0, 78 * Math.sin(angle), 0, angle, 0],
            }
          }),
        },
      }),
    )
  inspect(warm(f.doc), (model, products) => {
    for (const part of count === 8 ? ['arch', 'halfcolumn'] : ['arch']) {
      const copies = [...products].filter(([key]) => key.endsWith(`:${part}`)).map(([, p]) => p)
      expect(copies).toHaveLength(count)
      expect(new Set(copies.map((p) => p.Representation.value)).size).toBe(1)
    }
    assertGeometry(model, products, expectedBounds(f.doc))
  })
})

test.each(['air-terminal', 'duct-segment', 'plate', 'window', 'door'] as const)(
  '%s through cutters always retain a void and shape-less fillings survive',
  (bimClass) => {
    const f = plateFixture()
    const child = cutOpening(f.doc, {
      id: 'element_cut',
      hostId: f.host.id,
      surfaceId: 'front',
      position: [0, 1, 0],
      bimClass,
      shape: ['window', 'door'].includes(bimClass) ? { kind: 'none' } : recipe('box'),
    }).node
    inspect(warm(f.doc), (model, products) => {
      const product = products.get(tag(child.id)),
        opening = products.get(`${tag(child.id)}:opening`)
      expect(product).toBeDefined()
      expect(opening).toBeDefined()
      expect(lines(model, WebIFC.IFCRELVOIDSELEMENT)).toHaveLength(1)
      expect(lines(model, WebIFC.IFCRELFILLSELEMENT)).toHaveLength(
        ['window', 'door'].includes(bimClass) ? 1 : 0,
      )
      const host = products.get(tag(f.host.id))
      expect(api.GetLine(model, opening.ObjectPlacement.value).PlacementRelTo.value).toBe(
        host.ObjectPlacement.value,
      )
      if (['window', 'door'].includes(bimClass)) {
        expect(product.Representation).toBeNull()
        expect(api.GetLine(model, product.ObjectPlacement.value).PlacementRelTo.value).toBe(
          opening.ObjectPlacement.value,
        )
      }
    })
  },
)

test.each(['composite', 'container', 'repeated-container'])(
  '%s exports and aggregates for any BIM class',
  (kind) => {
    const { doc, level } = base()
    let parent: ElementNode
    if (kind === 'composite') {
      const type = defineElementType(doc, {
        id: 'element-type_stair',
        bimClass: 'stair',
        shape: { kind: 'none' },
        parts: [
          {
            partId: 'landing',
            bimClass: 'slab',
            shape: recipe('box'),
            namePattern: 'P-{nn}',
            localPosition: [0, 0, 0],
            localRotation: [0, 0, 0],
          },
        ],
      }).node
      parent = placeElementSet(doc, {
        id: 'element_parent',
        typeId: type.id,
        containedIn: level.id,
        generator: { kind: 'explicit' },
        rows: [{ placementId: 'bay', slotKey: 'bay:0', pose: [0, 0, 0, 0, 0, 0] }],
      }).node
    } else {
      const props = {
        id: 'element_parent' as const,
        bimClass: 'curtain-wall' as const,
        shape: { kind: 'none' as const },
        containedIn: level.id,
      }
      parent =
        kind === 'container'
          ? placeElement(doc, props).node
          : placeElementSet(doc, {
              ...props,
              generator: { kind: 'explicit' },
              rows: [{ placementId: 'a', pose: [0, 0, 0, 0, 0, 0] }],
            }).node
      placeElement(doc, {
        id: 'element_panel',
        bimClass: 'plate',
        shape: recipe('box'),
        containedIn: level.id,
        partOf: { assemblyId: parent.id, partId: 'panel' },
      })
    }
    inspect(warm(doc), (model, products) => {
      const child = products.get(
        kind === 'composite' ? tag(parent.id, 'bay', 'landing') : tag('element_panel'),
      )
      const relations = lines(model, WebIFC.IFCRELAGGREGATES).filter((r) =>
        r.RelatedObjects.some((v: any) => v.value === child.expressID),
      )
      expect(relations).toHaveLength(1)
      expect(api.GetLine(model, relations[0].RelatingObject.value).type).toBe(
        kind === 'composite' ? WebIFC.IFCSTAIR : WebIFC.IFCCURTAINWALL,
      )
      if (kind === 'composite') expect(child.Name.value).toBe('P-01')
    })
  },
)

test.each(['none', 'unhosted'])(
  'non-cutting %s opening elements are reported and omitted',
  (mode) => {
    const f = plateFixture()
    if (mode === 'none')
      cutOpening(f.doc, {
        id: 'element_nocut',
        hostId: f.host.id,
        surfaceId: 'front',
        cutMode: 'none',
        shape: recipe('box'),
      })
    else
      placeElement(f.doc, {
        id: 'element_nocut',
        bimClass: 'opening-element',
        shape: recipe('box'),
        containedIn: f.level.id,
      })
    const result = warm(f.doc)
    expect(result.summary.skipped).toContainEqual({
      nodeId: 'element_nocut',
      type: 'element',
      reason: 'non-cutting-opening',
    })
    inspect(result, (model) => expect(lines(model, WebIFC.IFCOPENINGELEMENT)).toHaveLength(0))
  },
)

test('bare top and filled sloped openings follow the host placement chain', () => {
  for (const f of [rackHall(), colosseumBay()]) {
    if ('plate' in f)
      f.doc.transact({ origin: 'local' }, (tx) =>
        tx.updateNode(f.plate.id, { rotation: [0.3, 0.2, 0.1] }),
      )
    inspect(warm(f.doc), (model) => {
      for (const rel of lines(model, WebIFC.IFCRELVOIDSELEMENT)) {
        const host = api.GetLine(model, rel.RelatingBuildingElement.value),
          opening = api.GetLine(model, rel.RelatedOpeningElement.value)
        expect(api.GetLine(model, opening.ObjectPlacement.value).PlacementRelTo.value).toBe(
          host.ObjectPlacement.value,
        )
      }
      for (const rel of lines(model, WebIFC.IFCRELFILLSELEMENT)) {
        const opening = api.GetLine(model, rel.RelatingOpeningElement.value),
          fill = api.GetLine(model, rel.RelatedBuildingElement.value)
        expect(api.GetLine(model, fill.ObjectPlacement.value).PlacementRelTo.value).toBe(
          opening.ObjectPlacement.value,
        )
      }
    })
  }
})

test.each(['', 'lower case'])(
  'invalid predefinedType %j and nonfinite measures are sanitized',
  (predefinedType) => {
    const { doc, level } = base()
    const node = placeElement(doc, {
      id: 'element_window',
      bimClass: 'window',
      containedIn: level.id,
      shape: recipe('box'),
    }).node
    const nodes = {
      ...doc.view().nodes,
      [node.id]: { ...node, predefinedType, params: { width: Infinity, height: Infinity } },
    }
    const build = createBuiltinGeometryBuilder(doc.view().nodes)
    inspect(buildIfcExport({ nodes, buildGeometry: () => build(node) }), (model, products) => {
      const p = products.get(tag(node.id))
      expect(p.PredefinedType.value).toBe('NOTDEFINED')
      expect(p.OverallWidth).toBeNull()
      expect(p.OverallHeight).toBeNull()
    })
  },
)

test('closed polygon apertures have exactly one closing edge', () => {
  const f = plateFixture()
  const child = cutOpening(f.doc, {
    id: 'element_polygon',
    hostId: f.host.id,
    surfaceId: 'front',
    position: [0, 1, 0],
    shape: { kind: 'none' },
  }).node
  f.doc.transact({ origin: 'local' }, (tx) =>
    tx.updateNode(child.id, {
      aperture: {
        kind: 'polygon',
        ring: [
          [-0.5, 0],
          [0.5, 0],
          [0, 1],
          [-0.5, 0],
        ],
      },
    }),
  )
  inspect(warm(f.doc), (model) => {
    const profile = lines(model, WebIFC.IFCARBITRARYCLOSEDPROFILEDEF)[0]
    const points = api.GetLine(model, profile.OuterCurve.value).Points
    expect(points).toHaveLength(4)
    expect(points[0].value).toBe(points[3].value)
  })
})

test.each([
  'surface-none',
  'zero-thickness',
  'infinite-thickness',
  'boolean-width',
  'infinite-width',
])('invalid %s is rejected even with a permissive geometry provider', (mode) => {
  const f = plateFixture()
  const child = cutOpening(f.doc, {
    id: 'element_cut',
    hostId: f.host.id,
    surfaceId: 'front',
    position: [0, 1, 0],
    shape: { kind: 'none' },
  }).node
  const surface = {
    ...front.hostsOpening![0]!,
    ...(mode === 'surface-none' ? { cutMode: 'none' } : {}),
    ...(mode === 'zero-thickness' ? { thickness: 0 } : {}),
    ...(mode === 'infinite-thickness' ? { thickness: Infinity } : {}),
  }
  const nodes = {
    ...f.doc.view().nodes,
    [f.host.id]: { ...f.host, contracts: { hostsOpening: [surface] } },
    [child.id]: {
      ...child,
      params: {
        width: mode === 'boolean-width' ? true : mode === 'infinite-width' ? Infinity : 1,
        height: 1,
      },
    },
  }
  expect(() => buildIfcExport({ nodes: nodes as any, buildGeometry: () => undefined })).toThrow(
    /planar|dimensions/,
  )
})

test.each(['hidden-type', 'hidden-assembly', 'hidden-opening', 'hidden-host'])(
  'visibility preserves consistent geometry and relationships for %s',
  (mode) => {
    const f = rackHall()
    f.doc.transact({ origin: 'local' }, (tx) => {
      if (mode === 'hidden-type') tx.updateNode(f.rackType.id, { visible: false })
      if (mode === 'hidden-opening') tx.updateNode(f.opening.id, { visible: false })
      if (mode === 'hidden-host') tx.updateNode(f.slab.id, { visible: false })
      if (mode === 'hidden-assembly') {
        tx.updateNode(f.assembly.id, { visible: false })
        tx.updateNode(f.opening.id, {
          bimClass: 'window',
          shape: recipe('box'),
          partOf: { assemblyId: f.assembly.id, partId: 'cut' },
        })
      }
    })
    const nodes = f.doc.view().nodes
    inspect(
      buildIfcExport({
        nodes,
        buildGeometry: createBuiltinGeometryBuilder(nodes),
        onlyVisible: true,
      }),
      (model, products) => {
        if (mode === 'hidden-type')
          expect(
            lines(model, WebIFC.IFCRELDEFINESBYTYPE).some(
              (r) => api.GetLine(model, r.RelatingType.value).Tag.value === f.rackType.id,
            ),
          ).toBe(true)
        else if (mode === 'hidden-host') {
          expect(lines(model, WebIFC.IFCRELVOIDSELEMENT)).toHaveLength(0)
          expect(products.has(tag(f.opening.id))).toBe(false)
        } else {
          expect(lines(model, WebIFC.IFCRELVOIDSELEMENT)).toHaveLength(1)
          expect(products.get(tag(f.slab.id, 'floor-a')).Representation.value).not.toBe(
            products.get(tag(f.slab.id, 'floor-b')).Representation.value,
          )
          if (mode === 'hidden-assembly') {
            expect([...products.keys()].some((k) => k.startsWith(f.racks.id))).toBe(false)
            expect(products.has(tag(f.opening.id))).toBe(false)
            expect(products.get(`${tag(f.opening.id)}:opening`).GlobalId.value).toBe(
              ifcGuidFromSeed(`${tag(f.opening.id)}:opening`),
            )
            expect(lines(model, WebIFC.IFCRELFILLSELEMENT)).toHaveLength(0)
          }
        }
      },
    )
  },
)

test('all 126 classes produce schema-correct IFC4 products with reported IFC4.3 proxy substitutions', () => {
  const f = plateFixture()
  expect(Object.keys(ELEMENT_CLASSES)).toHaveLength(126)
  for (const bimClass of Object.keys(ELEMENT_CLASSES) as ElementNode['bimClass'][]) {
    if (bimClass === 'opening-element')
      cutOpening(f.doc, {
        id: `element_${bimClass}`,
        hostId: f.host.id,
        surfaceId: 'front',
        position: [0, 1, 0],
        shape: { kind: 'none' },
      })
    else
      placeElement(f.doc, {
        id: `element_${bimClass}`,
        bimClass,
        containedIn: f.level.id,
        shape: recipe('box'),
      })
  }
  const result = warm(f.doc)
  expect(result.summary.skipped).toEqual([])
  inspect(result, (model, products) => {
    for (const [bimClass, entry] of Object.entries(ELEMENT_CLASSES)) {
      const product = products.get(tag(`element_${bimClass}`))
      expect(product, bimClass).toBeDefined()
      const schema = (WebIFC.IFC4 as any)[entry.ifcClass]
      expect(product.type).toBe(
        schema ? (WebIFC as any)[entry.ifcClass.toUpperCase()] : WebIFC.IFCBUILDINGELEMENTPROXY,
      )
      if (!schema) expect(product.ObjectType.value).toBe(entry.ifcClass)
    }
    expect(products.size).toBe(127)
  })
  expect(result.summary.elements.IFCBUILDINGELEMENTPROXY).toBe(13)
  expect((result.summary as any).substitutions).toHaveLength(12)
})
