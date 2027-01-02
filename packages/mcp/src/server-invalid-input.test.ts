import { describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client, InMemoryTransport } from '@modelcontextprotocol/client'
import { SceneBridge } from './bridge/scene-bridge'
import { createPascalMcpServer } from './server'
import { SqliteSceneStore } from './storage/sqlite-scene-store'

// Arguments a schema rejects are refused with a code, as the chat refuses them (invalid_input):
// the SDK alone answers a bare "Input validation error" message. If an SDK upgrade moves its
// argument check, this fails rather than the code silently going missing.
describe('arguments a tool’s schema rejects', () => {
  async function connect() {
    const bridge = new SceneBridge()
    bridge.setScene({}, [])
    bridge.loadDefault()
    const store = new SqliteSceneStore({
      databasePath: join(mkdtempSync(join(tmpdir(), 'pascal-mcp-invalid-')), 'pascal.db'),
    })
    const server = createPascalMcpServer({ bridge, store })
    const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: 'invalid-input-test', version: '0.0.0' })
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
    return client
  }

  async function refusal(name: string, args: Record<string, unknown>) {
    const result = await (await connect()).callTool({ name, arguments: args })
    expect(result.isError).toBe(true)
    return JSON.parse((result.content as Array<{ text: string }>)[0]!.text) as {
      code: string
      error: string
    }
  }

  test('come back as a tool error with the code invalid_input', async () => {
    const answer = await refusal('add_wall', { start: 'here', end: [1, 0] })
    expect(answer.code).toBe('invalid_input')
    expect(answer.error).toContain('Invalid arguments for tool add_wall')
    expect(answer.error).toContain('start')
  })

  test('say what each form of a value takes when it fits none', async () => {
    const answer = await refusal('design_brief', {
      source: 'catalog',
      vision: 'A calm room.',
      beyond: { textiles: 'None', light: { non: 'small' } },
    })
    expect(answer.code).toBe('invalid_input')
    expect(answer.error).toContain(
      'beyond.textiles: Invalid input: expected array, received string',
    )
    expect(answer.error).toContain('none: Invalid input: expected string, received undefined')
  })

  test('tell a few wrong values in full and count the rest', async () => {
    const wrong = ['textiles', 'light', 'windows', 'walls', 'floor', 'plants', 'objects']
    const answer = await refusal('design_brief', {
      source: 'catalog',
      vision: 'A calm room.',
      beyond: Object.fromEntries([...wrong, 'smallFurniture'].map((key) => [key, 'None'])),
    })
    const [, forms] = answer.error.split('Each fits none of its forms: ')
    expect(forms!.split(' | ')).toHaveLength(6)
    expect(forms).toEndWith(' | and 3 more')
  })

  test('stay short however much of the call is wrong', async () => {
    const answer = await refusal('create_room', {
      name: 'Hall',
      doors: Array.from({ length: 1_000 }, () => ({ width: null })),
    })
    expect(answer.code).toBe('invalid_input')
    expect(answer.error.length).toBeLessThan(9_000)
  })

  test('are counted before they are checked one by one', async () => {
    const answer = await refusal('apply_patch', { patches: new Array(350_001).fill(0) })
    expect(answer.code).toBe('invalid_input')
    expect(answer.error).toContain('more than the maximum of 350000 elements')
  })
})
