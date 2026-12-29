import { expect, test } from 'bun:test'
import { releasedWhenDone } from './assistant-stream'

function source(chunks: string[], failWith?: Error) {
  return new ReadableStream<string>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk)
      if (failWith) controller.error(failWith)
      else controller.close()
    },
  })
}

test('passes every chunk through and releases once at the end', async () => {
  let released = 0
  const read: string[] = []
  for await (const chunk of releasedWhenDone(source(['a', 'b']), () => released++)) read.push(chunk)
  expect(read).toEqual(['a', 'b'])
  expect(released).toBe(1)
})

test('releases when the source fails', async () => {
  let released = 0
  const reader = releasedWhenDone(source([], new Error('model down')), () => released++).getReader()
  await expect(reader.read()).rejects.toThrow('model down')
  expect(released).toBe(1)
})

test('releases when the client cancels', async () => {
  let released = 0
  const never = new ReadableStream<string>({ pull: () => new Promise(() => {}) })
  await releasedWhenDone(never, () => released++).cancel('closed tab')
  expect(released).toBe(1)
})
