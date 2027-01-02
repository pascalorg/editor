import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'

const wallIds = async (client: Client) => {
  const found = await client.callTool({ name: 'find_by_type', arguments: { type: 'wall' } })
  return (found.structuredContent as { results: { id: string }[] }).results.map(({ id }) => id)
}

test('two agents on one HTTP server each edit, undo and save their own scene', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pascal-mcp-http-'))
  const server = Bun.spawn(
    [
      process.execPath,
      'run',
      fileURLToPath(new URL('./pascal-mcp.ts', import.meta.url)),
      '--http',
      '--port',
      '0',
    ],
    {
      env: { PATH: process.env.PATH, HOME: dir, PASCAL_DATA_DIR: dir },
      cwd: dir,
      stdout: 'ignore',
      stderr: 'pipe',
    },
  )
  const clients: Client[] = []
  try {
    let said = ''
    let port: string | undefined
    for await (const chunk of server.stderr.pipeThrough(new TextDecoderStream())) {
      said += chunk
      port = /listening on .*:(\d+)/.exec(said)?.[1]
      if (port) break
    }
    const connect = async (name: string) => {
      const client = new Client({ name, version: '0.0.0' })
      clients.push(client)
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)),
      )
      const saved = await client.callTool({ name: 'save_scene', arguments: { name } })
      expect(saved.isError).toBeFalsy()
      const { levels } = (await client.callTool({ name: 'list_levels', arguments: {} }))
        .structuredContent as { levels: { id: string }[] }
      return {
        client,
        addWall: (z: number) =>
          client.callTool({
            name: 'add_wall',
            arguments: { levelId: levels[0]!.id, start: [0, z], end: [4, z] },
          }),
      }
    }
    const a = await connect('A')
    const b = await connect('B')

    const answers = await Promise.all([a.addWall(0), b.addWall(3), a.addWall(6)])
    expect(answers.map((answer) => answer.isError ?? false)).toEqual([false, false, false])
    const [wallsOfA, wallsOfB] = [await wallIds(a.client), await wallIds(b.client)]
    expect(wallsOfA).toHaveLength(2)
    expect(wallsOfB).toHaveLength(1)
    expect(wallsOfA).not.toContain(wallsOfB[0])

    await b.client.callTool({ name: 'undo', arguments: { steps: 1 } })
    expect(await wallIds(b.client)).toHaveLength(0)
    expect(await wallIds(a.client)).toEqual(wallsOfA)
  } finally {
    await Promise.all(clients.map((client) => client.close().catch(() => {})))
    server.kill('SIGKILL')
    await rm(dir, { recursive: true, force: true })
  }
}, 30_000)
