import { expect, test } from 'bun:test'
import { type AnyNode, BuildingNode, ItemNode, LevelNode, SceneMaterial, WallNode } from '../schema'
import { geometryPerfCheckIssues } from './geometry-perf-checks'
import { sceneTextureBudget } from './texture-budget'
import type { SceneNodes } from './types'
import { verifyScene } from './verify-scene'

const graph = (...nodes: AnyNode[]) =>
  Object.fromEntries(nodes.map((node) => [node.id, node])) as SceneNodes
const table = (...materials: SceneMaterial[]) =>
  Object.fromEntries(materials.map((material) => [material.id, material]))

const material = (id: string, texture?: Record<string, unknown>) =>
  SceneMaterial.parse({ id, name: id.toUpperCase(), material: { ...(texture && { texture }) } })

const wall = (id: string, slots: Record<string, string>, fields: object = {}) =>
  WallNode.parse({ id, start: [0, 0], end: [4, 0], slots, ...fields })

const model = (id: string, fields: object = {}) =>
  ItemNode.parse({
    id,
    asset: { id, category: 'decor', name: id, thumbnail: '', src: `https://example.com/${id}.glb` },
    ...fields,
  })

const measure = {
  count: 2,
  uncompressedCount: 1,
  totalEncodedBytes: 1_000,
  estimatedGpuBytes: 8_000_000,
  maxWidth: 1024,
  maxHeight: 512,
}

/** The stats are set past the parse, as a compile's raw manifest holds them. */
function scripted(id: string, artifact: string, embeddedTextures?: unknown, parentId?: string) {
  const node = model(id, {
    parentId: parentId ?? null,
    source: {
      kind: 'script',
      script: 'a'.repeat(64),
      artifact: artifact.repeat(64),
      manifest: { bounds: { min: [0, 0, 0], max: [1, 1, 1] }, triangles: 12 },
    },
  })
  return {
    ...node,
    source: {
      ...node.source!,
      manifest: {
        ...node.source!.manifest,
        stats: {
          meshes: 1,
          emissiveMeshes: 0,
          transparentMeshes: 0,
          animatedMeshes: 0,
          distinctMaterials: 1,
          ...(embeddedTextures ? { embeddedTextures } : {}),
        },
      },
    },
  } as AnyNode
}

test('scene materials: used and unused ones, shared URLs and formats', () => {
  const materials = table(
    material('mat_oak', { url: '/tex/oak.ktx2', normalMap: '/tex/shared_normal.png' }),
    // The one material's two maps on the same file are one use of it.
    material('mat_ash', {
      url: 'https://cdn.example.com/ash.webp?v=2#x',
      normalMap: '/tex/shared_normal.png',
      roughnessMap: '/tex/shared_normal.png',
    }),
    material('mat_plain'),
    material('mat_opaque', { url: 'asset://a1b2c3' }),
    material('mat_spare', { url: '/tex/spare.png' }),
  )
  const nodes = graph(
    wall('wall_a', { interior: 'scene:mat_oak', exterior: 'library:mtl_terrazzo' }),
    wall('wall_b', { interior: 'scene:mat_ash', exterior: 'library:preset-white' }),
    wall('wall_c', { interior: 'scene:mat_plain', exterior: 'library:mtl_terrazzo' }),
    // A hidden node still uses its material: it is not one to call unused.
    wall('wall_d', { interior: 'scene:mat_opaque' }, { visible: false }),
    wall('wall_e', { interior: 'scene:mat_gone' }),
  )
  expect(sceneTextureBudget(nodes, { materials })).toEqual({
    sceneMaterials: { total: 5, referenced: 4, unused: 1, textured: 3 },
    libraryMaterialRefs: 2,
    uniqueTextureUrls: 4,
    ktx2Count: 1,
    uncompressedCount: 2,
    duplicateUrlRefs: 1,
    embeddedGlbTextures: {
      artifacts: 0,
      unstatedArtifacts: 0,
      count: 0,
      uncompressedCount: 0,
      totalEncodedBytes: 0,
      estimatedGpuBytes: 0,
      maxWidth: 0,
      maxHeight: 0,
    },
    estimatedGpuBytes: { measured: 0, unmeasuredUrls: 4, unmeasuredGlbs: 0 },
    // Nothing measured: the texture on the most nodes first.
    topContributors: [
      { id: '/tex/shared_normal.png', name: 'MAT_OAK', uses: 2 },
      { id: '/tex/oak.ktx2', name: 'MAT_OAK', uses: 1 },
      { id: 'asset://a1b2c3', name: 'MAT_OPAQUE', uses: 1 },
      { id: 'https://cdn.example.com/ash.webp?v=2#x', name: 'MAT_ASH', uses: 1 },
    ].map((entry) => ({ kind: 'texture' as const, ...entry, estimatedGpuBytes: null })),
  })
})

test('refs are read wherever a kind keeps them, not in a compiled manifest', () => {
  const materials = table(material('mat_a'), material('mat_b'), material('mat_c'))
  const item = scripted('item_a', 'b') as ItemNode
  const manifest = { ...item.source!.manifest, slots: [{ id: 'x', label: 'scene:mat_c' }] }
  const nodes = graph(
    { ...item, source: { ...item.source!, manifest } } as AnyNode,
    {
      ...wall('wall_a', {}),
      faceRegions: [{ finish: 'scene:mat_a' }],
      plugin: { deep: [{ bark: 'scene:mat_b' }] },
    } as unknown as AnyNode,
  )
  expect(sceneTextureBudget(nodes, { materials }).sceneMaterials).toMatchObject({
    referenced: 2,
    unused: 1,
  })
})

test('a host that lends no materials gets null, not zero', () => {
  expect(sceneTextureBudget(graph(wall('wall_a', { interior: 'scene:mat_a' })))).toMatchObject({
    sceneMaterials: null,
    libraryMaterialRefs: 0,
    uniqueTextureUrls: null,
    ktx2Count: null,
    uncompressedCount: null,
    duplicateUrlRefs: null,
    topContributors: [],
  })
})

test('measured URLs give bytes; the format told by the host wins; the rest stays unmeasured', () => {
  const materials = table(
    material('mat_a', {
      url: '/a.ktx2',
      normalMap: '/b.png',
      roughnessMap: 'asset://c',
      aoMap: '/d.png',
      metalnessMap: '/e.png',
    }),
  )
  const budget = sceneTextureBudget(graph(wall('wall_a', { interior: 'scene:mat_a' })), {
    materials,
    textureMetaByUrl: {
      '/a.ktx2': { width: 1024, height: 1024 },
      '/b.png': { width: 512, height: 512, encodedBytes: 9, mimeType: 'image/png' },
      'asset://c': { width: 2048, height: 2048, mimeType: 'image/ktx2' },
      '/d.png': { width: 0, height: 512 },
    },
  })
  expect(budget).toMatchObject({ uniqueTextureUrls: 5, ktx2Count: 2, uncompressedCount: 3 })
  // 1 byte a pixel for KTX2; RGBA8 with its mipmaps for the PNG.
  const png = Math.round((512 * 512 * 16) / 3)
  expect(budget.estimatedGpuBytes).toEqual({
    measured: 1024 ** 2 + 2048 ** 2 + png,
    unmeasuredUrls: 2,
    unmeasuredGlbs: 0,
  })
  expect(
    budget.topContributors.map(({ id, estimatedGpuBytes }) => [id, estimatedGpuBytes]),
  ).toEqual([
    ['asset://c', 2048 ** 2],
    ['/b.png', png],
    ['/a.ktx2', 1024 ** 2],
    ['/d.png', null],
    ['/e.png', null],
  ])
})

test('embedded GLB textures count once an artifact, its placements on every linked storey', () => {
  const level = (id: string, number: number, instanceOf?: object) =>
    LevelNode.parse({
      id,
      level: number,
      parentId: 'building_t',
      ...(instanceOf && { instanceOf }),
    })
  const nodes = graph(
    BuildingNode.parse({ id: 'building_t', children: ['level_a', 'level_b', 'level_c'] }),
    level('level_a', 0),
    level('level_b', 1, { prototypeLevelId: 'level_a' }),
    level('level_c', 2, { prototypeLevelId: 'level_a' }),
    scripted('item_1', 'b', measure, 'level_a'),
    scripted('item_2', 'b', measure, 'level_a'),
    scripted('item_3', 'c', {
      ...measure,
      count: 1,
      estimatedGpuBytes: 9_000_000,
      maxHeight: 4096,
    }),
    scripted('item_4', 'd'),
    scripted('item_5', 'e', { count: 'many' }),
    { ...scripted('item_6', 'f', measure), visible: false },
    model('item_sofa'),
    model('item_sofa2', { asset: model('item_sofa').asset }),
  )
  const budget = sceneTextureBudget(nodes, { materials: {} })
  expect(budget.embeddedGlbTextures).toEqual({
    artifacts: 2,
    unstatedArtifacts: 2,
    count: 3,
    uncompressedCount: 2,
    totalEncodedBytes: 2_000,
    estimatedGpuBytes: 17_000_000,
    maxWidth: 1024,
    maxHeight: 4096,
  })
  expect(budget.estimatedGpuBytes).toEqual({
    measured: 17_000_000,
    unmeasuredUrls: 0,
    unmeasuredGlbs: 1,
  })
  expect(budget.topContributors).toEqual([
    { kind: 'glb', id: 'c'.repeat(64), name: 'item_3', uses: 1, estimatedGpuBytes: 9_000_000 },
    { kind: 'glb', id: 'b'.repeat(64), name: 'item_1', uses: 6, estimatedGpuBytes: 8_000_000 },
  ])
})

test('five contributors at most, and an inline image never fills the report', () => {
  const inline = `data:image/png;base64,${'A'.repeat(5_000)}`
  const urls = [inline, '/1.png', '/2.png', '/3.png', '/4.png', '/5.png']
  const materials = table(...urls.map((url, i) => material(`mat_${i}`, { url })))
  const nodes = graph(
    ...urls.map((_, i) => wall(`wall_${i}`, { interior: `scene:mat_${i}` })),
    wall('wall_more', { interior: 'scene:mat_0' }),
  )
  const budget = sceneTextureBudget(nodes, { materials })
  expect(budget).toMatchObject({ uniqueTextureUrls: 6, uncompressedCount: 6 })
  expect(budget.topContributors).toHaveLength(5)
  expect(budget.topContributors[0]).toMatchObject({ name: 'MAT_0', uses: 2 })
  expect(budget.topContributors[0]!.id.length).toBeLessThan(200)
})

test('verify_scene states the budget with the materials its host lends, and finds nothing by it', () => {
  const nodes = graph(wall('wall_a', { interior: 'scene:mat_a' }), scripted('item_1', 'b', measure))
  const materials = table(material('mat_a', { url: '/a.png' }), material('mat_b'))
  const lent = verifyScene(nodes, {}, { activeLevelId: null, materials }).result
  expect(lent.textureBudget).toEqual(sceneTextureBudget(nodes, { materials }))
  expect(lent.textureBudget).toMatchObject({
    sceneMaterials: { total: 2, referenced: 1, unused: 1, textured: 1 },
    embeddedGlbTextures: { count: 2 },
  })
  expect(lent.geometryBudget).toBeDefined()
  expect(geometryPerfCheckIssues(nodes)).toEqual([])
  expect(
    (lent.issues as { type: string }[]).filter(({ type }) => /texture|material/.test(type)),
  ).toEqual([])
  const without = verifyScene(nodes, {}, { activeLevelId: null }).result
  expect(without.textureBudget).toMatchObject({ sceneMaterials: null })
})
