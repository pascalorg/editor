import type { CommandAction } from '../../../store/use-command-registry'
import { useModelDownload } from '../../../store/use-model-download'

export function glbDownloadCommand(
  exportScene: () => Promise<void>,
  labels: { ready: string; busy: string },
) {
  const canDownload = () => !useModelDownload.getState().downloadingGlb
  return {
    label: () => (canDownload() ? labels.ready : labels.busy),
    when: canDownload,
    execute: () => {
      if (canDownload()) void exportScene()
    },
  } satisfies Pick<CommandAction, 'label' | 'when' | 'execute'>
}
