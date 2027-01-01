import { useEffect, useRef } from 'react'
import { isTypingTarget } from '../../lib/typing-target'
import { registerViewerKeys } from '../../lib/walkthrough-keys'
import useViewer from '../../store/use-viewer'

/** V drives, wherever this is mounted. `start` answers whether there was a car to drive. */
export function useDriveShortcut(start: () => boolean) {
  const latest = useRef(start)
  latest.current = start
  useEffect(
    () =>
      registerViewerKeys((event) => {
        if (event.code !== 'KeyV' || event.repeat || event.isComposing) return false
        if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return false
        if (isTypingTarget(event.target)) return false
        const { walkthroughMode, walkthroughMovement } = useViewer.getState()
        if (walkthroughMode && walkthroughMovement === 'drive') return false
        return latest.current()
      }),
    [],
  )
}
