import { expect, test } from 'bun:test'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  CeilingNode,
  ColumnNode,
  DoorNode,
  LevelNode,
  RoofNode,
  RoofSegmentNode,
  SlabNode,
  WallNode,
  WindowNode,
  ZoneNode,
} from '@pascal-app/core'
import { createBuiltinGeometryBuilder } from '@pascal-app/nodes/geometry'
import * as WebIFC from 'web-ifc'
import { buildIfcExport } from '../src/export'

async function inspectIfcMeshesByTag(ifc: string) {
  const api = new WebIFC.IfcAPI()
  api.SetWasmPath(`${dirname(fileURLToPath(import.meta.resolve('web-ifc')))}/`, true)
  await api.Init()
  const model = api.OpenModel(new TextEncoder().encode(ifc))
  const byTag = new Map<
    string,
    {
      type: number
      predefinedType?: string
      triangles: number
      min: [number, number, number]
      max: [number, number, number]
    }
  >()
  try {
    api.StreamAllMeshes(model, (mesh) => {
      const line = api.GetLine(model, mesh.expressID)
      const tag = line.Tag?.value as string | undefined
      if (!tag) return
      const entry = byTag.get(tag) ?? {
        type: line.type,
        predefinedType: line.PredefinedType?.value,
        triangles: 0,
        min: [Infinity, Infinity, Infinity],
        max: [-Infinity, -Infinity, -Infinity],
      }
      for (let i = 0; i < mesh.geometries.size(); i++) {
        const placed = mesh.geometries.get(i)
        const m = placed.flatTransformation
        const g = api.GetGeometry(model, placed.geometryExpressID)
        entry.triangles += g.GetIndexDataSize() / 3
        const verts = api.GetVertexArray(g.GetVertexData(), g.GetVertexDataSize())
        for (let j = 0; j < verts.length; j += 6) {
          const vx = verts[j]!,
            vy = verts[j + 1]!,
            vz = verts[j + 2]!
          for (let axis = 0; axis < 3; axis++) {
            const v = m[axis]! * vx + m[axis + 4]! * vy + m[axis + 8]! * vz + m[axis + 12]!
            entry.min[axis] = Math.min(entry.min[axis]!, v)
            entry.max[axis] = Math.max(entry.max[axis]!, v)
          }
        }
        g.delete()
      }
      byTag.set(tag, entry)
    })
  } finally {
    api.CloseModel(model)
    api.Dispose()
  }
  return byTag
}

test('headless IFC carries doors in closed, open-swung, and roof-segment-hosted poses', async () => {
  const level = LevelNode.parse({ height: 3.0 })
  const wall = WallNode.parse({
    parentId: level.id,
    start: [0, 0],
    end: [8, 0],
    thickness: 0.2,
    height: 3.0,
  })
  const closedDoor = DoorNode.parse({
    parentId: wall.id,
    position: [2, 1.05, 0],
    doorType: 'hinged',
    width: 0.9,
    height: 2.1,
    swingAngle: 0,
  })
  const openDoor = DoorNode.parse({
    parentId: wall.id,
    position: [5.5, 1.05, 0],
    doorType: 'hinged',
    width: 0.9,
    height: 2.1,
    swingAngle: Math.PI / 2,
    swingDirection: 'inward',
  })
  wall.children = [closedDoor.id, openDoor.id]

  const roof = RoofNode.parse({ parentId: level.id, position: [0, 3.0, 0] })
  const segment = RoofSegmentNode.parse({
    parentId: roof.id,
    width: 8,
    depth: 6,
    pitch: 30,
    wallHeight: 2.4,
  })
  const roofDoor = DoorNode.parse({
    parentId: segment.id,
    roofSegmentId: segment.id,
    roofFace: 'front',
    position: [0, 1.05, 0],
    doorType: 'french',
    width: 1.4,
    height: 2.1,
  })
  segment.children = [roofDoor.id]
  roof.children = [segment.id]
  level.children = [wall.id, roof.id]

  const nodes = Object.fromEntries(
    [level, wall, closedDoor, openDoor, roof, segment, roofDoor].map((n) => [n.id, n]),
  )

  const result = buildIfcExport({
    nodes: nodes as never,
    buildGeometry: createBuiltinGeometryBuilder(nodes as never),
  })

  const byTag = await inspectIfcMeshesByTag(result.ifc)

  const closedEntry = byTag.get(closedDoor.id)
  const openEntry = byTag.get(openDoor.id)
  const roofEntry = byTag.get(roofDoor.id)

  expect(closedEntry).toBeDefined()
  expect(openEntry).toBeDefined()
  expect(roofEntry).toBeDefined()

  // Real plain door geometry has far more triangles than a 12-triangle SweptSolid fallback box.
  expect(closedEntry!.triangles).toBeGreaterThan(80)
  expect(openEntry!.triangles).toBeGreaterThan(80)
  expect(roofEntry!.triangles).toBeGreaterThan(80)

  // Open door swung 90 degrees projects significantly deeper perpendicular to the wall
  // (Z axis in web-ifc Y-up geometry space) than the closed door.
  const closedDepth = closedEntry!.max[2] - closedEntry!.min[2]
  const openDepth = openEntry!.max[2] - openEntry!.min[2]
  expect(openDepth).toBeGreaterThan(closedDepth + 0.5)

  // Roof-hosted door sits at roof elevation (Y axis in web-ifc Y-up space >= 2.9m).
  expect(roofEntry!.min[1]).toBeGreaterThan(2.9)
})

test('headless IFC carries windows in closed, open-casement, and roof-segment-hosted poses', async () => {
  const level = LevelNode.parse({ height: 3.0 })
  const wall = WallNode.parse({
    parentId: level.id,
    start: [0, 0],
    end: [8, 0],
    thickness: 0.2,
    height: 3.0,
  })
  const closedWin = WindowNode.parse({
    parentId: wall.id,
    position: [2, 1.4, 0],
    windowType: 'casement',
    width: 1.0,
    height: 1.4,
    operationState: 0,
  })
  const openWin = WindowNode.parse({
    parentId: wall.id,
    position: [5.5, 1.4, 0],
    windowType: 'casement',
    width: 1.0,
    height: 1.4,
    operationState: 1,
  })
  wall.children = [closedWin.id, openWin.id]

  const roof = RoofNode.parse({ parentId: level.id, position: [0, 3.0, 0] })
  const segment = RoofSegmentNode.parse({
    parentId: roof.id,
    width: 8,
    depth: 6,
    pitch: 30,
    wallHeight: 2.4,
  })
  const roofWin = WindowNode.parse({
    parentId: segment.id,
    roofSegmentId: segment.id,
    roofFace: 'front',
    position: [0, 1.2, 0],
    windowType: 'fixed',
    width: 1.2,
    height: 1.0,
    columnRatios: [1, 1],
    rowRatios: [1, 1],
  })
  segment.children = [roofWin.id]
  roof.children = [segment.id]
  level.children = [wall.id, roof.id]

  const nodes = Object.fromEntries(
    [level, wall, closedWin, openWin, roof, segment, roofWin].map((n) => [n.id, n]),
  )

  const result = buildIfcExport({
    nodes: nodes as never,
    buildGeometry: createBuiltinGeometryBuilder(nodes as never),
  })

  const byTag = await inspectIfcMeshesByTag(result.ifc)

  const closedEntry = byTag.get(closedWin.id)
  const openEntry = byTag.get(openWin.id)
  const roofEntry = byTag.get(roofWin.id)

  expect(closedEntry).toBeDefined()
  expect(openEntry).toBeDefined()
  expect(roofEntry).toBeDefined()

  expect(closedEntry!.triangles).toBeGreaterThan(60)
  expect(openEntry!.triangles).toBeGreaterThan(60)
  expect(roofEntry!.triangles).toBeGreaterThan(60)

  // Open casement sash swung 90 degrees projects deeper perpendicular to wall (Z axis in web-ifc)
  // than the closed window.
  const closedDepth = closedEntry!.max[2] - closedEntry!.min[2]
  const openDepth = openEntry!.max[2] - openEntry!.min[2]
  expect(openDepth).toBeGreaterThan(closedDepth + 0.5)

  // Roof-hosted window sits at roof elevation (Y >= 3.5m).
  expect(roofEntry!.min[1]).toBeGreaterThan(3.5)
})

test('headless IFC carries decorated, fabricated, and plain columns at live poses', async () => {
  const level = LevelNode.parse({ height: 3.2 })
  const classical = ColumnNode.parse({
    parentId: level.id,
    position: [1, 0, 2],
    crossSection: 'square',
    width: 0.35,
    depth: 0.35,
    height: 3.0,
    baseStyle: 'simple-square',
    capitalStyle: 'simple-slab',
    capitalBandCount: 2,
  })
  const aFrame = ColumnNode.parse({
    parentId: level.id,
    position: [5, 0, 2],
    supportStyle: 'a-frame',
    height: 3.0,
    braceBottomSpread: 1.6,
    braceTopSpread: 0.2,
  })
  const plainCol = ColumnNode.parse({
    parentId: level.id,
    position: [9, 0, 2],
    crossSection: 'round',
    radius: 0.2,
    height: 3.0,
    baseStyle: 'none',
    capitalStyle: 'none',
  })
  level.children = [classical.id, aFrame.id, plainCol.id]

  const nodes = Object.fromEntries([level, classical, aFrame, plainCol].map((n) => [n.id, n]))

  const result = buildIfcExport({
    nodes: nodes as never,
    buildGeometry: createBuiltinGeometryBuilder(nodes as never),
  })

  const byTag = await inspectIfcMeshesByTag(result.ifc)

  const classicalEntry = byTag.get(classical.id)
  const aFrameEntry = byTag.get(aFrame.id)
  const plainEntry = byTag.get(plainCol.id)

  expect(classicalEntry).toBeDefined()
  expect(aFrameEntry).toBeDefined()
  expect(plainEntry).toBeDefined()

  // Classical column with base, shaft, capital + dentils carries rich plain geometry.
  expect(classicalEntry!.triangles).toBeGreaterThan(200)
  expect(classicalEntry!.max[1] - classicalEntry!.min[1]).toBeCloseTo(3.0, 2)

  // A-frame column carries its full spread (~1.6m+ across X) and height (3.0m in Y).
  expect(aFrameEntry!.triangles).toBeGreaterThan(60)
  expect(aFrameEntry!.max[0] - aFrameEntry!.min[0]).toBeGreaterThan(1.5)
  expect(aFrameEntry!.max[1] - aFrameEntry!.min[1]).toBeCloseTo(3.0, 2)

  // Plain column exports cleanly with exact height.
  expect(plainEntry!.max[1] - plainEntry!.min[1]).toBeCloseTo(3.0, 2)
})

test('headless IFC carries ceilings with holes at resolved level elevation', async () => {
  const level = LevelNode.parse({ height: 2.9 })
  const ceiling = CeilingNode.parse({
    parentId: level.id,
    polygon: [
      [0, 0],
      [6, 0],
      [6, 4],
      [0, 4],
    ],
    holes: [
      [
        [2, 1],
        [4, 1],
        [4, 3],
        [2, 3],
      ],
    ],
    height: 2.9,
  })
  level.children = [ceiling.id]
  const nodes = { [level.id]: level, [ceiling.id]: ceiling }

  const result = buildIfcExport({
    nodes: nodes as never,
    buildGeometry: createBuiltinGeometryBuilder(nodes as never),
  })
  const byTag = await inspectIfcMeshesByTag(result.ifc)
  const entry = byTag.get(ceiling.id)
  expect(entry).toBeDefined()
  expect(entry!.triangles).toBeGreaterThan(8)
  expect(entry!.min[1]).toBeCloseTo(2.9, 1)
  expect(entry!.max[0] - entry!.min[0]).toBeCloseTo(6, 2)
  expect(entry!.max[2] - entry!.min[2]).toBeCloseTo(4, 2)
})

test('headless IFC carries solid slabs, recessed pools, and deck slabs without skipping pools', async () => {
  const level = LevelNode.parse({ height: 3.0 })
  const solid = SlabNode.parse({
    parentId: level.id,
    polygon: [
      [0, 0],
      [6, 0],
      [6, 4],
      [0, 4],
    ],
    elevation: 0.1,
    thickness: 0.15,
  })
  const pool = SlabNode.parse({
    parentId: level.id,
    polygon: [
      [8, 0],
      [12, 0],
      [12, 4],
      [8, 4],
    ],
    elevation: -1.4,
    recessed: true,
    recessedRimElevation: 0.05,
  })
  const deckZone = ZoneNode.parse({
    name: 'Deck',
    parentId: level.id,
    roomType: 'deck',
    polygon: [
      [0, 6],
      [5, 6],
      [5, 9],
      [0, 9],
    ],
  })
  const deck = SlabNode.parse({
    parentId: level.id,
    polygon: [
      [0, 6],
      [5, 6],
      [5, 9],
      [0, 9],
    ],
    elevation: 0.6,
    thickness: 0.15,
    boundary: 'auto',
    zoneIds: [deckZone.id],
  })
  level.children = [solid.id, pool.id, deckZone.id, deck.id]
  const nodes = Object.fromEntries([level, solid, pool, deckZone, deck].map((n) => [n.id, n]))

  const result = buildIfcExport({
    nodes: nodes as never,
    buildGeometry: createBuiltinGeometryBuilder(nodes as never),
  })
  expect(result.summary.skipped.filter((s) => s.type === 'slab')).toEqual([])

  const byTag = await inspectIfcMeshesByTag(result.ifc)
  const solidEntry = byTag.get(solid.id)
  const poolEntry = byTag.get(pool.id)
  const deckEntry = byTag.get(deck.id)

  expect(solidEntry).toBeDefined()
  expect(poolEntry).toBeDefined()
  expect(deckEntry).toBeDefined()

  expect(poolEntry!.triangles).toBeGreaterThan(8)
  expect(poolEntry!.min[1]).toBeCloseTo(-1.4, 1)
  expect(poolEntry!.max[1]).toBeCloseTo(0.05, 1)
  // Deck carries rich board + joist + beam + pier geometry.
  expect(deckEntry!.triangles).toBeGreaterThan(100)
})

test('headless IFC carries mitered standard walls with cutouts plus curtain and railing walls', async () => {
  const level = LevelNode.parse({ height: 3.0 })
  const wallA = WallNode.parse({
    parentId: level.id,
    start: [0, 0],
    end: [6, 0],
    height: 3.0,
    thickness: 0.2,
  })
  const wallB = WallNode.parse({
    parentId: level.id,
    start: [6, 0],
    end: [6, 5],
    height: 3.0,
    thickness: 0.2,
  })
  const door = DoorNode.parse({
    parentId: wallA.id,
    wallId: wallA.id,
    position: [2.0, 1.05, 0],
    width: 0.9,
    height: 2.1,
  })
  const win = WindowNode.parse({
    parentId: wallA.id,
    wallId: wallA.id,
    position: [4.2, 1.5, 0],
    width: 1.2,
    height: 1.0,
  })
  wallA.children = [door.id, win.id]

  const curtain = WallNode.parse({
    parentId: level.id,
    start: [0, 6],
    end: [6, 6],
    height: 3.0,
    thickness: 0.15,
    wallType: 'curtain',
    curtainWall: { spandrel: 'bottom' },
  })
  const railing = WallNode.parse({
    parentId: level.id,
    start: [0, 9],
    end: [4, 9],
    height: 1.05,
    thickness: 0.1,
    wallType: 'railing',
  })
  level.children = [wallA.id, wallB.id, curtain.id, railing.id]
  const nodes = Object.fromEntries(
    [level, wallA, wallB, door, win, curtain, railing].map((n) => [n.id, n]),
  )

  const result = buildIfcExport({
    nodes: nodes as never,
    buildGeometry: createBuiltinGeometryBuilder(nodes as never),
  })
  expect(result.summary.elements.IFCWALL).toBe(2)
  expect(result.summary.elements.IFCCURTAINWALL).toBe(1)
  expect(result.summary.elements.IFCRAILING).toBe(1)
  expect(result.summary.elements.IFCDOOR).toBe(1)
  expect(result.summary.elements.IFCWINDOW).toBe(1)

  const byTag = await inspectIfcMeshesByTag(result.ifc)
  expect(byTag.get(wallA.id)?.triangles).toBeGreaterThan(20)
  expect(byTag.get(wallB.id)?.triangles).toBeGreaterThan(10)
  // Curtain wall exports full mullion + glass + spandrel geometry.
  const curtainEntry = byTag.get(curtain.id)
  expect(curtainEntry).toBeDefined()
  expect(curtainEntry!.triangles).toBeGreaterThan(40)
  expect(curtainEntry!.max[1] - curtainEntry!.min[1]).toBeCloseTo(3.0, 1)
  // Railing wall exports guard posts, rails, and balusters.
  const railingEntry = byTag.get(railing.id)
  expect(railingEntry).toBeDefined()
  expect(railingEntry!.triangles).toBeGreaterThan(40)
  expect(railingEntry!.max[1] - railingEntry!.min[1]).toBeCloseTo(1.05, 1)
})

test('tessellated curtain wall keeps IfcOpeningElement, IfcRelVoidsElement, and IfcRelFillsElement for hosted openings', async () => {
  const level = LevelNode.parse({ height: 3.0 })
  const curtain = WallNode.parse({
    parentId: level.id,
    start: [1, 2],
    end: [7, 2],
    height: 3.0,
    thickness: 0.15,
    wallType: 'curtain',
    curtainWall: { spandrel: 'bottom' },
  })
  const door = DoorNode.parse({
    parentId: curtain.id,
    wallId: curtain.id,
    position: [2.0, 1.05, 0],
    width: 0.9,
    height: 2.1,
  })
  const win = WindowNode.parse({
    parentId: curtain.id,
    wallId: curtain.id,
    position: [4.5, 1.5, 0],
    width: 1.2,
    height: 1.0,
  })
  curtain.children = [door.id, win.id]
  level.children = [curtain.id]
  const nodes = Object.fromEntries([level, curtain, door, win].map((n) => [n.id, n]))

  const result = buildIfcExport({
    nodes: nodes as never,
    buildGeometry: createBuiltinGeometryBuilder(nodes as never),
  })

  expect(result.summary.elements.IFCCURTAINWALL).toBe(1)
  expect(result.summary.elements.IFCDOOR).toBe(1)
  expect(result.summary.elements.IFCWINDOW).toBe(1)

  const api = new WebIFC.IfcAPI()
  api.SetWasmPath(`${dirname(fileURLToPath(import.meta.resolve('web-ifc')))}/`, true)
  await api.Init()
  const model = api.OpenModel(new TextEncoder().encode(result.ifc))
  try {
    const idsOf = (type: number) => {
      const vec = api.GetLineIDsWithType(model, type)
      return Array.from({ length: vec.size() }, (_, i) => vec.get(i))
    }
    const curtainIds = idsOf(WebIFC.IFCCURTAINWALL)
    const doorIds = idsOf(WebIFC.IFCDOOR)
    const windowIds = idsOf(WebIFC.IFCWINDOW)
    const openingIds = idsOf(WebIFC.IFCOPENINGELEMENT)
    const voidIds = idsOf(WebIFC.IFCRELVOIDSELEMENT)
    const fillIds = idsOf(WebIFC.IFCRELFILLSELEMENT)

    expect(curtainIds).toHaveLength(1)
    expect(doorIds).toHaveLength(1)
    expect(windowIds).toHaveLength(1)
    expect(openingIds).toHaveLength(2)
    expect(voidIds).toHaveLength(2)
    expect(fillIds).toHaveLength(2)

    const curtainLine = api.GetLine(model, curtainIds[0]!)
    const curtainPlacementId = curtainLine.ObjectPlacement?.value as number
    expect(curtainPlacementId).toBeGreaterThan(0)

    const voidedByOpening = new Map<number, number>()
    for (const id of voidIds) {
      const rel = api.GetLine(model, id)
      expect(rel.RelatingBuildingElement.value).toBe(curtainIds[0])
      const openingId = rel.RelatedOpeningElement.value as number
      voidedByOpening.set(openingId, rel.RelatingBuildingElement.value as number)
      const openingLine = api.GetLine(model, openingId)
      const openingPlacement = api.GetLine(model, openingLine.ObjectPlacement.value as number)
      expect(openingPlacement.PlacementRelTo.value).toBe(curtainPlacementId)
    }

    const filledElements = new Set<number>()
    for (const id of fillIds) {
      const rel = api.GetLine(model, id)
      const openingId = rel.RelatingOpeningElement.value as number
      expect(voidedByOpening.has(openingId)).toBe(true)
      filledElements.add(rel.RelatedBuildingElement.value as number)
    }
    expect(filledElements.has(doorIds[0]!)).toBe(true)
    expect(filledElements.has(windowIds[0]!)).toBe(true)
  } finally {
    api.CloseModel(model)
    api.Dispose()
  }

  const byTag = await inspectIfcMeshesByTag(result.ifc)
  const curtainEntry = byTag.get(curtain.id)
  const doorEntry = byTag.get(door.id)
  const windowEntry = byTag.get(win.id)
  expect(curtainEntry).toBeDefined()
  expect(doorEntry).toBeDefined()
  expect(windowEntry).toBeDefined()
  expect(curtainEntry!.triangles).toBeGreaterThan(40)
  expect(doorEntry!.triangles).toBeGreaterThan(80)
  expect(windowEntry!.triangles).toBeGreaterThan(60)
  expect(curtainEntry!.min[0]).toBeCloseTo(1.0, 1)
  expect(curtainEntry!.max[0]).toBeCloseTo(7.0, 1)
  expect(curtainEntry!.max[1] - curtainEntry!.min[1]).toBeCloseTo(3.0, 1)
  expect((curtainEntry!.min[2] + curtainEntry!.max[2]) / 2).toBeCloseTo(2.0, 1)
  expect((doorEntry!.min[0] + doorEntry!.max[0]) / 2).toBeCloseTo(3.0, 1)
  expect((doorEntry!.min[2] + doorEntry!.max[2]) / 2).toBeCloseTo(2.0, 1)
  expect((windowEntry!.min[0] + windowEntry!.max[0]) / 2).toBeCloseTo(5.5, 1)
  expect((windowEntry!.min[2] + windowEntry!.max[2]) / 2).toBeCloseTo(2.0, 1)
})
