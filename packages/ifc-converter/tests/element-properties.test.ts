import { beforeAll, describe, expect, test } from 'bun:test'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AnyNode } from '@pascal-app/core'
import * as WebIFC from 'web-ifc'
import { buildIfcExport } from '../src/export'
import { convertIfcToPascalWithReport } from '../src/index'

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
          Pset_MutinyBIM_Wall: { FireRating: 'REI60', IsLoadBearing: true, UValue: 0.24 },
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
        ifcQuantities: { Qto_SpaceBaseQuantities: { NetFloorArea: { value: 99, kind: 'area' } } },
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
    // One set per space, and it is the computed one (12 m²), not the stored 99.
    expect((ifc.match(/Qto_SpaceBaseQuantities/g) ?? []).length).toBe(1)
    expect(ifc).toContain('IFCQUANTITYAREA')
    expect(ifc).toContain('NetFloorArea')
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
      FireRating: 'REI60',
      IsLoadBearing: true,
      UValue: 0.24,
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
      ifcPsets: { Pset_WallCommon: { FireRating: 'REI60', IsExternal: false } },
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
