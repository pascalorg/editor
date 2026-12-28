import { beforeEach, describe, expect, test } from 'bun:test'
import { z } from 'zod'
import { nodeSlotDeclarations } from '../node-slots'
import { elementBaseKind } from '../schema/element-base-kinds'
import type { AnyNode } from '../schema/types'
import { type NodeDeletionScene, planNodeDeletion } from '../store/actions/node-actions'
import { copyNodeWithRelations, remapNodeReferences } from '../utils/clone-scene-graph'
import {
  getHostRefFields,
  getInspectorExtensions,
  getNodePluginId,
  isDrawnViaTool,
  isDrawnViaToolKind,
  isNodeKindEnabled,
  isPresettable,
  isPresettableKind,
  isSelectionHighlightEnabled,
  kindsWithFloorplanScope,
  loadPlugin,
  nodeRegistry,
  registerNode,
} from './registry'
import { withoutSourceIdentity } from './subtree'
import type { AnyNodeDefinition, InspectorExtension, Plugin } from './types'

// Re-registering a kind warns + replaces in dev (HMR) but throws in
// production — see `registry._register`. `bun test` runs with
// NODE_ENV=test and, since Bun 1.5, a shared `import.meta.env` with DEV=true
// that the registry reads first, so the throw-path tests pin both to
// production for the duration of the call. Bun backs `import.meta.env.DEV`
// with `process.env.DEV`, so restoring means removing that variable again —
// assigning `true` back would leave DEV=1 for every process spawned later.
async function inProduction<T>(fn: () => T | Promise<T>): Promise<T> {
  const env = (import.meta as { env?: { DEV?: boolean } }).env
  const prevNodeEnv = process.env.NODE_ENV
  const prevDev = process.env.DEV
  process.env.NODE_ENV = 'production'
  if (env) env.DEV = false
  try {
    return await fn()
  } finally {
    process.env.NODE_ENV = prevNodeEnv
    if (prevDev === undefined) delete process.env.DEV
    else process.env.DEV = prevDev
  }
}

function makeDefinition(
  kind: string,
  overrides: Partial<AnyNodeDefinition> = {},
): AnyNodeDefinition {
  return {
    kind,
    schemaVersion: elementBaseKind(kind)?.version ?? 1,
    ...(elementBaseKind(kind) ? { elementBase: true as const } : {}),
    schema: z.object({ type: z.literal(kind) }) as any,
    category: 'utility',
    defaults: () => ({}) as any,
    capabilities: {},
    renderer: { kind: 'parametric', module: async () => ({ default: () => null }) },
    ...overrides,
  }
}

describe('nodeRegistry', () => {
  beforeEach(() => {
    nodeRegistry._reset()
  })

  test('copy, preset and deletion respect declared links without interpreting ordinary text', () => {
    const link = {
      namespace: 'node',
      role: 'internal',
      onDelete: 'drop',
      onPreset: 'strip',
    } as const
    registerNode(
      makeDefinition('marker', {
        capabilities: {
          refs: [
            {
              ...link,
              path: 'pins[].target',
              dependents: ['pins[].offset'],
              prefix: '#',
            },
            { ...link, path: 'owners[]', sentinels: ['ground'] },
            { ...link, path: 'tags.@key' },
            { ...link, path: 'watch.*', onDelete: 'cascade', onPreset: 'keep' },
          ],
        },
      }),
    )
    const marker = (id: string, extra: object = {}) =>
      ({ type: 'marker', id, parentId: null, ...extra }) as unknown as AnyNode
    const a = marker('a')
    const b = marker('b', { watch: { first: 'a' } })
    const c = marker('c', { watch: { second: 'b' } })
    const d = marker('d', {
      name: 'a',
      pins: [
        { target: '#c', offset: 2, x: 3 },
        { target: '#e', offset: 4 },
      ],
      owners: ['a', 'ground', 'b', 'e'],
      tags: { a: 1, e: 2 },
    })
    const ids = new Map([
      ['a', 'A'],
      ['c', 'C'],
      ['d', 'D'],
      ['ground', 'bad'],
    ])
    const expected = {
      id: 'D',
      name: 'a',
      pins: [
        { target: '#C', offset: 2, x: 3 },
        { target: '#e', offset: 4 },
      ],
      owners: ['A', 'ground', 'b', 'e'],
      tags: { A: 1, e: 2 },
    }
    expect(copyNodeWithRelations(d, ids)).toMatchObject(expected)
    expect(remapNodeReferences(d, ids)).toMatchObject(expected)
    expect(withoutSourceIdentity(d)).toMatchObject({
      name: 'a',
      pins: [{ x: 3 }, {}],
      owners: ['ground'],
      tags: {},
    })
    const scene = {
      nodes: { a, b, c, d },
      rootNodeIds: ['a', 'b', 'c', 'd'],
      collections: {},
    } as unknown as NodeDeletionScene
    const plan = planNodeDeletion(scene, [a.id])
    expect([...plan.deletedIds].sort()).toEqual(['a', 'b', 'c'])
    expect(plan.nodes[d.id]).toMatchObject({
      name: 'a',
      pins: [{ x: 3 }, { target: '#e', offset: 4 }],
      owners: ['ground', 'e'],
      tags: { e: 2 },
    })
    expect(plan.nodesToMarkDirty.has(d.id)).toBe(true)
    expect(planNodeDeletion(plan, [a.id]).nodes[d.id]).toEqual(plan.nodes[d.id])
    expect(d).toMatchObject({
      pins: [
        { target: '#c', offset: 2, x: 3 },
        { target: '#e', offset: 4 },
      ],
      owners: ['a', 'ground', 'b', 'e'],
    })
  })

  test('a partial declaration leaves undeclared links eligible for graph remapping', () => {
    registerNode(
      makeDefinition('marker', {
        capabilities: {
          refs: [
            {
              path: 'pins[].target',
              namespace: 'node',
              role: 'internal',
              onDelete: 'drop',
              onPreset: 'strip',
            },
            {
              path: 'pins[].image',
              namespace: 'asset',
              role: 'content',
              onDelete: 'drop',
              onPreset: 'keep',
            },
          ],
        },
      }),
    )
    const marker = {
      id: 'm',
      type: 'marker',
      pins: [{ target: 'a', image: 'b', watching: ['a', 'b'] }],
    } as unknown as AnyNode
    expect(
      remapNodeReferences(
        marker,
        new Map([
          ['a', 'A'],
          ['b', 'B'],
        ]),
      ),
    ).toMatchObject({
      pins: [{ target: 'A', image: 'b', watching: ['A', 'B'] }],
    })
  })

  test('a content-only declaration protects an asset id matching a copied node', () => {
    registerNode(
      makeDefinition('poster', {
        capabilities: {
          refs: [
            {
              path: 'image',
              namespace: 'asset',
              role: 'content',
              onDelete: 'drop',
              onPreset: 'keep',
            },
          ],
        },
      }),
    )
    const poster = {
      id: 'a',
      type: 'poster',
      image: 'b',
      target: 'b',
      parentId: 'b',
    } as unknown as AnyNode
    expect(
      remapNodeReferences(
        poster,
        new Map([
          ['a', 'A'],
          ['b', 'B'],
        ]),
      ),
    ).toMatchObject({ id: 'A', image: 'b', target: 'B', parentId: 'B' })
  })

  test('starts empty', () => {
    expect(nodeRegistry.size).toBe(0)
    expect(nodeRegistry.has('anything')).toBe(false)
    expect(nodeRegistry.get('anything')).toBeUndefined()
  })

  test('registerNode adds a definition', () => {
    const def = makeDefinition('column')
    registerNode(def)
    expect(nodeRegistry.size).toBe(1)
    expect(nodeRegistry.has('column')).toBe(true)
    expect(nodeRegistry.get('column')).toBe(def)
  })

  test('discovers explicit site-scoped kinds without changing the level default', () => {
    registerNode(makeDefinition('level-default'))
    registerNode(makeDefinition('building-owned', { floorplanScope: 'building' }))
    registerNode(makeDefinition('site-owned', { floorplanScope: 'site' }))

    expect(kindsWithFloorplanScope('level')).toEqual(['level-default'])
    expect(kindsWithFloorplanScope('building')).toEqual(['building-owned'])
    expect(kindsWithFloorplanScope('site')).toEqual(['site-owned'])
  })

  test('registerNode throws on duplicate kind in production', async () => {
    await inProduction(() => {
      registerNode(makeDefinition('column'))
      expect(() => registerNode(makeDefinition('column'))).toThrow(/duplicate node kind/)
    })
  })

  test('registerNode replaces on duplicate kind in dev (HMR)', () => {
    const first = makeDefinition('column')
    const second = makeDefinition('column')
    registerNode(first)
    registerNode(second)
    expect(nodeRegistry.size).toBe(1)
    expect(nodeRegistry.get('column')).toBe(second)
  })

  test('registerNode rejects empty kind', () => {
    expect(() => registerNode(makeDefinition(''))).toThrow(/non-empty string/)
  })

  test('registerNode rejects invalid schemaVersion', () => {
    expect(() => registerNode(makeDefinition('bad', { schemaVersion: 0 }))).toThrow(/schemaVersion/)
    expect(() => registerNode(makeDefinition('bad', { schemaVersion: -1 }))).toThrow(
      /schemaVersion/,
    )
  })

  test('entries() iterates registered definitions', () => {
    registerNode(makeDefinition('a'))
    registerNode(makeDefinition('b'))
    const kinds = Array.from(nodeRegistry.entries(), ([k]) => k)
    expect(kinds).toEqual(['a', 'b'])
  })

  test('schemas() returns all registered schemas', () => {
    const a = makeDefinition('a')
    const b = makeDefinition('b')
    registerNode(a)
    registerNode(b)
    expect(nodeRegistry.schemas()).toEqual([a.schema, b.schema])
  })

  test('_snapshot() restores definitions and plugin bookkeeping', async () => {
    const kept = makeDefinition('kept')
    registerNode(kept)
    await loadPlugin({
      id: 'test:kept-plugin',
      apiVersion: 1,
      nodes: [makeDefinition('kept-plugin-kind')],
    } as Plugin)

    const restore = nodeRegistry._snapshot()

    // Mutate every kind of registry state a test can leak: a throwaway
    // definition, a full reset, and a plugin load with its kind bookkeeping.
    registerNode(makeDefinition('leaked'))
    nodeRegistry._reset()
    await loadPlugin({
      id: 'test:leaked-plugin',
      apiVersion: 1,
      nodes: [makeDefinition('leaked-plugin-kind')],
    } as Plugin)

    restore()

    expect(Array.from(nodeRegistry.entries(), ([k]) => k)).toEqual(['kept', 'kept-plugin-kind'])
    expect(nodeRegistry.get('kept')).toBe(kept)
    expect(getNodePluginId('kept-plugin-kind')).toBe('test:kept-plugin')
    expect(getNodePluginId('leaked-plugin-kind')).toBeUndefined()
  })
})

describe('isPresettable', () => {
  beforeEach(() => {
    nodeRegistry._reset()
  })

  test('explicit true wins', () => {
    const def = makeDefinition('explicit-true', { capabilities: { presettable: true } })
    expect(isPresettable(def)).toBe(true)
  })

  test('explicit false wins even with parametrics', () => {
    const def = makeDefinition('explicit-false', {
      capabilities: { presettable: false },
      parametrics: { groups: [] } as any,
    })
    expect(isPresettable(def)).toBe(false)
  })

  test('defaults to true when parametrics exists', () => {
    const def = makeDefinition('param', { parametrics: { groups: [] } as any })
    expect(isPresettable(def)).toBe(true)
  })

  test('defaults to false without parametrics', () => {
    const def = makeDefinition('no-param')
    expect(isPresettable(def)).toBe(false)
  })

  test('isPresettableKind looks up the registry', () => {
    registerNode(makeDefinition('shelfy', { parametrics: { groups: [] } as any }))
    expect(isPresettableKind('shelfy')).toBe(true)
    expect(isPresettableKind('unknown')).toBe(false)
  })
})

describe('isSelectionHighlightEnabled', () => {
  beforeEach(() => {
    nodeRegistry._reset()
  })

  test('defaults to true when the capability or definition is omitted', () => {
    registerNode(makeDefinition('default-highlight'))
    expect(isSelectionHighlightEnabled('default-highlight')).toBe(true)
    expect(isSelectionHighlightEnabled('unregistered')).toBe(true)
  })

  test('returns false when the definition explicitly opts out', () => {
    registerNode(makeDefinition('paint-layer', { capabilities: { selectionHighlight: false } }))
    expect(isSelectionHighlightEnabled('paint-layer')).toBe(false)
  })
})

describe('getHostRefFields', () => {
  test('returns the declared hostRefFields verbatim', () => {
    const def = makeDefinition('door', { capabilities: { hostRefFields: ['wallId'] } })
    expect(getHostRefFields(def)).toEqual(['wallId'])
  })

  test('defaults to an empty array when none declared', () => {
    const def = makeDefinition('shelf')
    expect(getHostRefFields(def)).toEqual([])
  })
})

describe('isDrawnViaTool', () => {
  beforeEach(() => {
    nodeRegistry._reset()
  })

  test('true when capability set', () => {
    const def = makeDefinition('fence', { capabilities: { drawTool: true } })
    expect(isDrawnViaTool(def)).toBe(true)
  })

  test('false when unset or not exactly true', () => {
    expect(isDrawnViaTool(makeDefinition('column'))).toBe(false)
    expect(isDrawnViaTool(makeDefinition('off', { capabilities: { drawTool: false } }))).toBe(false)
  })

  test('isDrawnViaToolKind looks up the registry', () => {
    registerNode(makeDefinition('fence', { capabilities: { drawTool: true } }))
    expect(isDrawnViaToolKind('fence')).toBe(true)
    expect(isDrawnViaToolKind('unknown')).toBe(false)
  })
})

describe('loadPlugin', () => {
  beforeEach(() => {
    nodeRegistry._reset()
  })

  test('registers all nodes from a plugin', async () => {
    const plugin: Plugin = {
      id: 'test:plugin',
      apiVersion: 1,
      nodes: [makeDefinition('a'), makeDefinition('b')],
    }
    await loadPlugin(plugin)
    expect(nodeRegistry.size).toBe(2)
    expect(nodeRegistry.has('a')).toBe(true)
    expect(nodeRegistry.has('b')).toBe(true)
    expect(getNodePluginId('a')).toBe('test:plugin')
    expect(getNodePluginId('b')).toBe('test:plugin')
  })

  test('enables plugin kinds only when the project has the plugin installed', async () => {
    await loadPlugin({ id: 'test:plugin', apiVersion: 1, nodes: [makeDefinition('plugin:node')] })

    expect(isNodeKindEnabled('plugin:node', [])).toBe(false)
    expect(isNodeKindEnabled('plugin:node', ['test:plugin'])).toBe(true)
    expect(isNodeKindEnabled('plugin:node')).toBe(true)
    expect(isNodeKindEnabled('host:node', [])).toBe(true)
  })

  test('keeps built-in plugin kinds enabled independently of project installs', async () => {
    await loadPlugin({ id: 'pascal:core', apiVersion: 1, nodes: [makeDefinition('wall')] })

    expect(isNodeKindEnabled('wall', [])).toBe(true)
  })

  test('handles plugin with no nodes', async () => {
    await loadPlugin({ id: 'empty', apiVersion: 1 })
    expect(nodeRegistry.size).toBe(0)
  })

  test('handles plugin with empty nodes array', async () => {
    await loadPlugin({ id: 'empty', apiVersion: 1, nodes: [] })
    expect(nodeRegistry.size).toBe(0)
  })

  test('throws on apiVersion mismatch', async () => {
    const plugin = {
      id: 'old-plugin',
      apiVersion: 99 as unknown as 1,
      nodes: [],
    }
    await expect(loadPlugin(plugin)).rejects.toThrow(/apiVersion/)
  })

  test('propagates duplicate-kind error from a single plugin in production', async () => {
    const plugin: Plugin = {
      id: 'broken',
      apiVersion: 1,
      nodes: [makeDefinition('dup'), makeDefinition('dup')],
    }
    await inProduction(() => expect(loadPlugin(plugin)).rejects.toThrow(/duplicate node kind/))
  })

  test('propagates duplicate-kind error across plugins in production', async () => {
    await inProduction(async () => {
      await loadPlugin({ id: 'a', apiVersion: 1, nodes: [makeDefinition('shared')] })
      await expect(
        loadPlugin({ id: 'b', apiVersion: 1, nodes: [makeDefinition('shared')] }),
      ).rejects.toThrow(/duplicate node kind/)
    })
  })

  // A rejected plugin must not stay partly active: its earlier kinds would
  // render, save and publish although the plugin never loaded.
  test.each([
    ['collides with a loaded kind', makeDefinition('shared')],
    ['repeats one of its own kinds', makeDefinition('partial:a')],
    ['has an invalid schemaVersion', makeDefinition('partial:bad', { schemaVersion: 0 })],
  ])('a plugin whose later definition %s registers nothing', async (_label, invalid) => {
    await inProduction(async () => {
      await loadPlugin({ id: 'loaded', apiVersion: 1, nodes: [makeDefinition('shared')] })
      await expect(
        loadPlugin({
          id: 'partial',
          apiVersion: 1,
          nodes: [makeDefinition('partial:a'), invalid],
          inspectorExtensions: [
            {
              id: 'partial:eng',
              pluginId: 'partial',
              kinds: ['wall'],
              icon: { kind: 'url', src: '/icons/test.png' },
              title: 'Engineering',
              component: async () => ({ default: () => null }),
            },
          ],
        }),
      ).rejects.toThrow()
    })

    expect(nodeRegistry.has('partial:a')).toBe(false)
    expect(getNodePluginId('partial:a')).toBeUndefined()
    expect(getNodePluginId('shared')).toBe('loaded')
    expect(getInspectorExtensions('wall')).toEqual([])
  })

  test('a plugin with a malformed inspector extension registers nothing', async () => {
    const malformed = {
      id: 'partial',
      apiVersion: 1,
      nodes: [makeDefinition('partial:a')],
      inspectorExtensions: [
        {
          id: 'partial:eng',
          pluginId: 'partial',
          kinds: null,
          icon: { kind: 'url', src: '/icons/test.png' },
          title: 'Engineering',
          component: async () => ({ default: () => null }),
        },
      ],
    } as unknown as Plugin

    await expect(loadPlugin(malformed)).rejects.toThrow(/invalid inspector extension "partial:eng"/)
    expect(nodeRegistry.has('partial:a')).toBe(false)
    expect(getNodePluginId('partial:a')).toBeUndefined()
  })

  // State commits before listeners run, so a throwing subscriber cannot leave a
  // kind registered without its plugin id or the plugin's other kinds missing.
  test('a throwing registry listener sees the whole plugin committed', async () => {
    const { onRegistryChange } = await import('./registry')
    let calls = 0
    const unsubscribe = onRegistryChange(() => {
      calls += 1
      expect(getNodePluginId('pack:a')).toBe('pack')
      expect(nodeRegistry.has('pack:b')).toBe(true)
      throw new Error('listener failed')
    })
    try {
      await expect(
        loadPlugin({
          id: 'pack',
          apiVersion: 1,
          nodes: [makeDefinition('pack:a'), makeDefinition('pack:b')],
        }),
      ).rejects.toThrow('listener failed')
    } finally {
      unsubscribe()
    }

    expect(calls).toBe(1)
    expect(getNodePluginId('pack:b')).toBe('pack')
  })

  // GATE (late-plugin subscriptions): plugins register via async dynamic
  // imports AFTER consumers mount. The selection managers rebuild their
  // `getSelectableKinds()` emitter subscriptions off this change signal —
  // without it, a plugin kind selects but never hovers in prod (the outline
  // subscription list froze pre-registration).
  test('registerNode bumps the registry version and notifies subscribers', async () => {
    const { getRegistryVersion, onRegistryChange } = await import('./registry')
    const before = getRegistryVersion()
    let notified = 0
    const unsubscribe = onRegistryChange(() => {
      notified += 1
    })

    registerNode(makeDefinition('late:kind', { capabilities: { selectable: {} } }))
    expect(getRegistryVersion()).toBe(before + 1)
    expect(notified).toBe(1)

    // A consumer re-deriving on the notification now sees the new kind.
    const { getSelectableKinds } = await import('./registry')
    expect(getSelectableKinds()).toContain('late:kind')

    unsubscribe()
    registerNode(makeDefinition('late:kind-2'))
    expect(getRegistryVersion()).toBe(before + 2)
    expect(notified).toBe(1) // unsubscribed — no further calls
  })

  test('loadPlugin notifies once per plugin, after all of its state is committed', async () => {
    const { getRegistryVersion } = await import('./registry')
    const before = getRegistryVersion()
    await loadPlugin({
      id: 'pack',
      apiVersion: 1,
      nodes: [makeDefinition('pack:a'), makeDefinition('pack:b')],
    })
    expect(getRegistryVersion()).toBe(before + 1)
  })
})

describe('inspector extensions', () => {
  beforeEach(() => {
    nodeRegistry._reset()
  })

  function makeExtension(
    id: string,
    kinds: string[],
    overrides: Partial<InspectorExtension> = {},
  ): InspectorExtension {
    return {
      id,
      pluginId: 'test:plugin',
      kinds,
      icon: { kind: 'url', src: '/icons/test.png' },
      title: 'Engineering',
      component: async () => ({ default: () => null }),
      ...overrides,
    }
  }

  test('starts empty for any kind', () => {
    expect(getInspectorExtensions('wall')).toEqual([])
  })

  test('loadPlugin registers extensions under each declared kind', async () => {
    const extension = makeExtension('test:plugin:eng', ['wall', 'slab'])
    await loadPlugin({ id: 'test:plugin', apiVersion: 1, inspectorExtensions: [extension] })

    expect(getInspectorExtensions('wall')).toEqual([extension])
    expect(getInspectorExtensions('slab')).toEqual([extension])
    expect(getInspectorExtensions('roof')).toEqual([])
  })

  test('extensions from separate plugins accumulate in load order', async () => {
    const a = makeExtension('a:eng', ['wall'], { pluginId: 'a' })
    const b = makeExtension('b:eng', ['wall'], { pluginId: 'b' })
    await loadPlugin({ id: 'a', apiVersion: 1, inspectorExtensions: [a] })
    await loadPlugin({ id: 'b', apiVersion: 1, inspectorExtensions: [b] })

    expect(getInspectorExtensions('wall')).toEqual([a, b])
  })

  test('re-registering the same extension id replaces in place (HMR)', async () => {
    const first = makeExtension('test:plugin:eng', ['wall'])
    const second = makeExtension('test:plugin:eng', ['wall'], { title: 'Engineering v2' })
    await loadPlugin({ id: 'test:plugin', apiVersion: 1, inspectorExtensions: [first] })
    await loadPlugin({ id: 'test:plugin', apiVersion: 1, inspectorExtensions: [second] })

    const registered = getInspectorExtensions('wall')
    expect(registered).toHaveLength(1)
    expect(registered[0]?.title).toBe('Engineering v2')
  })

  // GATE (late-plugin inspector sections): the inspector card derives its
  // extension list at render time — without a version bump for a plugin
  // that ships ONLY extensions (no node kinds), a late load would never
  // re-render the open card and the section would silently not appear.
  test('registering extensions bumps the registry version', async () => {
    const { getRegistryVersion } = await import('./registry')
    const before = getRegistryVersion()
    await loadPlugin({
      id: 'test:plugin',
      apiVersion: 1,
      inspectorExtensions: [makeExtension('test:plugin:eng', ['wall'])],
    })
    expect(getRegistryVersion()).toBeGreaterThan(before)
  })

  test('_reset clears registered extensions', async () => {
    await loadPlugin({
      id: 'test:plugin',
      apiVersion: 1,
      inspectorExtensions: [makeExtension('test:plugin:eng', ['wall'])],
    })
    expect(getInspectorExtensions('wall')).toHaveLength(1)
    nodeRegistry._reset()
    expect(getInspectorExtensions('wall')).toEqual([])
  })
})

test('a registered paint surface supplies slots unless the object carries its own manifest', () => {
  const kind = 'test:finish'
  const slots = [{ slotId: 'frame', label: 'Frame' }]
  registerNode(makeDefinition(kind, { capabilities: { slots: () => slots } }))
  try {
    const node = { type: kind } as unknown as AnyNode
    expect(nodeSlotDeclarations(node)).toEqual(slots)
    expect(
      nodeSlotDeclarations({
        ...node,
        source: { manifest: { slots: [{ id: 'paint' }] } },
      } as AnyNode),
    ).toEqual([{ slotId: 'paint', label: 'paint' }])
  } finally {
    nodeRegistry._reset()
  }
})
