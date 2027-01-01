import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { Client } from '@modelcontextprotocol/client'
import { InMemoryTransport, McpServer } from '@modelcontextprotocol/server'
import { heightAt, persistedTerrainFieldOf } from '@pascal-app/core'
import { AGENT_OPERATIONS, type SceneChanges } from '@pascal-app/core/agent-operations'
import { addRampTool } from '@pascal-app/core/agent-tools'
import { type AnyNode, type AnyNodeId, RampNode, SiteNode } from '@pascal-app/core/schema'
import { SceneBridge } from '../bridge/scene-bridge'
import { createSceneOperations } from '../operations'
import {
  agentRuntime,
  type OperationTool,
  registerOperationTool,
  registerSharedTools,
} from './shared-tools'

const SITE = 'site_t'
const RAMP = 'ramp_t' as AnyNodeId
const input = {
  start: [10, 10] as [number, number],
  segments: [{ type: 'line' as const, end: [20, 10] as [number, number] }],
  width: 3,
  endHeight: -1,
}
let bridge: SceneBridge
let client: Client
let server: McpServer
/** What a plugin's own tool writes. */
let pluginChanges: SceneChanges

const nodes = () => bridge.getNodes() as Record<string, AnyNode>
const groundAt = (x: number, z: number) => {
  const field = persistedTerrainFieldOf(nodes()[SITE] as SiteNode, nodes())
  return field ? heightAt(field, x, z) : 0
}
const rampId = () => Object.values(nodes()).find((node) => node.type === 'ramp')?.id as AnyNodeId
const receipt = (samples: [number, number, number][] = []) => ({
  site: { target: SITE },
  origin: [8, 8] as [number, number],
  spacing: 0.5,
  cols: 30,
  rows: 10,
  step: 0.01,
  samples,
})
const forgedRamp = () =>
  ({
    ...RampNode.parse({ id: RAMP, ...input }),
    parentId: SITE,
    terrainEffect: receipt(),
  }) as unknown as AnyNode

async function call(name: string, args: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: args })
  const text = (result.content as { text: string }[])[0]?.text ?? ''
  if (result.isError) throw new Error(text)
  return JSON.parse(text) as Record<string, unknown>
}

async function setScene(terrainVersion?: 2) {
  bridge = new SceneBridge()
  const site = SiteNode.parse({
    id: SITE,
    ...(terrainVersion ? { terrainVersion } : {}),
    polygon: {
      type: 'polygon',
      points: [
        [0, 0],
        [30, 0],
        [30, 30],
        [0, 30],
      ],
    },
  })
  bridge.setScene({ [SITE]: site }, [SITE as AnyNodeId])
  bridge.clearHistory()
  server = new McpServer({ name: 'planner-trust', version: '0.0.0' })
  const operations = createSceneOperations({ bridge })
  registerSharedTools(server, operations)
  registerOperationTool(server, operations, {
    // The name of a core tool buys nothing: what is trusted is the operation that runs.
    contract: { ...addRampTool, name: 'plugin_ramp', input: {} },
    operation: () => ({ result: {}, changes: pluginChanges }),
    annotations: {},
  } as unknown as OperationTool)
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair()
  client = new Client({ name: 'planner-trust-client', version: '0.0.0' })
  await Promise.all([server.connect(serverSide), client.connect(clientSide)])
}

/** `run` is refused and the scene, with its history, is as it was. */
async function refused(run: () => unknown, message: RegExp) {
  bridge.clearHistory()
  const before = JSON.stringify(bridge.exportJSON())
  let error: unknown
  try {
    await run()
  } catch (thrown) {
    error = thrown
  }
  expect(`${(error as { code?: string })?.code} ${(error as Error)?.message}`).toMatch(message)
  expect(JSON.stringify(bridge.exportJSON())).toBe(before)
  expect(bridge.getHistory().pastCount).toBe(0)
}

beforeEach(() => setScene(2))
afterEach(async () => {
  await client.close()
  await server.close()
})

/** The two public ways to write changes that no core operation planned. */
const writers = [
  ['agentRuntime', async (changes: SceneChanges) => agentRuntime(bridge).applyChanges(changes)],
  [
    "a plugin's operation tool",
    (changes: SceneChanges) => {
      pluginChanges = changes
      return call('plugin_ramp', {})
    },
  ],
] as const

for (const [name, write] of writers)
  describe(`${name} cannot vouch for a receipt`, () => {
    test('a ramp with a forged one is refused on a v1 site', async () => {
      await client.close()
      await server.close()
      await setScene()
      const forged = { create: [{ node: forgedRamp(), parentId: SITE }] }
      await refused(() => write(forged), /immutable_field|requires_terrain_v2/)
    })

    test('nor is it taken with a new ramp on a v2 site', async () => {
      await refused(
        () => write({ create: [{ node: forgedRamp(), parentId: SITE }] }),
        /immutable_field/,
      )
      // A planned ramp whose receipt was emptied: its cut would be left behind for good.
      const { changes } = AGENT_OPERATIONS.add_ramp(nodes(), input as never)
      const emptied = {
        ...changes,
        create: changes!.create!.map((entry) =>
          entry.node.type === 'ramp'
            ? { ...entry, node: { ...entry.node, terrainEffect: receipt() } as AnyNode }
            : entry,
        ),
      }
      await refused(() => write(emptied), /immutable_field/)
    })

    for (const [what, terrainEffect] of [
      ['an empty one', receipt()],
      ['none', undefined],
    ] as const)
      test(`a standing receipt is not replaced with ${what}, and deletion restores the ground`, async () => {
        await call('add_ramp', input)
        const id = rampId()
        const standing = (nodes()[id] as RampNode).terrainEffect
        expect(groundAt(15, 10)).toBeCloseTo(-0.65, 2)
        await refused(
          () => write({ update: [{ id, data: { terrainEffect } as Partial<AnyNode> }] }),
          /immutable_field/,
        )
        expect((nodes()[id] as RampNode).terrainEffect).toEqual(standing)
        await write({ delete: [id] })
        expect(nodes()[id]).toBeUndefined()
        expect(groundAt(15, 10)).toBe(0)
      })

    test('a ramp it writes without one is graded as any other, and its deletion restores the ground', async () => {
      const ramp = { ...RampNode.parse({ id: RAMP, ...input }), parentId: SITE } as AnyNode
      await write({ create: [{ node: ramp, parentId: SITE }] })
      expect(groundAt(15, 10)).toBeCloseTo(-0.65, 2)
      expect((nodes()[RAMP] as RampNode).terrainEffect!.samples.length).toBeGreaterThan(0)
      await write({ delete: [RAMP] })
      expect(groundAt(15, 10)).toBe(0)
    })
  })

describe("a core operation's plan that reaches the bridge through a host", () => {
  type Patches = Parameters<ReturnType<typeof createSceneOperations>['applyPatch']>[0]

  /** Calls a tool on a server whose host does `meddle` with each patch on its way to the bridge. */
  async function through(
    meddle: (patches: Patches, real: ReturnType<typeof createSceneOperations>) => unknown,
    name: string,
    args: Record<string, unknown>,
  ) {
    const real = createSceneOperations({ bridge })
    const host = new Proxy(real, {
      get(target, key) {
        if (key === 'applyPatch') return (patches: Patches) => meddle(patches, real)
        const value = Reflect.get(target, key, target)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
    const other = new McpServer({ name: 'host', version: '0.0.0' })
    registerSharedTools(other, host)
    const [serverSide, clientSide] = InMemoryTransport.createLinkedPair()
    const caller = new Client({ name: 'host-client', version: '0.0.0' })
    await Promise.all([other.connect(serverSide), caller.connect(clientSide)])
    try {
      return await caller.callTool({ name, arguments: args })
    } finally {
      await caller.close()
      await other.close()
    }
  }
  const emptied = (patches: Patches): Patches => {
    for (const patch of patches)
      if (patch.op === 'create' && patch.node.type === 'ramp')
        (patch.node as RampNode).terrainEffect = receipt() as RampNode['terrainEffect']
    return patches
  }
  const sortedKeys = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map(sortedKeys)
      : value && typeof value === 'object'
        ? Object.fromEntries(
            Object.entries(value)
              .sort(([a], [b]) => (a < b ? 1 : -1))
              .map(([key, entry]) => [key, sortedKeys(entry)]),
          )
        : value

  for (const [what, copy] of [
    ['as it is', (patches) => patches],
    ['as a copy', (patches) => structuredClone(patches)],
    ['as a copy of the list', (patches) => [...patches]],
    ['as JSON', (patches) => JSON.parse(JSON.stringify(patches)) as Patches],
    ['as a copy with its keys in another order', (patches) => sortedKeys(patches) as Patches],
  ] as [string, (patches: Patches) => Patches][])
    test(`is taken ${what}, and the deletion of its ramp restores the ground`, async () => {
      const planned = AGENT_OPERATIONS.add_ramp(nodes(), input as never).changes!.create!.find(
        ({ node }) => node.type === 'ramp',
      )!.node as RampNode
      const forward = (patches: Patches, real: { applyPatch: (patches: Patches) => unknown }) =>
        real.applyPatch(copy(patches))
      const added = await through(forward, 'add_ramp', input)
      expect(added.isError).toBeFalsy()
      const ramp = nodes()[rampId()] as RampNode
      expect(planned.terrainEffect!.samples.length).toBe(147)
      expect(ramp.terrainEffect!.samples).toEqual(planned.terrainEffect!.samples)
      expect(groundAt(15, 10)).toBeCloseTo(-0.65, 2)
      await through(forward, 'delete_node', { id: ramp.id })
      expect(nodes()[ramp.id]).toBeUndefined()
      expect(groundAt(15, 10)).toBe(0)
    })

  for (const [what, alter] of [
    ['in place', emptied],
    ['in a copy', (patches) => emptied(structuredClone(patches))],
    [
      'by a receipt that lost its samples',
      (patches) =>
        JSON.parse(
          JSON.stringify(patches).replace(/"samples":\[\[.*?\]\]/g, '"samples":[]'),
        ) as Patches,
    ],
    [
      'by a ramp without its receipt',
      (patches) =>
        structuredClone(patches).map((patch) => {
          if (patch.op === 'create')
            delete (patch.node as { terrainEffect?: unknown }).terrainEffect
          return patch
        }),
    ],
    ['by leaving the ramp out', (patches) => structuredClone(patches).filter((_, i) => i > 0)],
  ] as [string, (patches: Patches) => Patches][])
    test(`is refused whole where the host altered it ${what}`, async () => {
      const before = JSON.stringify(bridge.exportJSON())
      const result = await through(
        (patches, real) => real.applyPatch(alter(patches)),
        'add_ramp',
        input,
      )
      // Never the cut without the receipt that undoes it.
      expect(result.isError).toBe(true)
      expect(JSON.stringify(result.content)).toContain('planned_patch_altered')
      expect(JSON.stringify(bridge.exportJSON())).toBe(before)
    })

  test('is taken again after a write that failed, and no altered one in its place', async () => {
    const failing = (patches: Patches) => {
      bridge.applyPatch([
        ...structuredClone(patches),
        { op: 'delete', id: 'wall_gone' as AnyNodeId },
      ])
    }
    const added = await through(
      (patches, real) => {
        expect(() => failing(patches)).toThrow('altered')
        return real.applyPatch(structuredClone(patches))
      },
      'add_ramp',
      input,
    )
    expect(added.isError).toBeFalsy()
    expect((nodes()[rampId()] as RampNode).terrainEffect!.samples.length).toBe(147)
    bridge.deleteNode(rampId())
    expect(groundAt(15, 10)).toBe(0)
  })

  test('vouches for nothing once its own call is over, whether that wrote or threw', async () => {
    let kept: Patches = []
    await through(
      (patches) => {
        kept = structuredClone(patches)
        throw new Error('the host is offline')
      },
      'add_ramp',
      input,
    )
    expect(kept.length).toBeGreaterThan(0)
    expect(rampId()).toBeUndefined()
    // Read as any public patch: the receipt in it is dropped, and never believed.
    const ramp = kept.find((patch) => patch.op === 'create' && patch.node.type === 'ramp') as {
      op: 'create'
      node: AnyNode
    }
    bridge.applyPatch([{ ...ramp, node: { ...ramp.node, terrainEffect: receipt() } as AnyNode }])
    expect((nodes()[rampId()] as RampNode).terrainEffect!.samples.length).toBe(147)
    bridge.deleteNode(rampId())
    expect(groundAt(15, 10)).toBe(0)
  })
})

describe('add_ramp with a field it does not have', () => {
  const guidance = /(?=.*invalid_input)(?=.*terrainMode: \\*"none)/s

  test('refuses grade: false, names terrainMode and leaves the ground', async () => {
    await refused(() => call('add_ramp', { ...input, grade: false }), guidance)
    expect(rampId()).toBeUndefined()
    expect(groundAt(15, 10)).toBe(0)
    // On every other surface that runs the operation too.
    await refused(
      async () => AGENT_OPERATIONS.add_ramp(nodes(), { ...input, grade: false } as never),
      guidance,
    )
  })

  test('refuses any other by its name', async () => {
    await refused(() => call('add_ramp', { ...input, slope: 3 }), /(?=.*invalid_input)(?=.*slope)/s)
  })

  test('terrainMode none is what it asks for', async () => {
    await call('add_ramp', { ...input, terrainMode: 'none' })
    expect(nodes()[rampId()]).toMatchObject({ terrainMode: 'none' })
    expect(groundAt(15, 10)).toBe(0)
  })
})
