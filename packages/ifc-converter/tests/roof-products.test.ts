import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as P from '@pascal-app/core'
import { convertIfcToPascal } from '../src'
import { exportNodes, record, scene } from './export-kinds-helpers'

const wasmPath = `${dirname(fileURLToPath(import.meta.resolve('web-ifc')))}/`

test('ordered roof parts, a skylight and a curved drainage run survive IFC read, edit and re-export', async () => {
  const s = scene()
  const level = s.at(s.at(s.root(P.SiteNode), P.BuildingNode), P.LevelNode)
  const roof = s.at(level, P.RoofNode, {
    position: [3, 2.7, -1],
    rotation: 0.35,
    topMaterialPreset: 'slate',
  })
  const part = s.at(roof, P.RoofSegmentNode, { id: 'rseg_z', pitch: 33, roofType: 'gable' })
  const second = s.at(roof, P.RoofSegmentNode, {
    id: 'rseg_a',
    position: [10, 0, 0],
    pitch: 42,
    roofType: 'hip',
  })
  const light = s.at(part, P.SkylightNode, {
    roofSegmentId: part.id,
    position: [0, 1.4, 1.5],
    width: 0.91,
  })
  const window = s.at(part, P.WindowNode, {
    roofSegmentId: part.id,
    roofFace: 'left',
    position: [0, 1.1, 0],
    width: 0.75,
  })
  const run = s.at(part, P.GutterNode, {
    roofSegmentId: part.id,
    position: [0, 0, 3.26],
    length: 6,
    arc: { radius: 8, centerZ: 8, centerX: 0 },
    outlets: [
      { id: 'spare', offset: -1 },
      { id: 'main', offset: 1.2 },
    ],
  })
  const drop = s.at(part, P.DownspoutNode, {
    links: [P.downspoutLink(run.id, 'main')],
    lengthMode: 'manual',
    length: 2.15,
  })
  run.links = [P.outletLink(drop.id, 'main')]
  const { result, byTag } = await exportNodes(record(s.nodes))
  expect(result.summary.elements.IFCROOF).toBe(1)
  expect(result.summary.elements.IFCSLAB).toBe(2)
  expect(result.ifc.match(/=IFCRELVOIDSELEMENT\(/g)).toHaveLength(2)
  expect(result.ifc.match(/=IFCRELFILLSELEMENT\(/g)).toHaveLength(2)
  expect(byTag.get(part.id)?.predefinedType).toBe('ROOF')
  expect(byTag.get(run.id)?.predefinedType).toBe('GUTTER')
  expect(byTag.get(drop.id)?.predefinedType).toBe('RIGIDSEGMENT')
  expect(result.ifc.match(/=IFCDISTRIBUTIONPORT\(/g)).toHaveLength(3)
  expect(result.ifc.match(/=IFCRELCONNECTSPORTS\(/g)).toHaveLength(1)
  const read = async (ifc: string) =>
    (await convertIfcToPascal(new TextEncoder().encode(ifc), undefined, { wasmPath })).nodes
  const nodes = await read(result.ifc)
  expect(nodes[roof.id]).toMatchObject({
    children: [part.id, second.id],
    position: roof.position,
    rotation: roof.rotation,
    topMaterialPreset: 'slate',
  })
  expect(nodes[part.id]).toMatchObject({
    partOf: { assemblyId: roof.id, partId: part.id },
    pitch: 33,
  })
  expect(nodes[window.id]).toMatchObject({ roofSegmentId: part.id, roofFace: 'left', width: 0.75 })
  expect(nodes[light.id]).toMatchObject({ parentId: part.id, width: 0.91 })
  expect(nodes[run.id]).toMatchObject({
    outlets: run.outlets,
    links: run.links,
    arc: run.arc,
    hostedBy: { hostId: part.id, surfaceId: 'eave:+Z' },
  })
  expect(nodes[drop.id]).toMatchObject({
    links: drop.links,
    lengthMode: 'manual',
    length: 2.15,
    hostedBy: { hostId: part.id },
  })
  const unchanged = await exportNodes(nodes)
  for (const id of [part.id, second.id, light.id, window.id, run.id, drop.id]) {
    for (const bound of ['min', 'max'] as const)
      for (const [axis, value] of byTag.get(id)![bound].entries())
        expect(Math.abs(unchanged.byTag.get(id)![bound][axis]! - value)).toBeLessThan(0.001)
  }
  const member = nodes[part.id]
  if (member?.type !== 'roof-segment') throw Error('Missing member')
  member.pitch = 47
  const exported = await exportNodes(nodes)
  expect(exported.byTag.get(part.id)!.max[1]).toBeGreaterThan(byTag.get(part.id)!.max[1]!)
  const reread = await read(exported.result.ifc)
  expect(reread[part.id]).toMatchObject({ pitch: 47 })
  expect(reread[drop.id]).toMatchObject({ links: drop.links })
})

test('Open House keeps the independent gable aggregate and both sloped slab bodies', async () => {
  const fixture = new URL(
    '../../../apps/ifc-converter/public/test-ifc-files/04-ifc-open-house.ifc',
    import.meta.url,
  )
  const read = async (bytes: Uint8Array) =>
    (await convertIfcToPascal(bytes, undefined, { wasmPath })).nodes
  const nodes = await read(readFileSync(fixture))
  const owner = Object.values(nodes).find((node) => node.type === 'roof')
  if (!owner || P.isNativeRoof(owner)) throw Error('Missing imported roof assembly')
  expect(owner.predefinedType).toBe('GABLE_ROOF')
  expect(owner.children.map((id) => nodes[id]?.name).sort()).toEqual(['North roof', 'South roof'])
  const first = await exportNodes(nodes)
  expect(first.result.summary.elements.IFCROOF).toBe(1)
  expect(first.result.summary.elements.IFCSLAB).toBe(2)
  const reread = await read(new TextEncoder().encode(first.result.ifc))
  const copy = reread[owner.id]
  if (copy?.type !== 'roof' || P.isNativeRoof(copy)) throw Error('Lost imported assembly')
  expect(copy.predefinedType).toBe('GABLE_ROOF')
  for (const id of [owner.id, ...owner.children]) {
    const source = nodes[id]?.metadata?.globalId
    expect(source).toBeString()
    expect(reread[id]?.metadata?.globalId).toBe(source)
  }
  expect([...copy.children].sort()).toEqual([...owner.children].sort())
  copy.position[1] += 0.4
  const moved = await exportNodes(reread)
  for (const id of owner.children) {
    expect(reread[id]).toMatchObject({
      parentId: owner.id,
      partOf: { assemblyId: owner.id },
      shapeSource: { kind: 'mesh' },
      predefinedType: 'ROOF',
    })
    const tag = `${id}::`
    const initial = first.byTag.get(tag)!
    expect(initial.predefinedType).toBe('ROOF')
    for (const bound of ['min', 'max'] as const)
      for (const [axis, value] of initial[bound].entries())
        expect(
          Math.abs(moved.byTag.get(tag)![bound][axis]! - value - (axis === 1 ? 0.4 : 0)),
        ).toBeLessThan(0.001)
  }
})

test('four vent types share products without distribution ports and remain editable on a pitched roof', async () => {
  const s = scene()
  const level = s.at(s.at(s.root(P.SiteNode), P.BuildingNode), P.LevelNode)
  const { segment, on } = s.roof(level, { width: 14, depth: 9, pitch: 34, roofType: 'gable' })
  const box = s.at(segment, P.BoxVentNode, {
    ...on,
    position: [-3, 1, 1],
    rotation: 0.4,
    width: 0.73,
    style: 'cap',
    slots: { top: 'preset-white' },
  })
  const second = s.at(segment, P.BoxVentNode, { ...on, position: [-1, 1, 1], style: 'dome' })
  const eyebrow = s.at(segment, P.EyebrowVentNode, {
    ...on,
    position: [2, 1, 1],
    louverCount: 6,
    backRatio: 0.38,
  })
  const turbine = s.at(segment, P.TurbineVentNode, {
    ...on,
    position: [3, 1, 1],
    vaneCount: 27,
    spinSpeed: 2.7,
  })
  const ridge = s.at(segment, P.RidgeVentNode, {
    ...on,
    position: [0, 0, 0],
    length: 3.7,
    endCaps: false,
    metadata: { generatedBy: 'default-ridge-vent' },
    surfaceBinding: {
      target: segment.id,
      feature: 'ridge:main',
      u: 2,
      v: 0,
      offset: 0,
      pose: 'normal',
    },
  })
  const cupola = s.at(segment, P.CupolaNode, { ...on, position: [4, 1, -1], width: 0.87 })
  const chimney = s.at(segment, P.ChimneyNode, {
    ...on,
    position: [-4, 1, -1],
    heightAboveRidge: 1.7,
  })
  const panel = s.at(segment, P.SolarPanelNode, {
    ...on,
    position: [2, 1, -2],
    tiltAngle: 27,
    mountingType: 'tilted',
  })
  const vents = [box, second, eyebrow, turbine, ridge]
  const all = [...vents, cupola, chimney, panel]
  const first = await exportNodes(record(s.nodes))
  expect(first.result.summary.elements).toMatchObject({
    IFCAIRTERMINAL: 5,
    IFCDISCRETEACCESSORY: 1,
    IFCCHIMNEY: 1,
    IFCSOLARDEVICE: 1,
  })
  expect(first.result.ifc.match(/=IFCAIRTERMINALTYPE\(/g)).toHaveLength(4)
  expect(first.result.ifc.match(/=IFCRELDEFINESBYTYPE\(/g)).toHaveLength(4)
  expect(first.result.ifc).not.toContain('=IFCDISTRIBUTIONPORT(')
  for (const vent of vents) {
    const line = first.result.ifc
      .split('\n')
      .find((line) => line.includes('=IFCAIRTERMINAL(') && line.includes(`'${vent.id}'`))
    expect(line).toContain(`'${vent.shapeSource.recipeId}'`)
    expect(line).toContain('.USERDEFINED.')
  }
  expect(first.byTag.get(cupola.id)?.predefinedType).toBe('USERDEFINED')
  const read = async (ifc: string) =>
    (await convertIfcToPascal(new TextEncoder().encode(ifc), undefined, { wasmPath })).nodes
  const nodes = await read(first.result.ifc)
  for (const n of all) {
    expect(nodes[n.id], n.id).toMatchObject({
      type: n.type,
      position: n.position,
      rotation: n.rotation,
      shapeSource: n.shapeSource,
      hostedBy: { hostId: segment.id },
      roofSegmentId: segment.id,
    })
    if (n.type === 'roof-vent') {
      const typeId = `element-type_${n.shapeSource.recipeId}`
      expect(nodes[n.id]).toMatchObject({ typeId })
      expect(nodes[typeId]).toMatchObject({
        shapeSource: n.shapeSource,
        bimClass: 'air-terminal',
        predefinedType: 'USERDEFINED',
      })
    }
  }
  expect(nodes[ridge.id]).toMatchObject({
    length: 3.7,
    endCaps: false,
    metadata: { generatedBy: 'default-ridge-vent' },
    surfaceBinding: ridge.surfaceBinding,
  })
  expect(nodes[ridge.id]).not.toHaveProperty('slots')
  expect(nodes[eyebrow.id]).toMatchObject({ louverCount: 6, backRatio: 0.38 })
  expect(nodes[turbine.id]).toMatchObject({ vaneCount: 27, spinSpeed: 2.7 })
  expect(nodes[box.id]).toMatchObject({ style: 'cap', width: 0.73, slots: box.slots })
  expect(nodes[second.id]).toMatchObject({ style: 'dome' })
  expect(nodes[panel.id]).toMatchObject({ tiltAngle: 27 })
  expect(nodes[chimney.id]).toMatchObject({ heightAboveRidge: 1.7 })
  expect(nodes[cupola.id]).toMatchObject({ width: 0.87 })
  const same = await exportNodes(nodes)
  for (const n of all)
    for (const bound of ['min', 'max'] as const)
      for (const [axis, value] of first.byTag.get(n.id)![bound].entries())
        expect(Math.abs(same.byTag.get(n.id)![bound][axis]! - value), n.id).toBeLessThan(0.001)
  const editable = nodes[ridge.id]
  if (!P.isRidgeVent(editable)) throw Error('Missing editable ridge')
  editable.length = 4.4
  const changed = await exportNodes(nodes)
  const reopened = await read(changed.result.ifc)
  expect(reopened[ridge.id]).toMatchObject({ length: 4.4, typeId: editable.typeId })
  for (const n of all)
    expect(reopened[n.id]?.metadata?.globalId).toBe(nodes[n.id]?.metadata?.globalId)
})
