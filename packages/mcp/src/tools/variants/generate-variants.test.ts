import { beforeEach, describe, expect, test } from 'bun:test'
import { Client } from '@modelcontextprotocol/client'
import { InMemoryTransport, McpServer } from '@modelcontextprotocol/server'
import { builtinEditRules, registerEditRule, resolveRoofElevation } from '@pascal-app/core'
import type { SceneGraph } from '@pascal-app/core/clone-scene-graph'
import {
  type AnyNode,
  type AnyNodeId,
  AnyNode as AnyNodeSchema,
  BuildingNode,
  LevelNode,
  RoofNode,
  RoofSegmentNode,
  WallNode,
} from '@pascal-app/core/schema'
import { SceneBridge } from '../../bridge/scene-bridge'
import { createSceneOperations } from '../../operations'
import {
  InMemorySceneStore,
  parseToolText,
  type StoredTextContent,
} from '../scene-lifecycle/test-utils'
import { registerGenerateVariants } from './generate-variants'

type Variant = {
  index: number
  description: string
  nodeCount: number
  sceneId?: string
  url?: string
  graph?: SceneGraph
}

function emptyBase(): SceneGraph {
  return {
    nodes: {
      site_empty: {
        object: 'node',
        id: 'site_empty',
        type: 'site',
        parentId: null,
        visible: true,
        metadata: {},
        polygon: {
          type: 'polygon',
          points: [
            [-5, -5],
            [5, -5],
            [5, 5],
            [-5, 5],
          ],
        },
        children: [],
      },
    } as unknown as SceneGraph['nodes'],
    rootNodeIds: ['site_empty'] as AnyNodeId[],
  }
}

async function setup(): Promise<{
  client: Client
  bridge: SceneBridge
  store: InMemorySceneStore
}> {
  const bridge = new SceneBridge()
  bridge.setScene({}, [])
  bridge.loadDefault()
  const store = new InMemorySceneStore()
  const operations = createSceneOperations({ bridge, store })
  const server = new McpServer({ name: 'test', version: '0.0.0' })
  registerGenerateVariants(server, operations)
  const [srvT, cliT] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'test-client', version: '0.0.0' })
  await Promise.all([server.connect(srvT), client.connect(cliT)])
  return { client, bridge, store }
}

describe('generate_variants', () => {
  let client: Client
  let bridge: SceneBridge
  let store: InMemorySceneStore

  beforeEach(async () => {
    ;({ client, bridge, store } = await setup())
  })

  test('happy path: returns count variants that exercise the mutation', async () => {
    // Seed the bridge scene with some walls of known thickness.
    const base = bridge.exportJSON()
    // Find the level and add a couple of walls.
    const level = Object.values(base.nodes).find((n) => n.type === 'level')
    expect(level).toBeDefined()
    const withWalls: SceneGraph = {
      nodes: {
        ...base.nodes,
        wall_1: {
          object: 'node',
          id: 'wall_1',
          type: 'wall',
          parentId: level?.id ?? null,
          visible: true,
          metadata: {},
          start: [0, 0],
          end: [5, 0],
          thickness: 0.1,
          height: 2.5,
          children: [],
          frontSide: 'unknown',
          backSide: 'unknown',
        },
        wall_2: {
          object: 'node',
          id: 'wall_2',
          type: 'wall',
          parentId: level?.id ?? null,
          visible: true,
          metadata: {},
          start: [0, 5],
          end: [5, 5],
          thickness: 0.1,
          height: 2.5,
          children: [],
          frontSide: 'unknown',
          backSide: 'unknown',
        },
      } as unknown as SceneGraph['nodes'],
      rootNodeIds: base.rootNodeIds,
    }
    bridge.setScene(withWalls.nodes, withWalls.rootNodeIds)

    const result = await client.callTool({
      name: 'generate_variants',
      arguments: {
        count: 3,
        vary: ['wall-thickness'],
        seed: 42,
      },
    })
    expect(result.isError).toBeFalsy()
    const parsed = parseToolText(result.content as StoredTextContent[]) as unknown as {
      variants: Variant[]
    }
    expect(parsed.variants.length).toBe(3)
    for (const v of parsed.variants) {
      expect(v.graph).toBeDefined()
      // Every wall's thickness is in the allowed set.
      const allowed = new Set([0.1, 0.15, 0.2, 0.25])
      for (const node of Object.values((v.graph as SceneGraph).nodes)) {
        if (node.type !== 'wall') continue
        expect(allowed.has((node as { thickness: number }).thickness)).toBe(true)
      }
    }
  })

  test('deterministic: same seed yields same mutation outputs', async () => {
    // Seed walls so the mutation has something to act on.
    const base = bridge.exportJSON()
    const level = Object.values(base.nodes).find((n) => n.type === 'level')
    const withWalls: SceneGraph = {
      nodes: {
        ...base.nodes,
        wall_a: {
          object: 'node',
          id: 'wall_a',
          type: 'wall',
          parentId: level?.id ?? null,
          visible: true,
          metadata: {},
          start: [0, 0],
          end: [4, 0],
          thickness: 0.1,
          height: 2.5,
          children: [],
          frontSide: 'unknown',
          backSide: 'unknown',
        },
        wall_b: {
          object: 'node',
          id: 'wall_b',
          type: 'wall',
          parentId: level?.id ?? null,
          visible: true,
          metadata: {},
          start: [0, 4],
          end: [4, 4],
          thickness: 0.1,
          height: 2.5,
          children: [],
          frontSide: 'unknown',
          backSide: 'unknown',
        },
      } as unknown as SceneGraph['nodes'],
      rootNodeIds: base.rootNodeIds,
    }
    bridge.setScene(withWalls.nodes, withWalls.rootNodeIds)

    const args = { count: 2, vary: ['wall-thickness'], seed: 123 }
    const r1 = await client.callTool({ name: 'generate_variants', arguments: args })
    const r2 = await client.callTool({ name: 'generate_variants', arguments: args })
    const p1 = parseToolText(r1.content as StoredTextContent[]) as unknown as {
      variants: Variant[]
    }
    const p2 = parseToolText(r2.content as StoredTextContent[]) as unknown as {
      variants: Variant[]
    }
    expect(p1.variants.length).toBe(p2.variants.length)
    // Compare the mutated fields (not the ids, which fresh-nanoid each time).
    function wallThicknesses(g: SceneGraph): number[] {
      return Object.values(g.nodes)
        .filter((n) => n.type === 'wall')
        .map((w) => (w as { thickness: number }).thickness)
        .sort()
    }
    for (let i = 0; i < p1.variants.length; i++) {
      const t1 = wallThicknesses(p1.variants[i]?.graph as SceneGraph)
      const t2 = wallThicknesses(p2.variants[i]?.graph as SceneGraph)
      expect(t1).toEqual(t2)
    }
  })

  test('forks a legacy service using fresh keys and keeps the upgraded graph envelope', async () => {
    const graph = {
      nodes: {
        'water-1': {
          type: 'pipe-segment',
          id: 'water-1',
          parentId: 'storey-1',
          diameter: 2,
          path: [
            [0, 0, 0],
            [1, 0, 0],
          ],
        },
        'storey-1': { type: 'level', id: 'storey-1', level: 0, children: ['water-1'] },
      },
      rootNodeIds: ['storey-1'],
      installedPlugins: ['example:fixture'],
    }
    const meta = await store.save({ name: 'legacy', graph: graph as never })
    const result = await client.callTool({
      name: 'generate_variants',
      arguments: { baseSceneId: meta.id, count: 1, vary: ['wall-height'] },
    })
    expect(result.isError).toBeFalsy()
    const { variants } = parseToolText(result.content as StoredTextContent[]) as unknown as {
      variants: Variant[]
    }
    const fork = variants[0]!.graph!
    const pipe = Object.values(fork.nodes).find((node) => node.type === 'pipe-segment')
    expect(pipe?.id).toStartWith('pipe-segment_')
    expect(pipe).toMatchObject({ diameter: 0.0508, containedIn: fork.rootNodeIds[0] })
    expect(fork.familyVersions?.['pipe-segment']).toBeGreaterThan(1)
    expect(fork.installedPlugins).toEqual(graph.installedPlugins)
  })

  test('no-op: empty scene + wall-thickness still returns count graphs, unchanged', async () => {
    const graph = emptyBase()
    // Save, then reference by id.
    const meta = await store.save({ name: 'empty', graph })
    const result = await client.callTool({
      name: 'generate_variants',
      arguments: {
        baseSceneId: meta.id,
        count: 3,
        vary: ['wall-thickness'],
        seed: 99,
      },
    })
    expect(result.isError).toBeFalsy()
    const parsed = parseToolText(result.content as StoredTextContent[]) as unknown as {
      variants: Variant[]
    }
    expect(parsed.variants.length).toBe(3)
    for (const v of parsed.variants) {
      const g = v.graph as SceneGraph
      expect(g).toBeDefined()
      // No walls were present — so node counts should match the (forked) base.
      expect(Object.keys(g.nodes).length).toBe(Object.keys(graph.nodes).length)
    }
  })

  test('save=true: each variant gets a sceneId and url', async () => {
    const result = await client.callTool({
      name: 'generate_variants',
      arguments: {
        count: 2,
        vary: ['wall-thickness'],
        seed: 55,
        save: true,
      },
    })
    expect(result.isError).toBeFalsy()
    const parsed = parseToolText(result.content as StoredTextContent[]) as unknown as {
      variants: Variant[]
    }
    expect(parsed.variants.length).toBe(2)
    for (const v of parsed.variants) {
      expect(typeof v.sceneId).toBe('string')
      expect(v.url).toBe(`/scene/${v.sceneId}`)
      // Inline graph should be omitted.
      expect(v.graph).toBeUndefined()
    }
    const listed = await store.list()
    expect(listed.length).toBe(2)
  })

  test('baseSceneId not found returns an error', async () => {
    const result = await client.callTool({
      name: 'generate_variants',
      arguments: {
        baseSceneId: 'scene_does_not_exist',
        count: 2,
        vary: ['wall-thickness'],
        seed: 1,
      },
    })
    expect(result.isError).toBe(true)
  })

  test('every returned variant validates against AnyNode', async () => {
    const result = await client.callTool({
      name: 'generate_variants',
      arguments: {
        count: 3,
        vary: ['wall-thickness', 'wall-height'],
        seed: 7,
      },
    })
    expect(result.isError).toBeFalsy()
    const parsed = parseToolText(result.content as StoredTextContent[]) as unknown as {
      variants: Variant[]
    }
    for (const v of parsed.variants) {
      const g = v.graph as SceneGraph
      for (const node of Object.values(g.nodes)) {
        const res = AnyNodeSchema.safeParse(node)
        expect(res.success).toBe(true)
      }
    }
  })
})

test('keeps roofs on their walls where nothing else has loaded the built-in edit rules', async () => {
  const corners: [number, number][] = [
    [0, 0],
    [12, 0],
    [12, 8],
    [0, 8],
  ]
  const walls = corners.map((start, i) =>
    WallNode.parse({
      id: `wall_${i}`,
      parentId: 'level_0',
      start,
      end: corners[(i + 1) % 4],
      height: i === 1 ? 3.5 : 2.7,
      frontSide: 'exterior',
      backSide: 'interior',
    }),
  )
  const nodes: AnyNode[] = [
    BuildingNode.parse({ id: 'building_0', children: ['level_0', 'level_1'] }),
    LevelNode.parse({
      id: 'level_0',
      parentId: 'building_0',
      level: 0,
      height: 2.7,
      children: walls.map(({ id }) => id),
    }),
    LevelNode.parse({
      id: 'level_1',
      parentId: 'building_0',
      level: 1,
      metadata: { role: 'roof' },
      children: ['roof_1'],
    }),
    RoofNode.parse({
      id: 'roof_1',
      parentId: 'level_1',
      position: [0, 0.8, 0],
      support: { kind: 'walls' },
      children: ['rseg_1'],
    }),
    RoofSegmentNode.parse({
      id: 'rseg_1',
      parentId: 'roof_1',
      position: [6, 0, 4],
      width: 12,
      depth: 8,
    }),
    ...walls,
  ]
  const graph = {
    nodes: Object.fromEntries(nodes.map((node) => [node.id, node])),
    rootNodeIds: ['building_0'],
  } as SceneGraph
  // As in a process where no bridge was made: scene operations of a host's own.
  for (const rule of builtinEditRules) registerEditRule(rule)()
  const server = new McpServer({ name: 'test', version: '0.0.0' })
  registerGenerateVariants(server, { exportSceneGraph: () => graph } as never)
  const [srvT, cliT] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'test-client', version: '0.0.0' })
  await Promise.all([server.connect(srvT), client.connect(cliT)])

  const result = await client.callTool({
    name: 'generate_variants',
    arguments: { count: 4, seed: 42, vary: ['wall-height'] },
  })
  const { variants } = parseToolText(result.content as StoredTextContent[]) as {
    variants: Variant[]
  }
  expect(variants).toHaveLength(4)
  for (const { graph: variant } of variants) {
    const roof = Object.values(variant!.nodes).find((node) => node.type === 'roof')!
    expect(roof.position[1]).toBeCloseTo(resolveRoofElevation(roof, variant!.nodes), 5)
  }
})
