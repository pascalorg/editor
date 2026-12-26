import { expect, test } from 'bun:test'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  type Assembly,
  BeamNode,
  ColumnNode,
  defineElementType,
  linkElementType,
  overrideElementBuildUp,
  type ProfileSet,
  placeElement,
  RoofNode,
  RoofSegmentNode,
  SceneDocument,
  SlabNode,
  updateElementType,
  WallNode,
} from '@pascal-app/core'
import { createBuiltinGeometryBuilder } from '@pascal-app/nodes/geometry'
import { convertIfcToPascal, convertIfcToPascalWithReport } from '../src'
import { buildIfcExport } from '../src/export'
import { base, recipe } from './export-general-fragments'
import { expectWellFormedStep } from './export-step-check'
import { IfcBuilder, rectangle } from './ifc-builder'

const wasmPath = `${dirname(fileURLToPath(import.meta.resolve('web-ifc')))}/`
const layers = (thickness: number): Assembly => ({
  layers: [
    { role: 'insulation', id: 'batts', thickness: 0.0525, material: 'wool' },
    { role: 'structure', id: 'stud', thickness, core: true, material: 'timber' },
  ],
})
const rolled = { width: 0.175, depth: 0.23, web: 0.007, flange: 0.012, material: 'steel' }
const section: ProfileSet = { kind: 'HEB', ...rolled }
const write = (doc: SceneDocument) => {
  const nodes = doc.view().nodes
  return buildIfcExport({ nodes, buildGeometry: createBuiltinGeometryBuilder(nodes) }).ifc
}
async function read(ifc: string) {
  expectWellFormedStep(ifc)
  const scene = await convertIfcToPascal(new TextEncoder().encode(ifc), undefined, { wasmPath })
  return new SceneDocument({ collections: {}, materials: {}, installedPlugins: [], ...scene })
}
test('IFC type materials are editable after two conversions and keep occurrence overrides', async () => {
  const { doc, level } = base(),
    parentId = level.id
  const a = WallNode.parse({ parentId, start: [0, 0], end: [3, 0] })
  const b = WallNode.parse({ parentId, start: [0, 4], end: [3, 4] })
  const beam = BeamNode.parse({ parentId, start: [0, 1], end: [3, 1] })
  const column = ColumnNode.parse({ parentId, position: [0, 0, 1] })
  const slab = SlabNode.parse({
    parentId,
    polygon: [
      [0, 0],
      [4, 0],
      [4, 5],
      [0, 5],
    ],
  })
  doc.transact({ origin: 'local', history: 'record' }, (tx) =>
    tx.createNodes([a, b, beam, column, slab].map((node) => ({ node }))),
  )
  const ids = []
  for (const n of [a, slab, beam, column]) {
    const type = defineElementType(doc, {
      bimClass: n.type,
      shape: n.shapeSource,
      ...('width' in n ? { profileSet: section } : { layerSet: layers(0.14) }),
    }).node
    ids.push(type.id)
    linkElementType(doc, n.id, type.id)
  }
  linkElementType(doc, b.id, ids[0]!)
  overrideElementBuildUp(doc, b.id, { layerSet: layers(0.11) })
  const first = write(doc)
  expect(first).toContain('IFCMATERIALPROFILESET(')
  const imported = await read(first)
  for (const id of ids.slice(0, 2))
    expect(imported.get(id)).toMatchObject({ layerSet: layers(0.14) })
  for (const id of ids.slice(2)) expect(imported.get(id)).toMatchObject({ profileSet: section })
  updateElementType(imported, ids[0]!, { layerSet: layers(0.18) })
  updateElementType(imported, ids[2]!, { profileSet: { ...section, flange: 0.015 } })
  const again = await read(write(imported))
  expect(again.get(a.id)).toMatchObject({ assembly: layers(0.18), typeId: ids[0] })
  expect(again.get(b.id)).toMatchObject({ assembly: layers(0.11), typeId: ids[0] })
  expect(again.get(beam.id)).toMatchObject({ section: { ...section, flange: 0.015 } })
  expect(again.get(column.id)).toMatchObject({ section })
})
test('IFC profile entities round trip in metres, including hollow sections and an arched member', async () => {
  const { doc, level } = base()
  const sections: ProfileSet[] = [
    ...(['I', 'W', 'HEB', 'T', 'C'] as const).map((kind) => ({ kind, ...rolled })),
    { kind: 'RHS', width: 0.2, depth: 0.3, thickness: 0.006 },
    { kind: 'CHS', diameter: 0.12, thickness: 0.006 },
    { kind: 'L', width: 0.15, depth: 0.1, thickness: 0.008 },
    {
      kind: 'polygon',
      points: [
        [0, 0],
        [0.2, 0],
        [0.1, 0.15],
      ],
    },
  ]
  const types = sections.map((profileSet, i) => {
    const type = defineElementType(doc, {
      bimClass: 'member',
      shape: recipe('extruded-profile'),
      profileSet,
    }).node
    placeElement(doc, {
      typeId: type.id,
      containedIn: level.id,
      position: [i * 5, 0, 0],
      params: { span: 4, rise: 1.25 },
    })
    return type
  })
  const imported = await read(write(doc))
  for (const type of types)
    expect(imported.get(type.id)).toMatchObject({ profileSet: type.profileSet })
  expect(imported.byKind('member')).toHaveLength(sections.length)
  expect(write(imported)).toContain('IFCMATERIALPROFILESET(')
})

test('an equal override stays pinned and an independent wall retains its full assembly', async () => {
  const { doc, level } = base()
  const assembly = { ...layers(0.14), cavityInsulation: 'R21' }
  const wall = (z: number) =>
    WallNode.parse({ parentId: level.id, start: [0, z], end: [4, z], thickness: 0.1925, assembly })
  const a = wall(0),
    b = wall(3)
  doc.transact({ origin: 'local', history: 'record' }, (tx) =>
    tx.createNodes([{ node: a }, { node: b }]),
  )
  const type = defineElementType(doc, {
    bimClass: 'wall',
    shape: a.shapeSource,
    layerSet: layers(0.14),
  }).node
  linkElementType(doc, a.id, type.id)
  overrideElementBuildUp(doc, a.id, { layerSet: assembly })
  const imported = await read(write(doc))
  updateElementType(imported, type.id, { layerSet: layers(0.21) })
  expect(imported.get(a.id)).toMatchObject({ layerSet: assembly, assembly })
  expect(imported.get(b.id)).toMatchObject({ assembly })
  expect(imported.get(b.id)).not.toHaveProperty('layerSet')
})

test('a roof keeps its shared covering and deck across IFC edits', async () => {
  const { doc, level } = base()
  const roof = RoofNode.parse({ parentId: level.id })
  const plane = RoofSegmentNode.parse({ parentId: roof.id, containedIn: level.id })
  doc.transact({ origin: 'local', history: 'record' }, (tx) =>
    tx.createNodes([{ node: roof }, { node: plane }]),
  )
  const stack = (thickness: number): Assembly => ({
    layers: [
      { id: 'tile', role: 'covering', thickness },
      { id: 'deck', role: 'deck', thickness: 0.1, core: true },
    ],
  })
  const type = defineElementType(doc, {
    bimClass: 'roof',
    shape: roof.shapeSource,
    layerSet: stack(0.025),
  }).node
  linkElementType(doc, roof.id, type.id)
  const imported = await read(write(doc))
  expect(imported.get(type.id)).toMatchObject({ layerSet: stack(0.025) })
  updateElementType(imported, type.id, { layerSet: stack(0.04) })
  const again = await read(write(imported))
  expect(again.get(roof.id)).toMatchObject({ typeId: type.id, assembly: stack(0.04) })
  expect(again.get(plane.id)).toMatchObject({ shingleThickness: 0.04 })
})

test('foreign layer quantities cannot move or resize a measured slab or wall', async () => {
  const b = new IfcBuilder()
  const walls = [0.2, 0.1, 0.3].map(
    (width, i) =>
      b.wall({ start: [0, 5 * i], end: [4, 5 * i], low: -width / 2, high: width / 2 }).wall,
  )
  const a = b.slab('A', rectangle(10, 0, 14, 4), 0, 0.2)
  const c = b.slab('B', rectangle(20, 0, 24, 4), 1, 0.2)
  const type = b.entity("IFCWALLTYPE('0000000000000000000001',$,'Shared',$,$,$,$,$,$,.STANDARD.)")
  b.entity(
    "IFCRELDEFINESBYTYPE('0000000000000000000002',$,$,$,(" +
      walls.map((id) => `#${id}`).join(',') +
      '),#' +
      type +
      ')',
  )
  const material = b.entity("IFCMATERIAL('Body',$,$)")
  const set = (owner: number, t: string) => {
    const layer = b.entity(`IFCMATERIALLAYER(#${material},${t},$,$,$,$,$)`)
    const set = b.entity(`IFCMATERIALLAYERSET((#${layer}),'Stack',$)`)
    b.entity(
      "IFCRELASSOCIATESMATERIAL('" +
        String(owner).padStart(22, '0') +
        "',$,$,$,(#" +
        owner +
        '),#' +
        set +
        ')',
    )
  }
  set(type, '0.3')
  set(a, '0.3')
  set(c, '0.1')
  const { scene, report } = await convertIfcToPascalWithReport(
    new TextEncoder().encode(b.toString()),
    undefined,
    { wasmPath },
  )
  const doc = new SceneDocument({ collections: {}, materials: {}, installedPlugins: [], ...scene })
  const find = (id: number) =>
    Object.values(doc.snapshot().nodes).find((n) => n.metadata?.expressID === id)
  expect(find(a)).toMatchObject({ elevation: 0, thickness: 0.2 })
  expect(find(c)).toMatchObject({ elevation: 1 })
  expect(doc.byKind('slab').every((s) => Math.abs(s.thickness - 0.2) < 1e-6)).toBe(true)
  expect(report.materialMismatches).toHaveLength(4)
  expect(find(a)?.metadata?.ifcLayerSet).toMatchObject({ layers: [{ thickness: 0.3 }] })
  const [definition] = doc.byKind('element-type')
  updateElementType(doc, definition!.id, { layerSet: layers(0.4) })
  for (const [i, width] of [0.2, 0.1, 0.4525].entries())
    expect(find(walls[i]!)).toMatchObject({ thickness: width })
})

test('exterior reference, backing and every layer detail survive two IFC trips without pinning a follower', async () => {
  const { doc, level } = base()
  const wall = WallNode.parse({
    parentId: level.id,
    start: [0, 0],
    end: [4, 0],
    frontSide: 'interior',
    backSide: 'exterior',
  })
  const floor = SlabNode.parse({
    parentId: level.id,
    polygon: [
      [0, 0],
      [4, 0],
      [4, 4],
      [0, 4],
    ],
    elevation: 1,
  })
  doc.transact({ origin: 'local', history: 'record' }, (tx) =>
    tx.createNodes([{ node: wall }, { node: floor }]),
  )
  const stack: Assembly = {
    face: 'exterior',
    presetId: 'p1',
    cavityInsulation: 'R21',
    layers: [
      {
        id: 'brick',
        role: 'covering',
        thickness: 0.1,
        material: 'brick',
        returns: true,
        slot: 'ext',
        display: 'finished',
      },
      {
        id: 'stud',
        role: 'structure',
        core: true,
        thickness: 0.14,
        spacing: 0.4,
        material: 'wood',
      },
      { id: 'gyp', role: 'lining', thickness: 0.013, material: 'drywall' },
    ],
    backing: [{ id: 'bk', role: 'insulation', thickness: 0.05, inset: 0.1 }],
  }
  const type = defineElementType(doc, {
    bimClass: 'wall',
    shape: wall.shapeSource,
    layerSet: stack,
  }).node
  linkElementType(doc, wall.id, type.id)
  overrideElementBuildUp(doc, floor.id, { layerSet: stack })
  const first = await read(write(doc))
  const again = await read(write(first))
  expect(again.get(type.id)).toMatchObject({ layerSet: stack })
  expect(again.get(wall.id)).toMatchObject({
    frontSide: 'interior',
    backSide: 'exterior',
    assembly: stack,
  })
  expect(again.get(wall.id)).not.toHaveProperty('layerSet')
  expect(again.get(floor.id)).toMatchObject({ layerSet: stack, assembly: stack, elevation: 1 })
  updateElementType(again, type.id, { layerSet: layers(0.32) })
  expect(again.get(wall.id)).toMatchObject({ assembly: layers(0.32) })
})

test('a nominal hollow profile cannot replace a different measured column body', async () => {
  const b = new IfcBuilder()
  const rect = b.entity('IFCRECTANGLEPROFILEDEF(.AREA.,$,$,0.2,0.4)')
  const solid = b.entity(`IFCEXTRUDEDAREASOLID(#${rect},#6,#3,3.)`)
  const rep = b.entity(`IFCSHAPEREPRESENTATION(#8,'Body','SweptSolid',(#${solid}))`)
  const body = b.entity(`IFCPRODUCTDEFINITIONSHAPE($,$,(#${rep}))`)
  const col = b.entity(
    `IFCCOLUMN('0000000000000000000090',$,'Measured',$,$,#32,#${body},$,.COLUMN.)`,
  )
  b.entity(`IFCRELCONTAINEDINSPATIALSTRUCTURE('0000000000000000000091',$,$,$,(#${col}),#33)`)
  const hollow = b.entity('IFCRECTANGLEHOLLOWPROFILEDEF(.AREA.,$,$,0.8,0.9,0.02,$,$)')
  const profile = b.entity(`IFCMATERIALPROFILE($,$,$,#${hollow},$,$)`)
  const set = b.entity(`IFCMATERIALPROFILESET($,$,(#${profile}),$)`)
  b.entity(`IFCRELASSOCIATESMATERIAL('0000000000000000000092',$,$,$,(#${col}),#${set})`)
  const scene = await convertIfcToPascal(new TextEncoder().encode(b.toString()), undefined, {
    wasmPath,
  })
  const doc = new SceneDocument({ collections: {}, materials: {}, installedPlugins: [], ...scene })
  const [column] = doc.byKind('column')
  expect([column!.width, column!.depth].sort()).toEqual([0.2, 0.4])
  expect(column!.section).toBeUndefined()
  expect(column!.metadata.ifcProfileSet).toMatchObject({ kind: 'RHS', width: 0.8 })
})

test('manual native dimensions stay independent of live types after IFC and resume on request', async () => {
  const { doc, level } = base()
  const parentId = level.id
  const wall = WallNode.parse({ parentId, start: [0, 0], end: [4, 0] })
  const slab = SlabNode.parse({
    parentId,
    polygon: [
      [0, 0],
      [4, 0],
      [4, 4],
      [0, 4],
    ],
    elevation: 1,
  })
  const column = ColumnNode.parse({ parentId })
  const roof = RoofNode.parse({ parentId })
  const plane = RoofSegmentNode.parse({ parentId: roof.id, containedIn: parentId })
  const parts = [wall, slab, column, roof]
  const local = { origin: 'local', history: 'record' } as const
  doc.transact(local, (tx) => tx.createNodes([...parts, plane].map((node) => ({ node }))))
  const types = parts.map((node) => {
    const type = defineElementType(doc, {
      bimClass: node.type,
      shape: node.shapeSource,
      ...(node === column ? { profileSet: section } : { layerSet: layers(0.14) }),
    }).node
    linkElementType(doc, node.id, type.id)
    return type
  })
  doc.transact(local, (tx) => {
    tx.updateNode(wall.id, { thickness: 0.32 })
    tx.updateNode(slab.id, { thickness: 0.17 })
    tx.updateNode(column.id, { width: 0.4 })
    tx.updateNode(plane.id, { deckThickness: 0.19 })
  })
  const imported = await read(write(doc))
  for (const type of types)
    updateElementType(
      imported,
      type.id,
      type.layerSet ? { layerSet: layers(0.25) } : { profileSet: { ...section, width: 0.3 } },
    )
  expect(imported.get(wall.id)).toMatchObject({ thickness: 0.32, layerSet: null })
  expect(imported.get(slab.id)).toMatchObject({ thickness: 0.17, elevation: 1, layerSet: null })
  expect(imported.get(column.id)).toMatchObject({ width: 0.4, profileSet: null })
  expect(imported.get(plane.id)).toMatchObject({ deckThickness: 0.19, layerSet: null })
  overrideElementBuildUp(imported, plane.id, { layerSet: null })
  expect(imported.get(plane.id)).toMatchObject({ deckThickness: 0.3025 })
})
