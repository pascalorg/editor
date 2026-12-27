import { create } from 'zustand'
import type { ModelExport, ModelExportFormat, ModelExportOptions } from '../lib/model-export'

type ModelDownloadState = {
  includeNodeMetadata: boolean
  downloadingGlb: boolean
  setIncludeNodeMetadata: (enabled: boolean) => void
}

export const useModelDownload = create<ModelDownloadState>((set, get) => ({
  includeNodeMetadata: false,
  downloadingGlb: false,
  setIncludeNodeMetadata: (includeNodeMetadata) => {
    if (!get().downloadingGlb) set({ includeNodeMetadata })
  },
}))

/** The one-shot choice belongs to interactive downloads, not the model export API. */
export async function downloadModel(
  exportModel: ModelExport,
  format: ModelExportFormat,
  options: ModelExportOptions,
) {
  if (format !== 'glb' || options.download === false) return exportModel(format, options)

  const { downloadingGlb, includeNodeMetadata } = useModelDownload.getState()
  if (downloadingGlb) return null
  useModelDownload.setState({ downloadingGlb: true })
  try {
    const artifact = await exportModel(format, { ...options, includeNodeMetadata })
    if (artifact) useModelDownload.setState({ includeNodeMetadata: false })
    return artifact
  } finally {
    useModelDownload.setState({ downloadingGlb: false })
  }
}
