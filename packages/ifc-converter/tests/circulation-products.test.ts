import { expect, test } from 'bun:test'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as P from '@pascal-app/core'
import { convertIfcToPascal } from '../src'
import { exportNodes, record, scene } from './export-kinds-helpers'

const wasmPath = `${dirname(fileURLToPath(import.meta.resolve('web-ifc')))}/`
test('IFC preserves flight and landing order, custom rise, building shaft and served stops through edits', async () => {
  const s = scene()
  const building = s.at(s.root(P.SiteNode), P.BuildingNode)
  const level = s.at(building, P.LevelNode, { level: 0, height: 3 })
  const upper = s.at(building, P.LevelNode, { level: 1, height: 3 })
  const span = { fromLevelId: level.id, toLevelId: upper.id }
  const stair = s.at(level, P.StairNode, { ...span, totalRise: 3.1, railingMode: 'both' })
  const flight = s.at(stair, P.StairSegmentNode, { id: 'sseg_z', height: 1.3, stepCount: 8 })
  const landing = s.at(stair, P.StairSegmentNode, {
    id: 'sseg_b',
    segmentType: 'landing',
    height: 0.1,
  })
  const last = s.at(stair, P.StairSegmentNode, {
    id: 'sseg_a',
    height: 1.7,
    stepCount: 10,
    attachmentSide: 'left',
  })
  const lift = s.at(building, P.ElevatorNode, {
    ...span,
    disabledLevelIds: [upper.id],
    defaultLevelId: level.id,
    cabHeight: 2.25,
  })
  const { result, byTag } = await exportNodes(record(s.nodes))
  expect(result.summary.elements.IFCSTAIRFLIGHT).toBe(2)
  expect(byTag.get(landing.id)?.predefinedType).toBe('LANDING')
  expect(byTag.get(lift.id)?.predefinedType).toBe('ELEVATOR')
  expect(result.ifc.match(/=IFCRELREFERENCEDINSPATIALSTRUCTURE\(/g)).toHaveLength(2)
  const read = async (ifc: string) =>
    (await convertIfcToPascal(new TextEncoder().encode(ifc), undefined, { wasmPath })).nodes
  const nodes = await read(result.ifc)
  expect(nodes[stair.id]).toMatchObject({
    ...span,
    children: [flight.id, landing.id, last.id],
    totalRise: 3.1,
    railingMode: 'both',
  })
  expect(nodes[landing.id]).toMatchObject({
    height: 0.1,
    partOf: { assemblyId: stair.id },
    segmentType: 'landing',
  })
  expect(nodes[last.id]).toMatchObject({ stepCount: 10, attachmentSide: 'left' })
  expect(nodes[lift.id]).toMatchObject({
    ...span,
    disabledLevelIds: [upper.id],
    defaultLevelId: level.id,
    cabHeight: 2.25,
    parentId: building.id,
  })
  Object.assign(nodes[last.id]!, { stepCount: 11 })
  Object.assign(nodes[lift.id]!, { cabHeight: 2.4 })
  const again = await read((await exportNodes(nodes as Record<P.AnyNodeId, P.AnyNode>)).result.ifc)
  expect(again[last.id]).toMatchObject({ stepCount: 11 })
  expect(again[lift.id]).toMatchObject({ cabHeight: 2.4 })
})
