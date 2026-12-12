import { expect, test } from 'bun:test'
import { type AnyNode, ItemNode } from '../schema'
import { house } from './__fixtures__/room-check-scenes'
import { geometryPerfCheckIssues, geometryPerformanceBudget } from './geometry-perf-checks'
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
  expect(codes(...repeated(12499, 1))).toEqual([])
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
      nodeIds: ['item_0', 'item_1', 'item_5'],
      message: expect.stringContaining(
        '9 visible scripted lights request shadows. Reserve castShadow = true for hero lights.',
      ),
    },
  ])
})

test('scene thresholds are strict and identify contributors', () => {
  expect(codes(item(0, { triangles: 300000 }))).toEqual([])
  expect(codes(item(0, { triangles: 300001 }))).toEqual(['scene_geometry_budget_heavy'])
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
