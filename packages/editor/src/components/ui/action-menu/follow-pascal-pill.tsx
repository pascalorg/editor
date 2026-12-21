'use client'

import { usePascalI18n } from '@pascal-app/core'
import { AnimatePresence, motion } from 'motion/react'
import { useReducedMotion } from '../../../hooks/use-reduced-motion'
import { useFollowPascal } from '@pascal-app/viewer/ui'
import { usePointAsk } from '../../../store/use-point-ask'

/**
 * Offered while the person has the camera and a build plays or the turn still runs (a pause holds
 * across the gaps between a turn's builds): one press and the camera goes back to following. It
 * comes up from where the toolbar is (origin-aware) and goes the same way.
 */
export function FollowPascalPill() {
  const i18n = usePascalI18n()
  const turnRuns = usePointAsk((state) => state.busy)
  const shows = useFollowPascal(
    (state) => state.on && state.paused && (state.building || turnRuns),
  )
  const resume = useFollowPascal((state) => state.resume)
  const reduced = useReducedMotion()
  return (
    <AnimatePresence>
      {shows ? (
        <motion.button
          animate={{ opacity: 1, y: 0, scale: 1 }}
          className="-translate-x-1/2 fixed bottom-24 left-1/2 z-50 rounded-full border border-violet-400/40 bg-background/90 px-4 py-2 font-medium text-sm text-violet-700 shadow-xl dark:text-violet-200 backdrop-blur-md active:scale-[0.97]"
          exit={{ opacity: 0, y: reduced ? 0 : 8, scale: reduced ? 1 : 0.96 }}
          initial={{ opacity: 0, y: reduced ? 0 : 8, scale: reduced ? 1 : 0.96 }}
          onClick={resume}
          transition={reduced ? { duration: 0.12 } : { type: 'spring', bounce: 0, duration: 0.3 }}
          type="button"
        >
          {i18n._({ id: 'editor.actionMenu.followPascalPill.resumeFollowing', message: 'Resume following' })}
        </motion.button>
      ) : null}
    </AnimatePresence>
  )
}
