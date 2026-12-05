'use client'

import { isTypingTarget } from '@pascal-app/editor'
import { useCallback, useEffect, useRef } from 'react'

/**
 * Navigation owns Space, middle/right buttons and modified primary presses in both views: while
 * it does, a Site-ground tool (lawn, tree, rock, hedge, planting bed) neither tracks nor places.
 */
export function useSiteGroundNavigationGuard() {
  const space = useRef(false)
  useEffect(() => {
    const down = (event: KeyboardEvent) => {
      if (event.code === 'Space' && !isTypingTarget(event.target)) space.current = true
    }
    const up = (event: KeyboardEvent) => {
      if (event.code === 'Space') space.current = false
    }
    const blur = () => {
      space.current = false
    }
    window.addEventListener('keydown', down, true)
    window.addEventListener('keyup', up, true)
    window.addEventListener('blur', blur)
    return () => {
      window.removeEventListener('keydown', down, true)
      window.removeEventListener('keyup', up, true)
      window.removeEventListener('blur', blur)
    }
  }, [])
  return useCallback(
    (event: {
      target: EventTarget | null
      buttons?: number
      ctrlKey?: boolean
      metaKey?: boolean
      shiftKey?: boolean
    }) =>
      !space.current &&
      !isTypingTarget(event.target) &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.shiftKey &&
      !((event.buttons ?? 0) & 0b110),
    [],
  )
}
