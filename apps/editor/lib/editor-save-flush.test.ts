import { expect, test } from 'bun:test'
import { flushEditorSave, registerEditorSaveFlush } from './editor-save-flush'

test('flushes the registered project only, and a stale unregister keeps the newer flush', async () => {
  const flushed: string[] = []
  const stopOld = registerEditorSaveFlush('a', async () => void flushed.push('old'))
  registerEditorSaveFlush('a', async () => void flushed.push('new'))
  stopOld()
  await flushEditorSave('a')
  await flushEditorSave('b')
  expect(flushed).toEqual(['new'])
})

test('a flush that could not save reaches the caller, so the assistant does not start', async () => {
  const stop = registerEditorSaveFlush('c', async () => {
    throw new Error('The editor could not save its latest edits')
  })
  await expect(flushEditorSave('c')).rejects.toThrow('could not save')
  stop()
})
