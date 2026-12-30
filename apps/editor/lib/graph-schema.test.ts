import { expect, test } from 'bun:test'
import { upgradeFamilies } from '@pascal-app/core/scene-migrations'
import { AnyNode, CabinetModuleNode, CabinetNode, WallNode } from '@pascal-app/core/schema'
import { apiGraphSchema } from './graph-schema'

function buildGraph(nodes: Record<string, unknown>, rootNodeIds: string[] = []) {
  return { nodes, rootNodeIds }
}

const LEVEL_ID = 'level_a1b2c3d4e5f6g7h8'
const TREE_ID = 'tree_a1b2c3d4e5f6g7h8'

const level = (children: string[] = []) => ({
  object: 'node',
  id: LEVEL_ID,
  type: 'level',
  parentId: null,
  children,
  level: 0,
})

const pluginTree = (overrides: Record<string, unknown> = {}) => ({
  object: 'node',
  id: TREE_ID,
  type: 'trees:tree',
  parentId: LEVEL_ID,
  position: [1, 0, 2],
  rotation: 0,
  ...overrides,
})

test('accepts a graph containing a plugin node kind', () => {
  const graph = buildGraph({ [TREE_ID]: pluginTree() }, [LEVEL_ID])

  expect(apiGraphSchema.safeParse(graph).success).toBe(true)
})

test('accepts namespaced attachment slots while validating plugin asset URLs', () => {
  const node = pluginTree({ slotId: `wall-point:${TREE_ID}` })
  expect(apiGraphSchema.safeParse(buildGraph({ [TREE_ID]: node })).success).toBe(true)

  for (const url of [
    'javascript:alert(1)',
    'file:///etc/passwd',
    'javascript:alert',
    'file:secret',
    'data:text',
  ]) {
    expect(
      apiGraphSchema.safeParse(buildGraph({ [TREE_ID]: { ...node, thumbnail: url } })).success,
    ).toBe(false)
    expect(
      apiGraphSchema.safeParse(buildGraph({ [TREE_ID]: { ...node, slotId: url } })).success,
    ).toBe(false)
  }
})

test('accepts a builtin container whose children include a plugin node id', () => {
  const graph = buildGraph({ [LEVEL_ID]: level([TREE_ID]), [TREE_ID]: pluginTree() }, [LEVEL_ID])

  expect(apiGraphSchema.safeParse(graph).success).toBe(true)
})

test('accepts a cabinet run containing a derived L-corner run', () => {
  const source = CabinetNode.parse({
    id: 'cabinet_graph-source',
    children: ['cabinet_graph-derived'],
  })
  const derived = CabinetNode.parse({
    id: 'cabinet_graph-derived',
    parentId: source.id,
    children: ['cabinet-module_graph-derived'],
  })
  const module = CabinetModuleNode.parse({
    id: 'cabinet-module_graph-derived',
    parentId: derived.id,
  })

  expect(
    apiGraphSchema.safeParse(
      buildGraph({ [source.id]: source, [derived.id]: derived, [module.id]: module }, [source.id]),
    ).success,
  ).toBe(true)
})

test('keeps plugin child ids in the parsed graph', () => {
  const graph = buildGraph({ [LEVEL_ID]: level([TREE_ID]), [TREE_ID]: pluginTree() }, [LEVEL_ID])

  const res = apiGraphSchema.safeParse(graph)

  expect(res.success).toBe(true)
  expect((res.data!.nodes[LEVEL_ID] as { children: string[] }).children).toEqual([TREE_ID])
})

test('preserves installedPlugins alongside a plugin node', () => {
  const res = apiGraphSchema.safeParse({
    ...buildGraph({ [TREE_ID]: pluginTree() }, [LEVEL_ID]),
    installedPlugins: ['pascal:trees'],
  })

  expect(res.success).toBe(true)
  expect(res.data?.installedPlugins).toEqual(['pascal:trees'])
})

test('rejects a plugin node that fails the base envelope', () => {
  const graph = buildGraph({ tree_bad: pluginTree({ id: 42 }) })

  expect(apiGraphSchema.safeParse(graph).success).toBe(false)
})

// The `AssetUrl` allowlist is the whole Phase 3 posture: every scheme outside
// it is rejected, so this list does not have to be exhaustive to be sound. A
// denylist would — which is why one isn't used. `169.254.169.254` is the cloud
// instance-metadata endpoint, the canonical SSRF target.
test('rejects URL-shaped plugin fields outside the AssetUrl allowlist', () => {
  for (const url of [
    'javascript:alert(1)',
    ' file:///etc/passwd',
    'data:text/html,<script>1</script>',
    'http://169.254.169.254/latest/meta-data',
    'http://evil.example/beacon.png',
    'ws://evil.example/socket',
    'gopher://evil.example/x',
    'about:blank',
    // C0 controls inside the scheme: a browser ignores them and navigates, so
    // a prefix match on the raw string is not enough.
    'java\tscript:alert(1)',
    '\u0000javascript:alert(1)',
    // Scheme matching must be case-insensitive.
    'DATA:TEXT/HTML,<script>1</script>',
  ]) {
    const graph = buildGraph({ [TREE_ID]: pluginTree({ config: { textures: [{ src: url }] } }) })

    const res = apiGraphSchema.safeParse(graph)

    expect(res.success, `expected ${JSON.stringify(url)} to be rejected`).toBe(false)
    expect(res.error?.issues[0]?.message).toBe('URL is not in the allowed scheme list')
  }
})

test('accepts the asset URL forms core allows', () => {
  for (const url of [
    'data:image/png;base64,iVBORw0KGgo=',
    'https://cdn.example/tree.webp',
    'asset://tree-bark',
    'blob:https://editor.pascal.app/9f1c',
    '/textures/bark.webp',
    'http://localhost:3000/textures/bark.webp',
  ]) {
    const graph = buildGraph({ [TREE_ID]: pluginTree({ thumbnail: url }) })

    expect(apiGraphSchema.safeParse(graph).success, `expected ${url} to be accepted`).toBe(true)
  }
})

// Prose that happens to start with a word and a colon is not a URL. A plugin
// may put arbitrary text in `name` / `metadata`, exactly as builtin nodes do —
// the allowlist applies to URL-shaped values, not to every string.
test('does not treat prose or drive paths as URLs', () => {
  for (const text of [
    'FTP: north bed',
    'note: see plan 3',
    'Data: unavailable',
    'C:\\Users\\me\\plan.png',
    'Oak tree',
  ]) {
    const graph = buildGraph({ [TREE_ID]: pluginTree({ name: text, metadata: { note: text } }) })

    expect(apiGraphSchema.safeParse(graph).success, `expected ${text} to be accepted`).toBe(true)
  }
})

// Streetscape keys the lamps, signs and street furniture it generates along a
// road with colon-joined ids, which read as URL schemes; a road with them could
// not be saved. They are accepted where the graph holds them as identifiers.
const LAMP_ID = 'roadside:regular-lighting:e1:right:6.00'
const INLET_KEY = 'road-auto:streetscape:drainage-inlet:e1:12.00:left'

test('accepts namespaced part ids where they are identifiers', () => {
  const graph = buildGraph({
    [TREE_ID]: pluginTree({
      // A keyed part's own id, equal to its key.
      roadsideDecorations: {
        [LAMP_ID]: { id: LAMP_ID, kind: 'lamp', station: 6 },
        'roadside:terminal-signage:e1:right:31.00': {
          id: 'roadside:terminal-signage:e1:right:31.00',
          kind: 'sign',
        },
      },
      // The fields that point back at a part streetscape generated.
      attachments: { 'att-1': { id: 'att-1', generatedKey: INLET_KEY } },
      metadata: { generatedBy: 'road-auto-infrastructure', roadAutoInfrastructureKey: LAMP_ID },
    }),
  })
  expect(apiGraphSchema.safeParse(graph).success).toBe(true)
})

test('still checks colon-shaped strings in asset fields against the allowlist', () => {
  for (const value of [
    'gopher:example.com:70',
    'artifact:invalid:hash',
    'http:169.254.169.254:80',
    // Shaped exactly like a part id, but in a field a plugin could load.
    LAMP_ID,
    INLET_KEY,
  ]) {
    for (const config of [{ src: value }, { textures: [{ src: value }] }, { url: value }]) {
      const graph = buildGraph({ [TREE_ID]: pluginTree({ config }) })
      expect(
        apiGraphSchema.safeParse(graph).success,
        `expected ${value} in ${JSON.stringify(config)} to be rejected`,
      ).toBe(false)
    }
  }
})

test('an identifier position exempts only a plain id that is not a browser scheme', () => {
  const rejected = [
    // An `id` that is not its part's key is just a string.
    { roadsideDecorations: { a: { id: 'roadside:a:b' } } },
    // A self-keyed `id` outside streetscape's part maps is not an identifier.
    { config: { models: { 'roadside:a:b': { id: 'roadside:a:b' } } } },
    { parts: { 'roadside:a:b': { id: 'roadside:a:b' } } },
    // Only streetscape's namespaces: other schemes with the same shape are checked.
    { roadsideDecorations: { 'intent:host:80': { id: 'intent:host:80' } } },
    { metadata: { roadAutoInfrastructureKey: 'smb:fileserver:share' } },
    { attachments: { a: { generatedKey: 'ftps:evil.host:990' } } },
    // A scheme a browser loads or runs, even keyed as a part.
    { parts: { 'http:169.254.169.254:80': { id: 'http:169.254.169.254:80' } } },
    { parts: { 'javascript:a:b': { id: 'javascript:a:b' } } },
    { metadata: { roadAutoInfrastructureKey: 'data:a:b:c' } },
    { attachments: { a: { generatedKey: 'wss:example.com:8080' } } },
    // Not a plain id: a path or a call.
    { metadata: { roadAutoInfrastructureKey: 'gopher:example.com:70/x' } },
    // The same field name elsewhere is not an identifier position.
    { config: { generatedKey: 'gopher:example.com:70' } },
  ]
  for (const overrides of rejected) {
    const graph = buildGraph({ [TREE_ID]: pluginTree(overrides) })
    expect(
      apiGraphSchema.safeParse(graph).success,
      `expected ${JSON.stringify(overrides)} to be rejected`,
    ).toBe(false)
  }
})

// Landscape stores the plant it drew as a catalogue key (`claude:kaki`), which reads as a URL
// scheme; a scene with one could not be saved.
const plant = (overrides: Record<string, unknown> = {}) =>
  pluginTree({ type: 'landscape:plant', preset: 'fab:oak', ...overrides })

test('accepts every plant the Landscape catalogue offers', async () => {
  const catalog = new URL(
    'plant/domain/catalog.ts',
    import.meta.resolve('@pascal-app/plugin-landscape'),
  )
  const { PLANT_PRESET_BY_KEY } = await import(catalog.href)
  const presets = Object.keys(PLANT_PRESET_BY_KEY)
  expect(presets.length).toBeGreaterThan(0)
  const rejected = presets.filter(
    (preset) => !apiGraphSchema.safeParse(buildGraph({ [TREE_ID]: plant({ preset }) })).success,
  )
  expect(rejected).toEqual([])
})

test('exempts a plant catalogue key only where a plant stores it', () => {
  const rejected = [
    // Another scheme, or something other than a plain key, in the same field.
    plant({ preset: 'javascript:alert' }),
    plant({ preset: 'file:secret' }),
    plant({ preset: 'http:169.254.169.254' }),
    plant({ preset: 'claude://evil.example/x' }),
    plant({ preset: 'fab:oak?next=1' }),
    // The same key in another field, or in the same field of another kind.
    plant({ thumbnail: 'claude:kaki' }),
    plant({ config: { preset: 'claude:kaki' } }),
    pluginTree({ preset: 'claude:kaki' }),
  ]
  for (const node of rejected) {
    expect(
      apiGraphSchema.safeParse(buildGraph({ [TREE_ID]: node })).success,
      `expected ${JSON.stringify(node)} to be rejected`,
    ).toBe(false)
  }
})

// A recursive walk over untrusted JSON must not throw past `safeParse` — the
// route would answer 500 where the contract is a 400 with issues.
test('reports deeply nested plugin nodes as a validation issue, not a crash', () => {
  let nested: unknown = 'leaf'
  for (let i = 0; i < 100_000; i++) nested = [nested]
  const graph = buildGraph({ [TREE_ID]: pluginTree({ nested }) })

  const res = apiGraphSchema.safeParse(graph)

  expect(res.success).toBe(false)
  expect(res.error?.issues[0]?.message).toBe('Node is too deeply nested to validate')
})

test('still rejects invalid builtin nodes', () => {
  const graph = buildGraph({
    wall_bad: { object: 'node', id: 'wall_a1b2c3d4e5f6g7h8', type: 'wall' },
  })

  expect(apiGraphSchema.safeParse(graph).success).toBe(false)
})

test('migrates legacy wall assemblies before validation and persists canonical layers', () => {
  const wall = WallNode.parse({ id: 'wall_legacygraph', start: [0, 0], end: [4, 0] })
  const assembly = { framing: { kind: 'wood', depth: 0.14 } }
  const graph = buildGraph({ [wall.id]: { ...wall, assembly } }, [wall.id])

  const result = apiGraphSchema.safeParse(graph)

  expect(result.success).toBe(true)
  expect((result.data!.nodes[wall.id] as WallNode).assembly).toEqual({
    face: 'exterior',
    layers: [{ id: 'framing', role: 'structure', thickness: 0.14, core: true, material: 'wood' }],
  })
  expect(graph.nodes[wall.id]).toEqual({ ...wall, assembly })
})

test('reports malformed legacy wall assemblies as validation issues', () => {
  const wall = WallNode.parse({ id: 'wall_malformedgraph', start: [0, 0], end: [4, 0] })
  const graph = buildGraph({ [wall.id]: { ...wall, assembly: { framing: null } } })

  expect(apiGraphSchema.safeParse(graph).success).toBe(false)
})

test.each([
  ['long', 'a'.repeat(81), 'a'.repeat(121)],
  ['empty', '', ''],
])(
  'preserves %s legacy text and every layer above the former F2 caps',
  (_, preset, cavityInsulation) => {
    const wall = WallNode.parse({ id: 'wall_unboundedgraph', start: [0, 0], end: [4, 0] })
    const graph = buildGraph({
      [wall.id]: {
        ...wall,
        assembly: {
          preset,
          cavityInsulation,
          exterior: { finish: 'stone', thickness: 5.001 },
          sheathing: { material: 'osb', thickness: 5.001 },
          framing: { kind: 'wood', depth: 5.001 },
          interior: { finish: 'drywall', thickness: 5.001 },
        },
      },
    })

    const result = apiGraphSchema.parse(graph)
    const assembly = WallNode.parse(result.nodes[wall.id]).assembly!
    expect(assembly.presetId).toBe(preset)
    expect(assembly.cavityInsulation).toBe(cavityInsulation)
    expect(assembly.layers.map(({ id, thickness }) => [id, thickness])).toEqual([
      ['exterior', 5.001],
      ['sheathing', 5.001],
      ['framing', 5.001],
      ['interior', 5.001],
    ])
  },
)

// Unnamespaced kinds are legitimate: `wiki/architecture/plugin-authoring.md`
// requires plugin *ids* to look like `vendor:pack`, never kinds, and its worked
// example registers `kind: 'couch'`. Membership is decided by "not in AnyNode",
// so such a node is validated as foreign rather than rejected outright.
test('treats an unnamespaced unknown type as a foreign node', () => {
  const couch = {
    object: 'node',
    id: 'couch_a1b2c3d4e5f6g7h8',
    type: 'couch',
    parentId: LEVEL_ID,
  }

  expect(apiGraphSchema.safeParse(buildGraph({ [couch.id]: couch })).success).toBe(true)
  expect(
    apiGraphSchema.safeParse(buildGraph({ [couch.id]: { ...couch, src: 'javascript:alert(1)' } }))
      .success,
  ).toBe(false)
})

const MATERIAL_ID = 'mat_a1b2c3d4e5f6g7h8'
const material = (overrides: Record<string, unknown> = {}) => ({
  id: MATERIAL_ID,
  name: 'Oak',
  material: { preset: 'wood', ...overrides },
})

test('keeps materials in the parsed output', () => {
  const graph = { ...buildGraph({}), materials: { [MATERIAL_ID]: material() } }
  const res = apiGraphSchema.safeParse(graph)

  expect(res.success).toBe(true)
  expect(res.data?.materials).toEqual(graph.materials)
})

// A material's texture is a URL the editor loads, so it is held to the same
// `AssetUrl` allowlist as every other URL-shaped field in the graph.
test('rejects a material texture URL outside the allowlist', () => {
  for (const url of ['ftp://host/a.png', 'javascript:alert(1)']) {
    const graph = {
      ...buildGraph({}),
      materials: { [MATERIAL_ID]: material({ texture: { url } }) },
    }
    expect(apiGraphSchema.safeParse(graph).success).toBe(false)
  }
})

test('accepts a material texture URL inside the allowlist', () => {
  const graph = {
    ...buildGraph({}),
    materials: {
      [MATERIAL_ID]: material({ texture: { url: 'https://cdn.example.com/oak.png' } }),
    },
  }

  expect(apiGraphSchema.safeParse(graph).success).toBe(true)
})

// The routes persist this schema's output, so validation must not double as
// normalization: a save has to store the palette it was handed.
test('does not rewrite materials it accepts', () => {
  const sparse = { id: MATERIAL_ID, name: 'Oak', material: { properties: { color: '#886644' } } }
  const graph = { ...buildGraph({}), materials: { [MATERIAL_ID]: sparse } }
  const res = apiGraphSchema.safeParse(graph)

  expect(res.success).toBe(true)
  expect(res.data?.materials?.[MATERIAL_ID]).toEqual(sparse)
})

test('class-named elements and opaque version metadata survive the standalone save boundary', () => {
  const held = {
    nodes: { old: { opaque: true } },
    versions: { old: 1 },
    links: {},
    rootNodeIds: [],
  }
  const graph = {
    nodes: {
      element_pump: {
        id: 'element_pump',
        type: 'element',
        bimClass: 'pump',
        parentId: null,
        containedIn: null,
      },
    },
    rootNodeIds: ['element_pump'],
    quarantine: held,
  }
  const current = apiGraphSchema.parse(graph)
  // The boundary stores the complete record, exactly as core reads it.
  expect(current.nodes.element_pump).toEqual(
    AnyNode.parse({ id: 'element_pump', type: 'pump', parentId: null, containedIn: null }),
  )
  expect(current.nodes.element_pump).not.toHaveProperty('bimClass')
  // Core pins the numbers themselves; here every save must carry its current stamp.
  const stamp = upgradeFamilies({ nodes: {}, rootNodeIds: [] }).familyVersions
  expect(Object.keys(stamp ?? {}).length).toBeGreaterThan(0)
  expect(current.familyVersions).toEqual(stamp)
  expect(current.quarantine).toEqual(held)
  expect(apiGraphSchema.parse(current)).toEqual(current)
})
