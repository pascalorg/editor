import { expect, test } from 'bun:test'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as P from '@pascal-app/core'
import * as IFC from 'web-ifc'
import { convertIfcToPascal } from '../src'
import { exportNodes, record, scene } from './export-kinds-helpers'

const wasmPath = `${dirname(fileURLToPath(import.meta.resolve('web-ifc')))}/`
const bytes = (source: string) => new TextEncoder().encode(source)

test('service products and site survive IFC read, edit and re-export without joining coincident free ends', async () => {
  const s = scene()
  const site = s.root(P.SiteNode, {
    parcel: { lotArea: 125.75 },
    sightTriangle: 4.5,
    contourInterval: 0.1524,
  })
  const building = s.at(site, P.BuildingNode)
  const level = s.at(building, P.LevelNode)
  const a = s.at(level, P.PipeSegmentNode, {
    path: [
      [0, 1, 0],
      [1, 1, 0],
    ],
    diameter: 0.0762,
  })
  const b = s.at(level, P.PipeSegmentNode, {
    path: [
      [1, 1, 0],
      [2, 1, 0],
    ],
    diameter: 0.0762,
  })
  const c = s.at(level, P.PipeSegmentNode, {
    path: [
      [2, 1, 0],
      [3, 1, 0],
    ],
    diameter: 0.0762,
  })
  const duct = s.at(level, P.DuctSegmentNode, {
    path: [
      [0, 2, 1],
      [3, 2, 1],
    ],
    shape: 'rect',
    seamDetail: true,
    roll: 0.3,
  })
  const bend = s.at(level, P.DuctFittingNode, { position: [4, 1, 1], angle: 45, width2: 0.4572 })
  s.at(level, P.PipeFittingNode, { position: [5, 1, 1] })
  s.at(level, P.PipeTrapNode, { position: [6, 1, 1] })
  s.at(level, P.DuctTerminalNode, { position: [7, 1, 1] })
  s.at(level, P.HvacEquipmentNode, { position: [8, 1, 1] })
  s.at(level, P.LinesetNode, {
    path: [
      [0, 1, 2],
      [3, 1, 2],
    ],
  })
  s.at(level, P.LiquidLineNode, {
    path: [
      [0, 1, 3],
      [3, 1, 3],
    ],
  })
  const nodes = record(s.nodes)
  for (const patch of P.setPortLink((id) => nodes[id], a.id, 'end', b.id, 'start', 'linked'))
    Object.assign(nodes[patch.id]!, patch.data)
  const { result, byTag } = await exportNodes(nodes)
  const api = new IFC.IfcAPI()
  api.SetWasmPath(wasmPath, true)
  await api.Init()
  const model = api.OpenModel(bytes(result.ifc))
  try {
    expect(api.GetLineIDsWithType(model, IFC.IFCRELCONNECTSPORTS).size()).toBe(1)
    expect(api.GetLineIDsWithType(model, IFC.IFCDISTRIBUTIONPORT).size()).toBe(
      s.nodes.filter(P.isPortNode).reduce((n, node) => n + (P.corePorts(node)?.length ?? 0), 0),
    )
    expect(api.GetLineIDsWithType(model, IFC.IFCPIPESEGMENT).size()).toBe(5)
    expect(api.GetLineIDsWithType(model, IFC.IFCDUCTSEGMENT).size()).toBe(1)
    expect(api.GetLineIDsWithType(model, IFC.IFCPIPEFITTING).size()).toBe(2)
    expect(api.GetLineIDsWithType(model, IFC.IFCDUCTFITTING).size()).toBe(1)
    expect(api.GetLineIDsWithType(model, IFC.IFCAIRTERMINAL).size()).toBe(1)
    expect(api.GetLineIDsWithType(model, IFC.IFCUNITARYEQUIPMENT).size()).toBe(1)
  } finally {
    api.CloseModel(model)
    api.Dispose()
  }
  const imported = await convertIfcToPascal(bytes(result.ifc), undefined, { wasmPath })
  expect(imported.nodes[site.id]).toMatchObject({
    parcel: { lotArea: 125.75 },
    sightTriangle: 4.5,
    contourInterval: 0.1524,
  })
  for (const source of s.nodes.filter(P.isPortNode)) {
    const target = imported.nodes[source.id]!
    expect(target).toMatchObject({
      type: source.type,
      shapeSource: source.shapeSource,
      links: source.links ?? [],
      containedIn: level.id,
    })
    const canonicalPorts = (node: P.AnyNode) =>
      JSON.parse(
        JSON.stringify(P.corePorts(node), (_, value) =>
          typeof value === 'number' ? Number(value.toFixed(12)) : value,
        ),
      )
    expect(canonicalPorts(target)).toEqual(canonicalPorts(source))
  }
  expect(imported.nodes[bend.id]).toMatchObject({ angle: 45, width2: 0.4572 })
  expect(imported.nodes[duct.id]).toMatchObject({ roll: 0.3, seamDetail: true, shape: 'rect' })
  Object.assign(imported.nodes[c.id]!, { diameter: 0.1016 })
  const next = await exportNodes(imported.nodes)
  for (const source of s.nodes.filter(P.isPortNode)) {
    if (source.id === c.id) continue
    const before = byTag.get(source.id)!
    const after = next.byTag.get(source.id)!
    for (const bound of ['min', 'max'] as const)
      for (const i of [0, 1, 2])
        expect(Math.abs(before[bound][i]! - after[bound][i]!)).toBeLessThan(0.001)
  }
  const again = await convertIfcToPascal(bytes(next.result.ifc), undefined, { wasmPath })
  expect(again.nodes[c.id]).toMatchObject({ diameter: 0.1016, links: [] })
  expect(again.nodes[b.id]).toMatchObject({ links: b.links })
})
