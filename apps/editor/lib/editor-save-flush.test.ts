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
