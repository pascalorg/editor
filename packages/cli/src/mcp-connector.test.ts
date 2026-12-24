import { afterAll, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { Readable } from 'node:stream'
import type { ReadableStream } from 'node:stream/web'
import { stopMcpService } from './mcp-service.js'
import { resolvePascalPaths } from './paths.js'
import { writeFakeMcpService } from './test-support/fake-mcp-service.js'

const root = await mkdtemp(path.join(os.tmpdir(), 'pascal-cli-mcp-connector-'))
const home = path.join(root, 'home')
const servicePath = await writeFakeMcpService(root)

afterAll(async () => {
  await stopMcpService(resolvePascalPaths({ PASCAL_HOME: home }), { force: true })
  await rm(root, { recursive: true, force: true })
})

test('answers each request once when the service refuses it or drops it, and no notification', async () => {
  const connector = Bun.spawn(
    [process.execPath, path.join(import.meta.dir, 'bin/pascal.ts'), 'mcp', 'connect'],
    {
      env: { ...process.env, PASCAL_HOME: home, PASCAL_MCP_SERVICE_PATH: servicePath },
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'ignore',
    },
  )
  try {
    const lines = createInterface({
      input: Readable.fromWeb(connector.stdout as ReadableStream),
    })[Symbol.asyncIterator]()
    const send = (message: object) => {
      connector.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
      connector.stdin.flush()
    }
    const answer = async () => JSON.parse((await lines.next()).value as string)

    send({ id: 1, method: 'test/refused' })
    const refused = await answer()
    expect(refused).toMatchObject({ jsonrpc: '2.0', id: 1, error: { code: -32603 } })
    expect(refused.error.message).toContain('rate_limited')

    send({ id: 'two', method: 'test/dropped' })
    expect(await answer()).toMatchObject({ jsonrpc: '2.0', id: 'two', error: { code: -32603 } })

    // Any answer to the refused notification, or a second one to a request, would come first.
    send({ method: 'notifications/test/refused' })
    send({ id: 3, method: 'test/answered' })
    expect(await answer()).toEqual({ jsonrpc: '2.0', id: 3, result: {} })
    send({ id: 4, method: 'test/answered' })
    expect(await answer()).toEqual({ jsonrpc: '2.0', id: 4, result: {} })
  } finally {
    connector.kill()
    await connector.exited
  }
}, 15_000)
