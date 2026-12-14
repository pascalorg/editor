import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { Client, InMemoryTransport } from '@modelcontextprotocol/client'
import { type AnyNode, loadPlugin, nodeRegistry } from '@pascal-app/core'
import {
  captureRegistryVersions,
  type DetachedScene,
  effectIds,
  openDetachedScene,
  type SceneSnapshot,
} from '@pascal-app/core/runtime'
import { BuildingNode, LevelNode, SiteNode } from '@pascal-app/core/schema'
import { createPascalMcpServer, SceneBridge } from '@pascal-app/mcp'
import { renderPlugin } from '@pascal-app/nodes/render'

/**
 * E-010's agent path for the robot kind, with no robot-specific tool (those are W7): an agent
 * creates and poses a robot through the generic patch (`apply_patch`), finds it (`find_by_type`)
 * and checks the scene (`verify_scene`), on a detached scene (E-018), both in a headless MCP (no
 * definitions registered: the schema is core's) and with the built-in render plugin loaded. What
 * is stored is what the agent authored; runtime state never enters the document (E-020).
 */

type Payload = Record<string, unknown>

const ROBOT_ID = 'robot_agent'

function snapshot(): SceneSnapshot {
  const site = SiteNode.parse({ id: 'site_a', parentId: null, children: ['building_a'] })
  const building = BuildingNode.parse({
    id: 'building_a',
    parentId: site.id,
    children: ['level_a0'],
  })
  const level = LevelNode.parse({ id: 'level_a0', parentId: building.id, level: 0, height: 3 })
  return {
    nodes: { [site.id]: site, [building.id]: building, [level.id]: level },
    rootNodeIds: [site.id],
    collections: {},
    materials: {},
    installedPlugins: [],
  } as unknown as SceneSnapshot
}

/** A real MCP client on the Pascal server, whose bridge reads and writes a detached scene. */
async function agent() {
  const scene: DetachedScene = openDetachedScene(snapshot(), {
    base: { kind: 'authority', seq: 1 },
    context: {
      activeLevelId: 'level_a0',
      selection: [],
      units: 'metric',
      catalogVersion: 'robot-agent',
      registryVersions: captureRegistryVersions(),
    },
    ids: effectIds('robot-agent'),
  } as Parameters<typeof openDetachedScene>[1])
  const server = createPascalMcpServer({ bridge: new SceneBridge({ runtime: scene }) })
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'robot-agent', version: '0.0.0' })
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
  return {
    scene,
    async call(name: string, args: Payload) {
      const result = await client.callTool({ name, arguments: args })
      const text = (result.content as Array<{ text: string }>)[0]?.text ?? ''
      let payload: Payload = {}
      try {
        payload = JSON.parse(text) as Payload
      } catch {}
      return { isError: Boolean(result.isError), text, payload }
    },
    stored: () => scene.reader().nodes[ROBOT_ID] as AnyNode | undefined,
    async close() {
      await client.close()
      await server.close()
      scene.dispose()
    },
  }
}

const mentionsRobot = (issue: unknown) => {
  const text = JSON.stringify(issue)
  return text.includes(ROBOT_ID) || text.includes('"robot"')
}

let restoreRegistry: () => void
beforeAll(() => {
  restoreRegistry = nodeRegistry._snapshot()
})
afterAll(() => restoreRegistry())

for (const host of ['a headless MCP', 'the render plugin loaded'] as const) {
  describe(`an agent on a detached scene, ${host}`, () => {
    beforeAll(async () => {
      nodeRegistry._reset()
      if (host === 'the render plugin loaded') await loadPlugin(renderPlugin)
    })

    test('creates, poses and finds a robot through the generic patch; verify_scene passes', async () => {
      const a = await agent()
      try {
        const created = await a.call('apply_patch', {
          patches: [
            {
              op: 'create',
              parentId: 'level_a0',
              node: {
                type: 'robot',
                id: ROBOT_ID,
                position: [2, 0, 1],
                rotation: 0.5,
                jointValues: { shoulder: 0.4 },
              },
            },
          ],
        })
        expect(created.isError, created.text).toBe(false)
        expect(created.payload.createdIds).toContain(ROBOT_ID)
        expect(a.stored()).toEqual({
          object: 'node',
          id: ROBOT_ID,
          type: 'robot',
          parentId: 'level_a0',
          visible: true,
          metadata: {},
          position: [2, 0, 1],
          rotation: 0.5,
          embodiment: 'pascal:sample-arm',
          description: { source: 'pascal', id: 'sample-arm', format: 'urdf' },
          jointValues: { shoulder: 0.4 },
        } as never)

        const rest = { base_yaw: 1, mast_lift: 0.15, shoulder: -0.3, elbow: 1.2 }
        const posed = await a.call('apply_patch', {
          patches: [{ op: 'update', id: ROBOT_ID, data: { jointValues: rest, rotation: -1 } }],
        })
        expect(posed.isError, posed.text).toBe(false)
        expect(a.stored()).toMatchObject({ jointValues: rest, rotation: -1 })

        const found = await a.call('find_by_type', { type: 'robot' })
        expect(found.isError, found.text).toBe(false)
        expect(found.payload.count).toBe(1)
        expect(JSON.stringify(found.payload.results)).toContain(ROBOT_ID)

        const verified = await a.call('verify_scene', {})
        expect(verified.isError, verified.text).toBe(false)
        expect(verified.payload.valid).toBe(true)
        const issues = (verified.payload.issues ?? []) as unknown[]
        expect(issues.filter(mentionsRobot)).toEqual([])
      } finally {
        await a.close()
      }
    })

    test("places a host catalog's robot by reference, with no robot-specific tool", async () => {
      const a = await agent()
      try {
        const description = {
          source: 'articraft',
          id: 'quadruped-0042',
          url: 'https://cdn.example.com/articraft/quadruped-0042/model.urdf',
        }
        const created = await a.call('apply_patch', {
          patches: [
            {
              op: 'create',
              parentId: 'level_a0',
              node: {
                type: 'robot',
                id: ROBOT_ID,
                embodiment: 'articraft:quadruped-0042',
                description,
                position: [1, 0, 1],
              },
            },
          ],
        })
        expect(created.isError, created.text).toBe(false)
        expect(a.stored()).toMatchObject({
          embodiment: 'articraft:quadruped-0042',
          description: { ...description, format: 'urdf' },
          jointValues: {},
        })
        const verified = await a.call('verify_scene', {})
        expect(verified.payload.valid).toBe(true)
        expect(((verified.payload.issues ?? []) as unknown[]).filter(mentionsRobot)).toEqual([])
      } finally {
        await a.close()
      }
    })

    test('runtime state is never stored: dropped on create, refused on update, naming it', async () => {
      const a = await agent()
      try {
        const created = await a.call('apply_patch', {
          patches: [
            {
              op: 'create',
              parentId: 'level_a0',
              node: {
                type: 'robot',
                id: ROBOT_ID,
                jointValues: { elbow: 0.5 },
                jointVelocities: { elbow: 0.2 },
                telemetry: { battery: 0.7 },
              },
            },
          ],
        })
        expect(created.isError, created.text).toBe(false)
        const stored = a.stored() as unknown as Payload
        expect(stored.jointValues).toEqual({ elbow: 0.5 })
        expect(Object.keys(stored)).not.toContain('jointVelocities')
        expect(Object.keys(stored)).not.toContain('telemetry')

        const refused = await a.call('apply_patch', {
          patches: [{ op: 'update', id: ROBOT_ID, data: { jointVelocities: { elbow: 0.2 } } }],
        })
        expect(refused.isError).toBe(true)
        expect(refused.payload).toMatchObject({ code: 'unknown_field', id: ROBOT_ID })
        expect(refused.text).toContain('jointVelocities')
        expect(a.stored()).toEqual(stored as never)
      } finally {
        await a.close()
      }
    })
  })
}
