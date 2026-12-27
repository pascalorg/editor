'use client'
import { requestViewerFrame, useViewer } from '@pascal-app/viewer'
import { useEffect } from 'react'

export function useReviewLevels(active: boolean, explode: boolean) {
  useEffect(() => {
    if (!active) return
    const { levelMode, hideLevelsAboveSelection } = useViewer.getState()
    useViewer.setState({
      levelModeBeforeInspection: levelMode,
      levelMode: explode ? 'exploded' : 'stacked',
      hideLevelsAboveSelection: false,
    })
    requestViewerFrame()
    return () => {
      useViewer.setState({
        levelModeBeforeInspection: undefined,
        levelMode,
        hideLevelsAboveSelection,
      })
      requestViewerFrame()
    }
  }, [active, explode])
}
