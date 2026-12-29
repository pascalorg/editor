import { useEffect, useRef } from 'react'
import { isTypingTarget } from '../../lib/typing-target'
import useViewer from '../../store/use-viewer'

/** V drives, wherever this is mounted. `start` answers whether there was a car to drive. */
export function useDriveShortcut(start: () => boolean) {
  const latest = useRef(start)
  latest.current = start
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.code !== 'KeyV' || event.repeat || event.isComposing) return
      if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return
      if (isTypingTarget(event.target)) return
      const { walkthroughMode, walkthroughMovement } = useViewer.getState()
      if (walkthroughMode && walkthroughMovement === 'drive') return
      if (!latest.current()) return
      event.preventDefault()
      event.stopPropagation()
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [])
}
