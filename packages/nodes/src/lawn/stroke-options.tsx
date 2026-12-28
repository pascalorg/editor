'use client'

import { ToolOptionsPanel, useEditor } from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'

/** The brush a stroke is painted with. Picking one arms the lawn tool and keeps the lawn selected. */
export function LawnStrokeOptions() {
  return (
    <ToolOptionsPanel
      className="mb-1"
      kind="lawn"
      onSelect={() => {
        const selection = useViewer.getState().selection
        useEditor.getState().setTool('lawn')
        useViewer.getState().setSelection(selection)
      }}
    />
  )
}
