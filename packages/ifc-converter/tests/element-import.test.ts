import { expect, test } from 'bun:test'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { type ColumnNode, ElementTypeNode, elementBaseKinds } from '@pascal-app/core'
import { normalizeScene } from '@pascal-app/core/scene-migrations'
import * as IFC from 'web-ifc'
import { convertIfcToPascal, convertIfcToPascalWithReport } from '../src'
import { exportSceneToIfc } from '../src/export'
import { columnScene } from './export-scenes'

const wasmPath = `${dirname(fileURLToPath(import.meta.resolve('web-ifc')))}/`
const bytes = (text: string) => new TextEncoder().encode(text)
test('IFC fixture activation indexes a real type and writes editable occurrences once', async () => {
  const elementBase = elementBaseKinds('column')
  const nodes = columnScene()
  const legacy = exportSceneToIfc({ nodes })
  const off = await convertIfcToPascal(bytes(legacy), undefined, { wasmPath, elementBase: {} })
  expect(off.nodes.column_rect).not.toHaveProperty('shapeSource')
  expect(off).not.toHaveProperty('familyVersions')
  const columns = [...legacy.matchAll(/#(\d+)=\s*IFCCOLUMN\(/g)].map((match) => `#${match[1]}`)
  expect(columns).toHaveLength(2)
  const typed = legacy.replace(
    /ENDSEC;\s*END-ISO-10303-21;/,
    `#8000=IFCCOLUMNTYPE('0gYJiLQnD3CO1LmXsIG4Ri',$,'Steel',$,$,$,$,'element-type_steel',$,.COLUMN.);
#8001=IFCRELDEFINESBYTYPE('1gYJiLQnD3CO1LmXsIG4Ri',$,$,$,(${columns[0]}),#8000);
ENDSEC;
END-ISO-10303-21;`,
  )
  const scene = await convertIfcToPascal(bytes(typed), undefined, { wasmPath, elementBase })
  expect(scene.familyVersions?.column).toBe(4)
  expect(scene.nodes['element-type_steel']).toMatchObject({
    type: 'element-type',
    bimClass: 'column',
    shapeSource: { kind: 'native', recipeId: 'column' },
  })
  const column = scene.nodes.column_rect as ColumnNode
  expect(column).toMatchObject({
    shapeSource: { kind: 'native', recipeId: 'column' },
    containedIn: column.parentId,
    typeId: 'element-type_steel',
  })
  expect(JSON.stringify(normalizeScene(scene, { elementBase }).scene)).toEqual(
    JSON.stringify(scene),
  )
  column.height = 3.125
  Object.assign(column, { mark: 'C-001' })
  const output = exportSceneToIfc({ nodes: scene.nodes, elementBase })
  const api = new IFC.IfcAPI()
  api.SetWasmPath(wasmPath, true)
  await api.Init()
  const model = api.OpenModel(bytes(output))
  try {
    expect(api.GetLineIDsWithType(model, IFC.IFCCOLUMN).size()).toBe(2)
    expect(api.GetLineIDsWithType(model, IFC.IFCCOLUMNTYPE).size()).toBe(1)
    expect(api.GetLineIDsWithType(model, IFC.IFCRELDEFINESBYTYPE).size()).toBe(1)
  } finally {
    api.CloseModel(model)
  }
  const again = await convertIfcToPascal(bytes(output), undefined, { wasmPath, elementBase })
  expect(again.nodes.column_rect).toMatchObject({
    height: 3.125,
    mark: 'C-001',
    typeId: 'element-type_steel',
    shapeSource: { kind: 'native', recipeId: 'column' },
  })
})

test('unhosted IFC windows retain unsupported solids as reported general window meshes', async () => {
  const source = exportSceneToIfc({ nodes: columnScene() })
    .replaceAll('=IFCCOLUMN(', '=IFCWINDOW(')
    .replaceAll(',.COLUMN.);', ',$,$,.WINDOW.,.NOTDEFINED.,$);')
  const elementBase = elementBaseKinds('window')
  const { scene, report } = await convertIfcToPascalWithReport(bytes(source), undefined, {
    wasmPath,
    elementBase,
  })
  expect(report.meshFallbacks).toHaveLength(2)
  const windows = Object.values(scene.nodes).filter((node) => node.type === 'window')
  expect(windows).toHaveLength(2)
  for (const node of windows) {
    expect(node).toMatchObject({
      containedIn: node.parentId,
      shapeSource: { kind: 'mesh', plainGeometry: { parts: expect.any(Array) } },
    })
    expect(node).not.toHaveProperty('operationState')
  }
  expect(JSON.stringify(normalizeScene(scene, { elementBase }).scene)).toEqual(
    JSON.stringify(scene),
  )
})

test('IFC4 door and window types include their operation fields and voids use a valid type product', async () => {
  const nodes = columnScene()
  for (const bimClass of ['door', 'window', 'opening-element'] as const) {
    const id = `element-type_${bimClass}`
    nodes[id] = {
      ...ElementTypeNode.parse({ id, bimClass, shapeSource: { kind: 'none' } }),
      shapeSource: { kind: 'native', recipeId: bimClass },
    } as unknown as ElementTypeNode
  }
  const output = exportSceneToIfc({ nodes, elementBase: elementBaseKinds('door', 'window') })
  const api = new IFC.IfcAPI()
  api.SetWasmPath(wasmPath, true)
  await api.Init()
  const model = api.OpenModel(bytes(output))
  try {
    for (const [entity, field] of [
      [IFC.IFCDOORTYPE, 'OperationType'],
      [IFC.IFCWINDOWTYPE, 'PartitioningType'],
    ] as const) {
      const ids = api.GetLineIDsWithType(model, entity)
      expect(ids.size()).toBe(1)
      expect(api.GetRawLineData(model, ids.get(0)).arguments).toHaveLength(13)
      expect(api.GetLine(model, ids.get(0))[field].value).toBe('NOTDEFINED')
    }
    expect(output).not.toContain('IFCOPENINGELEMENTTYPE(')
    const products = api.GetLineIDsWithType(model, IFC.IFCTYPEPRODUCT)
    expect(products.size()).toBe(1)
    expect(api.GetLine(model, products.get(0)).Tag.value).toBe('element-type_opening-element')
  } finally {
    api.CloseModel(model)
  }
})
