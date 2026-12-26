import { afterEach, expect, test } from 'bun:test'
import * as Core from '@pascal-app/core'
import type { JsonValue, PlainGeometryResult } from '@pascal-app/core/geometry'
import { ProceduralItemNode, parseRecipe } from '@pascal-app/core/procedural-items'
import * as Viewer from '@pascal-app/viewer'
import * as ViewerGeometry from '@pascal-app/viewer/geometry'
import { Box3, type Material, Matrix4, type Mesh, type MeshStandardMaterial, Vector3 } from 'three'
import { computeBoundsTree } from 'three-mesh-bvh'
import jointJson from '../../../../core/src/procedural-items/__fixtures__/joint_cabinet.json'
import { collectCabinetFlameObjects } from '../../cabinet/flame-index'
import { animateCabinetFlames } from '../../cabinet/system'
import { resolveCeilingGeometryDependenciesForNodes } from '../../ceiling/plain-geometry'
import { resolveDoorGeometryDependenciesForNodes } from '../../door/plain-geometry'
import { resolveElevatorGeometryDependenciesForNodes } from '../../elevator/plain-geometry'
import { buildFenceGeometry } from '../../fence/geometry'
import { resolveFenceGeometryDependenciesForNodes } from '../../fence/plain-geometry'
import { resolveFenceFeatureGeometryDependencies } from '../../fence-feature/plain-geometry'
import * as Nodes from '../../geometry'
import {
  createLeanToAssembly,
  managedLeanToPostIndex,
  managedLeanToPostSide,
  managedLeanToRoofPlane,
  resolveLeanToPostBaseYAtLocalPosition,
} from '../../lean-to-extension/assembly'
import { resolveLeanToGeometryDependenciesForNodes } from '../../lean-to-extension/plain-geometry'
import { synthesizeMissingLeanToChildren } from '../../lean-to-extension/reconcile'
import { ridgeVentMaterialSlots } from '../../ridge-vent/plain-geometry'
import {
  buildPlainRoofGeometry,
  buildPlainRoofSegmentGeometry,
  resolveRoofGeometryDependencies,
} from '../../roof/plain-geometry'
import { skylightSegmentLocalPose } from '../../skylight/plain-geometry'
import { slabRenderDefinition } from '../../slab/definition.render'
import { slabPaint } from '../../slab/paint'
import { resolveSlabGeometryContext } from '../../slab/plain-geometry'
import { buildCurtainWallGeometry } from '../../wall/curtain-wall-geometry'
import { buildPlainWallGeometry, buildWallPlainInput } from '../../wall/plain-geometry'
import { buildRailingWallGeometry } from '../../wall/railing-wall-geometry'
import { expectBounds, expectTransferable, measurePlain, meshesOf } from './plain-geometry'

afterEach(() => Viewer.clearMaterialCache())

const input = <N>(node: N, deps: unknown = {}) => ({
  node,
  deps: deps as never,
  detail: 'high' as const,
  depsVersion: 't',
})
const byId = (...nodes: Core.AnyNode[]) =>
  Object.fromEntries(nodes.map((n) => [n.id, n])) as Record<Core.AnyNodeId, Core.AnyNode>
const square = (x: number, z: number, size: number): [number, number][] => [
  [x, z],
  [x + size, z],
  [x + size, z + size],
  [x, z + size],
]
const slotColor = (result: PlainGeometryResult, slotId: string) =>
  (
    Viewer.materialForGeometrySlot(
      result.materialSlots.find((s) => s.slotId === slotId)!,
      'front',
      {
        textures: true,
      },
    ) as MeshStandardMaterial
  ).color.getHexString()
const hasPart = (result: PlainGeometryResult, prefix: string) =>
  result.parts.some((p) => p.partId.startsWith(prefix))

test('headless builder resolves host dependencies for every scene-resolved kind', () => {
  const level = Core.LevelNode.parse({ height: 3 })
  const wall = Core.WallNode.parse({
    parentId: level.id,
    start: [0, 0],
    end: [5, 0],
    thickness: 0.3,
  })
  const door = Core.DoorNode.parse({ parentId: wall.id, position: [1.5, 1.05, 0] })
  const win = Core.WindowNode.parse({ parentId: wall.id, position: [3.5, 1.4, 0] })
  const curtain = Core.WallNode.parse({
    parentId: level.id,
    start: [0, 4],
    end: [6, 4],
    wallType: 'curtain',
  })
  const deckZone = Core.ZoneNode.parse({
    name: 'Zone',
    parentId: level.id,
    roomType: 'deck',
    polygon: square(0, 0, 4),
  })
  const deck = Core.SlabNode.parse({
    parentId: level.id,
    polygon: square(0, 0, 4),
    elevation: 0.6,
    boundary: 'auto',
    zoneIds: [deckZone.id],
  })
  const ceiling = Core.CeilingNode.parse({
    parentId: level.id,
    polygon: square(0, 0, 5),
    holes: [square(2, 2, 1)],
  })
  const column = Core.ColumnNode.parse({ supportStyle: 'a-frame', braceBottomSpread: 1.6 })
  const run = Core.CabinetNode.parse({})
  const module = Core.CabinetModuleNode.parse({ parentId: run.id })
  run.children = [module.id]
  level.children = [wall.id, curtain.id, deckZone.id, deck.id, ceiling.id]
  const nodes = byId(level, wall, door, win, curtain, deckZone, deck, ceiling, column, run, module)
  expect(resolveDoorGeometryDependenciesForNodes(door, nodes).wallThickness).toBeCloseTo(0.3, 6)
  const build = Nodes.createBuiltinGeometryBuilder(nodes)
  for (const node of [door, win, curtain, deck, ceiling, column, run]) {
    const result = build(node)!
    expectTransferable(result)
    expect(result.parts.length).toBeGreaterThan(0)
  }
  expect(build(column)!.parts.map((p) => p.materialSlot)).toEqual(['frame'])
  expect(build(run)!.parts.map((p) => p.metadata?.slotId)).toEqual(
    expect.arrayContaining(['countertop', 'plinth']),
  )
})

test('curved, curtain and railing walls match their direct builders', () => {
  const level = Core.LevelNode.parse({ height: 3 })
  const curved = Core.WallNode.parse({
    parentId: level.id,
    start: [0, 0],
    end: [5, 0],
    height: 3,
    curveOffset: 1.1,
  })
  const curtain = Core.WallNode.parse({
    parentId: level.id,
    start: [0, 4],
    end: [6, 4],
    height: 3,
    thickness: 0.15,
    wallType: 'curtain',
    curtainWall: { spandrel: 'bottom' },
  })
  const railing = Core.WallNode.parse({
    parentId: level.id,
    start: [0, 8],
    end: [4, 8],
    height: 1.05,
    thickness: 0.1,
    wallType: 'railing',
  })
  level.children = [curved.id, curtain.id, railing.id]
  const nodes = byId(level, curved, curtain, railing)
  const plain = (wall: Core.WallNode) => buildPlainWallGeometry(buildWallPlainInput(wall, nodes))
  expect(plain(curved).bounds[5] - plain(curved).bounds[2]).toBeGreaterThan(1)
  const curtainPlain = plain(curtain)
  const glassSlot = curtainPlain.materialSlots.find((s) => s.slotId === 'curtain-glass')!
  expect([glassSlot.surfaceRole, glassSlot.shader, glassSlot.default?.transparent]).toEqual([
    'glazing',
    'glass',
    true,
  ])
  const glass = curtainPlain.parts.find((p) => p.materialSlot === 'curtain-glass')!
  expect([glass.occluder, glass.castShadow]).toEqual([false, false])
  for (const [result, direct] of [
    [
      curtainPlain,
      buildCurtainWallGeometry(
        curtain,
        ViewerGeometry.generateExtrudedWall(
          curtain,
          [],
          Core.calculateLevelMiters([curtain]),
          0,
          0,
          undefined,
          3,
        ),
      ),
    ],
    [plain(railing), buildRailingWallGeometry(railing, [], [curved, curtain, railing])],
  ] as const) {
    direct.computeBoundingBox()
    const box = direct.boundingBox!
    expectBounds(result.bounds, [...box.min.toArray(), ...box.max.toArray()], 4)
    direct.dispose()
  }
})

test('fence support: headless lift and terrain profile match the live viewer sampler', () => {
  const level = Core.LevelNode.parse({ id: 'level_fence_auto_support', height: 3 })
  const slab = Core.SlabNode.parse({
    parentId: level.id,
    elevation: 1,
    polygon: [
      [0, -2],
      [6, -2],
      [6, 4],
      [0, 4],
    ],
  })
  const onSlab = Core.FenceNode.parse({
    parentId: level.id,
    start: [1, 0],
    end: [5, 0],
    path: [
      [1, 0],
      [3, 1.5],
      [5, 0],
    ],
    surfaceMode: 'auto',
  })
  const crossing = Core.FenceNode.parse({
    parentId: level.id,
    start: [-2, 0],
    end: [4, 0],
    path: [
      [-2, 0],
      [1, 1],
      [4, 0],
    ],
    surfaceMode: 'auto',
  })
  level.children = [slab.id, onSlab.id, crossing.id]
  const nodes = byId(level, slab, onSlab, crossing)
  const restore = Core.nodeRegistry._snapshot()
  try {
    Core.registerNode(slabRenderDefinition as never)
    for (const [fence, lift] of [
      [onSlab, 1],
      [crossing, 0],
    ] as const) {
      const live = buildFenceGeometry(fence, {
        resolve: (id) => nodes[id] as never,
        parent: level,
        children: [],
        siblings: [onSlab, crossing].filter((f) => f.id !== fence.id),
        levelBaseAt: () => 0,
        supportHeightAt: (x, z, host) =>
          Viewer.createSceneSupportHeightSampler(nodes, level.id, host)(x, z),
      })
      const box = new Box3().setFromObject(live)
      expect(box.min.y).toBeCloseTo(lift, 2)
      Core.nodeRegistry._reset()
      const deps = resolveFenceGeometryDependenciesForNodes(fence, nodes)
      expect(deps.lift).toBeCloseTo(lift, 5)
      if (fence === crossing)
        expect(deps.terrainProfile?.some((y) => Math.abs(y - 1) < 1e-4)).toBe(true)
      const headless = Nodes.createBuiltinGeometryBuilder(nodes)(fence)!
      expect([headless.bounds[1], headless.bounds[4]]).toEqual([
        expect.closeTo(box.min.y, 2),
        expect.closeTo(box.max.y, 2),
      ])
      Viewer.disposeObject3DResources(live)
      Core.registerNode(slabRenderDefinition as never)
    }
  } finally {
    restore()
  }
})

test('fence gate keeps one leaf pivot and a stripped pick box; openings frame posts', () => {
  const fence = Core.FenceNode.parse({ start: [0, 0], end: [4, 0], style: 'picket' })
  const gate = Core.FenceGateNode.parse({
    parentId: fence.id,
    center: 2,
    width: 1.1,
    openAngle: 35,
  })
  const opening = Core.FenceOpeningNode.parse({ parentId: fence.id, center: 2, width: 1 })
  const build = (feature: Core.FenceGateNode | Core.FenceOpeningNode) => {
    const ctx: Core.GeometryContext = {
      resolve: (id) => (id === fence.id ? fence : feature) as never,
      parent: fence,
      children: [],
      siblings: [],
    }
    return Nodes.buildPlainFenceFeatureGeometry(
      input(feature, resolveFenceFeatureGeometryDependencies(feature, ctx)),
    )
  }
  const gateObject = Viewer.plainGeometryToObject3D(build(gate), gate.id)
  const flags = { pivot: 0, pick: 0 }
  gateObject.traverse((o) => {
    if (o.userData.pascalFenceGateLeaf) flags.pivot++
    if (o.userData.pascalExport === 'strip') flags.pick++
  })
  expect(flags).toEqual({ pivot: 1, pick: 1 })
  Viewer.disposeObject3DResources(gateObject)
  const openingParts = build(opening).parts
  expect(openingParts.some((p) => p.metadata?.pascalExport === 'strip')).toBe(true)
  expect(openingParts.some((p) => p.materialSlot === 'posts')).toBe(true)
})

test('material precedence: explicit paint, then inherited or legacy finishes', () => {
  const roof = Core.RoofNode.parse({ id: 'roof_rv_paint', topMaterialPreset: '#112233' })
  const segment = Core.RoofSegmentNode.parse({ parentId: roof.id })
  const painted = Core.RoofSegmentNode.parse({
    parentId: roof.id,
    topMaterial: { properties: { color: '#00aa55' } },
  })
  const ventColor = (vent: Core.RidgeVentNode, seg: Core.RoofSegmentNode) =>
    (
      Viewer.materialForGeometrySlot(ridgeVentMaterialSlots(vent, seg, roof)[0]!, 'front', {
        textures: true,
      }) as MeshStandardMaterial
    ).color.getHexString()
  const vent = Core.RidgeVentNode.parse({ roofSegmentId: segment.id })
  expect(
    ventColor(
      Core.RidgeVentNode.parse({
        roofSegmentId: segment.id,
        material: { properties: { color: '#ff0000' } },
      }),
      segment,
    ),
  ).toBe('ff0000')
  expect(ventColor(vent, segment)).toBe('112233')
  expect(ventColor(vent, painted)).toBe('00aa55')

  // Unresolved slot references fall back to the legacy inline material; resolved ones win.
  const material = {
    preset: 'custom' as const,
    properties: { color: '#cc0000', roughness: 0.5, metalness: 0 },
  }
  for (const [build, slot, base] of [
    [
      Nodes.buildPlainColumnGeometry,
      'shaft',
      Core.ColumnNode.parse({
        crossSection: 'round',
        material,
        materialPreset: 'library:unavailable-preset',
      }),
    ],
    [
      (i: never) => ViewerGeometry.buildPlainWindowGeometry(i),
      'frame',
      Core.WindowNode.parse({ windowType: 'fixed', material }),
    ],
    [
      Nodes.buildPlainSlabGeometry,
      'surface',
      Core.SlabNode.parse({ polygon: square(0, 0, 4), material }),
    ],
  ] as const) {
    const run = (ref: string) =>
      build(input({ ...base, slots: { [slot]: ref } }, { wallThickness: 0.2 }) as never)
    expect(slotColor(run('scene:missing'), slot)).toBe('cc0000')
    expect(slotColor(run('#228844'), slot)).toBe('228844')
  }
})

test('glass stays transparent and non-occluding, in clay mode too', () => {
  const glassSegment = {
    type: 'glass',
    heightRatio: 1,
    columnRatios: [1],
    dividerThickness: 0.03,
    panelDepth: 0.01,
    panelInset: 0.04,
  } as const
  for (const result of [
    ViewerGeometry.buildPlainDoorGeometry(
      input(Core.DoorNode.parse({ doorType: 'french', width: 1.4, segments: [glassSegment] }), {
        wallThickness: 0.2,
      }),
    ),
    ViewerGeometry.buildPlainWindowGeometry(
      input(Core.WindowNode.parse({ windowType: 'fixed' }), { wallThickness: 0.2 }),
    ),
  ]) {
    const slot = result.materialSlots.find((m) => m.slotId === 'glass')!
    expect([slot.surfaceRole, slot.shader]).toEqual(['glazing', 'glass'])
    for (const part of result.parts.filter((p) => p.materialSlot === 'glass'))
      expect(part.occluder).toBe(false)
    for (const textures of [true, false]) {
      const mat = Viewer.materialForGeometrySlot(slot, 'front', { textures, colorPreset: 'clay' })
      expect([mat.transparent, mat.opacity < 1]).toEqual([true, true])
    }
  }
  const cabinet = Nodes.buildPlainCabinetGeometry(
    input(Core.CabinetModuleNode.parse({ stack: [{ id: 'g', type: 'door', doorType: 'glass' }] })),
  )
  const glassParts = cabinet.parts.filter((p) => p.metadata?.slotId === 'glass')
  expect(glassParts.length).toBeGreaterThan(0)
  for (const part of glassParts)
    expect([part.surfaceRole, part.occluder]).toEqual(['glazing', false])
  const clay = Viewer.plainGeometryToObject3D(cabinet, 'c', {
    textures: false,
    colorPreset: 'clay',
  })
  const clayGlass = meshesOf(clay).filter((m) => m.userData.slotId === 'glass')
  expect(clayGlass.length).toBeGreaterThan(0)
  for (const mesh of clayGlass) expect((mesh.material as Material).transparent).toBe(true)
  Viewer.disposeObject3DResources(clay)
})

test('legacy slab glass preset stays opaque unless the surface slot is painted glass', () => {
  const surface = (extra: Partial<Core.SlabNode>) => {
    const result = Nodes.buildPlainSlabGeometry(
      input(
        Core.SlabNode.parse({
          polygon: square(0, 0, 4),
          materialPreset: 'library:preset-glass',
          ...extra,
        }),
      ),
    )
    return Viewer.materialForGeometrySlot(
      result.materialSlots.find((s) => s.slotId === 'surface')!,
      'front',
      { textures: true },
    )
  }
  for (const mat of [surface({}), surface({ slots: { surface: 'scene:missing' } })]) {
    expect([mat.transparent, mat.opacity, mat.depthWrite]).toEqual([false, 1, true])
    expect(mat.userData.isGlass).toBeFalsy()
  }
  const painted = surface({ slots: { surface: 'library:preset-glass' } })
  expect([painted.transparent, painted.opacity < 1]).toEqual([true, true])
})

test('slab: recessed pools keep elevation; deck framing and piers are not paintable', () => {
  const pool = Nodes.buildPlainSlabGeometry(
    input(
      Core.SlabNode.parse({
        polygon: square(0, 0, 4),
        elevation: -1.2,
        recessed: true,
        recessedRimElevation: 0.05,
      }),
    ),
  )
  const poolObject = Viewer.plainGeometryToObject3D(pool, 'pool')
  expect(meshesOf(poolObject).map((m) => m.position.y)).toEqual(
    meshesOf(poolObject).map(() => expect.closeTo(-1.2, 5)),
  )
  Viewer.disposeObject3DResources(poolObject)

  const level = Core.LevelNode.parse({ height: 3 })
  const zone = Core.ZoneNode.parse({
    name: 'Zone',
    parentId: level.id,
    roomType: 'deck',
    polygon: square(0, 0, 4),
  })
  const deck = Core.SlabNode.parse({
    parentId: level.id,
    polygon: square(0, 0, 4),
    elevation: 0.6,
    boundary: 'auto',
    zoneIds: [zone.id],
  })
  level.children = [zone.id, deck.id]
  const context = resolveSlabGeometryContext(deck, byId(level, zone, deck))
  const root = Viewer.plainGeometryToObject3D(
    Nodes.buildPlainSlabGeometry(input(deck, { context })),
    deck.id,
  )
  const role = (slot: string | null) => {
    const mesh = meshesOf(root).find((m) =>
      slot
        ? m.userData.materialSlot === slot
        : !String(m.userData.materialSlot).startsWith('deck-'),
    )!
    return slabPaint.resolveRole({ node: deck, materialIndex: null, hitObject: mesh })
  }
  expect([role('deck-frame'), role('deck-piers')]).toEqual([null, null])
  expect(role(null)).toEqual(expect.any(String))
  Viewer.disposeObject3DResources(root)
})

test('door reveals stay unpaintable while casings expose casing-a and casing-b', () => {
  const level = Core.LevelNode.parse({})
  const wall = Core.WallNode.parse({
    parentId: level.id,
    start: [0, 0],
    end: [6, 0],
    thickness: 0.2,
  })
  const door = Core.DoorNode.parse({
    parentId: wall.id,
    position: [3, 1.05, 0],
    doorType: 'pocket',
    casingFaceA: true,
    casingFaceB: true,
    casingWidth: 0.08,
  })
  const deps = resolveDoorGeometryDependenciesForNodes(door, byId(level, wall, door))
  const object = Viewer.plainGeometryToObject3D(
    ViewerGeometry.buildPlainDoorGeometry(input(door, deps)),
    door.id,
  )
  const meshes = meshesOf(object)
  expect(meshes.some((m) => m.name !== 'opening-casing' && m.userData.slotId == null)).toBe(true)
  expect(
    new Set(meshes.filter((m) => m.name === 'opening-casing').map((m) => m.userData.slotId)),
  ).toEqual(new Set(['casing-a', 'casing-b']))
  Viewer.disposeObject3DResources(object)
})

test('ceiling regions partition the surface and their finish stays out of geometryHash', () => {
  const level = Core.LevelNode.parse({ height: 3 })
  const zone = (finish: string) =>
    Core.ZoneNode.parse({
      name: 'Zone',
      id: 'zone_c',
      parentId: level.id,
      polygon: square(0, 0, 4),
      ceiling: { regions: [{ id: 'r1', polygon: square(0, 0, 2), finish }] },
    })
  const ceiling = Core.CeilingNode.parse({
    parentId: level.id,
    polygon: square(0, 0, 4),
    boundary: 'auto',
    zoneId: 'zone_c',
    height: 2.7,
  })
  const build = (finish: string) =>
    ViewerGeometry.buildPlainCeilingGeometry(
      input(
        ceiling,
        resolveCeilingGeometryDependenciesForNodes(ceiling, byId(level, zone(finish), ceiling)),
      ),
    )
  const plain = build('library:preset-white')
  expect(plain.parts.map((p) => [p.partId, p.side])).toEqual([
    ['surface', 'back'],
    ['region:r1', 'back'],
  ])
  const areas = plain.parts.map((p) => measurePlain({ ...plain, parts: [p] }).area)
  expect(areas).toEqual([expect.closeTo(12, 5), expect.closeTo(4, 5)])
  expect(build('#ff2244').geometryHash).toBe(plain.geometryHash)
})

test('roof: heel paint follows the exterior wall face and skylight cuts survive headless builds', () => {
  const level = Core.LevelNode.parse({})
  const roof = Core.RoofNode.parse({ parentId: level.id })
  const segment = Core.RoofSegmentNode.parse({ parentId: roof.id })
  const wall = Core.WallNode.parse({
    parentId: level.id,
    start: [0, 0],
    end: [6, 0],
    slots: { b: '#123456' },
  })
  roof.children = [segment.id]
  const heel = buildPlainRoofGeometry(
    input(
      roof,
      resolveRoofGeometryDependencies(roof, { sceneNodes: byId(level, roof, segment, wall) }),
    ),
  )
  expect(heel.materialSlots.find((slot) => slot.slotId === 'heel')?.defaultRef).toBe('#123456')

  const shell = Core.RoofNode.parse({ id: 'roof_plain' })
  for (const roofSystem of ['standard', 'glazed'] as const) {
    const seg = Core.RoofSegmentNode.parse({
      id: 'rseg_plain',
      parentId: shell.id,
      roofSystem,
      width: 8,
      depth: 6,
      pitch: 30,
    })
    const skylight = Core.SkylightNode.parse({
      parentId: seg.id,
      roofSegmentId: seg.id,
      position: [0, 0, 1],
      width: 1,
      height: 1,
    })
    seg.children = [skylight.id]
    shell.children = [seg.id]
    const deps = resolveRoofGeometryDependencies(seg, {
      parent: shell,
      sceneNodes: byId(shell, seg, skylight),
      children: [skylight],
    })
    expect(deps.cuts[seg.id]!.length).toBe(1)
    const cut = buildPlainRoofSegmentGeometry(input(seg, deps))
    expect(cut.geometryHash).not.toBe(
      buildPlainRoofSegmentGeometry(input(seg, { ...deps, cuts: {} })).geometryHash,
    )
    if (roofSystem === 'standard')
      expect(buildPlainRoofGeometry(input(shell, deps)).parts.length).toBeGreaterThan(0)
  }
})

test('defect 7: headless roof builds include the parent level so sibling clipping matches the viewer', () => {
  const level = Core.LevelNode.parse({ id: 'level_clip' })
  const main = Core.RoofNode.parse({ id: 'roof_main', parentId: level.id, position: [0, 3, 0] })
  const mainSeg = Core.RoofSegmentNode.parse({
    id: 'rseg_main',
    parentId: main.id,
    width: 10,
    depth: 8,
    pitch: 35,
  })
  const wing = Core.RoofNode.parse({ id: 'roof_wing', parentId: level.id, position: [4, 3, 0] })
  const wingSeg = Core.RoofSegmentNode.parse({
    id: 'rseg_wing',
    parentId: wing.id,
    width: 6,
    depth: 5,
    pitch: 30,
  })
  main.children = [mainSeg.id]
  wing.children = [wingSeg.id]
  level.children = [main.id, wing.id]
  const nodes = byId(level, main, mainSeg, wing, wingSeg)
  const deps = resolveRoofGeometryDependencies(wing, { sceneNodes: nodes })
  const plain = measurePlain(buildPlainRoofGeometry(input(wing, deps)))
  const { [level.id]: _level, ...withoutLevel } = deps.nodes
  const unclipped = measurePlain(
    buildPlainRoofGeometry(input(wing, { ...deps, nodes: withoutLevel })),
  )
  expect(plain.area).toBeLessThan(unclipped.area - 1)
  const direct = ViewerGeometry.generateMergedRoofGeometry(wing, nodes)
  expect(plain.drawVertices).toBe(direct.groups.reduce((sum, g) => sum + g.count, 0))
  direct.dispose()
})

test('defect 8: degenerate roofs emit no parts and BVH-safe placeholder geometry', () => {
  const level = Core.LevelNode.parse({ id: 'level_empty_roof' })
  const empty = Core.RoofNode.parse({ id: 'roof_empty', parentId: level.id })
  const paintedOnly = Core.RoofNode.parse({ id: 'roof_all_painted', parentId: level.id })
  const seg = Core.RoofSegmentNode.parse({
    id: 'rseg_painted_only',
    parentId: paintedOnly.id,
    topMaterialPreset: '#cc3333',
  })
  paintedOnly.children = [seg.id]
  level.children = [empty.id, paintedOnly.id]
  const nodes = byId(level, empty, paintedOnly, seg)
  for (const roof of [empty, paintedOnly]) {
    const result = buildPlainRoofGeometry(
      input(roof, resolveRoofGeometryDependencies(roof, { sceneNodes: nodes })),
    )
    expect([result.parts, result.bounds]).toEqual([[], [0, 0, 0, 0, 0, 0]])
    const grouped = ViewerGeometry.plainToGroupedGeometry(result)
    expect([grouped.userData.placeholder, grouped.userData.plainGroups, grouped.groups]).toEqual([
      true,
      undefined,
      [],
    ])
    expect(() => computeBoundsTree.call(grouped)).not.toThrow()
    grouped.dispose()
  }
})

test('defect 9: world-aligned roof heel UVs share buffers only at identical placement', () => {
  const make = (id: string, position: [number, number, number]) => {
    const roof = Core.RoofNode.parse({ id, position })
    const seg = Core.RoofSegmentNode.parse({
      id: `rseg_${id}`,
      parentId: roof.id,
      width: 8,
      depth: 6,
      pitch: 30,
      wallHeight: 0.5,
    })
    roof.children = [seg.id]
    const result = buildPlainRoofGeometry(
      input(roof, resolveRoofGeometryDependencies(roof, { sceneNodes: byId(roof, seg) })),
    )
    return {
      result,
      part: (slot: string) =>
        Viewer.acquirePlainGeometryBuffers(result.parts.find((p) => p.materialSlot === slot)!),
    }
  }
  const [a, b, offset] = [
    make('roof_uv_a', [0, 3, 0]),
    make('roof_uv_b', [0, 3, 0]),
    make('roof_uv_c', [12.5, 3, 4.5]),
  ]
  expect(a.result.geometryHash).toBe(b.result.geometryHash)
  expect(offset.result.geometryHash).not.toBe(a.result.geometryHash)
  const leases = [
    a.part('top'),
    offset.part('top'),
    a.part('heel'),
    b.part('heel'),
    offset.part('heel'),
  ]
  const [topA, topOffset, heelA, heelB, heelOffset] = leases.map((lease) => lease.geometry)
  expect(topA).toBe(topOffset)
  expect(heelA).toBe(heelB)
  expect(heelOffset).not.toBe(heelA)
  for (const lease of leases) lease.release()
})

test('lean-to drainage follows canopy form and is not duplicated by persisted children', () => {
  const build = (node: Core.LeanToExtensionNode, deps: unknown = {}) =>
    Nodes.buildPlainLeanToExtensionGeometry(input(node, deps))
  const gable = build(
    Core.LeanToExtensionNode.parse({
      hostKind: 'freestanding',
      canopyForm: 'gable',
      span: 5,
      projection: 2.2,
      gutterEnabled: true,
      downspoutEnabled: true,
    }),
  )
  for (const prefix of ['gutter-0:', 'gutter-1:', 'downspout-1:'])
    expect(hasPart(gable, prefix)).toBe(true)
  const butterfly = build(
    Core.LeanToExtensionNode.parse({
      hostKind: 'freestanding',
      canopyForm: 'butterfly',
      span: 4,
      projection: 2,
      gutterEnabled: false,
      downspoutEnabled: false,
    }),
  )
  expect([
    hasPart(butterfly, 'roof:'),
    hasPart(butterfly, 'gutter-'),
    hasPart(butterfly, 'downspout-'),
  ]).toEqual([true, false, false])

  const level = Core.LevelNode.parse({ height: 3 })
  const wall = Core.WallNode.parse({ parentId: level.id, start: [0, 0], end: [6, 0], height: 3 })
  const assembled = createLeanToAssembly(
    Core.LeanToExtensionNode.parse({
      parentId: wall.id,
      span: 4,
      projection: 2.5,
      highEdgeHeight: 2.7,
    }),
  )
  const nodes = byId(level, wall, assembled.extension, ...assembled.children)
  const persisted = build(
    assembled.extension,
    resolveLeanToGeometryDependenciesForNodes(assembled.extension, nodes),
  )
  expect(['frame:', 'roof:', 'post-', 'gutter-'].map((p) => hasPart(persisted, p))).toEqual([
    true,
    false,
    false,
    false,
  ])
})

test('lean-to synthesizes only the managed children missing from a partial gable canopy', () => {
  const level = Core.LevelNode.parse({ height: 3 })
  const canopy = Core.LeanToExtensionNode.parse({
    parentId: level.id,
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
  const assembled = createLeanToAssembly(canopy, undefined, byId(level, canopy))
  const isFirstLow = (post: (typeof assembled.posts)[number]) =>
    managedLeanToPostSide(post) === 'low' && managedLeanToPostIndex(post) === 0
  const kept = assembled.posts.find(isFirstLow)!
  expect(assembled.posts).toHaveLength(6)
  const roof: Core.RoofNode = { ...assembled.roof, children: [assembled.segment.id] }
  const partial: Core.LeanToExtensionNode = { ...assembled.extension, children: [roof.id, kept.id] }
  const nodes = byId(
    { ...level, children: [partial.id] },
    partial,
    roof,
    assembled.segment,
    assembled.gutter,
    assembled.downspout,
    kept,
  )
  const synth = synthesizeMissingLeanToChildren(partial, nodes)
  expect([
    synth.roof,
    synth.segments.length,
    synth.gutters.length,
    synth.downspouts.length,
    synth.posts.length,
  ]).toEqual([undefined, 1, 1, 1, 5])
  expect(managedLeanToRoofPlane(synth.segments[0]!)).toBe('opposite')
  expect(synth.posts.some(isFirstLow)).toBe(false)
  const result = Nodes.buildPlainLeanToExtensionGeometry(
    input(partial, resolveLeanToGeometryDependenciesForNodes(partial, nodes)),
  )
  for (const prefix of ['frame:', 'roof:', 'gutter-0:', 'downspout-0:'])
    expect(hasPart(result, prefix)).toBe(true)
  expect(
    new Set(result.parts.map((p) => p.partId.match(/^post-(\d+):/)?.[1]).filter(Boolean)).size,
  ).toBe(5)
})

test('lean-to posts overhanging a slab edge land on it headlessly as they do live', () => {
  const level = Core.LevelNode.parse({ height: 3 })
  const slab = Core.SlabNode.parse({ parentId: level.id, elevation: 1, polygon: square(0, 0, 4) })
  const canopy = Core.LeanToExtensionNode.parse({
    parentId: level.id,
    hostKind: 'freestanding',
    canopyForm: 'mono',
    position: [1.96, 0, 1],
    span: 4,
    projection: 2,
    postWidth: 0.2,
    postDepth: 0.2,
    postInset: 0,
    postCount: 2,
    postLayoutMode: 'count',
  })
  const nodes = byId({ ...level, children: [slab.id, canopy.id] }, slab, canopy)
  const baseY = (headless: boolean) =>
    resolveLeanToPostBaseYAtLocalPosition(canopy, undefined, nodes, [-2, 0, 1], headless)
  Core.spatialGridManager.handleNodeCreated(slab, level.id)
  let live: number
  try {
    live = baseY(false)
  } finally {
    Core.spatialGridManager.handleNodeDeleted(slab.id, 'slab', level.id)
  }
  expect(live).toBeCloseTo(0.98, 4)
  expect(baseY(true)).toBeCloseTo(live, 4)
  const posts = synthesizeMissingLeanToChildren(canopy, nodes).posts
  expect(posts.length).toBeGreaterThan(0)
  for (const post of posts) expect(post.position[1]).toBeCloseTo(0.98, 4)
})

test('cabinet cooktop flames animate their own buffers and materials only', () => {
  const cooktop = Core.CabinetModuleNode.parse({
    stack: [
      {
        id: 'cooktop',
        type: 'cooktop-gas',
        cooktopActiveBurners: [0],
        cooktopKnobProgress: [1, 0, 0, 0, 0],
      },
    ],
  })
  const result = Nodes.buildPlainCabinetGeometry(input(cooktop))
  const [first, second] = [
    Viewer.plainGeometryToObject3D(result, 'first'),
    Viewer.plainGeometryToObject3D(result, 'second'),
  ]
  try {
    const flames = collectCabinetFlameObjects(first)
    const jet = flames.find((o) => o.userData.cabinetFlameJet) as Mesh
    const otherJet = second.getObjectByName(jet.name) as Mesh
    expect(jet.geometry).not.toBe(otherJet.geometry)
    expect(jet.geometry.getAttribute('color').count).toBe(
      jet.geometry.getAttribute('position').count,
    )
    const ring = flames.find((o) => o.userData.cabinetFlameMaterialPulse) as Mesh
    const otherMaterial = (second.getObjectByName(ring.name) as Mesh).material as Material
    expect(ring.material).not.toBe(otherMaterial)
    expect((ring.material as Material).userData.__pascalCachedMaterial).toBeFalsy()
    const [positions, opacity] = [
      Array.from(otherJet.geometry.getAttribute('position').array),
      otherMaterial.opacity,
    ]
    animateCabinetFlames(flames, 0.5, true)
    expect(Array.from(jet.geometry.getAttribute('position').array)).not.toEqual(positions)
    expect(Array.from(otherJet.geometry.getAttribute('position').array)).toEqual(positions)
    expect(otherMaterial.opacity).toBe(opacity)
    // A cached clay joinery material on a flame mesh must not be mutated.
    const joinery = Viewer.createSurfaceRoleMaterial('joinery', 'clay')
    const joineryOpacity = joinery.opacity
    ring.material = joinery
    animateCabinetFlames([ring], 1.2, false)
    expect(joinery.opacity).toBe(joineryOpacity)
  } finally {
    Viewer.disposeObject3DResources(first)
    Viewer.disposeObject3DResources(second)
  }
  const handleless = (doorType: 'single-left' | 'single-right') =>
    Nodes.buildPlainCabinetGeometry(
      input(
        Core.CabinetModuleNode.parse({
          handleStyle: 'none',
          operationState: 0,
          stack: [{ id: 'door', type: 'door', doorType }],
        }),
      ),
    ).geometryHash
  expect(handleless('single-left')).not.toBe(handleless('single-right'))
})

test('rect and oval duct elbows and transitions are front-sided and wound outward', () => {
  const signedVolume = (positions: Float32Array, indices?: Uint16Array | Uint32Array) => {
    const [a, b, c] = [new Vector3(), new Vector3(), new Vector3()]
    let sum = 0
    for (let i = 0; i < (indices?.length ?? positions.length / 3); i += 3) {
      a.fromArray(positions, (indices?.[i] ?? i) * 3)
      b.fromArray(positions, (indices?.[i + 1] ?? i + 1) * 3)
      c.fromArray(positions, (indices?.[i + 2] ?? i + 2) * 3)
      sum += a.dot(b.cross(c))
    }
    return sum / 6
  }
  for (const shape of ['rect', 'oval'] as const) {
    const elbow = Nodes.buildPlainDuctFittingGeometry(
      input(
        Core.DuctFittingNode.parse({
          fittingType: 'elbow',
          shape,
          width: 12 * 0.0254,
          height: 8 * 0.0254,
        }),
      ),
    )
    const part = elbow.parts.find((p) => p.name === `fitting-elbow-${shape}`)!
    expect(part.side).toBe('front')
    expect(signedVolume(part.positions, part.indices)).toBeGreaterThan(0)
  }
  const transition = Nodes.buildPlainDuctFittingGeometry(
    input(
      Core.DuctFittingNode.parse({
        fittingType: 'transition',
        inletShape: 'rect',
        outletShape: 'round',
        width: 12 * 0.0254,
        height: 8 * 0.0254,
        diameter2: 8 * 0.0254,
      }),
    ),
  )
  const loft = transition.parts.find((p) => p.name === 'fitting-transition-loft')!
  expect(loft.side).toBe('front')
  const matrix = new Matrix4().fromArray(loft.localMatrix ?? new Matrix4().elements)
  const [a, b, c] = [new Vector3(), new Vector3(), new Vector3()]
  for (let i = 0; i < loft.positions.length / 3; i += 3) {
    a.fromArray(loft.positions, i * 3).applyMatrix4(matrix)
    b.fromArray(loft.positions, (i + 1) * 3).applyMatrix4(matrix)
    c.fromArray(loft.positions, (i + 2) * 3).applyMatrix4(matrix)
    const centroid = a.clone().add(b).add(c)
    expect(
      b
        .sub(a)
        .cross(c.sub(a))
        .dot(new Vector3(0, centroid.y, centroid.z)),
    ).toBeGreaterThan(0)
  }
})

test('rotated spiral ducts share their helix seam buffers', () => {
  const seam = (end: [number, number, number]) =>
    Nodes.buildPlainDuctSegmentGeometry(
      input(
        Core.DuctSegmentNode.parse({
          path: [[0, 2, 0], end],
          ductMaterial: 'spiral',
          seamDetail: true,
        }),
      ),
    ).parts.find((p) => p.name?.includes('seam'))!
  const [along, across] = [seam([4.2, 2, 0]), seam([0, 2, 4.2])]
  expect(across.positions).toEqual(along.positions)
  expect(across.normals).toEqual(along.normals)
})

test('defect 12: pivoted procedural motion parts include their pivot so bounds match the rest pose', () => {
  const result = Nodes.buildPlainProceduralGeometry(
    input(ProceduralItemNode.parse({ recipe: parseRecipe(jointJson) })),
  )
  const motion = result.parts.filter((part) => part.metadata?.view === 'motion')
  expect(motion.length).toBeGreaterThan(0)
  for (const part of motion) expect(part.localMatrix).toBeDefined()
  for (let axis = 0; axis < 3; axis++) {
    expect(result.bounds[axis]).toBeCloseTo(result.evaluation.min[axis]!, 5)
    expect(result.bounds[axis + 3]).toBeCloseTo(result.evaluation.max[axis]!, 5)
  }
})

test('stairs carry independently addressed flight, landing and handrail parts', () => {
  for (const stairType of ['straight', 'curved', 'spiral'] as const) {
    const stair = Core.StairNode.parse({
      stairType,
      totalRise: 3,
      railingMode: 'both',
      railingPath: 'continuous',
      topLandingDepth: 1,
      topLandingMode: 'integrated',
      handrail: {},
    })
    const flight = Core.StairSegmentNode.parse({ parentId: stair.id, height: 3 })
    const landing = Core.StairSegmentNode.parse({
      parentId: stair.id,
      segmentType: 'landing',
      height: 0,
    })
    stair.children = stairType === 'straight' ? [flight.id, landing.id] : []
    const deps = { nodes: JSON.parse(JSON.stringify(byId(stair, flight, landing))) }
    const result = Nodes.buildPlainStairGeometry(input(stair, deps))
    const roles =
      stairType === 'curved'
        ? ['flight', 'railing', 'handrail']
        : ['flight', 'landing', 'railing', 'handrail']
    expect(new Set(result.parts.map((part) => part.ifcRole))).toEqual(new Set(roles))
    const paint = Nodes.buildPlainStairGeometry(
      input({ ...stair, slots: { treads: '#ff0000' } }, deps),
    )
    expect(paint.geometryHash).toBe(result.geometryHash)
    expect(paint.parts.map((p) => [p.partId, p.metadata?.surfaceNodeId])).toEqual(
      result.parts.map((p) => [p.partId, p.metadata?.surfaceNodeId]),
    )
  }
})

test('elevators span their building levels, including legacy level-parented ones', () => {
  const building = Core.BuildingNode.parse({})
  const ground = Core.LevelNode.parse({ parentId: building.id, level: 0, height: 3 })
  const upper = Core.LevelNode.parse({ parentId: building.id, level: 1, height: 3 })
  const elevator = Core.ElevatorNode.parse({
    parentId: building.id,
    fromLevelId: ground.id,
    toLevelId: upper.id,
    shaftStyle: 'solid',
    doorStyle: 'center-opening',
    doorPanelStyle: 'glass-frame',
  })
  const legacy = Core.ElevatorNode.parse({
    parentId: upper.id,
    fromLevelId: ground.id,
    toLevelId: upper.id,
  })
  building.children = [ground.id, upper.id, elevator.id]
  upper.children = [legacy.id]
  const nodes = byId(building, ground, upper, elevator, legacy)
  const built = Nodes.createBuiltinGeometryBuilder(nodes)
  const modern = built(elevator)!
  expect(modern.bounds[4] - modern.bounds[1]).toBeCloseTo(6, 1)
  const deps = resolveElevatorGeometryDependenciesForNodes(legacy, nodes)
  expect([deps.shaftBaseY, deps.totalHeight, deps.entries?.map((e) => e.baseY)]).toEqual([
    -3,
    6,
    [-3, 0],
  ])
  const local = Nodes.buildPlainElevatorGeometry(input(legacy, deps)).bounds
  expect([local[1], local[4]]).toEqual([expect.closeTo(-3, 2), expect.closeTo(3, 2)])
})

test('skylights: opening sashes rise when open and clip to a trimmed roof segment', () => {
  const sash = (operationState: number) =>
    Nodes.buildPlainSkylightGeometry(
      input(
        Core.SkylightNode.parse({
          skylightType: 'opening',
          openingAngle: Math.PI / 6,
          operationState,
        }),
      ),
    )
  expect(sash(1).bounds[4]).toBeGreaterThan(sash(0).bounds[4] + 0.3)
  const segment = Core.RoofSegmentNode.parse({
    width: 6,
    depth: 6,
    pitch: 30,
    wallHeight: 0.4,
    trim: { left: 1.5 },
  })
  const node = Core.SkylightNode.parse({ roofSegmentId: segment.id, position: [0, 0, 1.2] })
  const onRoof = Nodes.buildPlainSkylightGeometry(
    input(node, {
      segment: segment as unknown as JsonValue,
    }),
  )
  expectTransferable(onRoof)
  expect(skylightSegmentLocalPose(node, segment).position[1]).toBeGreaterThan(0.5)
})

test('a room that follows a roof has no automatic ceiling, in 3D or on the plan; one of any height has it there', async () => {
  const { buildCeilingFloorplan } = await import('../../ceiling/floorplan')
  const polygon = square(0, 0, 4)
  const top = { target: 'roof_over', feature: 'underside', offset: 0 }
  const room = Core.ZoneNode.parse({ id: 'zone_hall', name: 'Hall', polygon, top })
  const ceiling = Core.CeilingNode.parse({ polygon, zoneId: room.id, boundary: 'auto' })
  const nodes = byId(room, ceiling)
  const build = () =>
    ViewerGeometry.buildPlainCeilingGeometry(
      input(ceiling, {
        ...resolveCeilingGeometryDependenciesForNodes(ceiling, nodes),
        grid: true,
        capColor: '#fff',
      }),
    )
  expect(build().parts).toHaveLength(0)
  expect(
    buildCeilingFloorplan(ceiling, {
      resolve: (id: string) => nodes[id as Core.AnyNodeId],
      sceneNodes: nodes,
    } as Core.GeometryContext),
  ).toBeNull()
  for (const flat of [undefined, { value: 6 }]) {
    nodes[room.id] = { ...room, top: flat }
    expect(build().parts.length).toBeGreaterThan(0)
  }
  expect(ceiling.visible).toBeTrue()
})
