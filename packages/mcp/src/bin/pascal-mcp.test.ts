import { expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { resolveRoofElevation } from '@pascal-app/core'
import {
  type AnyNode,
  BuildingNode,
  LevelNode,
  RoofNode,
  RoofSegmentNode,
  SiteNode,
  WallNode,
} from '@pascal-app/core/schema'

/** Set for the process the test starts: a test run that finds it was started by itself. */
const STARTED = 'PASCAL_MCP_BIN_TEST'
if (process.env[STARTED]) throw new Error('The process under test must not run the tests')

/** A roof on the walls of a storey, kept on the roof level over it. */
function house() {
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
      height: 2.7,
      frontSide: 'exterior',
      backSide: 'interior',
    }),
  )
  const nodes: AnyNode[] = [
    SiteNode.parse({ id: 'site_0', children: ['building_0'] }),
    BuildingNode.parse({
      id: 'building_0',
      parentId: 'site_0',
      children: ['level_0', 'level_1'],
    }),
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
  return {
    nodes: Object.fromEntries(nodes.map((node) => [node.id, node])),
    rootNodeIds: ['site_0'],
  }
}

const within = <T>(ms: number, work: Promise<T>) =>
  Promise.race([
    work,
    Bun.sleep(ms).then(() => {
      throw new Error(`Not done within ${ms} ms`)
    }),
  ])

/** Starts the command line tool on the house, and stops it whatever comes of `use`. */
async function withProcess(use: (client: Client) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'pascal-mcp-bin-'))
  const scene = join(dir, 'scene.json')
  await writeFile(scene, JSON.stringify(house()))
  const client = new Client({ name: 'bin-test-client', version: '0.0.0' })
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [
      'run',
      fileURLToPath(new URL('./pascal-mcp.ts', import.meta.url)),
      ...['--stdio', '--scene', scene],
    ],
    // With the few variables the transport passes on (PATH, HOME, ...), all of its environment.
    env: { [STARTED]: '1', PASCAL_DATA_DIR: dir, PASCAL_BLENDER: '/nonexistent' },
    cwd: dir,
    stderr: 'ignore',
  })
  let pid: number | null = null
  try {
    await within(
      25_000,
      (async () => {
        const connected = client.connect(transport)
        pid = transport.pid
        await connected
        pid = transport.pid
        await use(client)
      })(),
    )
  } finally {
    await within(5_000, client.close()).catch(() => {})
    try {
      if (pid) process.kill(pid, 'SIGKILL')
    } catch {
      // It has stopped.
    }
    await rm(dir, { recursive: true, force: true })
  }
}

type Scene = { nodes: Record<string, AnyNode> }
const caller = (client: Client) => async (name: string, args: Record<string, unknown>) => {
  const reply = await client.callTool({ name, arguments: args })
  const said = (reply.content as { text?: string }[]).map(({ text }) => text ?? '').join('\n')
  if (reply.isError) throw new Error(said)
  return reply.structuredContent as Record<string, unknown>
}
/** How far the roof stands off the walls under it. */
const gap = ({ nodes }: Scene) => {
  const roof = Object.values(nodes).find((node) => node.type === 'roof')!
  return roof.position[1] - resolveRoofElevation(roof, nodes)
}

test(
  'the process itself keeps a roof on its walls, in the scene and in every variant of it',
  () =>
    withProcess(async (client) => {
      const call = caller(client)
      await call('apply_patch', {
        patches: [{ op: 'update', id: 'wall_1', data: { height: 3.5 } }],
      })
      const scene = async () => (await call('get_scene', {})) as Scene
      const raised = await scene()
      expect(raised.nodes.roof_1).toMatchObject({ position: [0, expect.closeTo(0.8, 1), 0] })
      expect(gap(raised)).toBeCloseTo(0, 5)
      const { variants } = (await call('generate_variants', {
        count: 4,
        seed: 7,
        vary: ['wall-height'],
      })) as { variants: { graph: Scene }[] }
      expect(variants).toHaveLength(4)
      for (const { graph } of variants) expect(gap(graph)).toBeCloseTo(0, 5)
    }),
  35_000,
)
