import { expect, test } from 'bun:test'
import type { UIMessage } from 'ai'
import { compactThread, HISTORY_LIMIT, modelProvider, outgoingMessages } from './assistant-thread'

const image = {
  type: 'file',
  mediaType: 'image/png',
  filename: 'plan.png',
  url: 'data:image/png;base64,AA==',
} as const
const note = { type: 'text', text: '[Attached image plan.png — not kept]\n' }
const user = (id: string, ...parts: UIMessage['parts']): UIMessage => ({ id, role: 'user', parts })
const reply = (id: string, ...parts: UIMessage['parts']): UIMessage => ({
  id,
  role: 'assistant',
  parts,
})
const say = (text: string) => ({ type: 'text', text }) as const

test('a request sends the replies as text, and an image only on the newest message', () => {
  const thread = [
    user('u1', say('Build this'), image),
    reply(
      'a1',
      { type: 'step-start' },
      {
        type: 'dynamic-tool',
        toolName: 'create_room',
        toolCallId: 't1',
        state: 'output-available',
        input: {},
        output: 'big dump',
      },
      say('Built two rooms.'),
    ),
    user('u2', say('And this one'), image),
  ]
  expect(outgoingMessages(thread)).toEqual([
    user('u1', say('Build this'), note),
    reply('a1', say('Built two rooms.')),
    user('u2', say('And this one'), image),
  ])
})

test('the live thread keeps its last messages and only the newest request’s image', () => {
  const long = Array.from({ length: HISTORY_LIMIT + 5 }, (_, i) => user(`u${i}`, say(`${i}`)))
  expect(compactThread(long)).toHaveLength(HISTORY_LIMIT)
  expect(compactThread(long)[0]!.id).toBe('u5')

  const thread = [
    user('u1', image),
    reply('a1', say('ok')),
    user('u2', image),
    reply('a2', say('ok')),
  ]
  expect(compactThread(thread)).toEqual([
    user('u1', note),
    reply('a1', say('ok')),
    user('u2', image),
    reply('a2', say('ok')),
  ])
  // Nothing to drop: the same array, so the panel does not render again.
  const compact = compactThread(thread)
  expect(compactThread(compact)).toBe(compact)
})

test('a model id names its provider', () => {
  expect(modelProvider('ollama:qwen3:8b')).toBe('ollama')
  expect(modelProvider('google:auto')).toBe('google')
  expect(modelProvider('anthropic/claude-sonnet-5.5')).toBe('gateway')
})
