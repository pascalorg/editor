import { expect, test } from 'bun:test'
import { z } from 'zod'
import { nodeRegistry, registerNode } from '../registry'
import { type AnyNode, BaseNode, ItemNode, LevelNode, WallNode, ZoneNode } from '../schema'
import { house } from './__fixtures__/room-check-scenes'
import {
  geometryPerfCheckIssues,
  geometryPerformanceBudget,
  PERF_BUDGET,
  perfTier,
} from './geometry-perf-checks'
import { verifyScene } from './verify-scene'

const stats = {
  meshes: 32,
  emissiveMeshes: 12,
  transparentMeshes: 16,
  animatedMeshes: 0,
  distinctMaterials: 3,
}
const parts = (count: number) => Array.from({ length: count }, (_, i) => ({ id: String(i) }))
function item(i: number, manifest: Record<string, unknown> = {}, artifact = 0) {
  return ItemNode.parse({
    id: `item_${i}`,
    asset: {
      id: 'object',
      category: 'furniture',
      name: 'Object',
      thumbnail: '',
      src: 'https://example.com/object.glb',
    },
    source: {
      kind: 'script',
      script: 'a'.repeat(64),
      artifact: artifact.toString(16).padStart(64, '0'),
      manifest: { bounds: { min: [0, 0, 0], max: [1, 1, 1] }, triangles: 12, ...manifest },
    },
  })
}
const graph = (...nodes: AnyNode[]) => Object.fromEntries(nodes.map((n) => [n.id, n]))
const codes = (...nodes: AnyNode[]) =>
  geometryPerfCheckIssues(graph(...nodes)).map((issue) => issue.type)

test('simple house and threshold values have no geometry findings', () => {
  expect(geometryPerfCheckIssues(house({ name: 'Kitchen' }).nodes)).toEqual([])
  expect(codes(item(0, { stats, parts: parts(30) }), item(1, { parts: parts(24) }))).toEqual([])
})
test('budget uses measured meshes and uses legacy parts only for a warning', () => {
  const measured = item(0, {
    stats: { ...stats, meshes: 33, emissiveMeshes: 13, transparentMeshes: 17 },
  })
  const legacy = item(1, { parts: parts(25) }, 1)
  const hidden = { ...item(2), visible: false }
  const child = { ...item(3), parentId: hidden.id }
  const nodes = graph(measured, legacy, hidden, child)
  expect(geometryPerfCheckIssues(nodes).map((i) => [i.type, i.severity, i.nodeIds])).toEqual([
    ['script_excessive_meshes', 'warning', [measured.id]],
    ['script_excessive_emissives', 'warning', [measured.id]],
    ['script_excessive_transparents', 'info', [measured.id]],
    ['script_excessive_meshes', 'warning', [legacy.id]],
  ])
  const budget = geometryPerformanceBudget(nodes)
  expect(budget).toMatchObject({
    visibleItems: 2,
    scriptedItems: 2,
    uniqueScripts: 1,
    uniqueArtifacts: 2,
    scriptedTriangles: 24,
    reportedMeshes: 33,
    emissiveMeshes: 13,
    transparentMeshes: 17,
    animatedItems: 0,
    stairSegments: 0,
  })
  expect(budget).toEqual(geometryPerformanceBudget(graph(child, hidden, legacy, measured)))
})
test('only flag repeated scripts at the artifact and triangle thresholds', () => {
  const repeated = (triangles: number, artifacts: number) =>
    Array.from({ length: 4 }, (_, i) => item(i, { triangles }, i % artifacts))
  expect(codes(...repeated(12499, 1))).toEqual(['item_missing_visual_lod'])
  expect(codes(...repeated(12500, 1))).toEqual(['script_repeated_heavy_asset'])
  expect(codes(...repeated(12, 2))).toEqual([])
  expect(geometryPerfCheckIssues(graph(...repeated(12, 3)))).toMatchObject([
    {
      type: 'script_duplicate_unshared',
      severity: 'warning',
      message: expect.stringContaining('Use duplicate_node to share the artifact'),
    },
  ])
  expect(codes(...repeated(12, 3).slice(0, 3))).toEqual([])
})
test('shadow budget counts declared shadow lights across visible scripted item instances', () => {
  const lights = (count: number) => [
    ...Array.from({ length: count }, (_, i) => ({
      id: String(i),
      position: [0, 0, 0],
      intensity: 1,
      color: '#ffffff',
      shadows: true,
    })),
    { id: 'fill', position: [0, 0, 0], intensity: 1, color: '#ffffff', shadows: false },
    { id: 'bulb', position: [0, 0, 0], intensity: 1, color: '#ffffff' },
  ]
  const visible = [item(0, { lights: lights(4) }), item(1, { lights: lights(4) })]
  const hidden = { ...item(2, { lights: lights(1) }), visible: false }
  const child = { ...item(3, { lights: lights(1) }), parentId: hidden.id }
  const scene = [...visible, hidden, child, item(4, { lights: lights(0) })]
  expect(codes(...scene)).toEqual([])
  expect(geometryPerfCheckIssues(graph(...scene, item(5, { lights: lights(1) })))).toEqual([
    {
      type: 'scene_excessive_shadow_lights',
      severity: 'warning',
      tier: 'red',
      nodeIds: ['item_0', 'item_1', 'item_5'],
      message: expect.stringContaining(
        '9 visible scripted lights request shadows. Reserve castShadow = true for hero lights.',
      ),
    },
  ])
})

test('scene thresholds are strict and identify contributors', () => {
  expect(codes(item(0, { triangles: 300000 }))).toEqual(['item_missing_visual_lod'])
  expect(codes(item(0, { triangles: 300001 }))).toEqual([
    'scene_geometry_budget_heavy',
    'item_missing_visual_lod',
  ])
  expect(codes(item(0, { stats: { ...stats, meshes: 300 } }))).toEqual(['script_excessive_meshes'])
  expect(codes(item(0, { stats: { ...stats, meshes: 301 } }))).toContain(
    'scene_geometry_budget_heavy',
  )
  const animated = Array.from({ length: 13 }, (_, i) => {
    const node = item(i)
    return ItemNode.parse({
      ...node,
      source: undefined,
      asset: { ...node.asset, interactive: { effects: [{ kind: 'animation', clips: {} }] } },
    })
  })
  expect(codes(...animated.slice(0, 12))).toEqual([])
  expect(geometryPerfCheckIssues(graph(...animated))[0]?.message).toContain(
    '13 animation-effect items',
  )
})

test('verify_scene counts the cost of identical heavy artifacts even across different script hashes', () => {
  const copies = Array.from({ length: 4 }, (_, i) => {
    const node = item(i, { triangles: 12500 })
    return ItemNode.parse({
      ...node,
      source: { ...node.source, script: i.toString(16).padStart(64, '0') },
    })
  })
  const nodes = graph(...copies)
  const { result } = verifyScene(nodes, {}, { activeLevelId: null })
  expect(result).toMatchObject({
    geometryBudget: {
      uniqueArtifacts: 1,
      uniqueScripts: 4,
      scriptedTriangles: 50000,
      topAssets: [{ nodeId: copies[0]!.id, instances: 4, triangles: 50000 }],
    },
    issues: expect.arrayContaining([
      expect.objectContaining({ type: 'script_repeated_heavy_asset', severity: 'info' }),
    ]),
  })
})

test('counts visible water candidates once per item at a scaled footprint of one square metre', () => {
  const pool = (i: number, x: number) =>
    ItemNode.parse({
      ...item(i, { slots: [{ id: 'water' }], bounds: { min: [-1, 0, 0], max: [1, 1, 1] } }),
      scale: [x, 1, 1],
    })
  const pools = [pool(0, -0.5), pool(1, 0.5), pool(2, 0.49)]
  const hidden = { ...pool(3, 1), visible: false }
  const child = { ...pool(4, 1), parentId: hidden.id }
  expect(codes(...pools, hidden, child)).toEqual([])
  const catalog = ItemNode.parse({ ...item(5), source: undefined, slots: { water: 'scene:blue' } })
  expect(geometryPerfCheckIssues(graph(...pools, hidden, child, catalog))).toMatchObject([
    {
      type: 'scene_excessive_water_reflectors',
      severity: 'warning',
      nodeIds: ['item_0', 'item_1', 'item_5'],
      message: expect.stringContaining('full mirrored scene pass'),
    },
  ])
})

test('water a kind declares counts toward the reflector finding, alone or beside scripted water', () => {
  const restore = nodeRegistry._snapshot()
  const schema = BaseNode.extend({
    type: z.literal('diagnostic-water').default('diagnostic-water'),
    surfaces: z.number().default(1),
  })
  try {
    registerNode({
      kind: 'diagnostic-water',
      schemaVersion: 1,
      schema,
      category: 'site',
      defaults: () => schema.parse({ id: 'water_default' }),
      capabilities: {},
      perfCost: (node) => ({
        drawsEstimate: 1,
        lights: 0,
        shadowLights: 0,
        waterSurfaces: (node as z.infer<typeof schema>).surfaces,
      }),
    })
    const native = (i: number, fields: object = {}) =>
      schema.parse({ id: `water_${i}`, ...fields }) as unknown as AnyNode
    const scripted = item(0, { slots: [{ id: 'water' }] })
    const found = (...nodes: AnyNode[]) =>
      geometryPerfCheckIssues(graph(...nodes)).map(({ type, nodeIds, message }) => [
        type,
        nodeIds,
        message.split('.')[0],
      ])
    const finding = (count: number, ...nodeIds: string[]) => [
      ['scene_excessive_water_reflectors', nodeIds, `${count} large water surfaces are visible`],
    ]
    expect(found(native(1), native(2))).toEqual([])
    expect(found(native(1), native(2), native(3, { visible: false }))).toEqual([])
    expect(found(native(1), native(2), native(3, { surfaces: 0 }))).toEqual([])
    expect(found(native(1), native(2), native(3))).toEqual(
      finding(3, 'water_1', 'water_2', 'water_3'),
    )
    expect(found(native(1), native(2), scripted)).toEqual(
      finding(3, 'item_0', 'water_1', 'water_2'),
    )
    // One node may draw several surfaces: they count, and it is named once.
    expect(found(native(1, { surfaces: 3 }))).toEqual(finding(3, 'water_1'))
    expect(geometryPerformanceBudget(graph(native(1), native(2), scripted))).toMatchObject({
      waterSurfaces: 3,
      bands: { waterSurfaces: 'red' },
    })
  } finally {
    restore()
  }
})

test('flags heavy procedural-item shape budgets as info while respecting visibility', () => {
  const proc = (i: number, shapesCount: number, count = 1, visible = true) =>
    ({
      object: 'node',
      id: `procedural-item_${i}`,
      type: 'procedural-item',
      name: `Proc ${i}`,
      visible,
      parentId: 'level_0',
      position: [0, 0, 0],
      rotation: [0, 0, 0],
      children: [],
      metadata: {},
      slots: {},
      parameters: {},
      attachments: {},
      recipe: {
        name: 'heavy-prop',
        parts: [
          {
            id: 'p0',
            count,
            shapes: Array.from({ length: shapesCount }, (_, k) => ({ id: `s${k}` })),
          },
        ],
      },
    }) as unknown as AnyNode

  expect(codes(proc(0, 79), proc(1, 20, 1, false))).toEqual([])
  expect(geometryPerfCheckIssues(graph(proc(0, 40, 2)))).toMatchObject([
    {
      type: 'procedural_geometry_budget_heavy',
      severity: 'info',
      nodeIds: ['procedural-item_0'],
    },
  ])
  expect(codes(proc(0, 50, 10), proc(1, 50, 10))).toContain('procedural_geometry_budget_heavy')
})

test('LOD costs include linked placements in expanded triangles', () => {
  const lod0 = {
    storedTriangles: 500,
    drawnTriangles: 500,
    drawGroups: 1,
    storedBytes: 8000,
    geometryBytes: 4100,
  }
  const lods = {
    version: 1,
    generatorVersion: 1,
    lod0,
    lod1: { kind: 'reuse', level: 0 },
    lod2: { kind: 'cull' },
  } as const
  const scene = house({ name: 'Office' }).nodes
  const level = Object.values(scene).find((n) => n.type === 'level')!
  const asset = { ...item(33, { triangles: 500, lods }), parentId: level.id }
  const linked = {
    ...level,
    id: 'level_copy',
    instanceOf: { prototypeLevelId: level.id, rotationDeg: 0, mirrorAxis: 'none' },
  } as AnyNode
  const budget = geometryPerformanceBudget({ ...scene, ...graph(asset, linked) })
  expect(budget.authoredLod0Triangles).toBe(500)
  expect(budget.expandedLod0Triangles).toBe(1000)
  expect(budget.tierCosts[asset.source!.artifact]).toEqual(lods)
})

// A 40 m square tower shell, split into eight wall runs, shared by every storey.
const shell = (levelId: string) => {
  const corners: [number, number][] = [
    [0, 0],
    [20, 0],
    [40, 0],
    [40, 20],
    [40, 40],
    [20, 40],
    [0, 40],
    [0, 20],
  ]
  return corners.map((start, i) =>
    WallNode.parse({
      id: `wall_${levelId}_${i}`,
      parentId: levelId,
      start,
      end: corners[(i + 1) % corners.length],
    }),
  )
}
const storey = (id: string, name: string, level: number) =>
  LevelNode.parse({ id, name, level, parentId: 'building_burj' })
const zone = (id: string, levelId: string, polygon: [number, number][]) =>
  ZoneNode.parse({ id, name: id, parentId: levelId, polygon })
const furniture = (id: string, levelId: string, assetId: string, x: number, z: number) =>
  ItemNode.parse({
    id,
    parentId: levelId,
    position: [x, 0, z],
    asset: {
      id: assetId,
      category: 'furniture',
      name: assetId,
      thumbnail: '',
      src: `https://example.com/${assetId}.glb`,
    },
  })

test('storeys sharing one exterior shell with distinct rooms are not unlinked duplicates (Burj floors 00/01/23/24/25)', () => {
  const floors = [
    ['level_00', '00', 0],
    ['level_01', '01', 1],
    ['level_23', '23', 23],
    ['level_24', '24', 24],
    ['level_25', '25', 25],
  ] as const
  const interiors: Record<string, AnyNode[]> = {
    level_00: [
      zone('zone_lobby', 'level_00', [
        [0, 0],
        [40, 0],
        [40, 40],
        [0, 40],
      ]),
      furniture('item_desk', 'level_00', 'reception-desk', 20, 5),
    ],
    level_01: [
      zone('zone_retail', 'level_01', [
        [0, 0],
        [20, 0],
        [20, 40],
        [0, 40],
      ]),
      zone('zone_cafe', 'level_01', [
        [20, 0],
        [40, 0],
        [40, 40],
        [20, 40],
      ]),
    ],
    level_23: [
      zone('zone_office_a', 'level_23', [
        [0, 0],
        [40, 0],
        [40, 20],
        [0, 20],
      ]),
    ],
    level_24: [
      zone('zone_sky_lobby', 'level_24', [
        [10, 10],
        [30, 10],
        [30, 30],
        [10, 30],
      ]),
    ],
    level_25: [
      zone('zone_mech', 'level_25', [
        [0, 20],
        [40, 20],
        [40, 40],
        [0, 40],
      ]),
      furniture('item_chiller', 'level_25', 'chiller', 30, 30),
    ],
  }
  const scene = graph(
    ...floors.flatMap(([id, name, level]) => [
      storey(id, name, level),
      ...shell(id),
      ...interiors[id]!,
    ]),
  )
  expect(codes(...Object.values(scene))).not.toContain('level_duplicate_unlinked')

  // Three of them refitted to the same office plan are copies a linked level would carry.
  const office = (levelId: string) => [
    zone(`zone_office_${levelId}`, levelId, [
      [0, 0],
      [40, 0],
      [40, 20],
      [0, 20],
    ]),
    furniture(`item_desk_${levelId}`, levelId, 'desk', 10, 10),
  ]
  const typical = graph(
    ...floors.flatMap(([id, name, level]) => [
      storey(id, name, level),
      ...shell(id),
      ...(id === 'level_00' || id === 'level_01' ? interiors[id]! : office(id)),
    ]),
  )
  expect(
    geometryPerfCheckIssues(typical).filter((issue) => issue.type === 'level_duplicate_unlinked'),
  ).toMatchObject([
    {
      severity: 'info',
      tier: 'amber',
      nodeIds: ['level_23', 'level_24', 'level_25'],
    },
  ])
})

test('PERF_BUDGET bands: amber findings stay info, red findings become warnings', () => {
  expect(perfTier(16, PERF_BUDGET.object.transparentMeshes)).toBe('green')
  expect(perfTier(17, PERF_BUDGET.object.transparentMeshes)).toBe('amber')
  expect(perfTier(49, PERF_BUDGET.object.transparentMeshes)).toBe('red')
  const glass = (count: number) =>
    geometryPerfCheckIssues(graph(item(0, { stats: { ...stats, transparentMeshes: count } })))
  expect(glass(17)).toMatchObject([
    { type: 'script_excessive_transparents', severity: 'info', tier: 'amber' },
  ])
  expect(glass(49)).toMatchObject([
    { type: 'script_excessive_transparents', severity: 'warning', tier: 'red' },
  ])
  expect(geometryPerfCheckIssues(graph(item(0, { triangles: 300_001 })))).toMatchObject([
    { type: 'scene_geometry_budget_heavy', severity: 'info', tier: 'amber' },
    { type: 'item_missing_visual_lod', severity: 'warning', tier: 'red' },
  ])
  expect(geometryPerfCheckIssues(graph(item(0, { triangles: 1_000_001 })))).toMatchObject([
    { type: 'scene_geometry_budget_heavy', severity: 'warning', tier: 'red' },
    { type: 'item_missing_visual_lod', severity: 'warning', tier: 'red' },
  ])
  // Every finding carries its band, and only red ones are warnings.
  for (const issue of geometryPerfCheckIssues(graph(item(0, { triangles: 1_000_001 }))))
    expect(issue.severity).toBe(issue.tier === 'red' ? 'warning' : 'info')
})

test('geometryBudget aggregates perfCost draws by kind, lights, water, instanced copies and stale artifacts', () => {
  const walls = shell('level_a')
  const level = LevelNode.parse({ id: 'level_a', level: 0, parentId: 'building_a' })
  const lamp = ItemNode.parse({
    ...item(1, {
      stats: { ...stats, meshes: 4, instancedCopies: 120 },
      lights: [{ id: 'bulb', position: [0, 1, 0], intensity: 1, color: '#fff', shadows: true }],
    }),
    parentId: level.id,
  })
  const stale = { ...item(2, { parts: parts(3) }, 2), parentId: level.id }
  const catalog = ItemNode.parse({ ...furniture('item_sofa', level.id, 'sofa', 2, 2) })
  const nodes = graph(level, ...walls, lamp, stale, catalog)
  const budget = geometryPerformanceBudget(nodes, {
    kinds: ['wall'],
    cost: (node) =>
      node.type === 'wall'
        ? { drawsEstimate: 2, lights: 0, shadowLights: 0, waterSurfaces: 0 }
        : undefined,
  })
  expect(budget.draws).toEqual({
    // 8 walls × 2, the lamp's 4 measured meshes, the stale script's 3 parts.
    estimate: 23,
    topKinds: [
      { kind: 'wall', draws: 16, nodes: 8 },
      { kind: 'item', draws: 7, nodes: 2 },
    ],
    unestimatedNodes: 1,
  })
  expect(budget.lights).toEqual({ total: 1, shadowed: 1 })
  expect(budget.waterSurfaces).toBe(0)
  expect(budget.scriptStaleArtifact).toEqual({ count: 1, nodeIds: [stale.id] })
  expect(budget.bands).toMatchObject({ drawsEstimate: 'green', lights: 'green' })
  // The stats schema keeps what it declares; a compile's raw manifest carries instancedCopies.
  const raw = {
    ...lamp,
    source: {
      ...lamp.source!,
      manifest: { ...lamp.source!.manifest, stats: { ...stats, instancedCopies: 120 } },
    },
  } as AnyNode
  expect(geometryPerformanceBudget(graph(level, raw)).instancedCopies).toBe(120)
  // No geometryBudget band ever raises a finding by itself: the draws band is report-only.
  const heavy = geometryPerformanceBudget(nodes, {
    kinds: ['wall'],
    cost: () => ({ drawsEstimate: 1_000, lights: 0, shadowLights: 0, waterSurfaces: 0 }),
  })
  expect(heavy.bands.drawsEstimate).toBe('red')
  expect(geometryPerfCheckIssues(nodes).map((i) => i.type)).toEqual([])
})

test('verify_scene warns per building for eight walls and two storeys without enclosed rooms', () => {
  const a = storey('level_a', 'A', 0)
  const b = storey('level_b', 'B', 1)
  const walls = shell(a.id)
  const terrace = {
    ...zone('zone_terrace', a.id, [
      [0, 0],
      [4, 0],
      [4, 4],
      [0, 4],
    ]),
    enclosureStatus: 'open' as const,
  }
  const inside = { ...terrace, id: 'zone_room' as const, enclosureStatus: 'enclosed' as const }
  const code = 'building_no_enclosed_rooms'
  const { result } = verifyScene(graph(a, b, ...walls, terrace), {}, { activeLevelId: null })
  expect(result.issues).toContainEqual(
    expect.objectContaining({ type: code, severity: 'warning', nodeIds: ['building_burj'] }),
  )
  expect(codes(a, b, ...walls)).toContain(code)
  expect(codes(a, b, ...walls, inside)).not.toContain(code)
  expect(codes(a, b, ...walls, { ...inside, roomType: 'patio' })).toContain(code)
  expect(codes(a, ...walls)).not.toContain(code)
  expect(codes(a, b, ...walls.slice(1))).not.toContain(code)
  expect(codes(a, { ...b, parentId: 'building_other' }, ...walls)).not.toContain(code)
  const copy = {
    ...b,
    instanceOf: { prototypeLevelId: a.id, rotationDeg: 0, mirrorAxis: 'none' as const },
  }
  expect(codes(a, copy, ...walls.slice(0, 4))).toContain(code)
})

test('only visible items over 2,500 drawn triangles need a usable distinct mesh', () => {
  expect(codes(item(0, { triangles: 2500 }))).toEqual([])
  expect(codes({ ...item(0, { triangles: 2501 }), visible: false })).toEqual([])
  expect(geometryPerfCheckIssues(graph(item(0, { triangles: 2501 })))).toMatchObject([
    {
      type: 'item_missing_visual_lod',
      severity: 'info',
      message: expect.stringContaining('LOD1 missing'),
    },
  ])
  const cost = {
    drawnTriangles: 2501,
    storedTriangles: 1250,
    geometryBytes: 120,
    storedBytes: 240,
    drawGroups: 1,
  }
  const mesh = (drawnTriangles: number, artifact = 'b'.repeat(64)) => ({
    kind: 'mesh',
    artifact,
    cost: { ...cost, drawnTriangles },
    slotIds: [],
  })
  const reuse = { kind: 'reuse', level: 0 }
  const withTiers = (lod1: object, lod2: object = { kind: 'cull' }) =>
    item(1, {
      triangles: 1250,
      lods: { version: 1, generatorVersion: 1, lod0: cost, lod1, lod2 },
    })
  for (const tier of [reuse, mesh(0), mesh(2501), mesh(2502), mesh(23, '0'.repeat(64))])
    expect(codes(withTiers(tier))).toEqual(['item_missing_visual_lod'])
  expect(codes(withTiers(mesh(2500)))).toEqual([])
  expect(codes(withTiers(reuse, mesh(48)))).toEqual([])
  const gated = withTiers(mesh(100))
  gated.asset.interactive = { controls: [], effects: [] }
  expect(geometryPerfCheckIssues(graph(gated))[0]?.message).toContain('viewer requires LOD0')
  const repeated = withTiers(reuse)
  repeated.source!.manifest.lods!.lod0.drawnTriangles = 12500
  const copies = Array.from({ length: 4 }, (_, i) =>
    ItemNode.parse({ ...repeated, id: `item_copy${i}` }),
  )
  expect(codes(...copies)).toEqual(['script_repeated_heavy_asset'])
  expect(geometryPerfCheckIssues(graph(...copies))[0]?.message).toContain(
    'reuses LOD0, LOD2 culled',
  )
})

test('catalog costs use the pinned base, reject stale or identical tiers and group repeated warnings', () => {
  const { asset } = item(0)
  const base = { hash: 'a'.repeat(64), url: asset.src, triangles: 4000 }
  const catalog = (mid?: object, src = asset.src) =>
    ItemNode.parse({
      id: 'item_catalog',
      asset: {
        ...asset,
        src,
        visualLods: { version: 1, base, mid, bounds: { min: [0, 0, 0], max: [1, 1, 1] } },
      },
    })
  const good = { hash: 'b'.repeat(64), triangles: 200 }
  expect(codes(catalog(good))).toEqual([])
  expect(geometryPerformanceBudget(graph(catalog(good)))).toMatchObject({
    authoredLod0Triangles: 4000,
    expandedLod0Triangles: 4000,
    scriptedTriangles: 0,
    catalogTriangles: 4000,
  })
  expect(codes(catalog({ url: '/mid.glb', triangles: 200 }))).toEqual([])
  for (const node of [
    catalog(),
    catalog(base),
    catalog({ ...good, triangles: 4000 }),
    catalog(good, '/other.glb'),
  ])
    expect(codes(node)).toEqual(['item_missing_visual_lod'])
  expect(
    geometryPerfCheckIssues(graph(catalog(), ItemNode.parse({ ...catalog(), id: 'item_second' }))),
  ).toMatchObject([{ type: 'item_missing_visual_lod', nodeIds: ['item_catalog', 'item_second'] }])
})
