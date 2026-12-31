import type { ToolHint } from '@pascal-app/core'
import { keyLabel } from '@pascal-app/core'
import { useEditor } from '@pascal-app/editor'
import { updateToolDefaults } from './tool-options'

export type RunHangerTool = 'duct-segment' | 'pipe-segment'

export function createRunHangerToolHint(tool: RunHangerTool): ToolHint {
  const enabled = () => !!useEditor.getState().toolDefaults[tool]?.autoHangers
  return {
    key: keyLabel('hangers'),
    label: 'Auto hangers',
    chip: {
      subscribe: (onChange) =>
        useEditor.subscribe((state, previous) => {
          if (state.toolDefaults[tool]?.autoHangers !== previous.toolDefaults[tool]?.autoHangers)
            onChange()
        }),
      value: () => (enabled() ? 'on' : 'off'),
      cycle: () => updateToolDefaults(tool, { autoHangers: !enabled() }),
      labels: {
        off: 'Auto hangers: Off',
        on: 'Auto hangers: On',
      },
      icons: {
        off: 'lucide:toggle-left',
        on: 'lucide:toggle-right',
      },
      tooltip: 'Auto hangers - click or press H to toggle',
    },
  }
}
