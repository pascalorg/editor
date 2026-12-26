import { describe, expect, test } from 'bun:test'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  BuildingNode,
  CeilingNode,
  computeRoomVolume,
  LevelNode,
  RoofNode,
  RoofSegmentNode,
  SceneDocument,
  SiteNode,
  SlabNode,
  UnitNode,
  WallNode,
  ZoneNode,
} from '@pascal-app/core'
import { buildIfcExport } from '../src/export'
import { convertIfcToPascal } from '../src/index'
import { expectWellFormedStep } from './export-step-check'

const wasmPath = `${dirname(fileURLToPath(import.meta.resolve('web-ifc')))}/`
const local = { kind: 'local' as const, source: 'test' }

function buildSpacesAndZonesScene() {
  const doc = new SceneDocument()
  const site = SiteNode.parse({ id: 'site_1', parentId: null })
  const building = BuildingNode.parse({ id: 'building_1', parentId: site.id })
  const level0 = LevelNode.parse({
    id: 'level_0',
    parentId: building.id,
    level: 0,
    height: 3.0,
  })
  const level1 = LevelNode.parse({
    id: 'level_1',
    parentId: building.id,
    level: 1,
    height: 3.0,
  })

  // Room 1: Double-height Atrium (6x4, free height of 6.0m)
  const atriumPoly: [number, number][] = [
    [0, 0],
    [6, 0],
    [6, 4],
    [0, 4],
  ]
  const w1 = WallNode.parse({
    id: 'wall_1',
    parentId: level0.id,
    start: [0, 0],
    end: [6, 0],
    height: 6,
  })
  const w2 = WallNode.parse({
    id: 'wall_2',
    parentId: level0.id,
    start: [6, 0],
    end: [6, 4],
    height: 6,
  })
  const w3 = WallNode.parse({
    id: 'wall_3',
    parentId: level0.id,
    start: [6, 4],
    end: [0, 4],
    height: 6,
  })
  const w4 = WallNode.parse({
    id: 'wall_4',
    parentId: level0.id,
    start: [0, 4],
    end: [0, 0],
    height: 6,
  })
  const atriumSlab = SlabNode.parse({
    id: 'slab_atrium',
    parentId: level0.id,
    polygon: atriumPoly,
    elevation: 0.1,
    thickness: 0.1,
    zoneIds: ['zone_atrium'],
  })
  const atrium = ZoneNode.parse({
    id: 'zone_atrium',
    parentId: level0.id,
    name: 'Atrium',
    polygon: atriumPoly,
    spaceRole: 'room',
    boundaryWallIds: [w1.id, w2.id, w3.id, w4.id],
    top: { value: 6 },
  })

  // Room 2: Sloped Attic Loft on level 1 under a 45° gable roof
  const atticPoly: [number, number][] = [
    [-12, -3],
    [-4, -3],
    [-4, 3],
    [-12, 3],
  ]
  const roof = RoofNode.parse({
    id: 'roof_1',
    parentId: level1.id,
    position: [-8, 2.5, 0],
    support: { kind: 'level' },
  })
  const seg = RoofSegmentNode.parse({
    id: 'rseg_1',
    parentId: roof.id,
    position: [0, 0, 0],
    width: 8,
    depth: 6,
    pitch: 45,
    roofType: 'gable',
    overhang: 0,
    thickness: 0.2,
  })
  const attic = ZoneNode.parse({
    id: 'zone_attic',
    parentId: level1.id,
    name: 'Attic Loft',
    polygon: atticPoly,
    spaceRole: 'room',
    top: { target: roof.id, feature: 'underside', offset: 0 },
  })

  // Room 3: Standard bedroom on level 0 with ceiling
  const bedPoly: [number, number][] = [
    [6, 0],
    [10, 0],
    [10, 4],
    [6, 4],
  ]
  const bedCeiling = CeilingNode.parse({
    id: 'ceiling_bed',
    parentId: level0.id,
    polygon: bedPoly,
    height: 2.7,
    zoneId: 'zone_bed',
  })
  const bedroom = ZoneNode.parse({
    id: 'zone_bed',
    parentId: level0.id,
    name: 'Bedroom',
    polygon: bedPoly,
    spaceRole: 'room',
    boundaryWallIds: [w2.id],
  })

  // Two Units grouping rooms into IfcZone
  const unitA = UnitNode.parse({
    id: 'unit_a',
    parentId: building.id,
    name: 'Flat A',
    kind: 'apartment',
    members: [atrium.id, bedroom.id],
    color: '#10b981',
  })
  const unitB = UnitNode.parse({
    id: 'unit_b',
    parentId: building.id,
    name: 'Penthouse',
    kind: 'commercial',
    members: [attic.id],
    color: '#6366f1',
  })

  doc.transact(local, (tx) => {
    tx.createNodes([
      { node: site },
      { node: building },
      { node: level0 },
      { node: level1 },
      { node: w1 },
      { node: w2 },
      { node: w3 },
      { node: w4 },
      { node: atriumSlab },
      { node: atrium },
      { node: roof },
      { node: seg },
      { node: attic },
      { node: bedCeiling },
      { node: bedroom },
      { node: unitA },
      { node: unitB },
    ])
  })

  return { doc, atrium, attic, bedroom, unitA, unitB }
}

describe('IFC 3D IfcSpace, IfcZone units, and IfcRelSpaceBoundary round-trip', () => {
  test('exports 3D IfcSpace bodies, NetVolume, IfcRelSpaceBoundary, and IfcZone groups, and re-imports them intact', async () => {
    const { doc, atrium, attic, unitA, unitB } = buildSpacesAndZonesScene()
    const snapshot = doc.snapshot()
    const atticVol = computeRoomVolume(snapshot.nodes[attic.id] as ZoneNode, snapshot.nodes)!

    const exported = buildIfcExport({
      nodes: snapshot.nodes,
      collections: snapshot.collections,
      projectName: 'SpacesAndZones',
    })

    // 1. Export assertions
    expectWellFormedStep(exported.ifc)
    expect(exported.ifc).toContain('IFCSPACE(')
    expect(exported.ifc).toContain('IFCTRIANGULATEDFACESET(') // sloped attic 3D body
    expect(exported.ifc).toContain('IFCRELSPACEBOUNDARY(') // bounding elements related
    expect(exported.ifc).toContain('IFCZONE(')
    expect(exported.ifc).toContain("'Flat A'")
    expect(exported.ifc).toContain("'Penthouse'")
    expect(exported.ifc).toContain('NetVolume')

    // 2. Round-trip import assertions
    const reimported = await convertIfcToPascal(new TextEncoder().encode(exported.ifc), undefined, {
      wasmPath,
      simplify: false,
    })
    const nodes = Object.values(reimported.nodes)

    // Spaces come back with 3D heights
    const spaces = nodes.filter((n): n is ZoneNode => n.type === 'zone')
    const reAtrium = spaces.find((s) => s.name === 'Atrium')
    const reAttic = spaces.find((s) => s.name === 'Attic Loft')
    const reBed = spaces.find((s) => s.name === 'Bedroom')
    expect(reAtrium).toBeDefined()
    expect(reAttic).toBeDefined()
    expect(reBed).toBeDefined()
    expect(reAtrium!.ceilingHeight).toBe(atrium.ceilingHeight)
    expect(reAttic!.ceilingHeight).toBe(attic.ceilingHeight)
    expect(computeRoomVolume(reAtrium!, reimported.nodes)?.maxTopY).toBeCloseTo(6, 1)
    expect(computeRoomVolume(reAttic!, reimported.nodes)?.maxClearHeight).toBeCloseTo(
      atticVol.maxClearHeight,
      1,
    )

    // Bounding elements stayed related via IFCRELSPACEBOUNDARY
    const atriumMeta = reAtrium!.metadata as { ifcBoundaryElementIds?: string[] }
    expect(atriumMeta.ifcBoundaryElementIds?.length ?? 0).toBeGreaterThanOrEqual(4)
    expect(reAtrium!.boundaryWallIds.length).toBeGreaterThanOrEqual(4)

    // Units come back as UnitNodes (not generic collections!) with exact names, kinds, and space members
    const units = nodes.filter((n): n is UnitNode => n.type === 'unit')
    expect(units.length).toBe(2)
    const reFlatA = units.find((u) => u.name === unitA.name)
    const rePenthouse = units.find((u) => u.name === unitB.name)
    expect(reFlatA).toBeDefined()
    expect(reFlatA!.kind).toBe('apartment')
    expect(reFlatA!.color).toBe('#10b981')
    expect(reFlatA!.members).toContain(reAtrium!.id)
    expect(reFlatA!.members).toContain(reBed!.id)

    expect(rePenthouse).toBeDefined()
    expect(rePenthouse!.kind).toBe('commercial')
    expect(rePenthouse!.members).toEqual([reAttic!.id])

    // IfcZone must NOT leak into generic Collections
    expect(Object.keys(reimported.collections ?? {}).length).toBe(0)
  })
})

test('only the enclosing elements bound the atrium, including on the return trip', async () => {
  const { doc, atrium } = buildSpacesAndZonesScene()
  const remote = WallNode.parse({
    id: 'wall_far',
    parentId: 'level_1',
    start: [20, 0],
    end: [21, 0],
  })
  doc.transact(local, (tx) => tx.createNodes([{ node: remote }]))
  let nodes = doc.snapshot().nodes
  for (let i = 0; i < 2; i++) {
    const file = buildIfcExport({ nodes })
    nodes = (
      await convertIfcToPascal(new TextEncoder().encode(file.ifc), undefined, {
        wasmPath,
        simplify: false,
      })
    ).nodes
    const room = nodes[atrium.id] as ZoneNode
    expect(room.boundaryWallIds.sort()).toEqual([...atrium.boundaryWallIds].sort())
    expect(
      (room.metadata as { ifcBoundaryElementIds: string[] }).ifcBoundaryElementIds.sort(),
    ).toEqual([...atrium.boundaryWallIds, 'slab_atrium'].sort())
  }
})

test('gabled space retains its re-entrant corner, courtyard and editable datums', async () => {
  const { doc, attic } = buildSpacesAndZonesScene()
  const room = ZoneNode.parse({
    ...attic,
    polygon: [
      [-12, -3],
      [-4, -3],
      [-4, 0],
      [-8, 0],
      [-8, 3],
      [-12, 3],
    ],
    holes: [
      [
        [-11, -2],
        [-11, -1],
        [-10, -1],
        [-10, -2],
      ],
    ],
  })
  let nodes = { ...doc.snapshot().nodes, [room.id]: room }
  const expected = computeRoomVolume(room, nodes)!
  expect(expected.floorArea).toBe(35)
  for (let i = 0; i < 2; i++) {
    const file = buildIfcExport({ nodes })
    nodes = (
      await convertIfcToPascal(new TextEncoder().encode(file.ifc), undefined, {
        wasmPath,
        simplify: false,
      })
    ).nodes
    const restored = nodes[room.id] as ZoneNode
    expect(restored.polygon).toEqual(room.polygon)
    expect(restored.holes).toEqual(room.holes)
    expect(restored.top).toEqual(room.top)
    const volume = computeRoomVolume(restored, nodes)!
    expect(volume.floorArea).toBe(35)
    expect(volume.volume).toBeCloseTo(expected.volume, 4)
  }
})

test('a suppressed finish survives export beside another room with a covering', async () => {
  const { doc, attic } = buildSpacesAndZonesScene()
  const ceiling = CeilingNode.parse({
    id: 'ceiling_attic',
    name: 'Oak',
    polygon: attic.polygon,
    parentId: attic.parentId,
    height: 2.4,
    holes: [
      [
        [-9, 1],
        [-8, 1],
        [-8, 2],
        [-9, 2],
      ],
    ],
    holeMetadata: [{ source: 'manual' }],
    boundary: 'auto',
    autoFromWalls: true,
    zoneId: attic.id,
  })
  const other = CeilingNode.parse({
    ...ceiling,
    id: 'ceiling_second',
    name: 'Pine',
    visible: false,
  })
  const file = buildIfcExport({
    nodes: { ...doc.snapshot().nodes, [ceiling.id]: ceiling, [other.id]: other },
  })
  expect(file.ifc.match(/=\s*IFCCOVERING\(/g)).toHaveLength(1)
  const { nodes } = await convertIfcToPascal(new TextEncoder().encode(file.ifc), undefined, {
    wasmPath,
    simplify: false,
  })
  expect(nodes[ceiling.id]).toMatchObject({
    name: 'Oak',
    height: 2.4,
    holes: ceiling.holes,
    zoneId: attic.id,
    visible: true,
  })
  expect(nodes[other.id]).toMatchObject({ name: 'Pine', zoneId: attic.id, visible: false })
  const room = nodes[attic.id] as ZoneNode
  expect(room.hasCeiling).not.toBe(false)
  expect(computeRoomVolume({ ...room, top: undefined }, nodes)?.maxTopY).toBeCloseTo(2.4)
})
test('space outlines and holes follow the same building placement as walls', async () => {
  const { doc, atrium } = buildSpacesAndZonesScene()
  doc.transact(local, (tx) => tx.updateNode('building_1', { position: [37, 0, -18] }))
  const zone = {
    ...atrium,
    holes: [
      [
        [1, 1],
        [2, 1],
        [2, 2],
        [1, 2],
      ] as [number, number][],
    ],
  }
  const file = buildIfcExport({ nodes: { ...doc.snapshot().nodes, [zone.id]: zone } })
  const { nodes } = await convertIfcToPascal(new TextEncoder().encode(file.ifc), undefined, {
    wasmPath,
    simplify: false,
  })
  const room = nodes[atrium.id] as ZoneNode
  const wall = nodes.wall_1 as WallNode
  expect(room.polygon[0]).toEqual(wall.start)
  expect(room.holes![0]![0]).toEqual([wall.start[0] + 1, wall.start[1] + 1])
})
