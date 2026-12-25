import { expect, test } from 'bun:test'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  BeamNode,
  ColumnNode,
  defineElementType,
  isGeneralElement,
  isNativeBeam,
  placeElement,
  SlabNode,
} from '@pascal-app/core'
import { createBuiltinGeometryBuilder } from '@pascal-app/nodes/geometry'
import { convertIfcToPascal } from '../src'
import { buildIfcExport } from '../src/export'
import { base, recipe } from './export-general-fragments'

test.each(['element_platform', undefined] as const)(
  'IFC preserves structural sections, top rule and an inherited slab without inventing a polygon (%s)',
  async (id) => {
    const wasmPath = dirname(fileURLToPath(import.meta.resolve('web-ifc'))) + '/'
    const { doc, level } = base()
    const parentId = level.id
    const beam = BeamNode.parse({
      id: 'beam_header',
      parentId,
      start: [0, 1],
      end: [4, 1],
      plies: 3,
      width: 0.04,
      depth: 0.24,
      topElevation: 3.1,
    })
    const column = ColumnNode.parse({
      id: 'column_post',
      parentId,
      position: [0, 0, 1],
      width: 0.18,
      depth: 0.21,
      height: 2.86,
    })
    const slab = SlabNode.parse({
      id: 'slab_deck',
      parentId,
      polygon: [
        [0, 0],
        [5, 0],
        [5, 4],
        [0, 4],
      ],
      thickness: 0.23,
      elevation: 0.2,
    })
    doc.transact({ origin: 'local' }, (tx) => {
      for (const node of [beam, column, slab]) tx.createNode(node)
    })
    const type = defineElementType(doc, {
      id: 'element-type_platform',
      bimClass: 'slab',
      shape: recipe('extruded-slab'),
    }).node
    const floor = placeElement(doc, {
      id,
      typeId: type.id,
      containedIn: parentId,
      position: [10, 0, 0],
    }).node
    const nodes = doc.view().nodes
    const first = buildIfcExport({ nodes, buildGeometry: createBuiltinGeometryBuilder(nodes) })
    expect(first.ifc.match(/=\s*IFCBEAM\(/g)).toHaveLength(1)
    expect(first.ifc.match(/=\s*IFCCOLUMN\(/g)).toHaveLength(1)
    expect(first.ifc.match(/=\s*IFCSLAB\(/g)).toHaveLength(2)
    const imported = await convertIfcToPascal(new TextEncoder().encode(first.ifc), undefined, {
      wasmPath,
    })
    const saved = imported.nodes
    expect(saved[beam.id]).toMatchObject({
      type: 'beam',
      plies: 3,
      width: 0.04,
      depth: 0.24,
      topElevation: 3.1,
      start: [0, 1],
      end: [4, 1],
    })
    expect(saved[column.id]).toMatchObject({
      type: 'column',
      width: 0.18,
      depth: 0.21,
      height: 2.86,
      position: [0, 0, 1],
    })
    expect(saved[slab.id]).toMatchObject({
      type: 'slab',
      polygon: slab.polygon,
      thickness: 0.23,
      elevation: 0.2,
    })
    expect(saved[floor.id]).toMatchObject({ type: 'slab', typeId: type.id, position: [10, 0, 0] })
    expect(isGeneralElement(saved[floor.id])).toBe(true)
    expect(saved[floor.id]).not.toHaveProperty('polygon')
    expect(saved[type.id]).toMatchObject({ bimClass: 'slab', shapeSource: type.shapeSource })
    const edited = saved[beam.id]
    if (!isNativeBeam(edited)) throw Error('Missing editable beam')
    saved[beam.id] = { ...edited, plies: 2, topElevation: 3.5 }
    const second = buildIfcExport({
      nodes: saved,
      buildGeometry: createBuiltinGeometryBuilder(saved),
    })
    const reopened = await convertIfcToPascal(new TextEncoder().encode(second.ifc), undefined, {
      wasmPath,
    })
    expect(reopened.nodes[beam.id]).toMatchObject({
      plies: 2,
      width: 0.04,
      depth: 0.24,
      topElevation: 3.5,
    })
  },
)
