import { expect, test } from 'bun:test'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  type AnyNode,
  BuildingNode,
  ColumnNode,
  type DownspoutNode,
  ElevatorNode,
  type GutterNode,
  getWallCurveLength,
  HedgeNode,
  LawnNode,
  LeanToExtensionNode,
  LevelNode,
  PlantingNode,
  RockNode,
  RoofNode,
  RoofSegmentNode,
  SiteNode,
  SkylightNode,
  TreeNode,
  WallNode,
} from '@pascal-app/core'
import {
  createBuiltinGeometryBuilder,
  resolveLeanToGeometryDependenciesForNodes,
} from '@pascal-app/nodes/geometry'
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

test('headless IFC carries elevator and slope-seated skylights without viewer meshes', async () => {
  const site = SiteNode.parse({})
  const building = BuildingNode.parse({ parentId: site.id })
  const ground = LevelNode.parse({ parentId: building.id, level: 0, height: 3.0 })
  const upper = LevelNode.parse({ parentId: building.id, level: 1, height: 3.0 })

  const elevator = ElevatorNode.parse({
    parentId: building.id,
    position: [2, 0, 1],
    fromLevelId: ground.id,
    toLevelId: upper.id,
    shaftStyle: 'solid',
    doorStyle: 'center-opening',
    doorPanelStyle: 'glass-frame',
  })

  const roof = RoofNode.parse({ parentId: upper.id, position: [0, 3.0, 0] })
  const segment = RoofSegmentNode.parse({
    parentId: roof.id,
    width: 10,
    depth: 8,
    pitch: 30,
    wallHeight: 0.4,
    overhang: 0.4,
  })
  const flatSkylight = SkylightNode.parse({
    parentId: segment.id,
    roofSegmentId: segment.id,
    position: [-2, 0, 1.5], // stale Y=0 must snap to roof slope surface
    skylightType: 'flat',
    width: 1.0,
    height: 1.2,
  })
  const lanternSkylight = SkylightNode.parse({
    parentId: segment.id,
    roofSegmentId: segment.id,
    position: [2, 0, 1.5],
    skylightType: 'lantern',
    width: 1.4,
    height: 1.4,
    curbHeight: 0.16,
    lanternHeight: 0.45,
  })
  const openingSkylight = SkylightNode.parse({
    parentId: segment.id,
    roofSegmentId: segment.id,
    position: [-2, 0, -1.5],
    skylightType: 'opening',
    openingAngle: Math.PI / 6,
    operationState: 1,
    motorHousing: true,
  })
  const slidingSkylight = SkylightNode.parse({
    parentId: segment.id,
    roofSegmentId: segment.id,
    position: [2, 0, -1.5],
    skylightType: 'sliding',
    operationState: 0.5,
  })

  segment.children = [flatSkylight.id, lanternSkylight.id, openingSkylight.id, slidingSkylight.id]
  roof.children = [segment.id]
  upper.children = [roof.id]
  building.children = [ground.id, upper.id, elevator.id]
  site.children = [building.id]

  const nodes = Object.fromEntries(
    [
      site,
      building,
      ground,
      upper,
      elevator,
      roof,
      segment,
      flatSkylight,
      lanternSkylight,
      openingSkylight,
      slidingSkylight,
    ].map((n) => [n.id, n]),
  )

  const result = buildIfcExport({
    nodes: nodes as never,
    buildGeometry: createBuiltinGeometryBuilder(nodes as never),
  })
  expect(result.summary.skipped).toEqual([])
  expect(result.summary.elements.IFCWINDOW).toBe(4)

  const byTag = await inspectIfcMeshesByTag(result.ifc)

  const elevEntry = byTag.get(elevator.id)
  expect(elevEntry).toBeDefined()
  expect(elevEntry!.triangles).toBeGreaterThan(100)
  // Two 3m storeys -> ~6m tall shaft
  expect(elevEntry!.max[1] - elevEntry!.min[1]).toBeCloseTo(6.0, 1)
  expect((elevEntry!.min[0] + elevEntry!.max[0]) / 2).toBeCloseTo(2.0, 1)

  const flatEntry = byTag.get(flatSkylight.id)
  const lanternEntry = byTag.get(lanternSkylight.id)
  const openingEntry = byTag.get(openingSkylight.id)
  const slidingEntry = byTag.get(slidingSkylight.id)
  expect(flatEntry).toBeDefined()
  expect(lanternEntry).toBeDefined()
  expect(openingEntry).toBeDefined()
  expect(slidingEntry).toBeDefined()
  expect(flatEntry!.type).toBe(WebIFC.IFCWINDOW)
  expect(flatEntry!.predefinedType).toBe('SKYLIGHT')
  expect(flatEntry!.triangles).toBeGreaterThan(20)
  expect(lanternEntry!.triangles).toBeGreaterThan(80)
  expect(openingEntry!.triangles).toBeGreaterThan(40)
  expect(slidingEntry!.triangles).toBeGreaterThan(40)
  // All skylights sit up on the second-floor roof slope (level1 baseY=3 + roof Y=3 + slope > 6.5m)
  expect(flatEntry!.min[1]).toBeGreaterThan(6.5)
  expect(openingEntry!.min[1]).toBeGreaterThan(6.5)
  expect(slidingEntry!.min[1]).toBeGreaterThan(6.5)
  // Lantern apex rises higher than flat skylight at the same slope station (z = 1.5)
  expect(lanternEntry!.max[1]).toBeGreaterThan(flatEntry!.max[1] + 0.1)
})

test('headless IFC carries vegetation and rock kinds (rock, hedge, lawn, planting, tree) at low-poly export detail', async () => {
  const site = SiteNode.parse({})
  const rock = RockNode.parse({
    parentId: site.id,
    polygon: [
      [-8, -6],
      [-6, -7],
      [-5, -5],
      [-6.5, -4],
    ],
    height: 1.8,
    rockType: 'granite',
    seed: 5,
  })
  const hedge = HedgeNode.parse({
    parentId: site.id,
    path: [
      [0, -8],
      [6, -8],
    ],
    height: 1.6,
    width: 0.75,
    clip: 0.85,
  })
  const lawn = LawnNode.parse({
    parentId: site.id,
    outline: [
      [-4, 2],
      [4, 2],
      [4, 8],
      [-4, 8],
    ],
    color: '#5a7f34',
  })
  const planting = PlantingNode.parse({
    parentId: site.id,
    outline: [
      [6, 2],
      [10, 2],
      [10, 5],
      [6, 5],
    ],
    ground: 'mulch',
    edging: 'steel',
  })
  const tree = TreeNode.parse({
    parentId: site.id,
    position: [12, 0, -4],
    form: 'round',
    heightM: 7.5,
    foliage: '#4f8636',
    density: 0.85,
    seed: 9,
  })
  site.children = [rock.id, hedge.id, lawn.id, planting.id, tree.id]

  const nodes = Object.fromEntries([site, rock, hedge, lawn, planting, tree].map((n) => [n.id, n]))

  const result = buildIfcExport({
    nodes: nodes as never,
    buildGeometry: createBuiltinGeometryBuilder(nodes as never),
  })
  expect(result.summary.skipped).toEqual([])

  const byTag = await inspectIfcMeshesByTag(result.ifc)

  const rockEntry = byTag.get(rock.id)
  expect(rockEntry).toBeDefined()
  expect(rockEntry!.triangles).toBeGreaterThan(20)
  expect(rockEntry!.triangles).toBeLessThanOrEqual(600)
  expect(rockEntry!.max[1]).toBeGreaterThan(1.4)

  const hedgeEntry = byTag.get(hedge.id)
  expect(hedgeEntry).toBeDefined()
  expect(hedgeEntry!.triangles).toBeGreaterThan(20)
  expect(hedgeEntry!.triangles).toBeLessThan(3000)
  expect(hedgeEntry!.max[0] - hedgeEntry!.min[0]).toBeGreaterThan(5.5)
  expect(hedgeEntry!.max[1]).toBeGreaterThan(1.3)

  const lawnEntry = byTag.get(lawn.id)
  expect(lawnEntry).toBeDefined()
  expect(lawnEntry!.triangles).toBeGreaterThan(0)
  expect(lawnEntry!.max[0] - lawnEntry!.min[0]).toBeCloseTo(8, 1)
  expect(lawnEntry!.max[2] - lawnEntry!.min[2]).toBeCloseTo(6, 1)

  const plantingEntry = byTag.get(planting.id)
  expect(plantingEntry).toBeDefined()
  expect(plantingEntry!.triangles).toBeGreaterThan(40)
  expect(plantingEntry!.max[1]).toBeGreaterThan(0.5)

  const treeEntry = byTag.get(tree.id)
  expect(treeEntry).toBeDefined()
  expect(treeEntry!.triangles).toBeGreaterThan(50)
  expect(treeEntry!.triangles).toBeLessThanOrEqual(650)
  expect(treeEntry!.max[1] - treeEntry!.min[1]).toBeCloseTo(7.5, 0)
  expect((treeEntry!.min[0] + treeEntry!.max[0]) / 2).toBeCloseTo(12, 0)
})

test('headless IFC exports bare lean-to-extension canopies (mono wall-hosted and freestanding gable) with roof, columns, and drainage', async () => {
  const level = LevelNode.parse({ height: 3.0 })
  const wall = WallNode.parse({
    parentId: level.id,
    start: [0, 0],
    end: [6, 0],
    height: 3.0,
    thickness: 0.2,
  })
  // Bare canopies: children = [] (viewer never ran LeanToExtensionSystem)
  const monoCanopy = LeanToExtensionNode.parse({
    parentId: wall.id,
    position: [3, 0, 0.1],
    span: 4.5,
    autoSpan: false,
    projection: 2.5,
    highEdgeHeight: 2.7,
    pitch: 10,
    gutterEnabled: true,
    downspoutEnabled: true,
  })
  const gableCanopy = LeanToExtensionNode.parse({
    parentId: level.id,
    position: [12, 0, 4],
    hostKind: 'freestanding',
    canopyForm: 'gable',
    span: 5,
    projection: 2.2,
    highEdgeHeight: 2.9,
    pitch: 15,
    gutterEnabled: true,
    downspoutEnabled: true,
  })
  wall.children = [monoCanopy.id]
  level.children = [wall.id, gableCanopy.id]

  const nodes = Object.fromEntries([level, wall, monoCanopy, gableCanopy].map((n) => [n.id, n]))

  const result = buildIfcExport({
    nodes: nodes as never,
    buildGeometry: createBuiltinGeometryBuilder(nodes as never),
  })
  expect(result.summary.skipped).toEqual([])

  const byTag = await inspectIfcMeshesByTag(result.ifc)

  const monoEntry = byTag.get(monoCanopy.id)
  expect(monoEntry).toBeDefined()
  // Framing + roof shell + posts + gutter + downspout => substantial geometry
  expect(monoEntry!.triangles).toBeGreaterThan(200)
  expect(monoEntry!.max[0] - monoEntry!.min[0]).toBeGreaterThan(4.4)
  expect(monoEntry!.max[1]).toBeGreaterThan(2.5)
  expect(monoEntry!.min[1]).toBeLessThan(0.1)

  const gableEntry = byTag.get(gableCanopy.id)
  expect(gableEntry).toBeDefined()
  expect(gableEntry!.triangles).toBeGreaterThan(300)
  expect((gableEntry!.min[0] + gableEntry!.max[0]) / 2).toBeCloseTo(12, 0)
  expect(gableEntry!.max[1]).toBeGreaterThan(2.7)
  expect(gableEntry!.min[1]).toBeLessThan(0.1)
})

test('headless IFC exports persisted canopy framing without duplicating persisted managed children', async () => {
  const level = LevelNode.parse({ height: 3.0 })
  const canopy = LeanToExtensionNode.parse({
    parentId: level.id,
    position: [0, 0, 0],
    hostKind: 'freestanding',
    canopyForm: 'mono',
    span: 4,
    projection: 2.4,
    highEdgeHeight: 2.8,
    pitch: 10,
  })
  const roof = RoofNode.parse({
    parentId: canopy.id,
    position: [0, 0, 0],
    metadata: { managedByLeanTo: canopy.id, leanToRole: 'roof' },
  })
  const segment = RoofSegmentNode.parse({
    parentId: roof.id,
    position: [0, 2.5, 1.2],
    roofType: 'shed',
    width: 4.3,
    depth: 2.65,
    pitch: 10,
    wallHeight: 0,
    wallShell: 'omit',
    metadata: {
      managedByLeanTo: canopy.id,
      leanToRole: 'roof-segment',
      leanToRoofPlane: 'primary',
    },
  })
  const post = ColumnNode.parse({
    parentId: canopy.id,
    position: [-1.92, 0, 2.32],
    height: 2.3,
    width: 0.16,
    depth: 0.16,
    crossSection: 'square',
    metadata: {
      managedByLeanTo: canopy.id,
      leanToRole: 'post',
      leanToPostIndex: 0,
      leanToPostSide: 'low',
    },
  })
  roof.children = [segment.id]
  canopy.children = [roof.id, post.id]
  level.children = [canopy.id]

  const nodes = Object.fromEntries([level, canopy, roof, segment, post].map((n) => [n.id, n]))
  const result = buildIfcExport({
    nodes: nodes as never,
    buildGeometry: createBuiltinGeometryBuilder(nodes as never),
  })
  expect(result.summary.skipped).toEqual([])

  const byTag = await inspectIfcMeshesByTag(result.ifc)
  expect(byTag.get(canopy.id)?.triangles).toBeGreaterThan(20)
  expect(byTag.get(post.id)?.triangles).toBeGreaterThan(10)
  expect(result.summary.elements.IFCROOF).toBe(1)
  expect(result.summary.elements.IFCCOLUMN).toBe(1)
})

function combinedIfcBounds(
  byTag: Awaited<ReturnType<typeof inspectIfcMeshesByTag>>,
  tags: readonly string[],
) {
  const min: [number, number, number] = [Infinity, Infinity, Infinity]
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity]
  for (const tag of tags) {
    const entry = byTag.get(tag)
    if (!entry) continue
    for (let axis = 0; axis < 3; axis++) {
      min[axis] = Math.min(min[axis]!, entry.min[axis]!)
      max[axis] = Math.max(max[axis]!, entry.max[axis]!)
    }
  }
  return { min, max }
}

test('headless IFC gives identical bounds for bare and persisted canopies on a curved wall', async () => {
  const level = LevelNode.parse({ height: 3.0 })
  const wall = WallNode.parse({
    parentId: level.id,
    start: [0, 0],
    end: [6, 0],
    height: 3.0,
    thickness: 0.2,
    curveOffset: 1,
  })
  const quarterArc = getWallCurveLength(wall) * 0.25
  const bareCanopy = LeanToExtensionNode.parse({
    parentId: wall.id,
    position: [quarterArc, 0, 0.1],
    span: 2.5,
    autoSpan: false,
    projection: 2.0,
    highEdgeHeight: 2.6,
    pitch: 10,
    gutterEnabled: true,
    downspoutEnabled: true,
  })
  const bareNodes: Record<string, AnyNode> = Object.fromEntries(
    [{ ...level, children: [wall.id] }, { ...wall, children: [bareCanopy.id] }, bareCanopy].map(
      (n) => [n.id, n],
    ),
  )

  const bareExport = buildIfcExport({
    nodes: bareNodes as never,
    buildGeometry: createBuiltinGeometryBuilder(bareNodes),
  })
  expect(bareExport.summary.skipped).toEqual([])
  const bareTags = await inspectIfcMeshesByTag(bareExport.ifc)
  const bareBounds = combinedIfcBounds(bareTags, [bareCanopy.id])

  // Materialize the full managed assembly (roof, segment, gutter, downspout, posts)
  const deps = resolveLeanToGeometryDependenciesForNodes(bareCanopy, bareNodes)
  const effectiveCanopy = deps.effectiveLeanTo as unknown as LeanToExtensionNode
  const roof = deps.roof as unknown as RoofNode
  const segments = (deps.segments ?? []) as unknown as RoofSegmentNode[]
  const gutters = (deps.gutters ?? []) as unknown as GutterNode[]
  const downspouts = (deps.downspouts ?? []) as unknown as DownspoutNode[]
  const posts = (deps.posts ?? []) as unknown as ColumnNode[]

  const persistedCanopy: LeanToExtensionNode = {
    ...effectiveCanopy,
    children: [roof.id, ...posts.map((post) => post.id)],
  }
  const persistedNodes: Record<string, AnyNode> = Object.fromEntries(
    [
      { ...level, children: [wall.id] },
      { ...wall, children: [persistedCanopy.id] },
      persistedCanopy,
      roof,
      ...segments,
      ...gutters,
      ...downspouts,
      ...posts,
    ].map((n) => [n.id, n]),
  )

  const persistedExport = buildIfcExport({
    nodes: persistedNodes as never,
    buildGeometry: createBuiltinGeometryBuilder(persistedNodes),
  })
  expect(persistedExport.summary.skipped).toEqual([])
  const persistedTags = await inspectIfcMeshesByTag(persistedExport.ifc)
  const assemblyIds = [
    persistedCanopy.id,
    roof.id,
    ...segments.map((s) => s.id),
    ...gutters.map((g) => g.id),
    ...downspouts.map((d) => d.id),
    ...posts.map((p) => p.id),
  ]
  const persistedBounds = combinedIfcBounds(persistedTags, assemblyIds)

  expect(persistedTags.get(roof.id)?.triangles).toBeGreaterThan(20)
  expect(persistedTags.get(gutters[0]!.id)?.triangles).toBeGreaterThan(10)
  expect(persistedTags.get(downspouts[0]!.id)?.triangles).toBeGreaterThan(10)
  for (const post of posts) {
    expect(persistedTags.get(post.id)?.triangles).toBeGreaterThan(10)
  }
  // Verify the curved-wall pose shift actually moved the canopy off the straight chord Z=0.1
  expect(Math.abs(bareBounds.min[2])).toBeGreaterThan(0.5)
  for (const axis of [0, 1, 2] as const) {
    expect(persistedBounds.min[axis]).toBeCloseTo(bareBounds.min[axis], 2)
    expect(persistedBounds.max[axis]).toBeCloseTo(bareBounds.max[axis], 2)
  }
})

test('headless IFC fills missing managed children on a partially persisted gable canopy', async () => {
  const level = LevelNode.parse({ height: 3.0 })
  const bareGable = LeanToExtensionNode.parse({
    parentId: level.id,
    position: [0, 0, 0],
    hostKind: 'freestanding',
    canopyForm: 'gable',
    highSideMode: 'independent-high-beam',
    span: 5,
    projection: 2.2,
    highEdgeHeight: 2.9,
    pitch: 15,
    gutterEnabled: true,
    downspoutEnabled: true,
  })
  const bareNodes: Record<string, AnyNode> = Object.fromEntries(
    [{ ...level, children: [bareGable.id] }, bareGable].map((n) => [n.id, n]),
  )
  const bareExport = buildIfcExport({
    nodes: bareNodes as never,
    buildGeometry: createBuiltinGeometryBuilder(bareNodes),
  })
  expect(bareExport.summary.skipped).toEqual([])
  const bareTags = await inspectIfcMeshesByTag(bareExport.ifc)
  const bareBounds = combinedIfcBounds(bareTags, [bareGable.id])

  // Persist only the roof, primary segment + its drainage, and 1 of 6 posts
  const deps = resolveLeanToGeometryDependenciesForNodes(bareGable, bareNodes)
  const effectiveGable = deps.effectiveLeanTo as unknown as LeanToExtensionNode
  const roof = deps.roof as unknown as RoofNode
  const segments = (deps.segments ?? []) as unknown as RoofSegmentNode[]
  const gutters = (deps.gutters ?? []) as unknown as GutterNode[]
  const downspouts = (deps.downspouts ?? []) as unknown as DownspoutNode[]
  const posts = (deps.posts ?? []) as unknown as ColumnNode[]
  const primarySegment = segments.find(
    (s) => (s.metadata as Record<string, unknown> | undefined)?.leanToRoofPlane !== 'opposite',
  )!
  const primaryGutter = gutters.find((g) => g.roofSegmentId === primarySegment.id)!
  const primaryDownspout = downspouts.find((d) => d.gutterId === primaryGutter.id)!
  const persistedPost = posts[0]!

  const partialRoof: RoofNode = { ...roof, children: [primarySegment.id] }
  const partialCanopy: LeanToExtensionNode = {
    ...effectiveGable,
    children: [partialRoof.id, persistedPost.id],
  }
  const partialNodes: Record<string, AnyNode> = Object.fromEntries(
    [
      { ...level, children: [partialCanopy.id] },
      partialCanopy,
      partialRoof,
      { ...primarySegment, children: [primaryGutter.id, primaryDownspout.id] },
      primaryGutter,
      primaryDownspout,
      persistedPost,
    ].map((n) => [n.id, n]),
  )

  const partialExport = buildIfcExport({
    nodes: partialNodes as never,
    buildGeometry: createBuiltinGeometryBuilder(partialNodes),
  })
  expect(partialExport.summary.skipped).toEqual([])
  const partialTags = await inspectIfcMeshesByTag(partialExport.ifc)
  const partialBounds = combinedIfcBounds(partialTags, [
    partialCanopy.id,
    partialRoof.id,
    primarySegment.id,
    primaryGutter.id,
    primaryDownspout.id,
    persistedPost.id,
  ])

  for (const axis of [0, 1, 2] as const) {
    expect(partialBounds.min[axis]).toBeCloseTo(bareBounds.min[axis], 2)
    expect(partialBounds.max[axis]).toBeCloseTo(bareBounds.max[axis], 2)
  }
})

test('headless IFC gives identical bounds for legacy level-parented and building-parented elevators', async () => {
  const site = SiteNode.parse({})
  const building = BuildingNode.parse({ parentId: site.id })
  const ground = LevelNode.parse({ parentId: building.id, level: 0, height: 3.0 })
  const upper = LevelNode.parse({ parentId: building.id, level: 1, height: 3.0 })

  const legacyElevator = ElevatorNode.parse({
    parentId: upper.id,
    position: [2, 0, 1],
    fromLevelId: ground.id,
    toLevelId: upper.id,
  })
  const legacyNodes: Record<string, AnyNode> = Object.fromEntries(
    [
      { ...site, children: [building.id] },
      { ...building, children: [ground.id, upper.id] },
      ground,
      { ...upper, children: [legacyElevator.id] },
      legacyElevator,
    ].map((n) => [n.id, n]),
  )

  const migratedElevator: ElevatorNode = {
    ...legacyElevator,
    parentId: building.id,
  }
  const migratedNodes: Record<string, AnyNode> = Object.fromEntries(
    [
      { ...site, children: [building.id] },
      { ...building, children: [ground.id, upper.id, migratedElevator.id] },
      ground,
      upper,
      migratedElevator,
    ].map((n) => [n.id, n]),
  )

  const legacyExport = buildIfcExport({
    nodes: legacyNodes as never,
    buildGeometry: createBuiltinGeometryBuilder(legacyNodes),
  })
  const migratedExport = buildIfcExport({
    nodes: migratedNodes as never,
    buildGeometry: createBuiltinGeometryBuilder(migratedNodes),
  })
  expect(legacyExport.summary.skipped).toEqual([])
  expect(migratedExport.summary.skipped).toEqual([])

  const legacyTags = await inspectIfcMeshesByTag(legacyExport.ifc)
  const migratedTags = await inspectIfcMeshesByTag(migratedExport.ifc)
  const legacyEntry = legacyTags.get(legacyElevator.id)
  const migratedEntry = migratedTags.get(migratedElevator.id)
  expect(legacyEntry).toBeDefined()
  expect(migratedEntry).toBeDefined()

  expect(migratedEntry!.min[1]).toBeCloseTo(0, 2)
  expect(migratedEntry!.max[1]).toBeCloseTo(6, 2)
  for (const axis of [0, 1, 2] as const) {
    expect(legacyEntry!.min[axis]).toBeCloseTo(migratedEntry!.min[axis], 2)
    expect(legacyEntry!.max[axis]).toBeCloseTo(migratedEntry!.max[axis], 2)
  }
})
