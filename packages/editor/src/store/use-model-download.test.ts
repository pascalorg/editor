import { afterEach, expect, mock, test } from 'bun:test'
import type { ModelExport } from '../lib/model-export'
import { downloadModel, useModelDownload } from './use-model-download'

const artifact = { blob: new Blob(), filename: 'test.glb' }
const included = () => useModelDownload.getState().includeNodeMetadata
const optIn = () => useModelDownload.getState().setIncludeNodeMetadata(true)

afterEach(() => {
  useModelDownload.setState({ includeNodeMetadata: false, downloadingGlb: false })
})

test('settings and command downloads share a choice that applies only once', async () => {
  const exportModel = mock<ModelExport>(async () => artifact)
  await downloadModel(exportModel, 'glb', { projectName: 'Example' })
  optIn()
  await downloadModel(exportModel, 'glb', { onlyVisible: true })
  expect(included()).toBe(false)
  await downloadModel(exportModel, 'glb', { projectName: 'Example' })

  expect(exportModel.mock.calls).toEqual([
    ['glb', { projectName: 'Example', includeNodeMetadata: false }],
    ['glb', { onlyVisible: true, includeNodeMetadata: true }],
    ['glb', { projectName: 'Example', includeNodeMetadata: false }],
  ])
})

test('preserves the choice when export rejects or returns no artifact', async () => {
  const exportModel = mock<ModelExport>(async () => artifact)
    .mockRejectedValueOnce(new Error('Save failed'))
    .mockResolvedValueOnce(null)
  optIn()

  await expect(downloadModel(exportModel, 'glb', {})).rejects.toThrow('Save failed')
  expect(included()).toBe(true)
  expect(await downloadModel(exportModel, 'glb', {})).toBeNull()
  expect(included()).toBe(true)
  expect(await downloadModel(exportModel, 'glb', {})).toBe(artifact)
  expect(included()).toBe(false)
  expect(exportModel.mock.calls).toEqual(Array(3).fill(['glb', { includeNodeMetadata: true }]))
})

test('does not pass the UI choice to other formats or non-download exports', async () => {
  const exportModel = mock<ModelExport>(async () => artifact)
  optIn()

  await downloadModel(exportModel, 'usdz', {})
  await downloadModel(exportModel, 'glb', { download: false })
  expect(exportModel.mock.calls).toEqual([
    ['usdz', {}],
    ['glb', { download: false }],
  ])
  expect(included()).toBe(true)
})

test('only one concurrent GLB download can use the armed choice', async () => {
  const pending = Promise.withResolvers<typeof artifact>()
  const exportModel = mock<ModelExport>(() => pending.promise)
  optIn()

  const first = downloadModel(exportModel, 'glb', { onlyVisible: true })
  expect(included()).toBe(true)
  expect(useModelDownload.getState().downloadingGlb).toBe(true)
  expect(await downloadModel(exportModel, 'glb', { projectName: 'Example' })).toBeNull()
  pending.resolve(artifact)
  await first
  expect(exportModel).toHaveBeenCalledTimes(1)
  expect(included()).toBe(false)
  expect(useModelDownload.getState().downloadingGlb).toBe(false)
})
