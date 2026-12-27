import { afterEach, expect, mock, test } from 'bun:test'
import { downloadModel, useModelDownload } from '../../../store/use-model-download'
import { glbDownloadCommand } from './glb-download-command'

const labels = { ready: 'Ready', busy: 'Busy' }

afterEach(() => {
  useModelDownload.setState({ downloadingGlb: false, includeNodeMetadata: false })
})

test.each([false, true])('busy GLB command is disabled with metadata opt-in %s', async (optIn) => {
  const exportFromPalette = mock(async () => {})
  const command = glbDownloadCommand(exportFromPalette, labels)
  const pending = Promise.withResolvers<null>()

  useModelDownload.getState().setIncludeNodeMetadata(optIn)
  expect(command.when()).toBe(true)
  expect(command.label()).toBe(labels.ready)

  const download = downloadModel(() => pending.promise, 'glb', {})
  try {
    expect(command.when()).toBe(false)
    expect(command.label()).toBe(labels.busy)
    command.execute()
    expect(exportFromPalette).not.toHaveBeenCalled()
  } finally {
    pending.resolve(null)
    await download
  }

  expect(command.when()).toBe(true)
  expect(command.label()).toBe(labels.ready)
  expect(useModelDownload.getState().includeNodeMetadata).toBe(optIn)
  command.execute()
  expect(exportFromPalette).toHaveBeenCalledTimes(1)
})
