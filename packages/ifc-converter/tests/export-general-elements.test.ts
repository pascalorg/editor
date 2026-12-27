import { beforeAll, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ElementLike } from '@pascal-app/core'
import {
  bimClassOf,
  cutOpening,
  detachPart,
  ELEMENT_CLASSES,
  isElementNode,
  placeElement,
  SceneDocument,
} from '@pascal-app/core'
import { createElementTransformResolver } from '@pascal-app/core/element-transform'
import { normalizeScene } from '@pascal-app/core/scene-migrations'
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
const LEVEL = ifcGuidFromSeed('level_fragment')
function warm(doc: SceneDocument) {
  const nodes = doc.view().nodes
  return buildIfcExport({
    nodes,
    buildGeometry: createBuiltinGeometryBuilder(nodes),
    timestamp: epoch,
  })
}
/** Exports in a child Bun process that forbids browser globals, the viewer, three/webgpu and the script compiler. */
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
type Products = Map<string, any>
type Check = (model: number, products: Products) => void
const ORPHANABLE = ['IFCLOCALPLACEMENT', 'IFCPRODUCTDEFINITIONSHAPE', 'IFCSHAPEREPRESENTATION']
/** Validates STEP and references; `strict` also requires no skips/proxies and tag-derived GUIDs. */
function read(result: IfcExportResult, check: Check, strict = true) {
  const entities = expectWellFormedStep(result.ifc)
  const body = result.ifc.replace(/'(?:[^']|'')*'/g, "''")
  const refs = new Set([...body.matchAll(/[(,]#(\d+)/g)].map((m) => Number(m[1])))
  for (const e of entities.values())
    if (ORPHANABLE.includes(e.type)) expect(refs.has(e.id), `Orphan ${e.type} #${e.id}`).toBe(true)
  const model = api.OpenModel(new TextEncoder().encode(result.ifc), { CIRCLE_SEGMENTS: 64 })
  try {
    const products: Products = new Map(
      lines(model, WebIFC.IFCELEMENT, true).map((p) => [p.Tag.value, p]),
    )
    if (strict) {
      expect(result.summary.skipped).toEqual([])
      expect(result.summary.elements.IFCBUILDINGELEMENTPROXY).toBeUndefined()
      const placements = new Set([...products.values()].map((p) => p.ObjectPlacement.value))
      expect(placements.size).toBe(products.size)
      const guids = new GuidRegistry()
      for (const [key, product] of products) expect(product.GlobalId.value).toBe(guids.claim(key))
    }
    check(model, products)
  } finally {
    api.CloseModel(model)
  }
}
function lines(model: number, type: number, subtypes = false): any[] {
  const ids = api.GetLineIDsWithType(model, type, subtypes)
  return Array.from({ length: ids.size() }, (_, i) => api.GetLine(model, ids.get(i)))
}
const REL = {
  voids: [WebIFC.IFCRELVOIDSELEMENT, 'RelatingBuildingElement', 'RelatedOpeningElement'],
  fills: [WebIFC.IFCRELFILLSELEMENT, 'RelatingOpeningElement', 'RelatedBuildingElement'],
  aggregates: [WebIFC.IFCRELAGGREGATES, 'RelatingObject', 'RelatedObjects'],
  types: [WebIFC.IFCRELDEFINESBYTYPE, 'RelatingType', 'RelatedObjects'],
  contains: [WebIFC.IFCRELCONTAINEDINSPATIALSTRUCTURE, 'RelatingStructure', 'RelatedElements'],
} as const
type Rows = [string, string[]][]
const sorted = (rows: Rows) =>
  rows
    .map(([k, v]): [string, string[]] => [k, [...v].sort()])
    .sort(([a], [b]) => a.localeCompare(b))
/** Relationship rows keyed by the relating tag (or spatial GUID); element aggregation only. */
function rel(model: number, kind: keyof typeof REL): Rows {
  const [type, from, to] = REL[kind]
  const rows: Rows = []
  for (const r of lines(model, type)) {
    const left = api.GetLine(model, r[from].value)
    if (kind === 'aggregates' && !left.Tag) continue
    const right = Array.isArray(r[to]) ? r[to] : [r[to]]
    rows.push([
      left.Tag?.value ?? left.GlobalId.value,
      right.map((v: any) => api.GetLine(model, v.value).Tag.value),
    ])
  }
  return sorted(rows)
}
const placedIn = (model: number, product: any) =>
  api.GetLine(model, product.ObjectPlacement.value).PlacementRelTo.value
function bodyType(model: number, product: any) {
  const shape = api.GetLine(model, product.Representation.value)
  return api.GetLine(model, shape.Representations[0].value)
}
type Bounds = { min: number[]; max: number[] }
const empty = (): Bounds => ({ min: Array(3).fill(Infinity), max: Array(3).fill(-Infinity) })
const apply = (m: ArrayLike<number>, p: number[], offset = 0) =>
  [0, 1, 2].map(
    (a) =>
      m[offset + a]! * p[0]! +
      m[offset + a + 4]! * p[1]! +
      m[offset + a + 8]! * p[2]! +
      m[offset + a + 12]!,
  )
function grow(b: Bounds, p: number[]) {
  for (let a = 0; a < 3; a++) {
    b.min[a] = Math.min(b.min[a]!, p[a]!)
    b.max[a] = Math.max(b.max[a]!, p[a]!)
  }
}
function bounds(model: number, product: any): Bounds {
  const mesh = api.GetFlatMesh(model, product.expressID)
  const result = empty()
  expect(mesh.geometries.size()).toBeGreaterThan(0)
  for (let i = 0; i < mesh.geometries.size(); i++) {
    const placed = mesh.geometries.get(i)
    const geometry = api.GetGeometry(model, placed.geometryExpressID)
    const v = api.GetVertexArray(geometry.GetVertexData(), geometry.GetVertexDataSize())
    for (let j = 0; j < v.length; j += 6)
      grow(result, apply(placed.flatTransformation, [v[j]!, v[j + 1]!, v[j + 2]!]))
    geometry.delete()
  }
  return result
}
function near(actual: Bounds, expected: Bounds) {
  for (const key of ['min', 'max'] as const)
    for (let i = 0; i < 3; i++) expect(actual[key][i]).toBeCloseTo(expected[key][i]!, 4)
}
/** Independent viewer-space oracle: the builder's instances under the resolved element frame. */
function expectedBounds(doc: SceneDocument): Map<string, Bounds> {
  const nodes = doc.view().nodes
  const build = createBuiltinGeometryBuilder(nodes)
  const transforms = createElementTransformResolver(doc)
  const output = new Map<string, Bounds>()
  for (const node of Object.values(nodes)) {
    if (!isElementNode(node)) continue
    const world = transforms.resolve({ nodeId: node.id })
    for (const part of build(node)?.parts ?? [])
      part.instanceKeys!.forEach((key, i) => {
        const [rowPart = '', partId = ''] = key.slice(node.id.length).split('/')
        const productTag = tag(node.id, rowPart.slice(1), partId)
        const result = output.get(productTag) ?? empty()
        for (let j = 0; j < part.positions.length; j += 3) {
          let p = Array.from(part.positions.slice(j, j + 3))
          if (part.instanceMatrices) p = apply(part.instanceMatrices, p, i * 16)
          if (part.localMatrix) p = apply(part.localMatrix, p)
          grow(result, apply(world, p))
        }
        output.set(productTag, result)
      })
  }
  return output
}
function assertGeometry(model: number, products: Products, expected: Map<string, Bounds>) {
  const found = new Set<string>()
  for (const [key, value] of expected) {
    expect(products.has(key), key).toBe(true)
    const actual = bounds(model, products.get(key))
    near(actual, value)
    found.add(JSON.stringify(actual))
  }
  expect(found.size).toBe(expected.size)
}
type Vec3 = [number, number, number]
const onFront = (hostId: string, position: Vec3 = [0, 1, 0]) => ({
  hostId,
  surfaceId: 'front' as const,
  position,
})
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

test('rack hall exports cold per-address equipment, shared types, aggregation and a swept slab opening', async () => {
  const f = rackHall()
  const result = await cold(f.doc)
  expect(result).toEqual(warm(f.doc))
  const racks = f.racks.placements!.rows.map((row) => tag(f.racks.id, row.placementId))
  const floors = ['floor-a', 'floor-b'].map((row) => tag(f.slab.id, row))
  const [assembly, tray, cooling, opening] = [f.assembly, f.tray, f.cooling, f.opening].map((n) =>
    tag(n.id),
  )
  read(result, (model, products) => {
    expect([...products.keys()].sort()).toEqual(
      [...racks, assembly, tray, cooling, ...floors, opening].sort(),
    )
    expect(result.summary.elements.IFCCOMMUNICATIONSAPPLIANCE).toBe(12)
    expect(rel(model, 'aggregates')).toEqual(sorted([[assembly!, racks]]))
    expect(rel(model, 'contains')).toEqual([
      [LEVEL, [assembly!, tray!, cooling!, ...floors].sort()],
    ])
    expect(rel(model, 'types')).toEqual(
      sorted([
        [f.rackType.id, racks],
        [f.trayType.id, [tray!]],
        [f.slabType.id, floors],
      ]),
    )
    expect(rel(model, 'voids')).toEqual([[floors[0]!, [opening!]]])
    expect(rel(model, 'fills')).toEqual([])
    assertGeometry(model, products, expectedBounds(f.doc))
    const [first, second] = racks.map((key) => products.get(key))
    expect(first.Representation.value).toBe(second.Representation.value)
    expect(first.PredefinedType.value).toBe('COMPUTER')
    const [a, b] = floors.map((key) => products.get(key).Representation.value)
    expect(a).not.toBe(b)
    expect(bodyType(model, products.get(opening)).RepresentationType.value).toBe('SweptSolid')
    const box = bounds(model, products.get(opening))
    expect(box.max[1]! - box.min[1]!).toBeCloseTo(0.4, 4)
  })
})

test('Colosseum bay exports cold script buffers, composite part placements, exact type/void/fill links', async () => {
  const f = colosseumBay()
  const result = await cold(f.doc)
  expect(result).toEqual(warm(f.doc))
  const rows = ['bay-a', 'bay-b']
  const parts = (part: string) => rows.map((row) => tag(f.bay.id, row, part))
  const [plate, window, door] = [f.plate, f.window, f.door].map((n) => tag(n.id)) as [
    string,
    string,
    string,
  ]
  read(result, (model, products) => {
    expect(products.size).toBe(13)
    expect([...products.keys()].some((key) => key.includes('hidden-bay'))).toBe(false)
    expect(rel(model, 'aggregates')).toEqual(
      sorted(
        rows.map((row) => [
          tag(f.bay.id, row),
          ['halfcolumn', 'arch', 'corbel'].map((p) => tag(f.bay.id, row, p)),
        ]),
      ),
    )
    expect(rel(model, 'contains')).toEqual([[LEVEL, [...parts(''), plate, window, door].sort()]])
    expect(rel(model, 'types')).toEqual(
      sorted([
        [f.bayType.id, parts('')],
        [f.columnType.id, parts('halfcolumn')],
        [f.archType.id, parts('arch')],
        [f.corbelType.id, parts('corbel')],
        [f.windowType.id, [window]],
      ]),
    )
    expect(rel(model, 'voids')).toEqual([door, window].map((k) => [plate, [`${k}:opening`]]))
    expect(rel(model, 'fills')).toEqual([door, window].map((k) => [`${k}:opening`, [k]]))
    assertGeometry(model, products, expectedBounds(f.doc))
    expect(products.get(window).OverallWidth.value).toBe(1.2)
    expect(products.get(door).OverallHeight.value).toBe(2.5)
    for (const fill of [window, door]) {
      const opening = products.get(`${fill}:opening`)
      expect(bodyType(model, opening).RepresentationType.value).toBe('SweptSolid')
      near(bounds(model, opening), bounds(model, products.get(fill)))
    }
  })
})

test('detach keeps rotated poses and moves compact/composite parts from aggregates to storey containment', async () => {
  for (const f of [rackHall(), colosseumBay()]) {
    const source = 'racks' in f ? f.racks : f.bay
    const placementId = 'racks' in f ? f.racks.placements!.rows[11]!.placementId : 'bay-a'
    const partId = 'racks' in f ? undefined : 'halfcolumn'
    const oldTag = tag(source.id, placementId, partId)
    const before = expectedBounds(f.doc)
    const detached = detachPart(
      f.doc,
      { nodeId: source.id, placementId, partId },
      { id: 'element_detached' },
    ).node
    expect(detached.partOf).toBeUndefined()
    read(await cold(f.doc), (model, products) => {
      expect(products.has(oldTag)).toBe(false)
      near(bounds(model, products.get(tag(detached.id))), before.get(oldTag)!)
      expect(rel(model, 'aggregates').flatMap(([, children]) => children)).not.toContain(
        tag(detached.id),
      )
      expect(rel(model, 'contains')[0]![1]).toContain(tag(detached.id))
      for (const [key, value] of before)
        if (key !== oldTag) near(bounds(model, products.get(key)), value)
    })
  }
})

test('surviving products keep their GUIDs after the first repeated sibling detaches', () => {
  const f = rackHall()
  const guids = (doc: SceneDocument) => {
    const roots = [...expectWellFormedStep(warm(doc).ifc).values()].filter(
      (e) => !/^IFC(REL|PROPERTYSET)/.test(e.type) && /^'[0-3][\w$]{21}'$/.test(e.args[0]!),
    )
    const byKey = new Map(roots.map((e) => [`${e.type}:${e.args[2]}:${e.args[7]}`, e.args[0]]))
    expect(byKey.size).toBe(roots.length)
    return byKey
  }
  const before = guids(f.doc)
  const placementId = f.racks.placements!.rows[0]!.placementId
  detachPart(f.doc, { nodeId: f.racks.id, placementId }, { id: 'element_detached' })
  const after = guids(f.doc)
  const kept = [...before].filter(([key]) => after.has(key))
  expect(kept.length).toBeGreaterThan(before.size / 2)
  for (const [key, guid] of kept) expect(after.get(key), key).toBe(guid)
})

test('polygon and circle apertures void the host; a closed ring has one closing edge; a no-cut window has no void', async () => {
  const f = colosseumBay()
  f.doc.transact({ origin: 'local' }, (tx) => {
    tx.deleteNode(f.window.id)
    tx.deleteNode(f.door.id)
  })
  const bare = (id: string, position: Vec3) =>
    cutOpening(f.doc, { id, ...onFront(f.plate.id, position), shape: { kind: 'none' } }).node
  const polygon = bare('element_polygon', [-2, 1, 0])
  const circle = bare('element_circle', [2, 2, 0])
  const ring: [number, number][] = [
    [-0.5, 0],
    [0.5, 0],
    [0, 1],
    [-0.5, 0],
  ]
  f.doc.transact({ origin: 'local' }, (tx) => {
    tx.updateNode(polygon.id, { aperture: { kind: 'polygon', ring } })
    tx.updateNode(circle.id, { aperture: { kind: 'circle', center: [0, 0], radius: 0.5 } })
  })
  const noCut = cutOpening(f.doc, {
    id: 'element_nocut',
    ...onFront(f.plate.id, [0, 3, 0]),
    cutMode: 'none',
    typeId: f.windowType.id,
  }).node
  read(await cold(f.doc), (model, products) => {
    expect(rel(model, 'voids')).toEqual(
      [circle, polygon].map((n) => [tag(f.plate.id), [tag(n.id)]]),
    )
    expect(rel(model, 'fills')).toEqual([])
    expect(products.has(tag(noCut.id))).toBe(true)
    for (const [id, profileType] of [
      [circle.id, WebIFC.IFCCIRCLEPROFILEDEF],
      [polygon.id, WebIFC.IFCARBITRARYCLOSEDPROFILEDEF],
    ] as const) {
      const product = products.get(tag(id))
      const body = bodyType(model, product)
      expect(body.RepresentationType.value).toBe('SweptSolid')
      const profile = api.GetLine(model, api.GetLine(model, body.Items[0].value).SweptArea.value)
      expect(profile.type).toBe(profileType)
      if (profileType === WebIFC.IFCCIRCLEPROFILEDEF) expect(profile.Radius.value).toBe(0.5)
      else {
        const points = api.GetLine(model, profile.OuterCurve.value).Points
        expect(points).toHaveLength(4)
        expect(points[0].value).toBe(points[3].value)
      }
    }
  })
})

test.each(['air-terminal', 'duct-segment', 'plate', 'window', 'door'] as const)(
  '%s through cutters keep a void under the host placement and shape-less fills sit in the opening',
  (bimClass) => {
    const f = plateFixture()
    const filled = bimClass === 'window' || bimClass === 'door'
    const child = cutOpening(f.doc, {
      id: 'element_cut',
      ...onFront(f.host.id),
      bimClass,
      shape: filled ? { kind: 'none' } : recipe('box'),
    }).node
    read(
      warm(f.doc),
      (model, products) => {
        const product = products.get(tag(child.id))
        const opening = products.get(`${tag(child.id)}:opening`)
        expect(rel(model, 'voids')).toEqual([[tag(f.host.id), [`${tag(child.id)}:opening`]]])
        expect(rel(model, 'fills')).toEqual(
          filled ? [[`${tag(child.id)}:opening`, [tag(child.id)]]] : [],
        )
        expect(placedIn(model, opening)).toBe(products.get(tag(f.host.id)).ObjectPlacement.value)
        if (filled) {
          expect(product.Representation).toBeNull()
          expect(placedIn(model, product)).toBe(opening.ObjectPlacement.value)
        }
      },
      false,
    )
  },
)

test('all 126 classes produce schema-correct IFC4 products with reported IFC4.3 proxy substitutions', () => {
  const f = plateFixture()
  expect(Object.keys(ELEMENT_CLASSES)).toHaveLength(126)
  for (const bimClass of Object.keys(ELEMENT_CLASSES) as ElementLike['bimClass'][]) {
    const id = `element_${bimClass}`
    if (bimClass === 'opening-element')
      cutOpening(f.doc, { id, ...onFront(f.host.id), shape: { kind: 'none' } })
    else placeElement(f.doc, { id, bimClass, containedIn: f.level.id, shape: recipe('box') })
  }
  const result = warm(f.doc)
  expect(result.summary.skipped).toEqual([])
  read(
    result,
    (_, products) => {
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
    },
    false,
  )
  expect(result.summary.elements.IFCBUILDINGELEMENTPROXY).toBe(13)
  expect((result.summary as any).substitutions).toHaveLength(12)
})

test.each([
  ['rack hall', rackHall],
  ['Colosseum bay', colosseumBay],
] as const)(
  'version-2 %s retains geometry hashes and IFC bytes after the class upgrade',
  (_name, build) => {
    const current = build().doc
    const saved = current.snapshot()
    const legacy = {
      ...saved,
      familyVersions: { element: 2 },
      nodes: Object.fromEntries(
        Object.entries(saved.nodes).map(([id, node]) => [
          id,
          isElementNode(node) ? { ...node, type: 'element', bimClass: bimClassOf(node) } : node,
        ]),
      ),
    }
    const upgraded = normalizeScene(legacy, { strict: true })
    if (_name === 'rack hall') {
      expect(
        Object.values(legacy.nodes).filter((n) => n.type === 'element' && n.bimClass === 'slab')
          .length,
      ).toBeGreaterThan(0)
      expect(upgraded.report.heldElements).toBe(0)
      expect(upgraded.scene.nodes.element_floor).toMatchObject({
        type: 'slab',
        typeId: 'element-type_floor',
      })
      expect(upgraded.scene.nodes.element_floor).not.toHaveProperty('polygon')
    } else {
      expect(upgraded.report.heldElements).toBe(0)
      const windows = Object.values(legacy.nodes).filter(
        (n) => n.type === 'element' && n.bimClass === 'window',
      )
      expect(windows.length).toBeGreaterThan(0)
      for (const window of windows)
        expect(upgraded.scene.nodes[window.id]).toMatchObject({ type: 'window', id: window.id })
    }
    const loaded = new SceneDocument(upgraded.scene as ReturnType<SceneDocument['snapshot']>)
    const before = createBuiltinGeometryBuilder(saved.nodes)
    const after = createBuiltinGeometryBuilder(loaded.view().nodes)
    for (const node of Object.values(saved.nodes)) {
      if (!isElementNode(node)) continue
      expect(after(loaded.get(node.id)!)?.geometryHash).toBe(before(node)?.geometryHash)
    }
    expect(warm(loaded).ifc).toBe(warm(current).ifc)
    expect(loaded.roots()).toEqual(current.roots())
  },
)
