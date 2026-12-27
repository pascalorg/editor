import { expect, test } from 'bun:test'
import { downloadProjectFile } from './download-project-file'

test('the project file sink receives the exported file and its name', async () => {
  const received: { blob: Blob; name: string }[] = []
  const blob = new Blob(['glTF'])
  await downloadProjectFile(blob, 'model.glb', async (file) => {
    received.push(file)
  })
  expect(received).toEqual([{ blob, name: 'model.glb' }])
})

test('a sink that rejects fails the export', async () => {
  const failure = new Error('storage full')
  await expect(
    downloadProjectFile(new Blob(['glTF']), 'model.glb', async () => {
      throw failure
    }),
  ).rejects.toBe(failure)
})
