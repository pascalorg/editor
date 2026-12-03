import { beforeAll, describe, expect, test } from 'bun:test'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AnyNode } from '@pascal-app/core'
import * as WebIFC from 'web-ifc'
import { buildIfcExport } from '../src/export'
import { convertIfcToPascalWithReport } from '../src/index'
import { IfcBuilder } from './ifc-builder'

const wasmPath = `${dirname(fileURLToPath(import.meta.resolve('web-ifc')))}/`
const api = new WebIFC.IfcAPI()

beforeAll(async () => {
  api.SetWasmPath(wasmPath, true)
  await api.Init()
})

const level = (id: string, index: number): AnyNode =>
  ({
    id,
    object: 'node',
    type: 'level',
    name: id,
    level: index,
    height: 2.9,
    parentId: null,
    children: [],
    visible: true,
    metadata: {},
  }) as unknown as AnyNode

/** One wall carrying a MutinyBIM-style pset and a quantity, plus a derived space. */
function psetScene(): Record<string, AnyNode> {
  return {
    level_l0: level('level_l0', 0),
    wall_1: {
      id: 'wall_1',
      object: 'node',
      type: 'wall',
      name: 'W1',
      parentId: 'level_l0',
      start: [0, 0],
      end: [4, 0],
      thickness: 0.2,
      height: 2.9,
      children: [],
      visible: true,
      metadata: {
        ifcPsets: {
          Pset_MutinyBIM_Wall: {
            FireRating: { type: 'IFCLABEL', value: 'REI60' },
            IsLoadBearing: { type: 'IFCBOOLEAN', value: true },
            UValue: { type: 'IFCTHERMALTRANSMITTANCEMEASURE', value: 0.24 },
          },
        },
        ifcQuantities: { Qto_WallBaseQuantities: { Length: { value: 4, kind: 'length' } } },
      },
    } as unknown as AnyNode,
    zone_1: {
      id: 'zone_1',
      object: 'node',
      type: 'zone',
      name: 'Living',
      parentId: 'level_l0',
      polygon: [
        [0, 0],
        [4, 0],
        [4, 3],
        [0, 3],
      ],
      holes: [],
      ceilingHeight: 2.6,
      children: [],
      visible: true,
      metadata: {
        ifcDerived: 'wall-loop',
        ifcQuantities: {
          Qto_SpaceBaseQuantities: {
            NetFloorArea: { value: 99, kind: 'area' },
            NetVolume: { value: 31.2, kind: 'volume' },
          },
        },
      },
    } as unknown as AnyNode,
  }
}

type PsetRow = { name: string; props: Record<string, string | number | boolean> }

function psetsOf(ifc: string, entity: number): Map<string, PsetRow[]> {
  const modelID = api.OpenModel(new TextEncoder().encode(ifc))
  try {
    const out = new Map<string, PsetRow[]>()
    const rels = api.GetLineIDsWithType(modelID, WebIFC.IFCRELDEFINESBYPROPERTIES)
    for (let i = 0; i < rels.size(); i++) {
      const rel = api.GetLine(modelID, rels.get(i), true)
      const definition = rel.RelatingPropertyDefinition
      if (!definition || !Array.isArray(definition.HasProperties)) continue
      const name = definition.Name?.value
      if (typeof name !== 'string') continue
      const props: Record<string, string | number | boolean> = {}
      for (const property of definition.HasProperties ?? []) {
        const value = property.NominalValue?.value ?? property.NominalValue?.label
        if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
          props[property.Name?.value] = value
        }
      }
      for (const object of rel.RelatedObjects ?? []) {
        if (object.type !== entity) continue
        const list = out.get(object.GlobalId.value) ?? []
        list.push({ name, props })
        out.set(object.GlobalId.value, list)
      }
    }
    return out
  } finally {
    api.CloseModel(modelID)
  }
}

describe('property sets survive the bridge', () => {
  test('a stored pset is written verbatim and the export reports it', () => {
    const { ifc, summary } = buildIfcExport({
      nodes: psetScene(),
      projectName: 'psets',
      timestamp: new Date(Date.UTC(2026, 0, 1)),
    })
    expect(summary.psets.written).toBeGreaterThanOrEqual(1)
    expect(summary.quantities.written).toBeGreaterThanOrEqual(2)
    const walls = psetsOf(ifc, WebIFC.IFCWALL)
    const set = [...walls.values()].flat().find((row) => row.name === 'Pset_MutinyBIM_Wall')
    expect(set).toBeDefined()
    expect(set!.props).toEqual({ FireRating: 'REI60', IsLoadBearing: true, UValue: 0.24 })
  })

  test('a derived space says so in an explicit pset and keeps its NetFloorArea', () => {
    const { ifc, summary } = buildIfcExport({
      nodes: psetScene(),
      projectName: 'psets',
      timestamp: new Date(Date.UTC(2026, 0, 1)),
    })
    expect(summary.spacesDerived).toBe(1)
    const spaces = psetsOf(ifc, WebIFC.IFCSPACE)
    const rows = [...spaces.values()].flat()
    const derived = rows.find((row) => row.name === 'Pset_PascalDerived')
    expect(derived!.props.Derived).toBe(true)
    expect(derived!.props.DerivedFrom).toBe('wall-loop')
    expect(derived!.props.CountsAsArchitecturalGeometry).toBe(false)
    // 4 x 3 m polygon through the exporter's own plan mapping.
    expect(summary.quantities.netFloorArea).toBeCloseTo(12, 6)
    // One set per space: the computed members (12 m², not the stored 99), and the
    // stored members the writer does not compute.
    expect((ifc.match(/Qto_SpaceBaseQuantities/g) ?? []).length).toBe(1)
    expect(ifc).toContain("IFCQUANTITYAREA('NetFloorArea',$,$,12.,$)")
    expect(ifc).toContain("IFCQUANTITYVOLUME('NetVolume',$,$,31.2,$)")
    expect(ifc).not.toContain('99.')
  })

  test('export -> import -> export keeps the pset on the wall node', async () => {
    const first = buildIfcExport({
      nodes: psetScene(),
      projectName: 'psets',
      timestamp: new Date(Date.UTC(2026, 0, 1)),
    })
    const { scene } = await convertIfcToPascalWithReport(
      new TextEncoder().encode(first.ifc),
      undefined,
      { simplify: false, wasmPath },
    )
    const wall = Object.values(scene.nodes).find(
      (node): node is Extract<AnyNode, { type: 'wall' }> => node.type === 'wall',
    )!
    const stored = (wall.metadata as { ifcPsets?: Record<string, Record<string, unknown>> })
      .ifcPsets
    expect(stored?.Pset_MutinyBIM_Wall).toEqual({
      FireRating: { type: 'IFCLABEL', value: 'REI60' },
      IsLoadBearing: { type: 'IFCBOOLEAN', value: true },
      UValue: { type: 'IFCTHERMALTRANSMITTANCEMEASURE', value: 0.24 },
    })
    const second = buildIfcExport({
      nodes: scene.nodes,
      projectName: 'psets',
      timestamp: new Date(Date.UTC(2026, 0, 1)),
    })
    const roundTripped = [...psetsOf(second.ifc, WebIFC.IFCWALL).values()]
      .flat()
      .find((row) => row.name === 'Pset_MutinyBIM_Wall')
    expect(roundTripped!.props).toEqual({
      FireRating: 'REI60',
      IsLoadBearing: true,
      UValue: 0.24,
    })
  })

  test("a stored set merges into the writer's set of the same name", () => {
    const nodes = psetScene()
    const wall = nodes.wall_1 as unknown as Record<string, unknown>
    wall.frontSide = 'exterior'
    wall.metadata = {
      ifcPsets: {
        Pset_WallCommon: {
          FireRating: { type: 'IFCLABEL', value: 'REI60' },
          IsExternal: { type: 'IFCBOOLEAN', value: false },
        },
      },
    }
    const { ifc } = buildIfcExport({
      nodes,
      projectName: 'psets',
      timestamp: new Date(Date.UTC(2026, 0, 1)),
    })
    const sets = [...psetsOf(ifc, WebIFC.IFCWALL).values()]
      .flat()
      .filter((row) => row.name === 'Pset_WallCommon')
    expect(sets.length).toBe(1)
    // The writer's IsExternal comes from the scene and wins over the stored one.
    expect(sets[0]!.props).toEqual({ FireRating: 'REI60', IsExternal: true })
  })

  test('quantities are stored in SI units, each kind by its own project unit', async () => {
    const { ifc } = buildIfcExport({
      nodes: psetScene(),
      projectName: 'psets',
      timestamp: new Date(Date.UTC(2026, 0, 1)),
    })
    // Millimetre lengths with square-metre areas, the usual Revit unit assignment.
    const millimetres = ifc
      .replace('IFCSIUNIT(*,.LENGTHUNIT.,$,.METRE.)', 'IFCSIUNIT(*,.LENGTHUNIT.,.MILLI.,.METRE.)')
      .replace("IFCQUANTITYLENGTH('Length',$,$,4.,$)", "IFCQUANTITYLENGTH('Length',$,$,4000.,$)")
    expect(millimetres).toContain('4000.')
    const { scene } = await convertIfcToPascalWithReport(
      new TextEncoder().encode(millimetres),
      undefined,
      { simplify: false, wasmPath },
    )
    const quantities = (node: AnyNode | undefined) =>
      (node?.metadata as { ifcQuantities?: Record<string, Record<string, { value: number }>> })
        ?.ifcQuantities
    const wall = Object.values(scene.nodes).find((node) => node.type === 'wall')
    expect(quantities(wall)?.Qto_WallBaseQuantities?.Length?.value).toBeCloseTo(4, 6)
    const space = Object.values(scene.nodes).find((node) => node.type === 'zone')
    expect(quantities(space)?.Qto_SpaceBaseQuantities?.NetFloorArea?.value).toBeCloseTo(12, 6)
  })
})

const MILLIMETRES = [
  'IFCSIUNIT(*,.LENGTHUNIT.,.MILLI.,.METRE.)',
  'IFCSIUNIT(*,.AREAUNIT.,$,.SQUARE_METRE.)',
]

async function importBuilder(builder: IfcBuilder) {
  return convertIfcToPascalWithReport(new TextEncoder().encode(builder.toString()), undefined, {
    simplify: false,
    wasmPath,
  })
}

function levelOf(scene: { nodes: Record<string, AnyNode> }) {
  return Object.values(scene.nodes).find((node) => node.type === 'level')!
}

type StoredBundle = {
  ifcPsets?: Record<string, Record<string, { type: string; value: unknown }>>
  ifcQuantities?: Record<string, Record<string, { value: number; kind: string }>>
}

describe('property sets read from IFC', () => {
  test('a quantity in its own unit is not rescaled by the project unit', async () => {
    const builder = new IfcBuilder({ units: MILLIMETRES })
    const metre = builder.entity('IFCSIUNIT(*,.LENGTHUNIT.,$,.METRE.)')
    builder.defines(
      [builder.storey],
      builder.quantitySet('Qto_Test', [
        ['IFCQUANTITYLENGTH', 'Length', 4, metre],
        ['IFCQUANTITYLENGTH', 'Width', 200],
        ['IFCQUANTITYAREA', 'Area', 12],
      ]),
    )
    const { scene } = await importBuilder(builder)

    const quantities = (levelOf(scene).metadata as StoredBundle).ifcQuantities?.Qto_Test
    expect(quantities?.Length?.value).toBeCloseTo(4, 9)
    expect(quantities?.Width?.value).toBeCloseTo(0.2, 9)
    expect(quantities?.Area?.value).toBeCloseTo(12, 9)
  })

  test('a typed measure keeps its type and is written in the export unit', async () => {
    const builder = new IfcBuilder({ units: MILLIMETRES })
    const metre = builder.entity('IFCSIUNIT(*,.LENGTHUNIT.,$,.METRE.)')
    builder.defines(
      [builder.storey],
      builder.propertySet('Pset_Test', [
        ['Thickness', 'IFCLENGTHMEASURE(200.)'],
        ['Span', 'IFCLENGTHMEASURE(3.)', metre],
        ['Note', "IFCLABEL('x')"],
        ['Count', 'IFCINTEGER(3)'],
        ['__proto__', "IFCLABEL('kept')"],
      ]),
    )
    const { scene } = await importBuilder(builder)

    const set = (levelOf(scene).metadata as StoredBundle).ifcPsets?.Pset_Test
    expect(set?.Thickness).toEqual({ type: 'IFCLENGTHMEASURE', value: 0.2 })
    expect(set?.Span).toEqual({ type: 'IFCLENGTHMEASURE', value: 3 })
    expect(set?.Note).toEqual({ type: 'IFCLABEL', value: 'x' })
    expect(Object.hasOwn(set!, '__proto__')).toBe(true)

    const { ifc } = buildIfcExport({
      nodes: scene.nodes,
      timestamp: new Date(Date.UTC(2026, 0, 1)),
    })
    expect(ifc).toContain("IFCPROPERTYSINGLEVALUE('Thickness',$,IFCLENGTHMEASURE(0.2),$)")
    expect(ifc).toContain("IFCPROPERTYSINGLEVALUE('Span',$,IFCLENGTHMEASURE(3.),$)")
    expect(ifc).toContain("IFCPROPERTYSINGLEVALUE('Count',$,IFCINTEGER(3),$)")
    expect(ifc).not.toContain('IFCREAL(')
  })

  test('a relationship carrying a set of definitions attaches every one', async () => {
    const builder = new IfcBuilder()
    const first = builder.propertySet('Pset_A', [['X', "IFCLABEL('a')"]])
    const second = builder.propertySet('Pset_B', [['Y', "IFCLABEL('b')"]])
    builder.defines([builder.storey], `IFCPROPERTYSETDEFINITIONSET((#${first},#${second}))`)
    const { scene } = await importBuilder(builder)

    const psets = (levelOf(scene).metadata as StoredBundle).ifcPsets
    expect(Object.keys(psets ?? {}).sort()).toEqual(['Pset_A', 'Pset_B'])
  })

  test("a flight's property set travels with its segment and re-exports on the flight", async () => {
    const builder = new IfcBuilder()
    const { flight } = builder.stair({ at: [0, 0], width: 1.2, run: 4.2, rise: 2.9 })
    builder.defines([flight], builder.propertySet('Pset_FlightNote', [['Note', "IFCLABEL('f')"]]))
    const { scene, report } = await importBuilder(builder)

    expect(report.properties?.orphanedSets).toBe(0)
    const segment = Object.values(scene.nodes).find((node) => node.type === 'stair-segment')!
    expect((segment.metadata as StoredBundle).ifcPsets?.Pset_FlightNote?.Note?.value).toBe('f')

    const corners = [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0, 0, 0, 1, 1, 0, 1, 1, 1, 1, 0, 1, 1]
    const indices = [
      0, 1, 2, 0, 2, 3, 4, 6, 5, 4, 7, 6, 0, 4, 5, 0, 5, 1, 1, 5, 6, 1, 6, 2, 2, 6, 7, 2, 7, 3, 3,
      7, 4, 3, 4, 0,
    ]
    const { ifc } = buildIfcExport({
      nodes: scene.nodes,
      meshes: new Map([[segment.id, [{ positions: corners, indices, role: 'flight' }]]]),
      timestamp: new Date(Date.UTC(2026, 0, 1)),
    })
    const onFlights = [...psetsOf(ifc, WebIFC.IFCSTAIRFLIGHT).values()].flat()
    const onStairs = [...psetsOf(ifc, WebIFC.IFCSTAIR).values()].flat()
    expect(onFlights.find((row) => row.name === 'Pset_FlightNote')?.props).toEqual({ Note: 'f' })
    expect(onStairs.find((row) => row.name === 'Pset_FlightNote')).toBeUndefined()
  })

  test('the report records sets lost to orphaned owners even when none survive', async () => {
    const builder = new IfcBuilder()
    builder.defines([1], builder.propertySet('Pset_Project', [['Note', "IFCLABEL('p')"]]))
    const { report } = await importBuilder(builder)

    expect(report.properties).toEqual({
      psets: 0,
      quantities: 0,
      elements: 0,
      skippedProperties: 0,
      orphanedSets: 1,
    })
  })

  test("a storey's GrossHeight in its own unit sets the level height and re-exports as 4 m", async () => {
    const builder = new IfcBuilder({ units: MILLIMETRES })
    const metre = builder.entity('IFCSIUNIT(*,.LENGTHUNIT.,$,.METRE.)')
    builder.defines(
      [builder.storey],
      builder.quantitySet('Qto_BuildingStoreyBaseQuantities', [
        ['IFCQUANTITYLENGTH', 'GrossHeight', 4, metre],
      ]),
    )
    const { scene } = await importBuilder(builder)

    expect((levelOf(scene) as { height?: number }).height).toBeCloseTo(4, 9)
    const { ifc } = buildIfcExport({
      nodes: scene.nodes,
      timestamp: new Date(Date.UTC(2026, 0, 1)),
    })
    expect(ifc).toContain("IFCQUANTITYLENGTH('GrossHeight',$,$,4.,$)")
  })

  test('a measure in a unit the export does not declare is skipped, not mislabelled', async () => {
    const builder = new IfcBuilder({
      units: [...MILLIMETRES, 'IFCSIUNIT(*,.MASSUNIT.,$,.GRAM.)'],
    })
    builder.defines(
      [builder.storey],
      builder.propertySet('Pset_Test', [
        ['Mass', 'IFCMASSMEASURE(5000.)'],
        ['UValue', 'IFCTHERMALTRANSMITTANCEMEASURE(0.24)'],
      ]),
    )
    const { scene, report } = await importBuilder(builder)

    // Grams are not the kilogram a reader assumes; the U-value has no project unit, so it is SI.
    const set = (levelOf(scene).metadata as StoredBundle).ifcPsets?.Pset_Test
    expect(set?.Mass).toBeUndefined()
    expect(set?.UValue).toEqual({ type: 'IFCTHERMALTRANSMITTANCEMEASURE', value: 0.24 })
    expect(report.properties?.skippedProperties).toBe(1)
  })

  test('a derived space stays derived through import and a second export', async () => {
    const first = buildIfcExport({
      nodes: psetScene(),
      projectName: 'psets',
      timestamp: new Date(Date.UTC(2026, 0, 1)),
    })
    const { scene } = await convertIfcToPascalWithReport(
      new TextEncoder().encode(first.ifc),
      undefined,
      { simplify: false, wasmPath },
    )
    const zone = Object.values(scene.nodes).find((node) => node.type === 'zone')!
    expect((zone.metadata as { ifcDerived?: string }).ifcDerived).toBe('wall-loop')

    const second = buildIfcExport({
      nodes: scene.nodes,
      projectName: 'psets',
      timestamp: new Date(Date.UTC(2026, 0, 1)),
    })
    expect(second.summary.spacesDerived).toBe(1)
    const derived = [...psetsOf(second.ifc, WebIFC.IFCSPACE).values()]
      .flat()
      .filter((row) => row.name === 'Pset_PascalDerived')
    expect(derived.length).toBe(1)
    expect(derived[0]!.props.DerivedFrom).toBe('wall-loop')
  })
})
