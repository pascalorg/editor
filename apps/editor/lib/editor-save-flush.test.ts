import { expect, test } from 'bun:test'
import {
  flushEditorSave,
  registerEditorSaveFlush,
  registerEditorSceneReload,
  reloadEditorScene,
} from './editor-save-flush'

test('flushes the registered project only, and a stale unregister keeps the newer flush', async () => {
  const flushed: string[] = []
  const stopOld = registerEditorSaveFlush('a', async () => void flushed.push('old'))
  registerEditorSaveFlush('a', async () => void flushed.push('new'))
  stopOld()
  await flushEditorSave('a')
  expect(flushed).toEqual(['new'])
})

test('a flush that could not save, or no editor to flush, reaches the caller', async () => {
  const stop = registerEditorSaveFlush('c', async () => {
    throw new Error('The editor could not save its latest edits')
  })
  await expect(flushEditorSave('c')).rejects.toThrow('could not save')
  stop()
  // With nothing registered, nothing vouches for the stored copy: the assistant does not start.
  await expect(flushEditorSave('c')).rejects.toThrow('No editor')
})

test('a reload reaches the editor showing the project, and is a no-op without one', async () => {
  const reloaded: string[] = []
  const stop = registerEditorSceneReload('d', async () => void reloaded.push('d'))
  await reloadEditorScene('d')
  await reloadEditorScene('e')
  stop()
  await reloadEditorScene('d')
  expect(reloaded).toEqual(['d'])
})
